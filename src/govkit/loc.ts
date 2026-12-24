// SPDX-License-Identifier: BSD-2-Clause

import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { diffLines } from "diff";
import { detectAstLang, extractProductionSource } from "./ast.ts";
import { verifyGitCommit } from "./changes.ts";
import { loadPolicy, matchesAnyGlob } from "./policy.ts";

export interface LanguageLocSummary {
  baseline_loc: number;
  current_loc: number;
  added: number;
  removed: number;
  net: number;
  subsystems: Record<string, number>;
  uncounted_baseline_loc: number;
  uncounted_current_loc: number;
}

export interface CodeDeltaReport extends LanguageLocSummary {
  language?: string;
  languages?: Record<string, LanguageLocSummary>;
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

function evaluateScope(
  baseSha: string | null,
  currSha: string | null,
  allBaseFiles: readonly string[],
  allCurrFiles: readonly string[],
  scope: {
    core: readonly string[];
    exclude: readonly string[];
    subsystems: Record<string, string[]>;
  },
  blobReader: (sha: string | null, relPath: string) => Promise<string | null>,
): Promise<Omit<CodeDeltaReport, "language" | "languages">> {
  return (async () => {
    const inCore = (p: string) =>
      matchesAnyGlob(p, scope.core) && !matchesAnyGlob(p, scope.exclude);
    const baseFiles = baseSha ? allBaseFiles.filter(inCore) : [];
    const currFiles = allCurrFiles.filter(inCore);
    const candidates = [...new Set([...baseFiles, ...currFiles])].sort();

    const baseExcludedMods = new Set<string>();
    const currExcludedMods = new Set<string>();
    const parsedCache = new Map<string, { baseLines: string[]; currLines: string[] }>();

    for (const relPath of candidates) {
      const baseSrc = baseSha ? await blobReader(baseSha, relPath) : null;
      const currSrc = await blobReader(currSha, relPath);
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
    for (const name of Object.keys(scope.subsystems)) subsystems[name] = 0;
    const files: CodeDeltaReport["files"] = [];

    for (const relPath of candidates) {
      const cached = parsedCache.get(relPath)!;
      const baseLines = baseExcludedMods.has(relPath) ? [] : cached.baseLines;
      const currLines = currExcludedMods.has(relPath) ? [] : cached.currLines;
      if (!baseLines.length && !currLines.length) continue;
      baseline_loc += baseLines.length;
      current_loc += currLines.length;
      for (const [subName, subGlobs] of Object.entries(scope.subsystems)) {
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
      uncounted_baseline_loc: 0,
      uncounted_current_loc: 0,
    };
  })();
}

export async function computeCoreCodeDelta(
  repoRoot: string,
  baselineRef = "HEAD",
  currentRef?: string,
  allowUnbornBaseline = false,
  lang?: string,
): Promise<CodeDeltaReport> {
  const policy = loadPolicy(repoRoot);
  const langEntries = Object.entries(policy.code.languages);
  if (lang && langEntries.length > 0 && !policy.code.languages[lang]) {
    throw new Error(
      `Unknown code language "${lang}"; configured: ${Object.keys(policy.code.languages).join(", ")}`,
    );
  }

  const baseSha = verifyGitCommit(repoRoot, baselineRef, allowUnbornBaseline);
  const currSha = currentRef ? verifyGitCommit(repoRoot, currentRef, false) : null;
  const allBaseFiles = baseSha ? listTreeRegularFiles(repoRoot, baseSha) : [];
  const allCurrFiles = currSha
    ? listTreeRegularFiles(repoRoot, currSha)
    : await listWorktreeRegularFiles(repoRoot);
  const blobReader = async (sha: string | null, relPath: string) =>
    sha
      ? readGitRegularBlob(repoRoot, sha, relPath)
      : readFile(join(repoRoot, relPath), "utf8").catch(() => null);

  const countUncounted = async (files: readonly string[], sha: string | null): Promise<number> => {
    let total = 0;
    for (const relPath of files) {
      const isTopLevelCore =
        matchesAnyGlob(relPath, policy.code.core) && !matchesAnyGlob(relPath, policy.code.exclude);
      const languageScopes = lang
        ? [policy.code.languages[lang]].filter((scope) => scope !== undefined)
        : Object.values(policy.code.languages);
      const isLanguageCore = languageScopes.some(
        (scope) => matchesAnyGlob(relPath, scope.core) && !matchesAnyGlob(relPath, scope.exclude),
      );
      if (isTopLevelCore || isLanguageCore || matchesAnyGlob(relPath, policy.code.exclude))
        continue;
      if (!detectAstLang(relPath)) continue;
      const source = await blobReader(sha, relPath);
      if (source !== null) total += extractProductionSource(relPath, source).lines.length;
    }
    return total;
  };
  const uncountedBaselineLoc = await countUncounted(allBaseFiles, baseSha);
  const uncountedCurrentLoc = await countUncounted(allCurrFiles, currSha);
  const languages: Record<string, LanguageLocSummary> = {};
  const perLangFull = new Map<string, Omit<CodeDeltaReport, "language" | "languages">>();
  for (const [lName, lScope] of langEntries) {
    const res = await evaluateScope(
      baseSha,
      currSha,
      allBaseFiles,
      allCurrFiles,
      lScope,
      blobReader,
    );
    perLangFull.set(lName, res);
    const { files: _ignored, ...summary } = res;
    languages[lName] = summary;
  }

  const chosenLang =
    lang && perLangFull.has(lang)
      ? lang
      : !policy.code.core.length
        ? langEntries[0]?.[0]
        : undefined;
  const primaryRes = chosenLang
    ? perLangFull.get(chosenLang)!
    : await evaluateScope(baseSha, currSha, allBaseFiles, allCurrFiles, policy.code, blobReader);

  return {
    ...primaryRes,
    uncounted_baseline_loc: uncountedBaselineLoc,
    uncounted_current_loc: uncountedCurrentLoc,
    ...(chosenLang ? { language: chosenLang } : {}),
    ...(langEntries.length > 0 ? { languages } : {}),
  };
}

export function formatCodeDeltaTable(
  delta: CodeDeltaReport,
  options: { baseline: string; current: string },
): string {
  const signed = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${Math.abs(v)}`;
  const cell = (t: string) => t.replaceAll("|", "\\|").replace(/[\r\n]/g, " ");
  const lines = [
    `| Production SLOC | ${cell(options.baseline)} | ${cell(options.current)} | Added | Removed | Net |`,
    "|---|---:|---:|---:|---:|---:|",
    `| **Core engine** | ${delta.baseline_loc} | ${delta.current_loc} | ${delta.added} | ${delta.removed} | **${signed(delta.net)}** |`,
    `| Uncounted production source | ${delta.uncounted_baseline_loc} | ${delta.uncounted_current_loc} | — | — | ${signed(delta.uncounted_current_loc - delta.uncounted_baseline_loc)} |`,
    ...delta.files.map(
      (f) =>
        `| \`${cell(f.path)}\` | ${f.before} | ${f.after} | ${f.added} | ${f.removed} | ${signed(f.after - f.before)} |`,
    ),
  ];
  const subs = Object.entries(delta.subsystems);
  if (subs.length > 0) {
    lines.push("", `Subsystems: ${subs.map(([k, v]) => `\`${k}\` ${v}`).join(" · ")}`);
  }
  return lines.join("\n");
}
