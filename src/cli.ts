#!/usr/bin/env bun
// SPDX-License-Identifier: BSD-2-Clause

import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command, InvalidArgumentError } from "commander";
import {
  parsePositiveInt,
  registerContinuousCommands,
  resolveCatalogPath,
  resolvePlanPath,
} from "./benchkit/continuous-cli.ts";
import {
  buildRevisionPair,
  buildWorkerExecutable,
  catalogSchema,
  createBuildProvenance,
  generateBundleReport,
  isGitDirty,
  loadConfigFile,
  planSchema,
  queryWorkerInventory,
  readGitHubStatus,
  repositoryRoot,
  resolveCommitMeta,
  resultDirectory,
  runPairedRevisions,
  runPeerBlocks,
  runTask,
  selectPlanCases,
} from "./benchkit/index.ts";
import { type ScaffoldLang, scaffoldRepository } from "./bootstrap/scaffold.ts";
import {
  checkDcoCommits,
  checkPolicyMonotonicity,
  checkPrTitle,
  checkRepositoryGovernance,
  checkRepositoryWorkflowPins,
  computeCoreCodeDelta,
  detectTrustedFileChanges,
  formatCodeDeltaTable,
  loadPolicy,
} from "./govkit/index.ts";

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
    .option("--base <ref>", "enforce base-authority monotonic policy comparison against <ref>")
    .option(
      "--head <ref>",
      "optional head git ref for monotonic comparison (default: working tree)",
    )
    .option("--workflow-pins", "verify workflow/action SHA pins and Foundry consumer versions")
    .action(
      async (opts: { cwd?: string; base?: string; head?: string; workflowPins?: boolean }) => {
        const root = opts.cwd ? resolve(opts.cwd) : await repositoryRoot();
        const report = await checkRepositoryGovernance(root);
        const diagnostics = [...report.diagnostics];
        const policy = loadPolicy(root);
        if (opts.workflowPins || policy.pins.workflow_sha) {
          diagnostics.push(
            ...(await checkRepositoryWorkflowPins(root, {
              requireAllSha: policy.pins.workflow_sha,
            })),
          );
        }
        if (opts.base) {
          const mono = await checkPolicyMonotonicity(root, opts.base, opts.head);
          for (const v of mono.violations) {
            diagnostics.push(
              `policy.toml:1:1 [monotonic-policy:${v.kind}] ${v.rule}: ${v.message}`,
            );
          }
        }
        const merged = { ...report, ok: diagnostics.length === 0, diagnostics };
        console.log(JSON.stringify(merged));
        if (!merged.ok) {
          for (const d of merged.diagnostics) console.error(d);
          process.exitCode = 1;
        }
      },
    );

  program
    .command("code [baseline]")
    .description("Compute statement-normalized AST core production SLOC delta")
    .option("--current <ref>", "compare against a git commit instead of working tree")
    .option("--lang <lang>", "scope Core SLOC to one language implementation in policy.toml")
    .option("--text", "print Markdown table instead of JSON")
    .option("--cwd <dir>", "repository root directory")
    .action(
      async (
        baseline: string | undefined,
        opts: { current?: string; lang?: string; text?: boolean; cwd?: string },
      ) => {
        const root = opts.cwd ? resolve(opts.cwd) : await repositoryRoot();
        const baseLabel = baseline ?? "HEAD";
        const delta = await computeCoreCodeDelta(
          root,
          baseLabel,
          opts.current,
          !baseline,
          opts.lang,
        );
        if (opts.text) {
          console.log(
            formatCodeDeltaTable(delta, {
              baseline: baseLabel,
              current: opts.current ?? "Working tree",
            }),
          );
        } else {
          console.log(JSON.stringify(delta));
        }
      },
    );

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
    .option("--lang <lang>", "language catalog under bench/<lang>/catalog.toml")
    .option("--filter <regex>", "filter case IDs by regular expression")
    .action(async (preset: string | undefined, opts: { lang?: string; filter?: string }) => {
      const root = await repositoryRoot();
      const catalog = loadConfigFile(resolveCatalogPath(root, opts.lang), catalogSchema);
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
    .option("--lang <lang>", "language implementation under bench/<lang>/catalog.toml")
    .option("--plan <name>", "plan preset or path", "local")
    .option("--pairs <n>", "override paired sample count")
    .option("--filter <regex>", "filter case IDs by regex")
    .option("--cpu <list>", "CPU affinity list")
    .option("--out <dir>", "output RunBundle v1 directory")
    .action(
      async (
        revision: string | undefined,
        opts: {
          lang?: string;
          plan: string;
          pairs?: string;
          filter?: string;
          cpu?: string;
          out?: string;
        },
      ) => {
        const verbose = Boolean(program.opts().verbose);
        const root = await repositoryRoot();
        const outDir = resultDirectory(root, opts.out);
        await runTask(outDir, verbose, async () => {
          const baselineRef = revision ?? "HEAD";
          const catalog = loadConfigFile(resolveCatalogPath(root, opts.lang), catalogSchema);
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
          const codeDelta = await computeCoreCodeDelta(
            root,
            baselineRef,
            undefined,
            false,
            opts.lang,
          );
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
          const { summary } = await generateBundleReport(outDir, { phase: loadPolicy(root).phase });
          return {
            verdict: summary.verdict,
            measured: summary.measured,
            faster: summary.faster,
            slower: summary.slower,
            withinNoise: summary.withinNoise,
            geomeanTimeRatio: summary.geomeanTimeRatio,
            geomeanSpeedup: summary.geomeanSpeedup,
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
    .option("--lang <lang>", "language implementation under bench/<lang>/catalog.toml")
    .option("--plan <name>", "plan preset or path", "local")
    .option("--blocks <n>", "override block count (3 or 9)")
    .option("--filter <regex>", "filter case IDs by regex")
    .option("--cpu <list>", "CPU affinity list")
    .option("--out <dir>", "output RunBundle v1 directory")
    .action(
      async (opts: {
        lang?: string;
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
          const catalog = loadConfigFile(resolveCatalogPath(root, opts.lang), catalogSchema);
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
          const codeDelta = await computeCoreCodeDelta(root, "HEAD", undefined, true, opts.lang);

          await runPeerBlocks({
            outDir,
            catalog,
            plan,
            cases,
            workerPath: workerBin,
            build: await createBuildProvenance({
              commit: headMeta.sha,
              commit_time: headMeta.time,
              dirty,
              sourceSha256: built.sourceSha256,
              binaryPath: built.binaryPath,
              abi_lane: catalog.build.abi_lane,
              compiler: inv.info.compiler,
              flags: inv.info.flags,
              isa: inv.info.isa,
            }),
            blocksCount,
            cpu: opts.cpu,
            codeDelta,
          });
          const { summary } = await generateBundleReport(outDir, { phase: loadPolicy(root).phase });
          return {
            uarch: summary.uarch,
            measured: summary.measured,
            faster: summary.faster,
            slower: summary.slower,
            withinNoise: summary.withinNoise,
            inconclusive: summary.inconclusive,
            geomeanTimeRatio: summary.geomeanTimeRatio,
            geomeanSpeedup: summary.geomeanSpeedup,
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
    .option("--cwd <dir>", "repository root directory")
    .action(async (bundleDir: string, opts: { cwd?: string }) => {
      const target = resolve(bundleDir);
      const root = opts.cwd ? resolve(opts.cwd) : await repositoryRoot().catch(() => undefined);
      const phase = root ? loadPolicy(root).phase : "ratchet";
      const { summary } = await generateBundleReport(target, { phase });
      console.log(
        JSON.stringify({
          out: target,
          verdict: summary.verdict,
          measured: summary.measured,
          focus: summary.focus,
        }),
      );
    });

  registerContinuousCommands(program);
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
    .option("--foundry-ref <sha>", "40-character Foundry commit for the package, workflows and CLI")
    .action(
      async (opts: {
        lang: ScaffoldLang;
        name: string;
        dir?: string;
        owner: string;
        foundryRef?: string;
      }) => {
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
              foundryRef: opts.foundryRef,
            }),
          ),
        );
      },
    );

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
