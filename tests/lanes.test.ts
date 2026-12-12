// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { discoverShardBundles, mergeShardBundles } from "../src/benchkit/bundle.ts";
import {
  type OctokitClient,
  publishCheckRun,
  publishPrComment,
  qualifyProjectLane,
} from "../src/benchkit/github.ts";
import { publishToHistoryDir } from "../src/benchkit/history.ts";
import { queryWorkerInventory } from "../src/benchkit/runner.ts";
import { catalogSchema } from "../src/benchkit/schema.ts";
import { buildWorkerExecutable } from "../src/benchkit/workspace.ts";

function extractEmbeddedPython(yamlText: string): string {
  const marker = "python3 - << 'PY' >> \"$GITHUB_OUTPUT\"\n";
  const start = yamlText.indexOf(marker);
  assert.ok(start >= 0, "embedded Python lane block must exist");
  const bodyStart = start + marker.length;
  const end = yamlText.indexOf("\n          PY", bodyStart);
  assert.ok(end > bodyStart, "embedded Python PY terminator must exist");
  const rawLines = yamlText.slice(bodyStart, end).split("\n");
  return rawLines.map((l) => (l.startsWith("          ") ? l.slice(10) : l)).join("\n");
}

describe("multi-lane CI workflows, retry shard resolution & namespace validation", () => {
  it("rejects multiline and traversal namespaces and keeps namespaced writes disjoint from root uarch previews", async () => {
    const actionYaml = await readFile(
      join(process.cwd(), ".github/actions/push-benchmark-data/action.yml"),
      "utf8",
    );
    const startIdx = actionYaml.indexOf('if [[ -n "$NAMESPACE" ]]; then');
    const endIdx = actionYaml.indexOf("gh auth setup-git");
    assert.ok(
      startIdx > 0 && endIdx > startIdx,
      "namespace validator block must exist in action.yml",
    );
    const validatorSnippet = `set -euo pipefail\n${actionYaml.slice(startIdx, endIdx)}\n`;

    const checkNs = (ns: string) =>
      spawnSync("bash", ["-c", validatorSnippet], {
        env: { ...process.env, NAMESPACE: ns },
        encoding: "utf8",
      }).status;

    assert.equal(checkNs(""), 0);
    assert.equal(checkNs("py315"), 0);
    assert.equal(checkNs("abi/py315t"), 0);
    assert.equal(checkNs("arm64-neoverse-n2"), 0);
    assert.notEqual(checkNs("py315\npy315t"), 0);
    assert.notEqual(checkNs("py315\r\npy315t"), 0);
    assert.notEqual(checkNs("py315\n../evil"), 0);
    assert.notEqual(checkNs("../escape"), 0);
    assert.notEqual(checkNs("/leading"), 0);
    assert.notEqual(checkNs("trailing/"), 0);
    assert.notEqual(checkNs("a//b"), 0);
    assert.notEqual(checkNs(".git/hooks"), 0);
    assert.notEqual(checkNs("abi/.git"), 0);

    // Verify target_dir="${hist_dir}${NAMESPACE:+/lanes/${NAMESPACE}}" leaves legacy root <uarch>/preview.svg intact
    assert.equal(/target_dir=.*\/lanes\//.test(actionYaml), true);
    const tmp = await mkdtemp(join(tmpdir(), "foundry-ns-disjoint-"));
    try {
      const writePeersBundle = async (
        dir: string,
        commit: string,
        nsVal: number,
        projTitle = "Demo",
      ) => {
        await mkdir(dir, { recursive: true });
        const prov = {
          commit,
          commit_time: "2026-12-12T00:00:00Z",
          dirty: false,
          source_sha256: "c".repeat(64),
          binary_sha256: "d".repeat(64),
          compiler: "clang",
          flags: "-O3",
          isa: "arm64",
        };
        await writeFile(
          join(dir, "manifest.json"),
          JSON.stringify({
            schema: "benchkit.manifest.v1",
            mode: "peer-blocks",
            created_at: "2026-12-12T00:00:00Z",
            project: { id: "demo", title: projTitle, repo: "o/r", primary: "v" },
            plan: { name: "continuous", pairs_or_blocks: 3, warm_ms: 1, window_or_sample_ms: 5 },
            host: {
              os: "linux",
              release: "6.8.0",
              arch: "arm64",
              uarch: "arm64-neoverse-n2",
              cpu_model: "Neoverse-N2",
              logical_cpus: 4,
              affinity: "0",
              aslr: "disabled",
            },
            builds: { current: prov },
            operations: [
              {
                id: "op",
                label: "Op",
                reference: "ref",
                unit: "calls",
                primary_display: "latency",
              },
            ],
            implementations: [
              { id: "v", label: "v", role: "primary", language: "python", stable: true },
              { id: "ref", label: "ref", role: "reference", language: "python", stable: true },
            ],
            cases: [
              {
                id: "op/k=1@serial",
                operation: "op",
                axes: { k: "1" },
                columns: ["v/serial", "ref/serial"],
                work_units: 1,
              },
            ],
          }),
        );
        const sampleLines: string[] = [];
        for (const blk of [0, 1, 2]) {
          for (const [col, slot, val] of [
            ["v/serial", 0, nsVal],
            ["v-aa/serial", 1, nsVal],
            ["ref/serial", 2, 1000],
          ] as const) {
            sampleLines.push(
              JSON.stringify({
                kind: "block",
                case_id: "op/k=1@serial",
                column: col,
                block: blk,
                slot,
                batch: 1,
                elapsed_ns: val,
                work_units: 1,
                digest: "0123456789abcdef",
                verified: true,
              }),
            );
          }
        }
        await writeFile(join(dir, "samples.jsonl"), sampleLines.join("\n").concat("\n"));
      };

      const histRoot = join(tmp, "benchmark-data");
      const rootBundle = join(tmp, "b-root");
      const laneBundle = join(tmp, "b-lane");
      await writePeersBundle(rootBundle, "1".repeat(40), 500);
      await writePeersBundle(laneBundle, "2".repeat(40), 100, "Demo 315t");

      // Legacy root publish (namespace = "")
      await publishToHistoryDir(rootBundle, histRoot);
      const legacyHostPreviewPath = join(histRoot, "arm64-neoverse-n2", "preview.svg");
      const legacyBefore = await readFile(legacyHostPreviewPath, "utf8");

      // Namespaced publish with namespace colliding with legacy host directory name ("arm64-neoverse-n2")
      const ns = "arm64-neoverse-n2";
      const targetDir = join(histRoot, "lanes", ns);
      await mkdir(targetDir, { recursive: true });
      await publishToHistoryDir(laneBundle, targetDir);

      const legacyAfter = await readFile(legacyHostPreviewPath, "utf8");
      const lanePreview = await readFile(join(targetDir, "preview.svg"), "utf8");
      assert.equal(
        legacyAfter,
        legacyBefore,
        "legacy root per-host preview.svg must remain untouched",
      );
      assert.notEqual(lanePreview, legacyBefore);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("derives distinct artifact slugs for bench/plans/quick.toml vs bench-plans-quick.toml and abi/py315 vs abi-py315", async () => {
    const prYaml = await readFile(
      join(process.cwd(), ".github/workflows/pr-benchmarks.yml"),
      "utf8",
    );
    const mainYaml = await readFile(
      join(process.cwd(), ".github/workflows/main-benchmarks.yml"),
      "utf8",
    );
    const prPy = extractEmbeddedPython(prYaml);
    const mainPy = extractEmbeddedPython(mainYaml);

    const runPy = (code: string, envVars: Record<string, string>) => {
      const res = spawnSync("python3", ["-c", code], {
        env: { ...process.env, GITHUB_RUN_ID: "77", GITHUB_RUN_ATTEMPT: "1", ...envVars },
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      return Object.fromEntries(
        res.stdout
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const eq = line.indexOf("=");
            return [line.slice(0, eq), line.slice(eq + 1)];
          }),
      );
    };

    const pr1 = runPy(prPy, {
      IN_LANE: "",
      IN_LANG: "py",
      IN_PLAN: "bench/plans/quick.toml",
      IN_PY: "3.15",
    });
    const pr2 = runPy(prPy, {
      IN_LANE: "",
      IN_LANG: "py",
      IN_PLAN: "bench-plans-quick.toml",
      IN_PY: "3.15",
    });
    const prDef = runPy(prPy, { IN_LANE: "", IN_LANG: "", IN_PLAN: "continuous", IN_PY: "" });
    assert.notEqual(pr1.prepared_artifact, pr2.prepared_artifact);
    assert.notEqual(pr1.prep_id, pr2.prep_id);
    assert.notEqual(pr1.id, pr2.id);
    assert.equal(prDef.id, "");
    assert.equal(prDef.prepared_artifact, "prepared-revisions-77-1");

    const m1 = runPy(mainPy, {
      IN_LANE: "",
      IN_NS: "abi/py315",
      IN_LANG: "py",
      IN_PLAN: "continuous",
      IN_PY: "",
    });
    const m2 = runPy(mainPy, {
      IN_LANE: "",
      IN_NS: "abi-py315",
      IN_LANG: "py",
      IN_PLAN: "continuous",
      IN_PY: "",
    });
    assert.notEqual(m1.prefix, m2.prefix);
    assert.notEqual(m1.cache_key, m2.cache_key);
  });

  it("keeps default no-lane, lane==project, and sibling ABI lanes distinct in PR comments, Check Runs, and SVG paths", async () => {
    const checks: Array<{ name: string; sha: string }> = [];
    const comments: Array<{
      id: number;
      node_id: string;
      body: string;
      minimized: boolean;
      user: { login: string };
    }> = [];
    let nextId = 1;
    const sha = "a".repeat(40);

    const octokit = {
      rest: {
        pulls: {
          get: async () => ({ data: { state: "open", head: { sha } } }),
        },
        issues: {
          listComments: async () => ({ data: comments }),
          createComment: async ({ body }: { body: string }) => {
            const id = nextId++;
            comments.push({
              id,
              node_id: `IC_${id}`,
              body,
              minimized: false,
              user: { login: "github-actions[bot]" },
            });
            return { data: { id } };
          },
          updateComment: async ({ comment_id, body }: { comment_id: number; body: string }) => {
            const c = comments.find((x) => x.id === comment_id)!;
            c.body = body;
            return { data: { id: comment_id } };
          },
        },
        checks: {
          create: async ({ name, head_sha }: { name: string; head_sha: string }) => {
            checks.push({ name, sha: head_sha });
            return { data: { id: checks.length } };
          },
        },
      },
      paginate: async () => [...comments],
      graphql: async (q: string, vars: { id: string }) => {
        const c = comments.find((x) => x.node_id === vars.id)!;
        if (q.includes("minimizeComment(")) c.minimized = true;
        if (q.includes("unminimizeComment(")) c.minimized = false;
        return { node: { isMinimized: c.minimized } };
      },
    } as unknown as OctokitClient;

    const base = qualifyProjectLane("demo", "");
    const sameAsProj = qualifyProjectLane("demo", "demo");
    const l1 = qualifyProjectLane("demo", "python-3.15");
    const l2 = qualifyProjectLane("demo", "python-3.15t");

    assert.equal(base.displayProject, "demo");
    assert.equal(base.storageProject, "demo");
    assert.equal(sameAsProj.displayProject, "demo/demo");
    assert.equal(sameAsProj.storageProject, "demo--demo");
    assert.notEqual(base.displayProject, sameAsProj.displayProject);
    assert.notEqual(base.storageProject, sameAsProj.storageProject);
    assert.notEqual(l1.displayProject, l2.displayProject);

    for (const [laneObj, body] of [
      [base, "default-lane-v1"],
      [sameAsProj, "explicit-demo-lane-v1"],
      [l1, "lane-315-v1"],
      [l2, "lane-315t-v1"],
    ] as const) {
      await publishPrComment({
        octokit,
        owner: "o",
        repo: "r",
        prNumber: 7,
        project: laneObj.displayProject,
        sha,
        markdown: body,
      });
      await publishCheckRun({
        octokit,
        owner: "o",
        repo: "r",
        project: laneObj.displayProject,
        sha,
        conclusion: "success",
        title: "ok",
        summary: body,
      });
    }

    // Rerun both default and explicit lane: demo — neither overwrites nor minimizes the other
    await publishPrComment({
      octokit,
      owner: "o",
      repo: "r",
      prNumber: 7,
      project: sameAsProj.displayProject,
      sha,
      markdown: "explicit-demo-lane-v2",
    });
    await publishPrComment({
      octokit,
      owner: "o",
      repo: "r",
      prNumber: 7,
      project: base.displayProject,
      sha,
      markdown: "default-lane-v2",
    });

    assert.equal(comments.length, 4);
    assert.equal(
      comments.every((c) => !c.minimized),
      true,
    );
    assert.ok(comments[0]!.body.includes("default-lane-v2"));
    assert.ok(comments[1]!.body.includes("explicit-demo-lane-v2"));
    assert.ok(comments[2]!.body.includes("lane-315-v1"));
    assert.ok(comments[3]!.body.includes("lane-315t-v1"));
    assert.deepEqual(
      checks.map((c) => c.name),
      [
        "Benchmarks (demo)",
        "Benchmarks (demo/demo)",
        "Benchmarks (demo/python-3.15)",
        "Benchmarks (demo/python-3.15t)",
      ],
    );
  });

  it("resolves cross-attempt retried shards per slot while rejecting missing, duplicate, or unrelated shards", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "foundry-shards-"));
    try {
      const sha = "b".repeat(40);
      const prov = {
        commit: sha,
        commit_time: "2026-12-12T00:00:00Z",
        dirty: false,
        source_sha256: "c".repeat(64),
        binary_sha256: "d".repeat(64),
        compiler: "clang",
        flags: "-O3",
        isa: "arm64",
      };
      const allCaseIds = ["op/k=1@serial", "op/k=2@serial"];
      const writeShard = async (
        dirName: string,
        shardIdx: number,
        caseId: string,
        kVal: string,
        ns: number,
        commit = sha,
      ) => {
        const d = join(tmp, "shards", dirName);
        await mkdir(d, { recursive: true });
        await writeFile(
          join(d, "manifest.json"),
          JSON.stringify({
            schema: "benchkit.manifest.v1",
            mode: "paired-revisions",
            created_at: "2026-12-12T00:00:00Z",
            project: { id: "demo", title: "Demo", repo: "o/r", primary: "v" },
            plan: { name: "continuous", pairs_or_blocks: 3, warm_ms: 1, window_or_sample_ms: 5 },
            host: {
              os: "darwin",
              release: "24.0.0",
              arch: "arm64",
              uarch: "apple-m4",
              cpu_model: "Apple M4",
              logical_cpus: 10,
              affinity: "none",
              aslr: "uncontrolled",
            },
            builds: { baseline: prov, current: { ...prov, commit } },
            operations: [
              { id: "op", label: "Op", reference: "v", unit: "calls", primary_display: "latency" },
            ],
            implementations: [
              { id: "v", label: "v", role: "primary", language: "cpp", stable: true },
            ],
            cases: [
              {
                id: caseId,
                operation: "op",
                axes: { k: kVal },
                columns: ["v/serial"],
                work_units: 1,
              },
            ],
            shard: { index: shardIdx, count: 2, all_cases: allCaseIds },
          }),
        );
        await writeFile(
          join(d, "samples.jsonl"),
          `${JSON.stringify({
            kind: "pair",
            case_id: caseId,
            pair: 0,
            order: "AB",
            batch: 1,
            work_units: 1,
            baseline_ns: ns,
            current_ns: ns,
            digest: "0123456789abcdef",
            verified: true,
          })}\n`,
        );
      };

      const prefix = "py-prep-42-1-";
      await writeShard(`${prefix}paired-shard-1-attempt-1`, 1, "op/k=1@serial", "1", 100);
      await writeShard(`${prefix}paired-shard-2-attempt-2`, 2, "op/k=2@serial", "2", 200);

      const disc1 = await discoverShardBundles(join(tmp, "shards"), prefix);
      assert.equal(disc1.length, 2);
      const out1 = join(tmp, "out1");
      await mergeShardBundles(disc1, out1, {
        shardCount: 2,
        caseIds: allCaseIds,
        builds: { baseline: prov, current: prov },
        headSha: sha,
      });

      await writeShard(`${prefix}paired-shard-1-attempt-2`, 1, "op/k=1@serial", "1", 90);
      const disc2 = await discoverShardBundles(join(tmp, "shards"), prefix);
      assert.equal(disc2.length, 2);
      assert.ok(disc2.some((p) => p.endsWith("paired-shard-1-attempt-2")));

      await writeShard("other-prep-99-1-paired-shard-1-attempt-1", 1, "op/k=1@serial", "1", 100);
      await assert.rejects(
        () => discoverShardBundles(join(tmp, "shards"), prefix),
        /Unrelated shard directory/,
      );
      await rm(join(tmp, "shards", "other-prep-99-1-paired-shard-1-attempt-1"), {
        recursive: true,
      });

      await assert.rejects(() =>
        mergeShardBundles(disc2.slice(0, 1), join(tmp, "out-missing"), {
          shardCount: 2,
          caseIds: allCaseIds,
          builds: { baseline: prov, current: prov },
          headSha: sha,
        }),
      );

      await writeShard(`${prefix}paired-shard-2-attempt-3`, 1, "op/k=1@serial", "1", 200);
      const discDup = await discoverShardBundles(join(tmp, "shards"), prefix);
      await assert.rejects(
        () =>
          mergeShardBundles(discDup, join(tmp, "out-dup"), {
            shardCount: 2,
            caseIds: allCaseIds,
            builds: { baseline: prov, current: prov },
            headSha: sha,
          }),
        /Duplicate shard index/,
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("honors FOUNDRY_PYTHON_VERSION over a regular .python-version pin and respects the pin when unset", async () => {
    const has312 = spawnSync("uv", ["python", "find", "3.12"], { encoding: "utf8" }).status === 0;
    const has315t = spawnSync("uv", ["python", "find", "3.15t"], { encoding: "utf8" }).status === 0;
    assert.equal(has312, true, "CPython 3.12 must be installed (uv python install 3.12)");
    assert.equal(has315t, true, "CPython 3.15t must be installed (uv python install 3.15t)");

    const tmp = await mkdtemp(join(tmpdir(), "foundry-py-abi-"));
    const prevPy = process.env.FOUNDRY_PYTHON_VERSION;
    try {
      const proj = join(tmp, "proj");
      await mkdir(proj, { recursive: true });
      await writeFile(join(proj, ".python-version"), "3.12\n");
      await writeFile(
        join(proj, "pyproject.toml"),
        [
          "[project]",
          'name = "abi-probe"',
          'version = "0.1.0"',
          'requires-python = ">=3.12"',
          "",
        ].join("\n"),
      );
      await writeFile(
        join(proj, "worker.py"),
        [
          "import json, sys, sysconfig",
          "for line in sys.stdin:",
          "    req = json.loads(line)",
          '    act = req.get("action")',
          '    if act == "info":',
          "        ft = bool(sysconfig.get_config_var('Py_GIL_DISABLED'))",
          '        print(json.dumps({"language": "python", "compiler": "cpython", "flags": "ft=1" if ft else "ft=0", "isa": "arm64"}), flush=True)',
          '    elif act == "list":',
          '        print(json.dumps({"cases": [{"id": "op/k=1@serial", "operation": "op", "axes": {"k": "1"}, "columns": ["v/serial"], "work_units": 1}]}), flush=True)',
          "        break",
          "",
        ].join("\n"),
      );
      const catalog = catalogSchema.parse({
        schema: 1,
        project: {
          id: "abi-probe",
          title: "ABI Probe",
          repo: "o/r",
          primary: "v",
          language: "python",
          library_paths: ["worker.py"],
        },
        build: { type: "python", uv_args: [], worker_relpath: "worker.py", worker_args: [] },
        axes: [{ id: "k", label: "K" }],
        implementations: [{ id: "v", label: "v", role: "primary", language: "python" }],
        operations: [
          { id: "op", label: "Op", reference: "v", unit: "calls", primary_display: "latency" },
        ],
      });

      process.env.FOUNDRY_PYTHON_VERSION = "3.15t";
      const ftBin = join(tmp, "out-ft/worker");
      await buildWorkerExecutable(proj, catalog, join(tmp, "b-ft"), ftBin);
      const ftInv = await queryWorkerInventory(ftBin, []);
      assert.equal(ftInv.info.flags, "ft=1");

      delete process.env.FOUNDRY_PYTHON_VERSION;
      const gilBin = join(tmp, "out-gil/worker");
      await buildWorkerExecutable(proj, catalog, join(tmp, "b-gil"), gilBin);
      const gilInv = await queryWorkerInventory(gilBin, []);
      assert.equal(gilInv.info.flags, "ft=0");
    } finally {
      if (prevPy === undefined) delete process.env.FOUNDRY_PYTHON_VERSION;
      else process.env.FOUNDRY_PYTHON_VERSION = prevPy;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
