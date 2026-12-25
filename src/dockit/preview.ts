// SPDX-License-Identifier: BSD-2-Clause
// Mobile-first architecture and contract preview HTML builder.

import { existsSync } from "node:fs";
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
import {
  escXml as esc,
  layoutTopologyNodes,
  renderHourglassSvg,
  renderStratifiedBriefSvg,
  renderTopologySketchSvg,
} from "./sketch.ts";
import * as T from "./topology.ts";

export { layoutTopologyNodes, renderTopologySketchSvg };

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

const fmtCode = (s: string) =>
  esc(s).replace(/`([^`]+)`/g, (_, code: string) => `${O}code${C}${code}${O}/code${C}`);
const el = (n: string, a: string, b: string) => `${O}${n}${a ? ` ${a}` : ""}${C}${b}${O}/${n}${C}`;
const vEl = (n: string, a: string) => `${O}${n} ${a}/${C}`;
const SCRIPT_RE = new RegExp(`${O}\\s*/?\\s*script\\b[^${C}]*${C}`, "gi");

const PIN_SVG = `${O}svg class="pin" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"${C}${O}circle cx="10" cy="9" r="6.5" fill="var(--dl-pen-red)" stroke="var(--dl-ink)" stroke-width="1.3"/${C}${O}circle cx="8" cy="7" r="1.8" fill="#fff" opacity=".65"/${C}${O}/svg${C}`;
const CIRCLE_SVG = `${O}svg class="ring" viewBox="0 0 120 38" preserveAspectRatio="none" aria-hidden="true"${C}${O}path d="M8 19 C8 6, 112 4, 113 18 C114 32, 12 35, 7 20 C6 11, 108 8, 110 21" fill="none" stroke="var(--dl-pen-red)" stroke-width="1.9"/${C}${O}/svg${C}`;

