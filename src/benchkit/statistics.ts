// SPDX-License-Identifier: BSD-2-Clause

export type PairedVerdict = "faster" | "slower" | "within noise" | "inconclusive";

export function median(values: readonly number[]): number {
  if (!values.length) throw new Error("Cannot summarize an empty sample");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function geomean(values: readonly number[]): number {
  if (!values.length || values.some((v) => !Number.isFinite(v) || v <= 0)) {
    throw new Error("Geometric mean requires strictly positive finite values");
  }
  return Math.exp(values.reduce((acc, val) => acc + Math.log(val), 0) / values.length);
}

/**
 * Distribution-free exact binomial ≥99% median confidence interval for `current_ns / baseline_ns`,
 * switching to normal-approximated order statistics above n=500 to prevent floating-point underflow.
 */
export function summarizeRatios(
  ratios: readonly number[],
  deadzone = 0.05,
): {
  ratio: number;
  low: number;
  high: number;
  verdict: "faster" | "slower" | "within noise";
} {
  if (ratios.length < 10 || ratios.some((v) => !Number.isFinite(v) || v <= 0)) {
    throw new Error("Expected at least 10 positive finite paired ratios");
  }
  const sorted = [...ratios].sort((a, b) => a - b);
  const n = sorted.length;
  let k = 0;
  if (n <= 500) {
    let probability = 2 ** -n;
    let tail = probability;
    while (k + 1 < n / 2) {
      const next = (probability * (n - k)) / (k + 1);
      if (2 * (tail + next) > 0.01) break;
      probability = next;
      tail += next;
      k++;
    }
  } else {
    // 99% two-sided z = 2.5758293
    k = Math.max(0, Math.floor(0.5 * n - 0.5 * 2.5758293 * Math.sqrt(n)) - 1);
  }
  const low = sorted[k]!;
  const high = sorted[n - k - 1]!;
  const verdict: "faster" | "slower" | "within noise" =
    high < 1 - deadzone ? "faster" : low > 1 + deadzone ? "slower" : "within noise";
  return { ratio: median(sorted), low, high, verdict };
}

export interface PairedBlockObservation {
  first: number;
  second: number;
  value: number;
}

export function summarizePairedBlocks(
  blocks: readonly PairedBlockObservation[],
  expectedCount: number,
  agreement: number,
  isShortBudget = expectedCount <= 3,
): {
  ratios: number[];
  ratio: number;
  low: number;
  high: number;
  aaLow: number;
  aaHigh: number;
  verdict: PairedVerdict;
} {
  if (blocks.length !== expectedCount || expectedCount < 3) {
    throw new Error(`Paired block summary requires ${expectedCount} complete blocks`);
  }
  const ratios = blocks.map(({ first, second, value }) => value / ((first + second) / 2));
  const aa = blocks.flatMap(({ first, second }) => {
    const mean = (first + second) / 2;
    return [first / mean, second / mean];
  });
  const ratio = median(ratios);
  const aaLow = Math.min(...aa);
  const aaHigh = Math.max(...aa);
  const verdict: PairedVerdict =
    ratio < aaLow && ratios.filter((v) => v < 1).length >= agreement
      ? "faster"
      : ratio > aaHigh && ratios.filter((v) => v > 1).length >= agreement
        ? "slower"
        : isShortBudget
          ? "inconclusive"
          : "within noise";
  return {
    ratios,
    ratio,
    low: Math.min(...ratios),
    high: Math.max(...ratios),
    aaLow,
    aaHigh,
    verdict,
  };
}

function formatDurationNs(ns: number): string {
  if (ns >= 1e9) return `${(ns / 1e9).toPrecision(4)} s`;
  if (ns >= 1e6) return `${(ns / 1e6).toPrecision(4)} ms`;
  if (ns >= 1e3) return `${(ns / 1e3).toPrecision(4)} µs`;
  return `${ns.toPrecision(4)} ns`;
}

export function formatMetricRate(
  nsPerCall: number,
  workUnits: number,
  unit: "bytes" | "items" | "calls" | "ops",
  display: "throughput" | "latency",
): string {
  if (display === "throughput") {
    const perSec = (workUnits * 1e9) / nsPerCall;
    if (unit === "bytes") {
      if (perSec >= 1e9) return `${(perSec / 1e9).toFixed(2)} GB/s`;
      if (perSec >= 1e6) return `${(perSec / 1e6).toFixed(2)} MB/s`;
      return `${(perSec / 1e3).toFixed(2)} KB/s`;
    }
    const suffix = unit === "items" ? "items/s" : "calls/s";
    if (perSec >= 1e9) return `${(perSec / 1e9).toFixed(2)} G ${suffix}`;
    if (perSec >= 1e6) return `${(perSec / 1e6).toFixed(2)} M ${suffix}`;
    if (perSec >= 1e3) return `${(perSec / 1e3).toFixed(2)} K ${suffix}`;
    return `${perSec.toFixed(1)} ${suffix}`;
  }
  if (unit === "items" && workUnits > 1) {
    return `${formatDurationNs(nsPerCall / workUnits)}/item`;
  }
  if (unit === "bytes" && workUnits > 1) {
    return `${formatDurationNs(nsPerCall / workUnits)}/B`;
  }
  return formatDurationNs(nsPerCall);
}
