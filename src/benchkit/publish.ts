// SPDX-License-Identifier: BSD-2-Clause

import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getOctokit } from "@actions/github";
import {
  type OctokitClient,
  publishBenchmarkImages,
  publishCheckRun,
  publishPrComment,
  qualifyProjectLane,
} from "./github.ts";
import { diagnostic } from "./process.ts";
import { type Evaluation, type EvaluationOptions, evaluateContinuousPr } from "./verdict.ts";

interface GitHubContext {
  publish?: boolean;
  lane?: string;
  prNumber?: number;
  sha?: string;
  octokit?: OctokitClient;
}

async function bestEffort<T>(label: string, action: () => Promise<T>): Promise<T | undefined> {
  try {
    return await action();
  } catch (err) {
    diagnostic(
      `[warn] Failed to publish ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Publication is best-effort. Never re-evaluate the report or rewrite its verdict. */
export async function publishVerdict(result: Evaluation, context: GitHubContext): Promise<void> {
  let { markdown } = result;
  const { sha, prNumber } = context;
  const token = process.env.GITHUB_TOKEN;
  const [owner, repo] = process.env.GITHUB_REPOSITORY?.split("/") ?? [];
  if (context.publish !== false) {
    if (!token || !owner || !repo || !sha) {
      diagnostic(
        "[warn] Skipping GitHub publication: missing GITHUB_TOKEN, GITHUB_REPOSITORY or head SHA",
      );
    } else {
      await bestEffort("GitHub verdict", async () => {
        const octokit = context.octokit ?? getOctokit(token);
        const { displayProject, storageProject } = qualifyProjectLane(
          result.project,
          context.lane ?? process.env.FOUNDRY_BENCH_LANE,
        );
        const common = { octokit, owner, repo, sha, project: displayProject };
        const svg = result.comparisonSvg;
        if (svg) {
          const urls = await bestEffort("benchmark SVG", () =>
            publishBenchmarkImages({
              ...common,
              project: storageProject,
              prNumber,
              images: [{ name: "comparison", svg }],
            }),
          );
          if (urls?.comparison) {
            markdown += `\n\n![Benchmark comparison](${urls.comparison})`;
            await bestEffort("chart link", () =>
              writeFile(join(result.outDir, "report.md"), `${markdown}\n`),
            );
          }
        }
        await bestEffort("Check Run", () =>
          publishCheckRun({
            ...common,
            conclusion:
              result.verdict === "regression"
                ? "failure"
                : result.verdict === "pass"
                  ? "success"
                  : "neutral",
            title: result.title,
            summary: markdown,
          }),
        );
        if (prNumber) {
          await bestEffort("PR comment", () => publishPrComment({ ...common, prNumber, markdown }));
        }
      });
    }
  }
  const stepSummary = process.env.GITHUB_STEP_SUMMARY;
  if (stepSummary)
    await bestEffort("step summary", () => writeFile(stepSummary, `${markdown}\n`, { flag: "a" }));
}

/** Compatibility entry point for callers of the combined CI stage. */
export async function publishContinuousPr(
  params: EvaluationOptions & GitHubContext & { publish: boolean },
) {
  const result = await evaluateContinuousPr({
    ...params,
    shardPrefix: params.shardPrefix ?? process.env.FOUNDRY_SHARD_PREFIX,
  });
  await publishVerdict(result, params);
  return { verdict: result.verdict, slower: result.slower };
}
