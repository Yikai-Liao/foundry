// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import { describe, test } from "node:test";
import {
  buildWorkerExecutable,
  catalogSchema,
  createBuildProvenance,
  discoverShardBundles,
  formatCaseId,
  generateBundleReport,
  loadConfigFile,
  mergeShardBundles,
  planSchema,
  publishToHistoryDir,
  queryWorkerInventory,
  runPairedRevisions,
  runPeerBlocks,
  selectPlanCases,
  splitCaseId,
  summarizePairedBlocks,
  summarizeRatios,
  workerBatchReplySchema,
} from "../src/benchkit/index.ts";
import { scaffoldRepository } from "../src/bootstrap/scaffold.ts";
import {
  checkBoundariesForFile,
  checkDcoCommits,
  checkLintSuppressions,
  checkPrTitle,
  checkRepositoryGovernance,
  checkTypeScriptCycles,
  computeCoreCodeDelta,
  decisionRecordSchema,
  extractProductionLines,
  isInsideRepoRoot,
  policySchema,
} from "../src/govkit/index.ts";

describe("benchkit schema, statistics & shard integrity", () => {
  test("case ID formatting and parsing preserves facets and execution", () => {
    const id = formatCaseId("read_dom", ["json", "twitter", "631785"], "t4");
    assert.equal(id, "read_dom/json/twitter/631785@t4");
    assert.deepEqual(splitCaseId(id), {
      operation: "read_dom",
      axisValues: ["json", "twitter", "631785"],
      execution: "t4",
    });
  });

  test("workerBatchReplySchema rejects unverified or short-digest responses", () => {
    assert.throws(() =>
      workerBatchReplySchema.parse({
        elapsed_ns: 1000,
        batch: 1,
        work_units_per_call: 64,
        digest: "0123456789abcdef",
        verified: false,
      }),
    );
    assert.throws(() =>
      workerBatchReplySchema.parse({
        elapsed_ns: 1000,
        batch: 1,
        work_units_per_call: 64,
        digest: "short",
        verified: true,
      }),
    );
    const valid = workerBatchReplySchema.parse({
      elapsed_ns: 1000,
      batch: 4,
      work_units_per_call: 64,
      digest: "0123456789ABCDEF",
      verified: true,
    });
    assert.equal(valid.digest, "0123456789abcdef");
  });

  test("exact binomial CI handles both small n=30 and large n=1200 without underflow", () => {
    assert.equal(summarizeRatios(Array.from({ length: 30 }, () => 0.85)).verdict, "faster");
    assert.equal(summarizeRatios(Array.from({ length: 30 }, () => 1.12)).verdict, "slower");
    assert.equal(
      summarizeRatios(Array.from({ length: 30 }, (_, i) => (i % 2 === 0 ? 0.98 : 1.02))).verdict,
      "within noise",
    );
    assert.equal(summarizeRatios(Array.from({ length: 1200 }, () => 0.9)).verdict, "faster");
    assert.equal(
      summarizePairedBlocks(
        Array.from({ length: 9 }, () => ({ first: 100, second: 102, value: 75 })),
        9,
        8,
        false,
      ).verdict,
      "faster",
    );
  });
});

