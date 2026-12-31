// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Command, InvalidArgumentError } from "commander";
import { computeCoreCodeDelta, detectTrustedFileChanges, loadPolicy } from "../govkit/index.ts";
import {
  buildRevisionPair,
  catalogSchema,
  loadConfigFile,
  mergeContinuousMain,
  planSchema,
  prepareContinuousMain,
  publishContinuousPr,
  publishToHistoryDir,
  repositoryRoot,
  resolveShardCount,
  runContinuousMainMeasure,
  runContinuousMeasure,
  runTask,
} from "./index.ts";

export function parsePositiveInt(raw: string, label: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new InvalidArgumentError(`${label} must be a positive integer`);
  }
  return n;
}

export function resolveCatalogPath(repoRoot: string, lang?: string): string {
  if (lang) {
    const langSpecific = join(repoRoot, "bench", lang, "catalog.toml");
    if (existsSync(langSpecific)) return langSpecific;
  }
  const shared = join(repoRoot, "bench/catalog.toml");
  if (existsSync(shared)) return shared;
  throw new Error(
    lang
      ? `Cannot locate benchmark catalog for language "${lang}" (tried bench/${lang}/catalog.toml and bench/catalog.toml)`
      : "Cannot locate bench/catalog.toml",
  );
}

export function resolvePlanPath(repoRoot: string, nameOrFile: string): string {
  const candidate = resolve(repoRoot, nameOrFile);
  if (existsSync(candidate)) return candidate;
  const preset = join(repoRoot, "bench/plans", `${nameOrFile}.toml`);
  if (existsSync(preset)) return preset;
  throw new Error(`Cannot locate benchmark plan "${nameOrFile}" (tried ${preset})`);
}

export function registerContinuousCommands(program: Command): void {
  const continuous = program
    .command("continuous")
    .description("Hosted GitHub Actions pipeline stages");

  continuous
    .command("prepare <baseline>")
    .option("--lang <lang>", "language implementation under bench/<lang>/catalog.toml")
    .option("--plan <name>", "plan preset", "continuous")
    .option("--out <dir>", "prepared output directory", "bench/results/prepared")
    .action(async (baseline: string, opts: { lang?: string; plan: string; out: string }) => {
      const verbose = Boolean(program.opts().verbose);
      const root = await repositoryRoot();
      const outDir = resolve(root, opts.out);
      await runTask(outDir, verbose, async () => {
        const catalog = loadConfigFile(resolveCatalogPath(root, opts.lang), catalogSchema);
        const plan = loadConfigFile(resolvePlanPath(root, opts.plan), planSchema);
        const prep = await buildRevisionPair({
          repoRoot: root,
          baselineRef: baseline,
          catalog,
          plan,
          outDir,
          buildCacheRoot: join(root, "target/foundry-ci"),
          requireCleanHead: true,
        });
        if (prep.kind === "no-baseline") {
          return {
            kind: "no-baseline",
            project: catalog.project.id,
            shards: 0,
            matrix: { include: [] },
          };
        }
        const codeDelta = await computeCoreCodeDelta(root, baseline, "HEAD", false, opts.lang);
        const trustedChanges = detectTrustedFileChanges(root, baseline, "HEAD");
        const shardCount = resolveShardCount(prep.cases.length, plan.shards);
        await writeFile(
          join(outDir, "prepared.json"),
          `${JSON.stringify(
            {
              schema: "benchkit.prepared.v1",
              catalog,
              plan,
              cases: prep.cases,
              shardCount,
              builds: prep.builds,
              phase: loadPolicy(root).phase,
              codeDelta,
              trustedChanges,
            },
            null,
            2,
          )}\n`,
        );
        const matrix = {
          include: Array.from({ length: shardCount }, (_, idx) => ({
            shard: `${idx + 1}/${shardCount}`,
            artifact: `paired-shard-${idx + 1}`,
          })),
        };
        return { kind: "ready", project: catalog.project.id, shards: shardCount, matrix };
      });
    });

  registerMainContinuousCommands(continuous, () => Boolean(program.opts().verbose));

  continuous
    .command("measure <preparedDir>")
    .requiredOption("--shard <spec>", "shard index/count")
    .option("--out <dir>", "output shard RunBundle directory", "bench/results/shard")
    .option("--require-aslr-off", "fail if Linux ASLR cannot be disabled")
    .action(
      async (
        preparedDir: string,
        opts: { shard: string; out: string; requireAslrOff?: boolean },
      ) => {
        const verbose = Boolean(program.opts().verbose);
        const root = await repositoryRoot();
        const outDir = resolve(root, opts.out);
        await runTask(outDir, verbose, () =>
          runContinuousMeasure({
            preparedDir: resolve(root, preparedDir),
            shardSpec: opts.shard,
            outDir,
            requireAslrOff: Boolean(opts.requireAslrOff),
          }),
        );
      },
    );

  continuous
    .command("publish-pr")
    .option("--prepared <dir>", "prepared-revisions artifact directory")
    .option("--shards <dir>", "downloaded shards directory")
    .option("--inconclusive", "record an incomplete preparation or measurement")
    .option("--no-baseline", "publish neutral check run when merge-base had no baseline")
    .option("--project <id>", "project ID for neutral check run")
    .requiredOption("--out <dir>", "merged output bundle directory")
    .option("--pr <number>", "PR number")
    .option("--sha <sha>", "PR head SHA")
    .option("--publish", "publish GitHub Check Run, images, and PR comment")
    .action(
      async (opts: {
        prepared?: string;
        shards?: string;
        baseline?: boolean;
        inconclusive?: boolean;
        project?: string;
        out: string;
        pr?: string;
        sha?: string;
        publish?: boolean;
      }) => {
        const res = await publishContinuousPr({
          preparedDir: opts.prepared ? resolve(opts.prepared) : undefined,
          shardsDir: opts.shards ? resolve(opts.shards) : undefined,
          noBaseline: opts.baseline === false,
          inconclusive: opts.inconclusive,
          projectFallback: opts.project,
          outDir: resolve(opts.out),
          prNumber: opts.pr?.trim() ? parsePositiveInt(opts.pr.trim(), "--pr") : undefined,
          sha: opts.sha,
          publish: Boolean(opts.publish),
        });
        console.log(JSON.stringify(res));
        if (res.verdict === "regression") process.exitCode = 1;
      },
    );

  continuous
    .command("publish-history <bundleDir> <historyDir>")
    .action(async (bundleDir: string, historyDir: string) => {
      console.log(
        JSON.stringify(await publishToHistoryDir(resolve(bundleDir), resolve(historyDir))),
      );
    });
}

