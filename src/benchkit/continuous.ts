// SPDX-License-Identifier: BSD-2-Clause

import { chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getOctokit } from "@actions/github";
import { discoverShardBundles, mergeShardBundles } from "./bundle.ts";
import {
  publishBenchmarkImages,
  publishCheckRun,
  publishPrComment,
  qualifyProjectLane,
} from "./github.ts";
import { diagnostic } from "./process.ts";
import { generateBundleReport } from "./report.ts";
import { queryWorkerInventory, runPairedRevisions } from "./runner.ts";
import {
  type BuildProvenance,
  type Catalog,
  catalogSchema,
  type Plan,
  planSchema,
  type RunManifest,
  selectPlanCases,
  shardCases,
  type WorkerCaseDescriptor,
} from "./schema.ts";
import {
  buildWorkerExecutable,
  createBuildProvenance,
  isGitDirty,
  resolveCommitMeta,
  withBaselineSnapshot,
} from "./workspace.ts";

export type PreparedPairResult =
  | { kind: "no-baseline"; catalog: Catalog; plan: Plan }
  | {
      kind: "ready";
      catalog: Catalog;
      plan: Plan;
      cases: WorkerCaseDescriptor[];
      baseWorker: string;
      currWorker: string;
      builds: { baseline: BuildProvenance; current: BuildProvenance };
    };

/** Shared dual-revision builder used by both `compare commit` and CI `continuous prepare`. */
export async function buildRevisionPair(params: {
  repoRoot: string;
  baselineRef: string;
  catalog: Catalog;
  plan: Plan;
  outDir: string;
  buildCacheRoot: string;
  filterRegex?: string;
  requireCleanHead?: boolean;
}): Promise<PreparedPairResult> {
  const dirty = await isGitDirty(params.repoRoot);
  if (params.requireCleanHead && dirty) {
    throw new Error("CI continuous preparation requires a clean working tree");
  }
  const currWorker = join(params.outDir, "bin/current/worker");
  const baseWorker = join(params.outDir, "bin/baseline/worker");

  const currBuild = await buildWorkerExecutable(
    params.repoRoot,
    params.catalog,
    join(params.buildCacheRoot, "current"),
    currWorker,
  );
  const snapRes = await withBaselineSnapshot(
    params.repoRoot,
    params.baselineRef,
    params.catalog.project.library_paths,
    (snapDir) =>
      buildWorkerExecutable(
        snapDir,
        params.catalog,
        join(params.buildCacheRoot, "baseline"),
        baseWorker,
        params.repoRoot,
      ),
  );
  if (snapRes.kind === "no-baseline") {
    return { kind: "no-baseline", catalog: params.catalog, plan: params.plan };
  }
  const baseBuild = snapRes.value;

  const currInv = await queryWorkerInventory(currWorker, params.catalog.build.worker_args);
  const baseInv = await queryWorkerInventory(baseWorker, params.catalog.build.worker_args);
  const baseSet = new Set(baseInv.cases.map((c) => c.id));
  const cases = selectPlanCases(currInv.cases, params.plan, params.filterRegex).filter((c) =>
    baseSet.has(c.id),
  );
  if (!cases.length) {
    return { kind: "no-baseline", catalog: params.catalog, plan: params.plan };
  }

  const headMeta = await resolveCommitMeta(params.repoRoot, "HEAD");
  const baseMeta = await resolveCommitMeta(params.repoRoot, params.baselineRef);

  return {
    kind: "ready",
    catalog: params.catalog,
    plan: params.plan,
    cases,
    baseWorker,
    currWorker,
    builds: {
      baseline: createBuildProvenance({
        commit: baseMeta.sha,
        commit_time: baseMeta.time,
        dirty: false,
        sourceSha256: baseBuild.sourceSha256,
        binarySha256: baseBuild.binarySha256,
        compiler: baseInv.info.compiler,
        flags: baseInv.info.flags,
        isa: baseInv.info.isa,
      }),
      current: createBuildProvenance({
        commit: headMeta.sha,
        commit_time: headMeta.time,
        dirty,
        sourceSha256: currBuild.sourceSha256,
        binarySha256: currBuild.binarySha256,
        compiler: currInv.info.compiler,
        flags: currInv.info.flags,
        isa: currInv.info.isa,
      }),
    },
  };
}

