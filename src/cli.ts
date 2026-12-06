#!/usr/bin/env bun
// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command, InvalidArgumentError } from "commander";
import {
  buildRevisionPair,
  buildWorkerExecutable,
  catalogSchema,
  createBuildProvenance,
  generateBundleReport,
  isGitDirty,
  loadConfigFile,
  planSchema,
  publishContinuousPr,
  publishToHistoryDir,
  queryWorkerInventory,
  readGitHubStatus,
  repositoryRoot,
  resolveCommitMeta,
  resultDirectory,
  runContinuousMeasure,
  runPairedRevisions,
  runPeerBlocks,
  runTask,
  selectPlanCases,
} from "./benchkit/index.ts";
import { type ScaffoldLang, scaffoldRepository } from "./bootstrap/scaffold.ts";
import {
  checkDcoCommits,
  checkPrTitle,
  checkRepositoryGovernance,
  computeCoreCodeDelta,
  detectTrustedFileChanges,
} from "./govkit/index.ts";

function parsePositiveInt(raw: string, label: string): number {
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new InvalidArgumentError(`${label} must be a positive integer`);
  }
  return n;
}

function resolvePlanPath(repoRoot: string, nameOrFile: string): string {
  const candidate = resolve(repoRoot, nameOrFile);
  if (existsSync(candidate)) return candidate;
  const preset = join(repoRoot, "bench/plans", `${nameOrFile}.toml`);
  if (existsSync(preset)) return preset;
  throw new Error(`Cannot locate benchmark plan "${nameOrFile}" (tried ${preset})`);
}