function registerMainContinuousCommands(continuous: Command, verbose: () => boolean): void {
  continuous
    .command("prepare-main")
    .requiredOption("--plan <name>", "plan preset")
    .option("--lang <lang>", "language implementation")
    .requiredOption("--blocks <n>", "shuffled A/A block count")
    .requiredOption("--out <dir>", "prepared output directory")
    .action(async (opts: { plan: string; lang?: string; blocks: string; out: string }) => {
      const root = await repositoryRoot();
      const outDir = resolve(root, opts.out);
      await runTask(outDir, verbose(), async () => {
        const catalog = loadConfigFile(resolveCatalogPath(root, opts.lang), catalogSchema);
        const plan = loadConfigFile(resolvePlanPath(root, opts.plan), planSchema);
        const blocks = Number(opts.blocks);
        if (!Number.isSafeInteger(blocks) || blocks < 1)
          throw new Error("--blocks must be positive");
        const codeDelta = await computeCoreCodeDelta(root, "HEAD", undefined, true, opts.lang);
        return prepareContinuousMain({
          repoRoot: root,
          catalog,
          plan,
          outDir,
          blocks,
          buildCacheRoot: join(root, "target/foundry-ci-main"),
          codeDelta,
          phase: loadPolicy(root).phase,
        });
      });
    });

  continuous
    .command("measure-main <preparedDir>")
    .requiredOption("--shard <spec>", "shard index/count")
    .requiredOption("--out <dir>", "output shard RunBundle directory")
    .option("--require-aslr-off", "fail if Linux ASLR cannot be disabled")
    .action(
      async (
        preparedDir: string,
        opts: { shard: string; out: string; requireAslrOff?: boolean },
      ) => {
        const root = await repositoryRoot();
        const outDir = resolve(root, opts.out);
        await runTask(outDir, verbose(), () =>
          runContinuousMainMeasure({
            preparedDir: resolve(root, preparedDir),
            outDir,
            shardSpec: opts.shard,
            requireAslrOff: Boolean(opts.requireAslrOff),
          }),
        );
      },
    );

  continuous
    .command("merge-main")
    .requiredOption("--prepared <dir>", "prepared-main artifact directory")
    .requiredOption("--shards <dir>", "downloaded shard directories")
    .requiredOption("--out <dir>", "merged output bundle directory")
    .option("--shard-prefix <prefix>", "required artifact directory prefix")
    .action(
      async (opts: { prepared: string; shards: string; out: string; shardPrefix?: string }) => {
        const root = await repositoryRoot();
        const outDir = resolve(root, opts.out);
        await runTask(outDir, verbose(), () =>
          mergeContinuousMain({
            preparedDir: resolve(root, opts.prepared),
            shardsDir: resolve(root, opts.shards),
            outDir,
            shardPrefix: opts.shardPrefix,
          }),
        );
      },
    );
}
