// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import cLang from "@ast-grep/lang-c";
import cppLang from "@ast-grep/lang-cpp";
import goLang from "@ast-grep/lang-go";
import pythonLang from "@ast-grep/lang-python";
import rustLang from "@ast-grep/lang-rust";
import { Lang, parse, registerDynamicLanguage, type SgNode } from "@ast-grep/napi";

interface DynamicLangMod {
  readonly libraryPath: string;
  readonly extensions: string[];
  readonly languageSymbol?: string;
  readonly expandoChar?: string;
}

const PREBUILD_OS: Record<string, string> = {
  darwin: "macOS",
  linux: "Linux",
  win32: "Windows",
};
const PREBUILD_ARCH: Record<string, string> = {
  x64: "X64",
  arm64: "ARM64",
};

let registered = false;

function resolvePrebuildPath(pkgDir: string): string | undefined {
  const os = PREBUILD_OS[process.platform];
  const arch = PREBUILD_ARCH[process.arch];
  if (!os || !arch) return undefined;
  const candidate = join(pkgDir, "prebuilds", `prebuild-${os}-${arch}`, "parser.so");
  return existsSync(candidate) ? candidate : undefined;
}

function portableLang(pkgName: string, mod: DynamicLangMod): DynamicLangMod {
  try {
    if (existsSync(mod.libraryPath)) return mod;
  } catch {
    // Relocated AOT binary: build-time __dirname no longer exists; resolve beside process.execPath.
  }
  const candidates = [
    join(dirname(process.execPath), "node_modules", pkgName),
    join(dirname(process.execPath), "../node_modules", pkgName),
    join(process.cwd(), "node_modules", pkgName),
  ];
  for (const dir of candidates) {
    const resolved = resolvePrebuildPath(dir);
    if (resolved) {
      return {
        libraryPath: resolved,
        extensions: mod.extensions,
        languageSymbol: mod.languageSymbol,
        expandoChar: mod.expandoChar,
      };
    }
  }
  return mod;
}

export function ensureAstLanguages(): void {
  if (registered) return;
  registerDynamicLanguage({
    c: portableLang("@ast-grep/lang-c", cLang as DynamicLangMod),
    cpp: portableLang("@ast-grep/lang-cpp", cppLang as DynamicLangMod),
    go: portableLang("@ast-grep/lang-go", goLang as DynamicLangMod),
    python: portableLang("@ast-grep/lang-python", pythonLang as DynamicLangMod),
    rust: portableLang("@ast-grep/lang-rust", rustLang as DynamicLangMod),
  });
  registered = true;
}

export type SupportedAstLang = "c" | "cpp" | "rust" | "go" | "python" | "ts";

export function detectAstLang(path: string): SupportedAstLang | undefined {
  const ext = extname(path).toLowerCase();
  switch (ext) {
    case ".c":
      return "c";
    case ".cpp":
    case ".cc":
    case ".cxx":
    case ".hpp":
    case ".hh":
    case ".hxx":
    case ".h":
      return "cpp";
    case ".rs":
      return "rust";
    case ".go":
      return "go";
    case ".py":
      return "python";
    case ".ts":
    case ".mts":
    case ".cts":
    case ".tsx":
      return "ts";
    default:
      return undefined;
  }
}

export function parseSourceAst(lang: SupportedAstLang, source: string, path = "") {
  ensureAstLanguages();
  const target = lang === "ts" ? (path.endsWith(".tsx") ? Lang.Tsx : Lang.TypeScript) : lang;
  return parse(target, source);
}

export function isCommentKind(kind: string): boolean {
  return kind === "comment" || kind.endsWith("_comment");
}

export function findCommentNodes(root: SgNode, lang: SupportedAstLang): SgNode[] {
  return lang === "rust"
    ? root.findAll({ rule: { any: [{ kind: "line_comment" }, { kind: "block_comment" }] } })
    : root.findAll({ rule: { kind: "comment" } });
}

