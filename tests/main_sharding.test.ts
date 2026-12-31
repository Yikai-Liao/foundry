// SPDX-License-Identifier: BSD-2-Clause
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  mergeContinuousMain,
  prepareContinuousMain,
  runContinuousMainMeasure,
} from "../src/benchkit/continuous.ts";
import {
  catalogSchema,
  loadConfigFile,
  planSchema,
  preparedMainSchema,
  shardCases,
} from "../src/benchkit/schema.ts";
import { scaffoldRepository } from "../src/bootstrap/scaffold.ts";

let root: string;
let prepared: string;
let shards: string;
let prep: ReturnType<typeof preparedMainSchema.parse>;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "main-sharding-"));
  const repo = join(root, "repo");
  await scaffoldRepository({ name: "main-test", lang: "cpp", targetDir: repo });
  for (const args of [
    ["init", "-q"],
    ["config", "user.name", "Test"],
    ["config", "user.email", "test@example.com"],
    ["add", "."],
    ["commit", "-qm", "init"],
  ]) {
    execFileSync("git", args, { cwd: repo });
  }
  const catalog = loadConfigFile(join(repo, "bench/catalog.toml"), catalogSchema);
  const plan = loadConfigFile(join(repo, "bench/plans/local.toml"), planSchema);
  plan.warm_ms = 1;
  plan.sample_ms = 1;
  const mockCase = {
    id: `${catalog.operations[0]!.id}@serial`,
    operation: catalog.operations[0]!.id,
    axes: {},
    work_units: 1,
    unit: "bytes",
    columns: [
      `${catalog.project.primary}/serial`,
      `${catalog.implementations.find((implementation) => implementation.role === "reference")!.id}/serial`,
    ],
  };
  const mockWorker = join(root, "mock-worker");
  await writeFile(
    mockWorker,
    [
      "#!/usr/bin/env bun",
      'import { createInterface } from "node:readline";',
      'import { chmod, writeFile } from "node:fs/promises";',
      `const cases = [${JSON.stringify(mockCase)}];`,
      "const out = process.env.FOUNDRY_OUT_BIN;",
      'if (out) { const source = await Bun.file(process.argv[1]).text(); await writeFile(out, source); await writeFile(process.cwd() + "/worker", source); await chmod(out, 0o755); await chmod(process.cwd() + "/worker", 0o755); process.exit(0); }',
      "for await (const line of createInterface({ input: process.stdin })) {",
      "  const p = JSON.parse(line);",
      '  const r = p.action === "info" ? { language: "cpp", compiler: "mock", flags: "", isa: "generic" } :',
      '    p.action === "list" ? { cases } : p.action === "prepare" ? { id: p.case_id, work_units: 1, ready: true } :',
      '    { elapsed_ns: 100000, batch: p.batch, work_units_per_call: 1, digest: "0123456789abcdef0123456789abcdef", verified: true, aux: {} };',
      "  console.log(JSON.stringify(r));",
      "}",
      "",
    ].join("\n"),
  );
  await chmod(mockWorker, 0o755);
  catalog.build.type = "custom";
  catalog.build.custom_build_cmd = [mockWorker];
  catalog.build.worker_args = [];
  catalog.build.worker_relpath = "worker";
  catalog.build.abi_lane = "cp315t";
  prepared = join(root, "prepared");
  await prepareContinuousMain({
    repoRoot: repo,
    catalog,
    plan,
    blocks: 3,
    phase: "refactor",
    outDir: prepared,
    buildCacheRoot: join(root, "build"),
  });
  prep = preparedMainSchema.parse(
    JSON.parse(await readFile(join(prepared, "prepared-main.json"), "utf8")),
  );
  assert.equal(prep.build.abi_lane, "cp315t");
  // Three distinct inventory entries exercise deterministic shard assignment and complete coverage.
  prep.cases = [0, 1, 2].map((i) => ({
    ...prep.cases[0]!,
    id: `${prep.cases[0]!.operation}/${i}@serial`,
  }));
  prep.shardCount = 3;
  await writeFile(join(prepared, "prepared-main.json"), JSON.stringify(prep));
  shards = join(root, "shards");
  await mkdir(shards);
  // Obtain genuine samples once, then bind each fixture's samples to its declared inventory.
  const original = { ...prep, cases: [prep.cases[0]!], shardCount: 1 };
  await writeFile(join(prepared, "prepared-main.json"), JSON.stringify(original));
  // Worker inventory does not contain synthetic IDs. Measure its original case through the public API.
  const inventory = await import("../src/benchkit/runner.ts").then((m) =>
    m.queryWorkerInventory(join(prepared, "bin/current/worker"), catalog.build.worker_args),
  );
  original.cases = [inventory.cases[0]!];
  await writeFile(join(prepared, "prepared-main.json"), JSON.stringify(original));
  const actual = join(root, "actual");
  await runContinuousMainMeasure({ preparedDir: prepared, shardSpec: "1/1", outDir: actual });
  const manifest = JSON.parse(await readFile(join(actual, "manifest.json"), "utf8"));
  const records = (await readFile(join(actual, "samples.jsonl"), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  await writeFile(join(prepared, "prepared-main.json"), JSON.stringify(prep));
  for (let index = 1; index <= 3; index++) {
    const cases = shardCases(prep.cases, index, 3);
    const dir = join(shards, `lane-main-prep-1-1-main-shard-${index}`);
    await mkdir(dir);
    await writeFile(
      join(dir, "manifest.json"),
      JSON.stringify({
        ...manifest,
        cases,
        shard: { index, count: 3, all_cases: prep.cases.map((c) => c.id) },
      }),
    );
    await writeFile(
      join(dir, "samples.jsonl"),
      records
        .map((r) =>
          JSON.stringify(
            r.kind === "host_probe"
              ? { ...r, group: cases[0]!.id }
              : { ...r, case_id: cases[0]!.id },
          ),
        )
        .join("\n"),
    );
  }
});
after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const dir = await mkdtemp(join(root, "fixture-"));
  await cp(prepared, join(dir, "prepared"), { recursive: true });
  await cp(shards, join(dir, "shards"), { recursive: true });
  return {
    preparedDir: join(dir, "prepared"),
    shardsDir: join(dir, "shards"),
    outDir: join(dir, "out"),
    shardPrefix: "lane-main-prep-1-1-",
  };
}
test("workflow parses and preserves matrix, isolation, Python and archive contracts", async () => {
  const source = await readFile(".github/workflows/main-benchmarks.yml", "utf8");
  const workflow = JSON.parse(
    execFileSync(
      "bun",
      [
        "-e",
        "console.log(JSON.stringify(Bun.YAML.parse(await Bun.file(process.argv[1]).text())))",
        ".github/workflows/main-benchmarks.yml",
      ],
      { encoding: "utf8" },
    ),
  ) as {
    jobs: Record<
      string,
      {
        steps: Array<{
          uses?: string;
          run?: string;
          with?: Record<string, unknown>;
          env?: Record<string, string>;
        }>;
        strategy?: { matrix: unknown };
      }
    >;
  };
  const jobs = workflow.jobs;
  assert.equal(jobs.measure!.strategy!.matrix, `\${{ fromJson(needs.prepare.outputs.matrix) }}`);
  assert.match(source, /jq -c '\.result.matrix'/);
  assert.doesNotMatch(source, /\{\s*[^}\n]+:\s*\$\{\{/);
  assert.match(source, /prep_id=\{prefix\}main-prep-\{run_id\}-\{attempt\}-/);
  assert.match(source, /prepared_artifact=\{prefix\}main-prepared-\{run_id\}-\{attempt\}/);
  assert.match(
    source,
    /name: \$\{\{ needs.prepare.outputs.prep_id \}\}\$\{\{ matrix.artifact \}\}/,
  );
  assert.match(source, /pattern: \$\{\{ needs.prepare.outputs.prep_id \}\}\*/);
  assert.match(source, /merge-multiple: false/);
  assert.match(source, /--shard-prefix "\$\{\{ needs.prepare.outputs.prep_id \}\}"/);
  for (const name of ["prepare", "measure"]) {
    const steps = jobs[name]!.steps;
    assert.ok(
      steps.some((s) => s.uses === "astral-sh/setup-uv@v5" && s.with?.["enable-cache"] === true),
    );
    assert.ok(steps.some((s) => s.run?.includes("clang pkg-config ccache $APT_PKGS")));
    assert.ok(steps.some((s) => s.run?.includes("pyproject.toml")));
    assert.ok(steps.some((s) => s.run?.includes('uv python install "$PY_VER"')));
    assert.ok(steps.some((s) => s.env?.FOUNDRY_PYTHON_VERSION === `\${{ inputs.python-version }}`));
  }
  assert.match(source, /tar -cf bench\/results\/prepared-main\/bin.tar/);
  assert.match(source, /rm -rf bench\/results\/prepared-main\/bin/);
  assert.match(source, /tar -xf bench\/results\/prepared-main\/bin.tar/);
});
test("measure rejects tampered binary before execution", async () => {
  const f = await fixture();
  await writeFile(join(f.preparedDir, "bin/current/worker"), "#!/bin/sh\nexit 99\n");
  await assert.rejects(runContinuousMainMeasure({ ...f, shardSpec: "1/3" }), /SHA-256 mismatch/);
});
for (const phase of ["refactor", "explore"] as const) {
  test(`merge preserves lifecycle ${phase} and all three shards`, async () => {
    const f = await fixture();
    await writeFile(join(f.preparedDir, "prepared-main.json"), JSON.stringify({ ...prep, phase }));
    assert.equal((await mergeContinuousMain(f)).measured, 3);
    const manifest = JSON.parse(await readFile(join(f.outDir, "manifest.json"), "utf8"));
    assert.deepEqual(
      manifest.cases.map((c: { id: string }) => c.id).sort(),
      prep.cases.map((c) => c.id).sort(),
    );
    assert.match(await readFile(join(f.outDir, "report.md"), "utf8"), new RegExp(`\\(${phase}\\)`));
  });
}
test("merge rejects invalid and non-strict prepared schemas", async () => {
  for (const invalid of [
    { ...prep, schema: "wrong" },
    { ...prep, unexpected: true },
    { ...prep, phase: "bad" },
    { ...prep, blocks: 0 },
  ]) {
    const f = await fixture();
    await writeFile(join(f.preparedDir, "prepared-main.json"), JSON.stringify(invalid));
    await assert.rejects(mergeContinuousMain(f));
  }
});
const mutations: Array<
  [
    string,
    (
      m: import("../src/benchkit/schema.ts").RunManifest & {
        shard: { index: number; count: number; all_cases: string[] };
      },
    ) => void,
    RegExp,
  ]
> = [
  [
    "project",
    (m) => {
      m.project.id = "foreign";
    },
    /project/,
  ],
  [
    "plan",
    (m) => {
      m.plan.name = "foreign";
    },
    /plan or block/,
  ],
  [
    "blocks",
    (m) => {
      m.plan.pairs_or_blocks++;
    },
    /plan or block/,
  ],
  [
    "mode",
    (m) => {
      m.mode = "paired-revisions";
    },
    /invalid mode/,
  ],
  [
    "index",
    (m) => {
      m.shard.index = 99;
    },
    /index\/count/,
  ],
  [
    "count",
    (m) => {
      m.shard.count = 100;
      m.shard.index = 99;
    },
    /index\/count/,
  ],
  [
    "duplicate",
    (m) => {
      m.shard.index = 2;
    },
    /assignment|Duplicate/,
  ],
  [
    "all_cases",
    (m) => {
      m.shard.all_cases = ["foreign@serial"];
    },
    /all_cases/,
  ],
  [
    "all_cases order",
    (m) => {
      m.shard.all_cases.reverse();
    },
    /all_cases/,
  ],
  [
    "binary",
    (m) => {
      const cur = m.builds.current;
      if (cur && "artifact_sha256" in cur) cur.artifact_sha256 = "bad";
    },
    /SHA-256 mismatch/,
  ],
  [
    "assignment",
    (m) => {
      m.cases[0]!.id = prep.cases[1]!.id;
    },
    /undeclared case|assignment/,
  ],
];
for (const [name, mutate, error] of mutations) {
  test(`merge rejects mismatched ${name}`, async () => {
    const f = await fixture();
    const path = join(f.shardsDir, "lane-main-prep-1-1-main-shard-1", "manifest.json");
    const manifest = JSON.parse(await readFile(path, "utf8"));
    mutate(manifest);
    await writeFile(path, JSON.stringify(manifest));
    await assert.rejects(mergeContinuousMain(f), error);
  });
}
test("merge fails closed on missing shards", async () => {
  const f = await fixture();
  await rm(join(f.shardsDir, "lane-main-prep-1-1-main-shard-2"), { recursive: true });
  await assert.rejects(mergeContinuousMain(f), /Missing shard index 2/);
});
test("empty prepare invalidates stale inventory, bin and bin.tar", async () => {
  const f = await fixture();
  await writeFile(join(f.preparedDir, "bin.tar"), "stale");
  const result = await prepareContinuousMain({
    repoRoot: join(root, "repo"),
    catalog: prep.catalog,
    plan: { ...prep.plan, include: [{ operation: "absent" }] },
    blocks: 3,
    phase: "explore",
    outDir: f.preparedDir,
    buildCacheRoot: join(root, "empty-build"),
  });
  assert.equal(result.kind, "empty");
  for (const file of ["prepared-main.json", "bin", "bin.tar"])
    assert.equal(existsSync(join(f.preparedDir, file)), false);
  await assert.rejects(runContinuousMainMeasure({ ...f, shardSpec: "1/1" }));
  await assert.rejects(mergeContinuousMain(f));
});
