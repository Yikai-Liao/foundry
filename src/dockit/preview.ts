// SPDX-License-Identifier: BSD-2-Clause
// Chinese mobile-first Loci hand-drawn sketchnote HTML & 360px stratified SVG topology renderer.

import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { z } from "zod";
import { generateBundleReport } from "../benchkit/index.ts";
import { loadPolicy, type Policy } from "../govkit/policy.ts";
import {
  collectGitDiffLedger,
  type GitDiffLedger,
  type PreviewBrief,
  previewBriefSchema,
  translateBoundaryReason,
} from "./brief.ts";
import * as T from "./topology.ts";

const [O, C] = ["\x3c", "\x3e"];
const ne = z.string().min(1);
export const previewOptionsSchema = T.topologyOptionsSchema.extend({
  title: ne.optional(),
  prNumber: z.number().int().positive().optional(),
  bundleDir: ne.optional(),
  outPath: ne.optional(),
  brief: previewBriefSchema.optional(),
});
export type PreviewOptions = z.input<typeof previewOptionsSchema>;
type RepSum = Awaited<ReturnType<typeof generateBundleReport>>["summary"];
export type BenchEmbed = Pick<
  RepSum,
  "verdict" | "measured" | "faster" | "slower" | "geomeanSpeedup"
> & { svg: string };

