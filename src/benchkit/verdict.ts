// SPDX-License-Identifier: BSD-2-Clause

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { discoverShardBundles, mergeShardBundles } from "./bundle.ts";
import { generateBundleReport } from "./report.ts";

export interface EvaluationOptions {
  preparedDir?: string;
  shardsDir?: string;
  shardPrefix?: string;
  noBaseline?: boolean;
  inconclusive?: boolean;
  projectFallback?: string;
  outDir: string;
  sha?: string;
}

export interface ContinuousVerdict {
  verdict: "pass" | "regression" | "no-baseline" | "inconclusive";
  project: string;
  measured: number;
  slower: number;
  title: string;
}

export interface Evaluation extends ContinuousVerdict {
  outDir: string;
  markdown: string;
  comparisonSvg?: string;
}

/** Evaluate and persist local evidence only. Malformed or inconsistent shards are errors, not neutral results. */
export async function evaluateContinuousPr(params: EvaluationOptions): Promise<Evaluation> {
  const { outDir } = params;
  await mkdir(outDir, { recursive: true });
  let result: ContinuousVerdict;
  let markdown: string;
  let comparisonSvg: string | undefined;
  if (params.noBaseline || params.inconclusive) {
    result = {
      verdict: params.noBaseline ? "no-baseline" : "inconclusive",
      project: params.projectFallback ?? "benchmark",
      measured: 0,
      slower: 0,
      title: params.noBaseline
        ? "No comparable baseline at merge-base"
        : "Benchmark preparation or measurement did not complete",
    };
    markdown = `### Benchmark verdict\n\n**${result.verdict.toUpperCase()}** · ${result.title}`;
    await writeFile(join(outDir, "summary.json"), `${JSON.stringify(result, null, 2)}\n`);
    await writeFile(join(outDir, "report.md"), `${markdown}\n`);
  } else {
    if (!params.shardsDir) throw new Error("--shards directory is required");
    const prep = params.preparedDir
      ? JSON.parse(await readFile(join(params.preparedDir, "prepared.json"), "utf8"))
      : undefined;
    const shardDirs = await discoverShardBundles(params.shardsDir, params.shardPrefix);
    await mergeShardBundles(
      shardDirs,
      outDir,
      prep
        ? {
            preparedDir: params.preparedDir,
            shardCount: prep.shardCount,
            caseIds: prep.cases.map((c: { id: string }) => c.id),
            builds: prep.builds,
            headSha: params.sha,
            requireAslrDisabled: true,
          }
        : undefined,
    );
    const report = await generateBundleReport(outDir, { phase: prep?.phase });
    ({ markdown, comparisonSvg } = report);
    const { verdict, project, measured, faster, slower } = report.summary;
    result = {
      verdict,
      project: project.id,
      measured,
      slower,
      title:
        verdict === "regression"
          ? `${slower} regression alert(s) detected`
          : verdict === "inconclusive"
            ? "Inconclusive benchmark comparison"
            : `${measured} cases evaluated (${faster} faster, ${slower} slower, lifecycle gate passed)`,
    };
  }
  await writeFile(join(outDir, "verdict.json"), `${JSON.stringify(result, null, 2)}\n`);
  return { ...result, outDir, markdown, comparisonSvg };
}
