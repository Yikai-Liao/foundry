// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  buildWorkerExecutable,
  catalogSchema,
  loadConfigFile,
  queryWorkerInventory,
  workerBatchReplySchema,
} from "../src/benchkit/index.ts";
import { type ScaffoldLang, scaffoldRepository } from "../src/bootstrap/scaffold.ts";
import { checkRepositoryGovernance } from "../src/govkit/index.ts";

function sendWorkerLines(bin: string, args: string[], lines: string[]) {
  const res = spawnSync(bin, args, {
    input: `${lines.join("\n")}\n`,
    encoding: "utf8",
  });
  const parsed = res.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  return { status: res.status, replies: parsed };
}

describe("Multi-language Day-0 scaffolds & adversarial IPC hardening (C++, Rust, Go, Python)", () => {
  for (const lang of ["cpp", "rust", "go", "py-cpp"] as ScaffoldLang[]) {
    test(`bootstrap --lang ${lang} passes govkit, native tests, and strict IPC checks`, {
      timeout: 60_000,
    }, async () => {
      const tmp = await mkdtemp(join(tmpdir(), `foundry-sdk-${lang}-`));
      try {
        const name = `demo_${lang.replace("-", "_")}`;
        const repoDir = join(tmp, name);
        await scaffoldRepository({ name, lang, targetDir: repoDir });
        if (lang === "py-cpp") {
          execFileSync("uv", ["lock"], { cwd: repoDir });
        }
        execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });

        const gov = await checkRepositoryGovernance(repoDir);
        assert.equal(gov.ok, true, `${lang} govkit failed:\n${gov.diagnostics.join("\n")}`);

        if (lang === "rust") {
          execFileSync("cargo", ["test", "--quiet"], { cwd: repoDir });
        } else if (lang === "go") {
          execFileSync("go", ["test", "./go/..."], { cwd: repoDir });
        } else if (lang === "py-cpp") {
          execFileSync("uv", ["run", "python", "-m", "unittest", "discover", "-s", "tests"], {
            cwd: repoDir,
          });
        }

        const catalog = loadConfigFile(join(repoDir, "bench/catalog.toml"), catalogSchema);
        const workerBin = join(tmp, "worker-bin/worker");
        await buildWorkerExecutable(repoDir, catalog, join(tmp, "build"), workerBin);
        if (lang === "py-cpp") {
          // Verify Python worker bundle stays self-contained after snapshot/source checkout deletion.
          await rm(repoDir, { recursive: true, force: true });
        }
        const inv = await queryWorkerInventory(workerBin, catalog.build.worker_args);
        assert.equal(inv.cases.length, 1);
        const caseId = inv.cases[0]!.id;
        const primaryCol = `${name}/serial`;

        // 1. Valid escaped JSON + schema parse + seed sensitivity check (seed=1 vs seed=99991 must differ!)
        const s1 = sendWorkerLines(workerBin, catalog.build.worker_args, [
          JSON.stringify({ action: "prepare", case_id: caseId, column: primaryCol, seed: 1 }),
          JSON.stringify({ action: "batch", case_id: caseId, batch: 2 }),
        ]);
        assert.equal(s1.status, 0);
        assert.equal(workerBatchReplySchema.parse(s1.replies[1]).resources?.peak_extra_bytes, 0);
        const sCanary = sendWorkerLines(workerBin, catalog.build.worker_args, [
          JSON.stringify({ action: "prepare", case_id: caseId, column: primaryCol, seed: 99991 }),
          JSON.stringify({ action: "batch", case_id: caseId, batch: 2 }),
        ]);
        assert.equal(sCanary.status, 0);
        assert.notEqual(
          s1.replies[1].digest,
          sCanary.replies[1].digest,
          `${lang} worker digest did not vary with canary seed`,
        );

        // 2. Adversarial JSON: embedded `"seed":999` inside earlier string field + batch=0 rejection
        const badCol = sendWorkerLines(workerBin, catalog.build.worker_args, [
          `{"column":"fake\\"seed\\":999","action":"prepare","case_id":"${caseId}","seed":1}`,
        ]);
        assert.notEqual(badCol.status, 0);
        assert.ok("error" in badCol.replies[0]);

        const zeroBatch = sendWorkerLines(workerBin, catalog.build.worker_args, [
          JSON.stringify({ action: "prepare", case_id: caseId, column: primaryCol, seed: 1 }),
          JSON.stringify({ action: "batch", case_id: caseId, batch: 0 }),
        ]);
        assert.notEqual(zeroBatch.status, 0);
        assert.ok("error" in zeroBatch.replies.at(-1));
      } finally {
        await rm(tmp, { recursive: true, force: true });
      }
    });
  }
});