const esc = (s: string) => s.replace(/[&\x3c\x3e"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtCode = (s: string) =>
  esc(s).replace(/`([^`]+)`/g, (_, code: string) => `${O}code${C}${code}${O}/code${C}`);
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
  const [amp, nx, ny] = [Math.min(1.6, len * 0.035) * r, -(y2 - y1) / len, (x2 - x1) / len];
  const j = (k = 0.42) => (g() * 2 - 1) * amp * k;
  const b = j(1.1);
  const [cx, cy] = [(x1 + x2) * 0.5 + nx * b + j(), (y1 + y2) * 0.5 + ny * b + j()];
  return `M${f2(x1 + j())} ${f2(y1 + j())} Q${f2(cx)} ${f2(cy)} ${f2(x2 + j())} ${f2(y2 + j())}`;
}
function sketchBox(x: number, y: number, w: number, h: number, g: () => number) {
  const s = (a: number, b: number, c: number, d: number) =>
    `${bow(a, b, c, d, g)} ${bow(a, b, c, d, g, 0.5)}`;
  const [r2, b2] = [x + w, y + h];
  return `${s(x, y, r2, y)} ${s(r2, y, r2, b2)} ${s(r2, b2, x, b2)} ${s(x, b2, x, y)}`;
}
function arrowPath(x1: number, y1: number, x2: number, y2: number, g: () => number) {
  const ang = Math.atan2(y2 - y1, x2 - x1);
  const p1 = `${f2(x2 - 7.5 * Math.cos(ang - 0.42))} ${f2(y2 - 7.5 * Math.sin(ang - 0.42))}`;
  const p2 = `${f2(x2 - 7.5 * Math.cos(ang + 0.42))} ${f2(y2 - 7.5 * Math.sin(ang + 0.42))}`;
  return `${bow(x1, y1, x2, y2, g)} M${p1} L${f2(x2)} ${f2(y2)} L${p2}`;
}

export function layoutTopologyNodes(mods: readonly T.ModuleNode[], edges: readonly T.ModuleEdge[]) {
  const rank = new Map(mods.map((m) => [m.id, 0]));
  for (let i = 0; i < Math.min(mods.length, 8); i++)
    for (const e of edges)
      if (rank.has(e.from) && rank.has(e.to) && e.from !== e.to)
        rank.set(e.to, Math.max(rank.get(e.to)!, Math.min(3, rank.get(e.from)! + 1)));
  const tiers: T.ModuleNode[][] = [[], [], [], []];
  for (const m of mods) tiers[rank.get(m.id) ?? 0]!.push(m);
  const rows: T.ModuleNode[][] = [];
  for (const t of tiers.filter((c) => c.length > 0))
    for (let i = 0; i < t.length; i += 2) rows.push(t.slice(i, i + 2));
  const [W, padX, padY, h, gapX, gapY] = [360, 14, 16, 62, 12, 28];
  const boxes = rows.flatMap((row, ri) => {
    const y = padY + ri * (h + gapY);
    if (row.length === 1) return [{ ...row[0]!, x: padX, y, w: W - padX * 2, h }];
    const w2 = (W - padX * 2 - gapX) / 2;
    return row.map((m, ci) => ({ ...m, x: padX + ci * (w2 + gapX), y, w: w2, h }));
  });
  const height = Math.max(96, padY * 2 + rows.length * h + Math.max(0, rows.length - 1) * gapY);
  return { boxes, width: W, height };
}

export function renderTopologySketchSvg(
  mods: readonly T.ModuleNode[],
  edges: readonly T.ModuleEdge[],
  diff?: Pick<T.SurfaceDiff, "addedEdges" | "removedEdges">,
  touchedIds?: ReadonlySet<string>,
): string {
  if (!mods.length) return el("p", 'class="muted"', "当前仓库未配置 AST 代码子系统，详见下方文件变更账本。");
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
    const down = a.y <= b.y;
    const [x1, y1] = a.y === b.y ? [a.x + a.w, a.y + a.h * 0.5] : [a.x + a.w * 0.5, down ? a.y + a.h : a.y];
    const [x2, y2] = a.y === b.y ? [b.x, b.y + b.h * 0.5] : [b.x + b.w * 0.5, down ? b.y : b.y + b.h];
    const col = `var(--dl-pen-${e.st === "add" ? "green" : e.st === "rem" ? "red" : "blue"})`;
    const dsh = e.st === "rem" ? ' stroke-dasharray="5 4"' : "";
    return [vEl("path", `d="${arrowPath(x1, y1, x2, y2, g)}" fill="none" stroke="${col}" stroke-width="1.6"${dsh}`)];
  });
  const nSvg = boxes.map((b) => {
    const hit = touchedIds?.has(b.id) ?? false;
    const bg = hit ? "var(--dl-svg-hit)" : "var(--dl-svg-box)";
    const stroke = hit ? "var(--dl-pen-green)" : "var(--dl-ink)";
    const fill = `x="${b.x + 2}" y="${b.y + 2}" width="${b.w - 4}" height="${b.h - 4}" rx="6" fill="${bg}"`;
    const rim = `d="${sketchBox(b.x, b.y, b.w, b.h, g)}" fill="none" stroke="${stroke}" stroke-width="${hit ? "1.9" : "1.4"}"`;
    const tag = hit
      ? el("text", `x="${b.x + b.w - 10}" y="${b.y + 22}" text-anchor="end" class="svg-hit"`, "本次变更")
      : "";
    const t1 = el("text", `x="${b.x + 12}" y="${b.y + 24}" class="mono-b"`, esc(b.id));
    const t2 = el("text", `x="${b.x + 12}" y="${b.y + 45}" class="mono-s"`, `${b.files} 文件 · ${b.loc} 行核心代码`);
    return vEl("rect", fill) + vEl("path", rim) + t1 + t2 + tag;
  });
  return el("svg", `viewBox="0 0 ${width} ${height}" width="100%" role="img"`, eSvg.join("") + nSvg.join(""));
}

function renderStratifiedBriefSvg(strata: NonNullable<PreviewBrief["strata"]>): string {
  const [W, g, parts] = [360, createRng(42), [] as string[]];
  let y = 10;
  strata.forEach((band, bi) => {
    const bandTop = y;
    y += 28;
    const boxStart = y;
    for (const m of band.modules) {
      const [bx, bw, bh] = [20, W - 40, 62];
      const hit = Boolean(m.touched);
      const bg = hit ? "var(--dl-svg-hit)" : "var(--dl-svg-box)";
      const stroke = hit ? "var(--dl-pen-green)" : "var(--dl-ink)";
      parts.push(vEl("rect", `x="${bx + 2}" y="${y + 2}" width="${bw - 4}" height="${bh - 4}" rx="6" fill="${bg}"`));
      parts.push(vEl("path", `d="${sketchBox(bx, y, bw, bh, g)}" fill="none" stroke="${stroke}" stroke-width="${hit ? "1.8" : "1.35"}"`));
      parts.push(el("text", `x="${bx + 11}" y="${y + 22}" class="mono-b"`, esc(m.id)));
      parts.push(
        el(
          "text",
          `x="${bx + bw - 10}" y="${y + 22}" text-anchor="end" class="${hit ? "svg-hit" : "mono-s"}"`,
          esc(m.meta),
        ),
      );
      parts.push(el("text", `x="${bx + 11}" y="${y + 44}" class="svg-desc"`, esc(m.desc.slice(0, 25))));
      y += bh + 9;
    }
    const bandH = y - bandTop + 3;
    parts.unshift(
      vEl("rect", `x="10" y="${bandTop}" width="${W - 20}" height="${bandH}" rx="9" fill="var(--dl-band)" stroke="var(--dl-band-rim)" stroke-width="1"`),
      el("text", `x="20" y="${boxStart - 9}" class="svg-band"`, `${esc(band.level)} · ${esc(band.title)}（${esc(band.role)}）`),
    );
    y += 8;
    if (band.barrierBelow) {
      const ly = y + 8;
      parts.push(vEl("path", `d="${bow(18, ly, W - 18, ly, g)}" fill="none" stroke="var(--dl-pen-red)" stroke-width="1.6" stroke-dasharray="6 4"`));
      parts.push(vEl("rect", `x="44" y="${ly - 10}" width="${W - 88}" height="20" rx="10" fill="var(--dl-paper)"`));
      parts.push(el("text", `x="${W / 2}" y="${ly + 4}" text-anchor="middle" class="svg-wall"`, `隔离红线：${esc(band.barrierBelow.slice(0, 22))}`));
      y += 24;
    } else if (bi < strata.length - 1) {
      parts.push(vEl("path", `d="${arrowPath(W / 2, y - 2, W / 2, y + 16, g)}" fill="none" stroke="var(--dl-pen-blue)" stroke-width="1.7"`));
      y += 20;
    }
  });
  return el("svg", `viewBox="0 0 ${W} ${y + 8}" width="100%" role="img"`, parts.join(""));
}

const PIN_SVG = `${O}svg class="pin" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"${C}${O}circle cx="10" cy="9" r="6.5" fill="var(--dl-pen-red)" stroke="var(--dl-ink)" stroke-width="1.3"/${C}${O}circle cx="8" cy="7" r="1.8" fill="#fff" opacity=".65"/${C}${O}/svg${C}`;
const CIRCLE_SVG = `${O}svg class="ring" viewBox="0 0 120 38" preserveAspectRatio="none" aria-hidden="true"${C}${O}path d="M8 19 C8 6, 112 4, 113 18 C114 32, 12 35, 7 20 C6 11, 108 8, 110 21" fill="none" stroke="var(--dl-pen-red)" stroke-width="1.9"/${C}${O}/svg${C}`;

const LOCI_CSS =
  ":root{--dl-paper:#FCFBF7;--dl-dot:rgba(31,41,55,.13);--dl-ink:#1F2937;--dl-muted:#4B5563;--dl-pen-blue:#2563EB;--dl-pen-red:#DC2626;--dl-pen-green:#15803D;--dl-amber:#B45309;--dl-card:#FFFFFF;--dl-note-y:#FEF9C3;--dl-note-g:#DCFCE7;--dl-note-r:#FFE4E6;--dl-svg-box:#FFFFFF;--dl-svg-hit:#DCFCE7;--dl-band:rgba(37,99,235,.045);--dl-band-rim:rgba(37,99,235,.2);--dl-tape:rgba(250,204,21,.45)}" +
  "@media(prefers-color-scheme:dark){:root:not([data-theme=light]){--dl-paper:#1F2428;--dl-dot:rgba(231,229,224,.11);--dl-ink:#F3F2EE;--dl-muted:#B8C0CC;--dl-pen-blue:#60A5FA;--dl-pen-red:#F87171;--dl-pen-green:#4ADE80;--dl-amber:#FBBF24;--dl-card:#272D33;--dl-note-y:#2C2A20;--dl-note-g:#1F3127;--dl-note-r:#342225;--dl-svg-box:#272D33;--dl-svg-hit:#1F3529;--dl-band:rgba(96,165,250,.07);--dl-band-rim:rgba(96,165,250,.24);--dl-tape:rgba(255,255,255,.18)}}" +
  "[data-theme=dark]{--dl-paper:#1F2428;--dl-dot:rgba(231,229,224,.11);--dl-ink:#F3F2EE;--dl-muted:#B8C0CC;--dl-pen-blue:#60A5FA;--dl-pen-red:#F87171;--dl-pen-green:#4ADE80;--dl-amber:#FBBF24;--dl-card:#272D33;--dl-note-y:#2C2A20;--dl-note-g:#1F3127;--dl-note-r:#342225;--dl-svg-box:#272D33;--dl-svg-hit:#1F3529;--dl-band:rgba(96,165,250,.07);--dl-band-rim:rgba(96,165,250,.24);--dl-tape:rgba(255,255,255,.18)}" +
  "*{box-sizing:border-box}body{margin:0;background:var(--dl-paper);background-image:radial-gradient(var(--dl-dot) 1.15px,transparent 1.15px);background-size:20px 20px;color:var(--dl-ink);font:15.5px/1.72 'LXGW WenKai Screen','LXGW WenKai','PingFang SC','Hiragino Sans GB','Noto Serif CJK SC',serif;-webkit-text-size-adjust:100%}" +
  "main{max-width:540px;margin:0 auto;padding:16px 15px 52px;overflow-x:hidden}h1{font-size:clamp(1.22rem,4.5vw,1.52rem);line-height:1.38;margin:8px 0 14px;overflow-wrap:break-word}h2{font-size:1.08rem;margin:24px 0 10px;line-height:1.35;display:flex;align-items:center;gap:6px}" +
  "code,.mono,.mono-b,.mono-s{font-family:'JetBrains Mono',ui-monospace,SFMono-Regular,monospace;font-variant-numeric:tabular-nums}p code,li code{font-size:.88em;background:rgba(127,127,127,.14);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}" +
  ".eyebrow{display:flex;justify-content:space-between;align-items:center;gap:10px}.tag{font-size:12.5px;color:var(--dl-pen-blue);border:1.2px solid var(--dl-pen-blue);border-radius:999px;padding:2px 10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.btn{flex:0 0 auto;white-space:nowrap;border:1.4px solid var(--dl-ink);background:var(--dl-card);color:var(--dl-ink);padding:5px 11px;border-radius:7px;cursor:pointer;font-size:12.5px}" +
  ".tldr{position:relative;background:var(--dl-note-y);border:1.5px solid var(--dl-amber);border-radius:9px;padding:14px 14px 12px;margin:14px 0;box-shadow:0 3px 10px rgba(0,0,0,.12)}.pin{position:absolute;top:-10px;left:14px}.tldr ul{margin:0;padding-left:18px}.tldr li{margin:5px 0}" +
  ".strip{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px 12px;border-top:1.5px dashed var(--dl-muted);border-bottom:1.5px dashed var(--dl-muted);padding:11px 2px;margin:14px 0}.cell-k{font-size:11.5px;color:var(--dl-muted);display:block}.cell-v{font-size:13.5px;font-weight:700}.hero{position:relative;display:inline-block;padding:2px 10px;color:var(--dl-pen-red)}.ring{position:absolute;inset:-3px -4px;width:calc(100% + 8px);height:calc(100% + 6px);pointer-events:none}" +
  ".pair{background:var(--dl-card);border:1.2px solid rgba(127,127,127,.26);border-radius:8px;padding:10px 12px;margin:10px 0}.pair-t{font-weight:700;margin-bottom:6px;font-size:14.5px}.bef{border-left:3px solid var(--dl-pen-red);padding-left:9px;margin:5px 0;color:var(--dl-muted);font-size:14px}.aft{border-left:3px solid var(--dl-pen-green);padding-left:9px;margin:6px 0 2px;font-size:14.2px}" +
  ".ok-bar{background:var(--dl-note-g);border:1.4px solid var(--dl-pen-green);border-radius:8px;padding:9px 12px;font-size:14px;margin:8px 0}" +
  ".sig{background:var(--dl-card);border-left:3.5px solid var(--dl-pen-blue);border-radius:5px;padding:7px 10px;margin:7px 0;font-size:12.5px;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}.sig.add{border-color:var(--dl-pen-green)}.sig.rem{border-color:var(--dl-pen-red);text-decoration:line-through}.sig-loc{display:block;font-size:11px;color:var(--dl-muted);margin-top:3px}" +
  ".sticky{position:relative;background:var(--dl-note-y);border:1.3px solid rgba(127,127,127,.35);border-radius:7px;padding:13px 13px 10px;margin:13px 0}.sticky.ret{background:var(--dl-note-r)}.sticky.adp{background:var(--dl-note-g)}.sticky::before{content:'';position:absolute;top:-7px;left:50%;width:54px;height:13px;margin-left:-27px;background:var(--dl-tape);transform:rotate(-1.5deg);border-radius:2px}.st-hd{font-weight:700;padding-right:76px;margin-bottom:4px}.stamp{position:absolute;top:9px;right:10px;transform:rotate(-4deg);border:1.8px solid currentColor;padding:1px 6px;border-radius:4px;font-size:11px;font-weight:700}" +
  ".st-adp{color:var(--dl-pen-green)}.st-ret{color:var(--dl-pen-red)}.st-fbd{color:var(--dl-amber)}.muted{color:var(--dl-muted);font-size:13.5px}" +
  ".f-row{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:5px 0;border-bottom:1px dashed rgba(127,127,127,.22);font-size:12.5px}.f-path{overflow-wrap:anywhere;word-break:break-all}.f-num{flex:0 0 auto;white-space:nowrap}" +
  "details.fold{margin:10px 0;background:var(--dl-card);border:1px dashed var(--dl-muted);border-radius:7px;padding:7px 11px}details.fold summary{cursor:pointer;font-size:13.2px;color:var(--dl-muted)}details.fold ul{margin:8px 0 2px;padding-left:16px;font-size:12px;overflow-wrap:anywhere}" +
  ".mono-b{font-size:13.5px;font-weight:700;fill:var(--dl-ink)}.mono-s{font-size:11.5px;fill:var(--dl-muted)}.svg-desc{font-size:12.2px;fill:var(--dl-ink)}.svg-band{font-size:11.5px;font-weight:700;fill:var(--dl-pen-blue)}.svg-hit{font-size:11px;font-weight:700;fill:var(--dl-pen-green)}.svg-wall{font-size:11px;font-weight:700;fill:var(--dl-pen-red)}svg{max-width:100%;height:auto;display:block}";

export function renderLociPreviewHtml(input: {
  title: string;
  current: T.SurfaceSnapshot;
  diff?: T.SurfaceDiff;
  boundaries?: Policy["boundaries"];
  bench?: BenchEmbed;
  ledger?: GitDiffLedger;
  brief?: PreviewBrief;
}): string {
  const { current: cur, diff, bench, ledger, brief } = input;
  const sloc = cur.modules.reduce((s, m) => s + m.loc, 0);
  const apiChangedCount = diff ? diff.added.length + diff.changed.length + diff.removed.length : 0;
  const sec = (h: string, b: string) => el("section", "", el("h2", "", h) + b);
  const eyebrowTxt =
    brief?.eyebrow ?? (ledger ? `基准 ${ledger.mergeBase} → ${ledger.headSha}` : "架构快照");
  const top =
    el(
      "div",
      'class="eyebrow"',
      el("span", 'class="tag mono"', esc(eyebrowTxt)) +
        el("button", 'class="btn" type="button" id="dl-t"', "浅色 / 深色"),
    ) + el("h1", "", esc(input.title));

  const autoIntent = ledger
    ? `基于共同祖先 \`${ledger.mergeBase}\` 共提交 ${ledger.commits.length} 笔变更，修改 ${ledger.files.length} 个文件（+${ledger.addedLines} / -${ledger.deletedLines} 行）。`
    : `当前代码库快照包含 ${cur.modules.length} 个核心模块（共 ${sloc} 行核心代码）与 ${cur.symbols.length} 项公开接口。`;
  const autoTrade = diff
    ? apiChangedCount > 0
      ? `公开接口发生 ${apiChangedCount} 处变更（新增 ${diff.added.length} / 调整 ${diff.changed.length} / 移除 ${diff.removed.length}），需重点核对调用方兼容边界。`
      : "本次聚焦内部架构或治理规则收敛，外部公开接口保持 100% 零变动。"
    : "快照模式仅展示当前主干模块边界与接口基线。";
  const autoVer = bench
    ? `配对基准结论：${bench.verdict}（几何平均 ${bench.geomeanSpeedup.toFixed(2)}x，更快 ${bench.faster} 项 / 退化 ${bench.slower} 项）。`
    : `已载入 ${(input.boundaries ?? []).length} 条静态架构隔离边界规则。`;
  const sum = brief?.summary ?? { intent: autoIntent, tradeoff: autoTrade, verification: autoVer };
  const tldr = el(
    "div",
    'class="tldr"',
    PIN_SVG +
      el(
        "ul",
        "",
        el("li", "", `${el("strong", "", "改动主旨：")}${fmtCode(sum.intent)}`) +
          el("li", "", `${el("strong", "", "核心取舍：")}${fmtCode(sum.tradeoff)}`) +
          el("li", "", `${el("strong", "", "验证边界：")}${fmtCode(sum.verification)}`),
      ),
  );

  const scopeVal = ledger ? `${ledger.files.length} 文件 · ${ledger.commits.length} 提交` : `${cur.modules.length} 个模块`;
  const lineDelta = ledger ? `+${ledger.addedLines} / -${ledger.deletedLines}` : `${sloc} SLOC`;
  const apiVal = diff
    ? apiChangedCount === 0
      ? "0 变动（全兼容）"
      : `+${diff.added.length} / ~${diff.changed.length} / -${diff.removed.length}`
    : `${cur.symbols.length} 项导出`;
  const cell = (k: string, v: string) =>
    el("div", "", el("span", 'class="cell-k"', k) + el("span", 'class="cell-v mono"', v));
  const strip = el(
    "div",
    'class="strip"',
    cell("变更范围", esc(scopeVal)) +
      cell("代码增删量", el("span", 'class="hero"', esc(lineDelta) + CIRCLE_SVG)) +
      cell("公开 API 契约", esc(apiVal)) +
      cell("核心引擎规模", `${sloc} 行 (${cur.modules.length} 模块)`),
  );

  const mechHtml = brief?.mechanisms?.length
    ? brief.mechanisms
        .map((m) =>
          el(
            "div",
            'class="pair"',
            el("div", 'class="pair-t"', fmtCode(m.title)) +
              el("div", 'class="bef"', `${el("strong", "", "旧痛点：")}${fmtCode(m.before)}`) +
              el("div", 'class="aft"', `${el("strong", "", "新机制：")}${fmtCode(m.after)}`),
          ),
        )
        .join("")
    : ledger?.commits.length
      ? el(
          "div",
          'class="pair"',
          el("div", 'class="pair-t"', "提交演进脉络") +
            ledger.commits
              .slice(0, 8)
              .map((c) => el("div", 'class="aft mono"', `${esc(c.sha)} · ${esc(c.subject)}`))
              .join(""),
        )
      : "";
  const s1 = mechHtml ? sec("一、核心机制演进（旧痛点 → 新设计）", mechHtml) : "";

  const touchedSet = new Set(ledger?.touchedModules ?? []);
  const topoSvg = brief?.strata?.length
    ? renderStratifiedBriefSvg(brief.strata)
    : renderTopologySketchSvg(cur.modules, cur.edges, diff, touchedSet);
  const unmappedNote =
    !brief?.strata?.length && ledger?.unmappedDirs.length
      ? el(
          "p",
          'class="muted"',
          `注：本次还修改了子系统配置外的路径：${ledger.unmappedDirs.map((d) => el("code", "", esc(d))).join("、")}。`,
        )
      : "";
  const s2 = sec("二、多级原语与模块分层拓扑", topoSvg + unmappedNote);

  const cut = (s: string) => esc(s.slice(0, 220));
  const fmtS = (p: string, cls: string, s: T.SurfaceSnapshot["symbols"][number]) =>
    el(
      "div",
      `class="sig mono${cls}"`,
      `${p} [${esc(s.kind)}] ${cut(s.signature)}${el("span", 'class="sig-loc"', `${esc(s.file)}:${s.line}`)}`,
    );
  const fmtC = (c: T.SurfaceDiff["changed"][number]) =>
    el(
      "div",
      'class="sig mono"',
      `~ 变更前: ${cut(c.before.signature)}\n  变更后: ${cut(c.after.signature)}${el("span", 'class="sig-loc"', `${esc(c.after.file)}:${c.after.line}`)}`,
    );
  const apiDiffHtml =
    diff && apiChangedCount > 0
      ? [
          ...diff.added.slice(0, 25).map((s) => fmtS("+", " add", s)),
          ...diff.changed.slice(0, 25).map(fmtC),
          ...diff.removed.slice(0, 25).map((s) => fmtS("-", " rem", s)),
        ].join("")
      : el("div", 'class="ok-bar"', "公开 API 契约零变动：本次未新增、修改或破坏任何外部导出符号。");
  const snapItems = cur.symbols
    .slice(0, 80)
    .map((s) => el("li", 'class="mono"', `[${esc(s.kind)}] ${cut(s.signature)} (${esc(s.file)}:${s.line})`))
    .join("");
  const snapTail =
    cur.symbols.length > 80 ? el("li", "", `…另有 ${cur.symbols.length - 80} 项既有接口已省略`) : "";
  const snapFold =
    cur.symbols.length > 0
      ? el(
          "details",
          'class="fold"',
          el("summary", "", `查看全库既有公开接口基线快照（共 ${cur.symbols.length} 项，默认折叠）`) +
            el("ul", "", snapItems + snapTail),
        )
      : "";

  const stampMap = {
    adopted: { cls: " adp", st: "st-adp", txt: "已采纳" },
    retired: { cls: " ret", st: "st-ret", txt: "已废弃" },
    forbid: { cls: "", st: "st-fbd", txt: "严禁回退" },
  } as const;
  const decHtml = (brief?.decisions ?? [])
    .map((d) => {
      const m = stampMap[d.kind];
      return el(
        "div",
        `class="sticky${m.cls}"`,
        el("span", `class="stamp ${m.st}"`, m.txt) +
          el("div", 'class="st-hd"', fmtCode(d.title)) +
          el("div", "", fmtCode(d.detail)),
      );
    })
    .join("");
  const bList = (input.boundaries ?? []).slice(0, 12);
  const bCards = bList
    .map((b) =>
      el(
        "li",
        "",
        `${el("code", "", esc(b.name))}：${fmtCode(translateBoundaryReason(b.name, b.reason, brief?.boundariesZh))}`,
      ),
    )
    .join("");
  const bFold = bList.length
    ? el(
        "details",
        'class="fold"',
        el("summary", "", `架构隔离边界门禁（${bList.length} 条静态规则在守）`) + el("ul", "", bCards),
      )
    : "";
  const s3 = sec("三、公开契约、废弃账本与边界铁律", apiDiffHtml + decHtml + bFold + snapFold);

  const chkHtml = brief?.checks
    ? el(
        "div",
        'class="pair"',
        el(
          "div",
          'class="aft"',
          `${el("strong", "", "已验证通过：")}${brief.checks.passed.map(fmtCode).join("；")}`,
        ) +
          (brief.checks.uncovered.length
            ? el(
                "div",
                'class="bef"',
                `${el("strong", "", "本次未覆盖边界：")}${brief.checks.uncovered.map(fmtCode).join("；")}`,
              )
            : ""),
      )
    : "";
  const cleanSvg = bench
    ? bench.svg.replace(SCRIPT_RE, "").replace(/\son[a-z]+\s*=/gi, " data-x=")
    : "";
  const benchHtml = bench
    ? el(
        "div",
        'class="pair"',
        el(
          "div",
          'class="pair-t mono"',
          `配对基准：${esc(bench.verdict)} · 几何平均 ${bench.geomeanSpeedup.toFixed(2)}x（+${bench.faster} 更快 / -${bench.slower} 变慢，共 ${bench.measured} 项）`,
        ) + cleanSvg,
      )
    : "";
  const fRows = (ledger?.files ?? [])
    .slice(0, 12)
    .map((f) => {
      const deltaTxt = f.binary ? "二进制文件" : `+${f.added} / -${f.deleted}`;
      return el(
        "div",
        'class="f-row mono"',
        el("span", 'class="f-path"', esc(f.path)) + el("span", 'class="f-num"', deltaTxt),
      );
    })
    .join("");
  const fMore =
    (ledger?.files.length ?? 0) > 12
      ? el("p", 'class="muted"', `…另有 ${ledger!.files.length - 12} 个小幅改动文件`)
      : "";
  const fBlock = fRows ? el("div", 'class="pair"', el("div", 'class="pair-t"', "实际改动文件明细") + fRows + fMore) : "";
  const s4 =
    chkHtml || benchHtml || fBlock
      ? sec("四、验证门禁与变更文件账本", chkHtml + benchHtml + fBlock)
      : "";

  const js =
    "document.getElementById('dl-t').onclick=()=>{const r=document.documentElement;const cur=r.dataset.theme||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');r.dataset.theme=cur==='dark'?'light':'dark'}";
  const main = el("main", "", top + tldr + strip + s1 + s2 + s3 + s4);
  const meta =
    vEl("meta", 'charset="utf-8"') +
    vEl("meta", 'name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"');
  const hd = el("head", "", meta + el("title", "", esc(input.title)) + el("style", "", LOCI_CSS));
  return `${O}!doctype html${C}${el("html", 'lang="zh-CN"', hd + el("body", "", main + el("script", "", js)))}`;
}

export async function buildRepositoryPreview(repoRoot: string, raw?: PreviewOptions) {
  const {
    title: rawT,
    prNumber: pr,
    bundleDir: bd,
    outPath: out,
    brief,
    ...topo
  } = previewOptionsSchema.parse(raw ?? {});
  const policy = loadPolicy(repoRoot);
  const subs = topo.subsystems ?? policy.code.subsystems;
  const [surf, ledger] = [
    await T.analyzeRepositorySurface(repoRoot, topo),
    collectGitDiffLedger(repoRoot, topo.baseRef, topo.headRef ?? "HEAD", subs),
  ];
  const rep = bd ? await generateBundleReport(resolve(repoRoot, bd)) : null;
  const bench = rep ? { ...rep.summary, svg: rep.comparisonSvg } : undefined;
  const title = rawT ?? `${basename(resolve(repoRoot))}${pr ? ` · PR #${pr}` : ""}`;
  const html = renderLociPreviewHtml({
    title,
    current: surf.current,
    diff: surf.diff,
    boundaries: policy.boundaries,
    bench,
    ledger,
    brief,
  });
  if (out) {
    const abs = resolve(repoRoot, out);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, html, "utf8");
  }
  return { html, bytes: Buffer.byteLength(html, "utf8"), surface: surf, ledger };
}
