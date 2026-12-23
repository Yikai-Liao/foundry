// SPDX-License-Identifier: BSD-2-Clause

import type { CohortSummary } from "./schema.ts";
import { geomean } from "./statistics.ts";

type CohortRow = { id: string; speedup: number; aux: Record<string, number> };

export function deriveCohortsFromSummary(summary: {
  pairedCases?: readonly { id: string; ratio: number; aux: Record<string, { current: number }> }[];
  peerColumns?: readonly {
    case_id: string;
    implementation: string;
    speedup_vs_ref: number;
    aux: Record<string, number>;
  }[];
  project: { primary: string };
}): CohortSummary | undefined {
  const rows = summary.pairedCases
    ? summary.pairedCases.map((c) => ({
        id: c.id,
        speedup: 1 / c.ratio,
        aux: Object.fromEntries(Object.entries(c.aux).map(([key, value]) => [key, value.current])),
      }))
    : (summary.peerColumns ?? [])
        .filter((row) => row.implementation === summary.project.primary)
        .map((row) => ({ id: row.case_id, speedup: row.speedup_vs_ref, aux: row.aux }));
  return deriveCohorts(rows);
}

function deriveCohorts(rows: readonly CohortRow[]): CohortSummary | undefined {
  const telemetryKeys = ["execution_tier", "fallback", "compiled_functions", "native_calls"];
  const telemetry = new Set(
    rows.flatMap((row) => telemetryKeys.filter((key) => row.aux[key] !== undefined)),
  );
  if (!telemetry.size) return undefined;
  const isFallback = (row: CohortRow) => {
    if (row.aux.fallback !== undefined) return row.aux.fallback > 0;
    if (row.aux.execution_tier !== undefined) return row.aux.execution_tier <= 0;
    return (row.aux.compiled_functions ?? 1) <= 0 && (row.aux.native_calls ?? 1) <= 0;
  };
  const active = rows.filter((row) => !isFallback(row));
  const fallback = rows.filter(isFallback);
  const hookTaxRegressions = fallback.filter((row) => row.speedup < 0.95).map((row) => row.id);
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
      max_fallback_tax: 0.05,
    },
    telemetry: [...telemetry].sort(),
  };
}
