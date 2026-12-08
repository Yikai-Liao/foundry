// SPDX-License-Identifier: BSD-2-Clause
// Loci hand-drawn sketchnote HTML & seed-42 SVG topology preview renderer.

import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";
import { generateBundleReport } from "../benchkit/index.ts";
import { loadPolicy, type Policy } from "../govkit/policy.ts";
import * as T from "./topology.ts";

const [O, C] = ["\x3c", "\x3e"];
const ne = z.string().min(1);
export const previewOptionsSchema = T.topologyOptionsSchema.extend({
  title: ne.optional(),
  prNumber: z.number().int().positive().optional(),
  bundleDir: ne.optional(),
  outPath: ne.optional(),
});
export type PreviewOptions = z.input<typeof previewOptionsSchema>;
type RepSum = Awaited<ReturnType<typeof generateBundleReport>>["summary"];
export type BenchEmbed = Pick<
  RepSum,
  "verdict" | "measured" | "faster" | "slower" | "geomeanSpeedup"
> & { svg: string };
const esc = (s: string) => s.replace(/[&\x3c\x3e"']/g, (c) => `&#${c.charCodeAt(0)};`);
const el = (n: string, a: string, b: string) => `${O}${n}${a ? ` ${a}` : ""}${C}${b}${O}/${n}${C}`;
const vEl = (n: string, a: string) => `${O}${n} ${a}/${C}`;
const f2 = (n: number) => Number(n.toFixed(2)).toString();
const SCRIPT_RE = new RegExp(`${O}\\s*/?\\s*script\\b[^${C}]*${C}`, "gi");
function createRng(seed = 42) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function bow(x1: number, y1: number, x2: number, y2: number, g: () => number, r = 1) {
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (len < 0.5) return `M${f2(x1)} ${f2(y1)} L${f2(x2)} ${f2(y2)}`;
  const [amp, nx, ny] = [Math.min(1.8, len * 0.04) * r, -(y2 - y1) / len, (x2 - x1) / len];
  const j = (k = 0.45) => (g() * 2 - 1) * amp * k;
  const b = j(1.2);
  const [cx, cy] = [(x1 + x2) * 0.5 + nx * b + j(), (y1 + y2) * 0.5 + ny * b + j()];
  return `M${f2(x1 + j())} ${f2(y1 + j())} Q${f2(cx)} ${f2(cy)} ${f2(x2 + j())} ${f2(y2 + j())}`;
}
function sketchBox(x: number, y: number, w: number, h: number, g: () => number) {
  const s = (a: number, b: number, c: number, d: number) =>
    `${bow(a, b, c, d, g)} ${bow(a, b, c, d, g, 0.55)}`;
  const [r2, b2] = [x + w, y + h];
  return `${s(x, y, r2, y)} ${s(r2, y, r2, b2)} ${s(r2, b2, x, b2)} ${s(x, b2, x, y)}`;
}
export function layoutTopologyNodes(mods: readonly T.ModuleNode[], edges: readonly T.ModuleEdge[]) {
  const rank = new Map(mods.map((m) => [m.id, 0]));
  for (let i = 0; i < Math.min(mods.length, 6); i++)
    for (const e of edges)
      if (rank.has(e.from) && rank.has(e.to) && e.from !== e.to)
        rank.set(e.to, Math.max(rank.get(e.to)!, Math.min(2, rank.get(e.from)! + 1)));
  const cols: T.ModuleNode[][] = [[], [], []];
  for (const m of mods) cols[rank.get(m.id) ?? 0]!.push(m);
  const [act, w, h, gx, gy, p] = [cols.filter((c) => c.length > 0), 196, 58, 56, 22, 18];
  const boxes = act.flatMap((col, ci) =>
    col.map((m, ri) => ({ ...m, x: p + ci * (w + gx), y: p + ri * (h + gy), w, h })),
  );
  const [rows, nc] = [Math.max(1, ...act.map((c) => c.length)), Math.max(1, act.length)];
  const width = Math.max(320, p * 2 + nc * w + (nc - 1) * gx);
  return { boxes, width, height: p * 2 + rows * h + (rows - 1) * gy };
}
export function renderTopologySketchSvg(
  mods: readonly T.ModuleNode[],
  edges: readonly T.ModuleEdge[],
  diff?: Pick<T.SurfaceDiff, "addedEdges" | "removedEdges">,
): string {
  if (!mods.length) return el("p", 'class="muted"', "No AST modules detected.");
  const { boxes, width, height } = layoutTopologyNodes(mods, edges);
  const [byId, g] = [new Map(boxes.map((b) => [b.id, b])), createRng(42)];
  const addS = new Set((diff?.addedEdges ?? []).map((e) => `${e.from}\0${e.to}`));
  const allE = [
    ...edges.map((e) => ({ ...e, st: addS.has(`${e.from}\0${e.to}`) ? "add" : "keep" })),
    ...(diff?.removedEdges ?? []).map((e) => ({ ...e, st: "rem" })),
  ];
  const eSvg = allE.flatMap((e) => {
    const [a, b] = [byId.get(e.from), byId.get(e.to)];
    if (!a || !b) return [];
    const [x1, y1] = a.x === b.x ? [a.x + a.w * 0.5, a.y + a.h] : [a.x + a.w, a.y + a.h * 0.5];
    const [x2, y2] = a.x === b.x ? [b.x + b.w * 0.5, b.y] : [b.x, b.y + b.h * 0.5];
    const ang = Math.atan2(y2 - y1, x2 - x1);
    const p1 = `${f2(x2 - 8 * Math.cos(ang - 0.4))} ${f2(y2 - 8 * Math.sin(ang - 0.4))}`;
    const p2 = `${f2(x2 - 8 * Math.cos(ang + 0.4))} ${f2(y2 - 8 * Math.sin(ang + 0.4))}`;
    const col = `var(--dl-pen-${e.st === "add" ? "green" : e.st === "rem" ? "red" : "blue"})`;
    const dsh = e.st === "rem" ? ' stroke-dasharray="5 4"' : "";
    const dAttr = `${bow(x1, y1, x2, y2, g)} M${p1} L${f2(x2)} ${f2(y2)} L${p2}`;
    return [vEl("path", `d="${dAttr}" fill="none" stroke="${col}" stroke-width="1.7"${dsh}`)];
  });
  const nSvg = boxes.map((b) => {
    const fill = `x="${b.x + 2}" y="${b.y + 2}" width="${b.w - 4}" height="${b.h - 4}" rx="4" fill="var(--dl-note-y)" opacity="0.76"`;
    const rim = `d="${sketchBox(b.x, b.y, b.w, b.h, g)}" fill="none" stroke="var(--dl-ink)" stroke-width="1.5"`;
    const t1 = el("text", `x="${b.x + 12}" y="${b.y + 24}" class="mono-b"`, esc(b.id));
    const t2 = el(
      "text",
      `x="${b.x + 12}" y="${b.y + 44}" class="mono-s"`,
      `${b.files}f · ${b.loc} SLOC`,
    );
    return vEl("rect", fill) + vEl("path", rim) + t1 + t2;
  });
  const vb = `viewBox="0 0 ${width} ${height}" width="100%" role="img"`;
  return el("svg", vb, eSvg.join("") + nSvg.join(""));
}
const LOCI_CSS =
  ":root{--dl-paper:#FCFBF7;--dl-dot:rgba(31,41,55,.14);--dl-ink:#1F2937;--dl-pen-blue:#2563EB;--dl-pen-red:#DC2626;--dl-pen-green:#15803D;--dl-hl:rgba(254,240,138,.76);--dl-note-y:#FEF9C3;--dl-note-g:#DCFCE7}@media(prefers-color-scheme:dark){:root:not([data-theme=light]){--dl-paper:#1F2428;--dl-dot:rgba(231,229,224,.13);--dl-ink:#E7E5E0;--dl-pen-blue:#60A5FA;--dl-pen-red:#F87171;--dl-pen-green:#4ADE80;--dl-note-y:#2D2A1E;--dl-note-g:#1D2E24}}[data-theme=dark]{--dl-paper:#1F2428;--dl-dot:rgba(231,229,224,.13);--dl-ink:#E7E5E0;--dl-pen-blue:#60A5FA;--dl-pen-red:#F87171;--dl-pen-green:#4ADE80;--dl-note-y:#2D2A1E;--dl-note-g:#1D2E24}*{box-sizing:border-box}body{margin:0;background:var(--dl-paper);background-image:radial-gradient(var(--dl-dot) 1.1px,transparent 1.1px);background-size:22px 22px;color:var(--dl-ink);font:16px/1.74 'LXGW WenKai Screen','LXGW WenKai',Georgia,serif}main{max-width:920px;margin:0 auto;padding:24px 16px 56px}h1,h2{margin:22px 0 10px;line-height:1.35}code,.mono,.mono-b,.mono-s{font-family:'JetBrains Mono',ui-monospace,monospace;font-variant-numeric:tabular-nums}.top{display:flex;justify-content:space-between;align-items:center;gap:12px}.btn{border:1.5px solid var(--dl-ink);background:var(--dl-note-y);color:var(--dl-ink);padding:4px 12px;border-radius:6px;cursor:pointer;font:inherit}.tldr{background:var(--dl-note-y);border-left:4px solid var(--dl-pen-red);padding:10px 14px;margin:12px 0}.strip{display:flex;flex-wrap:wrap;gap:16px;border-top:1.5px dashed var(--dl-ink);border-bottom:1.5px dashed var(--dl-ink);padding:10px 0;margin:14px 0}.hero{border:2px solid var(--dl-pen-red);border-radius:999px;padding:1px 10px;color:var(--dl-pen-red)}.sig{border-left:3px solid var(--dl-pen-blue);padding:4px 10px;margin:6px 0;font-size:13.5px;overflow-x:auto}.add{border-color:var(--dl-pen-green)}.rem{border-color:var(--dl-pen-red);text-decoration:line-through}.note{background:var(--dl-note-g);padding:8px 12px;margin:8px 0;border:1px dashed var(--dl-ink)}.mono-b{font-size:13px;font-weight:700;fill:var(--dl-ink)}.mono-s{font-size:11.5px;fill:var(--dl-ink);opacity:.82}svg{max-width:100%;height:auto}";
export function renderLociPreviewHtml(input: {
  title: string;
  current: T.SurfaceSnapshot;
  diff?: T.SurfaceDiff;
  boundaries?: Policy["boundaries"];
  bench?: BenchEmbed;
}): string {
  const { current: cur, diff, bench } = input;
  const sloc = cur.modules.reduce((s, m) => s + m.loc, 0);
  const dTxt = diff
    ? `+${diff.added.length} / ~${diff.changed.length} / -${diff.removed.length} APIs`
    : `${cur.symbols.length} public APIs`;
  const sigEl = (cls: string, body: string) => el("div", `class="sig mono${cls}"`, body);
  const sec = (h: string, b: string) => el("section", "", el("h2", "", h) + b);
  const cut = (s: string) => esc(s.slice(0, 200));
  const loc = (f: string, l: number) => `${esc(f)}:${l}`;
  const fmtS = (p: string, cls: string, s: T.SurfaceSnapshot["symbols"][number]) =>
    sigEl(cls, `${p} [${esc(s.kind)}] ${cut(s.signature)} (${loc(s.file, s.line)})`);
  const fmtC = (c: T.SurfaceDiff["changed"][number]) => {
    const [b, a] = [cut(c.before.signature), cut(c.after.signature)];
    return sigEl("", `~ ${b} -> ${a} (${loc(c.after.file, c.after.line)})`);
  };
  const dRows = diff
    ? [
        ...diff.added.slice(0, 35).map((s) => fmtS("+", " add", s)),
        ...diff.changed.slice(0, 35).map(fmtC),
        ...diff.removed.slice(0, 35).map((s) => fmtS("-", " rem", s)),
      ].join("")
    : "";
  const sRows = cur.symbols
    .slice(0, 60)
    .map((s) => fmtS("·", "", s))
    .join("");
  const more =
    cur.symbols.length > 60 ? el("p", 'class="mono"', `+${cur.symbols.length - 60} more`) : "";
  const fmtB = (b: Policy["boundaries"][number]) =>
    el("div", 'class="note"', `${el("strong", 'class="mono"', esc(b.name))}: ${esc(b.reason)}`);
  const bRows = (input.boundaries ?? []).slice(0, 20).map(fmtB).join("");
  const cleanSvg = bench
    ? bench.svg.replace(SCRIPT_RE, "").replace(/\son[a-z]+\s*=/gi, " data-x=")
    : "";
  const bMeta = bench
    ? `verdict=${esc(bench.verdict)} · ${bench.geomeanSpeedup.toFixed(2)}x · +${bench.faster}/-${bench.slower} (${bench.measured})`
    : "";
  const bSec = bench
    ? sec("4. Paired Benchmark Sketch", el("p", 'class="mono"', bMeta) + cleanSvg)
    : "";
  const js =
    "document.getElementById('dl-t').onclick=()=>{const r=document.documentElement;r.dataset.theme=r.dataset.theme==='dark'?'light':'dark'}";
  const top = el(
    "div",
    'class="top"',
    el("h1", "", esc(input.title)) + el("button", 'class="btn" type="button" id="dl-t"', "明 / 暗"),
  );
  const tldr = el(
    "div",
    'class="tldr"',
    `Loci sketchnote architecture & contract sheet — ${esc(dTxt)}.`,
  );
  const mSpans = `APIs: ${cur.symbols.length}|Modules: ${cur.modules.length}|Core SLOC: ${sloc}`
    .split("|")
    .map((x) => el("span", "", x))
    .join("");
  const strip = el("div", 'class="strip mono"', mSpans + el("span", 'class="hero"', esc(dTxt)));
  const s1 = sec("1. Public API & Parameter Contracts", dRows + sRows + more);
  const s2 = sec(
    "2. Hand-Drawn Module Topology (seed=42)",
    renderTopologySketchSvg(cur.modules, cur.edges, diff),
  );
  const s3 = sec("3. Isolation Boundaries", bRows || el("p", "", "No boundary rules configured."));
  const main = el("main", "", top + tldr + strip + s1 + s2 + s3 + bSec);
  const meta =
    vEl("meta", 'charset="utf-8"') +
    vEl("meta", 'name="viewport" content="width=device-width,initial-scale=1"');
  const hd = el("head", "", meta + el("title", "", esc(input.title)) + el("style", "", LOCI_CSS));
  return `${O}!doctype html${C}${el("html", 'lang="en"', hd + el("body", "", main + el("script", "", js)))}`;
}
export async function buildRepositoryPreview(repoRoot: string, raw?: PreviewOptions) {
  const {
    title: rawT,
    prNumber: pr,
    bundleDir: bd,
    outPath: out,
    ...topo
  } = previewOptionsSchema.parse(raw ?? {});
  const [surf, { boundaries }] = [
    await T.analyzeRepositorySurface(repoRoot, topo),
    loadPolicy(repoRoot),
  ];
  const rep = bd ? await generateBundleReport(resolve(repoRoot, bd)) : null;
  const bench = rep ? { ...rep.summary, svg: rep.comparisonSvg } : undefined;
  const title = rawT ?? `${basename(resolve(repoRoot))}${pr ? ` · PR #${pr}` : ""}`;
  const html = renderLociPreviewHtml({
    title,
    current: surf.current,
    diff: surf.diff,
    boundaries,
    bench,
  });
  if (out) {
    const abs = resolve(repoRoot, out);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, html, "utf8");
  }
  return { html, bytes: Buffer.byteLength(html, "utf8"), surface: surf };
}
