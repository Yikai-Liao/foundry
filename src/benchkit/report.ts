// SPDX-License-Identifier: BSD-2-Clause

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readRunBundle } from "./bundle.ts";
import { deriveCohortsFromSummary } from "./cohorts.ts";
import { formatChange, renderChanges, renderPeers } from "./plot/index.ts";
import {
  type BlockSample,
  type CohortSummary,
  type HostProbeSample,
  type PairSample,
  type ResourceSample,
  type RunManifest,
  splitCaseId,
} from "./schema.ts";
import {
  formatMetricRate,
  geomean,
  median,
  type PairedVerdict,
  summarizePairedBlocks,
  summarizeRatios,
} from "./statistics.ts";

export interface CasePairedSummary {
  id: string;
  operation: string;
  ratio: number;
  low: number;
  high: number;
  verdict: PairedVerdict;
  baseline_ns: number;
  current_ns: number;
  baseline_rate: string;
  current_rate: string;
  aux: Record<string, { baseline: number; current: number }>;
  peak_extra_bytes?: number;
}

export interface ColumnBlockSummary {
  case_id: string;
  column: string;
  implementation: string;
  ns_per_call: number;
  ns_low: number;
  ns_high: number;
  rate: string;
  ratio_vs_primary: number;
  speedup_vs_ref: number;
  speedup_low: number;
  speedup_high: number;
  aa_low: number;
  aa_high: number;
  verdict_vs_primary: PairedVerdict;
  aux: Record<string, number>;
  peak_extra_bytes?: number;
}

export interface FocusEntry {
  id: string;
  timeRatio: number;
  speedup: number;
  timeRatioRange: [number, number];
  verdict: PairedVerdict;
  metric: string;
}

export interface BundleSummary {
  schema: "benchkit.summary.v1";
  mode: RunManifest["mode"];
  project: RunManifest["project"];
  uarch: string;
  verdict: "pass" | "regression";
  measured: number;
  faster: number;
  slower: number;
  withinNoise: number;
  inconclusive: number;
  geomeanTimeRatio: number;
  geomeanSpeedup: number;
  warnings: string[];
  focus: FocusEntry[];
  omittedChanges: number;
  codeDelta?: RunManifest["code_delta"];
  trustedChanges: string[];
  pairedCases?: CasePairedSummary[];
  peerColumns?: ColumnBlockSummary[];
  cohorts?: CohortSummary;
}

function mdCell(value: unknown): string {
  return String(value ?? "—")
    .replaceAll("|", "\\|")
    .replace(/[\r\n]+/g, " ");
}

export function markdownTable(
  headers: readonly string[],
  rows: readonly unknown[][],
  rightAligned: readonly number[] = [],
): string {
  const sep = headers.map((_, idx) => (rightAligned.includes(idx) ? "---:" : "---"));
  return [
    `| ${headers.map(mdCell).join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`),
  ].join("\n");
}

function summarizeAuxMap(maps: readonly Record<string, number>[]): Record<string, number> {
  const keys = new Set(maps.flatMap((m) => Object.keys(m)));
  const out: Record<string, number> = {};
  for (const k of keys) {
    const vals = maps.map((m) => m[k]).filter((v): v is number => v !== undefined);
    if (vals.length) out[k] = median(vals);
  }
  return out;
}

function collectProbeWarnings(
  hostWarnings: readonly string[],
  probes: readonly HostProbeSample[],
): string[] {
  const warnings = [...hostWarnings];
  const freqs = probes.map((p) => p.freq_khz).filter((f): f is number => f !== null && f > 0);
  if (freqs.length >= 2) {
    const med = median(freqs);
    if (freqs.some((f) => Math.abs(f - med) / med > 0.2)) {
      warnings.push("CPU frequency drifted by >20% across benchmark groups");
    }
  }
  return [...new Set(warnings)];
}

