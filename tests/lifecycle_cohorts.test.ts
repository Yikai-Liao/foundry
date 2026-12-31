// SPDX-License-Identifier: BSD-2-Clause

import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { deriveCohorts, deriveCohortsFromSummary } from "../src/benchkit/cohorts.ts";
import {
  evaluateContinuousPr,
  publishContinuousPr,
  publishVerdict,
} from "../src/benchkit/continuous.ts";
import type { OctokitClient } from "../src/benchkit/github.ts";
import { generateBundleReport } from "../src/benchkit/report.ts";
import { cohortSummarySchema, manifestSchema } from "../src/benchkit/schema.ts";
import { checkRepositoryGovernance } from "../src/govkit/check.ts";
import { computeCoreCodeDelta } from "../src/govkit/loc.ts";
import { policySchema } from "../src/govkit/policy.ts";

const cli = resolve("src/cli.ts");
type Phase = "explore" | "refactor" | "ratchet";

async function withDirectory(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "foundry-lifecycle-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function put(root: string, path: string, source: string): Promise<void> {
  await mkdir(join(root, path, ".."), { recursive: true });
  await writeFile(join(root, path), source);
}

async function repository(root: string, policy: string, files: Record<string, string>) {
  await put(root, "policy.toml", `schema = 1\n${policy}\n[symlinks]\n`);
  for (const [path, source] of Object.entries(files)) await put(root, path, source);
  const git = (args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
  git(["init", "-q"]);
  git(["config", "user.name", "Lifecycle Tester"]);
  git(["config", "user.email", "lifecycle@example.com"]);
  git(["add", "-A"]);
  git(["commit", "-qm", "test: baseline"]);
}

describe("lifecycle policy phases", () => {
  it("defaults omitted phase to ratchet and accepts every lifecycle phase", () => {
    assert.equal(policySchema.parse({ schema: 1 }).phase, "ratchet");
    for (const phase of ["explore", "refactor", "ratchet"] as const) {
      assert.equal(policySchema.parse({ schema: 1, phase }).phase, phase);
    }
  });

  for (const phase of ["explore", "refactor", "ratchet", undefined] as const) {
    it(`keeps max_loc ${phase ?? "omitted phase"} semantics through the CLI`, async () => {
      await withDirectory(async (root) => {
        await repository(
          root,
          `${phase ? `phase = "${phase}"\n` : ""}
[code]
core = ["src/**"]
exclude = ["excluded.ts"]
[[max_loc]]
name = "module-budget"
files = ["src/**"]
max_lines = 1
reason = "Small fixture budget"
`,
          {
            "src/core.ts": "export const first = 1;\nexport const second = 2;\n",
            "outside.ts": "export const outside = 1;\nexport const extra = 2;\n",
            "excluded.ts": "export const ignored = 1;\n",
          },
        );
        const report = await checkRepositoryGovernance(root);
        const advisory = phase === "explore" || phase === "refactor";
        assert.equal(report.ok, advisory);
        assert.equal(report.advisories.length, advisory ? 1 : 0);
        assert.equal(report.diagnostics.length, advisory ? 0 : 1);
        assert.equal(report.uncountedProdLoc, 2);
        const check = spawnSync("bun", [cli, "check", "--cwd", root], { encoding: "utf8" });
        assert.equal(check.status, advisory ? 0 : 1, check.stderr);
        assert.equal(JSON.parse(check.stdout).uncountedProdLoc, 2);
        const code = spawnSync("bun", [cli, "code", "--cwd", root], { encoding: "utf8" });
        assert.equal(code.status, 0, code.stderr);
        assert.equal(JSON.parse(code.stdout).uncounted_current_loc, 2);
      });
    });
  }

  it("counts unscoped production source even when code.core is empty", async () => {
    await withDirectory(async (root) => {
      await repository(root, "", { "outside.ts": "export const outside = 1;\n" });
      assert.equal((await computeCoreCodeDelta(root)).uncounted_current_loc, 1);
      assert.equal((await checkRepositoryGovernance(root)).uncountedProdLoc, 1);
    });
  });

  it("treats language-scoped core files as core for checks and uncounted LOC", async () => {
    await withDirectory(async (root) => {
      await repository(
        root,
        `[code.languages.ts]\ncore = ["src/**/*.ts"]\n[code.anti_specialization]\nforbidden_terms = ["benchmark_marker"]\n`,
        { "src/core.ts": 'export const marker = "benchmark_marker";\n' },
      );
      const report = await checkRepositoryGovernance(root);
      assert.ok(report.diagnostics.some((diagnostic) => diagnostic.includes("benchmark_marker")));
      assert.equal(report.uncountedProdLoc, 0);
      assert.equal((await computeCoreCodeDelta(root)).uncounted_current_loc, 0);
      assert.equal(
        (await computeCoreCodeDelta(root, "HEAD", undefined, false, "ts")).uncounted_current_loc,
        0,
      );
    });
  });

  it("compares all HEAD legacy blobs and handles deleted and newly added files", async () => {
    await withDirectory(async (root) => {
      await repository(root, 'phase = "refactor"\n[code.legacy]\nglobs = ["legacy/**"]\n', {
        "legacy/first.ts": "export const first = 1;\n",
        "legacy/second.ts": "export const second = 2;\n",
        "legacy/line\nbreak.ts": "export const third = 3;\n",
      });
      assert.equal((await checkRepositoryGovernance(root)).ok, true);
      await rm(join(root, "legacy/first.ts"));
      assert.equal((await checkRepositoryGovernance(root)).ok, true);
      await put(root, "legacy/replacement.ts", "export const replacement = 4;\n");
      assert.equal((await checkRepositoryGovernance(root)).ok, true);
      await put(root, "legacy/growth.ts", "export const growth = 5;\n");
      const report = await checkRepositoryGovernance(root);
      assert.equal(report.ok, false);
      assert.ok(
        report.diagnostics.some((d) => d.includes("Legacy production SLOC grew from 3 to 4")),
      );
    });
  });

  it("enforces an absolute legacy budget in refactor", async () => {
    await withDirectory(async (root) => {
      await repository(
        root,
        'phase = "refactor"\n[code.legacy]\nglobs = ["legacy/**"]\nmax_lines = 0\n',
        {
          "legacy/first.ts": "export const first = 1;\n",
        },
      );
      const report = await checkRepositoryGovernance(root);
      assert.equal(report.ok, false);
      assert.ok(report.diagnostics.some((d) => d.includes("[legacy-budget]")));
    });
  });

  it("limits catalog identifiers to complete benchmark names", async () => {
    await withDirectory(async (root) => {
      await repository(
        root,
        '[code]\ncore = ["src/**"]\n[code.anti_specialization]\nforbid_bench_identifiers = true\n',
        {
          "catalog.toml": `[project]
id = "v16-py315"
[[implementations]]
id = "v16"
[[axes]]
name = "Scalar"
[[operations]]
id = "zero_tax_lifecycle"
label = "Zero Tax Lifecycle"
`,
          "src/core.ts": "export const v16 = { Zero: 1, Lifecycle: 2, Scalar: 3 };\n",
        },
      );
      assert.equal((await checkRepositoryGovernance(root)).ok, true);
      for (const term of ["zero_tax_lifecycle", "v16-py315", "Zero Tax Lifecycle"]) {
        await put(root, "src/core.ts", `export const marker = ${JSON.stringify(term)};\n`);
        const report = await checkRepositoryGovernance(root);
        assert.equal(report.ok, false, term);
        assert.ok(
          report.diagnostics.some((diagnostic) => diagnostic.includes(`"${term}"`)),
          term,
        );
      }
    });
  });

  for (const phase of ["explore", "refactor"] as const) {
    it(`enforces catalog identifiers and explicit terms in ${phase}`, async () => {
      await withDirectory(async (root) => {
        await repository(
          root,
          `phase = "${phase}"
[code]
core = ["src/**"]
exclude = ["src/excluded.ts"]
[code.anti_specialization]
forbid_bench_identifiers = true
forbidden_terms = ["forbidden.term"]
`,
          {
            "catalog.toml":
              '[project]\nid = \'xy\'\n[[cases]]\nid = \'catalog_case\'\nname = "quoted\\u005fcase"\nlabel = """MultilineCase"""\n',
            "bench/nested/catalog.toml": "[[operations]]\nid = 'nested_case'\n",
            "src/core.ts":
              'export const marker = "xy catalog_case quoted_case MultilineCase nested_case forbidden.term";\n',
            "src/excluded.ts": 'export const marker = "catalog_case";\n',
            "outside.ts": 'export const marker = "catalog_case";\n',
          },
        );
        const report = await checkRepositoryGovernance(root);
        assert.equal(report.ok, false);
        for (const term of [
          "xy",
          "catalog_case",
          "quoted_case",
          "MultilineCase",
          "nested_case",
          "forbidden.term",
        ]) {
          assert.ok(
            report.diagnostics.some((d) => d.includes(`"${term}"`)),
            term,
          );
        }
        assert.ok(report.diagnostics.every((d) => d.startsWith("src/core.ts:")));
        await put(root, "src/core.ts", "export const ordinary = 1;\n");
        assert.equal((await checkRepositoryGovernance(root)).ok, true);
        await put(root, "catalog.toml", "not valid TOML");
        assert.equal((await checkRepositoryGovernance(root)).ok, false);
      });
    });
  }
});

describe("execution cohorts", () => {
  it("omits cohorts without execution telemetry", () => {
    assert.equal(deriveCohorts([{ id: "case", speedup: 1, aux: {} }]), undefined);
  });

  it("classifies zero activity as fallback and exposes every missing telemetry row", () => {
    for (const key of [
      "execution_tier",
      "fallback",
      "compiled_functions",
      "native_calls",
      "unit_allocs",
    ]) {
      const summary = deriveCohorts([
        { id: "instrumented", speedup: 1, aux: { [key]: key === "fallback" ? 1 : 0 } },
        { id: "missing", speedup: 0.5, aux: { unrelated: 1 } },
      ]);
      assert.deepEqual(summary?.active.cases, []);
      assert.deepEqual(summary?.fallback.cases, ["instrumented"]);
      assert.deepEqual(summary?.uninstrumented.cases, ["missing"]);
      assert.equal(summary?.uninstrumented.count, 1);
      cohortSummarySchema.parse(summary);
    }
  });

  it("uses paired CI99 lower time-ratio bounds for upper speedup bounds", () => {
    const summary = deriveCohortsFromSummary({
      project: { primary: "v" },
      pairedCases: [
        { id: "uncertain", ratio: 1.2, low: 1.02, aux: { fallback: { current: 1 } } },
        { id: "taxed", ratio: 1.2, low: 1.1, aux: { fallback: { current: 1 } } },
      ],
    });
    assert.deepEqual(summary?.fallback.hook_tax_regressions, ["taxed"]);
    assert.equal(summary?.fallback.clean_count, 1);
  });

  it("reports active coverage, clean fallback coverage, and configured hook tax", () => {
    const summary = deriveCohorts([
      { id: "active", speedup: 2, aux: { compiled_functions: 3 } },
      { id: "clean", speedup: 0.92, speedup_high: 0.96, aux: { compiled_functions: 0 } },
      { id: "taxed", speedup: 0.69, speedup_high: 0.7, aux: { compiled_functions: 0 } },
    ]);
    assert.equal(summary?.active.geomean_speedup, 2);
    assert.equal(summary?.fallback.clean_ratio, 0.5);
    assert.deepEqual(summary?.fallback.hook_tax_regressions, ["taxed"]);
    assert.deepEqual(
      deriveCohorts([{ id: "clean", speedup: 0.92, aux: { fallback: 1 } }], 0.1)?.fallback
        .hook_tax_regressions,
      [],
    );
  });
});

type FixtureCase = { name: string; ratio: number; aux?: Record<string, number> };

async function bundle(
  root: string,
  mode: "paired-revisions" | "peer-blocks",
  cases: FixtureCase[],
  expectedTelemetry = true,
) {
  await mkdir(root, { recursive: true });
  const provenance = {
    commit: "1".repeat(40),
    commit_time: "2026-12-12T00:00:00Z",
    dirty: false,
    source_sha256: "a".repeat(64),
    binary_sha256: "b".repeat(64),
    compiler: "fixture",
    flags: "-O3",
    isa: "x86_64",
  };
  const manifest = manifestSchema.parse({
    schema: "benchkit.manifest.v1",
    mode,
    created_at: "2026-12-12T00:00:00Z",
    project: { id: "lifecycle", title: "Lifecycle", repo: "o/r", primary: "v" },
    plan: { name: "continuous", pairs_or_blocks: 30, warm_ms: 1, window_or_sample_ms: 1 },
    host: {
      os: "linux",
      release: "fixture",
      arch: "x64",
      uarch: "fixture",
      cpu_model: "fixture",
      logical_cpus: 1,
      affinity: "0",
      aslr: "disabled",
    },
    builds: { baseline: provenance, current: provenance },
    operations: [
      {
        id: "op",
        label: "Operation",
        reference: "ref",
        aux_metrics: expectedTelemetry
          ? [{ id: "fallback", label: "Fallback", unit: "count" }]
          : [],
      },
    ],
    implementations: [
      { id: "v", label: "Primary", role: "primary", language: "ts", stable: true },
      { id: "ref", label: "Reference", role: "reference", language: "ts", stable: true },
    ],
    cases: cases.map((c) => ({
      id: `op/${c.name}@serial`,
      operation: "op",
      axes: { name: c.name },
      columns: ["v/serial", "ref/serial"],
      work_units: 1,
    })),
    shard: { index: 1, count: 1, all_cases: cases.map((c) => `op/${c.name}@serial`) },
  });
  const samples: unknown[] = [];
  for (const c of cases) {
    for (let index = 0; index < 30; index++) {
      const shared = {
        case_id: `op/${c.name}@serial`,
        batch: 1,
        work_units: 1,
        digest: "0123456789abcdef",
        verified: true,
      };
      if (mode === "paired-revisions") {
        samples.push({
          ...shared,
          kind: "pair",
          pair: index,
          order: "AB",
          baseline_ns: 1000,
          current_ns: 1000 * c.ratio,
          baseline_aux: {},
          current_aux: c.aux ?? {},
        });
      } else {
        for (const [slot, column] of ["v/serial", "v-aa/serial", "ref/serial"].entries()) {
          samples.push({
            ...shared,
            kind: "block",
            block: index,
            column,
            slot,
            elapsed_ns: column === "ref/serial" ? 1000 : 1000 * c.ratio,
            aux: column === "ref/serial" ? {} : (c.aux ?? {}),
          });
        }
      }
    }
  }
  await put(root, "manifest.json", JSON.stringify(manifest));
  await put(root, "samples.jsonl", samples.map((s) => JSON.stringify(s)).join("\n"));
  return manifest;
}

const scenarios = [
  {
    name: "clean fallback",
    cases: [{ name: "clean", ratio: 1.051, aux: { fallback: 1 } }],
    staged: "pass",
  },
  {
    name: "fallback hook tax",
    cases: [{ name: "taxed", ratio: 1.2, aux: { fallback: 1 } }],
    staged: "regression",
  },
  {
    name: "active regression beside clean fallback",
    cases: [
      { name: "clean", ratio: 1.051, aux: { fallback: 1 } },
      { name: "active", ratio: 1.2, aux: { fallback: 0 } },
    ],
    staged: "regression",
  },
  {
    name: "partial telemetry",
    cases: [
      { name: "clean", ratio: 1.051, aux: { fallback: 1 } },
      { name: "missing", ratio: 1.2 },
    ],
    staged: "regression",
  },
  { name: "missing telemetry", cases: [{ name: "missing", ratio: 1.2 }], staged: "regression" },
] satisfies { name: string; cases: FixtureCase[]; staged: string }[];

describe("persisted lifecycle report verdicts", () => {
  for (const mode of ["paired-revisions", "peer-blocks"] as const) {
    for (const phase of ["explore", "refactor", "ratchet", undefined] as const) {
      for (const scenario of scenarios) {
        it(`${mode} ${phase ?? "omitted phase"} preserves ${scenario.name} through chart re-render`, async () => {
          await withDirectory(async (root) => {
            await bundle(root, mode, scenario.cases);
            const verdict =
              phase === "explore" || phase === "refactor" ? scenario.staged : "regression";
            for (const chartUrls of [
              undefined,
              { comparison: "https://example.invalid/comparison.svg" },
            ]) {
              const report = await generateBundleReport(root, { phase, chartUrls });
              assert.equal(report.summary.verdict, verdict);
              assert.equal(
                JSON.parse(await readFile(join(root, "summary.json"), "utf8")).verdict,
                verdict,
              );
              assert.equal(
                (await readFile(join(root, "report.md"), "utf8")).trim(),
                report.markdown,
              );
              assert.ok(report.markdown.includes(`**${verdict.toUpperCase()}**`));
              if (chartUrls) assert.ok(report.markdown.includes(chartUrls.comparison));
              if (scenario.name === "partial telemetry") {
                assert.deepEqual(report.summary.cohorts?.uninstrumented.cases, [
                  "op/missing@serial",
                ]);
                assert.ok(
                  report.summary.warnings.some((w) => w.includes("Missing execution telemetry")),
                );
              }
              if (scenario.name === "missing telemetry") {
                assert.equal(report.summary.cohorts, undefined);
                assert.ok(
                  report.summary.warnings.some((w) => w.includes("Expected execution telemetry")),
                );
              }
            }
          });
        });
      }
    }
  }

  it("retains conventional regressions without telemetry declarations", async () => {
    await withDirectory(async (root) => {
      await bundle(root, "paired-revisions", [{ name: "ordinary", ratio: 1.2 }], false);
      assert.equal(
        (await generateBundleReport(root, { phase: "explore" })).summary.verdict,
        "regression",
      );
    });
  });

  it("keeps correctness failures blocking during staged evaluation", async () => {
    await withDirectory(async (root) => {
      await bundle(root, "paired-revisions", [{ name: "clean", ratio: 1, aux: { fallback: 1 } }]);
      const path = join(root, "samples.jsonl");
      await writeFile(
        path,
        (await readFile(path, "utf8")).replace('"verified":true', '"verified":false'),
      );
      await assert.rejects(() => generateBundleReport(root, { phase: "explore" }));
    });
  });
});

describe("continuous lifecycle verdict persistence", () => {
  it("persists regression before read-only publication, and exits 1 without a token", async () => {
    await withDirectory(async (root) => {
      const shardsDir = join(root, "shard");
      const outDir = join(root, "report");
      const manifest = await bundle(shardsDir, "paired-revisions", [
        { name: "slower", ratio: 1.3 },
      ]);
      const sha = manifest.builds.current!.commit;
      const old = { ...process.env };
      try {
        delete process.env.GITHUB_TOKEN;
        process.env.GITHUB_REPOSITORY = "o/r";
        process.env.GITHUB_STEP_SUMMARY = join(root, "step.md");
        const result = await evaluateContinuousPr({ shardsDir, outDir });
        await assert.rejects(readFile(process.env.GITHUB_STEP_SUMMARY), /ENOENT/);
        const verdictFile = join(outDir, "verdict.json");
        const evidence = await readFile(verdictFile, "utf8");
        assert.equal(JSON.parse(evidence).verdict, "regression");
        const cliResult = spawnSync(
          "bun",
          [
            cli,
            "continuous",
            "publish-pr",
            "--shards",
            shardsDir,
            "--out",
            outDir,
            "--sha",
            sha,
            "--publish",
          ],
          {
            encoding: "utf8",
            env: { ...process.env, FOUNDRY_SHARD_PREFIX: "" },
          },
        );
        assert.equal(cliResult.status, 1);
        assert.equal(JSON.parse(cliResult.stdout).verdict, "regression");
        assert.match(cliResult.stderr, /warn.*GITHUB_TOKEN/);
        process.env.GITHUB_TOKEN = "read-only";
        const conclusions: string[] = [];
        const denied = async () => {
          throw new Error("403: read-only");
        };
        const octokit = {
          rest: {
            git: { listMatchingRefs: denied },
            checks: {
              create: async ({ conclusion }: { conclusion: string }) => {
                conclusions.push(conclusion);
                await denied();
              },
            },
          },
        } as unknown as OctokitClient;
        await publishVerdict(result, { sha, octokit });
        assert.deepEqual(conclusions, ["failure"]);
        assert.equal(await readFile(verdictFile, "utf8"), evidence);
        assert.equal(result.verdict, "regression");
        for (const verdict of ["no-baseline", "inconclusive"]) {
          delete process.env.GITHUB_TOKEN;
          const dir = join(root, verdict);
          const neutral = await evaluateContinuousPr({
            outDir: dir,
            noBaseline: verdict === "no-baseline",
            inconclusive: verdict === "inconclusive",
          });
          for (const file of ["verdict.json", "summary.json"]) {
            assert.equal(JSON.parse(await readFile(join(dir, file), "utf8")).verdict, verdict);
          }
          assert.ok(
            (await readFile(join(dir, "report.md"), "utf8")).includes(verdict.toUpperCase()),
          );
          process.env.GITHUB_TOKEN = "read-only";
          await publishVerdict(neutral, { sha, octokit });
        }
        assert.deepEqual(conclusions, ["failure", "neutral", "neutral"]);
      } finally {
        for (const key of ["GITHUB_TOKEN", "GITHUB_REPOSITORY", "GITHUB_STEP_SUMMARY"]) {
          if (old[key] === undefined) delete process.env[key];
          else process.env[key] = old[key];
        }
      }
    });
  });
  for (const phase of ["explore", "refactor", "ratchet"] as Phase[]) {
    for (const scenario of scenarios) {
      it(`${phase} publishes ${scenario.name} with a stable chart verdict using mocked GitHub`, async () => {
        await withDirectory(async (root) => {
          const shardsDir = join(root, "shard");
          const manifest = await bundle(shardsDir, "paired-revisions", scenario.cases);
          const preparedDir = join(root, "prepared");
          await put(
            preparedDir,
            "prepared.json",
            JSON.stringify({
              phase,
              cases: manifest.cases,
              shardCount: 1,
              builds: manifest.builds,
            }),
          );
          const keys = [
            "GITHUB_TOKEN",
            "GITHUB_REPOSITORY",
            "GITHUB_STEP_SUMMARY",
            "FOUNDRY_SHARD_PREFIX",
          ];
          const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
          const requests: { path: string; body: Record<string, unknown> }[] = [];
          const record = (path: string, data: unknown) => async (body: Record<string, unknown>) => {
            requests.push({ path, body });
            return { data };
          };
          const octokit = {
            rest: {
              git: {
                listMatchingRefs: record("/git/matching-refs", []),
                createTree: record("/git/trees", { sha: "c".repeat(40) }),
                createCommit: record("/git/commits", { sha: "c".repeat(40) }),
                createRef: record("/git/refs", {}),
              },
              checks: { create: record("/check-runs", {}) },
            },
          } as unknown as OctokitClient;
          process.env.GITHUB_TOKEN = "mock-token";
          process.env.GITHUB_REPOSITORY = "o/r";
          process.env.GITHUB_STEP_SUMMARY = join(root, "step-summary.md");
          delete process.env.FOUNDRY_SHARD_PREFIX;
          try {
            const outDir = join(root, "report");
            const result = await publishContinuousPr({
              preparedDir,
              shardsDir,
              outDir,
              sha: manifest.builds.current!.commit,
              publish: true,
              octokit,
            });
            const verdict = phase === "ratchet" ? "regression" : scenario.staged;
            assert.equal(result.verdict, verdict);
            assert.equal(
              JSON.parse(await readFile(join(outDir, "summary.json"), "utf8")).verdict,
              verdict,
            );
            const markdown = await readFile(join(outDir, "report.md"), "utf8");
            assert.ok(markdown.includes("https://raw.githubusercontent.com/o/r/"));
            assert.ok(markdown.includes(`**${verdict.toUpperCase()}**`));
            assert.equal(await readFile(process.env.GITHUB_STEP_SUMMARY!, "utf8"), markdown);
            const check = requests.find((request) => request.path.endsWith("/check-runs"));
            assert.equal(check?.body.conclusion, verdict === "pass" ? "success" : "failure");
          } finally {
            for (const [key, value] of Object.entries(previous)) {
              if (value === undefined) delete process.env[key];
              else process.env[key] = value;
            }
          }
        });
      });
    }
  }
});
