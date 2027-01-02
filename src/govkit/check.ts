// SPDX-License-Identifier: BSD-2-Clause

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { parse as parseToml } from "smol-toml";
import {
  detectAstLang,
  extractProductionLines,
  findCommentNodes,
  isCommentKind,
  parseSourceAst,
} from "./ast.ts";
import { verifyGitCommit } from "./changes.ts";
import { checkBoundariesForFile, checkTypeScriptCycles, syntaxNoComments } from "./imports.ts";
import { loadPolicy, matchesAnyGlob, maxLocIsBlocking, type Policy } from "./policy.ts";

export { checkBoundariesForFile, checkTypeScriptCycles };

const cLeading = /^(?:\uFEFF)?(?:#![^\n]*\n)?(?:\s*(?:\/\/[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/))*/;
const hashLeading = /^(?:\uFEFF)?(?:#![^\n]*\n)?(?:\s*#[^\n]*(?:\n|$))*/;
const htmlLeading = /^(?:\uFEFF)?(?:\s*<!--[\s\S]*?-->)*/;

export function checkSpdxHeader(path: string, source: string, spdx: string): string[] {
  const isHtml = /\.(?:html|vue|svg)$/.test(path);
  const isHash = /\.(?:py|sh|yml|yaml|toml|cmake)$|(?:^|\/)(?:CMakeLists\.txt|Dockerfile)$/.test(
    path,
  );
  const pattern = isHtml ? htmlLeading : isHash ? hashLeading : cLeading;
  const header = pattern.exec(source)?.[0] ?? "";
  const escaped = spdx.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const exactRe = new RegExp(`SPDX-License-Identifier:\\s*${escaped}(?:\\s|\\*\\/|-->|$)`);
  if (!exactRe.test(header)) {
    return [`${path}:1:1 [license-header] Missing exact SPDX-License-Identifier: ${spdx}`];
  }
  return [];
}

function rustAttrArgs(tree: SgNode): SgNode[][] {
  const args: SgNode[][] = [[]];
  for (const tok of tree.children().slice(1, -1)) {
    if (tok.kind() === ",") args.push([]);
    else if (!isCommentKind(String(tok.kind()))) args.at(-1)!.push(tok);
  }
  return args.filter((a) => a.length > 0);
}

function rustLintLists(tokens: SgNode[]): SgNode[][][] {
  const [name, tree] = tokens;
  if (!name || tree?.kind() !== "token_tree") return [];
  const head = syntaxNoComments(name);
  if (head === "allow" || head === "expect") return [rustAttrArgs(tree)];
  return head === "cfg_attr" ? rustAttrArgs(tree).slice(1).flatMap(rustLintLists) : [];
}

function hasNonEmptyRustReason(args: SgNode[][]): boolean {
  return args.some(([k, eq, val]) => {
    if (!k || syntaxNoComments(k) !== "reason" || eq?.kind() !== "=" || !val) return false;
    const raw = val.text();
    const match = /^r#*"([\s\S]*)"#*$/.exec(raw) ?? /^"([\s\S]*)"$/.exec(raw);
    return Boolean(match?.[1]?.trim());
  });
}

const rustBroadGroups = new Set([
  "warnings",
  "clippy::all",
  "clippy::style",
  "clippy::restriction",
  "rust_2024_compatibility",
]);
const rustSafetyLints = new Set([
  "clippy::missing_safety_doc",
  "clippy::undocumented_unsafe_blocks",
  "unsafe_op_in_unsafe_fn",
]);
const rustLocalScopes = new Set([
  "expression_statement",
  "function_item",
  "function_signature_item",
  "let_declaration",
]);

export function checkLintSuppressions(path: string, source: string): string[] {
  const lang = detectAstLang(path);
  if (!lang) return [];
  const root = parseSourceAst(lang, source, path).root();
  const diagnostics: string[] = [];
  const comments = lang === "rust" ? [] : findCommentNodes(root, lang);

  if (lang === "cpp" || lang === "c") {
    const commentLines = new Set<number>();
    for (const c of comments) {
      const text = c.text();
      const line = c.range().start.line + 1;
      commentLines.add(line);
      if (/\bNOLINT(?:NEXTLINE|BEGIN)?\b/.test(text)) {
        if (!/\bNOLINT(?:NEXTLINE|BEGIN)?\([^)]+\)\s*(?:\/\/|--|:)\s*\S+/.test(text)) {
          diagnostics.push(
            `${path}:${line}:1 [lint-suppression] NOLINT requires specific check and reason: NOLINT(check) -- reason`,
          );
        }
      }
    }
    for (const pre of root.findAll({ rule: { kind: "preproc_call" } })) {
      const text = pre.text();
      if (!/#\s*pragma\s+(?:clang|GCC)\s+diagnostic\s+ignored\b/.test(text)) continue;
      const line = pre.range().start.line + 1;
      const inlineReason = /\/\/\s*\S+|\/\*\s*\S+/.test(text);
      if (!inlineReason && !commentLines.has(line - 1)) {
        diagnostics.push(
          `${path}:${line}:1 [lint-suppression] #pragma diagnostic ignored requires an inline or preceding reason comment`,
        );
      }
    }
  } else if (lang === "rust") {
    for (const node of root.findAll({
      rule: { any: [{ kind: "attribute_item" }, { kind: "inner_attribute_item" }] },
    })) {
      const attr = node.namedChildren().find((c) => c.kind() === "attribute");
      if (!attr) continue;
      const loc = `${path}:${node.range().start.line + 1}:${node.range().start.column + 1}`;
      for (const args of rustLintLists(
        attr.children().filter((c) => !isCommentKind(String(c.kind()))),
      )) {
        const names = args.map((a) => a.map(syntaxNoComments).join(""));
        const broad = names.find((n) => rustBroadGroups.has(n));
        if (broad) {
          diagnostics.push(
            `${loc} [lint-suppression] Name individual Rust lints instead of suppressing ${broad}`,
          );
        }
        if (node.kind() === "inner_attribute_item") {
          diagnostics.push(
            `${loc} [lint-suppression] Module/crate-wide #![allow/expect] is forbidden`,
          );
        } else if (!hasNonEmptyRustReason(args)) {
          diagnostics.push(`${loc} [lint-suppression] #[allow/expect] requires reason = "..."`);
        } else if (names.some((n) => rustSafetyLints.has(n))) {
          const target = node
            .nextAll()
            .find(
              (n) =>
                n.isNamed() && !isCommentKind(String(n.kind())) && n.kind() !== "attribute_item",
            );
          if (!target || !rustLocalScopes.has(String(target.kind()))) {
            diagnostics.push(
              `${loc} [lint-suppression] Safety lints must be scoped to a function or statement`,
            );
          }
        }
      }
    }
  } else if (lang === "python") {
    for (const c of comments) {
      const text = c.text();
      const line = c.range().start.line + 1;
      if (/#\s*type:\s*ignore(?!\[[a-zA-Z0-9_,-]+\])/.test(text)) {
        diagnostics.push(
          `${path}:${line}:1 [lint-suppression] Bare "# type: ignore" is forbidden; specify "# type: ignore[code]"`,
        );
      }
      if (/#\s*noqa\b/.test(text) && !/#\s*noqa:\s*[A-Z0-9]+[^\n]*-\s*\S+/.test(text)) {
        diagnostics.push(
          `${path}:${line}:1 [lint-suppression] "# noqa" must specify rule code and "- reason"`,
        );
      }
    }
  } else if (lang === "ts") {
    for (const c of comments) {
      const text = c.text();
      const line = c.range().start.line + 1;
      if (/@ts-(?:ignore|nocheck)\b/.test(text)) {
        diagnostics.push(
          `${path}:${line}:1 [lint-suppression] @ts-ignore/@ts-nocheck is forbidden`,
        );
      }
      if (/biome-ignore\s+\S+/.test(text) && !/biome-ignore\s+[^:]+:\s*\S+/.test(text)) {
        diagnostics.push(
          `${path}:${line}:1 [lint-suppression] biome-ignore requires an explicit ": reason"`,
        );
      }
    }
  }
  return diagnostics;
}

async function checkSymlinks(
  repoRoot: string,
  symlinks: Record<string, string>,
): Promise<string[]> {
  const out: string[] = [];
  for (const [link, expected] of Object.entries(symlinks)) {
    const full = join(repoRoot, link);
    const st = await lstat(full).catch(() => null);
    const targetSt = await lstat(join(dirname(full), expected)).catch(() => null);
    const ok =
      Boolean(st?.isSymbolicLink()) && (await readlink(full)) === expected && targetSt !== null;
    if (!ok) out.push(`${link}:1:1 [symlink] Expected symbolic link -> ${expected}`);
  }
  return out;
}

async function checkDirectoryAllowlists(repoRoot: string, policy: Policy): Promise<string[]> {
  const out: string[] = [];
  for (const rule of policy.directory_allowlists) {
    const entries = await readdir(join(repoRoot, rule.dir), { withFileTypes: true }).catch(
      () => [],
    );
    const allowed = new Set(rule.allow_files);
    for (const entry of entries) {
      if (entry.isDirectory()) {
        out.push(
          `${rule.dir}/${entry.name}:1:1 [${rule.name}] Unexpected subdirectory in ${rule.dir} (${rule.reason})`,
        );
      } else if (
        rule.extensions.some((ext) => entry.name.endsWith(ext)) &&
        !allowed.has(entry.name)
      ) {
        out.push(
          `${rule.dir}/${entry.name}:1:1 [${rule.name}] Unauthorized file "${entry.name}" in ${rule.dir} (${rule.reason})`,
        );
      }
    }
  }
  return out;
}

async function checkToolchainPins(
  repoRoot: string,
  paths: readonly string[],
  policy: Policy,
): Promise<string[]> {
  const out: string[] = [];
  if (policy.pins.uv_lock) {
    if (!existsSync(join(repoRoot, "pyproject.toml"))) {
      out.push("pyproject.toml:1:1 [pin-sync] Missing pyproject.toml required by pins.uv_lock");
    }
    if (!existsSync(join(repoRoot, "uv.lock"))) {
      out.push("uv.lock:1:1 [pin-sync] Missing uv.lock required by pins.uv_lock");
    }
  }
  if (!policy.pins.bun_package_manager) return out;
  const pkgRaw = await readFile(join(repoRoot, "package.json"), "utf8").catch(() => null);
  if (!pkgRaw) return [...out, "package.json:1:1 [pin-sync] Missing package.json"];
  const pkg = JSON.parse(pkgRaw) as { packageManager?: string };
  const expected = /^bun@(.+)$/.exec(pkg.packageManager ?? "")?.[1];
  if (!expected) {
    return [...out, 'package.json:1:1 [pin-sync] Missing "packageManager": "bun@<version>"'];
  }
  for (const rel of paths) {
    if (!rel.startsWith(".github/") || !rel.endsWith(".yml")) continue;
    const text = await readFile(join(repoRoot, rel), "utf8").catch(() => "");
    text.split("\n").forEach((line, idx) => {
      const m = /bun-version:\s*["']?([^"'\s#]+)["']?/.exec(line);
      if (m && m[1] !== expected) {
        out.push(
          `${rel}:${idx + 1}:1 [pin-sync] bun-version "${m[1]}" diverges from package.json bun@${expected}`,
        );
      }
      const curlM = /bun-v(\d+\.\d+\.\d+)/.exec(line);
      if (curlM && curlM[1] !== expected) {
        out.push(
          `${rel}:${idx + 1}:1 [pin-sync] bun-v${curlM[1]} diverges from package.json bun@${expected}`,
        );
      }
    });
  }
  return out;
}

/** Check the working tree, comparing legacy SLOC against baseRef (HEAD by default).
 * An invalid legacy baseline commit rejects the check.
 */
export async function checkRepositoryGovernance(
  repoRoot: string,
  options?: { baseRef?: string },
): Promise<{
  ok: boolean;
  checkedFiles: number;
  diagnostics: string[];
  advisories: string[];
  uncountedProdLoc: number;
}> {
  const policy = loadPolicy(repoRoot);
  const legacy = policy.code.legacy;
  const paths = [
    ...new Set(
      execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd: repoRoot,
        encoding: "utf8",
      })
        .split("\0")
        .filter(Boolean),
    ),
  ].sort();

  const diagnostics: string[] = [
    ...(await checkSymlinks(repoRoot, policy.symlinks)),
    ...(await checkDirectoryAllowlists(repoRoot, policy)),
    ...(await checkToolchainPins(repoRoot, paths, policy)),
  ];
  const advisories: string[] = [];
  const benchmarkIdentifiers = new Set<string>();
  const collectIdentifiers = (value: unknown, catalogRoot = false): void => {
    if (Array.isArray(value)) {
      for (const entry of value) collectIdentifiers(entry);
    } else if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        if (catalogRoot && (key === "implementations" || key === "axes")) continue;
        if (["id", "name", "label"].includes(key) && typeof entry === "string") {
          const identifier = entry.trim();
          if (identifier) benchmarkIdentifiers.add(identifier);
        }
        collectIdentifiers(entry);
      }
    }
  };
  if (policy.code.anti_specialization?.forbid_bench_identifiers) {
    for (const catalogPath of paths.filter((p) => /(?:^|\/)catalog\.toml$/.test(p))) {
      const st = await lstat(join(repoRoot, catalogPath)).catch(() => null);
      if (!st?.isFile()) continue;
      try {
        collectIdentifiers(parseToml(await readFile(join(repoRoot, catalogPath), "utf8")), true);
      } catch (error) {
        diagnostics.push(
          `${catalogPath}:1:1 [anti-specialization] Cannot read catalog identifiers (${String(error)})`,
        );
      }
    }
  }
  const antiTerms = [
    ...(policy.code.anti_specialization?.forbidden_terms ?? []),
    ...(policy.code.anti_specialization?.forbid_bench_identifiers ? [...benchmarkIdentifiers] : []),
  ];
  const antiPatterns = antiTerms.map(
    (term) =>
      [
        term,
        new RegExp(
          `(?<![A-Za-z0-9_])${term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`,
          "i",
        ),
      ] as const,
  );

  const tsSources = new Map<string, string>();
  let checkedFiles = 0;
  let uncountedProdLoc = 0;
  let currentLegacyLoc = 0;
  await Promise.all(
    paths.map(async (relPath) => {
      const fullPath = join(repoRoot, relPath);
      const st = await lstat(fullPath).catch(() => null);
      if (!st?.isFile() || st.isSymbolicLink()) return;
      const source = await readFile(fullPath, "utf8").catch(() => null);
      if (source === null) return;
      checkedFiles++;
      const isTopLevelCore =
        matchesAnyGlob(relPath, policy.code.core) && !matchesAnyGlob(relPath, policy.code.exclude);
      const isLanguageCore = Object.values(policy.code.languages).some(
        (scope) => matchesAnyGlob(relPath, scope.core) && !matchesAnyGlob(relPath, scope.exclude),
      );
      const isCore = isTopLevelCore || isLanguageCore;
      const productionLoc = detectAstLang(relPath)
        ? extractProductionLines(relPath, source).length
        : 0;
      if (!isCore && !matchesAnyGlob(relPath, policy.code.exclude)) {
        uncountedProdLoc += productionLoc;
      }
      if (legacy && matchesAnyGlob(relPath, legacy.globs)) {
        currentLegacyLoc += productionLoc;
      }
      if (isCore && antiPatterns.length > 0) {
        for (const [term, pattern] of antiPatterns) {
          if (pattern.test(source)) {
            diagnostics.push(
              `${relPath}:1:1 [anti-specialization] Forbidden benchmark-specific term "${term}" in code.core`,
            );
          }
        }
      }
      if (!maxLocIsBlocking(policy)) {
        for (const rule of policy.max_loc) {
          if (!matchesAnyGlob(relPath, rule.files)) continue;
          const prodLoc = extractProductionLines(relPath, source).length;
          if (prodLoc > rule.max_lines) {
            advisories.push(
              `${relPath}:1:1 [${rule.name}] advisory SLOC ${prodLoc} exceeds max ${rule.max_lines} (${rule.reason})`,
            );
          }
        }
      }
      if (
        policy.license &&
        matchesAnyGlob(relPath, policy.license.include) &&
        !matchesAnyGlob(relPath, policy.license.exclude)
      ) {
        diagnostics.push(...checkSpdxHeader(relPath, source, policy.license.spdx));
      }
      if (
        policy.lint_suppression.enabled &&
        !matchesAnyGlob(relPath, policy.lint_suppression.exclude)
      ) {
        diagnostics.push(...checkLintSuppressions(relPath, source));
      }
      if (detectAstLang(relPath) === "ts") {
        tsSources.set(relPath.replaceAll("\\", "/"), source);
      }
      diagnostics.push(...checkBoundariesForFile(relPath, source, policy));
    }),
  );
  if (policy.phase === "refactor" && legacy?.globs.length) {
    const baseSha = verifyGitCommit(repoRoot, options?.baseRef ?? "HEAD")!;
    const baselineLegacy = execFileSync("git", ["ls-tree", "-r", "-z", baseSha], {
      cwd: repoRoot,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean)
      .flatMap((entry) => {
        const tab = entry.indexOf("\t");
        const meta = entry.slice(0, tab);
        const path = entry.slice(tab + 1);
        return meta.startsWith("100") && path && matchesAnyGlob(path, legacy.globs) ? [path] : [];
      });
    let baselineCount = 0;
    for (const path of baselineLegacy) {
      const source = execFileSync("git", ["show", `${baseSha}:${path}`], {
        cwd: repoRoot,
        encoding: "utf8",
      });
      baselineCount += extractProductionLines(path, source).length;
    }
    if (currentLegacyLoc > baselineCount)
      diagnostics.push(
        `[legacy-monotonicity] Legacy production SLOC grew from ${baselineCount} to ${currentLegacyLoc}`,
      );
    if (legacy.max_lines !== undefined && currentLegacyLoc > legacy.max_lines)
      diagnostics.push(
        `[legacy-budget] Legacy production SLOC ${currentLegacyLoc} exceeds max ${legacy.max_lines}`,
      );
  }
  diagnostics.push(...checkTypeScriptCycles(tsSources));
  const sorted = [...new Set(diagnostics)].sort();
  return {
    ok: sorted.length === 0,
    checkedFiles,
    uncountedProdLoc,
    diagnostics: sorted,
    advisories: [...new Set(advisories)].sort(),
  };
}
