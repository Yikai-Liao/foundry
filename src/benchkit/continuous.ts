// SPDX-License-Identifier: BSD-2-Clause

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getOctokit } from "@actions/github";
import { discoverShardBundles, mergeShardBundles, readRunBundle } from "./bundle.ts";
import {
  type OctokitClient,
  publishBenchmarkImages,
  publishCheckRun,
  publishPrComment,
  qualifyProjectLane,
} from "./github.ts";
import { diagnostic } from "./process.ts";
import { generateBundleReport } from "./report.ts";
import { queryWorkerInventory, runPairedRevisions, runPeerBlocks } from "./runner.ts";
import {
  type BuildProvenance,
  type Catalog,
  catalogSchema,
  type Plan,
  planSchema,
  preparedMainSchema,
  type RunManifest,
  resolveShardCount,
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

export async function prepareContinuousMain(params: {
  repoRoot: string;
  catalog: Catalog;
  plan: Plan;
  outDir: string;
  blocks: number;
  filterRegex?: string;
  buildCacheRoot: string;
  codeDelta?: RunManifest["code_delta"];
  phase: "explore" | "refactor" | "ratchet";
}): Promise<{
  kind: "ready" | "empty";
  project: string;
  shards: number;
  matrix: { include: { shard: string; artifact: string }[] };
}> {
  const workerPath = join(params.outDir, "bin/current/worker");
  const built = await buildWorkerExecutable(
    params.repoRoot,
    params.catalog,
    params.buildCacheRoot,
    workerPath,
  );
  const inventory = await queryWorkerInventory(workerPath, params.catalog.build.worker_args);
  const cases = selectPlanCases(inventory.cases, params.plan, params.filterRegex);
  const shardCount = resolveShardCount(cases.length, params.plan.shards);
  if (!cases.length) {
    await Promise.all([
      rm(join(params.outDir, "prepared-main.json"), { force: true }),
      rm(join(params.outDir, "bin"), { recursive: true, force: true }),
      rm(join(params.outDir, "bin.tar"), { force: true }),
    ]);
    return {
      kind: "empty",
      project: params.catalog.project.id,
      shards: 0,
      matrix: { include: [] },
    };
  }
  const head = await resolveCommitMeta(params.repoRoot, "HEAD", true);
  const dirty = await isGitDirty(params.repoRoot);
  const build = createBuildProvenance({
    commit: head.sha,
    commit_time: head.time,
    dirty,
    sourceSha256: built.sourceSha256,
    binarySha256: built.binarySha256,
    compiler: inventory.info.compiler,
    flags: inventory.info.flags,
    isa: inventory.info.isa,
  });
  await writeFile(
    join(params.outDir, "prepared-main.json"),
    `${JSON.stringify(
      {
        schema: "benchkit.prepared-main.v1",
        catalog: params.catalog,
        project: params.catalog.project,
        plan: params.plan,
        cases,
        shardCount,
        blocks: params.blocks,
        phase: params.phase,
        build,
        codeDelta: params.codeDelta,
      },
      null,
      2,
    )}\n`,
  );
  return {
    kind: "ready",
    project: params.catalog.project.id,
    shards: shardCount,
    matrix: {
      include: Array.from({ length: shardCount }, (_, i) => ({
        shard: `${i + 1}/${shardCount}`,
        artifact: `main-shard-${i + 1}`,
      })),
    },
  };
}

export async function runContinuousMainMeasure(params: {
  preparedDir: string;
  shardSpec: string;
  outDir: string;
  requireAslrOff?: boolean;
}): Promise<{ shard: string; measured: number }> {
  const prep = preparedMainSchema.parse(
    JSON.parse(await readFile(join(params.preparedDir, "prepared-main.json"), "utf8")),
  );
  const [index, count] = params.shardSpec.split("/").map(Number);
  const catalog = catalogSchema.parse(prep.catalog);
  const plan = planSchema.parse(prep.plan);
  const allCases = prep.cases as WorkerCaseDescriptor[];
  if (count !== prep.shardCount) throw new Error("Shard count does not match prepared-main.json");
  const subset = shardCases(allCases, index, count);
  const workerPath = join(params.outDir, "bin/current/worker");
  await mkdir(join(params.outDir, "bin/current"), { recursive: true });
  await cp(join(params.preparedDir, "bin/current"), join(params.outDir, "bin/current"), {
    recursive: true,
  });
  await chmod(workerPath, 0o755);
  const actualSha = createHash("sha256")
    .update(await readFile(workerPath))
    .digest("hex");
  if (actualSha !== prep.build.binary_sha256) {
    throw new Error(
      "Prepared worker binary SHA-256 mismatch: expected " +
        prep.build.binary_sha256 +
        ", got " +
        actualSha,
    );
  }
  const manifest = await runPeerBlocks({
    outDir: params.outDir,
    catalog,
    plan,
    cases: subset,
    workerPath,
    build: prep.build,
    blocksCount: prep.blocks,
    requireAslrOff: params.requireAslrOff,
    codeDelta: prep.codeDelta as RunManifest["code_delta"],
    shard: { index, count, all_cases: allCases.map((c) => c.id) },
  });
  return { shard: params.shardSpec, measured: manifest.cases.length };
}

export async function mergeContinuousMain(params: {
  preparedDir: string;
  shardsDir: string;
  outDir: string;
  shardPrefix?: string;
}): Promise<{ measured: number; verdict: string }> {
  const prep = preparedMainSchema.parse(
    JSON.parse(await readFile(join(params.preparedDir, "prepared-main.json"), "utf8")),
  );
  const direct = await readdir(params.shardsDir, { withFileTypes: true });
  const shardDirs = direct
    .filter(
      (e) => e.isDirectory() && (!params.shardPrefix || e.name.startsWith(params.shardPrefix)),
    )
    .map((e) => join(params.shardsDir, e.name))
    .filter((d) => existsSync(join(d, "manifest.json")))
    .sort();
  if (
    !params.shardPrefix &&
    !shardDirs.length &&
    existsSync(join(params.shardsDir, "manifest.json"))
  )
    shardDirs.push(params.shardsDir);
  const expectedCases = prep.cases.map((c: WorkerCaseDescriptor) => c.id);
  const expectedByIndex = new Set<number>();
  for (const dir of shardDirs) {
    const { manifest } = await readRunBundle(dir);
    if (manifest.mode !== "peer-blocks") {
      throw new Error(`Shard ${dir} has invalid mode ${manifest.mode}`);
    }
    if (manifest.project.id !== prep.project.id) {
      throw new Error(`Shard ${dir} project does not match prepared-main.json`);
    }
    if (manifest.plan.name !== prep.plan.name || manifest.plan.pairs_or_blocks !== prep.blocks) {
      throw new Error(`Shard ${dir} plan or block count does not match prepared-main.json`);
    }
    if (
      !manifest.shard ||
      manifest.shard.count !== prep.shardCount ||
      manifest.shard.index < 1 ||
      manifest.shard.index > prep.shardCount
    ) {
      throw new Error(`Shard ${dir} has invalid shard index/count`);
    }
    if (expectedByIndex.has(manifest.shard.index))
      throw new Error(`Duplicate shard index ${manifest.shard.index}`);
    if (JSON.stringify(manifest.shard.all_cases) !== JSON.stringify(expectedCases)) {
      throw new Error(`Shard ${dir} all_cases does not match prepared-main.json`);
    }
    if (manifest.builds.current?.binary_sha256 !== prep.build.binary_sha256) {
      throw new Error(`Shard ${dir} binary provenance does not match prepared-main.json`);
    }
    const expected = shardCases(prep.cases, manifest.shard.index, prep.shardCount).map((c) => c.id);
    if (JSON.stringify(manifest.cases.map((c) => c.id)) !== JSON.stringify(expected)) {
      throw new Error(`Shard ${dir} cases do not match deterministic shard assignment`);
    }
    expectedByIndex.add(manifest.shard.index);
  }
  for (let index = 1; index <= prep.shardCount; index++) {
    if (!expectedByIndex.has(index)) throw new Error(`Missing shard index ${index}`);
  }
  await mergeShardBundles(shardDirs, params.outDir, {
    shardCount: prep.shardCount,
    caseIds: expectedCases,
    builds: { current: prep.build },
  });
  const report = await generateBundleReport(params.outDir, { phase: prep.phase });
  return { measured: report.summary.measured, verdict: report.summary.verdict };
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
  octokit?: OctokitClient;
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

  const phase = prep?.phase as "explore" | "refactor" | "ratchet" | undefined;
  let { summary, markdown, comparisonSvg } = await generateBundleReport(params.outDir, { phase });

  if (params.publish && token && repoEnv && params.sha) {
    const [owner, repo] = repoEnv.split("/") as [string, string];
    const octokit = params.octokit ?? getOctokit(token);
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
        phase,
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
          : `${summary.measured} cases evaluated (${summary.faster} faster, ${summary.slower} slower, lifecycle gate passed)`,
      summary: markdown,
    });
  }

  if (process.env.GITHUB_STEP_SUMMARY) {
    await writeFile(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`, { flag: "a" });
  }
  return { verdict: summary.verdict, slower: summary.slower };
}
