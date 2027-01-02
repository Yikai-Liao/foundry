// SPDX-License-Identifier: BSD-2-Clause

import { posix } from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { detectAstLang, extractProductionLines, isCommentKind, parseSourceAst } from "./ast.ts";
import { matchesAnyGlob, maxLocIsBlocking, type Policy } from "./policy.ts";

export function syntaxNoComments(node: SgNode): string {
  if (isCommentKind(String(node.kind()))) return "";
  if (node.isLeaf()) return node.text().replace(/^r#/, "");
  return node.children().map(syntaxNoComments).join("");
}

function decodeTsString(raw: string): string {
  return raw.replace(
    /\\(?:x([0-9a-fA-F]{2})|u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|([\s\S]))/g,
    (_, hex?: string, brace?: string, u16?: string, ch?: string) => {
      if (hex) return String.fromCharCode(Number.parseInt(hex, 16));
      if (brace) {
        const cp = Number.parseInt(brace, 16);
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : `\uFFFD`;
      }
      if (u16) return String.fromCharCode(Number.parseInt(u16, 16));
      return ch ?? "";
    },
  );
}

function tsLiteralValue(node: SgNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.kind() === "string") return decodeTsString(node.text().slice(1, -1));
  if (
    node.kind() === "template_string" &&
    !node.namedChildren().some((c) => c.kind() === "template_substitution")
  ) {
    return decodeTsString(node.text().slice(1, -1));
  }
  return undefined;
}

function isTypeOnlyTsImport(node: SgNode): boolean {
  if (node.children().some((c) => c.kind() === "type")) return true;
  const clause = node.children().find((c) => /^(?:import|export)_clause$/.test(String(c.kind())));
  if (
    !clause ||
    clause.children().some((c) => c.kind() === "identifier" || c.kind() === "namespace_import")
  ) {
    return false;
  }
  const specs = clause.findAll({
    rule: { any: [{ kind: "import_specifier" }, { kind: "export_specifier" }] },
  });
  return specs.length > 0 && specs.every((s) => s.children().some((c) => c.kind() === "type"));
}

export function extractTsImports(
  path: string,
  source: string,
): { specifier: string; runtime: boolean; line: number; col: number }[] {
  const root = parseSourceAst("ts", source, path).root();
  const out: { specifier: string; runtime: boolean; line: number; col: number }[] = [];
  for (const node of root.findAll({
    rule: {
      any: [
        { kind: "import_statement" },
        { kind: "export_statement" },
        { kind: "call_expression" },
      ],
    },
  })) {
    const pos = node.range().start;
    if (node.kind() === "call_expression") {
      const fn = node.field("function");
      if (fn?.kind() !== "import" && fn?.text() !== "require") continue;
      const spec = tsLiteralValue(node.field("arguments")?.namedChildren()[0]);
      if (spec !== undefined) {
        out.push({ specifier: spec, runtime: true, line: pos.line + 1, col: pos.column + 1 });
      }
    } else {
      const spec = tsLiteralValue(node.field("source"));
      if (spec !== undefined) {
        out.push({
          specifier: spec,
          runtime: !isTypeOnlyTsImport(node),
          line: pos.line + 1,
          col: pos.column + 1,
        });
      }
    }
  }
  return out;
}

