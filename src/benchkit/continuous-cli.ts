// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Command } from "commander";
import { computeCoreCodeDelta, loadPolicy } from "../govkit/index.ts";
import {
  catalogSchema,
  loadConfigFile,
  mergeContinuousMain,
  planSchema,
  prepareContinuousMain,
  repositoryRoot,
  runContinuousMainMeasure,
  runTask,
} from "./index.ts";

function catalogPath(root: string, lang?: string): string {
  const specific = lang ? join(root, "bench", lang, "catalog.toml") : "";
  const shared = join(root, "bench/catalog.toml");
  if (specific && existsSync(specific)) return specific;
  if (existsSync(shared)) return shared;
  throw new Error("Cannot locate benchmark catalog");
}

function planPath(root: string, name: string): string {
  const direct = resolve(root, name);
  const preset = join(root, "bench/plans", `${name}.toml`);
  if (existsSync(direct)) return direct;
  if (existsSync(preset)) return preset;
  throw new Error(`Cannot locate benchmark plan "${name}"`);
}

export function registerMainContinuousCommands(continuous: Command, verbose: () => boolean): void {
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
        const catalog = loadConfigFile(catalogPath(root, opts.lang), catalogSchema);
        const plan = loadConfigFile(planPath(root, opts.plan), planSchema);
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
