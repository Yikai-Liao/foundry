// SPDX-License-Identifier: BSD-2-Clause
// Polyglot AST internal module dependency graph and git-revision API/topology diffing.

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import path, { join, posix } from "node:path";
import { z } from "zod";
import * as A from "../govkit/ast.ts";
import { verifyGitCommit } from "../govkit/changes.ts";
import { extractTsImports, syntaxNoComments } from "../govkit/imports.ts";
import { loadPolicy, matchesAnyGlob } from "../govkit/policy.ts";
import { resolveEffectiveBaseSha } from "./brief.ts";
import * as S from "./surfaces.ts";

export type ModuleNode = { id: string; files: number; loc: number };
export type ModuleEdge = { from: string; to: string };
export type ModuleGraph = { modules: ModuleNode[]; edges: ModuleEdge[] };
export type SurfaceSnapshot = ModuleGraph & { symbols: S.PublicSymbol[] };
export type SurfaceDiff = S.SymbolDiff & { addedEdges: ModuleEdge[]; removedEdges: ModuleEdge[] };
const ne = z.string().min(1);
const gitRefSchema = z.string().regex(/^[^\p{Cc}\s-][^\p{Cc}\s]*$/u, "Invalid git ref");
export const topologyOptionsSchema = S.surfaceOptionsSchema.extend({
  subsystems: z.record(ne, z.array(ne).min(1)).optional(),
  baseRef: gitRefSchema.optional(),
  headRef: gitRefSchema.optional(),
});
export type TopologyOptions = z.input<typeof topologyOptionsSchema>;
const SKIP_TOP = /^(?:tests?|bench|benches|docs|examples|conformance)$/i;
const insideRoot = (r0: string, r1: string) => {
  const rel = path.relative(r0, r1);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
};
export function classifyModule(rel: string, sub?: Record<string, string[]>): string | null {
  const norm = posix.normalize(rel);
  if (!norm || norm.startsWith("/") || norm === ".." || norm.startsWith("../")) return null;
  if (sub && Object.keys(sub).length > 0)
    return Object.entries(sub).find(([, globs]) => matchesAnyGlob(norm, globs))?.[0] ?? null;
  if (matchesAnyGlob(norm, S.DEFAULT_EXCLUDE_GLOBS)) return null;
  const p = norm.split("/");
  if (!p[0] || p[0].startsWith(".") || SKIP_TOP.test(p[0])) return null;
  if (p.length >= 5 && p[0] === "rust" && p[2] === "src") return `${p[0]}/${p[1]}/${p[3]}`;
  if (p.length >= 4 && /^(?:cpp|c|python)$/.test(p[0]) && p[1] === "src") return `${p[0]}/${p[2]}`;
  return p.length >= 3 && /^(?:src|rust|cpp|c|python|pkg|internal|cmd)$/.test(p[0])
    ? `${p[0]}/${p[1]}`
    : p[0];
}
export function extractModuleGraph(
  files: ReadonlyMap<string, string>,
  sub?: TopologyOptions["subsystems"],
) {
  const byMod = new Map<string, { files: number; loc: number }>();
  const [modOf, edgeSet] = [new Map<string, string>(), new Set<string>()];
  const goDirs = new Map<string, Set<string>>();
  const langMods = new Map<A.SupportedAstLang, Set<string>>();
  for (const [rawRel, src] of [...files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [rel, lang] = [posix.normalize(rawRel), A.detectAstLang(rawRel)];
    const m = lang && !src.includes("\0") ? classifyModule(rel, sub) : null;
    if (!m || !lang) continue;
    modOf.set(rel, m);
    langMods.set(lang, new Set([...(langMods.get(lang) ?? []), m]));
    const [cur, add] = [byMod.get(m) ?? { files: 0, loc: 0 }, A.extractProductionLines(rel, src)];
    byMod.set(m, { files: cur.files + 1, loc: cur.loc + add.length });
    const d = posix.dirname(rel);
    if (lang === "go") goDirs.set(d, new Set([...(goDirs.get(d) ?? []), m]));
  }
  const allPaths = [...modOf.keys()];
  const hitMod = (lang: A.SupportedAstLang, s: string, pref = "") =>
    [...(langMods.get(lang) ?? [])].filter(
      (m) =>
        (!pref || m.startsWith(pref)) &&
        (m === s || m.endsWith(`/${s}`) || m.split("/").at(-1)?.replaceAll("-", "_") === s),
    );
  for (const [rawRel, src] of files) {
    const [rel, lang] = [posix.normalize(rawRel), A.detectAstLang(rawRel)];
    const [from, dir, toList] = [modOf.get(rel), posix.dirname(rel), [] as string[]];
    if (!from || !lang) continue;
    if (lang === "ts") {
      for (const imp of extractTsImports(rel, src)) {
        if (!/^\.\.?(?:\/|$)/.test(imp.specifier)) continue;
        const b = posix
          .normalize(posix.join(dir, imp.specifier))
          .replace(/\.([cm]?)js(x?)$/, ".$1ts$2");
        for (const c of [b, `${b}.ts`, `${b}.tsx`, `${b}.mts`, `${b}/index.ts`])
          if (modOf.has(c)) toList.push(modOf.get(c)!);
      }
    } else {
      const r = A.parseSourceAst(lang, src, rel).root();
      if (lang === "cpp" || lang === "c") {
        for (const inc of r.findAll({ rule: { kind: "preproc_include" } })) {
          const rawP = inc.field("path")?.text().trim() ?? "";
          const quoted = rawP.startsWith('"') || rawP.charCodeAt(0) === 60;
          const h = quoted && rawP.length >= 3 ? posix.normalize(rawP.slice(1, -1)) : "";
          const locP = h ? posix.normalize(posix.join(dir, h)) : "";
          if (h && modOf.has(locP)) toList.push(modOf.get(locP)!);
          else if (h)
            for (const p of allPaths)
              if (p === h || p.endsWith(`/${h}`)) toList.push(modOf.get(p)!);
        }
      } else if (lang === "rust") {
        const cratePref = rel.startsWith("rust/") ? `${rel.split("/").slice(0, 2).join("/")}/` : "";
        for (const u of r.findAll({ rule: { kind: "use_declaration" } })) {
          const arg = syntaxNoComments(u.field("argument") ?? u).replace(/\s+/g, "");
          for (const m of arg.matchAll(/crate::(?:\{([^}]+)\}|([A-Za-z_]\w*))/g))
            for (const it of (m[1] ?? m[2] ?? "").split(",")) {
              const seg = /^([A-Za-z_]\w*)/.exec(it)?.[1];
              if (seg) toList.push(...hitMod("rust", seg, cratePref));
            }
          const ext = /^([A-Za-z_]\w*)::/.exec(arg)?.[1];
          if (ext && !/^(?:crate|self|super|std|core|alloc)$/.test(ext))
            toList.push(...hitMod("rust", ext));
          const [sup, up] = [/^super::([A-Za-z_]\w*)/.exec(arg)?.[1], posix.dirname(dir)];
          for (const c of sup ? [`${up}/${sup}.rs`, `${up}/${sup}/mod.rs`] : [])
            if (modOf.has(c)) toList.push(modOf.get(c)!);
        }
      } else if (lang === "go") {
        for (const sp of r.findAll({ rule: { kind: "import_spec" } })) {
          const imp = (sp.field("path")?.text() ?? "").replace(/^["`]|["`]$/g, "");
          for (const [gd, ms] of goDirs)
            if (gd !== "." && (imp === gd || imp.endsWith(`/${gd}`))) toList.push(...ms);
        }
      } else if (lang === "python") {
        const pyRule = { any: [{ kind: "import_statement" }, { kind: "import_from_statement" }] };
        for (const n of r.findAll({ rule: pyRule })) {
          const relImp = n.find({ rule: { kind: "relative_import" } });
          if (relImp) {
            const rawT = relImp.text().trim();
            const dots = /^(\.+)/.exec(rawT)?.[1]?.length ?? 1;
            const tail = rawT.slice(dots).replaceAll(".", "/");
            let base = dir;
            for (let i = 1; i < dots; i++) base = posix.dirname(base);
            const pref = tail ? posix.normalize(posix.join(base, tail)) : base;
            const rId = relImp.id();
            const dns = n
              .findAll({ rule: { kind: "dotted_name" } })
              .filter((d) => d.parent()?.id() !== rId);
            for (const s of [pref, ...dns.map((d) => `${pref}/${d.text().replaceAll(".", "/")}`)])
              for (const c of [`${s}.py`, `${s}/__init__.py`])
                if (modOf.has(c)) toList.push(modOf.get(c)!);
          } else
            for (const dn of n.findAll({ rule: { kind: "dotted_name" } }))
              for (const seg of dn.text().split(".")) toList.push(...hitMod("python", seg));
        }
      }
    }
    for (const to of toList) if (to !== from) edgeSet.add(`${from}\0${to}`);
  }
  const modules = [...byMod]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([id, v]) => ({ id, ...v }));
  const edges = [...edgeSet]
    .sort()
    .map((k) => ({ from: k.split("\0")[0]!, to: k.split("\0")[1]! }));
  return { modules, edges };
}
export function buildSurfaceSnapshot(files: ReadonlyMap<string, string>, raw?: TopologyOptions) {
  const { public_files, exclude_files, subsystems } = topologyOptionsSchema.parse(raw ?? {});
  const symbols = S.collectPublicSymbols(files, { public_files, exclude_files });
  return { symbols, ...extractModuleGraph(files, subsystems) };
}
export function diffSurfaceSnapshots(b0: SurfaceSnapshot, a0: SurfaceSnapshot): SurfaceDiff {
  const ek = (e: ModuleEdge) => `${e.from}\0${e.to}`;
  const [bE, aE] = [new Set(b0.edges.map(ek)), new Set(a0.edges.map(ek))];
  return {
    ...S.diffPublicSymbols(b0.symbols, a0.symbols),
    addedEdges: a0.edges.filter((e) => !bE.has(ek(e))),
    removedEdges: b0.edges.filter((e) => !aE.has(ek(e))),
  };
}
async function readRepoAstFiles(cwd: string, ref?: string): Promise<Map<string, string>> {
  const [out, maxBuffer] = [new Map<string, string>(), 32 * 1024 * 1024];
  const git = (...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", maxBuffer });
  if (ref !== undefined) {
    const sha = verifyGitCommit(cwd, ref, false)!;
    for (const entry of git("ls-tree", "-r", "-z", sha).split("\0").filter(Boolean)) {
      const tab = entry.indexOf("\t");
      const [meta, rel] = [entry.slice(0, tab).split(" "), entry.slice(tab + 1)];
      if (!rel || meta[0] === "120000" || meta[0] === "160000" || !A.detectAstLang(rel)) continue;
      const buf = execFileSync("git", ["cat-file", "blob", meta[2]!], { cwd, maxBuffer });
      if (!buf.includes(0)) out.set(rel, buf.toString("utf8"));
    }
    return out;
  }
  const rootReal = realpathSync(cwd);
  const ls = git("ls-files", "-z", "--cached", "--others", "--exclude-standard");
  for (const rel of ls.split("\0")) {
    if (!rel || !A.detectAstLang(rel)) continue;
    const abs = join(cwd, rel);
    const st = await lstat(abs).catch((e: NodeJS.ErrnoException) =>
      e?.code === "ENOENT" || e?.code === "ENOTDIR" ? undefined : null,
    );
    if (st === undefined) continue;
    const isReg = Boolean(st?.isFile() && !st.isSymbolicLink());
    const real = isReg ? await realpath(abs).catch(() => null) : null;
    if (!real || !insideRoot(rootReal, real))
      throw new Error(`Unsafe or unreadable source file in working tree: "${rel}"`);
    const buf = await readFile(abs);
    if (!buf.includes(0)) out.set(rel, buf.toString("utf8"));
  }
  return out;
}
export async function analyzeRepositorySurface(repoRoot: string, raw?: TopologyOptions) {
  const [opts, policy] = [topologyOptionsSchema.parse(raw ?? {}), loadPolicy(repoRoot)];
  const subs = opts.subsystems ?? policy.code.subsystems;
  const cfg = { ...opts, ...(Object.keys(subs).length ? { subsystems: subs } : {}) };
  const current = buildSurfaceSnapshot(await readRepoAstFiles(repoRoot, opts.headRef), cfg);
  if (!opts.baseRef) return { current };
  const effBase = resolveEffectiveBaseSha(repoRoot, opts.baseRef, opts.headRef ?? "HEAD");
  const baseline = buildSurfaceSnapshot(await readRepoAstFiles(repoRoot, effBase), cfg);
  return { current, baseline, diff: diffSurfaceSnapshots(baseline, current) };
}
