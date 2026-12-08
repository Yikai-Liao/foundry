// SPDX-License-Identifier: BSD-2-Clause

import * as Plot from "@observablehq/plot";
import { parseHTML } from "linkedom/worker";
import * as S from "./sketch.ts";
import { theme } from "./theme.ts";

export interface FigureOptions {
  width: number;
  height: number;
  title: string;
  description: string;
  id?: string;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const COPY_ATTRS = ["clip-path", "transform", "opacity", "aria-label"];
const STROKE_ATTRS =
  "stroke stroke-width stroke-opacity stroke-dasharray stroke-linecap stroke-linejoin".split(" ");
const num = (el: Element, a: string) => Number(el.getAttribute(a) ?? 0);
const inh = (el: Element, a: string) => el.getAttribute(a) ?? el.parentElement?.getAttribute(a);

const fnv36 = (s: string): string => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
};

const inDefs = (el: Element | null): boolean => {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const t = p.tagName.toLowerCase();
    if (t === "defs" || t === "clippath") return true;
  }
  return false;
};

/** Render Plot layers into one deterministic, Loci-sketch light/dark standalone SVG. */
export function renderFigure(options: FigureOptions, layers: Plot.PlotOptions[]): string {
  const { document: doc } = parseHTML("<html></html>");
  const { width, height, title, description, id } = options;
  const cleaned = id?.replace(/[^A-Za-z0-9_-]/g, "-").replace(/^-+|-+$/g, "");
  const safeId = cleaned || `fig-${fnv36(`${title}\0${description}\0${width}x${height}`)}`;
  const rng = S.createSketchRng(42);
  const idScale = { type: "identity" as const };
  const defaults: Plot.PlotOptions = {
    document: doc,
    width,
    height,
    margin: 0,
    axis: null,
    x: idScale,
    y: idScale,
    r: idScale,
    className: "benchmark-figure",
    style: { fontFamily: theme.font.family, fontSize: `${theme.font.body}px`, background: "none" },
  };

  const make = (tag: string, attrs: Record<string, string> = {}) => {
    const el = doc.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  const addFill = (p: Element, d: string, fill: string, extra: Record<string, string> = {}) =>
    p.appendChild(make("path", { d, fill, stroke: "none", ...extra }));
  const addPen = (
    p: Element,
    d: string,
    stroke: string,
    sw: string,
    ex: Record<string, string> = {},
  ) =>
    p.appendChild(
      make("path", {
        d,
        fill: "none",
        stroke,
        "stroke-width": sw,
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        ...ex,
      }),
    );
  const copyAttrs = (src: Element, dst: Element, names: readonly string[]) => {
    for (const a of names) if (src.getAttribute(a)) dst.setAttribute(a, src.getAttribute(a)!);
  };

  const root = Plot.plot({ ...defaults, marks: [] });
  const [titleId, descId, dotId] = [`${safeId}-title`, `${safeId}-description`, `${safeId}-dots`];
  for (const [k, v] of [
    ["xmlns", SVG_NS],
    ["role", "img"],
    ["aria-labelledby", titleId],
    ["aria-describedby", descId],
  ] as const)
    root.setAttribute(k, v);
  for (const [tag, val, eid] of [
    ["title", title, titleId],
    ["desc", description, descId],
  ] as const) {
    const el = root.appendChild(make(tag, { id: eid }));
    el.textContent = val;
  }
  const style = root.appendChild(make("style"));
  const pat = root
    .appendChild(make("defs"))
    .appendChild(
      make("pattern", { id: dotId, width: "22", height: "22", patternUnits: "userSpaceOnUse" }),
    );
  pat.appendChild(make("circle", { cx: "11", cy: "11", r: "1.15", fill: "var(--dot)" }));

  const [padW, padH] = [Math.max(8, width - 6), Math.max(8, height - 6)];
  const paperFill = S.sketchFillRectPath(1.5, 1.5, padW, padH, rng, 0.5);
  const paper = root.appendChild(make("g", { class: "sketch-paper", "aria-hidden": "true" }));
  addFill(paper, S.sketchFillRectPath(4.5, 4.5, padW, padH, rng, 0.5), "var(--shadow)");
  addFill(paper, paperFill, "var(--panel)");
  addFill(paper, paperFill, `url(#${dotId})`);
  addPen(paper, S.sketchRectPath(1.5, 1.5, padW, padH, rng, 0.7), "var(--border)", "1.6");

  for (const layer of layers) {
    const rendered = Plot.plot({
      ...defaults,
      ...layer,
      document: doc,
      className: "benchmark-figure",
    });
    for (const ch of [...rendered.children])
      if (ch.tagName.toLowerCase() !== "style") root.appendChild(ch);
  }

  for (const rect of [...root.querySelectorAll("rect")]) {
    const [x, y, w, h] = [num(rect, "x"), num(rect, "y"), num(rect, "width"), num(rect, "height")];
    if (inDefs(rect) || !(w > 0 && h > 0)) continue;
    const fill = inh(rect, "fill") ?? "none";
    if (fill === "none") {
      const out = make("path", {
        d: S.sketchRectPath(x, y, w, h, rng, 0.6),
        fill: "none",
        "stroke-linecap": "round",
      });
      copyAttrs(rect, out, [...COPY_ATTRS, ...STROKE_ATTRS]);
      rect.replaceWith(out);
    } else {
      const ownOp = rect.getAttribute("fill-opacity");
      const op = Number(ownOp ?? inh(rect, "fill-opacity") ?? 0.9);
      const bar = make("g", { class: "sketch-bar" });
      copyAttrs(rect, bar, COPY_ATTRS);
      addFill(bar, S.sketchFillRectPath(x, y, w, h, rng, 0.4), fill, {
        "fill-opacity": (ownOp !== null ? op * 0.22 : 0.22).toFixed(2),
      });
      const hach = S.sketchHachurePath(x, y, w, h, 5.2, rng);
      if (hach) addPen(bar, hach, fill, "1.15", { "stroke-opacity": Math.min(1, op).toFixed(2) });
      addPen(bar, S.sketchRectPath(x, y, w, h, rng, 0.8), fill, "1.45");
      rect.replaceWith(bar);
    }
  }

  for (const line of [...root.querySelectorAll("line")]) {
    if (inDefs(line)) continue;
    const kind = line.parentElement?.getAttribute("aria-label") ?? "";
    if (kind === "x-grid") line.setAttribute("stroke-dasharray", "2 4");
    else if (kind === "rule") {
      const [x1, y1, x2, y2] = [num(line, "x1"), num(line, "y1"), num(line, "x2"), num(line, "y2")];
      if (Math.hypot(x2 - x1, y2 - y1) < 2) continue;
      const [div, dashed] = [
        inh(line, "stroke") === "var(--rule)",
        Boolean(inh(line, "stroke-dasharray")),
      ];
      const d =
        div || dashed || x1 === x2
          ? S.sketchStroke(x1, y1, x2, y2, rng, 0.5)
          : S.sketchLinePath(x1, y1, x2, y2, rng, 0.8);
      const p = make("path", { d, fill: "none" });
      copyAttrs(line, p, [...COPY_ATTRS, ...STROKE_ATTRS]);
      if (div && !dashed) p.setAttribute("stroke-dasharray", "5 4");
      line.replaceWith(p);
    }
  }

  const clips = new Map<string, string>();
  for (const el of root.querySelectorAll("clipPath[id]")) {
    const prev = el.getAttribute("id")!;
    clips.set(prev, `${safeId}-clip-${clips.size}`);
    el.setAttribute("id", clips.get(prev)!);
  }
  for (const el of root.querySelectorAll("[clip-path]")) {
    const cur = el.getAttribute("clip-path")!;
    el.setAttribute(
      "clip-path",
      cur.replace(/url\(#([^)]+)\)/g, (m, p) => (clips.has(p) ? `url(#${clips.get(p)})` : m)),
    );
  }

  const [autoDark, explicit, bf] = [new Set<string>(), new Set<string>(), ".benchmark-figure"];
  for (const attr of ["fill", "stroke"] as const) {
    for (const el of root.querySelectorAll(`[${attr}]`)) {
      const tok = /^var\(--([a-z]+)\)$/.exec(el.getAttribute(attr)!)?.[1];
      if (!tok) continue;
      if (!Object.hasOwn(theme.palette.light, tok))
        throw new Error(`Unknown figure colour: ${tok}`);
      const key = tok as keyof typeof theme.palette.light;
      const [cls, lt, dk] = [
        `figure-${attr}-${key}`,
        theme.palette.light[key],
        theme.palette.dark[key],
      ];
      el.setAttribute(attr, lt);
      el.classList.add(cls);
      autoDark.add(
        `svg${bf}:root .${cls}, html:not(.light):not([data-theme="light"]) ${bf} .${cls} { ${attr}: ${dk}; }`,
      );
      explicit.add(
        `html.dark ${bf} .${cls}, html[data-theme="dark"] ${bf} .${cls} { ${attr}: ${dk}; }`,
      );
      explicit.add(
        `html.light ${bf} .${cls}, html[data-theme="light"] ${bf} .${cls} { ${attr}: ${lt}; }`,
      );
    }
  }

  style.textContent = [
    `${bf} { font-feature-settings: "tnum", "cv11"; }`,
    `${bf} [aria-label="x-axis tick label"], ${bf} [text-anchor="end"] { font-family: ${theme.font.mono}; font-variant-numeric: tabular-nums; }`,
    `${bf} [font-size="10.5"] { letter-spacing: 1.1px; }`,
    `${bf} [font-size="28"] { font-family: ${theme.font.mono}; font-feature-settings: "tnum"; letter-spacing: -.6px; }`,
    `@media (prefers-color-scheme: dark) { ${[...autoDark].join(" ")} }`,
    ...explicit,
  ].join("\n");
  return root.outerHTML;
}
