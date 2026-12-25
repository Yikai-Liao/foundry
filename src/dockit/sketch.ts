// SPDX-License-Identifier: BSD-2-Clause
// Deterministic seed-42 hand-drawn SVG diagram renderers (Pinched Hourglass, Stratified Bands, & AST Topology).

import type { HourglassDiagram, PreviewBrief } from "./brief.ts";
import type * as T from "./topology.ts";

const [O, C] = ["\x3c", "\x3e"];
export const escXml = (s: string) => s.replace(/[&\x3c\x3e"']/g, (c) => `&#${c.charCodeAt(0)};`);
const el = (n: string, a: string, b: string) => `${O}${n}${a ? ` ${a}` : ""}${C}${b}${O}/${n}${C}`;
const vEl = (n: string, a: string) => `${O}${n} ${a}/${C}`;
const f2 = (n: number) => Number(n.toFixed(2)).toString();

export function clampUnits(text: string, maxHalfwidth: number): string {
  let [u, out] = [0, ""];
  for (const ch of text) {
    const w = ch.charCodeAt(0) > 0x7f ? 2 : 1;
    if (u + w > maxHalfwidth) return `${out}…`;
    u += w;
    out += ch;
  }
  return out;
}

export function createRng(seed = 42) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function bow(x1: number, y1: number, x2: number, y2: number, g: () => number, r = 1) {
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (len < 0.5) return `M${f2(x1)} ${f2(y1)} L${f2(x2)} ${f2(y2)}`;
  const [amp, nx, ny] = [Math.min(1.6, len * 0.035) * r, -(y2 - y1) / len, (x2 - x1) / len];
  const j = (k = 0.42) => (g() * 2 - 1) * amp * k;
  const b = j(1.1);
  const [cx, cy] = [(x1 + x2) * 0.5 + nx * b + j(), (y1 + y2) * 0.5 + ny * b + j()];
  return `M${f2(x1 + j())} ${f2(y1 + j())} Q${f2(cx)} ${f2(cy)} ${f2(x2 + j())} ${f2(y2 + j())}`;
}

export function sketchBox(x: number, y: number, w: number, h: number, g: () => number) {
  const s = (a: number, b: number, c: number, d: number) =>
    `${bow(a, b, c, d, g)} ${bow(a, b, c, d, g, 0.5)}`;
  const [r2, b2] = [x + w, y + h];
  return `${s(x, y, r2, y)} ${s(r2, y, r2, b2)} ${s(r2, b2, x, b2)} ${s(x, b2, x, y)}`;
}

export function arrowPath(x1: number, y1: number, x2: number, y2: number, g: () => number) {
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
  if (!mods.length)
    return el("p", 'class="muted"', "当前仓库未配置 AST 代码子系统，详见下方文件变更账本。");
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
    const [x1, y1] =
      a.y === b.y ? [a.x + a.w, a.y + a.h * 0.5] : [a.x + a.w * 0.5, down ? a.y + a.h : a.y];
    const [x2, y2] =
      a.y === b.y ? [b.x, b.y + b.h * 0.5] : [b.x + b.w * 0.5, down ? b.y : b.y + b.h];
    const col = `var(--dl-pen-${e.st === "add" ? "green" : e.st === "rem" ? "red" : "blue"})`;
    const dsh = e.st === "rem" ? ' stroke-dasharray="5 4"' : "";
    return [
      vEl(
        "path",
        `d="${arrowPath(x1, y1, x2, y2, g)}" fill="none" stroke="${col}" stroke-width="1.6"${dsh}`,
      ),
    ];
  });
  const nSvg = boxes.map((b) => {
    const hit = touchedIds?.has(b.id) ?? false;
    const bg = hit ? "var(--dl-svg-hit)" : "var(--dl-svg-box)";
    const stroke = hit ? "var(--dl-pen-green)" : "var(--dl-ink)";
    const fill = `x="${b.x + 2}" y="${b.y + 2}" width="${b.w - 4}" height="${b.h - 4}" rx="6" fill="${bg}"`;
    const rim = `d="${sketchBox(b.x, b.y, b.w, b.h, g)}" fill="none" stroke="${stroke}" stroke-width="${hit ? "1.9" : "1.4"}"`;
    const tag = hit
      ? el(
          "text",
          `x="${b.x + b.w - 10}" y="${b.y + 22}" text-anchor="end" class="svg-hit"`,
          "本次变更",
        )
      : "";
    const t1 = el("text", `x="${b.x + 12}" y="${b.y + 24}" class="mono-b"`, escXml(b.id));
    const t2 = el(
      "text",
      `x="${b.x + 12}" y="${b.y + 45}" class="mono-s"`,
      `${b.files} 文件 · ${b.loc} 行核心代码`,
    );
    return vEl("rect", fill) + vEl("path", rim) + t1 + t2 + tag;
  });
  return el(
    "svg",
    `viewBox="0 0 ${width} ${height}" width="100%" role="img"`,
    eSvg.join("") + nSvg.join(""),
  );
}

