// SPDX-License-Identifier: BSD-2-Clause

import { execFileSync } from "node:child_process";
import { loadPolicy, matchesAnyGlob } from "./policy.ts";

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
