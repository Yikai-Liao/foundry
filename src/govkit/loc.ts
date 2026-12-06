// SPDX-License-Identifier: BSD-2-Clause

import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { diffLines } from "diff";
import { extractProductionSource } from "./ast.ts";
import { verifyGitCommit } from "./changes.ts";
import { loadPolicy, matchesAnyGlob } from "./policy.ts";

export interface CodeDeltaReport {
  baseline_loc: number;
  current_loc: number;
  added: number;
  removed: number;
  net: number;
  subsystems: Record<string, number>;
  files: {
    path: string;
    before: number;
    after: number;
    added: number;
    removed: number;
  }[];
}

function readGitRegularBlob(repoRoot: string, commitSha: string, relPath: string): string | null {
  try {
    const meta = execFileSync("git", ["ls-tree", commitSha, "--", relPath], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (!meta || meta.startsWith("120000 ")) return null; // absent or symlink
    return execFileSync("git", ["show", `${commitSha}:${relPath}`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function listTreeRegularFiles(repoRoot: string, commitSha: string): string[] {
  const out = execFileSync("git", ["ls-tree", "-r", "-z", commitSha], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return out
    .split("\0")
    .filter(Boolean)
    .flatMap((entry) => {
      const tab = entry.indexOf("\t");
      if (tab < 0) return [];
      const mode = entry.slice(0, entry.indexOf(" "));
      if (mode === "120000") return []; // ignore symlinks
      return [entry.slice(tab + 1)];
    });
}

async function listWorktreeRegularFiles(repoRoot: string): Promise<string[]> {
  const raw = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: repoRoot, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const regular: string[] = [];
  for (const rel of raw) {
    const st = await lstat(join(repoRoot, rel)).catch(() => null);
    if (st?.isFile() && !st.isSymbolicLink()) regular.push(rel);
  }
  return regular;
}

function resolveRustTestSubmodulePaths(parentPath: string, modNames: readonly string[]): string[] {
  const dir = posix.dirname(parentPath);
  const stem = posix.basename(parentPath, ".rs");
  const modDir = stem === "lib" || stem === "main" || stem === "mod" ? dir : posix.join(dir, stem);
  return modNames.flatMap((m) => [posix.join(modDir, `${m}.rs`), posix.join(modDir, m, "mod.rs")]);
}

export async function computeCoreCodeDelta(
  repoRoot: string,
  baselineRef = "HEAD",
  currentRef?: string,
  allowUnbornBaseline = false,
): Promise<CodeDeltaReport> {
  const policy = loadPolicy(repoRoot);
  if (!policy.code.core.length) {
    return {
      baseline_loc: 0,
      current_loc: 0,
      added: 0,
      removed: 0,
      net: 0,
      subsystems: {},
      files: [],
    };
  }

  const baseSha = verifyGitCommit(repoRoot, baselineRef, allowUnbornBaseline);
  const currSha = currentRef ? verifyGitCommit(repoRoot, currentRef, false) : null;

  const inCore = (p: string) =>
    matchesAnyGlob(p, policy.code.core) && !matchesAnyGlob(p, policy.code.exclude);

  const baseFiles = baseSha ? listTreeRegularFiles(repoRoot, baseSha).filter(inCore) : [];
  const currFiles = (
    currSha ? listTreeRegularFiles(repoRoot, currSha) : await listWorktreeRegularFiles(repoRoot)
  ).filter(inCore);
  const candidates = [...new Set([...baseFiles, ...currFiles])].sort();

  const baseExcludedMods = new Set<string>();
  const currExcludedMods = new Set<string>();
  const parsedCache = new Map<string, { baseLines: string[]; currLines: string[] }>();

  for (const relPath of candidates) {
    const baseSrc = baseSha ? readGitRegularBlob(repoRoot, baseSha, relPath) : null;
    const currSrc = currSha
      ? readGitRegularBlob(repoRoot, currSha, relPath)
      : await readFile(join(repoRoot, relPath), "utf8").catch(() => null);

    const baseParsed =
      baseSrc !== null
        ? extractProductionSource(relPath, baseSrc)
        : { lines: [], rustTestSubmodules: [] };
    const currParsed =
      currSrc !== null
        ? extractProductionSource(relPath, currSrc)
        : { lines: [], rustTestSubmodules: [] };

    for (const p of resolveRustTestSubmodulePaths(relPath, baseParsed.rustTestSubmodules)) {
      baseExcludedMods.add(p);
    }
    for (const p of resolveRustTestSubmodulePaths(relPath, currParsed.rustTestSubmodules)) {
      currExcludedMods.add(p);
    }
    parsedCache.set(relPath, { baseLines: baseParsed.lines, currLines: currParsed.lines });
  }

  let baseline_loc = 0;
  let current_loc = 0;
  let totalAdded = 0;
  let totalRemoved = 0;
  const subsystems: Record<string, number> = {};
  for (const name of Object.keys(policy.code.subsystems)) subsystems[name] = 0;
  const files: CodeDeltaReport["files"] = [];

  for (const relPath of candidates) {
    const cached = parsedCache.get(relPath)!;
    const baseLines = baseExcludedMods.has(relPath) ? [] : cached.baseLines;
    const currLines = currExcludedMods.has(relPath) ? [] : cached.currLines;
    if (!baseLines.length && !currLines.length) continue;
    baseline_loc += baseLines.length;
    current_loc += currLines.length;
    for (const [subName, subGlobs] of Object.entries(policy.code.subsystems)) {
      if (matchesAnyGlob(relPath, subGlobs)) {
        subsystems[subName] = (subsystems[subName] ?? 0) + currLines.length;
      }
    }

    const baseText = baseLines.length ? `${baseLines.join("\n")}\n` : "";
    const currText = currLines.length ? `${currLines.join("\n")}\n` : "";
    if (baseText === currText) continue;

    let added = 0;
    let removed = 0;
    for (const hunk of diffLines(baseText, currText)) {
      const count = hunk.value.split("\n").filter(Boolean).length;
      if (hunk.added) added += count;
      else if (hunk.removed) removed += count;
    }
    totalAdded += added;
    totalRemoved += removed;
    files.push({
      path: relPath,
      before: baseLines.length,
      after: currLines.length,
      added,
      removed,
    });
  }

  return {
    baseline_loc,
    current_loc,
    added: totalAdded,
    removed: totalRemoved,
    net: current_loc - baseline_loc,
    subsystems,
    files,
  };
}
