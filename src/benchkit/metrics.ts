// SPDX-License-Identifier: BSD-2-Clause

import type { DeterministicMetricDef } from "./schema.ts";

export interface DeterministicSample {
  value: number;
  unit?: string;
  collector?: string;
}

export interface DeterministicMetricOutcome {
  id: string;
  status: "pass" | "regression" | "incomparable";
  baseline: number | null;
  current: number | null;
  delta: number | null;
  reason?: string;
}

export interface DeterministicVerdict {
  status: "pass" | "regression" | "incomparable";
  outcomes: DeterministicMetricOutcome[];
}

export function assertComparableAbiLanes(
  baseline?: { abi_lane?: string },
  current?: { abi_lane?: string },
): void {
  const b = baseline?.abi_lane?.trim() || "";
  const c = current?.abi_lane?.trim() || "";
  if (b !== c) {
    throw new Error(
      `ABI lane mismatch: cannot pair/merge baseline lane "${b || "default"}" with current lane "${c || "default"}"`,
    );
  }
}

export function evaluateDeterministicMetrics(
  defs: readonly DeterministicMetricDef[],
  baseline: Readonly<Record<string, DeterministicSample>>,
  current: Readonly<Record<string, DeterministicSample>>,
): DeterministicVerdict {
  const outcomes: DeterministicMetricOutcome[] = [];
  let hasRegression = false;
  let hasIncomparable = false;

  for (const def of defs) {
    const b = baseline[def.id];
    const c = current[def.id];
    if (!b || !c || !Number.isFinite(b.value) || !Number.isFinite(c.value)) {
      hasIncomparable = true;
      outcomes.push({
        id: def.id,
        status: "incomparable",
        baseline: b?.value ?? null,
        current: c?.value ?? null,
        delta: null,
        reason: "Missing baseline or current counter sample",
      });
      continue;
    }
    const bUnit = b.unit ?? def.unit;
    const cUnit = c.unit ?? def.unit;
    if (bUnit !== cUnit || bUnit !== def.unit) {
      hasIncomparable = true;
      outcomes.push({
        id: def.id,
        status: "incomparable",
        baseline: b.value,
        current: c.value,
        delta: null,
        reason: `Unit mismatch: baseline=${bUnit}, current=${cUnit}, declared=${def.unit}`,
      });
      continue;
    }
    const bCol = b.collector ?? def.collector ?? "";
    const cCol = c.collector ?? def.collector ?? "";
    if (bCol !== cCol) {
      hasIncomparable = true;
      outcomes.push({
        id: def.id,
        status: "incomparable",
        baseline: b.value,
        current: c.value,
        delta: null,
        reason: `Collector provenance mismatch: baseline="${bCol}" vs current="${cCol}"`,
      });
      continue;
    }
    const delta = c.value - b.value;
    const regressionAmount = def.lower_is_better ? delta : -delta;
    const maxAllowed = def.max_regression ?? 0;
    if (regressionAmount > maxAllowed) {
      hasRegression = true;
      outcomes.push({
        id: def.id,
        status: "regression",
        baseline: b.value,
        current: c.value,
        delta,
        reason: `Regression ${regressionAmount} exceeds max_regression=${maxAllowed}`,
      });
    } else {
      outcomes.push({
        id: def.id,
        status: "pass",
        baseline: b.value,
        current: c.value,
        delta,
      });
    }
  }

  return {
    status: hasRegression ? "regression" : hasIncomparable ? "incomparable" : "pass",
    outcomes,
  };
}
