// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  artifactManifest,
  buildRevisionPair,
  catalogSchema,
  planSchema,
  prepareContinuousMain,
  readRunBundle,
  runContinuousMainMeasure,
  runContinuousMeasure,
  verifyArtifactFingerprint,
} from "../src/benchkit/index.ts";

const extension = "bundle/.venv/lib/site-packages/demo.so";

test("artifact identity covers paths, contents, modes and native extensions, not caches", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "artifact-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "current");
  const worker = join(dir, "worker");
  const seal = async () => verifyArtifactFingerprint(await artifactManifest(worker));
  await mkdir(join(dir, "bundle/.venv/lib/site-packages"), { recursive: true });
  const inputs = [
    "worker",
    "bundle/main.py",
    extension,
    "bundle/.venv/lib/lib.dylib",
    "bundle/impl.pyd",
  ];
  for (const path of inputs) await writeFile(join(dir, path), "original");
  const initial = await seal();
  assert.deepEqual(
    initial.artifact_manifest.map((f) => f.path),
    [...inputs].sort(),
  );
  assert.deepEqual(
    initial.artifact_manifest.filter((f) => f.role === "native-extension").map((f) => f.path),
    inputs.slice(2).sort(),
  );
  for (const path of [
    "bundle/__pycache__/x",
    "bundle/.pytest_cache/x",
    "bundle/test.pyc",
    "bundle/test.pyo",
    "bundle/.venv/lib/other.py",
  ]) {
    await mkdir(join(dir, path, ".."), { recursive: true });
    await writeFile(join(dir, path), "noise");
  }
  assert.deepEqual(await seal(), initial);
  for (const path of inputs) {
    await writeFile(join(dir, path), "modified");
    assert.notEqual((await seal()).artifact_sha256, initial.artifact_sha256, path);
    await writeFile(join(dir, path), "original");
  }
  await chmod(worker, 0o755);
  assert.notEqual((await seal()).artifact_sha256, initial.artifact_sha256);
  await writeFile(join(root, "outside"), "secret");
  await symlink(join(root, "outside"), join(dir, "bundle/.venv/lib/leak.so"));
  await assert.rejects(seal, /escapes/);
});

// Inventory creates a file only on list. A build-time or wrapper-only seal cannot pass this test.
const python = `import json, os, sys
from pathlib import Path
for line in sys.stdin:
    p = json.loads(line)
    action = p['action']
    if action == 'info':
        assert os.environ['PYTHONDONTWRITEBYTECODE'] == '1'
        reply = dict(language='python', compiler='cpython', flags='', isa='generic')
    elif action == 'list':
        extension = Path('${extension}')
        extension.parent.mkdir(parents=True, exist_ok=True)
        extension.write_bytes(b'native')
        reply = dict(cases=[dict(id='op@serial', operation='op', axes={}, columns=['v/serial', 'ref/serial'], work_units=1)])
    elif action == 'prepare':
        reply = dict(id=p['case_id'], work_units=1, ready=True)
    else:
        reply = dict(elapsed_ns=100000, batch=p['batch'], work_units_per_call=1, digest='1234567890abcdef', verified=True)
    print(json.dumps(reply), flush=True)
`;

test("uv main and paired preparation seal after inventory and both reject tampered trees", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "foundry-uv-seal-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repoRoot = join(root, "repo");
  await mkdir(repoRoot);
  await writeFile(join(repoRoot, "worker.py"), python);
  await writeFile(
    join(repoRoot, "pyproject.toml"),
    '[project]\nname="probe"\nversion="1.0"\nrequires-python=">=3.11"\n',
  );
  for (const args of [
    ["init", "-q"],
    ["add", "."],
    ["-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture"],
  ]) {
    execFileSync("git", args, { cwd: repoRoot });
  }
  const catalog = catalogSchema.parse({
    schema: 1,
    project: {
      id: "probe",
      title: "Probe",
      repo: "o/r",
      primary: "v",
      language: "python",
      library_paths: ["worker.py"],
    },
    build: { type: "python", worker_relpath: "worker.py", uv_args: ["--offline"] },
    axes: [],
    implementations: [
      { id: "v", label: "v", role: "primary", language: "python" },
      { id: "ref", label: "ref", role: "reference", language: "python" },
    ],
    operations: [{ id: "op", label: "Op", reference: "ref" }],
  });
  const plan = planSchema.parse({
    schema: 1,
    name: "probe",
    include: [{}],
    pairs: 10,
    warm_ms: 1,
    sample_ms: 1,
  });
  const options = { repoRoot, catalog, plan, buildCacheRoot: join(root, "build") };
  const main = join(root, "main");
  const paired = join(root, "paired");
  await prepareContinuousMain({ ...options, outDir: main, blocks: 3, phase: "ratchet" });
  const { build } = JSON.parse(await readFile(join(main, "prepared-main.json"), "utf8"));
  const pair = await buildRevisionPair({ ...options, outDir: paired, baselineRef: "HEAD" });
  assert.equal(pair.kind, "ready");
  await writeFile(join(paired, "prepared.json"), JSON.stringify({ ...pair, shardCount: 1 }));
  assert.ok(pair.builds.current.artifact_manifest?.some((f) => f.path === extension));
  assert.equal(pair.builds.current.artifact_sha256, build.artifact_sha256);
  assert.notEqual(build.artifact_sha256, build.source_sha256);
  for (const [preparedDir, measure, revision] of [
    [main, runContinuousMainMeasure, "current"],
    [paired, runContinuousMeasure, "baseline"],
  ] as const) {
    const outDir = `${preparedDir}-shard`;
    const opts = { preparedDir, outDir, shardSpec: "1/1" };
    await measure(opts);
    const { manifest } = await readRunBundle(outDir);
    const cur = manifest.builds.current;
    assert.ok(cur && "artifact_sha256" in cur);
    assert.equal(cur.artifact_sha256, build.artifact_sha256);
    assert.doesNotMatch(await readFile(join(outDir, "manifest.json"), "utf8"), /binary_sha256/);
    await writeFile(join(preparedDir, "bin", revision, extension), "tampered");
    await assert.rejects(measure({ ...opts, outDir: `${outDir}-bad` }), /SHA-256 mismatch/);
  }
});

test("modern provenance rejects missing artifact_manifest and legacy binary_sha256 is not promoted", async () => {
  const { archivedBuildsSchema, buildProvenanceSchema } = await import("../src/benchkit/schema.ts");
  const base = {
    commit: "deadbeef",
    dirty: false,
    source_sha256: "src-sha",
    compiler: "clang++",
    flags: "-O3",
    isa: "x86_64",
  };
  assert.throws(() => buildProvenanceSchema.parse({ ...base, artifact_sha256: "a".repeat(64) }));
  const parsed = archivedBuildsSchema.parse({
    current: { ...base, binary_sha256: "b".repeat(64) },
  });
  assert.ok(parsed.current && "binary_sha256" in parsed.current);
  assert.ok(!("artifact_sha256" in parsed.current));
});

test("pr-benchmarks.yml requires only read permissions so fork/read-only callers can evaluate", async () => {
  const wf = await readFile(
    new URL("../.github/workflows/pr-benchmarks.yml", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(wf, /^\s*(contents|checks|pull-requests):\s*write\b/m);
});
