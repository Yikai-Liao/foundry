// SPDX-License-Identifier: BSD-2-Clause

import type { CohortSummary } from "./schema.ts";
import { geomean } from "./statistics.ts";

export const executionTelemetryKeys: readonly string[] = [
  "execution_tier",
  "fallback",
  "compiled_functions",
  "native_calls",
  "unit_allocs",
];

export type CohortRow = {
  id: string;
  speedup: number;
  speedup_high?: number;
  aux: Record<string, number>;
};

export function deriveCohortsFromSummary(summary: {
  pairedCases?: readonly {
    id: string;
    ratio: number;
    low: number;
    aux: Record<string, { current: number }>;
  }[];
  peerColumns?: readonly {
    case_id: string;
    implementation: string;
    speedup_vs_ref: number;
    speedup_high?: number;
    aux: Record<string, number>;
  }[];
  project: { primary: string };
}): CohortSummary | undefined {
  const rows = summary.pairedCases
    ? summary.pairedCases.map((c) => ({
        id: c.id,
        speedup: 1 / c.ratio,
        speedup_high: c.low > 0 ? 1 / c.low : undefined,
        aux: Object.fromEntries(Object.entries(c.aux).map(([key, value]) => [key, value.current])),
      }))
    : (summary.peerColumns ?? [])
        .filter((row) => row.implementation === summary.project.primary)
        .map((row) => ({
          id: row.case_id,
          speedup: row.speedup_vs_ref,
          speedup_high: row.speedup_high,
          aux: row.aux,
        }));
  return deriveCohorts(rows);
}

export function deriveCohorts(
  rows: readonly CohortRow[],
  maxFallbackTax = 0.05,
): CohortSummary | undefined {
  const telemetryKeys = executionTelemetryKeys;
  const telemetry = new Set(
    rows.flatMap((row) => telemetryKeys.filter((key) => row.aux[key] !== undefined)),
  );
  if (!telemetry.size) return undefined;
  const isFallback = (row: CohortRow) => {
    if (row.aux.fallback !== undefined) return row.aux.fallback > 0;
    if (row.aux.execution_tier !== undefined) return row.aux.execution_tier <= 0;
    const counters = ["compiled_functions", "native_calls", "unit_allocs"]
      .map((key) => row.aux[key])
      .filter((value): value is number => value !== undefined);
    return counters.length > 0 && counters.every((value) => value <= 0);
  };
  const instrumented = (row: CohortRow) => telemetryKeys.some((key) => row.aux[key] !== undefined);
  const uninstrumented = rows.filter((row) => !instrumented(row));
  const active = rows.filter((row) => instrumented(row) && !isFallback(row));
  const fallback = rows.filter((row) => instrumented(row) && isFallback(row));
  const hookTaxRegressions = fallback
    .filter((row) => (row.speedup_high ?? row.speedup) < 1 - maxFallbackTax)
    .map((row) => row.id);
  return {
    active: {
      count: active.length,
      total: rows.length,
      cases: active.map((row) => row.id),
      geomean_speedup: active.length
        ? Number(geomean(active.map((row) => row.speedup)).toFixed(4))
        : 1,
    },
    fallback: {
      count: fallback.length,
      total: rows.length,
      cases: fallback.map((row) => row.id),
      clean_count: fallback.length - hookTaxRegressions.length,
      clean_ratio: fallback.length
        ? (fallback.length - hookTaxRegressions.length) / fallback.length
        : 1,
      hook_tax_regressions: hookTaxRegressions,
      max_fallback_tax: maxFallbackTax,
    },
    uninstrumented: {
      count: uninstrumented.length,
      total: rows.length,
      cases: uninstrumented.map((row) => row.id),
    },
    telemetry: [...telemetry].sort(),
  };
}