export async function runContinuousMeasure(params: {
  preparedDir: string;
  shardSpec: string;
  outDir: string;
  requireAslrOff?: boolean;
}): Promise<{ shard: string; measured: number }> {
  const prep = JSON.parse(await readFile(join(params.preparedDir, "prepared.json"), "utf8"));
  const [idxStr, countStr] = params.shardSpec.split("/");
  const index = Number(idxStr);
  const count = Number(countStr);
  const catalog = catalogSchema.parse(prep.catalog);
  const plan = planSchema.parse(prep.plan);
  const allCases: WorkerCaseDescriptor[] = prep.cases;
  const subset = shardCases(allCases, index, count);

  const baseWorker = join(params.outDir, "bin/baseline/worker");
  const currWorker = join(params.outDir, "bin/current/worker");
  await cp(join(params.preparedDir, "bin/baseline"), join(params.outDir, "bin/baseline"), {
    recursive: true,
  });
  await cp(join(params.preparedDir, "bin/current"), join(params.outDir, "bin/current"), {
    recursive: true,
  });
  await chmod(baseWorker, 0o755);
  await chmod(currWorker, 0o755);

  await runPairedRevisions({
    outDir: params.outDir,
    catalog,
    plan,
    cases: subset,
    baselineWorkerPath: baseWorker,
    currentWorkerPath: currWorker,
    builds: prep.builds,
    requireAslrOff: params.requireAslrOff,
    codeDelta: prep.codeDelta as RunManifest["code_delta"],
    trustedChanges: prep.trustedChanges,
    shard: { index, count, all_cases: allCases.map((c) => c.id) },
  });
  return { shard: params.shardSpec, measured: subset.length };
}

export async function publishContinuousPr(params: {
  preparedDir?: string;
  shardsDir?: string;
  shardPrefix?: string;
  lane?: string;
  noBaseline?: boolean;
  projectFallback?: string;
  outDir: string;
  prNumber?: number;
  sha?: string;
  publish: boolean;
}): Promise<{ verdict: "pass" | "regression" | "neutral"; slower: number }> {
  const token = process.env.GITHUB_TOKEN;
  const repoEnv = process.env.GITHUB_REPOSITORY;
  const lane = params.lane ?? process.env.FOUNDRY_BENCH_LANE;
  const shardPrefix = params.shardPrefix ?? process.env.FOUNDRY_SHARD_PREFIX;

  if (params.noBaseline) {
    if (params.publish && token && repoEnv && params.sha && params.projectFallback) {
      const [owner, repo] = repoEnv.split("/") as [string, string];
      const { displayProject } = qualifyProjectLane(params.projectFallback, lane);
      await publishCheckRun({
        octokit: getOctokit(token),
        owner,
        repo,
        project: displayProject,
        sha: params.sha,
        conclusion: "neutral",
        title: "No comparable baseline at merge-base",
        summary: "Library paths did not exist or shared zero benchmark cases at merge-base.",
      });
    }
    return { verdict: "neutral", slower: 0 };
  }

  if (!params.shardsDir) throw new Error("--shards directory is required");
  await mkdir(params.outDir, { recursive: true });

  const prep = params.preparedDir
    ? JSON.parse(await readFile(join(params.preparedDir, "prepared.json"), "utf8"))
    : undefined;

  const shardDirs = await discoverShardBundles(params.shardsDir, shardPrefix);
  await mergeShardBundles(
    shardDirs,
    params.outDir,
    prep
      ? {
          shardCount: prep.shardCount,
          caseIds: (prep.cases as { id: string }[]).map((c) => c.id),
          builds: prep.builds,
          headSha: params.sha,
          requireAslrDisabled: true,
        }
      : undefined,
  );

  let { summary, markdown, comparisonSvg } = await generateBundleReport(params.outDir);
  const lifecyclePhase = prep?.phase as "explore" | "refactor" | "ratchet" | undefined;
  if (
    (lifecyclePhase === "explore" || lifecyclePhase === "refactor") &&
    summary.cohorts &&
    summary.cohorts.fallback.hook_tax_regressions.length === 0
  ) {
    summary.verdict = "pass";
  }

  if (params.publish && token && repoEnv && params.sha) {
    const [owner, repo] = repoEnv.split("/") as [string, string];
    const octokit = getOctokit(token);
    const { displayProject, storageProject } = qualifyProjectLane(summary.project.id, lane);
    let chartUrl: string | undefined;
    try {
      const urls = await publishBenchmarkImages({
        octokit,
        owner,
        repo,
        project: storageProject,
        sha: params.sha,
        prNumber: params.prNumber,
        images: [{ name: "comparison", svg: comparisonSvg }],
      });
      chartUrl = urls.comparison;
    } catch (err) {
      diagnostic(
        `[warn] Failed to publish benchmark SVG image (Check Run & PR comment still proceed): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (chartUrl) {
      ({ summary, markdown } = await generateBundleReport(params.outDir, {
        chartUrls: { comparison: chartUrl },
      }));
    }
    if (params.prNumber) {
      await publishPrComment({
        octokit,
        owner,
        repo,
        prNumber: params.prNumber,
        project: displayProject,
        sha: params.sha,
        markdown,
      });
    }
    await publishCheckRun({
      octokit,
      owner,
      repo,
      project: displayProject,
      sha: params.sha,
      conclusion: summary.verdict === "regression" ? "failure" : "success",
      title:
        summary.verdict === "regression"
          ? `${summary.slower} regression alert(s) detected`
          : `${summary.measured} cases verified (${summary.faster} faster, 0 regressions)`,
      summary: markdown,
    });
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    await writeFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, { flag: "a" });
  }
  return { verdict: summary.verdict, slower: summary.slower };
}
