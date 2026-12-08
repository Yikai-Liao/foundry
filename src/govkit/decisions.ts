// SPDX-License-Identifier: BSD-2-Clause
// Architectural decision records (+++ TOML frontmatter), AST code anchors, and retires gates.

import { realpathSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path, { dirname, join, posix } from "node:path";
import type { SgNode } from "@ast-grep/napi";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { detectAstLang, findCommentNodes, isCommentKind, parseSourceAst } from "./ast.ts";
import { matchesAnyGlob, type Policy } from "./policy.ts";

const idSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]*$/);
export const decisionRecordSchema = z.strictObject({
  id: idSchema,
  title: z.string().min(1),
  status: z.enum(["proposed", "accepted", "superseded"]),
  kind: z.enum(["decision", "forbid"]).default("decision"),
  anchors: z.array(z.string().min(1)).default([]),
  retires: z.array(z.string().min(1)).default([]),
  supersedes: idSchema.optional(),
});
export type DecisionRecord = z.infer<typeof decisionRecordSchema> & { file: string; body: string };
type FileSymbols = { code: Set<string>; seq: string[]; regions: Set<string> };
const FRONTMATTER_RE = /^\+\+\+\r?\n([\s\S]*?)\r?\n\+\+\+(?:\r?\n([\s\S]*))?$/;
const onFsErr = (e: NodeJS.ErrnoException) =>
  e?.code === "ENOENT" || e?.code === "ENOTDIR" ? undefined : null;
const tryReal = (p: string) => realpath(p).catch(onFsErr);
const statSafe = (p: string) => lstat(p).catch(onFsErr);
type Pm = Pick<typeof path, "relative" | "isAbsolute" | "sep">;
export const isInsideRepoRoot = (r0: string, r1: string, pm: Pm = path) => {
  const rel = pm.relative(r0, r1);
  return rel === "" || (!rel.startsWith(`..${pm.sep}`) && rel !== ".." && !pm.isAbsolute(rel));
};
async function readSafe(repoRoot: string, rootReal: string, rel: string) {
  const abs = join(repoRoot, rel);
  const st = await statSafe(abs);
  if (st === undefined) return { ok: false as const, missing: true };
  const real = st?.isFile() && !st.isSymbolicLink() ? await tryReal(abs) : null;
  const text =
    real && isInsideRepoRoot(rootReal, real) ? await readFile(abs, "utf8").catch(() => null) : null;
  return text !== null ? { ok: true as const, text } : { ok: false as const, missing: false };
}

