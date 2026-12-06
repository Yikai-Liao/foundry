// SPDX-License-Identifier: BSD-2-Clause

import * as Plot from "@observablehq/plot";
import { ink, label, rowName } from "./annotations.ts";
import { renderFigure } from "./figure.ts";
import {
  type Headline,
  matrixLayout,
  matrixPanelHeader,
  type NameCell,
  nameWidth,
  placeGroups,
} from "./layout.ts";
import { theme } from "./theme.ts";

export interface TrendCell {
  changes: (number | null | undefined)[];
  value: string;
  major: boolean;
}

export interface TrendRow {
  name: NameCell;
  cells: (TrendCell | null)[];
  aggregate: boolean;
  href?: string;
}

export interface TrendChart {
  id?: string;
  minimumWidth?: number;
  positions?: number[];
  title: NameCell;
  headline: string;
  description: string;
  columns: Headline[];
  groups: { title: string; rows: TrendRow[] }[];
  minimumSpan: number;
  reference: string;
  guide: string;
}

const color = (value: number) => (value < 0 ? ink.primary : value > 0 ? ink.radix : ink.axis);
const present = (values: TrendCell["changes"]) =>
  values.filter((value): value is number => typeof value === "number");

export function renderTrends(spec: TrendChart): string {
  const rows = spec.groups.flatMap((group) => group.rows);
  if (!rows.length || !spec.columns.length) {
    throw new Error("A trend chart requires rows and columns");
  }
  const { W: width, cols } = matrixLayout(
    spec.columns.length,
    nameWidth([spec.title, ...rows.map((row) => row.name)]),
    spec.minimumWidth,
  );
  const { pad } = theme.layout;
  const rowHeight = 46;
  const { y, groups } = placeGroups(spec.groups, rowHeight);
  const bottom = y + 4;
  const height = bottom + 52;
  const annotations = matrixPanelHeader(spec.title, spec.columns, cols, width);
  const layers: Plot.PlotOptions[] = [];

  for (const [index, group] of groups.entries()) {
    if (index) {
      annotations.push(
        Plot.ruleY([group.titleY - 18], { x1: pad, x2: width - pad, stroke: ink.rule }),
      );
    }
    annotations.push(
      label(group.title, pad, group.titleY, { size: 10.5, caps: true, tone: ink.muted }),
    );
    for (const { row, cy } of group.placed) {
      annotations.push(...rowName(row.name, cy));
      const values = row.cells.flatMap((cell) => present(cell?.changes ?? []));
      const low = Math.min(0, ...values);
      const high = Math.max(0, ...values);
      const span = Math.max(high - low, spec.minimumSpan);
      const mid = (low + high) / 2;
      const yScale: Plot.ScaleOptions = {
        type: "linear",
        domain: [mid - span / 2, mid + span / 2],
        range: [cy + 15, cy - 9],
        nice: false,
      };
      const baseline = Number(Plot.scale({ y: yScale }).apply(0));
      row.cells.forEach((cell, columnIndex) => {
        const column = cols[columnIndex]!;
        annotations.push(
          label(cell?.value ?? "—", column.right, cy + 4, {
            size: cell ? 12 : 11,
            tone: cell ? ink.text : ink.muted,
            strong: !!cell && (row.aggregate || cell.major),
            anchor: "end",
          }),
        );
        if (!cell) return;
        const last = cell.changes.length - 1;
        const first = cell.changes.findIndex((value) => typeof value === "number");
        const latest = cell.changes.findLastIndex((value) => typeof value === "number");
        if (first < 0 || latest < 0) return;
        const left = column.left + 6;
        const right = column.plotR - 8;
        const xs = spec.positions ?? cell.changes.map((_, run) => run);
        const lowX = xs[0]!;
        const highX = xs[last]!;
        const domain =
          lowX === highX ? (spec.positions ? [lowX - 1, highX + 1] : [-1, 0]) : [lowX, highX];
        const xScale: Plot.ScaleOptions = {
          type: "linear",
          domain,
          range: [left, right],
          nice: false,
        };
        const points = cell.changes.map((value, run) => ({ value, run: xs[run]! }));
        const linePoints = points.filter(({ value }) => value !== undefined);
        layers.push({
          x: xScale,
          y: yScale,
          marks: [
            Plot.ruleY([0], {
              x1: domain[0],
              x2: domain[1],
              stroke: ink.axis,
              strokeDasharray: "3 3",
            }),
          ],
        });
        const line = (stroke: string) =>
          Plot.line(linePoints, {
            x: "run",
            y: "value",
            stroke,
            strokeWidth: 2,
            strokeLinecap: "round",
            clip: "frame",
          });
        if (present(cell.changes).every((value) => value === 0)) {
          layers.push({
            x: xScale,
            y: yScale,
            marginLeft: left,
            marginRight: width - right,
            marginTop: cy - 12,
            marginBottom: height - cy - 18,
            marks: [line(ink.axis)],
          });
        } else {
          layers.push(
            {
              x: xScale,
              y: yScale,
              marginLeft: left,
              marginRight: width - right,
              marginTop: baseline,
              marginBottom: height - cy - 18,
              marks: [line(ink.primary)],
            },
            {
              x: xScale,
              y: yScale,
              marginLeft: left,
              marginRight: width - right,
              marginTop: cy - 12,
              marginBottom: height - baseline,
              marks: [line(ink.radix)],
            },
          );
        }
        const start = cell.changes[first] as number;
        const end = cell.changes[latest] as number;
        layers.push({
          x: xScale,
          y: yScale,
          marks: [
            ...(latest > first
              ? [
                  Plot.dot([points[first]!], {
                    x: "run",
                    y: "value",
                    r: 2.5,
                    fill: color(start),
                    stroke: ink.panel,
                    strokeWidth: 1.5,
                  }),
                ]
              : []),
            Plot.dot([points[latest]!], {
              x: "run",
              y: "value",
              r: cell.major ? 5.5 : 4,
              fill: color(end),
              stroke: ink.panel,
              strokeWidth: 2,
            }),
          ],
        });
      });
    }
  }
  const legendY = bottom + 30;
  annotations.push(
    Plot.ruleY([legendY - 4], { x1: pad, x2: pad + 14, stroke: ink.axis, strokeDasharray: "3 3" }),
    label(spec.reference, pad + 20, legendY, { size: 11, tone: ink.muted }),
    label(spec.guide, width - pad, legendY, { size: 11, tone: ink.muted, anchor: "end" }),
  );
  layers.push({ marks: annotations });
  return renderFigure(
    { width, height, id: spec.id, title: spec.headline, description: spec.description },
    layers,
  );
}
