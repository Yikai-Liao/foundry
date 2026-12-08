// SPDX-License-Identifier: BSD-2-Clause
// Deterministic zero-dependency hand-drawn SVG path primitives (seed = 42) for plot-isolation.

export type Rng = () => number;
const f = (n: number) => Number(n.toFixed(2)).toString();
const jit = (g: Rng, amp: number) => (g() * 2 - 1) * amp;

export function createSketchRng(seed = 42): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function sketchStroke(x1: number, y1: number, x2: number, y2: number, g: Rng, r = 1) {
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (!Number.isFinite(len) || len < 0.5) return `M${f(x1)} ${f(y1)} L${f(x2)} ${f(y2)}`;
  const amp = Math.min(1.5, len * 0.035) * r;
  const [nx, ny, bow] = [-(y2 - y1) / len, (x2 - x1) / len, jit(g, amp * 1.15)];
  const [sx, sy] = [x1 + jit(g, amp * 0.45), y1 + jit(g, amp * 0.45)];
  const [ex, ey] = [x2 + jit(g, amp * 0.45), y2 + jit(g, amp * 0.45)];
  const c1x = x1 + (x2 - x1) * 0.34 + nx * bow + jit(g, amp * 0.5);
  const c1y = y1 + (y2 - y1) * 0.34 + ny * bow + jit(g, amp * 0.5);
  const c2x = x1 + (x2 - x1) * 0.68 + nx * bow * 0.8 + jit(g, amp * 0.5);
  const c2y = y1 + (y2 - y1) * 0.68 + ny * bow * 0.8 + jit(g, amp * 0.5);
  return `M${f(sx)} ${f(sy)} C${f(c1x)} ${f(c1y)}, ${f(c2x)} ${f(c2y)}, ${f(ex)} ${f(ey)}`;
}

export function sketchLinePath(x1: number, y1: number, x2: number, y2: number, g: Rng, r = 1) {
  return `${sketchStroke(x1, y1, x2, y2, g, r)} ${sketchStroke(x1, y1, x2, y2, g, r * 0.55)}`;
}

export function sketchFillRectPath(x: number, y: number, w: number, h: number, g: Rng, a = 0.5) {
  const pt = (px: number, py: number) => `${f(px + jit(g, a))} ${f(py + jit(g, a))}`;
  return `M${pt(x, y)} L${pt(x + w, y)} L${pt(x + w, y + h)} L${pt(x, y + h)} Z`;
}

export function sketchRectPath(x: number, y: number, w: number, h: number, g: Rng, r = 1) {
  const [r2, b2] = [x + w, y + h];
  return [
    sketchLinePath(x, y, r2, y, g, r),
    sketchLinePath(r2, y, r2, b2, g, r),
    sketchLinePath(r2, b2, x, b2, g, r),
    sketchLinePath(x, b2, x, y, g, r),
  ].join(" ");
}

export function sketchHachurePath(x: number, y: number, w: number, h: number, d: number, g: Rng) {
  const [ix, iy, iw, ih] = [x + 1, y + 1, w - 2, h - 2];
  if (iw <= 1.5 || ih <= 1.5) return "";
  const step = Math.max(3, d) * Math.SQRT2;
  const out: string[] = [];
  for (let c = ix + iy + step * 0.45; c < ix + iw + iy + ih - step * 0.2; c += step) {
    const [xa, xb] = [Math.max(ix, c - (iy + ih)), Math.min(ix + iw, c - iy)];
    if (xb - xa > 1.2) out.push(sketchStroke(xa, c - xa, xb, c - xb, g, 0.65));
  }
  const cl = (v: number, lo: number, hi: number) => f(Math.min(hi, Math.max(lo, v)));
  return out
    .join(" ")
    .replace(
      /(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g,
      (_, sx, sy) => `${cl(Number(sx), x, x + w)} ${cl(Number(sy), y, y + h)}`,
    );
}
