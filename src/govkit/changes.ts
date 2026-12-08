// SPDX-License-Identifier: BSD-2-Clause

import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadPolicy, matchesAnyGlob, type Policy } from "./policy.ts";

/** Resolve `ref` to a verified 40-char commit SHA; throws fail-closed unless `allowUnborn` is true. */
export function verifyGitCommit(repoRoot: string, ref: string, allowUnborn = false): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    if (allowUnborn && ref === "HEAD") return null;
    throw new Error(`Invalid or missing git commit reference: "${ref}"`);
  }
}

/** List changed repository paths between `baselineRef` and `headRef` (fail-closed on invalid refs). */
export function changedRepoPaths(
  repoRoot: string,
  baselineRef: string,
  headRef?: string,
): string[] {
  const baseSha = verifyGitCommit(repoRoot, baselineRef, false)!;
  const headSha = headRef ? verifyGitCommit(repoRoot, headRef, false)! : undefined;
  const args = headSha
    ? ["diff", "--name-only", "-z", `${baseSha}...${headSha}`]
    : ["diff", "--name-only", "-z", baseSha];
  const tracked = execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter(Boolean);
  if (headSha) return [...new Set(tracked)].sort();
  const untracked = execFileSync("git", ["ls-files", "-z", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
  return [...new Set([...tracked, ...untracked])].sort();
}

/** Return modified files matching `policy.trusted_files` (anti-cheat goalpost-moving guard). */
export function detectTrustedFileChanges(
  repoRoot: string,
  baselineRef: string,
  headRef?: string,
): string[] {
  const policy = loadPolicy(repoRoot);
  return changedRepoPaths(repoRoot, baselineRef, headRef).filter((p) =>
    matchesAnyGlob(p, policy.trusted_files),
  );
}

const CONVENTIONAL_RE =
  /^(feat|fix|perf|refactor|docs|test|ci|build|chore|revert)(\([a-z0-9_-]+\))?!?: [^\s].{1,62}$/;

export function checkPrTitle(title: string): string | null {
  if (title.length > 72) return `PR title exceeds 72 characters (${title.length})`;
  if (title.endsWith(".")) return "PR title must not end with a period";
  if (!CONVENTIONAL_RE.test(title)) {
    return "PR title must follow Conventional Commits: type(optional-scope)!: summary";
  }
  return null;
}

/** Verify every commit in `baseRef..headRef` carries an author-matching DCO `Signed-off-by` trailer. */
export function checkDcoCommits(repoRoot: string, baseRef: string, headRef = "HEAD"): string[] {
  const baseSha = verifyGitCommit(repoRoot, baseRef, false)!;
  const headSha = verifyGitCommit(repoRoot, headRef, false)!;
  const out = execFileSync(
    "git",
    [
      "log",
      "--no-merges",
      "--format=%H%x1f%an%x1f%ae%x1f%(trailers:key=Signed-off-by,valueonly,separator=%x1d)%x1e",
      `${baseSha}..${headSha}`,
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const missing: string[] = [];
  for (const raw of out.split("\x1e")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const [sha, name, email, trailersRaw] = trimmed.split("\x1f");
    const expected = `${name} <${email}>`.toLowerCase();
    const trailers = (trailersRaw ?? "")
      .split("\x1d")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (!trailers.includes(expected)) {
      missing.push(`${sha?.slice(0, 12)}: missing "Signed-off-by: ${name} <${email}>"`);
    }
  }
  return missing;
}

export interface PrDiffSummary {
  baseSha: string;
  headSha: string | null;
  changedFiles: number;
  addedLines: number;
  removedLines: number;
  netAddedLines: number;
  pureDeletion: boolean;
}

function targetExists(repoRoot: string, headSha: string | null, relPath: string): boolean {
  try {
    if (headSha) {
      execFileSync("git", ["cat-file", "-e", `${headSha}:${relPath}`], {
        cwd: repoRoot,
        stdio: "ignore",
      });
    } else {
      lstatSync(join(repoRoot, relPath));
    }
    return true;
  } catch {
    return false;
  }
}

/** Enforce atomic PR file-count and net-added-line budgets against `baseRef`, exempting pure deletions. */
export function checkPrDiffBudget(
  repoRoot: string,
  baseRef: string,
  policy: Policy,
  headRef?: string,
): { summary: PrDiffSummary; changedPaths: string[]; diagnostics: string[] } {
  const baseSha = verifyGitCommit(repoRoot, baseRef, false)!;
  const headSha = headRef ? verifyGitCommit(repoRoot, headRef, false)! : null;
  const anchor = headSha ?? verifyGitCommit(repoRoot, "HEAD", true);
  let diffBase = baseSha;
  if (anchor) {
    try {
      diffBase = execFileSync("git", ["merge-base", baseSha, anchor], {
        cwd: repoRoot,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      diffBase = baseSha;
    }
  }

  const diffArgs = ["diff", "--numstat", "-z", "-M", diffBase, ...(headSha ? [headSha] : [])];
  const tokens = execFileSync("git", diffArgs, { cwd: repoRoot, encoding: "utf8" }).split("\0");
  const seen = new Set<string>();
  const touched = new Set<string>();
  const binaryPaths: string[] = [];
  let changedFiles = 0;
  let survivingFiles = 0;
  let addedLines = 0;
  let removedLines = 0;

  for (let i = 0; i < tokens.length && tokens[i] !== ""; ) {
    const entry = tokens[i]!;
    const t1 = entry.indexOf("\t");
    const t2 = entry.indexOf("\t", t1 + 1);
    const addStr = entry.slice(0, t1);
    const delStr = entry.slice(t1 + 1, t2);
    const inlinePath = entry.slice(t2 + 1);
    const oldPath = inlinePath ? undefined : tokens[i + 1];
    const relPath = inlinePath || tokens[i + 2] || oldPath || "";
    i += inlinePath ? 1 : 3;
    if (!relPath || seen.has(relPath)) continue;
    seen.add(relPath);
    if (oldPath) touched.add(oldPath);
    touched.add(relPath);
    if (matchesAnyGlob(relPath, policy.pr.exclude)) continue;
    changedFiles += 1;
    const exists = Boolean(oldPath) || targetExists(repoRoot, headSha, relPath);
    if (exists) survivingFiles += 1;
    if (addStr === "-" || delStr === "-") {
      if (exists) binaryPaths.push(relPath);
    } else {
      addedLines += Number(addStr);
      removedLines += Number(delStr);
    }
  }

  if (!headSha) {
    const untracked = execFileSync("git", ["ls-files", "-z", "--others", "--exclude-standard"], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);
    for (const relPath of untracked) {
      if (seen.has(relPath)) continue;
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(join(repoRoot, relPath));
      } catch {
        st = null;
      }
      if (!st || (!st.isFile() && !st.isSymbolicLink())) continue;
      seen.add(relPath);
      touched.add(relPath);
      if (matchesAnyGlob(relPath, policy.pr.exclude)) continue;
      changedFiles += 1;
      survivingFiles += 1;
      if (st.isFile()) {
        const buf = readFileSync(join(repoRoot, relPath));
        if (buf.includes(0)) binaryPaths.push(relPath);
        else if (buf.length > 0) {
          addedLines += buf
            .toString("utf8")
            .replace(/\r?\n$/, "")
            .split("\n").length;
        }
      }
    }
  }

  const netAddedLines = Math.max(0, addedLines - removedLines);
  const pureDeletion = changedFiles > 0 && survivingFiles === 0;
  const diagnostics = binaryPaths.map(
    (p) => `${p}:1:1 [pr-binary] Binary file additions or modifications are forbidden`,
  );
  if (!(policy.pr.exempt_pure_deletion && pureDeletion)) {
    if (changedFiles > policy.pr.max_changed_files) {
      diagnostics.push(
        `policy.toml:1:1 [pr-size] PR modifies ${changedFiles} files, exceeding max_changed_files (${policy.pr.max_changed_files})`,
      );
    }
    if (netAddedLines > policy.pr.max_added_lines) {
      diagnostics.push(
        `policy.toml:1:1 [pr-size] PR adds ${netAddedLines} net lines (+${addedLines}/-${removedLines}), exceeding max_added_lines (${policy.pr.max_added_lines})`,
      );
    }
  }

  return {
    summary: {
      baseSha,
      headSha,
      changedFiles,
      addedLines,
      removedLines,
      netAddedLines,
      pureDeletion,
    },
    changedPaths: [...touched].sort(),
    diagnostics,
  };
}