const PREVIEW_CSS =
  ":root{--dl-paper:#FCFBF7;--dl-dot:rgba(31,41,55,.13);--dl-ink:#1F2937;--dl-muted:#4B5563;--dl-pen-blue:#2563EB;--dl-pen-red:#DC2626;--dl-pen-green:#15803D;--dl-amber:#B45309;--dl-card:#FFFFFF;--dl-note-y:#FEF9C3;--dl-note-g:#DCFCE7;--dl-note-r:#FFE4E6;--dl-svg-box:#FFFFFF;--dl-svg-hit:#DCFCE7;--dl-band:rgba(37,99,235,.045);--dl-band-rim:rgba(37,99,235,.2);--dl-tape:rgba(250,204,21,.45)}" +
  "@media(prefers-color-scheme:dark){:root:not([data-theme=light]){--dl-paper:#1F2428;--dl-dot:rgba(231,229,224,.11);--dl-ink:#F3F2EE;--dl-muted:#B8C0CC;--dl-pen-blue:#60A5FA;--dl-pen-red:#F87171;--dl-pen-green:#4ADE80;--dl-amber:#FBBF24;--dl-card:#272D33;--dl-note-y:#2C2A20;--dl-note-g:#1F3127;--dl-note-r:#342225;--dl-svg-box:#272D33;--dl-svg-hit:#1F3529;--dl-band:rgba(96,165,250,.08);--dl-band-rim:rgba(96,165,250,.26);--dl-tape:rgba(255,255,255,.18)}}" +
  "[data-theme=dark]{--dl-paper:#1F2428;--dl-dot:rgba(231,229,224,.11);--dl-ink:#F3F2EE;--dl-muted:#B8C0CC;--dl-pen-blue:#60A5FA;--dl-pen-red:#F87171;--dl-pen-green:#4ADE80;--dl-amber:#FBBF24;--dl-card:#272D33;--dl-note-y:#2C2A20;--dl-note-g:#1F3127;--dl-note-r:#342225;--dl-svg-box:#272D33;--dl-svg-hit:#1F3529;--dl-band:rgba(96,165,250,.08);--dl-band-rim:rgba(96,165,250,.26);--dl-tape:rgba(255,255,255,.18)}" +
  "*{box-sizing:border-box}body{margin:0;background:var(--dl-paper);background-image:radial-gradient(var(--dl-dot) 1.15px,transparent 1.15px);background-size:20px 20px;color:var(--dl-ink);font:15.5px/1.72 'Noto Sans CJK SC','Source Han Sans SC','PingFang SC','Microsoft YaHei',system-ui,sans-serif;-webkit-text-size-adjust:100%}" +
  "main{max-width:540px;margin:0 auto;padding:16px 15px 52px;overflow-x:hidden}h1{font-size:clamp(1.22rem,4.5vw,1.52rem);line-height:1.38;margin:8px 0 14px;overflow-wrap:break-word}h2{font-size:1.08rem;margin:24px 0 10px;line-height:1.35}" +
  "code,.mono,.mono-b,.mono-s{font-family:'JetBrains Mono',ui-monospace,SFMono-Regular,monospace;font-variant-numeric:tabular-nums}p code,li code,div code{font-size:.88em;background:rgba(127,127,127,.14);padding:1px 5px;border-radius:4px;overflow-wrap:anywhere}" +
  ".eyebrow{display:flex;justify-content:space-between;align-items:center;gap:10px}.tag{font-size:12.5px;color:var(--dl-pen-blue);border:1.2px solid var(--dl-pen-blue);border-radius:999px;padding:2px 10px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.btn{flex:0 0 auto;white-space:nowrap;border:1.4px solid var(--dl-ink);background:var(--dl-card);color:var(--dl-ink);padding:5px 11px;border-radius:7px;cursor:pointer;font-size:12.5px}" +
  ".tldr{position:relative;background:var(--dl-note-y);border:1.5px solid var(--dl-amber);border-radius:9px;padding:14px 14px 12px;margin:14px 0;box-shadow:0 3px 10px rgba(0,0,0,.12)}.pin{position:absolute;top:-10px;left:14px}.tldr ul{margin:0;padding-left:18px}.tldr li{margin:5px 0}" +
  ".strip{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px 12px;border-top:1.5px dashed var(--dl-muted);border-bottom:1.5px dashed var(--dl-muted);padding:11px 2px;margin:14px 0}.strip>*{min-width:0}.cell-k{font-size:11.5px;color:var(--dl-muted);display:block}.cell-v{font-size:13.5px;font-weight:700}.hero{position:relative;display:inline-block;padding:2px 10px;color:var(--dl-pen-red)}.ring{position:absolute;inset:-3px -4px;width:calc(100% + 8px);height:calc(100% + 6px);pointer-events:none}" +
  ".pair{background:var(--dl-card);border:1.2px solid rgba(127,127,127,.26);border-radius:8px;padding:10px 12px;margin:10px 0}.pair-t{font-weight:700;margin-bottom:6px;font-size:14.5px}.bef{border-left:3px solid var(--dl-pen-red);padding-left:9px;margin:5px 0;color:var(--dl-muted);font-size:14px}.aft{border-left:3px solid var(--dl-pen-green);padding-left:9px;margin:6px 0 2px;font-size:14.2px}" +
  ".walk{background:var(--dl-card);border:1.4px dashed var(--dl-pen-blue);border-radius:9px;padding:11px 13px;margin:12px 0}.walk-in{display:block;margin:6px 0 10px;padding:6px 9px;background:var(--dl-note-y);border-radius:6px;font-size:12.5px;overflow-wrap:anywhere}.w-step{position:relative;padding:4px 0 10px 15px;border-left:2px solid var(--dl-pen-blue);margin-left:5px;font-size:14px}.w-step:last-child{padding-bottom:2px;border-left-color:transparent}.w-step::before{content:'';position:absolute;left:-6px;top:9px;width:10px;height:10px;border-radius:50%;background:var(--dl-pen-blue)}.w-out{display:block;margin-top:3px;font-size:12.2px;color:var(--dl-pen-green);overflow-wrap:anywhere}" +
  ".ok-bar{background:var(--dl-note-g);border:1.4px solid var(--dl-pen-green);border-radius:8px;padding:9px 12px;font-size:14px;margin:8px 0}.ok-bar.warning{background:var(--dl-note-y);border-color:var(--dl-amber)}" +
  ".clause{background:var(--dl-card);border:1.3px solid rgba(127,127,127,.28);border-radius:8px;padding:11px 12px;margin:11px 0}.cl-hd{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px 8px;margin-bottom:7px}.cl-f{min-width:0;font-weight:700;font-size:13px;color:var(--dl-pen-blue);overflow-wrap:anywhere;word-break:break-word}.cl-b{flex-shrink:0;white-space:nowrap;font-size:11.5px;font-weight:700;padding:1px 8px;border-radius:999px;border:1.2px solid currentColor}.cb-g{color:var(--dl-pen-green);background:var(--dl-note-g)}.cb-b{color:var(--dl-pen-blue);background:var(--dl-band)}.cb-m{color:var(--dl-muted);background:var(--dl-band)}.cl-en{background:var(--dl-band);border:1px solid var(--dl-band-rim);border-radius:6px;padding:8px 10px;margin:6px 0 8px;font-size:12.4px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}.cl-zh{border-left:3px solid var(--dl-pen-green);padding-left:9px;margin:6px 0 4px;font-size:14.2px}.cl-src{font-size:12.6px;color:var(--dl-muted);margin-top:5px}.clause code{overflow-wrap:anywhere;word-break:break-word;white-space:pre-wrap}" +
  ".sig{background:var(--dl-card);border-left:3.5px solid var(--dl-pen-blue);border-radius:5px;padding:7px 10px;margin:7px 0;font-size:12.5px;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word}.sig.add{border-color:var(--dl-pen-green)}.sig.rem{border-color:var(--dl-pen-red);text-decoration:line-through}.sig-loc{display:block;font-size:11px;color:var(--dl-muted);margin-top:3px}" +
  ".sticky{position:relative;background:var(--dl-note-y);border:1.3px solid rgba(127,127,127,.35);border-radius:7px;padding:13px 13px 10px;margin:13px 0}.sticky.ret{background:var(--dl-note-r)}.sticky.adp{background:var(--dl-note-g)}.sticky::before{content:'';position:absolute;top:-7px;left:50%;width:54px;height:13px;margin-left:-27px;background:var(--dl-tape);transform:rotate(-1.5deg);border-radius:2px}.st-hd{font-weight:700;padding-right:76px;margin-bottom:4px}.stamp{position:absolute;top:9px;right:10px;transform:rotate(-4deg);border:1.8px solid currentColor;padding:1px 6px;border-radius:4px;font-size:11px;font-weight:700}" +
  ".st-adp{color:var(--dl-pen-green)}.st-ret{color:var(--dl-pen-red)}.st-fbd{color:var(--dl-amber)}.muted{color:var(--dl-muted);font-size:13.5px}" +
  ".f-row{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:5px 0;border-bottom:1px dashed rgba(127,127,127,.22);font-size:12.5px}.f-path{overflow-wrap:anywhere;word-break:break-all}.f-num{flex:0 0 auto;white-space:nowrap}" +
  "details.fold{margin:10px 0;background:var(--dl-card);border:1px dashed var(--dl-muted);border-radius:7px;padding:7px 11px}details.fold summary{cursor:pointer;font-size:13.2px;color:var(--dl-muted)}details.fold ul{margin:8px 0 2px;padding-left:16px;font-size:12px;overflow-wrap:anywhere}" +
  ".mono-b{font-size:13px;font-weight:700;fill:var(--dl-ink)}.mono-s{font-size:11.5px;fill:var(--dl-muted)}.svg-desc{font-size:11.5px;fill:var(--dl-ink)}.svg-band{font-size:12px;font-weight:700;fill:var(--dl-pen-blue)}.svg-hit{font-size:11.5px;font-weight:700;fill:var(--dl-pen-green)}.svg-wall{font-size:11.5px;font-weight:700;fill:var(--dl-pen-red)}svg{max-width:100%;height:auto;display:block}" +
  "@media(min-width:900px){body{font-size:16px}main{max-width:1080px;padding:32px 36px 64px}h1{font-size:2rem;margin:14px 0 20px}h2{font-size:1.25rem;margin-top:30px}.strip{grid-template-columns:repeat(4,minmax(0,1fr));gap:16px;padding:16px 6px;margin:20px 0}.pair,.clause,.walk{padding:14px 16px}.f-row{font-size:13px}}";