function isRustTestAttr(attribute: SgNode): boolean {
  const text = attribute.text().replace(/\s+/g, "");
  if (/^#!?\[(?:test|tokio::test|cfg\(test\))\]$/.test(text)) return true;
  const m = text.match(/^#!?\[cfg\((?:all|any)\((.*)\)\)\]$/);
  if (!m) return false;
  const body = m[1]!;
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "(") depth++;
    else if (body[i] === ")") depth--;
    else if (body[i] === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.includes("test");
}

function countNewlines(source: string, start: number, end: number): number {
  let n = 0;
  for (let i = start; i < end; i++) {
    if (source.charCodeAt(i) === 10) n++;
  }
  return n;
}

const STATEMENT_CONTAINERS = new Set([
  "translation_unit",
  "preproc_ifdef",
  "preproc_if",
  "declaration_list",
  "field_declaration_list",
  "compound_statement",
  "statement_block",
  "program",
  "source_file",
  "block",
  "module",
]);

/**
 * Extract normalized production source lines with comments, blank lines, and Rust test items/modules
 * stripped via native Tree-sitter span queries, and multi-statement packed lines split at AST sibling
 * statement boundaries so horizontal line-packing yields zero LOC reduction.
 */
export function extractProductionSource(
  path: string,
  source: string,
): { lines: string[]; rustTestSubmodules: string[] } {
  const lang = detectAstLang(path);
  if (!lang) {
    const lines = source
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#") && !l.startsWith("//"));
    return { lines, rustTestSubmodules: [] };
  }
  const root = parseSourceAst(lang, source, path).root();
  if (
    lang === "rust" &&
    root.children().some((c) => c.kind() === "inner_attribute_item" && isRustTestAttr(c))
  ) {
    return { lines: [], rustTestSubmodules: [] };
  }

  const spans: Array<[number, number]> = [];
  for (const c of findCommentNodes(root, lang)) {
    const r = c.range();
    spans.push([r.start.index, r.end.index]);
  }

  const rustTestSubmodules: string[] = [];
  if (lang === "rust") {
    for (const attr of root.findAll({ rule: { kind: "attribute_item" } })) {
      if (!isRustTestAttr(attr)) continue;
      let first: SgNode = attr;
      for (let p = attr.prev(); p; p = p.prev()) {
        const k = String(p.kind());
        if (k === "attribute_item") first = p;
        else if (!isCommentKind(k)) break;
      }
      let target: SgNode | null = attr.next();
      while (target) {
        const k = String(target.kind());
        if (k !== "attribute_item" && !isCommentKind(k)) break;
        target = target.next();
      }
      if (target && target.kind() === "mod_item" && !target.field("body")) {
        const modName = target.field("name")?.text().replace(/^r#/, "");
        if (modName && !rustTestSubmodules.includes(modName)) rustTestSubmodules.push(modName);
      }
      spans.push([first.range().start.index, (target ?? attr).range().end.index]);
    }
  }

  // Split horizontally packed sibling statements inside statement/declaration containers.
  const splitOffsets = new Set<number>();
  const collectSplits = (node: SgNode) => {
    const kind = String(node.kind());
    if (STATEMENT_CONTAINERS.has(kind)) {
      let prevNamed: SgNode | null = null;
      for (const child of node.namedChildren()) {
        const ck = String(child.kind());
        if (isCommentKind(ck) || ck === "attribute_item") continue;
        if (prevNamed && prevNamed.range().end.line === child.range().start.line) {
          splitOffsets.add(child.range().start.index);
        }
        prevNamed = child;
      }
    }
    for (const child of node.namedChildren()) collectSplits(child);
  };
  collectSplits(root);

  let working = source;
  if (splitOffsets.size > 0) {
    const sortedSplits = [...splitOffsets].sort((a, b) => a - b);
    // Shift erase spans alongside inserted newlines, or apply splits while slicing below.
    const chars: string[] = [];
    let prev = 0;
    const shiftedSpans: Array<[number, number]> = spans.map(([s, e]) => [s, e]);
    let shift = 0;
    for (const off of sortedSplits) {
      if (spans.some(([s, e]) => off >= s && off <= e)) continue;
      chars.push(source.slice(prev, off), "\n");
      prev = off;
      for (const sp of shiftedSpans) {
        if (sp[0] >= off + shift) sp[0] += 1;
        if (sp[1] >= off + shift) sp[1] += 1;
      }
      shift += 1;
    }
    chars.push(source.slice(prev));
    working = chars.join("");
    spans.splice(0, spans.length, ...shiftedSpans);
  }

  let erased = working;
  if (spans.length > 0) {
    spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const parts: string[] = [];
    let cursor = 0;
    let [curS, curE] = spans[0]!;
    for (let i = 1; i < spans.length; i++) {
      const [s, e] = spans[i]!;
      if (s <= curE) curE = Math.max(curE, e);
      else {
        if (curS > cursor) parts.push(working.slice(cursor, curS));
        const nl = countNewlines(working, curS, curE);
        parts.push(nl > 0 ? "\n".repeat(nl) : " ");
        cursor = curE;
        curS = s;
        curE = e;
      }
    }
    if (curS > cursor) parts.push(working.slice(cursor, curS));
    const nl = countNewlines(working, curS, curE);
    parts.push(nl > 0 ? "\n".repeat(nl) : " ");
    cursor = curE;
    if (cursor < working.length) parts.push(working.slice(cursor));
    erased = parts.join("");
  }

  const lines = erased
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return { lines, rustTestSubmodules };
}

export function extractProductionLines(path: string, source: string): string[] {
  return extractProductionSource(path, source).lines;
}