export async function generateBundleReport(
  bundleDir: string,
  options: { chartUrls?: { comparison?: string } } = {},
): Promise<{ summary: BundleSummary; markdown: string; comparisonSvg: string }> {
  const { manifest, records } = await readRunBundle(bundleDir);
  const opMap = new Map(manifest.operations.map((o) => [o.id, o]));
  const implMap = new Map(manifest.implementations.map((i) => [i.id, i]));
  const resources = records.filter((r): r is ResourceSample => r.kind === "resource");
  const resourceMap = new Map(resources.map((r) => [`${r.case_id}|${r.column}`, r]));
  const probes = records.filter((r): r is HostProbeSample => r.kind === "host_probe");
  const warnings = collectProbeWarnings(manifest.host.warnings, probes);

  let summary: BundleSummary;
  let comparisonSvg = "";
  const mdSections: string[] = [];

  if (manifest.trusted_changes.length) {
    mdSections.push(
      `> [!WARNING]\n> Trusted benchmark or governance files changed in this revision: ${manifest.trusted_changes.map((p) => `\`${p}\``).join(", ")}.`,
    );
  }

  if (manifest.code_delta) {
    const cd = manifest.code_delta;
    const sign = cd.net > 0 ? `+${cd.net}` : String(cd.net);
    const subEntries = Object.entries(cd.subsystems);
    const subNote = subEntries.length
      ? `\n\nSubsystems: ${subEntries.map(([k, v]) => `\`${k}\`: **${v}**`).join(" · ")}`
      : "";
    mdSections.push(
      `### Core Engine Production SLOC${subNote}`,
      markdownTable(
        ["Scope", "Baseline", "Current", "+Added", "-Removed", "Net"],
        [
          [
            "**Total**",
            cd.baseline_loc,
            cd.current_loc,
            `+${cd.added}`,
            `-${cd.removed}`,
            `**${sign}**`,
          ],
          ...cd.files.map((f) => [
            `\`${f.path}\``,
            f.before,
            f.after,
            `+${f.added}`,
            `-${f.removed}`,
            f.after - f.before >= 0 ? `+${f.after - f.before}` : String(f.after - f.before),
          ]),
        ],
        [1, 2, 3, 4, 5],
      ),
    );
  }

  if (manifest.mode === "paired-revisions") {
    const pairs = records.filter((r): r is PairSample => r.kind === "pair");
    const byCase = new Map<string, PairSample[]>();
    for (const p of pairs) byCase.set(p.case_id, [...(byCase.get(p.case_id) ?? []), p]);

    const expectedPairs = manifest.plan.pairs_or_blocks;
    const pairedCases: CasePairedSummary[] = manifest.cases.map((c) => {
      const obs = (byCase.get(c.id) ?? []).sort((a, b) => a.pair - b.pair);
      if (
        obs.length !== expectedPairs ||
        obs.some((o, idx) => o.pair !== idx || o.work_units !== c.work_units)
      ) {
        throw new Error(`Case ${c.id} requires complete distinct pairs 0..${expectedPairs - 1}`);
      }
      if (
        implMap.get(manifest.project.primary)?.stable &&
        new Set(obs.map((o) => o.digest)).size !== 1
      ) {
        throw new Error(`Inconsistent verification digests across pairs for ${c.id}`);
      }
      const stats = summarizeRatios(obs.map((o) => o.current_ns / o.baseline_ns));
      const baseNs = median(obs.map((o) => o.baseline_ns));
      const currNs = median(obs.map((o) => o.current_ns));
      const op = opMap.get(c.operation)!;
      const unit = c.unit ?? op.unit;
      const { execution } = splitCaseId(c.id);
      const res = resourceMap.get(`${c.id}|${manifest.project.primary}/${execution}`);

      const baseAux = summarizeAuxMap(obs.map((o) => o.baseline_aux));
      const currAux = summarizeAuxMap(obs.map((o) => o.current_aux));
      const aux: Record<string, { baseline: number; current: number }> = {};
      for (const k of Object.keys(currAux)) {
        if (baseAux[k] !== undefined) aux[k] = { baseline: baseAux[k]!, current: currAux[k]! };
      }

      return {
        id: c.id,
        operation: c.operation,
        ...stats,
        baseline_ns: baseNs,
        current_ns: currNs,
        baseline_rate: formatMetricRate(baseNs, c.work_units, unit, op.primary_display),
        current_rate: formatMetricRate(currNs, c.work_units, unit, op.primary_display),
        aux,
        ...(res?.peak_extra_bytes !== undefined ? { peak_extra_bytes: res.peak_extra_bytes } : {}),
      };
    });

    const slower = pairedCases.filter((c) => c.verdict === "slower");
    const faster = pairedCases.filter((c) => c.verdict === "faster");
    const within = pairedCases.filter((c) => c.verdict === "within noise");
    const gmRatio = geomean(pairedCases.map((c) => c.ratio));
    const orderedChanges = pairedCases
      .filter((c) => c.verdict !== "within noise")
      .sort(
        (a, b) =>
          Number(b.verdict === "slower") - Number(a.verdict === "slower") ||
          Math.abs(Math.log(b.ratio)) - Math.abs(Math.log(a.ratio)) ||
          a.id.localeCompare(b.id),
      );

    summary = {
      schema: "benchkit.summary.v1",
      mode: "paired-revisions",
      project: manifest.project,
      uarch: manifest.host.uarch,
      verdict: slower.length > 0 ? "regression" : "pass",
      measured: pairedCases.length,
      faster: faster.length,
      slower: slower.length,
      withinNoise: within.length,
      inconclusive: 0,
      geomeanTimeRatio: Number(gmRatio.toFixed(4)),
      geomeanSpeedup: Number((1 / gmRatio).toFixed(4)),
      warnings,
      focus: orderedChanges.slice(0, 5).map((c) => ({
        id: c.id,
        timeRatio: Number(c.ratio.toFixed(4)),
        speedup: Number((1 / c.ratio).toFixed(4)),
        timeRatioRange: [Number(c.low.toFixed(4)), Number(c.high.toFixed(4))],
        verdict: c.verdict,
        metric: c.current_rate,
      })),
      omittedChanges: Math.max(0, orderedChanges.length - 5),
      ...(manifest.code_delta ? { codeDelta: manifest.code_delta } : {}),
      trustedChanges: manifest.trusted_changes,
      pairedCases,
    };

    const byOp = new Map<string, CasePairedSummary[]>();
    for (const c of pairedCases) byOp.set(c.operation, [...(byOp.get(c.operation) ?? []), c]);

    comparisonSvg = renderChanges({
      id: "paired-changes",
      title: {
        input: `${manifest.project.title} Revision Screen`,
        sub: `${manifest.builds.baseline?.commit.slice(0, 7) ?? "base"} → ${manifest.builds.current?.commit.slice(0, 7) ?? "head"} · ${manifest.host.uarch}`,
        tag: "",
      },
      headline: `${manifest.project.title}: ${formatChange(gmRatio - 1)} geometric mean time`,
      description: `${pairedCases.length} cases; ${faster.length} faster, ${slower.length} slower`,
      columns: [
        {
          name: "Geometric mean time",
          value: formatChange(gmRatio - 1),
          detail: `${faster.length} faster · ${slower.length} slower · ${within.length} within noise`,
          tone: slower.length > 0 ? "radix" : faster.length > 0 ? "primary" : "text",
        },
      ],
      groups: [...byOp].map(([opId, rows]) => ({
        title: opMap.get(opId)?.label ?? opId,
        rows: rows.map((r) => {
          const parsed = splitCaseId(r.id);
          return {
            name: {
              input: parsed.axisValues.join(" / ") || r.operation,
              sub: `${r.current_rate} (base ${r.baseline_rate})`,
              tag: parsed.execution === "serial" ? "" : parsed.execution,
              strong: r.verdict !== "within noise",
            },
            cells: [
              {
                change: r.ratio - 1,
                value: formatChange(r.ratio - 1),
                status:
                  r.verdict === "slower" ? "slower" : r.verdict === "faster" ? "faster" : "within",
                major: Math.abs(r.ratio - 1) >= 0.15,
              },
            ],
          };
        }),
      })),
      majorLabel: "≥15% shift",
    });

    const headlineAlert =
      slower.length > 0
        ? `> [!CAUTION]\n> **${slower.length} regression alert(s)** detected outside the 99% exact binomial ±5% deadzone.`
        : faster.length > 0
          ? `> [!TIP]\n> **${faster.length} speedup(s)** verified with zero regressions (${within.length} within noise).`
          : `> [!NOTE]\n> All **${pairedCases.length}** benchmark cases remained within the ±5% noise envelope (\`${formatChange(gmRatio - 1)}\` geomean).`;
    mdSections.unshift(headlineAlert);
    if (options.chartUrls?.comparison) {
      mdSections.push(`![Benchmark comparison](${options.chartUrls.comparison})`);
    }
    mdSections.push(
      "### Paired Case Verdicts",
      markdownTable(
        ["Case", "Baseline", "Current", "Time Ratio (99% CI)", "Verdict"],
        pairedCases.map((c) => [
          `\`${c.id}\``,
          c.baseline_rate,
          c.current_rate,
          `${c.ratio.toFixed(3)}× [${c.low.toFixed(3)}, ${c.high.toFixed(3)}]`,
          c.verdict === "slower"
            ? "**SLOWER**"
            : c.verdict === "faster"
              ? "**FASTER**"
              : "within noise",
        ]),
        [1, 2, 3],
      ),
    );
  } else {
    const blocks = records.filter((r): r is BlockSample => r.kind === "block");
    const expectedBlocks = manifest.plan.pairs_or_blocks;
    const agreement = manifest.plan.agreement ?? Math.max(3, expectedBlocks - 1);
    const peerColumns: ColumnBlockSummary[] = [];

    const checkBlockSeq = (arr: BlockSample[], workUnits: number, label: string) => {
      if (
        arr.length !== expectedBlocks ||
        arr.some((s, idx) => s.block !== idx || s.work_units !== workUnits)
      ) {
        throw new Error(`Incomplete or misaligned blocks for ${label}`);
      }
    };

    for (const c of manifest.cases) {
      const { execution } = splitCaseId(c.id);
      const op = opMap.get(c.operation)!;
      const unit = c.unit ?? op.unit;
      const refImplId =
        execution === "serial" ? op.reference : (op.parallel_reference ?? op.reference);
      const primaryCol = `${manifest.project.primary}/${execution}`;
      const primaryAaCol = `${manifest.project.primary}-aa/${execution}`;
      const refCol = `${refImplId}/${execution}`;

      const byCol = new Map<string, BlockSample[]>();
      for (const b of blocks.filter((x) => x.case_id === c.id)) {
        byCol.set(b.column, [...(byCol.get(b.column) ?? []), b]);
      }

      const pSamples = (byCol.get(primaryCol) ?? []).sort((a, b) => a.block - b.block);
      const aaSamples = (byCol.get(primaryAaCol) ?? []).sort((a, b) => a.block - b.block);
      const refSamples = byCol.get(refCol)?.sort((a, b) => a.block - b.block);
      if (!refSamples) {
        throw new Error(`Missing required reference anchor "${refCol}" on case ${c.id}`);
      }
      checkBlockSeq(pSamples, c.work_units, `${c.id} (${primaryCol})`);
      checkBlockSeq(aaSamples, c.work_units, `${c.id} (${primaryAaCol})`);
      checkBlockSeq(refSamples, c.work_units, `${c.id} (${refCol})`);

      for (const [col, unsorted] of byCol) {
        if (col === primaryAaCol) continue;
        const colSamples = [...unsorted].sort((a, b) => a.block - b.block);
        checkBlockSeq(colSamples, c.work_units, `${c.id} (${col})`);
        const colTimes = colSamples.map((s) => s.elapsed_ns / s.batch);
        const pairedVsPrimary = summarizePairedBlocks(
          colSamples.map((s, idx) => ({
            first: pSamples[idx]!.elapsed_ns / pSamples[idx]!.batch,
            second: aaSamples[idx]!.elapsed_ns / aaSamples[idx]!.batch,
            value: s.elapsed_ns / s.batch,
          })),
          expectedBlocks,
          agreement,
          expectedBlocks <= 3,
        );
        const speedupsVsRef = colTimes.map((colNs, idx) => {
          const refNs = refSamples[idx]!.elapsed_ns / refSamples[idx]!.batch;
          return refNs / colNs;
        });
        const nsPerCall = median(colTimes);
        const res = resourceMap.get(`${c.id}|${col}`);

        peerColumns.push({
          case_id: c.id,
          column: col,
          implementation: col.split("/")[0]!,
          ns_per_call: nsPerCall,
          ns_low: Math.min(...colTimes),
          ns_high: Math.max(...colTimes),
          rate: formatMetricRate(nsPerCall, c.work_units, unit, op.primary_display),
          ratio_vs_primary: pairedVsPrimary.ratio,
          speedup_vs_ref: median(speedupsVsRef),
          speedup_low: Math.min(...speedupsVsRef),
          speedup_high: Math.max(...speedupsVsRef),
          aa_low: pairedVsPrimary.aaLow,
          aa_high: pairedVsPrimary.aaHigh,
          verdict_vs_primary: col === primaryCol ? "within noise" : pairedVsPrimary.verdict,
          aux: summarizeAuxMap(colSamples.map((s) => s.aux)),
          ...(res?.peak_extra_bytes !== undefined
            ? { peak_extra_bytes: res.peak_extra_bytes }
            : {}),
        });
      }
    }

    const primaryRows = peerColumns.filter((r) => r.implementation === manifest.project.primary);
    const gmSpeedup = geomean(primaryRows.map((r) => r.speedup_vs_ref));
    const gmTimeRatio = 1 / gmSpeedup;
    const caseVerdicts = manifest.cases.map((c) => {
      const { execution } = splitCaseId(c.id);
      const op = opMap.get(c.operation)!;
      const refImplId =
        execution === "serial" ? op.reference : (op.parallel_reference ?? op.reference);
      const refRow = peerColumns.find((r) => r.case_id === c.id && r.implementation === refImplId);
      const primaryRow = primaryRows.find((r) => r.case_id === c.id)!;
      // refRow.verdict_vs_primary describes reference relative to primary:
      // if reference is "slower", primary is "faster" than reference.
      const verdict: PairedVerdict =
        refRow?.verdict_vs_primary === "slower"
          ? "faster"
          : refRow?.verdict_vs_primary === "faster"
            ? "slower"
            : (refRow?.verdict_vs_primary ?? "within noise");
      return { primaryRow, verdict };
    });
    const orderedPrimary = [...caseVerdicts].sort(
      (a, b) =>
        Number(b.verdict === "slower") - Number(a.verdict === "slower") ||
        Math.abs(Math.log(b.primaryRow.speedup_vs_ref)) -
          Math.abs(Math.log(a.primaryRow.speedup_vs_ref)) ||
        a.primaryRow.case_id.localeCompare(b.primaryRow.case_id),
    );
    const refLabels = [
      ...new Set(manifest.operations.map((o) => implMap.get(o.reference)?.label ?? o.reference)),
    ].join(" / ");

    summary = {
      schema: "benchkit.summary.v1",
      mode: "peer-blocks",
      project: manifest.project,
      uarch: manifest.host.uarch,
      verdict: "pass",
      measured: caseVerdicts.length,
      faster: caseVerdicts.filter((x) => x.verdict === "faster").length,
      slower: caseVerdicts.filter((x) => x.verdict === "slower").length,
      withinNoise: caseVerdicts.filter((x) => x.verdict === "within noise").length,
      inconclusive: caseVerdicts.filter((x) => x.verdict === "inconclusive").length,
      geomeanTimeRatio: Number(gmTimeRatio.toFixed(4)),
      geomeanSpeedup: Number(gmSpeedup.toFixed(4)),
      warnings,
      focus: orderedPrimary.slice(0, 5).map(({ primaryRow: r, verdict }) => ({
        id: r.case_id,
        timeRatio: Number((1 / r.speedup_vs_ref).toFixed(4)),
        speedup: Number(r.speedup_vs_ref.toFixed(4)),
        timeRatioRange: [
          Number((1 / r.speedup_high).toFixed(4)),
          Number((1 / r.speedup_low).toFixed(4)),
        ],
        verdict,
        metric: r.rate,
      })),
      omittedChanges: Math.max(0, orderedPrimary.length - 5),
      ...(manifest.code_delta ? { codeDelta: manifest.code_delta } : {}),
      trustedChanges: manifest.trusted_changes,
      peerColumns,
    };

    comparisonSvg = renderPeers({
      id: "peer-comparison",
      title: `${manifest.project.title} vs Reference Baselines (${gmSpeedup.toFixed(2)}× geomean)`,
      guide: `${manifest.host.cpu_model} (${manifest.host.uarch}) · ${expectedBlocks} shuffled blocks with A/A control`,
      description: `Peer comparison across ${manifest.cases.length} cases`,
      referenceLabel: refLabels,
      groups: manifest.cases.map((c) => {
        const op = opMap.get(c.operation)!;
        const auxUnits = new Map(op.aux_metrics.map((m) => [m.id, m.unit]));
        const rows = peerColumns
          .filter((r) => r.case_id === c.id)
          .sort((a, b) => b.speedup_vs_ref - a.speedup_vs_ref);
        return {
          title: c.id,
          rows: rows.map((r) => {
            const impl = implMap.get(r.implementation);
            const auxText = Object.entries(r.aux)
              .map(([k, v]) => `${k}=${Number(v.toFixed(1))}${auxUnits.get(k) ?? ""}`)
              .join(" · ");
            return {
              name: {
                input: impl?.label ?? r.implementation,
                sub: auxText,
                tag: r.column.split("/")[1] === "serial" ? "" : (r.column.split("/")[1] ?? ""),
              },
              speedup: r.speedup_vs_ref,
              low: r.speedup_low,
              high: r.speedup_high,
              rateLabel: r.rate,
              isPrimary: r.implementation === manifest.project.primary,
              isReference: r.implementation === op.reference,
            };
          }),
        };
      }),
    });

    if (options.chartUrls?.comparison) {
      mdSections.push(`![Peer comparison](${options.chartUrls.comparison})`);
    }
    mdSections.push(
      "### Peer Anchor Comparison",
      markdownTable(
        ["Case", "Implementation", "Metric", "Time Ratio vs Ref", "Speedup vs Ref", "Aux Metrics"],
        peerColumns.map((r) => [
          `\`${r.case_id}\``,
          r.implementation === manifest.project.primary
            ? `**${implMap.get(r.implementation)?.label ?? r.implementation}**`
            : (implMap.get(r.implementation)?.label ?? r.implementation),
          r.rate,
          `${(1 / r.speedup_vs_ref).toFixed(3)}×`,
          `${r.speedup_vs_ref.toFixed(2)}× [${r.speedup_low.toFixed(2)}×, ${r.speedup_high.toFixed(2)}×]`,
          Object.entries(r.aux)
            .map(([k, v]) => `${k}: ${Number(v.toFixed(2))}`)
            .join(", ") || "—",
        ]),
        [2, 3, 4],
      ),
    );
  }

  const cohorts = deriveCohortsFromSummary(summary);
  if (cohorts) {
    summary.cohorts = cohorts;
    const active = cohorts.active;
    const fallback = cohorts.fallback;
    mdSections.push(
      "### Coverage & Fallback Ledger",
      `Active Cohort (${active.count} / ${active.total}) · geomean speedup ${active.geomean_speedup.toFixed(2)}× · ${active.cases.join(", ") || "none"}`,
      `Fallback Cohort (${fallback.count} / ${fallback.total}) · clean fallback ${fallback.clean_count}/${fallback.count} · ${fallback.hook_tax_regressions.length ? `hook-tax regressions: ${fallback.hook_tax_regressions.join(", ")}` : "no hook-tax regressions"}`,
    );
    if (fallback.hook_tax_regressions.length) summary.verdict = "regression";
  }
  const markdown = mdSections.join("\n\n");
  await writeFile(join(bundleDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  await writeFile(join(bundleDir, "report.md"), `${markdown}\n`);
  await writeFile(join(bundleDir, "comparison.svg"), comparisonSvg);
  return { summary, markdown, comparisonSvg };
}
