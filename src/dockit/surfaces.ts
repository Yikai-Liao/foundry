// SPDX-License-Identifier: BSD-2-Clause
// Polyglot Tree-sitter public API symbol extraction and signature diffing.

import type { SgNode } from "@ast-grep/napi";
import { z } from "zod";
import * as A from "../govkit/ast.ts";
import { matchesAnyGlob } from "../govkit/policy.ts";

export type SymbolKind = "type" | "fn" | "const";
export interface PublicSymbol {
  lang: A.SupportedAstLang;
  kind: SymbolKind;
  name: string;
  signature: string;
  file: string;
  line: number;
}
export interface SymbolDiff {
  added: PublicSymbol[];
  removed: PublicSymbol[];
  changed: { before: PublicSymbol; after: PublicSymbol }[];
}

const PG1 = "cpp/include/**/*.hpp|cpp/include/**/*.h|include/**/*.hpp|include/**/*.h";
const PG2 = "rust/*/src/lib.rs|src/lib.rs|src/index.ts|*.go|pkg/**/*.go|python/*/__init__.py";
export const DEFAULT_PUBLIC_GLOBS = `${PG1}|${PG2}`.split("|");
export const DEFAULT_EXCLUDE_GLOBS =
  "**/detail/**|**/internal/**|**/*_test.go|**/*.test.ts|**/tests/**".split("|");
const ne = z.string().min(1);
export const surfaceOptionsSchema = z.strictObject({
  public_files: z.array(ne).min(1).default(DEFAULT_PUBLIC_GLOBS),
  exclude_files: z.array(ne).default(DEFAULT_EXCLUDE_GLOBS),
});
export type SurfaceOptions = z.input<typeof surfaceOptionsSchema>;

const txt = (n?: SgNode | null) => (n ? n.text().trim() : "");
const kid = (n: SgNode, re: RegExp) => n.namedChildren().find((c) => re.test(String(c.kind())));
const idOf = (n: SgNode) => txt(kid(n, /^(?:type_|field_|namespace_)?identifier$/));

function cleanSig(outer: SgNode, lang: A.SupportedAstLang, src: string, stop?: number): string {
  const [s0, e0] = [outer.range().start.index, stop ?? outer.range().end.index];
  const chars = [...src.slice(s0, e0)];
  for (const c of A.findCommentNodes(outer, lang)) {
    const [cs, ce] = [Math.max(s0, c.range().start.index), Math.min(e0, c.range().end.index)];
    for (let i = cs; i < ce; i++) chars[i - s0] = " ";
  }
  return chars.join("").replace(/\s+/g, " ").replace(/\s*;$/, "").trim();
}

function inParamList(node: SgNode, ceiling: SgNode): boolean {
  for (let p = node.parent(); p && p.id() !== ceiling.id(); p = p.parent())
    if (p.kind() === "parameter_list") return true;
  return false;
}

