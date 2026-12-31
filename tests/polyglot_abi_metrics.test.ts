// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertComparableAbiLanes,
  catalogSchema,
  createBuildProvenance,
  evaluateDeterministicMetrics,
} from "../src/benchkit/index.ts";

test("catalogSchema accepts python-maturin and python-scikit-build with deterministic_metrics", () => {
  const parsed = catalogSchema.parse({
    schema: 1,
    project: {
      id: "demo-py-rust",
      title: "Demo Py+Rust",
      repo: "owner/demo",
      primary: "demo",
      language: "python",
      library_paths: ["crates"],
    },
    build: {
      type: "python-maturin",
      worker_relpath: "bench/worker.py",
      maturin_manifest: "crates/py/Cargo.toml",
      abi_lane: "cp315t",
    },
    axes: [{ id: "size", label: "Size" }],
    implementations: [{ id: "demo", label: "Demo", role: "primary", language: "python" }],
    operations: [
      {
        id: "eval",
        label: "Eval",
        reference: "demo",
        deterministic_metrics: [
          {
            id: "deopt_count",
            label: "Deopt Count",
            unit: "count",
            aggregation: "additive",
            lower_is_better: true,
            max_regression: 0,
            collector: "perf-stat@1",
          },
        ],
      },
    ],
  });
  assert.equal(parsed.build.type, "python-maturin");
  assert.equal(parsed.build.abi_lane, "cp315t");
  assert.equal(parsed.operations[0]?.deterministic_metrics[0]?.max_regression, 0);
});

test("assertComparableAbiLanes allows identical lanes and rejects cross-ABI pairing", () => {
  assert.doesNotThrow(() =>
    assertComparableAbiLanes({ abi_lane: "cp315t" }, { abi_lane: "cp315t" }),
  );
  assert.doesNotThrow(() => assertComparableAbiLanes({}, {}));
  assert.throws(
    () => assertComparableAbiLanes({ abi_lane: "cp315" }, { abi_lane: "cp315t" }),
    /ABI lane mismatch/,
  );
  assert.throws(() => assertComparableAbiLanes({ abi_lane: "cp315" }, {}), /ABI lane mismatch/);
});

test("evaluateDeterministicMetrics enforces max_regression and collector provenance", () => {
  const defs = [
    {
      id: "alloc_bytes",
      label: "Allocations",
      unit: "bytes",
      aggregation: "additive" as const,
      lower_is_better: true,
      max_regression: 0,
      collector: "jemalloc@5",
    },
  ];

  const pass = evaluateDeterministicMetrics(
    defs,
    { alloc_bytes: { value: 1024, unit: "bytes", collector: "jemalloc@5" } },
    { alloc_bytes: { value: 1024, unit: "bytes", collector: "jemalloc@5" } },
  );
  assert.equal(pass.status, "pass");

  const reg = evaluateDeterministicMetrics(
    defs,
    { alloc_bytes: { value: 1024, unit: "bytes", collector: "jemalloc@5" } },
    { alloc_bytes: { value: 1088, unit: "bytes", collector: "jemalloc@5" } },
  );
  assert.equal(reg.status, "regression");

  const incomp = evaluateDeterministicMetrics(
    defs,
    { alloc_bytes: { value: 1024, unit: "bytes", collector: "jemalloc@5" } },
    { alloc_bytes: { value: 1024, unit: "bytes", collector: "mimalloc@2" } },
  );
  assert.equal(incomp.status, "incomparable");
});

test("createBuildProvenance prefers catalog abi_lane over FOUNDRY_BENCH_LANE fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "abi-lane-prov-"));
  const prevEnv = process.env.FOUNDRY_BENCH_LANE;
  try {
    const worker = join(dir, "worker");
    await writeFile(worker, "#!/usr/bin/env sh\nexit 0\n");
    await chmod(worker, 0o755);

    process.env.FOUNDRY_BENCH_LANE = "env-lane";
    const explicit = await createBuildProvenance({
      commit: "a".repeat(40),
      dirty: false,
      sourceSha256: "b".repeat(64),
      binaryPath: worker,
      abi_lane: "py315t",
      compiler: "mock",
      flags: "",
      isa: "generic",
    });
    assert.equal(explicit.abi_lane, "py315t");

    const fromEnv = await createBuildProvenance({
      commit: "a".repeat(40),
      dirty: false,
      sourceSha256: "b".repeat(64),
      binaryPath: worker,
      compiler: "mock",
      flags: "",
      isa: "generic",
    });
    assert.equal(fromEnv.abi_lane, "env-lane");

    delete process.env.FOUNDRY_BENCH_LANE;
    const omitted = await createBuildProvenance({
      commit: "a".repeat(40),
      dirty: false,
      sourceSha256: "b".repeat(64),
      binaryPath: worker,
      compiler: "mock",
      flags: "",
      isa: "generic",
    });
    assert.equal(omitted.abi_lane, undefined);
  } finally {
    if (prevEnv === undefined) delete process.env.FOUNDRY_BENCH_LANE;
    else process.env.FOUNDRY_BENCH_LANE = prevEnv;
    await rm(dir, { recursive: true, force: true });
  }
});
