// SPDX-License-Identifier: BSD-2-Clause

import * as Plot from "@observablehq/plot";
import { ink, label, rowName, textWidth } from "./annotations.ts";
import { renderFigure } from "./figure.ts";
import { type NameCell, nameWidth, panelHeader, placeGroups } from "./layout.ts";
import { theme } from "./theme.ts";

export interface PeerBarRow {
  name: NameCell;
  /** Speedup vs reference (`ref_ns / impl_ns`, so `> 1.0` means faster than reference). */
  speedup: number;
  low: number;
  high: number;
  rateLabel: string;
  isPrimary: boolean;
  isReference: boolean;
}

export interface PeerChart {
  id?: string;
  title: string;
  guide: string;
  description: string;
  referenceLabel: string;
  groups: { title: string; rows: PeerBarRow[] }[];
}

/** Render cross-implementation / 3rd-party anchor speedup horizontal comparison panels. */
export function renderPeers(spec: PeerChart): string {
  const allRows = spec.groups.flatMap((g) => g.rows);
  if (!allRows.length) throw new Error("Peer chart requires at least one row");
  const namesW = nameWidth(allRows.map((r) => r.name));
  const rateW = Math.max(
    80,
    ...allRows.map((r) => textWidth(`${r.speedup.toFixed(2)}× · ${r.rateLabel}`, 12)),
  );
  const { pad, singleRow } = theme.layout;
  const width = Math.max(theme.layout.width, Math.ceil(2 * pad + namesW + rateW + 300));
  const plotLeft = pad + Math.ceil(namesW) + 18;
  const plotRight = width - pad - Math.ceil(rateW) - 16;
  const { top, y, groups } = placeGroups(spec.groups, singleRow);
  const bottom = y + 6;
  const height = bottom + 46;
  const maxSpeedup = Math.max(1.2, ...allRows.map((r) => r.high)) * 1.08;

  const annotations = panelHeader(spec.title, spec.guide, width);
  const bars: (PeerBarRow & { cy: number })[] = [];
  for (const group of groups) {
    annotations.push(
      label(group.title, pad, group.titleY, { size: 10.5, caps: true, tone: ink.muted }),
    );
    for (const { row, cy } of group.placed) {
      annotations.push(
        ...rowName({ ...row.name, strong: row.isPrimary }, cy),
        label(`${row.speedup.toFixed(2)}× · ${row.rateLabel}`, width - pad, cy + 4, {
          size: 12,
          strong: row.isPrimary,
          tone: row.isPrimary ? ink.primary : ink.muted,
          anchor: "end",
        }),
      );
      bars.push({ ...row, cy });
    }
  }

  const layers: Plot.PlotOptions[] = [
    {
      x: { type: "linear", domain: [0, maxSpeedup], range: [plotLeft, plotRight], nice: true },
      marks: [
        Plot.gridX({ ticks: 5, y1: top, y2: bottom, stroke: ink.rule, strokeOpacity: 1 }),
        Plot.ruleX([1], { y1: top, y2: bottom, stroke: ink.axis, strokeDasharray: "3 3" }),
        Plot.axisX({
          ticks: 5,
          y: bottom,
          tickSize: 0,
          tickPadding: 8,
          fontSize: 10,
          tickFormat: (v: number) => `${Number(v.toFixed(2))}×`,
          label: null,
          color: ink.muted,
        }),
        Plot.rectX(bars, {
          x1: 0,
          x2: "speedup",
          y1: (d: { cy: number }) => d.cy - 8,
          y2: (d: { cy: number }) => d.cy + 8,
          rx: 4,
          fill: (d: PeerBarRow) => (d.isPrimary ? ink.primary : ink.comparison),
          fillOpacity: (d: PeerBarRow) => (d.isPrimary ? 0.9 : d.isReference ? 0.45 : 0.65),
        }),
        Plot.ruleY(bars, {
          y: "cy",
          x1: "low",
          x2: "high",
          stroke: ink.text,
          strokeWidth: 1.5,
          strokeOpacity: 0.7,
        }),
      ],
    },
    {
      marks: [
        ...annotations,
        label(`1.00× = ${spec.referenceLabel} · higher is faster →`, width - pad, bottom + 34, {
          size: 11,
          tone: ink.muted,
          anchor: "end",
        }),
      ],
    },
  ];
  return renderFigure(
    { width, height, id: spec.id, title: spec.title, description: spec.description },
    layers,
  );
}