export function renderArchitecturePreviewHtml(input: {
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
    ? `相对基线改动 ${ledger.files.length} 个文件（+${ledger.addedLines} / -${ledger.deletedLines} 行），涉及 ${ledger.touchedModules.length} 个已识别模块。`
    : `当前代码库快照包含 ${cur.modules.length} 个核心模块（共 ${sloc} 行核心代码）与 ${cur.symbols.length} 项公开接口。`;
  const autoTrade = diff
    ? apiChangedCount > 0
      ? `公开接口发生 ${apiChangedCount} 处变更（新增 ${diff.added.length} / 调整 ${diff.changed.length} / 移除 ${diff.removed.length}），需重点核对调用方兼容边界。`
      : cur.symbols.length === 0
        ? "当前配置未提取到公开接口，无法判断 API 变化。"
        : "已提取的公开接口未检测到变化，请确认公开入口配置覆盖全部对外模块。"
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

  const scopeVal = ledger ? `${ledger.files.length} 个改动文件` : `${cur.modules.length} 个模块`;
  const lineDelta = ledger ? `+${ledger.addedLines} / -${ledger.deletedLines}` : `${sloc} SLOC`;
  const apiVal = diff
    ? apiChangedCount === 0
      ? cur.symbols.length === 0
        ? "未提取到接口"
        : "0 变动"
      : `+${diff.added.length} / ~${diff.changed.length} / -${diff.removed.length}`
    : `${cur.symbols.length} 项导出`;
  const cell = (k: string, v: string) =>
    el("div", "", el("span", 'class="cell-k"', k) + el("span", 'class="cell-v mono"', v));
  const stripCells = brief?.metrics?.length
    ? brief.metrics
        .map((m) =>
          cell(
            esc(m.label),
            m.highlight ? el("span", 'class="hero"', esc(m.value) + CIRCLE_SVG) : esc(m.value),
          ),
        )
        .join("")
    : cell("变更范围", esc(scopeVal)) +
      cell("代码增删量", el("span", 'class="hero"', esc(lineDelta) + CIRCLE_SVG)) +
      cell("公开 API 契约", esc(apiVal)) +
      cell("核心引擎规模", `${sloc} 行 (${cur.modules.length} 模块)`);
  const strip = el("div", 'class="strip"', stripCells);

  const mechHtml = brief?.mechanisms?.length
    ? brief.mechanisms
        .map((m) =>
          el(
            "div",
            'class="pair"',
            el("div", 'class="pair-t"', fmtCode(m.title)) +
              el("div", 'class="bef"', `${el("strong", "", "旧痛点：")}${fmtCode(m.before)}`) +
              el("div", 'class="aft"', `${el("strong", "", "新设计：")}${fmtCode(m.after)}`),
          ),
        )
        .join("")
    : "";
  const s1 = mechHtml ? sec("一、核心机制演进（旧痛点 → 新设计）", mechHtml) : "";

  const touchedSet = new Set(ledger?.touchedModules ?? []);
  const topoSvg = brief?.hourglass
    ? renderHourglassSvg(brief.hourglass)
    : brief?.strata?.length
      ? renderStratifiedBriefSvg(brief.strata)
      : renderTopologySketchSvg(cur.modules, cur.edges, diff, touchedSet);
  const walkHtml = brief?.walkthrough
    ? el(
        "div",
        'class="walk"',
        el("div", 'class="pair-t"', fmtCode(brief.walkthrough.title)) +
          el("span", 'class="walk-in mono"', `示例输入：${esc(brief.walkthrough.input)}`) +
          brief.walkthrough.steps
            .map((st) =>
              el(
                "div",
                'class="w-step"',
                `${el("strong", "", fmtCode(st.stage))}：${fmtCode(st.action)}` +
                  (st.output ? el("span", 'class="w-out mono"', `→ ${esc(st.output)}`) : ""),
              ),
            )
            .join(""),
      )
    : "";
  const unmappedNote =
    !brief?.hourglass && !brief?.strata?.length && ledger?.unmappedDirs.length
      ? el(
          "p",
          'class="muted"',
          `注：本次还修改了子系统配置外的路径：${ledger.unmappedDirs.map((d) => el("code", "", esc(d))).join("、")}。`,
        )
      : "";
  const s2Title = brief?.hourglass
    ? "二、数据流向沙漏图与真实输入穿行"
    : "二、模块分层与依赖拓扑图";
  const s2 = sec(s2Title, topoSvg + walkHtml + unmappedNote);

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
      : el(
          "div",
          cur.symbols.length === 0 ? 'class="ok-bar warning"' : 'class="ok-bar"',
          cur.symbols.length === 0
            ? "未提取到公开 API 符号，无法判断接口变化。请检查公开入口配置。"
            : "已提取的公开 API 符号未检测到变化。请确认公开入口配置覆盖全部对外模块。",
        );
  const apiDiffBlock =
    diff && apiChangedCount > 0
      ? el(
          "details",
          'class="fold"',
          el(
            "summary",
            "",
            `查看原始 API 符号差异（新增 ${diff.added.length} / 调整 ${diff.changed.length} / 移除 ${diff.removed.length}，每类最多显示前 25 条）`,
          ) + apiDiffHtml,
        )
      : apiDiffHtml;
  const snapItems = cur.symbols
    .slice(0, 80)
    .map((s) =>
      el("li", 'class="mono"', `[${esc(s.kind)}] ${cut(s.signature)} (${esc(s.file)}:${s.line})`),
    )
    .join("");
  const snapTail =
    cur.symbols.length > 80
      ? el("li", "", `…另有 ${cur.symbols.length - 80} 项既有接口已省略`)
      : "";
  const snapFold =
    cur.symbols.length > 0
      ? el(
          "details",
          'class="fold"',
          el(
            "summary",
            "",
            `查看全库既有公开接口基线快照（共 ${cur.symbols.length} 项，默认折叠）`,
          ) + el("ul", "", snapItems + snapTail),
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
        el("summary", "", `架构隔离边界门禁（${bList.length} 条静态规则在守）`) +
          el("ul", "", bCards),
      )
    : "";
  const toneCls = { add: "cb-g", refine: "cb-b", meta: "cb-m" } as const;
  const clausesHtml = (brief?.clauses ?? [])
    .map((c) => {
      const bCls = toneCls[c.tone ?? "add"];
      return el(
        "div",
        'class="clause"',
        el(
          "div",
          'class="cl-hd"',
          el("span", 'class="cl-f mono"', esc(c.file)) +
            el("span", `class="cl-b mono ${bCls}"`, esc(c.badge)),
        ) +
          el("div", 'class="cl-en mono"', esc(c.original)) +
          el("div", 'class="cl-zh"', `${el("strong", "", "直白释义：")}${fmtCode(c.meaning)}`) +
          (c.basis !== undefined
            ? el(
                "div",
                'class="cl-src"',
                `${el("strong", "", "理论与工程依据：")}${fmtCode(c.basis)}`,
              )
            : ""),
      );
    })
    .join("");
  const pureDocClauses = cur.symbols.length === 0 && apiChangedCount === 0 && Boolean(clausesHtml);
  const s3Title = pureDocClauses
    ? "三、逐文件新增原文、直白释义与边界铁律"
    : "三、公开契约、废弃账本与边界铁律";
  const s3Body = (pureDocClauses ? "" : apiDiffBlock) + clausesHtml + decHtml + bFold + snapFold;
  const s3 = sec(s3Title, s3Body);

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
  const fBlock = fRows
    ? el("div", 'class="pair"', el("div", 'class="pair-t"', "实际改动文件明细") + fRows + fMore)
    : "";
  const commitDetails = ledger?.commits.length
    ? el(
        "details",
        'class="fold"',
        el("summary", "", `提交记录（${ledger.commits.length} 条，仅供追溯）`) +
          el(
            "ul",
            "",
            ledger.commits
              .slice(0, 20)
              .map((c) => el("li", 'class="mono"', `${esc(c.sha)} · ${esc(c.subject)}`))
              .join(""),
          ),
      )
    : "";
  const s4 =
    chkHtml || benchHtml || fBlock || commitDetails
      ? sec("四、验证与变更明细", chkHtml + benchHtml + fBlock + commitDetails)
      : "";

  const js =
    "document.getElementById('dl-t').onclick=()=>{const r=document.documentElement;const cur=r.dataset.theme||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');r.dataset.theme=cur==='dark'?'light':'dark'}";
  const main = el("main", "", top + tldr + strip + s1 + s2 + s3 + s4);
  const meta =
    vEl("meta", 'charset="utf-8"') +
    vEl("meta", 'name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"');
  const hd = el(
    "head",
    "",
    meta + el("title", "", esc(input.title)) + el("style", "", PREVIEW_CSS),
  );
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
  const policy = existsSync(resolve(repoRoot, "policy.toml")) ? loadPolicy(repoRoot) : null;
  const subs = topo.subsystems ?? policy?.code.subsystems ?? {};
  const [surf, ledger] = [
    await T.analyzeRepositorySurface(repoRoot, topo),
    collectGitDiffLedger(repoRoot, topo.baseRef, topo.headRef ?? "HEAD", subs),
  ];
  const rep = bd ? await generateBundleReport(resolve(repoRoot, bd)) : null;
  const bench = rep ? { ...rep.summary, svg: rep.comparisonSvg } : undefined;
  const title = rawT ?? `${basename(resolve(repoRoot))}${pr ? ` · PR #${pr}` : ""}`;
  const html = renderArchitecturePreviewHtml({
    title,
    current: surf.current,
    diff: surf.diff,
    boundaries: policy?.boundaries,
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
