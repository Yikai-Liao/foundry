// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Command, InvalidArgumentError } from "commander";
import {
  buildRevisionPair,
  catalogSchema,
  loadConfigFile,
  planSchema,
  publishContinuousPr,
  publishToHistoryDir,
  repositoryRoot,
  runContinuousMeasure,
  runTask,
} from "./benchkit/index.ts";
import { computeCoreCodeDelta, detectTrustedFileChanges } from "./govkit/index.ts";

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
        const shardCount = Math.min(prep.cases.length, plan.shards ?? 2);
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