function hasRustTestGate(node: SgNode): boolean {
  for (let p = node.prev(); p; p = p.prev()) {
    const k = String(p.kind());
    if (A.isCommentKind(k)) continue;
    if (k !== "attribute_item") break;
    if (/^#!?\[(?:test|tokio::test|cfg\(test\))\]$/.test(p.text().replace(/\s+/g, ""))) return true;
  }
  return false;
}

export function extractPublicSymbols(file: string, src: string): PublicSymbol[] {
  const lang = A.detectAstLang(file);
  if (!lang || src.includes("\0")) return [];
  const root = A.parseSourceAst(lang, src, file).root();
  const out: PublicSymbol[] = [];
  const push = (kind: SymbolKind, name: string, outer: SgNode, stop?: number) => {
    if (!name) return;
    const [signature, line] = [cleanSig(outer, lang, src, stop), outer.range().start.line + 1];
    out.push({ lang, kind, name, signature, file, line });
  };

  if (lang === "cpp" || lang === "c") {
    const walkCpp = (box: SgNode, ns: string) => {
      for (const node of box.namedChildren()) {
        const k = String(node.kind());
        if (/^preproc_if|^preproc_el|^linkage_specification$/.test(k)) {
          walkCpp(kid(node, /^declaration_list$/) ?? node, ns);
        } else if (k === "namespace_definition") {
          const id = txt(kid(node, /namespace/));
          if (!id || id.split("::").some((s) => /^(?:detail|internal|impl)$/i.test(s))) continue;
          const body = kid(node, /^declaration_list$/);
          if (body) walkCpp(body, `${ns}${id}::`);
        } else {
          const inner = k === "template_declaration" ? (node.namedChildren().at(-1) ?? node) : node;
          const [ik, body] = [String(inner.kind()), kid(inner, /_list$|^compound_statement$/)];
          if (/^(?:struct|class|enum)_specifier$/.test(ik)) {
            if (body) push("type", `${ns}${idOf(inner)}`, node, body.range().start.index);
          } else if (ik === "alias_declaration" || ik === "type_definition") {
            const nm = txt(inner.find({ rule: { kind: "type_identifier" } }));
            if (nm) push("type", `${ns}${nm}`, node);
          } else if (ik === "function_definition" || ik === "declaration") {
            const fds = inner.findAll({ rule: { kind: "function_declarator" } });
            const topFds = fds.filter((d) => !inParamList(d, inner));
            if (topFds.length > 0) {
              for (const fd of topFds) {
                const fnm = txt(fd.namedChildren()[0]);
                if (fnm) push("fn", `${ns}${fnm}`, node, body?.range().start.index);
              }
            } else if (ik === "declaration" && /\bconst(?:expr|eval)?\b/.test(inner.text())) {
              const cid = txt(inner.find({ rule: { kind: "identifier" } }));
              if (cid) push("const", `${ns}${cid}`, node);
            }
          }
        }
      }
    };
    walkCpp(root, "");
  } else if (lang === "rust") {
    const walkRs = (box: SgNode, ns: string) => {
      for (const n of box.namedChildren()) {
        if (txt(kid(n, /^visibility_modifier$/)) !== "pub" || hasRustTestGate(n)) continue;
        const [k, nm, body] = [String(n.kind()), idOf(n), kid(n, /_list$|^block$/)];
        if (k === "mod_item" && nm && body) walkRs(body, `${ns}${nm}::`);
        else if (k === "function_item") push("fn", `${ns}${nm}`, n, body?.range().start.index);
        else if (/^(?:struct|enum|trait|type)_item$/.test(k))
          push("type", `${ns}${nm}`, n, body?.range().start.index);
        else if (k === "const_item" || k === "static_item") push("const", `${ns}${nm}`, n);
      }
    };
    walkRs(root, "");
  } else if (lang === "go") {
    for (const n of root.namedChildren()) {
      const [k, body] = [String(n.kind()), kid(n, /^block$/)];
      if (k === "function_declaration" && /^[A-Z]/.test(idOf(n)))
        push("fn", idOf(n), n, body?.range().start.index);
      else if (k === "method_declaration") {
        const recv = txt(kid(n, /^parameter_list$/)?.find({ rule: { kind: "type_identifier" } }));
        const nm = idOf(n);
        if (/^[A-Z]/.test(recv) && /^[A-Z]/.test(nm))
          push("fn", `${recv}.${nm}`, n, body?.range().start.index);
      } else if (k === "type_declaration") {
        for (const sp of n.findAll({ rule: { kind: "type_spec" } }))
          if (/^[A-Z]/.test(idOf(sp))) push("type", idOf(sp), sp);
      } else if (k === "const_declaration" || k === "var_declaration") {
        for (const sp of n.namedChildren())
          for (const id of sp.namedChildren().filter((c) => c.kind() === "identifier"))
            if (/^[A-Z]/.test(id.text())) push("const", id.text(), sp);
      }
    }
  } else if (lang === "python") {
    let allow: Set<string> | null = null;
    for (const n of root.namedChildren()) {
      const a = n.kind() === "expression_statement" ? n.namedChildren()[0] : null;
      if (a?.kind() === "assignment" && a.namedChildren()[0]?.text() === "__all__")
        allow = new Set(a.findAll({ rule: { kind: "string" } }).map((s) => s.text().slice(1, -1)));
    }
    for (const raw of root.namedChildren()) {
      const n = raw.kind() === "decorated_definition" ? (raw.namedChildren().at(-1) ?? raw) : raw;
      const [k, nm, blk] = [String(n.kind()), idOf(n), kid(n, /^block$/)];
      const exported = allow ? allow.has(nm) : !nm.startsWith("_");
      if ((k === "class_definition" || k === "function_definition") && exported)
        push(k === "class_definition" ? "type" : "fn", nm, raw, blk?.range().start.index);
    }
  } else if (lang === "ts") {
    for (const exp of root.namedChildren().filter((c) => c.kind() === "export_statement")) {
      const d = exp.namedChildren()[0];
      if (!d) continue;
      const [k, nm, body] = [String(d.kind()), idOf(d), kid(d, /_block$|_body$/)];
      if (k === "function_declaration") push("fn", nm, exp, body?.range().start.index);
      else if (/^(?:abstract_class|class|interface|type_alias|enum)_declaration$/.test(k))
        push("type", nm, exp, body?.range().start.index);
      else if (k === "lexical_declaration")
        for (const vd of d.findAll({ rule: { kind: "variable_declarator" } }))
          push("const", idOf(vd), exp);
    }
  }
  return out;
}

export function collectPublicSymbols(files: ReadonlyMap<string, string>, raw: SurfaceOptions = {}) {
  const opts = surfaceOptionsSchema.parse(raw);
  const seen = new Map<string, PublicSymbol>();
  for (const rel of [...files.keys()].sort()) {
    if (!matchesAnyGlob(rel, opts.public_files) || matchesAnyGlob(rel, opts.exclude_files))
      continue;
    for (const sym of extractPublicSymbols(rel, files.get(rel)!)) {
      const k = `${sym.lang}\0${sym.kind}\0${sym.name}`;
      if (!seen.has(k)) seen.set(k, sym);
    }
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function diffPublicSymbols(
  b0: readonly PublicSymbol[],
  a0: readonly PublicSymbol[],
): SymbolDiff {
  const sk = (s: PublicSymbol) => `${s.lang}\0${s.kind}\0${s.name}`;
  const [bM, aM] = [new Map(b0.map((s) => [sk(s), s])), new Map(a0.map((s) => [sk(s), s]))];
  const changed = a0.flatMap((a) => {
    const b = bM.get(sk(a));
    return b && b.signature !== a.signature ? [{ before: b, after: a }] : [];
  });
  return {
    added: a0.filter((s) => !bM.has(sk(s))),
    removed: b0.filter((s) => !aM.has(sk(s))),
    changed,
  };
}