function parseTarget(raw: string, allowGlob: boolean) {
  const idx = raw.indexOf("#");
  const norm = posix.normalize(idx >= 0 ? raw.slice(0, idx) : raw);
  const symbol = idx >= 0 ? raw.slice(idx + 1) : undefined;
  if (!raw || /[\p{Cc}\\]|^#/u.test(raw) || /^(?:\/|\.\.?(?:\/|$))/.test(norm))
    return { error: `Invalid repository-relative path "${raw}"` } as const;
  const isGlob = /[*?]/.test(norm);
  if (isGlob && (!allowGlob || symbol !== undefined))
    return { error: `Disallowed glob in "${raw}"` } as const;
  if (symbol !== undefined && (!/^[A-Za-z0-9_.:-]+$/.test(symbol) || !detectAstLang(norm)))
    return { error: `Invalid symbol target "${raw}"` } as const;
  return { path: norm, symbol, isGlob } as const;
}

function collectSymbols(relPath: string, source: string): FileSymbols {
  const seq: string[] = [];
  const regions = new Set<string>();
  const lang = detectAstLang(relPath);
  if (!lang) return { code: new Set(), seq, regions };
  const root = parseSourceAst(lang, source, relPath).root();
  for (const c of findCommentNodes(root, lang))
    for (const m of c.text().matchAll(/#region\s+([A-Za-z0-9_.:-]+)/g)) if (m[1]) regions.add(m[1]);
  const walk = (n: SgNode) => {
    const k = String(n.kind());
    if (isCommentKind(k) || /string|char_literal|rune_literal/.test(k)) return;
    const ch = n.children();
    if (ch.length) for (const c of ch) walk(c);
    else {
      const t = n.text().replace(/^r#/, "").trim();
      if (t) seq.push(t);
    }
  };
  walk(root);
  return { code: new Set(seq), seq, regions };
}

function hasSymbol(syms: FileSymbols, symbol: string): boolean {
  if (syms.regions.has(symbol) || syms.code.has(symbol)) return true;
  const parts = symbol.split(/(::|\.)/).filter(Boolean);
  for (let i = 0; parts.length > 1 && i <= syms.seq.length - parts.length; i++)
    if (parts.every((p, j) => syms.seq[i + j] === p)) return true;
  return false;
}

export async function checkDecisionRecords(repoRoot: string, policy: Policy, allPaths: string[]) {
  const rootReal = realpathSync(repoRoot);
  const dir = posix.normalize(policy.decisions.dir.replaceAll("\\", "/")).replace(/\/+$/, "");
  if (!dir || /^(?:\/|\.\.?(?:\/|$))/.test(dir))
    return { records: [], diagnostics: [`policy.toml:1:1 [decision-schema] Invalid "${dir}"`] };
  const dirAbs = join(repoRoot, dir);
  const dirSt = await statSafe(dirAbs);
  if (dirSt !== undefined) {
    const r = dirSt?.isDirectory() && !dirSt.isSymbolicLink() ? await tryReal(dirAbs) : null;
    if (!r || !isInsideRepoRoot(rootReal, r))
      return { records: [], diagnostics: [`${dir}:1:1 [decision-schema] Unsafe decisions dir`] };
  }
  const records: DecisionRecord[] = [];
  const diagnostics: string[] = [];
  const err = (f: string, tag: string, m: string) => diagnostics.push(`${f}:1:1 [${tag}] ${m}`);
  const byId = new Map<string, DecisionRecord>();
  for (const file of allPaths.filter((p) => p === dir || p.startsWith(`${dir}/`))) {
    if (!file.endsWith(".md")) {
      if ((await lstat(join(repoRoot, file)).catch(() => null))?.isSymbolicLink())
        err(file, "decision-schema", "Symlink not allowed in decisions directory");
      continue;
    }
    const res = await readSafe(repoRoot, rootReal, file);
    if (!res.ok) {
      if (!res.missing) err(file, "decision-schema", "Unsafe or unreadable decision record");
      continue;
    }
    if (posix.basename(file).toLowerCase() === "readme.md" && !res.text.startsWith("+++")) continue;
    const fm = FRONTMATTER_RE.exec(res.text);
    if (!fm) {
      err(file, "decision-schema", "Missing +++ TOML frontmatter");
      continue;
    }
    try {
      const parsed = decisionRecordSchema.parse(parseToml(fm[1]!));
      if (byId.has(parsed.id)) err(file, "decision-schema", `Duplicate decision id "${parsed.id}"`);
      else {
        const rec: DecisionRecord = { ...parsed, file, body: (fm[2] ?? "").trim() };
        byId.set(parsed.id, rec);
        records.push(rec);
      }
    } catch (e) {
      err(file, "decision-schema", String(e instanceof Error ? e.message : e));
    }
  }

  const cache = new Map<string, FileSymbols | null>();
  const symsOf = async (p: string) => {
    if (!cache.has(p)) {
      const res = await readSafe(repoRoot, rootReal, p);
      cache.set(p, res.ok ? collectSymbols(p, res.text) : null);
    }
    return cache.get(p)!;
  };

  for (const rec of records) {
    if (rec.supersedes && byId.get(rec.supersedes)?.status !== "superseded")
      err(rec.file, "decision-schema", `Invalid supersedes "${rec.supersedes}"`);
    for (const raw of rec.anchors) {
      const t = parseTarget(raw, true);
      if ("error" in t) err(rec.file, "decision-schema", t.error!);
      else if (rec.status !== "superseded") {
        if (t.isGlob) {
          let live = false;
          for (const p of allPaths)
            live ||= matchesAnyGlob(p, [t.path]) && (await readSafe(repoRoot, rootReal, p)).ok;
          if (!live) err(rec.file, "decision-anchor", `No file matches "${t.path}"`);
        } else {
          const s = await symsOf(t.path);
          if (!s) err(rec.file, "decision-anchor", `Missing "${t.path}"`);
          else if (t.symbol && !hasSymbol(s, t.symbol))
            err(rec.file, "decision-anchor", `Missing "${t.symbol}" in ${t.path}`);
        }
      }
    }
    for (const raw of rec.retires) {
      const t = parseTarget(raw, false);
      if ("error" in t) err(rec.file, "decision-schema", t.error!);
      else if (rec.status === "accepted") {
        const abs = join(repoRoot, t.path);
        const parentReal = await tryReal(dirname(abs));
        const st = parentReal ? await statSafe(abs) : parentReal;
        if (parentReal && !isInsideRepoRoot(rootReal, parentReal))
          err(rec.file, "decision-schema", `Symlink escape in "${t.path}"`);
        else if (st === null) err(rec.file, "decision-schema", `Unreadable target "${t.path}"`);
        else if (st !== undefined) {
          const s = t.symbol ? await symsOf(t.path) : null;
          if (!t.symbol) err(rec.file, "decision-retires", `Retired file "${t.path}" exists`);
          else if (!s || hasSymbol(s, t.symbol))
            err(rec.file, "decision-retires", `Retired "${t.symbol}" in ${t.path}`);
        }
      }
    }
  }
  return { records, diagnostics };
}

export function matchDecisionsForPaths(recs: readonly DecisionRecord[], paths: readonly string[]) {
  return recs.filter(
    (r) =>
      r.status !== "superseded" &&
      r.anchors.some((raw) => {
        const t = parseTarget(raw, true);
        return (
          !("error" in t) &&
          (t.isGlob ? paths.some((p) => matchesAnyGlob(p, [t.path])) : paths.includes(t.path))
        );
      }),
  );
}
