// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import * as Plot from "@observablehq/plot";
import { parseHTML } from "linkedom/worker";
import * as P from "../src/benchkit/plot/index.ts";

const nm = (input: string, tag = "", sub = "") => ({ input, tag, sub });
const peerRow = (input: string, tag: string, speedup: number, isPrimary: boolean) => ({
  name: nm(input, tag, "1M"),
  speedup,
  low: speedup * 0.98,
  high: speedup * 1.02,
  rateLabel: "1.2 GB/s",
  isPrimary,
  isReference: !isPrimary,
});

describe("benchkit hand-drawn sketch plot theme & deterministic SVG contracts", () => {
  test("hachure clipping stays strictly within rectangle bounds and skips tiny boxes", () => {
    assert.equal(P.sketchHachurePath(10, 20, 1.5, 16, 5, P.createSketchRng(42)), "");
    const path = P.sketchHachurePath(100, 50, 80, 18, 5, P.createSketchRng(42));
    const pts = [...path.matchAll(/(-?\d+(?:\.\d+)?)\s+(-?\d+(?:\.\d+)?)/g)].map((m) => [
      Number(m[1]),
      Number(m[2]),
    ]);
    const ok = pts.every(([x, y]) => x! >= 100 && x! <= 180 && y! >= 50 && y! <= 68);
    assert.ok(pts.length >= 12 && ok);
  });

  test("renders deterministic dotted-paper SVGs, preserves clipPath rects, and scopes IDs", () => {
    const rows = [peerRow("tessera", "radix", 2.4, true), peerRow("std", "", 1, false)];
    const peerSpec = {
      id: "peer-demo",
      title: "Peer Speedup",
      guide: "higher is faster",
      description: "Peer comparison",
      referenceLabel: "std::sort",
      groups: [{ title: "u64", rows }],
    };
    const svg = P.renderPeers(peerSpec);
    assert.equal(svg, P.renderPeers(peerSpec));
    assert.equal(parseHTML(svg).document.querySelectorAll("rect").length, 0);
    const { light, dark } = P.theme.palette;
    const req = [
      'id="peer-demo-dots"',
      'class="sketch-bar"',
      "svg.benchmark-figure:root",
      'data-theme="dark"',
      'data-theme="light"',
      light.panel,
      dark.panel,
      dark.blue,
    ];
    for (const frag of req) assert.ok(svg.includes(frag), `missing ${frag}`);

    const box = [{ x1: 10, x2: 90, y1: 20, y2: 60 }];
    const mark = Plot.rect(box, { x1: "x1", x2: "x2", y1: "y1", y2: "y2", fill: "var(--blue)" });
    const clipped = P.renderFigure({ width: 240, height: 120, title: "A", description: "C" }, [
      { clip: true, marks: [mark] },
    ]);
    const other = P.renderFigure({ width: 240, height: 120, title: "B", description: "S" }, []);
    assert.equal(parseHTML(clipped).document.querySelectorAll("clipPath rect").length, 1);
    const [dotA, dotB] = [clipped, other].map((s) => /id="([^"]+-dots)"/.exec(s)?.[1]);
    assert.ok(dotA && dotB && dotA !== dotB);

    const col = [{ name: "arm64", value: "−4.2%", detail: "1 faster", tone: "primary" as const }];
    const cell = { change: -0.042, value: "−4.2%", status: "faster" as const, major: true };
    const changeSpec: P.ChangeChart = {
      id: "pr-diff",
      title: nm("Paired Diff", "", "n=30"),
      headline: "Paired Diff",
      description: "Revision comparison",
      majorLabel: "major",
      columns: col,
      groups: [{ title: "core", rows: [{ name: nm("parse", "", "64KB"), cells: [cell] }] }],
    };
    assert.equal(P.renderChanges(changeSpec), P.renderChanges(changeSpec));

    const tCell = { changes: [0, -0.01, -0.02, -0.03], value: "−3.0%", major: true };
    const trendSvg = P.renderTrends({
      id: "trend-demo",
      title: nm("History", "", "main"),
      headline: "History",
      description: "Longitudinal trend",
      minimumSpan: 0.05,
      reference: "baseline",
      guide: "lower is faster",
      columns: col,
      groups: [{ title: "core", rows: [{ name: nm("sort"), aggregate: true, cells: [tCell] }] }],
    });
    assert.ok(trendSvg.includes('id="trend-demo-dots"'));
  });
});
