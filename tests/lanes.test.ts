// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
    assert.equal(checkNs("abi/arm64-neoverse-n2"), 0);
    assert.notEqual(checkNs("py315\npy315t"), 0);
    assert.notEqual(checkNs("py315\r\npy315t"), 0);
    assert.notEqual(checkNs("py315\n../evil"), 0);
    assert.notEqual(checkNs("../escape"), 0);
    assert.notEqual(checkNs("/leading"), 0);
    assert.notEqual(checkNs("trailing/"), 0);
    assert.notEqual(checkNs("a//b"), 0);
    assert.notEqual(checkNs(".git/hooks"), 0);
    assert.notEqual(checkNs("abi/.git"), 0);
    assert.notEqual(checkNs("_lanes"), 0);
    assert.notEqual(checkNs("_root"), 0);
    assert.notEqual(checkNs("abi/_root"), 0);

    const runMarker = "      run: |\n";
    const runStart = actionYaml.indexOf(runMarker);
    assert.ok(runStart > 0, "action.yml run block must exist");
    const actionRunScript = actionYaml
      .slice(runStart + runMarker.length)
      .split("\n")
      .map((line) => (line.startsWith("        ") ? line.slice(8) : line))
      .join("\n");
    const tmp = await mkdtemp(join(tmpdir(), "foundry-ns-disjoint-"));
    try {
      const writePeersBundle = async (
        dir: string,
        commit: string,
        nsVal: number,
        projTitle = "Demo",
        uarchName = "arm64-neoverse-n2",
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
              uarch: uarchName,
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

      // Verify host.uarch === "lanes" and "_lanes" both publish complete histories cleanly
      for (const reservedHost of ["lanes", "_lanes"]) {
        const bDir = join(tmp, `b-host-${reservedHost}`);
        const hDir = join(tmp, `h-host-${reservedHost}`);
        await writePeersBundle(bDir, "9".repeat(40), 250, `Host ${reservedHost}`, reservedHost);
        await publishToHistoryDir(bDir, hDir);
        const mappedDir = join(hDir, `uarch-${reservedHost}`);
        const idxJson = JSON.parse(await readFile(join(mappedDir, "index.json"), "utf8"));
        assert.equal(idxJson.uarch, reservedHost);
        const hostPreview = await readFile(join(mappedDir, "preview.svg"), "utf8");
        assert.ok(hostPreview.includes("<svg"));
      }

      // Execute push-benchmark-data/action.yml end-to-end against a real local bare Git repository
      const bareOrigin = join(tmp, "origin.git");
      assert.equal(spawnSync("git", ["init", "--bare", "-q", bareOrigin]).status, 0);
      const shimsDir = join(tmp, "shims");
      const runnerTemp = join(tmp, "runner-temp");
      await mkdir(shimsDir, { recursive: true });
      await mkdir(runnerTemp, { recursive: true });
      const ghShim = join(shimsDir, "gh");
      const foundryShim = join(shimsDir, "foundry");
      const cliEntry = join(process.cwd(), "src/cli.ts");
      await writeFile(ghShim, "#!/usr/bin/env bash\nexit 0\n");
      await writeFile(foundryShim, `#!/usr/bin/env bash\nexec bun "${cliEntry}" "$@"\n`);
      await chmod(ghShim, 0o755);
      await chmod(foundryShim, 0o755);

      const gitConfig = join(tmp, "gitconfig");
      await writeFile(
        gitConfig,
        `[url "${bareOrigin}"]\n\tinsteadOf = https://github.com/o/r.git\n`,
      );

      const runAction = (bundleDir: string, ns: string, sha: string, script = actionRunScript) => {
        const res = spawnSync("bash", ["-c", script], {
          cwd: tmp,
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${shimsDir}:${process.env.PATH ?? ""}`,
            GIT_CONFIG_GLOBAL: gitConfig,
            GIT_CONFIG_NOSYSTEM: "1",
            GH_TOKEN: "test-token",
            GITHUB_REPOSITORY: "o/r",
            GITHUB_SHA: sha,
            RUNNER_TEMP: runnerTemp,
            BUNDLE_DIR: bundleDir,
            SUMMARY: `test-${ns || "root"}`,
            NAMESPACE: ns,
          },
        });
        assert.equal(res.status, 0, `action failed (${ns}): ${res.stderr}`);
      };

      const gitShow = (gitDir: string, treePath: string) => {
        const res = spawnSync(
          "git",
          [`--git-dir=${gitDir}`, "show", `benchmark-data:${treePath}`],
          {
            encoding: "utf8",
          },
        );
        assert.equal(res.status, 0, `missing ${treePath}: ${res.stderr}`);
        return res.stdout;
      };

      const rootBundle = join(tmp, "b-root");
      const hostNameLaneBundle = join(tmp, "b-host-collide");
      const parentLaneBundle1 = join(tmp, "b-abi-1");
      const childLaneBundle = join(tmp, "b-abi-child");
      const parentLaneBundle2 = join(tmp, "b-abi-2");
      await writePeersBundle(rootBundle, "1".repeat(40), 500, "Legacy Root");
      await writePeersBundle(hostNameLaneBundle, "2".repeat(40), 100, "Lane HostName");
      await writePeersBundle(parentLaneBundle1, "3".repeat(40), 200, "Lane ABI Parent");
      await writePeersBundle(childLaneBundle, "4".repeat(40), 350, "Lane ABI Child");
      await writePeersBundle(parentLaneBundle2, "5".repeat(40), 180, "Lane ABI Parent");

      runAction(rootBundle, "", "1".repeat(40));
      const legacyBefore = gitShow(bareOrigin, "arm64-neoverse-n2/preview.svg");
      assert.ok(legacyBefore.includes("Legacy Root"));

      runAction(hostNameLaneBundle, "arm64-neoverse-n2", "2".repeat(40));
      // Parent -> child AND child -> parent re-publish must keep both previews strictly isolated
      runAction(parentLaneBundle1, "abi", "3".repeat(40));
      const parentPreview1 = gitShow(bareOrigin, "_lanes/abi/_root/arm64-neoverse-n2/preview.svg");
      assert.ok(parentPreview1.includes("Lane ABI Parent"));

      runAction(childLaneBundle, "abi/arm64-neoverse-n2", "4".repeat(40));
      const childPreview1 = gitShow(bareOrigin, "_lanes/abi/arm64-neoverse-n2/_root/preview.svg");
      assert.ok(childPreview1.includes("Lane ABI Child"));
      assert.equal(
        gitShow(bareOrigin, "_lanes/abi/_root/arm64-neoverse-n2/preview.svg"),
        parentPreview1,
        "child namespace abi/arm64-neoverse-n2 must not overwrite parent abi per-host preview",
      );

      runAction(parentLaneBundle2, "abi", "5".repeat(40));
      assert.equal(
        gitShow(bareOrigin, "_lanes/abi/arm64-neoverse-n2/_root/preview.svg"),
        childPreview1,
        "parent namespace abi re-publish must not overwrite child namespace preview",
      );
      assert.equal(
        gitShow(bareOrigin, "arm64-neoverse-n2/preview.svg"),
        legacyBefore,
        "legacy root per-host preview.svg must remain untouched",
      );
      assert.ok(
        gitShow(bareOrigin, "_lanes/arm64-neoverse-n2/_root/preview.svg").includes("Lane HostName"),
      );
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

    const prYaml = await readFile(
      join(process.cwd(), ".github/workflows/pr-benchmarks.yml"),
      "utf8",
    );
    const prPy = extractEmbeddedPython(prYaml);
    const derivePrLabel = (envVars: Record<string, string>) => {
      const res = spawnSync("python3", ["-c", prPy], {
        env: { ...process.env, GITHUB_RUN_ID: "88", GITHUB_RUN_ATTEMPT: "1", ...envVars },
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      const match = res.stdout.split("\n").find((l) => l.startsWith("label="));
      return match ? match.slice("label=".length) : "";
    };

    const derivedLabel315 = derivePrLabel({
      IN_LANE: "",
      IN_LANG: "",
      IN_PLAN: "continuous",
      IN_PY: "3.15",
    });
    const explicitLabel315 = derivePrLabel({
      IN_LANE: "3.15",
      IN_LANG: "",
      IN_PLAN: "continuous",
      IN_PY: "3.15t",
    });
    const spoofedAutoExplicit = derivePrLabel({
      IN_LANE: derivedLabel315,
      IN_LANG: "",
      IN_PLAN: "continuous",
      IN_PY: "3.15t",
    });

    const base = qualifyProjectLane("demo", "");
    const sameAsProj = qualifyProjectLane("demo", "lane:demo");
    const l1 = qualifyProjectLane("demo", "lane:python-3.15");
    const l2 = qualifyProjectLane("demo", "lane:python-3.15t");
    const auto315 = qualifyProjectLane("demo", derivedLabel315);
    const exp315 = qualifyProjectLane("demo", explicitLabel315);
    const spoof315 = qualifyProjectLane("demo", spoofedAutoExplicit);
    assert.notEqual(auto315.displayProject, exp315.displayProject);
    assert.notEqual(auto315.storageProject, exp315.storageProject);
    assert.notEqual(auto315.displayProject, spoof315.displayProject);
    assert.notEqual(auto315.storageProject, spoof315.storageProject);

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
      [auto315, "derived-315-v1"],
      [exp315, "explicit-315-v1"],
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

    await publishPrComment({
      octokit,
      owner: "o",
      repo: "r",
      prNumber: 7,
      project: auto315.displayProject,
      sha,
      markdown: "derived-315-v2",
    });

    assert.equal(comments.length, 6);
    assert.equal(
      comments.every((c) => !c.minimized),
      true,
    );
    assert.ok(comments[0]!.body.includes("default-lane-v2"));
    assert.ok(comments[1]!.body.includes("explicit-demo-lane-v2"));
    assert.ok(comments[2]!.body.includes("lane-315-v1"));
    assert.ok(comments[3]!.body.includes("lane-315t-v1"));
    assert.ok(comments[4]!.body.includes("derived-315-v2"));
    assert.ok(comments[5]!.body.includes("explicit-315-v1"));
    assert.deepEqual(
      checks.map((c) => c.name),
      [
        "Benchmarks (demo)",
        "Benchmarks (demo/demo)",
        "Benchmarks (demo/python-3.15)",
        "Benchmarks (demo/python-3.15t)",
        `Benchmarks (${auto315.displayProject})`,
        "Benchmarks (demo/3.15)",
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

      // Legacy v1 shard inputs stay distinguishable on read and are never promoted to artifact_sha256.
      const merged = JSON.parse(await readFile(join(out1, "manifest.json"), "utf8"));
      assert.equal(merged.builds.current.binary_sha256, prov.binary_sha256);
      assert.ok(!("artifact_sha256" in merged.builds.current));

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
