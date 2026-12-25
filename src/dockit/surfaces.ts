// SPDX-License-Identifier: BSD-2-Clause
// Polyglot Tree-sitter public API symbol extraction and signature diffing.

import { posix } from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { z } from "zod";
import * as A from "../govkit/ast.ts";
import { extractTsImports, resolveTsTarget } from "../govkit/imports.ts";
import { matchesAnyGlob } from "../govkit/policy.ts";

export type SymbolKind = "type" | "fn" | "const" | "var" | "namespace";
export type PublicSymbol = {
  lang: A.SupportedAstLang;
  kind: SymbolKind;
  scope: string;
  name: string;
  signature: string;
  file: string;
  line: number;
};
export type SymbolDiff = {
  added: PublicSymbol[];
  removed: PublicSymbol[];
  changed: { before: PublicSymbol; after: PublicSymbol }[];
};
const PG1 = "cpp/include/**/*.hpp|cpp/include/**/*.h|include/**/*.hpp|include/**/*.h";
const PG2 =
  "rust/*/src/lib.rs|src/lib.rs|src/index.ts|src/**/index.ts|*.go|pkg/**/*.go|python/*/__init__.py";
export const DEFAULT_PUBLIC_GLOBS = `${PG1}|${PG2}`.split("|");
export const DEFAULT_EXCLUDE_GLOBS =
  "**/detail/**|**/internal/**|**/*_test.go|**/*.test.ts|**/tests/**".split("|");
