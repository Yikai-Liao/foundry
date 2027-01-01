// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scaffoldRepository } from "../src/bootstrap/scaffold.ts";
import { DEFAULT_FOUNDRY_REF } from "../src/bootstrap/templates.ts";
import { checkRepositoryWorkflowPins } from "../src/govkit/authority.ts";

const sha = "6d2102bbfed1f9a1308902dde52555a1598fb4e4";
const repo = "Yikai-Liao/foundry";
const workflow = ".github/workflows/ci.yml";

for (const lang of ["cpp", "rust", "go", "py-cpp"] as const) {
  test(`${lang} scaffold pins the package, reusable workflows and CLI together`, async (t) => {
    const targetDir = await mkdtemp(join(tmpdir(), "foundry-pins-"));
    t.after(() => rm(targetDir, { recursive: true, force: true }));
    await scaffoldRepository({ name: "probe", lang, targetDir });
    const pkg = JSON.parse(await readFile(join(targetDir, "package.json"), "utf8"));
    assert.equal(pkg.devDependencies["@yikai/foundry"], `github:${repo}#${DEFAULT_FOUNDRY_REF}`);
    const file = join(targetDir, workflow);
    const yaml = await readFile(file, "utf8");
    for (const name of ["governance", "pr-benchmarks", "main-benchmarks"]) {
      assert.ok(yaml.includes(`${repo}/.github/workflows/${name}.yml@${DEFAULT_FOUNDRY_REF}`));
    }
    assert.deepEqual(await checkRepositoryWorkflowPins(targetDir), []);
    await writeFile(file, yaml.replace(`@${DEFAULT_FOUNDRY_REF}`, "@main"));
    assert.match((await checkRepositoryWorkflowPins(targetDir)).join("\n"), /workflow-pin/);
  });
}

test("bootstrap CLI validates the override before writing and forwards it to custom owners", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "foundry-pins-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "probe");
  const run = (ref: string) =>
    execFileSync(
      "bun",
      [
        "src/cli.ts",
        "bootstrap",
        "--lang",
        "go",
        "--name",
        "probe",
        "--owner",
        "example",
        "--dir",
        dir,
        "--foundry-ref",
        ref,
      ],
      { stdio: "pipe" },
    );
  assert.throws(() => run("main"), /40-character/);
  await assert.rejects(readFile(join(dir, "package.json")), { code: "ENOENT" });
  run(sha);
  const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
  assert.equal(pkg.devDependencies["@yikai/foundry"], `github:example/foundry#${sha}`);
  assert.deepEqual(await checkRepositoryWorkflowPins(dir), []);
});

test("consumer pins check Bun's resolved tuple and each job's own CLI input", async (t) => {
  const targetDir = await mkdtemp(join(tmpdir(), "foundry-pins-"));
  t.after(() => rm(targetDir, { recursive: true, force: true }));
  await scaffoldRepository({ name: "probe", lang: "rust", targetDir, foundryRef: sha });
  const check = async () => (await checkRepositoryWorkflowPins(targetDir)).join("\n");
  const lock = (rev: string, requested = sha) =>
    writeFile(
      join(targetDir, "bun.lock"),
      `{
    "workspaces": {"": {"devDependencies": {"@yikai/foundry": "github:${repo}#${requested}",}}},
    "packages": {"@yikai/foundry": ["@yikai/foundry@github:${repo}#${rev}", {}, "Yikai-Liao-foundry-${rev}", "sha512-test"],},
  }`,
    );
  const file = join(targetDir, workflow);
  const yaml = `jobs:
  governance:
    uses: ${repo}/.github/workflows/governance.yml@${sha}
    with:
      language: rust
      foundry-ref: '${sha}'
  bench:
    uses: ${repo}/.github/workflows/pr-benchmarks.yml@${sha}
    with: {runner: ubuntu-24.04-arm, language: rust, foundry-ref: "${sha}"}
`;
  await writeFile(file, yaml);
  await lock(sha.slice(0, 7));
  assert.equal(await check(), "");
  for (const rev of ["4706b9b", "main", sha.slice(0, 6)]) {
    await lock(rev);
    assert.match(await check(), /bun.lock:.*must resolve/);
  }
  for (const invalid of ["{", '{"packages": {}}']) {
    await writeFile(join(targetDir, "bun.lock"), invalid);
    assert.match(await check(), /bun.lock:.*foundry-pin/);
  }
  await lock(sha.slice(0, 7), "main");
  assert.match(await check(), /bun.lock:.*workspace/);
  const missingRoot = { packages: { "@yikai/foundry": [`@yikai/foundry@github:${repo}#${sha}`] } };
  await writeFile(join(targetDir, "bun.lock"), JSON.stringify(missingRoot));
  assert.match(await check(), /bun.lock:.*workspace/);
  await lock(sha);
  assert.equal(await check(), "");
  await writeFile(file, yaml.replace(`@${sha}`, `@${DEFAULT_FOUNDRY_REF}`));
  assert.match(await check(), /jobs.governance.uses/);
  for (const input of ["", "foundry-ref: main", `foundry-ref: ${DEFAULT_FOUNDRY_REF}`]) {
    await writeFile(file, yaml.replace(`foundry-ref: '${sha}'`, input));
    assert.match(await check(), /jobs.governance.with.foundry-ref/);
  }
  await writeFile(file, yaml.replace(/ {4}with:\n.*? {2}bench:/s, "  bench:"));
  assert.match(await check(), /jobs.governance.with.foundry-ref/);
  const manifest = join(targetDir, "package.json");
  await writeFile(
    manifest,
    JSON.stringify({ dependencies: { "@yikai/foundry": `github:${repo}#main` } }),
  );
  assert.match(await check(), /package.json:.*foundry-pin/);
  await writeFile(manifest, "{");
  assert.match(await check(), /package.json:.*cannot parse/);
  for (const source of [undefined, "file:../foundry", "1.0.0"]) {
    await writeFile(manifest, JSON.stringify({ devDependencies: { "@yikai/foundry": source } }));
    assert.equal(await check(), "");
  }
});