export function renderStratifiedBriefSvg(strata: NonNullable<PreviewBrief["strata"]>): string {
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
      parts.push(
        vEl(
          "rect",
          `x="${bx + 2}" y="${y + 2}" width="${bw - 4}" height="${bh - 4}" rx="6" fill="${bg}"`,
        ),
      );
      parts.push(
        vEl(
          "path",
          `d="${sketchBox(bx, y, bw, bh, g)}" fill="none" stroke="${stroke}" stroke-width="${hit ? "1.8" : "1.35"}"`,
        ),
      );
      parts.push(el("text", `x="${bx + 11}" y="${y + 22}" class="mono-b"`, escXml(m.id)));
      parts.push(
        el(
          "text",
          `x="${bx + bw - 10}" y="${y + 22}" text-anchor="end" class="${hit ? "svg-hit" : "mono-s"}"`,
          escXml(m.meta),
        ),
      );
      parts.push(
        el("text", `x="${bx + 11}" y="${y + 44}" class="svg-desc"`, escXml(clampUnits(m.desc, 44))),
      );
      y += bh + 9;
    }
    const bandH = y - bandTop + 3;
    parts.unshift(
      vEl(
        "rect",
        `x="10" y="${bandTop}" width="${W - 20}" height="${bandH}" rx="9" fill="var(--dl-band)" stroke="var(--dl-band-rim)" stroke-width="1"`,
      ),
      el(
        "text",
        `x="20" y="${boxStart - 9}" class="svg-band"`,
        `${escXml(band.level)} · ${escXml(band.title)}（${escXml(band.role)}）`,
      ),
    );
    y += 8;
    if (band.barrierBelow) {
      const ly = y + 8;
      parts.push(
        vEl(
          "path",
          `d="${bow(18, ly, W - 18, ly, g)}" fill="none" stroke="var(--dl-pen-red)" stroke-width="1.6" stroke-dasharray="6 4"`,
        ),
      );
      parts.push(
        vEl(
          "rect",
          `x="40" y="${ly - 10}" width="${W - 80}" height="20" rx="10" fill="var(--dl-paper)"`,
        ),
      );
      parts.push(
        el(
          "text",
          `x="${W / 2}" y="${ly + 4}" text-anchor="middle" class="svg-wall"`,
          `隔离红线：${escXml(clampUnits(band.barrierBelow, 36))}`,
        ),
      );
      y += 24;
    } else if (bi < strata.length - 1) {
      parts.push(
        vEl(
          "path",
          `d="${arrowPath(W / 2, y - 2, W / 2, y + 16, g)}" fill="none" stroke="var(--dl-pen-blue)" stroke-width="1.7"`,
        ),
      );
      y += 20;
    }
  });
  return el("svg", `viewBox="0 0 ${W} ${y + 8}" width="100%" role="img"`, parts.join(""));
}

