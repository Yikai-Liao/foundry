// SPDX-License-Identifier: BSD-2-Clause

import { deriveCohortsFromSummary, executionTelemetryKeys } from "./cohorts.ts";
import type { BundleSummary } from "./report.ts";
import type { RunManifest } from "./schema.ts";

/** Compute cohort exemptions and the final verdict together before any report is persisted. */
export function renderLifecycleReport(
  input: BundleSummary,
  regressionCases: readonly string[],
  phase: "explore" | "refactor" | "ratchet" | undefined,
  operations: RunManifest["operations"],
): { summary: BundleSummary; sections: string[]; headline: string[] } {
  const cohorts = deriveCohortsFromSummary(input);
  const warnings = [...input.warnings];
  const sections: string[] = [];
  if (cohorts) {
    const { active, fallback, uninstrumented } = cohorts;
    sections.push(
      "### Coverage & Fallback Ledger",
      `Active Cohort (${active.count} / ${active.total}) · geomean speedup ${active.geomean_speedup.toFixed(2)}× · ${active.cases.join(", ") || "none"}`,
      `Fallback Cohort (${fallback.count} / ${fallback.total}) · clean fallback ${fallback.clean_count}/${fallback.count} · ${fallback.hook_tax_regressions.length ? `hook-tax regressions include ${fallback.hook_tax_regressions.join(", ")}` : "no hook-tax regressions"}`,
      `Uninstrumented (${uninstrumented.count} / ${active.total}) · ${uninstrumented.cases.join(", ") || "none"}`,
    );
    if (uninstrumented.count) {
      warnings.push(`Missing execution telemetry for ${uninstrumented.cases.join(", ")}`);
    }
  } else if (
    operations.some((op) =>
      op.aux_metrics.some((metric) => executionTelemetryKeys.includes(metric.id)),
    )
  ) {
    warnings.push("Expected execution telemetry is missing for all cases");
  }
  const staged = phase === "explore" || phase === "refactor";
  const cleanFallback =
    staged && cohorts && !cohorts.fallback.hook_tax_regressions.length
      ? new Set(cohorts.fallback.cases)
      : new Set<string>();
  const blocking = regressionCases.filter((id) => !cleanFallback.has(id));
  const verdict =
    blocking.length || cohorts?.fallback.hook_tax_regressions.length
      ? "regression"
      : input.inconclusive
        ? "inconclusive"
        : "pass";
  const summary: BundleSummary = { ...input, verdict, warnings, ...(cohorts ? { cohorts } : {}) };
  if (warnings.length) sections.push("### Warnings", ...warnings);
  return {
    summary,
    sections,
    headline: [
      "### Benchmark verdict",
      `**${verdict.toUpperCase()}** (${phase ?? "ratchet"}) · ${summary.slower} slower case(s) · ${blocking.length} blocking case regression(s)`,
    ],
  };
}