export const surfaceOptionsSchema = z.strictObject({
  public_files: z.array(z.string().min(1)).min(1).default(DEFAULT_PUBLIC_GLOBS),
  exclude_files: z.array(z.string().min(1)).default(DEFAULT_EXCLUDE_GLOBS),
});
export type SurfaceOptions = z.input<typeof surfaceOptionsSchema>;
const txt = (n?: SgNode | null) => (n ? n.text().trim() : "");
const kid = (n: SgNode, re: RegExp) => n.namedChildren().find((c) => re.test(String(c.kind())));
const findK = (n: SgNode, kind: string) => n.find({ rule: { kind } });
const allK = (n: SgNode, kind: string) => n.findAll({ rule: { kind } });
const idOf = (n: SgNode) => txt(kid(n, /^(?:type_|field_|property_|namespace_)?identifier$/));
const isCap = (s: string) => /^[A-Z]/.test(s);
const isPubRs = (n: SgNode) => txt(kid(n, /^visibility_modifier$/)) === "pub";
const cmp = (a: string, b: string) => a.localeCompare(b);
const renameTsSignature = (signature: string, name: string) => {
  const declared = signature.replace(
    /\b(function|class|interface|type|enum|const|let|var)\s+[$\w]+/,
    (_match, keyword: string) => `${keyword} ${name}`,
  );
  return declared === signature
    ? signature.replace(/^(\s*)([$\w]+)(?=\s*(?:=|:|;|$))/, `$1${name}`)
    : declared;
};
const grpKey = (s: PublicSymbol) => `${s.lang}\0${s.kind}\0${s.scope}\0${s.name}`;
const BODY_RE = /^(?:field_initializer_list|compound_statement|statement_block|block)$/;
const WRAP_RE = /^(?:template_declaration|decorated_definition)$/;
const stopOf = (n: SgNode) => kid(n, BODY_RE)?.range().start.index;
const unwrap = (n: SgNode) => (WRAP_RE.test(`${n.kind()}`) ? (n.namedChildren().at(-1) ?? n) : n);
function cleanSig(n: SgNode, lang: A.SupportedAstLang, src: string, stop?: number): string {
  const [s0, e0] = [n.range().start.index, stop ?? n.range().end.index];
  const ch = src.slice(s0, e0).split("");
  for (const { start, end } of A.findCommentNodes(n, lang).map((c) => c.range()))
    ch.fill(" ", Math.max(0, start.index - s0), Math.min(ch.length, end.index - s0));
  return ch.join("").replace(/\s+/g, " ").replace(/\s*;$/, "").trim();
}
function formatTypeSig(lang: A.SupportedAstLang, outer: SgNode, inner: SgNode, src: string) {
  const sig = (n: SgNode, stop?: number) => cleanSig(n, lang, src, stop);
  const [ik, body] = [String(inner.kind()), kid(inner, /_list$|_body$|^block$/)];
  if (lang === "ts" && ik === "type_alias_declaration") {
    const objectType = kid(inner, /^object_type$/);
    if (objectType) {
      const members = objectType.namedChildren().filter((c) => !A.isCommentKind(String(c.kind())));
      return `${sig(outer, objectType.range().start.index)} { ${members.map((m) => sig(m)).join("; ")} }`;
    }
  }
  if (/^enum_|^type_(?:item|alias)/.test(ik) || !body) return sig(outer);
  const ch = body.namedChildren().filter((c) => !A.isCommentKind(String(c.kind())));
  const head = sig(outer, body.range().start.index);
  if (body.kind() === "ordered_field_declaration_list") {
    const tup = ch.filter((_, i) => i > 0 && txt(ch[i - 1]) === "pub").map((c) => `pub ${sig(c)}`);
    return `${head}(${tup.join(", ")})`;
  }
  let [cppPub, mems] = [ik !== "class_specifier", [] as string[]];
  for (const m of ch) {
    if (m.kind() === "access_specifier") cppPub = /^public\b/.test(txt(m));
    else if (lang === "go") {
      const fids = m.namedChildren().filter((c) => c.kind() === "field_identifier");
      const [exp, ty] = [fids.map((c) => c.text()).filter(isCap), sig(m.namedChildren().at(-1)!)];
      if (exp.length) mems.push(`${exp.join(", ")} ${ty}`);
      else if (!fids.length && isCap(txt(findK(m, "type_identifier")))) mems.push(ty);
    } else {
      const [u, rsOk] = [unwrap(m), ik === "trait_item" || isPubRs(m)];
      const pyOk = u.kind() === "function_definition" && !idOf(u).startsWith("_");
      const tsOk = !/^(?:private|protected|#)/.test(txt(m));
      if (lang === "rust" ? rsOk : lang === "python" ? pyOk : lang === "ts" ? tsOk : cppPub)
        mems.push(sig(m, stopOf(u)));
    }
  }
  return `${head} { ${mems.filter(Boolean).join("; ")} }`;
}
export function extractPublicSymbols(file: string, src: string): PublicSymbol[] {
  const lang = A.detectAstLang(file);
  if (!lang || src.includes("\0")) return [];
  const [root, out] = [A.parseSourceAst(lang, src, file).root(), [] as PublicSymbol[]];
  let scope = lang === "cpp" || lang === "c" ? "" : posix.normalize(file);
  const emit = (kind: SymbolKind, name: string, n: SgNode, signature: string) => {
    const line = n.range().start.line + 1;
    if (name) out.push({ lang, kind, scope, name, signature, file, line });
  };
  const push = (kind: SymbolKind, name: string, n: SgNode, stop?: number) =>
    emit(kind, name, n, cleanSig(n, lang, src, stop));
  const pushT = (name: string, outer: SgNode, inner = outer) =>
    emit("type", name, outer, formatTypeSig(lang, outer, inner, src));
  if (lang === "cpp" || lang === "c") {
    const isP = (a: SgNode) => a.kind() === "parameter_list";
    const walk = (box: SgNode, ns: string) => {
      for (const node of box.namedChildren()) {
        const [k, sub] = [String(node.kind()), kid(node, /^declaration_list$/) ?? node];
        if (/^preproc_if|^preproc_el|^linkage_specification$/.test(k)) walk(sub, ns);
        else if (k === "namespace_definition") {
          const id = txt(kid(node, /namespace/));
          if (id && !id.split("::").some((s) => /^(?:detail|internal|impl)$/i.test(s)))
            walk(sub, `${ns}${id}::`);
        } else {
          const [u, ik] = [unwrap(node), String(unwrap(node).kind())];
          if (/^(?:struct|class|enum)_specifier$/.test(ik) && kid(u, /_list$/))
            pushT(`${ns}${idOf(u)}`, node, u);
          else if (ik === "alias_declaration" || ik === "type_definition")
            push("type", `${ns}${txt(findK(u, "type_identifier"))}`, node);
          else if (ik === "function_definition" || ik === "declaration") {
            const fds = allK(u, "function_declarator").filter((d) => !d.ancestors().some(isP));
            for (const d of fds) push("fn", `${ns}${txt(d.namedChildren()[0])}`, node, stopOf(u));
            if (!fds.length && ik === "declaration") {
              const q = kid(findK(u, "pointer_declarator") ?? u, /^type_qualifier$/);
              const vk = /\bconst(?:expr|eval)\b/.test(u.text()) || q ? "const" : "var";
              push(vk, `${ns}${txt(findK(u, "identifier"))}`, node);
            }
          }
        }
      }
    };
    walk(root, "");
  } else if (lang === "rust") {
    const gateRe = /^#!?\[(?:test|tokio::test|cfg\(test\))\]$/;
    const walk = (box: SgNode, ns: string) => {
      for (const n of box.namedChildren()) {
        if (!isPubRs(n)) continue;
        let [p, gated] = [n.prev(), false];
        while (p && (A.isCommentKind(String(p.kind())) || p.kind() === "attribute_item")) {
          if (p.kind() === "attribute_item") gated ||= gateRe.test(p.text().replace(/\s+/g, ""));
          p = p.prev();
        }
        if (gated) continue;
        const [k, nm, modB] = [String(n.kind()), idOf(n), kid(n, /_list$/)];
        const vk: SymbolKind =
          k === "static_item" && kid(n, /^mutable_specifier$/) ? "var" : "const";
        if (k === "mod_item" && nm && modB) walk(modB, `${ns}${nm}::`);
        else if (k === "function_item") push("fn", `${ns}${nm}`, n, stopOf(n));
        else if (/^(?:struct|enum|trait|type)_item$/.test(k)) pushT(`${ns}${nm}`, n);
        else if (k === "const_item" || k === "static_item") push(vk, `${ns}${nm}`, n);
      }
    };
    walk(root, "");
  } else if (lang === "go") {
    scope = `${posix.dirname(posix.normalize(file))}:${txt(findK(root, "package_identifier"))}`;
    for (const n of root.namedChildren()) {
      const [k, nm] = [String(n.kind()), idOf(n)];
      const pl = k === "method_declaration" ? kid(n, /^parameter_list$/) : null;
      const recv = txt(pl && findK(pl, "type_identifier"));
      if (k === "function_declaration" && isCap(nm)) push("fn", nm, n, stopOf(n));
      else if (pl && isCap(recv) && isCap(nm)) push("fn", `${recv}.${nm}`, n, stopOf(n));
      else if (k === "type_declaration")
        for (const sp of allK(n, "type_spec")) {
          if (isCap(idOf(sp))) pushT(idOf(sp), sp, sp.namedChildren()[1] ?? sp);
        }
      else if (k === "const_declaration" || k === "var_declaration")
        for (const sp of allK(n, k === "var_declaration" ? "var_spec" : "const_spec"))
          for (const id of sp.namedChildren())
            if (id.kind() === "identifier" && isCap(id.text()))
              push(k === "var_declaration" ? "var" : "const", id.text(), sp);
    }
  } else if (lang === "python") {
    const isAll = (n: SgNode) => n.kind() === "expression_statement" && /^__all__\b/.test(txt(n));
    const allN = root.namedChildren().find(isAll);
    const allow = allN ? new Set(allK(allN, "string").map((s) => s.text().slice(1, -1))) : null;
    for (const raw of root.namedChildren()) {
      const [n, nm] = [unwrap(raw), idOf(unwrap(raw))];
      if (!(allow ? allow.has(nm) : !nm.startsWith("_"))) continue;
      if (n.kind() === "function_definition") push("fn", nm, raw, stopOf(n));
      else if (n.kind() === "class_definition") pushT(nm, raw, n);
    }
  } else if (lang === "ts") {
    const declarations = root.namedChildren();
    const declarationNames = (d: SgNode): string[] =>
      d.kind() === "lexical_declaration" || d.kind() === "variable_declaration"
        ? allK(d, "variable_declarator").map(idOf)
        : [idOf(d)];
    const emitDeclaration = (
      d: SgNode,
      owner: SgNode,
      exposedName?: string,
      sourceName?: string,
    ) => {
      const k = String(d.kind());
      const nm = exposedName ?? idOf(d);
      if (k === "function_declaration") push("fn", nm, owner, stopOf(d));
      else if (/^(?:abstract_class|class|interface|type_alias|enum)_declaration$/.test(k))
        pushT(nm, owner, d);
      else if (k === "lexical_declaration" || k === "variable_declaration")
        for (const vd of allK(d, "variable_declarator")) {
          if (sourceName && idOf(vd) !== sourceName) continue;
          const name = exposedName ?? idOf(vd);
          push(/^const\b/.test(txt(d)) ? "const" : "var", name, vd);
        }
    };
    for (const exp of declarations) {
      if (exp.kind() !== "export_statement") continue;
      const clause = findK(exp, "export_clause");
      const d = exp
        .namedChildren()
        .find((n) =>
          /^(?:function_declaration|abstract_class_declaration|class_declaration|interface_declaration|type_alias_declaration|enum_declaration|lexical_declaration|variable_declaration)$/.test(
            String(n.kind()),
          ),
        );
      if (d) {
        emitDeclaration(d, exp, /^export\s+default\b/.test(exp.text()) ? "default" : undefined);
        continue;
      }
      if (exp.field("source") || !clause) continue;
      for (const spec of allK(clause, "export_specifier")) {
        const ids = spec.namedChildren().filter((n) => n.kind() === "identifier");
        const localName = txt(ids[0]);
        const publicName = txt(ids[1] ?? ids[0]);
        if (!localName || !publicName) continue;
        for (const candidate of declarations) {
          const local =
            candidate.kind() === "export_statement"
              ? candidate.field("source")
                ? undefined
                : candidate
                    .namedChildren()
                    .find((n) =>
                      /^(?:function_declaration|abstract_class_declaration|class_declaration|interface_declaration|type_alias_declaration|enum_declaration|lexical_declaration|variable_declaration)$/.test(
                        String(n.kind()),
                      ),
                    )
              : candidate;
          if (local && declarationNames(local).includes(localName)) {
            const start = out.length;
            emitDeclaration(local, candidate, publicName, localName);
            if (publicName !== localName)
              for (let index = start; index < out.length; index++)
                out[index] = {
                  ...out[index]!,
                  signature: renameTsSignature(out[index]!.signature, publicName),
                };
          }
        }
      }
    }
  }
  return out;
}
type TsReexport = {
  specifier: string;
  names: Map<string, string> | null;
  star: boolean;
  namespace?: string;
  line: number;
};
type TsImportBinding = { specifier: string; name: string | null; namespace: boolean };
type TsLocalExport = { local: string; name: string; line: number };
function tsImports(file: string, source: string): Map<string, TsImportBinding> {
  const root = A.parseSourceAst("ts", source, file).root();
  const out = new Map<string, TsImportBinding>();
  for (const node of root.namedChildren()) {
    if (node.kind() !== "import_statement") continue;
    const specifier = extractTsImports(file, node.text())[0]?.specifier;
    const clause = findK(node, "import_clause");
    if (!specifier || !clause) continue;
    for (const binding of clause.namedChildren()) {
      if (binding.kind() === "identifier")
        out.set(binding.text(), { specifier, name: "default", namespace: false });
      else if (binding.kind() === "namespace_import") {
        const local = binding
          .namedChildren()
          .find((n) => n.kind() === "identifier")
          ?.text();
        if (local) out.set(local, { specifier, name: null, namespace: true });
      } else if (binding.kind() === "named_imports") {
        for (const item of allK(binding, "import_specifier")) {
          const imported = txt(item.field("name"));
          const local = txt(item.field("alias")) || imported;
          if (imported && local) out.set(local, { specifier, name: imported, namespace: false });
        }
      }
    }
  }
  return out;
}
function tsLocalExports(file: string, source: string): TsLocalExport[] {
  const root = A.parseSourceAst("ts", source, file).root();
  const out: TsLocalExport[] = [];
  for (const node of root.namedChildren()) {
    if (node.kind() !== "export_statement" || node.field("source")) continue;
    const clause = findK(node, "export_clause");
    if (!clause) continue;
    for (const spec of allK(clause, "export_specifier")) {
      const local = txt(spec.field("name"));
      const name = txt(spec.field("alias")) || local;
      if (local && name) out.push({ local, name, line: node.range().start.line + 1 });
    }
  }
  return out;
}
function tsReexports(file: string, source: string): TsReexport[] {
  const root = A.parseSourceAst("ts", source, file).root();
  const out: TsReexport[] = [];
  for (const node of root.namedChildren()) {
    if (node.kind() !== "export_statement" || !node.field("source")) continue;
    const specifier = extractTsImports(file, node.text())[0]?.specifier;
    if (!specifier) continue;
    const line = node.range().start.line + 1;
    const namespace = findK(node, "namespace_export");
    if (namespace) {
      out.push({
        specifier,
        names: null,
        star: false,
        namespace: idOf(namespace),
        line,
      });
      continue;
    }
    const clause = findK(node, "export_clause");
    if (clause) {
      const names = new Map<string, string>();
      for (const spec of allK(clause, "export_specifier")) {
        const sourceName = txt(spec.field("name"));
        const publicName = txt(spec.field("alias")) || sourceName;
        if (sourceName && publicName) names.set(sourceName, publicName);
      }
      out.push({ specifier, names, star: false, line });
    } else {
      out.push({ specifier, names: null, star: true, line });
    }
  }
  return out;
}
function exposeTsSymbol(symbol: PublicSymbol, name: string, scope: string): PublicSymbol {
  return {
    ...symbol,
    name,
    scope,
    signature: name === symbol.name ? symbol.signature : renameTsSignature(symbol.signature, name),
  };
}
function namespaceTsSymbol(
  name: string,
  members: readonly PublicSymbol[],
  scope: string,
  file: string,
  line: number,
): PublicSymbol {
  const signature = members
    .filter((member) => member.name !== "default")
    .map((member) => `${member.kind} ${member.name}: ${member.signature}`)
    .sort(cmp)
    .join("; ");
  return {
    lang: "ts",
    kind: "namespace",
    scope,
    name,
    signature: `export namespace ${name} { ${signature} }`,
    file,
    line,
  };
}
function collectTsExports(
  files: ReadonlyMap<string, string>,
  file: string,
  scope = file,
  active = new Set<string>(),
): PublicSymbol[] {
  const source = files.get(file);
  if (source === undefined || active.has(file)) return [];
  active.add(file);
  const out = extractPublicSymbols(file, source).map((symbol) => ({ ...symbol, scope }));
  const imports = tsImports(file, source);
  for (const localExport of tsLocalExports(file, source)) {
    const binding = imports.get(localExport.local);
    if (!binding) continue;
    const target = resolveTsTarget(posix.dirname(file), binding.specifier, (path) =>
      files.has(path),
    );
    if (!target) continue;
    const child = collectTsExports(files, target, scope, active);
    if (binding.namespace) {
      out.push(namespaceTsSymbol(localExport.name, child, scope, file, localExport.line));
    } else {
      const symbol = child.find((candidate) => candidate.name === binding.name);
      if (symbol) out.push(exposeTsSymbol(symbol, localExport.name, scope));
    }
  }
  for (const reexport of tsReexports(file, source)) {
    const target = resolveTsTarget(posix.dirname(file), reexport.specifier, (path) =>
      files.has(path),
    );
    if (!target) continue;
    const child = collectTsExports(files, target, scope, active);
    if (reexport.namespace) {
      out.push(namespaceTsSymbol(reexport.namespace, child, scope, file, reexport.line));
    } else if (reexport.names) {
      for (const symbol of child) {
        const publicName = reexport.names.get(symbol.name);
        if (publicName) out.push(exposeTsSymbol(symbol, publicName, scope));
      }
    } else if (reexport.star) {
      out.push(...child.filter((symbol) => symbol.name !== "default"));
    }
  }
  active.delete(file);
  return out;
}
export function collectPublicSymbols(files: ReadonlyMap<string, string>, raw?: SurfaceOptions) {
  const { public_files: pub, exclude_files: exc } = surfaceOptionsSchema.parse(raw ?? {});
  const seen = new Map<string, PublicSymbol>();
  for (const rel of [...files.keys()].sort()) {
    if (!matchesAnyGlob(rel, pub) || matchesAnyGlob(rel, exc)) continue;
    const symbols =
      A.detectAstLang(rel) === "ts"
        ? collectTsExports(files, rel, rel)
        : extractPublicSymbols(rel, files.get(rel)!);
    for (const s of symbols)
      if (!seen.has(`${grpKey(s)}\0${s.signature}`)) seen.set(`${grpKey(s)}\0${s.signature}`, s);
  }
  return [...seen.values()].sort(
    (a, b) => cmp(a.name, b.name) || cmp(a.scope, b.scope) || cmp(a.signature, b.signature),
  );
}
export function diffPublicSymbols(b0: readonly PublicSymbol[], a0: readonly PublicSymbol[]) {
  const [bG, aG] = [Map.groupBy(b0, grpKey), Map.groupBy(a0, grpKey)];
  const out: SymbolDiff = { added: [], removed: [], changed: [] };
  for (const k of [...new Set([...bG.keys(), ...aG.keys()])].sort()) {
    const bs = [...(bG.get(k) ?? [])];
    const as = (aG.get(k) ?? []).filter((a) => {
      const i = bs.findIndex((b) => b.signature === a.signature);
      if (i >= 0) bs.splice(i, 1);
      return i < 0;
    });
    if (bs.length === 1 && as.length === 1) out.changed.push({ before: bs[0]!, after: as[0]! });
    else {
      out.removed.push(...bs);
      out.added.push(...as);
    }
  }
  return out;
}