function extractOtherImports(
  lang: "rust" | "go" | "python",
  source: string,
): { target: string; line: number; col: number }[] {
  const root = parseSourceAst(lang, source).root();
  if (lang === "rust") {
    return root.findAll({ rule: { kind: "use_declaration" } }).map((n) => ({
      target: syntaxNoComments(n.field("argument") ?? n),
      line: n.range().start.line + 1,
      col: n.range().start.column + 1,
    }));
  }
  if (lang === "go") {
    return root.findAll({ rule: { kind: "import_spec" } }).map((n) => ({
      target: (n.field("path")?.text() ?? "").replace(/^["`]|["`]$/g, ""),
      line: n.range().start.line + 1,
      col: n.range().start.column + 1,
    }));
  }
  return root
    .findAll({ rule: { any: [{ kind: "import_statement" }, { kind: "import_from_statement" }] } })
    .map((n) => ({
      target: n.text().replace(/\s+/g, " ").trim(),
      line: n.range().start.line + 1,
      col: n.range().start.column + 1,
    }));
}

export function checkBoundariesForFile(path: string, source: string, policy: Policy): string[] {
  const diagnostics: string[] = [];
  const lang = detectAstLang(path);

  for (const rule of policy.boundaries) {
    if (!matchesAnyGlob(path, rule.files)) continue;

    if ((lang === "cpp" || lang === "c") && rule.forbid_includes.length > 0) {
      const root = parseSourceAst(lang, source, path).root();
      for (const node of root.findAll({ rule: { kind: "preproc_include" } })) {
        const hdr = (node.field("path")?.text().trim() ?? "").replace(/^[<"]|[>"]$/g, "");
        if (rule.forbid_includes.some((pat) => new RegExp(pat).test(hdr))) {
          const p = node.range().start;
          diagnostics.push(
            `${path}:${p.line + 1}:${p.column + 1} [${rule.name}] Forbidden #include "${hdr}" (${rule.reason})`,
          );
        }
      }
    }

    if (lang === "ts") {
      const dir = posix.dirname(path);
      const prefix = rule.allow_relative_prefix?.replace(/\/?$/, "/");
      for (const imp of extractTsImports(path, source)) {
        const isRel = /^\.\.?(?:\/|$)/.test(imp.specifier);
        if (rule.forbid_imports.some((pat) => new RegExp(pat).test(imp.specifier))) {
          diagnostics.push(
            `${path}:${imp.line}:${imp.col} [${rule.name}] Forbidden import "${imp.specifier}" (${rule.reason})`,
          );
        }
        if (isRel && prefix) {
          const resolved = posix.normalize(posix.join(dir, imp.specifier));
          if (!resolved.startsWith(prefix) && `${resolved}/` !== prefix) {
            diagnostics.push(
              `${path}:${imp.line}:${imp.col} [${rule.name}] Relative import "${imp.specifier}" escapes ${prefix} (${rule.reason})`,
            );
          }
        } else if (!isRel && rule.allow_external && imp.runtime) {
          if (!rule.allow_external.includes(imp.specifier)) {
            diagnostics.push(
              `${path}:${imp.line}:${imp.col} [${rule.name}] External import "${imp.specifier}" not in allowlist (${rule.reason})`,
            );
          }
        }
      }
    } else if (
      (lang === "rust" || lang === "go" || lang === "python") &&
      rule.forbid_imports.length > 0
    ) {
      for (const imp of extractOtherImports(lang, source)) {
        if (rule.forbid_imports.some((pat) => new RegExp(pat).test(imp.target))) {
          diagnostics.push(
            `${path}:${imp.line}:${imp.col} [${rule.name}] Forbidden import "${imp.target}" (${rule.reason})`,
          );
        }
      }
    }

    if (rule.forbid_patterns.length > 0) {
      const lines = source.split("\n");
      for (const pat of rule.forbid_patterns) {
        const re = new RegExp(pat);
        lines.forEach((line, idx) => {
          if (re.test(line)) {
            diagnostics.push(
              `${path}:${idx + 1}:1 [${rule.name}] Forbidden pattern /${pat}/ (${rule.reason})`,
            );
          }
        });
      }
    }
  }

  if (maxLocIsBlocking(policy) && policy.max_loc.some((r) => matchesAnyGlob(path, r.files))) {
    const prodLoc = extractProductionLines(path, source).length;
    for (const locRule of policy.max_loc) {
      if (!matchesAnyGlob(path, locRule.files)) continue;
      if (prodLoc > locRule.max_lines) {
        diagnostics.push(
          `${path}:1:1 [${locRule.name}] File has ${prodLoc} production SLOC, exceeding max ${locRule.max_lines} (${locRule.reason})`,
        );
      }
    }
  }
  return diagnostics;
}

function resolveTsTarget(
  dir: string,
  specifier: string,
  has: (path: string) => boolean,
): string | undefined {
  const base = posix.normalize(posix.join(dir, specifier));
  const candidates = [base];
  if (/\.[cm]?js$/.test(base)) {
    const stem = base.slice(0, -2);
    candidates.push(`${stem}ts`);
    if (base.endsWith(".js")) candidates.push(`${stem}tsx`);
  } else if (base.endsWith(".jsx")) {
    candidates.push(`${base.slice(0, -3)}tsx`);
  } else {
    candidates.push(
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mts`,
      `${base}.cts`,
      `${base}/index.ts`,
      `${base}/index.mts`,
      `${base}/index.cts`,
    );
  }
  return candidates.find(has);
}

export function checkTypeScriptCycles(tsSources: ReadonlyMap<string, string>): string[] {
  const edges = new Map<string, { target: string; line: number; col: number }[]>();
  for (const [path, source] of tsSources) {
    const dir = posix.dirname(path);
    const local: { target: string; line: number; col: number }[] = [];
    for (const imp of extractTsImports(path, source)) {
      if (!imp.runtime || !/^\.\.?(?:\/|$)/.test(imp.specifier)) continue;
      const target = resolveTsTarget(dir, imp.specifier, (p) => tsSources.has(p));
      if (target) local.push({ target, line: imp.line, col: imp.col });
    }
    edges.set(path, local);
  }
  const state = new Map<string, 1 | 2>();
  const seen = new Set<string>();
  const diagnostics: string[] = [];
  const visit = (node: string, stack: string[]) => {
    state.set(node, 1);
    for (const { target, line, col } of edges.get(node) ?? []) {
      if (state.get(target) === 1) {
        const ring = stack.slice(stack.indexOf(target));
        const key = [...ring].sort().join("->");
        if (!seen.has(key)) {
          seen.add(key);
          diagnostics.push(
            `${node}:${line}:${col} [ts-cycle] Circular runtime import: ${ring.join(" -> ")} -> ${target}`,
          );
        }
      } else if (!state.has(target)) {
        visit(target, [...stack, target]);
      }
    }
    state.set(node, 2);
  };
  for (const path of [...edges.keys()].sort()) {
    if (!state.has(path)) visit(path, [path]);
  }
  return diagnostics;
}
