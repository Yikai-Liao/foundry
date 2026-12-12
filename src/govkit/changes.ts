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

const MAX_PR_TITLE_CHARACTERS = 500;
const CONVENTIONAL_RE =
  /^(feat|fix|perf|refactor|docs|test|ci|build|chore|revert)(\([a-z0-9_-]+\))?!?: \S.+$/u;

export function checkPrTitle(title: string): string | null {
  const length = Array.from(title).length;
  if (length > MAX_PR_TITLE_CHARACTERS) {
    return `PR title exceeds ${MAX_PR_TITLE_CHARACTERS} characters (${length})`;
  }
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

function inspectTarget(root: string, headSha: string | null, relPath: string) {
  try {
    if (headSha) {
      const m = execFileSync("git", ["ls-tree", headSha, "--", relPath], {
        cwd: root,
        encoding: "utf8",
      }).trim();
      if (!m) return { exists: false, binary: false };
      const blob = () =>
        execFileSync("git", ["cat-file", "blob", `${headSha}:${relPath}`], { cwd: root });
      const isBlob = !m.startsWith("120000 ") && !m.startsWith("160000 ");
      return { exists: true, binary: isBlob && blob().includes(0) };
    }
    const st = lstatSync(join(root, relPath));
    return { exists: true, binary: st.isFile() && readFileSync(join(root, relPath)).includes(0) };
  } catch {
    return { exists: false, binary: false };
  }
}

/** Enforce atomic PR file-count and net-added-line budgets against `baseRef`, exempting pure deletions. */
export function checkPrDiffBudget(root: string, baseRef: string, policy: Policy, headRef?: string) {
  const gitStr = (...a: string[]) => execFileSync("git", a, { cwd: root, encoding: "utf8" });
  const baseSha = verifyGitCommit(root, baseRef, false)!;
  const headSha = headRef ? verifyGitCommit(root, headRef, false)! : null;
  const anchor = headSha ?? verifyGitCommit(root, "HEAD", true);
  let diffBase = baseSha;
  if (anchor) {
    try {
      diffBase = execFileSync("git", ["merge-base", baseSha, anchor], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      diffBase = baseSha;
    }
  }

  const tokens = gitStr(
    "diff",
    "--numstat",
    "-z",
    "-M",
    diffBase,
    ...(headSha ? [headSha] : []),
  ).split("\0");
  const [seen, touched, binaryPaths] = [new Set<string>(), new Set<string>(), [] as string[]];
  let [changedFiles, survivingFiles, addedLines, removedLines] = [0, 0, 0, 0];

  for (let i = 0; i < tokens.length && tokens[i] !== ""; ) {
    const entry = tokens[i]!;
    const [t1, t2] = [entry.indexOf("\t"), entry.indexOf("\t", entry.indexOf("\t") + 1)];
    const [addStr, delStr, inlinePath] = [
      entry.slice(0, t1),
      entry.slice(t1 + 1, t2),
      entry.slice(t2 + 1),
    ];
    const oldPath = inlinePath ? undefined : tokens[i + 1];
    const relPath = inlinePath || tokens[i + 2] || oldPath || "";
    i += inlinePath ? 1 : 3;
    if (!relPath || seen.has(relPath)) continue;
    seen.add(relPath);
    if (oldPath) touched.add(oldPath);
    touched.add(relPath);
    const target = inspectTarget(root, headSha, relPath);
    const exists = Boolean(oldPath) || target.exists;
    const isBin = target.binary || addStr === "-" || delStr === "-";
    if (isBin && exists) binaryPaths.push(relPath);
    if (matchesAnyGlob(relPath, policy.pr.exclude)) continue;
    changedFiles += 1;
    if (exists) survivingFiles += 1;
    if (!isBin) {
      addedLines += Number(addStr);
      removedLines += Number(delStr);
    }
  }

  if (!headSha) {
    for (const relPath of gitStr("ls-files", "-z", "--others", "--exclude-standard")
      .split("\0")
      .filter(Boolean)) {
      if (seen.has(relPath)) continue;
      let st: ReturnType<typeof lstatSync> | null = null;
      try {
        st = lstatSync(join(root, relPath));
      } catch {
        st = null;
      }
      if (!st || (!st.isFile() && !st.isSymbolicLink())) continue;
      seen.add(relPath);
      touched.add(relPath);
      const buf = st.isFile() ? readFileSync(join(root, relPath)) : null;
      const isBin = Boolean(buf?.includes(0));
      if (isBin) binaryPaths.push(relPath);
      if (matchesAnyGlob(relPath, policy.pr.exclude)) continue;
      changedFiles += 1;
      survivingFiles += 1;
      if (buf && !isBin && buf.length > 0)
        addedLines += buf
          .toString("utf8")
          .replace(/\r?\n$/, "")
          .split("\n").length;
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

  const summary: PrDiffSummary = {
    baseSha,
    headSha,
    changedFiles,
    addedLines,
    removedLines,
    netAddedLines,
    pureDeletion,
  };
  return { summary, changedPaths: [...touched].sort(), diagnostics };
}
