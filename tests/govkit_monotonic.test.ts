// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkPolicyMonotonicity,
  checkRepositoryGovernance,
  checkRepositoryWorkflowPins,
  checkWorkflowActionPins,
  comparePolicyMonotonicity,
  parsePolicyToml,
} from "../src/govkit/index.ts";

const BASE_POLICY = `
schema = 1
phase = "ratchet"
trusted_files = [".github/**", "policy.toml"]

[license]
spdx = "BSD-2-Clause"
include = ["src/**/*.ts"]
exclude = []

[lint_suppression]
enabled = true
exclude = []

[pins]
bun_package_manager = true
uv_lock = false
workflow_sha = true

[[boundaries]]
name = "govkit-isolated"
files = ["src/govkit/**/*.ts"]
forbid_imports = ["../benchkit", "../bootstrap"]
reason = "govkit stays independent"

[[max_loc]]
name = "source-cap"
files = ["src/**/*.ts"]
max_lines = 550
reason = "deep modules"
`;

test("comparePolicyMonotonicity accepts identical and strictly strengthened policies", () => {
  const base = parsePolicyToml(BASE_POLICY);
  assert.equal(comparePolicyMonotonicity(base, base).ok, true);

  const stronger = parsePolicyToml(`
${BASE_POLICY.replace("max_lines = 550", "max_lines = 500").replace(
  'forbid_imports = ["../benchkit", "../bootstrap"]',
  'forbid_imports = ["../benchkit", "../bootstrap", "../extra"]',
)}
`);
  assert.equal(comparePolicyMonotonicity(base, stronger).ok, true);
});

test("comparePolicyMonotonicity fails closed on weakened or unprovable policy edits", () => {
  const base = parsePolicyToml(BASE_POLICY);

  const raisedCap = parsePolicyToml(BASE_POLICY.replace("max_lines = 550", "max_lines = 600"));
  const r1 = comparePolicyMonotonicity(base, raisedCap);
  assert.equal(r1.ok, false);
  assert.ok(r1.violations.some((v) => v.rule === "max_loc.source-cap" && v.kind === "weakened"));

  const droppedImport = parsePolicyToml(
    BASE_POLICY.replace(
      'forbid_imports = ["../benchkit", "../bootstrap"]',
      'forbid_imports = ["../benchkit"]',
    ),
  );
  const r2 = comparePolicyMonotonicity(base, droppedImport);
  assert.equal(r2.ok, false);
  assert.ok(r2.violations.some((v) => v.rule === "boundaries.govkit-isolated.forbid_imports"));

  const rewrittenGlob = parsePolicyToml(
    BASE_POLICY.replace('files = ["src/**/*.ts"]', 'files = ["src/benchkit/**/*.ts"]'),
  );
  const r3 = comparePolicyMonotonicity(base, rewrittenGlob);
  assert.equal(r3.ok, false);
  assert.ok(r3.violations.some((v) => v.kind === "unprovable"));

  const relaxedPhase = parsePolicyToml(
    BASE_POLICY.replace('phase = "ratchet"', 'phase = "explore"'),
  );
  assert.equal(comparePolicyMonotonicity(base, relaxedPhase).ok, false);

  const disabledPin = parsePolicyToml(
    BASE_POLICY.replace("workflow_sha = true", "workflow_sha = false"),
  );
  assert.equal(comparePolicyMonotonicity(base, disabledPin).ok, false);
});

test("comparePolicyMonotonicity only allows tightening enforce_max_loc", () => {
  const refactor = 'schema = 1\nphase = "refactor"\n';
  const advisory = parsePolicyToml(refactor);
  const blocking = parsePolicyToml(`${refactor}enforce_max_loc = true\n`);
  const disabled = parsePolicyToml(`${refactor}enforce_max_loc = false\n`);

  assert.equal(advisory.enforce_max_loc, false);
  assert.equal(comparePolicyMonotonicity(advisory, blocking).ok, true);
  for (const head of [disabled, advisory]) {
    const report = comparePolicyMonotonicity(blocking, head);
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.violations.map(({ rule, kind }) => ({ rule, kind })),
      [{ rule: "enforce_max_loc", kind: "weakened" }],
    );
  }
});