export function createProgram(): Command {
  const program = new Command()
    .name("foundry")
    .description(
      "Unified benchmark engine (benchkit), AI-native governance (govkit), and scaffolder",
    )
    .option("--verbose", "stream subprocess diagnostics instead of redirecting to <out>.log")
    .exitOverride();

  program
    .command("check")
    .description("Run govkit AST boundaries, lint-suppression, SPDX, pin-sync & symlink checks")
    .option("--cwd <dir>", "repository root directory")
    .action(async (opts: { cwd?: string }) => {
      const root = opts.cwd ? resolve(opts.cwd) : await repositoryRoot();
      const report = await checkRepositoryGovernance(root);
      console.log(JSON.stringify(report));
      if (!report.ok) {
        for (const d of report.diagnostics) console.error(d);
        process.exitCode = 1;
      }
    });

  program
    .command("code [baseline]")
    .description("Compute AST comment/test-stripped core production LOC delta")
    .option("--current <ref>", "compare against a git commit instead of working tree")
    .option("--cwd <dir>", "repository root directory")
    .action(async (baseline: string | undefined, opts: { current?: string; cwd?: string }) => {
      const root = opts.cwd ? resolve(opts.cwd) : await repositoryRoot();
      const delta = await computeCoreCodeDelta(root, baseline ?? "HEAD", opts.current, !baseline);
      console.log(JSON.stringify(delta));
    });

  program
    .command("title <prTitle>")
    .description("Validate Conventional Commits PR title format")
    .action((prTitle: string) => {
      const err = checkPrTitle(prTitle);
      if (err) {
        console.error(JSON.stringify({ ok: false, error: err }));
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify({ ok: true, title: prTitle }));
      }
    });

  program
    .command("dco <baseRef> [headRef]")
    .description("Verify every commit in base..head carries an author-matching Signed-off-by line")
    .action(async (baseRef: string, headRef?: string) => {
      const root = await repositoryRoot();
      const missing = checkDcoCommits(root, baseRef, headRef ?? "HEAD");
      console.log(JSON.stringify({ ok: missing.length === 0, missing }));
      if (missing.length > 0) process.exitCode = 1;
    });

  program
    .command("plan [preset]")
    .description("Resolve and preview benchmark catalog + plan selection")
    .option("--filter <regex>", "filter case IDs by regular expression")
    .action(async (preset: string | undefined, opts: { filter?: string }) => {
      const root = await repositoryRoot();
      const catalog = loadConfigFile(join(root, "bench/catalog.toml"), catalogSchema);
      const plan = loadConfigFile(resolvePlanPath(root, preset ?? "local"), planSchema);
      const workerBin = join(root, "target/foundry-build/bin/current/worker");
      await buildWorkerExecutable(
        root,
        catalog,
        join(root, "target/foundry-build/current"),
        workerBin,
      );
      const inv = await queryWorkerInventory(workerBin, catalog.build.worker_args);
      const selected = selectPlanCases(inv.cases, plan, opts.filter);
      console.log(
        JSON.stringify({
          project: catalog.project.id,
          plan: plan.name,
          compiler: inv.info.compiler,
          isa: inv.info.isa,
          count: selected.length,
          cases: selected.map((c) => c.id),
        }),
      );
    });

  const compare = program
    .command("compare")
    .description("Run paired A/B revision comparisons or shuffled A/A 3rd-party peer benchmarks");

  compare
    .command("commit [revision]")
    .description("Compare working tree against a git revision using lockstep AB/BA pairs")
    .option("--plan <name>", "plan preset or path", "local")
    .option("--pairs <n>", "override paired sample count")
    .option("--filter <regex>", "filter case IDs by regex")
    .option("--cpu <list>", "CPU affinity list")
    .option("--out <dir>", "output RunBundle v1 directory")
    .action(
      async (
        revision: string | undefined,
        opts: { plan: string; pairs?: string; filter?: string; cpu?: string; out?: string },
      ) => {
        const verbose = Boolean(program.opts().verbose);
        const root = await repositoryRoot();
        const outDir = resultDirectory(root, opts.out);
        await runTask(outDir, verbose, async () => {
          const baselineRef = revision ?? "HEAD";
          const catalog = loadConfigFile(join(root, "bench/catalog.toml"), catalogSchema);
          const plan = loadConfigFile(resolvePlanPath(root, opts.plan), planSchema);
          if (opts.pairs) plan.pairs = parsePositiveInt(opts.pairs, "--pairs");

          const prep = await buildRevisionPair({
            repoRoot: root,
            baselineRef,
            catalog,
            plan,
            outDir,
            buildCacheRoot: join(root, "target/foundry-build"),
            filterRegex: opts.filter,
          });
          if (prep.kind === "no-baseline") {
            throw new Error(`No comparable baseline cases at "${baselineRef}"`);
          }
          const codeDelta = await computeCoreCodeDelta(root, baselineRef);
          const trustedChanges = detectTrustedFileChanges(root, baselineRef);

          await runPairedRevisions({
            outDir,
            catalog,
            plan,
            cases: prep.cases,
            baselineWorkerPath: prep.baseWorker,
            currentWorkerPath: prep.currWorker,
            builds: prep.builds,
            cpu: opts.cpu,
            codeDelta,
            trustedChanges,
          });
          const { summary } = await generateBundleReport(outDir);
          return {
            verdict: summary.verdict,
            measured: summary.measured,
            faster: summary.faster,
            slower: summary.slower,
            withinNoise: summary.withinNoise,
            geomeanRatio: Number(summary.geomeanRatio.toFixed(4)),
            coreLoc: codeDelta.current_loc,
            codeNetLoc: codeDelta.net,
            coreSubsystems: codeDelta.subsystems,
            focus: summary.focus,
          };
        });
      },
    );

  compare
    .command("peers")
    .description(
      "Run shuffled A/A-controlled benchmark blocks against 3rd-party reference baselines",
    )
    .option("--plan <name>", "plan preset or path", "local")
    .option("--blocks <n>", "override block count (3 or 9)")
    .option("--filter <regex>", "filter case IDs by regex")
    .option("--cpu <list>", "CPU affinity list")
    .option("--out <dir>", "output RunBundle v1 directory")
    .action(
      async (opts: {
        plan: string;
        blocks?: string;
        filter?: string;
        cpu?: string;
        out?: string;
      }) => {
        const verbose = Boolean(program.opts().verbose);
        const root = await repositoryRoot();
        const outDir = resultDirectory(root, opts.out);
        await runTask(outDir, verbose, async () => {
          const catalog = loadConfigFile(join(root, "bench/catalog.toml"), catalogSchema);
          const plan = loadConfigFile(resolvePlanPath(root, opts.plan), planSchema);
          const blocksCount = opts.blocks ? parsePositiveInt(opts.blocks, "--blocks") : undefined;
          const workerBin = join(outDir, "bin/current/worker");
          const built = await buildWorkerExecutable(
            root,
            catalog,
            join(root, "target/foundry-build/peers"),
            workerBin,
          );
          const inv = await queryWorkerInventory(workerBin, catalog.build.worker_args);
          const cases = selectPlanCases(inv.cases, plan, opts.filter);
          if (!cases.length) throw new Error("No benchmark cases matched plan selection");

          const headMeta = await resolveCommitMeta(root, "HEAD", true);
          const dirty = await isGitDirty(root);
          const codeDelta = await computeCoreCodeDelta(root, "HEAD", undefined, true);

          await runPeerBlocks({
            outDir,
            catalog,
            plan,
            cases,
            workerPath: workerBin,
            build: createBuildProvenance({
              commit: headMeta.sha,
              commit_time: headMeta.time,
              dirty,
              sourceSha256: built.sourceSha256,
              binarySha256: built.binarySha256,
              compiler: inv.info.compiler,
              flags: inv.info.flags,
              isa: inv.info.isa,
            }),
            blocksCount,
            cpu: opts.cpu,
            codeDelta,
          });
          const { summary } = await generateBundleReport(outDir);
          return {
            uarch: summary.uarch,
            measured: summary.measured,
            geomeanSpeedupVsRef: Number((1 / summary.geomeanRatio).toFixed(3)),
            coreLoc: codeDelta.current_loc,
            coreSubsystems: codeDelta.subsystems,
            focus: summary.focus,
          };
        });
      },
    );

  program
    .command("report <bundleDir>")
    .description(
      "Regenerate summary.json, report.md, and SVG charts offline without running binaries",
    )
    .action(async (bundleDir: string) => {
      const target = resolve(bundleDir);
      const { summary } = await generateBundleReport(target);
      console.log(
        JSON.stringify({
          out: target,
          verdict: summary.verdict,
          measured: summary.measured,
          focus: summary.focus,
        }),
      );
    });

  const continuous = program
    .command("continuous")
    .description("Hosted GitHub Actions pipeline stages");

  continuous
    .command("prepare <baseline>")
    .option("--plan <name>", "plan preset", "continuous")
    .option("--out <dir>", "prepared output directory", "bench/results/prepared")
    .action(async (baseline: string, opts: { plan: string; out: string }) => {
      const verbose = Boolean(program.opts().verbose);
      const root = await repositoryRoot();
      const outDir = resolve(root, opts.out);
      await runTask(outDir, verbose, async () => {
        const catalog = loadConfigFile(join(root, "bench/catalog.toml"), catalogSchema);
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
        const codeDelta = await computeCoreCodeDelta(root, baseline, "HEAD");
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

  program
    .command("status [ref]")
    .option("--pr <number>", "inspect pull request head")
    .option("--details", "include full summaries and URLs")
    .action(async (ref: string | undefined, opts: { pr?: string; details?: boolean }) => {
      const root = await repositoryRoot();
      console.log(
        JSON.stringify(
          await readGitHubStatus(
            root,
            opts.pr ? { pr: opts.pr } : { ref: ref ?? "main" },
            Boolean(opts.details),
          ),
        ),
      );
    });

  program
    .command("bootstrap")
    .requiredOption("--lang <lang>", "language stack: cpp | rust | go | py-cpp")
    .requiredOption("--name <name>", "repository / library name")
    .option("--dir <path>", "target directory (defaults to ./<name>)")
    .option("--owner <githubUser>", "GitHub owner/org", "Yikai-Liao")
    .action(async (opts: { lang: ScaffoldLang; name: string; dir?: string; owner: string }) => {
      if (!["cpp", "rust", "go", "py-cpp"].includes(opts.lang)) {
        throw new InvalidArgumentError(`Unsupported --lang "${opts.lang}"`);
      }
      console.log(
        JSON.stringify(
          await scaffoldRepository({
            name: opts.name,
            lang: opts.lang,
            targetDir: resolve(opts.dir ?? opts.name),
            owner: opts.owner,
          }),
        ),
      );
    });

  return program;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  createProgram()
    .parseAsync()
    .catch((error: unknown) => {
      if (
        error instanceof Error &&
        "code" in error &&
        ["commander.helpDisplayed", "commander.help"].includes(String(error.code))
      ) {
        return;
      }
      console.error(
        JSON.stringify({ error: error instanceof Error ? error.message : String(error) }),
      );
      process.exitCode = 1;
    });
}
