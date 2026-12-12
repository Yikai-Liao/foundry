// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readRunBundle } from "./bundle.ts";
import { formatChange, renderTrends } from "./plot/index.ts";
import { generateBundleReport } from "./report.ts";
import { type HistoryRecord, historyRecordSchema, splitCaseId } from "./schema.ts";
import { geomean } from "./statistics.ts";

async function loadAllHistoryRecords(implDir: string): Promise<HistoryRecord[]> {
  if (!existsSync(implDir)) return [];
  const files = (await readdir(implDir)).filter((f) => f.endsWith(".jsonl")).sort();
  const out: HistoryRecord[] = [];
  for (const f of files) {
    const lines = (await readFile(join(implDir, f), "utf8"))
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    for (const l of lines) out.push(historyRecordSchema.parse(JSON.parse(l)));
  }
  return out;
}

export async function publishToHistoryDir(
  bundleDir: string,
  historyDir: string,
): Promise<{ uarch: string; recordId: string }> {
  const { manifest } = await readRunBundle(bundleDir);
  if (manifest.mode !== "peer-blocks") {
    throw new Error("Longitudinal main tracking requires a `peer-blocks` RunBundle");
  }
  const { summary, comparisonSvg } = await generateBundleReport(bundleDir);
  const peerCols = summary.peerColumns ?? [];
  const build = manifest.builds.current!;
  const uarch = manifest.host.uarch;
  const dirUarch = uarch === "_lanes" || uarch === "lanes" ? `uarch-${uarch}` : uarch;
  const commitTime = build.commit_time ?? manifest.created_at;
  const month = commitTime.slice(0, 7);

  const byCol = new Map<string, typeof peerCols>();
  for (const row of peerCols) {
    byCol.set(row.column, [...(byCol.get(row.column) ?? []), row]);
  }

  let primaryRecordId = "";
  for (const [col, rows] of byCol) {
    const implId = col.split("/")[0]!;
    const implDir = join(historyDir, dirUarch, implId);
    await mkdir(implDir, { recursive: true });
    const allExisting = await loadAllHistoryRecords(implDir);
    const recordId = `${build.commit.slice(0, 12)}:${col}`;
    if (implId === manifest.project.primary && !primaryRecordId) primaryRecordId = recordId;

    if (!allExisting.some((r) => r.id === recordId)) {
      const monthFile = join(implDir, `${month}.jsonl`);
      const monthLines = existsSync(monthFile)
        ? (await readFile(monthFile, "utf8"))
            .split("\n")
            .map((l) => l.trim())
            .filter(Boolean)
        : [];

      const ratios: HistoryRecord["ratios"] = {};
      const ns: HistoryRecord["ns"] = {};
      const work_units: HistoryRecord["work_units"] = {};
      const memory: HistoryRecord["memory"] = {};
      const aux: HistoryRecord["aux"] = {};

      for (const r of rows) {
        const c = manifest.cases.find((entry) => entry.id === r.case_id)!;
        ratios[r.case_id] = [1 / r.speedup_vs_ref, 1 / r.speedup_high, 1 / r.speedup_low];
        ns[r.case_id] = [r.ns_per_call, r.ns_low, r.ns_high];
        work_units[r.case_id] = c.work_units;
        if (r.peak_extra_bytes !== undefined) memory[r.case_id] = r.peak_extra_bytes;
        if (Object.keys(r.aux).length) aux[r.case_id] = r.aux;
      }

      const rec: HistoryRecord = {
        schema: "benchkit.history.v1",
        id: recordId,
        time: manifest.created_at,
        hash: build.commit,
        commit_time: commitTime,
        uarch,
        isa: build.isa,
        compiler: build.compiler,
        column: col,
        ...(manifest.code_delta
          ? {
              core_loc: manifest.code_delta.current_loc,
              ...(Object.keys(manifest.code_delta.subsystems).length
                ? { core_subsystems: manifest.code_delta.subsystems }
                : {}),
            }
          : {}),
        ratios,
        ns,
        work_units,
        memory,
        aux,
      };
      monthLines.push(JSON.stringify(rec));
      await writeFile(monthFile, `${monthLines.join("\n")}\n`);
    }
  }

  const primaryDir = join(historyDir, dirUarch, manifest.project.primary);
  const allPrimaryRuns = (await loadAllHistoryRecords(primaryDir)).sort(
    (a, b) => Date.parse(a.commit_time) - Date.parse(b.commit_time) || a.id.localeCompare(b.id),
  );
  const monthFiles = (await readdir(primaryDir)).filter((f) => f.endsWith(".jsonl")).sort();

  const uarchDir = join(historyDir, dirUarch);
  await mkdir(uarchDir, { recursive: true });
  await writeFile(
    join(uarchDir, "index.json"),
    `${JSON.stringify(
      {
        schema: "benchkit.index.v1",
        project: manifest.project,
        uarch,
        months: monthFiles.map((f) => f.replace(/\.jsonl$/, "")),
        cases: manifest.cases.map((c) => ({ id: c.id, operation: c.operation, axes: c.axes })),
        updated_at: manifest.created_at,
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(join(uarchDir, "comparison.json"), `${JSON.stringify(summary, null, 2)}\n`);
  await writeFile(join(uarchDir, "comparison.svg"), comparisonSvg);

  // Group runs by commit hash so multi-execution columns merge cleanly without null gaps!
  const byHash = new Map<string, HistoryRecord>();
  for (const r of allPrimaryRuns) {
    const prev = byHash.get(r.hash);
    if (!prev) {
      byHash.set(r.hash, structuredClone(r));
    } else {
      Object.assign(prev.ratios, r.ratios);
      Object.assign(prev.ns, r.ns);
    }
  }
  const mergedRuns = [...byHash.values()];

  if (mergedRuns.length > 0) {
    const caseIds = manifest.cases.map((c) => c.id);
    const firstRatios = new Map<string, number>();
    for (const id of caseIds) {
      const firstRun = mergedRuns.find((r) => r.ratios[id]);
      if (firstRun) firstRatios.set(id, firstRun.ratios[id]![0]);
    }
    const overallChanges = mergedRuns.map((r) => {
      const rels: number[] = [];
      for (const id of caseIds) {
        const cur = r.ratios[id]?.[0];
        const base = firstRatios.get(id);
        if (cur !== undefined && base !== undefined) rels.push(cur / base);
      }
      return rels.length ? geomean(rels) - 1 : 0;
    });
    const latestOverall = overallChanges.at(-1) ?? 0;

    const previewSvg = renderTrends({
      id: "main-preview",
      title: {
        input: `${manifest.project.title} on main (${uarch})`,
        sub: `${mergedRuns[0]!.commit_time.slice(0, 10)} → ${mergedRuns.at(-1)!.commit_time.slice(0, 10)} · anchor-normalized`,
        tag: "",
        strong: true,
      },
      headline: `${manifest.project.title}: ${formatChange(latestOverall)} anchor-relative time over ${mergedRuns.length} commit(s)`,
      description: `Longitudinal main benchmark history on ${uarch}`,
      columns: [
        {
          name: manifest.project.title,
          value: formatChange(latestOverall),
          detail: `${mergedRuns.length} commit(s) · vs pinned reference`,
          tone: latestOverall < 0 ? "primary" : latestOverall > 0 ? "radix" : "text",
        },
      ],
      groups: [
        {
          title: "ANCHOR-NORMALIZED RELATIVE TIME",
          rows: [
            {
              name: { input: "Overall", sub: "geometric mean vs reference", tag: "", strong: true },
              aggregate: true,
              cells: [
                {
                  changes: overallChanges,
                  value: formatChange(latestOverall),
                  major: Math.abs(latestOverall) >= 0.15,
                },
              ],
            },
            ...manifest.cases.slice(0, 8).map((c) => {
              const base = firstRatios.get(c.id) ?? 1;
              const changes = mergedRuns.map((r) => {
                const v = r.ratios[c.id]?.[0];
                return v !== undefined ? v / base - 1 : null;
              });
              const last =
                [...changes].reverse().find((v): v is number => typeof v === "number") ?? 0;
              const parsed = splitCaseId(c.id);
              return {
                name: {
                  input: parsed.axisValues.join(" / ") || c.operation,
                  sub: c.operation,
                  tag: parsed.execution === "serial" ? "" : parsed.execution,
                },
                aggregate: false,
                cells: [{ changes, value: formatChange(last), major: Math.abs(last) >= 0.15 }],
              };
            }),
          ],
        },
      ],
      minimumSpan: 0.05,
      reference: "first recorded main commit (normalized to 3rd-party anchor)",
      guide: "Commits · timestamp order",
    });

    await writeFile(join(uarchDir, "preview.svg"), previewSvg);
    await writeFile(join(historyDir, "preview.svg"), previewSvg);
  }

  return { uarch, recordId: primaryRecordId };
}