export function renderHourglassSvg(hg: HourglassDiagram): string {
  const [W, g, p] = [360, createRng(42), [] as string[]];
  const chipRows = Math.ceil(hg.formats.length / 3);
  const topH = 44 + chipRows * 30 + 62;
  const topY = 12;
  // 1. Upper Wide Mouth (14..346, w=332)
  p.push(
    vEl("rect", `x="14" y="${topY}" width="332" height="${topH}" rx="9" fill="var(--dl-svg-box)"`),
  );
  p.push(
    vEl(
      "path",
      `d="${sketchBox(14, topY, 332, topH, g)}" fill="none" stroke="var(--dl-pen-blue)" stroke-width="1.6"`,
    ),
  );
  p.push(
    el("text", `x="24" y="${topY + 21}" class="svg-band"`, escXml(clampUnits(hg.topTitle, 46))),
  );
  hg.formats.forEach((fmt, idx) => {
    const [r, c] = [Math.floor(idx / 3), idx % 3];
    const [cx, cy] = [24 + c * 107, topY + 31 + r * 30];
    p.push(
      vEl(
        "rect",
        `x="${cx}" y="${cy}" width="98" height="23" rx="5" fill="var(--dl-band)" stroke="var(--dl-band-rim)" stroke-width="1"`,
      ),
    );
    p.push(
      el(
        "text",
        `x="${cx + 49}" y="${cy + 15.5}" text-anchor="middle" class="mono-s"`,
        escXml(clampUnits(fmt, 14)),
      ),
    );
  });
  const divY = topY + 35 + chipRows * 30;
  p.push(
    vEl(
      "line",
      `x1="24" y1="${divY}" x2="336" y2="${divY}" stroke="var(--dl-muted)" stroke-dasharray="4 3" stroke-width="1"`,
    ),
  );
  const gy = divY + 7;
  p.push(vEl("rect", `x="24" y="${gy}" width="312" height="45" rx="6" fill="var(--dl-svg-hit)"`));
  p.push(
    el("text", `x="32" y="${gy + 17}" class="svg-hit"`, escXml(clampUnits(hg.gears.title, 44))),
  );
  p.push(el("text", `x="32" y="${gy + 36}" class="mono-s"`, escXml(clampUnits(hg.gears.flow, 44))));

  // 2. Converging Funnel (332px -> 216px waist at x=72..288)
  const f1Top = topY + topH;
  const f1Bot = f1Top + 46;
  p.push(
    vEl(
      "polygon",
      `points="14,${f1Top} 346,${f1Top} 288,${f1Bot} 72,${f1Bot}" fill="var(--dl-band)" opacity="0.7"`,
    ),
  );
  p.push(
    vEl(
      "path",
      `d="${bow(14, f1Top, 72, f1Bot, g)}" fill="none" stroke="var(--dl-pen-blue)" stroke-width="1.6"`,
    ),
  );
  p.push(
    vEl(
      "path",
      `d="${bow(346, f1Top, 288, f1Bot, g)}" fill="none" stroke="var(--dl-pen-blue)" stroke-width="1.6"`,
    ),
  );
  p.push(
    vEl(
      "rect",
      `x="96" y="${f1Top + 12}" width="168" height="21" rx="10" fill="var(--dl-paper)" stroke="var(--dl-pen-blue)" stroke-width="1.1"`,
    ),
  );
  p.push(
    el(
      "text",
      `x="180" y="${f1Top + 26.5}" text-anchor="middle" class="mono-s"`,
      escXml(clampUnits(hg.topFunnelLabel, 24)),
    ),
  );

  // 3. Visibly Pinched Narrow Waist (x=72, w=216, h=76 — 65% pinched width!)
  const wY = f1Bot;
  const wH = 76;
  p.push(
    vEl("rect", `x="72" y="${wY}" width="216" height="${wH}" rx="10" fill="var(--dl-note-y)"`),
  );
  p.push(
    vEl(
      "path",
      `d="${sketchBox(72, wY, 216, wH, g)}" fill="none" stroke="var(--dl-pen-red)" stroke-width="2.1"`,
    ),
  );
  p.push(
    el(
      "text",
      `x="180" y="${wY + 23}" text-anchor="middle" class="mono-b"`,
      escXml(clampUnits(hg.waist.title, 26)),
    ),
  );
  p.push(
    el(
      "text",
      `x="180" y="${wY + 44}" text-anchor="middle" class="svg-wall"`,
      escXml(clampUnits(hg.waist.contract, 28)),
    ),
  );
  p.push(
    el(
      "text",
      `x="180" y="${wY + 63}" text-anchor="middle" class="mono-s"`,
      escXml(clampUnits(hg.waist.note, 28)),
    ),
  );
  if (hg.bypassLabel) {
    p.push(
      el(
        "text",
        `x="66" y="${wY + 42}" text-anchor="end" class="svg-hit"`,
        escXml(clampUnits(hg.bypassLabel, 10)),
      ),
    );
    p.push(
      vEl(
        "path",
        `d="${arrowPath(42, wY + 48, 70, wY + 48, g)}" fill="none" stroke="var(--dl-pen-green)" stroke-width="1.5"`,
      ),
    );
  }

  // 4. Diverging Funnel (216px waist -> 332px bottom mouth)
  const f2Top = wY + wH;
  const f2Bot = f2Top + 46;
  p.push(
    vEl(
      "polygon",
      `points="72,${f2Top} 288,${f2Top} 346,${f2Bot} 14,${f2Bot}" fill="var(--dl-band)" opacity="0.7"`,
    ),
  );
  p.push(
    vEl(
      "path",
      `d="${bow(72, f2Top, 14, f2Bot, g)}" fill="none" stroke="var(--dl-pen-green)" stroke-width="1.6"`,
    ),
  );
  p.push(
    vEl(
      "path",
      `d="${bow(288, f2Top, 346, f2Bot, g)}" fill="none" stroke="var(--dl-pen-green)" stroke-width="1.6"`,
    ),
  );
  p.push(
    vEl(
      "rect",
      `x="96" y="${f2Top + 12}" width="168" height="21" rx="10" fill="var(--dl-paper)" stroke="var(--dl-pen-green)" stroke-width="1.1"`,
    ),
  );
  p.push(
    el(
      "text",
      `x="180" y="${f2Top + 26.5}" text-anchor="middle" class="mono-s"`,
      escXml(clampUnits(hg.bottomFunnelLabel, 24)),
    ),
  );

  // 5. Lower Wide Mouth (14..346, w=332, 2xN target cards)
  const tRows = Math.ceil(hg.targets.length / 2);
  const botH = 38 + tRows * 58;
  p.push(
    vEl("rect", `x="14" y="${f2Bot}" width="332" height="${botH}" rx="9" fill="var(--dl-svg-box)"`),
  );
  p.push(
    vEl(
      "path",
      `d="${sketchBox(14, f2Bot, 332, botH, g)}" fill="none" stroke="var(--dl-pen-green)" stroke-width="1.6"`,
    ),
  );
  p.push(
    el("text", `x="24" y="${f2Bot + 21}" class="svg-hit"`, escXml(clampUnits(hg.bottomTitle, 46))),
  );
  hg.targets.forEach((tgt, idx) => {
    const [r, c] = [Math.floor(idx / 2), idx % 2];
    const [tx, ty] = [24 + c * 160, f2Bot + 31 + r * 58];
    p.push(vEl("rect", `x="${tx}" y="${ty}" width="152" height="50" rx="6" fill="var(--dl-band)"`));
    p.push(
      vEl(
        "path",
        `d="${sketchBox(tx, ty, 152, 50, g)}" fill="none" stroke="var(--dl-ink)" stroke-width="1.25"`,
      ),
    );
    p.push(
      el("text", `x="${tx + 8}" y="${ty + 19}" class="mono-b"`, escXml(clampUnits(tgt.name, 19))),
    );
    p.push(
      el(
        "text",
        `x="${tx + 8}" y="${ty + 39}" class="svg-desc"`,
        escXml(clampUnits(tgt.summary, 21)),
      ),
    );
  });
  const H = f2Bot + botH + 12;
  return el("svg", `viewBox="0 0 ${W} ${H}" width="100%" role="img"`, p.join(""));
}