describe("govkit AST anti-bypass, cycles, and DCO checks", () => {
  test("ignores tokens inside string literals while catching real AST suppressions", () => {
    assert.equal(checkLintSuppressions("s.ts", 'const s = "// @ts-ignore\\n";\n').length, 0);
    assert.equal(checkLintSuppressions("s.ts", "// @ts-ignore\nconst x = 1;\n").length, 1);
    assert.equal(checkLintSuppressions("a.cpp", "int x = 1; // NOLINT\n").length, 1);
    assert.equal(
      checkLintSuppressions("a.cpp", "int x = 1; // NOLINT(cert-err58-cpp) -- static init\n")
        .length,
      0,
    );
    assert.equal(
      checkLintSuppressions(
        "a.cpp",
        '// Legacy vendor macro\n#pragma clang diagnostic ignored "-Wunused"\n',
      ).length,
      0,
    );
    assert.equal(
      checkLintSuppressions("lib.rs", "#[cfg_attr(unix, allow(r#warnings))]\nfn f() {}\n").length,
      2,
    );
    assert.equal(
      checkLintSuppressions("lib.rs", '#[allow(dead_code, reason = r#"ffi entry"#)]\nfn f() {}\n')
        .length,
      0,
    );
    assert.equal(checkLintSuppressions("m.py", "x = 1  # type: ignore\n").length, 1);
    assert.equal(checkLintSuppressions("m.py", "x = 1  # type: ignore[assignment]\n").length, 0);
  });

  test("catches escape-obfuscated TS imports, Rust/Go/Py forbid_imports, and TS cycles", () => {
    const policy = policySchema.parse({
      schema: 1,
      boundaries: [
        {
          name: "plot-pure",
          files: ["plot/**/*.ts"],
          allow_external: ["@observablehq/plot"],
          allow_relative_prefix: "plot/",
          reason: "plot isolation",
        },
        {
          name: "no-py-h",
          files: ["include/**/*.hpp"],
          forbid_includes: ["^hwy/", "Python\\.h"],
          reason: "substrate purity",
        },
        {
          name: "rust-layer",
          files: ["src/engine/**/*.rs"],
          forbid_imports: ["^crate::adapters"],
          reason: "engine isolation",
        },
      ],
    });
    assert.equal(
      checkBoundariesForFile("plot/a.ts", 'import "node\\u003afs";\n', policy).length,
      1,
    );
    assert.equal(
      checkBoundariesForFile("plot/a.ts", 'import type { Stats } from "node:fs";\n', policy).length,
      0,
    );
    assert.equal(
      checkBoundariesForFile("include/a.hpp", "#include <Python.h>\n", policy).length,
      1,
    );
    assert.equal(
      checkBoundariesForFile("src/engine/x.rs", "use crate::adapters::sort;\n", policy).length,
      1,
    );
    const cycles = checkTypeScriptCycles(
      new Map([
        ["src/a.ts", 'import { b } from "./b.ts"; export const a = b;'],
        ["src/b.ts", 'import { a } from "./a.ts"; export const b = a;'],
      ]),
    );
    assert.equal(cycles.length, 1);
    assert.equal(
      extractProductionLines(
        "src/lib.rs",
        "// comment\npub fn f() -> i32 { 1 }\n#[cfg(test)]\nmod tests { #[test] fn t() {} }\n",
      ).length,
      1,
    );
    // Horizontal statement packing must split sibling statements onto distinct logical lines
    assert.equal(
      extractProductionLines(
        "src/packed.cpp",
        "int f(int x) { int a = x + 1; int b = a * 2; return b; }\n",
      ).length,
      3,
    );
    // max_loc counts AST Production SLOC so rich comments never trigger false budget failures
    const locPolicy = policySchema.parse({
      schema: 1,
      max_loc: [{ name: "tight", files: ["src/*.cpp"], max_lines: 2, reason: "test" }],
    });
    assert.equal(
      checkBoundariesForFile("src/ok.cpp", "// 1\n// 2\n// 3\nint a = 1;\nint b = 2;\n", locPolicy)
        .length,
      0,
    );
    assert.equal(
      checkBoundariesForFile("src/packed_bad.cpp", "void g() { a(); b(); c(); }\n", locPolicy)
        .length,
      1,
    );
    assert.equal(checkPrTitle("perf(core): vectorize delimiter scan"), null);
  });

  test("enforces genuine git trailer DCO sign-offs and relocated AOT binary execution", {
    timeout: 30_000,
  }, async () => {
    const tmp = await mkdtemp(join(tmpdir(), "foundry-dco-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: tmp });
      execFileSync("git", ["config", "user.name", "Alice"], { cwd: tmp });
      execFileSync("git", ["config", "user.email", "alice@example.com"], { cwd: tmp });
      execFileSync("git", ["commit", "--allow-empty", "-qm", "init"], { cwd: tmp });
      const base = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: tmp,
        encoding: "utf8",
      }).trim();
      // Body prose mentioning Signed-off-by without being a git trailer must fail!
      execFileSync(
        "git",
        [
          "commit",
          "--allow-empty",
          "-qm",
          "bad\n\nProse mentions Signed-off-by: Alice <alice@example.com> inline.\n\nNot-A-Trailer",
        ],
        { cwd: tmp },
      );
      assert.equal(checkDcoCommits(tmp, base, "HEAD").length, 1);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }

    // Relocated AOT test with build-time source tree deleted (exercises portableLang prebuild fallback)
    const foundryRoot = resolve(import.meta.dirname, "..");
    const reloc = await mkdtemp(join(tmpdir(), "foundry-aot-reloc-"));
    try {
      const srcBuild = join(reloc, "src-build");
      await cp(join(foundryRoot, "src"), join(srcBuild, "src"), { recursive: true });
      await cp(join(foundryRoot, "package.json"), join(srcBuild, "package.json"));
      await cp(join(foundryRoot, "tsconfig.json"), join(srcBuild, "tsconfig.json"));
      await cp(join(foundryRoot, "node_modules"), join(srcBuild, "node_modules"), {
        recursive: true,
      });
      execFileSync(
        "bun",
        ["build", "--compile", "src/cli.ts", "--outfile", join(reloc, "foundry")],
        { cwd: srcBuild },
      );
      await cp(join(srcBuild, "node_modules"), join(reloc, "node_modules"), { recursive: true });
      await rm(srcBuild, { recursive: true, force: true });
      const out = execFileSync(join(reloc, "foundry"), ["check", "--cwd", foundryRoot], {
        cwd: tmpdir(),
        encoding: "utf8",
      });
      assert.equal(JSON.parse(out).ok, true);
    } finally {
      await rm(reloc, { recursive: true, force: true });
    }

    // Rust #[cfg(all(unix, not(test)))], #![cfg(test)], and promoted submodule LOC delta
    const rustTmp = await mkdtemp(join(tmpdir(), "foundry-rust-loc-"));
    try {
      await writeFile(join(rustTmp, "policy.toml"), 'schema = 1\n[code]\ncore = ["src/**/*.rs"]\n');
      await mkdir(join(rustTmp, "src"), { recursive: true });
      await writeFile(
        join(rustTmp, "src/lib.rs"),
        "#[cfg(all(unix, not(test)))]\npub fn prod_fn() -> u32 { 42 }\n#[cfg(test)]\nmod helper;\n",
      );
      await writeFile(join(rustTmp, "src/helper.rs"), "pub fn extra() -> u32 { 7 }\n");
      await writeFile(join(rustTmp, "src/only_test.rs"), "#![cfg(test)]\npub fn ignored() {}\n");
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: rustTmp });
      execFileSync("git", ["config", "user.name", "T"], { cwd: rustTmp });
      execFileSync("git", ["config", "user.email", "t@e.com"], { cwd: rustTmp });
      execFileSync("git", ["add", "-A"], { cwd: rustTmp });
      execFileSync("git", ["commit", "-qm", "init"], { cwd: rustTmp });
      // Promote `mod helper;` from #[cfg(test)] to production
      await writeFile(
        join(rustTmp, "src/lib.rs"),
        "#[cfg(all(unix, not(test)))]\npub fn prod_fn() -> u32 { 42 }\nmod helper;\n",
      );
      const { computeCoreCodeDelta } = await import("../src/govkit/loc.ts");
      const delta = await computeCoreCodeDelta(rustTmp, "HEAD");
      assert.equal(delta.baseline_loc, 2);
      assert.equal(delta.current_loc, 4);
      assert.ok(delta.files.some((f) => f.path === "src/helper.rs" && f.added === 1));
    } finally {
      await rm(rustTmp, { recursive: true, force: true });
    }
  });

  test("enforces atomic PR diff budgets, pure-deletion exemption, rename accounting, and binary guards", async () => {
    assert.throws(() => policySchema.parse({ schema: 1, pr: { max_changed_files: 0 } }));
    assert.throws(() => policySchema.parse({ schema: 1, pr: { unknown_key: true } }));
    const tmp = await mkdtemp(join(tmpdir(), "foundry-pr-gate-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: tmp, encoding: "utf8" });
    const w = (p: string, s: string | Buffer) => writeFile(join(tmp, p), s);
    const nine = Array.from({ length: 9 }, (_, i) => `f${i}.cpp`);
    try {
      await w("policy.toml", "schema = 1\nsymlinks = {}\n[pr]\nmax_added_lines = 5\n");
      await mkdir(join(tmp, "src"), { recursive: true });
      for (const n of nine) await w(`src/${n}`, "int x = 1;\n");
      for (const n of nine) await w(`src/r_${n}`, "int y = 2;\n");
      const initCmds =
        "init -q -b main|config user.name T|config user.email t@e|add -A|commit -qm i";
      for (const c of initCmds.split("|")) git(...c.split(" "));
      for (const n of nine) await rm(join(tmp, "src", n));
      let rep = await checkRepositoryGovernance(tmp, { baseRef: "HEAD" });
      assert.equal(rep.ok && rep.prDiff?.pureDeletion && rep.prDiff.changedFiles === 9, true);
      git("add", "-A");
      git("commit", "-qm", "chore: delete nine dead files");
      for (const n of nine) git("mv", `src/r_${n}`, `src/m_${n}`);
      git("commit", "-qm", "refactor: rename nine files");
      rep = await checkRepositoryGovernance(tmp, { baseRef: "HEAD~1", headRef: "HEAD" });
      assert.ok(!rep.ok && rep.diagnostics.some((d) => d.includes("modifies 9 files")));
      for (const n of nine) await w(`src/empty_${n}`, "");
      rep = await checkRepositoryGovernance(tmp, { baseRef: "HEAD" });
      assert.equal(!rep.ok && rep.prDiff?.pureDeletion === false, true);
      for (const n of nine) await rm(join(tmp, "src", `empty_${n}`));
      await w(".gitattributes", "*.lock diff\n");
      git("add", ".gitattributes");
      git("commit", "-qm", "chore: force text diff");
      await w("artifact.lock", Buffer.from([0, 1, 2, 3]));
      git("add", "artifact.lock");
      git("commit", "-qm", "chore: add binary lockfile");
      rep = await checkRepositoryGovernance(tmp, { baseRef: "HEAD~1", headRef: "HEAD" });
      assert.ok(
        !rep.ok && rep.diagnostics.some((d) => d.includes("artifact.lock:1:1 [pr-binary]")),
      );
      git("rm", "-q", "artifact.lock");
      git("commit", "-qm", "chore: remove binary lockfile");
      const rDel = await checkRepositoryGovernance(tmp, { baseRef: "HEAD~1", headRef: "HEAD" });
      assert.equal(rDel.ok, true);
      await w("bun.lock", "a\nb\nc\nd\ne\nf\ng\n");
      await w("src/ok.cpp", "int a;\nint b;\n");
      assert.equal((await checkRepositoryGovernance(tmp, { baseRef: "HEAD" })).ok, true);
      await w("src/extra.cpp", "1\n2\n3\n4\n");
      rep = await checkRepositoryGovernance(tmp, { baseRef: "HEAD" });
      assert.ok(rep.diagnostics.some((d) => d.includes("[pr-size]") && d.includes("6 net lines")));
      const [s1, s2] = [git("rev-parse", "HEAD~1").trim(), git("rev-parse", "HEAD").trim()];
      for (const n of nine) git("update-index", "--add", "--cacheinfo", `160000,${s1},sub_${n}`);
      git("commit", "-qm", "chore: add nine submodules");
      for (const n of nine) git("update-index", "--cacheinfo", `160000,${s2},sub_${n}`);
      git("commit", "-qm", "chore: bump nine submodules");
      rep = await checkRepositoryGovernance(tmp, { baseRef: "HEAD~1", headRef: "HEAD" });
      assert.ok(!rep.ok && rep.diagnostics.some((d) => d.includes("modifies 9 files")));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("verifies polyglot AST decision anchors, schema rejections, symlinks, and retires gates", async () => {
    assert.throws(() => policySchema.parse({ schema: 1, decisions: { dir: "" } }));
    assert.throws(() => decisionRecordSchema.parse({ id: "X", title: "T", status: "accepted" }));
    assert.equal(
      !isInsideRepoRoot("C:\\a", "D:\\b", win32) && isInsideRepoRoot("C:\\a", "C:\\a", win32),
      true,
    );
    const tmp = await mkdtemp(join(tmpdir(), "fd-"));
    const ext = await mkdtemp(join(tmpdir(), "fx-"));
    const w = (p: string, s: string) => writeFile(join(tmp, p), s);
    const langs: [string, string, string, string][] = [
      ["src/a.cpp", "fc", "// #region h\nint fc(){return A::O;}", '// #region h\n// fc\n"fc";'],
      ["src/a.rs", "fr", "pub fn fr() {}", '// fr\nconst S: &str = "fr";'],
      ["src/a.go", "Fg", "package p\nfunc Fg() {}", 'package p\n// Fg\nconst s = "Fg"'],
      ["src/a.py", "fp", "def fp():\n  pass", '# fp\nS = "fp"'],
      ["src/a.ts", "ft", "export const ft = 1;", '// ft\nexport const s = "ft";'],
    ];
    try {
      for (const d of ["src", "docs/decisions"]) await mkdir(join(tmp, d), { recursive: true });
      await w("policy.toml", "schema = 1\nsymlinks = {}\n");
      await w("docs/n.md", "fc mentioned in prose\n");
      for (const [f, , code] of langs) await w(f, code);
      await w("docs/decisions/01.md", '+++\nid="old"\ntitle="O"\nstatus="superseded"\n+++\n');
      const anch = langs.map(([f, s]) => `"${f}#${s}"`).concat('"src/a.cpp#h"', '"src/*.hpp"');
      const h2 = 'id="no-old"\ntitle="R"\nstatus="accepted"\nkind="forbid"\nsupersedes="old"';
      const m2 = `+++\n${h2}\nanchors=[${anch}]\nretires=["src/d.c","src/a.cpp#A::O"]\n+++\n`;
      await w("docs/decisions/02.md", m2);
      const cmds = "init -q -b main|config user.name T|config user.email t@e|add -A|commit -qm i";
      for (const c of cmds.split("|")) execFileSync("git", c.split(" "), { cwd: tmp });
      await symlink("loop", join(tmp, "src/loop"));
      const b1 =
        'status="bogus"|status="accepted"\nextra=1|status="accepted"\nretires=["src/loop/sub/d.c"]';
      const b2 =
        'status="accepted"\nanchors=["docs/n.md#fc"]|status="accepted"\nretires=["src/a.cpp\\u0000"]';
      for (const b of `${b1}|${b2}`.split("|")) {
        await w("docs/decisions/bad.md", `+++\nid="b"\ntitle="B"\n${b}\n+++\n`);
        const rB = await checkRepositoryGovernance(tmp);
        assert.ok(!rB.ok && rB.diagnostics.some((d) => d.includes("bad.md:1:1 [decision-schema]")));
      }
      for (const p of ["docs/decisions/bad.md", "src/loop"]) await rm(join(tmp, p));
      await writeFile(join(ext, "e.hpp"), "int ext;\n");
      await symlink(join(ext, "e.hpp"), join(tmp, "src/ext.hpp"));
      let rep = await checkRepositoryGovernance(tmp);
      assert.ok(rep.diagnostics.some((d) => d.includes('No file matches "src/*.hpp"')));
      assert.ok(rep.diagnostics.some((d) => d.includes('[decision-retires] Retired "A::O"')));
      await unlink(join(tmp, "src/ext.hpp"));
      await w("src/ok.hpp", "int ok;\n");
      await writeFile(join(ext, "e.md"), '+++\nid="e"\ntitle="E"\nstatus="accepted"\n+++\n');
      await symlink(join(ext, "e.md"), join(tmp, "docs/decisions/03.md"));
      rep = await checkRepositoryGovernance(tmp);
      assert.ok(!rep.ok && rep.diagnostics.some((d) => d.includes("03.md:1:1 [decision-schema]")));
      await unlink(join(tmp, "docs/decisions/03.md"));
      await w("src/a.cpp", "// #region h\n// Retired A::O.\nint fc() { return 2; }\n");
      rep = await checkRepositoryGovernance(tmp, { baseRef: "HEAD" });
      assert.equal(rep.ok && rep.hitDecisions?.[0]?.id === "no-old", true);
      for (const [f, , , commentAndStr] of langs) await w(f, commentAndStr);
      rep = await checkRepositoryGovernance(tmp);
      for (const [, sym] of langs)
        assert.ok(rep.diagnostics.some((d) => d.includes(`[decision-anchor] Missing "${sym}"`)));
    } finally {
      for (const d of [tmp, ext]) await rm(d, { recursive: true, force: true });
    }
  });
});

describe("End-to-end C++20 pipeline, single-shard discovery & tamper rejection", () => {
  test("runs paired A/B, peer blocks, 1-shard merge, tamper rejection, and history SVG", {
    timeout: 60_000,
  }, async () => {
    const tmp = await mkdtemp(join(tmpdir(), "foundry-e2e-"));
    try {
      const repoDir = join(tmp, "demo-cpp");
      await scaffoldRepository({ name: "demo-cpp", lang: "cpp", targetDir: repoDir });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "tester@example.com"], { cwd: repoDir });
      execFileSync("git", ["add", "-A"], { cwd: repoDir });
      execFileSync("git", ["commit", "-qm", "feat: day-0 baseline"], { cwd: repoDir });

      assert.equal((await checkRepositoryGovernance(repoDir)).ok, true);

      const corePath = join(repoDir, "cpp/src/core.cpp");
      await writeFile(
        corePath,
        `${await readFile(corePath, "utf8")}\n// comment\nnamespace demo_cpp { int tag() noexcept { return 1; } }\n`,
      );
      const locDelta = await computeCoreCodeDelta(repoDir, "HEAD");
      assert.equal(locDelta.net, 1);
      assert.equal(locDelta.languages?.cpp?.net, 1);

      const catalog = loadConfigFile(join(repoDir, "bench/catalog.toml"), catalogSchema);
      const plan = loadConfigFile(join(repoDir, "bench/plans/local.toml"), planSchema);
      plan.pairs = 10;
      plan.warm_ms = 10;
      plan.window_ms = 40;
      plan.sample_ms = 5;

      const workerBin = join(tmp, "bin/current/worker");
      const built = await buildWorkerExecutable(repoDir, catalog, join(tmp, "build"), workerBin);
      const inv = await queryWorkerInventory(workerBin, catalog.build.worker_args);
      const cases = selectPlanCases(inv.cases, plan);
      const prov = createBuildProvenance({
        commit: "1234567890abcdef1234567890abcdef12345678",
        commit_time: "2026-12-06T10:00:00Z",
        dirty: false,
        sourceSha256: built.sourceSha256,
        binarySha256: built.binarySha256,
        compiler: inv.info.compiler,
        flags: inv.info.flags,
        isa: inv.info.isa,
      });

      // Single-shard direct directory layout test (mimicking actions/download-artifact@v4 for 1 shard)
      const singleShardDir = join(tmp, "single-shard-download");
      await runPairedRevisions({
        outDir: singleShardDir,
        catalog,
        plan,
        cases,
        baselineWorkerPath: workerBin,
        currentWorkerPath: workerBin,
        builds: { baseline: prov, current: prov },
        codeDelta: locDelta,
        shard: { index: 1, count: 1, all_cases: cases.map((c) => c.id) },
      });
      const discovered = await discoverShardBundles(singleShardDir);
      assert.deepEqual(discovered, [singleShardDir]);

      const mergedOut = join(tmp, "merged-out");
      await mergeShardBundles(discovered, mergedOut, {
        shardCount: 1,
        caseIds: cases.map((c) => c.id),
        builds: { baseline: prov, current: prov },
        headSha: prov.commit,
      });
      // Provenance tamper must throw!
      await assert.rejects(() =>
        mergeShardBundles(discovered, mergedOut, {
          shardCount: 1,
          caseIds: cases.map((c) => c.id),
          builds: { baseline: prov, current: prov },
          headSha: "deadbeef".repeat(5),
        }),
      );

      const pairedRep = await generateBundleReport(mergedOut);
      assert.equal(pairedRep.summary.measured, 1);
      assert.ok(pairedRep.summary.geomeanTimeRatio > 0);
      assert.ok(
        Math.abs(pairedRep.summary.geomeanTimeRatio * pairedRep.summary.geomeanSpeedup - 1) < 1e-3,
      );
      assert.ok(pairedRep.comparisonSvg.includes("<svg"));

      const peersDir = join(tmp, "peers-bundle");
      await runPeerBlocks({
        outDir: peersDir,
        catalog,
        plan,
        cases,
        workerPath: workerBin,
        build: prov,
        blocksCount: 3,
      });
      const histDir = join(tmp, "benchmark-data");
      const pub = await publishToHistoryDir(peersDir, histDir);
      assert.equal(existsSync(join(histDir, "preview.svg")), true);
      assert.equal(existsSync(join(histDir, pub.uarch, "index.json")), true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