async function withGitRepository(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "foundry-governance-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("checkRepositoryGovernance ratchets committed legacy SLOC against baseRef", async () => {
  await withGitRepository(async (dir) => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    const commit = (message: string) => {
      git("add", "-A");
      git("commit", "-qsm", message);
    };
    await writeFile(
      join(dir, "policy.toml"),
      `schema = 1
phase = "refactor"
[symlinks]
[code.legacy]
globs = ["legacy-*.ts"]
`,
    );
    const existing = join(dir, "legacy-existing.ts");
    const firstLine = "export const first = 1;\n";
    const twoLines = `${firstLine}export const second = 2;\n`;
    await writeFile(existing, twoLines);
    commit("test: set legacy baseline");
    const baseRef = "legacy-base";
    git("tag", baseRef);

    const added = join(dir, "legacy-added.ts");
    await writeFile(added, "export const added = 3;\n");
    commit("test: grow legacy SLOC");
    assert.equal(git("status", "--porcelain"), "");
    assert.equal((await checkRepositoryGovernance(dir)).ok, true);
    const diagnostic = "[legacy-monotonicity] Legacy production SLOC grew from 2 to 3";
    const report = await checkRepositoryGovernance(dir, { baseRef });
    assert.equal(report.ok, false);
    assert.deepEqual(report.diagnostics, [diagnostic]);

    const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
    const check = spawnSync(process.execPath, [cli, "check", "--cwd", dir, "--base", baseRef], {
      encoding: "utf8",
    });
    assert.equal(check.status, 1, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout).diagnostics, [diagnostic]);

    await writeFile(existing, firstLine);
    commit("test: restore legacy SLOC to baseline");
    assert.equal((await checkRepositoryGovernance(dir, { baseRef })).ok, true);

    await rm(added);
    commit("test: reduce legacy SLOC below baseline");
    assert.equal((await checkRepositoryGovernance(dir, { baseRef })).ok, true);

    await assert.rejects(
      checkRepositoryGovernance(dir, { baseRef: "missing-base" }),
      /Invalid or missing git commit reference: "missing-base"/,
    );
  });
});

test("checkRepositoryGovernance makes max_loc blocking in refactor when enabled", async () => {
  await withGitRepository(async (dir) => {
    await writeFile(
      join(dir, "policy.toml"),
      `schema = 1
phase = "refactor"
enforce_max_loc = true
[symlinks]
[[max_loc]]
name = "source-cap"
files = ["module.ts"]
max_lines = 1
reason = "Small fixture budget"
`,
    );
    await writeFile(join(dir, "module.ts"), "export const first = 1;\nexport const second = 2;\n");

    const report = await checkRepositoryGovernance(dir);
    assert.equal(report.ok, false);
    assert.deepEqual(report.diagnostics, [
      "module.ts:1:1 [source-cap] File has 2 production SLOC, exceeding max 1 (Small fixture budget)",
    ]);
    assert.deepEqual(report.advisories, []);
  });
});

test("checkPolicyMonotonicity reads merge-base policy from git ref", async () => {
  const dir = await mkdtemp(join(tmpdir(), "foundry-mono-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    await writeFile(join(dir, "policy.toml"), BASE_POLICY);
    execFileSync("git", ["add", "policy.toml"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    assert.equal((await checkPolicyMonotonicity(dir, "HEAD")).ok, true);

    await writeFile(
      join(dir, "policy.toml"),
      BASE_POLICY.replace("max_lines = 550", "max_lines = 700"),
    );
    const res = await checkPolicyMonotonicity(dir, "HEAD");
    assert.equal(res.ok, false);
    assert.ok(res.violations.some((v) => v.rule === "max_loc.source-cap"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkWorkflowActionPins rejects @main Foundry refs and accepts 40-char SHAs", async () => {
  const bad = `
on:
  workflow_call:
    inputs:
      foundry-ref:
        type: string
        default: "main"
jobs:
  a:
    steps:
      - uses: Yikai-Liao/foundry/.github/actions/setup-foundry@main
      - uses: some/action@master
`;
  const badDiags = checkWorkflowActionPins(".github/workflows/bad.yml", bad);
  assert.equal(badDiags.length, 3);

  const good = `
on:
  workflow_call:
    inputs:
      foundry-ref:
        type: string
        default: "f2a3a1018991eebc8b3eddb44a6d7c36c7b96f8f"
jobs:
  a:
    steps:
      - uses: Yikai-Liao/foundry/.github/actions/setup-foundry@f2a3a1018991eebc8b3eddb44a6d7c36c7b96f8f
`;
  assert.deepEqual(checkWorkflowActionPins(".github/workflows/good.yml", good), []);

  // Foundry's own workflows must have zero Foundry @main or mutable branch pins.
  const repoRoot = new URL("..", import.meta.url).pathname;
  const repoDiags = await checkRepositoryWorkflowPins(repoRoot);
  assert.deepEqual(repoDiags, []);
});

test("main-benchmarks.yml and compact-benchmark-data.yml share concurrency group", async () => {
  const { readFile } = await import("node:fs/promises");
  const repoRoot = new URL("..", import.meta.url).pathname;
  const mainWf = await readFile(join(repoRoot, ".github/workflows/main-benchmarks.yml"), "utf8");
  const compactWf = await readFile(
    join(repoRoot, ".github/workflows/compact-benchmark-data.yml"),
    "utf8",
  );
  const groupRe =
    /group:s*foundry-benchmark-data-${{s*github.repositorys*}}-${{s*inputs.namespace || 'default's*}}/;
  assert.match(mainWf, groupRe);
  assert.match(compactWf, groupRe);
  assert.match(compactWf, /--force-with-lease=/);
});
