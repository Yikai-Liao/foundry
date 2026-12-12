// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  manifestSchema,
  type RunManifest,
  type SampleRecord,
  sampleRecordSchema,
} from "./schema.ts";

export async function readRunBundle(
  bundleDir: string,
): Promise<{ manifest: RunManifest; records: SampleRecord[] }> {
  const manifestRaw = JSON.parse(await readFile(join(bundleDir, "manifest.json"), "utf8"));
  const manifest = manifestSchema.parse(manifestRaw);
  const lines = (await readFile(join(bundleDir, "samples.jsonl"), "utf8"))
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) throw new Error(`RunBundle ${bundleDir} has empty samples.jsonl`);
  const caseSet = new Set(manifest.cases.map((c) => c.id));
  const records = lines.map((line, idx) => {
    let rec: SampleRecord;
    try {
      rec = sampleRecordSchema.parse(JSON.parse(line));
    } catch (err) {
      throw new Error(
        `Invalid sample at ${bundleDir}/samples.jsonl:${idx + 1}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const recCaseId = rec.kind === "host_probe" ? rec.group : rec.case_id;
    if (!caseSet.has(recCaseId)) {
      throw new Error(`Sample at line ${idx + 1} references undeclared case "${recCaseId}"`);
    }
    return rec;
  });
  return { manifest, records };
}

/**
 * Discover shard RunBundles downloaded by `actions/download-artifact`:
 * supports both single-artifact direct extraction (`dir/manifest.json`) and multi-shard subdirs.
 */
export async function discoverShardBundles(
  dir: string,
  expectedPrefix?: string,
): Promise<string[]> {
  const prefix = expectedPrefix?.trim() || "";
  if (!prefix && existsSync(join(dir, "manifest.json"))) return [dir];
  const entries = await readdir(dir, { withFileTypes: true });
  const direct: string[] = [];
  const bySlot = new Map<string, { attempt: number; path: string }>();
  const attemptRe = /^(.+-paired-shard-\d+)-attempt-(\d+)$/;

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (prefix && !e.name.startsWith(`${prefix}paired-shard-`)) {
      throw new Error(
        `Unrelated shard directory "${e.name}" (expected prefix "${prefix}paired-shard-")`,
      );
    }
    const fullPath = join(dir, e.name);
    if (!existsSync(join(fullPath, "manifest.json"))) {
      if (prefix) {
        throw new Error(`Incomplete shard artifact "${e.name}" is missing manifest.json`);
      }
      continue;
    }
    const m = attemptRe.exec(e.name);
    if (m) {
      const slot = m[1]!;
      const attempt = Number(m[2]!);
      const prev = bySlot.get(slot);
      if (!prev || attempt > prev.attempt) {
        bySlot.set(slot, { attempt, path: fullPath });
      }
    } else {
      direct.push(fullPath);
    }
  }
  return [...direct, ...[...bySlot.values()].map((v) => v.path)].sort();
}

export interface PreparedExpectation {
  shardCount: number;
  caseIds: readonly string[];
  builds: RunManifest["builds"];
  headSha?: string;
  requireAslrDisabled?: boolean;
}

/** Merge and validate disjoint CI shard RunBundles into a complete RunBundle v1. */
export async function mergeShardBundles(
  shardDirs: readonly string[],
  outDir: string,
  expected?: PreparedExpectation,
): Promise<void> {
  if (!shardDirs.length) throw new Error("No shard directories supplied to merge");
  const loaded = await Promise.all(shardDirs.map((d) => readRunBundle(d)));
  const first = loaded[0]!.manifest;
  const expectedCount = expected?.shardCount ?? first.shard?.count ?? loaded.length;
  if (loaded.length !== expectedCount) {
    throw new Error(`Expected ${expectedCount} shards, found ${loaded.length}`);
  }

  const canonicalMeta = JSON.stringify({
    project: first.project,
    plan: first.plan,
    builds: expected?.builds ?? first.builds,
    operations: first.operations,
    implementations: first.implementations,
    code_delta: first.code_delta,
    trusted_changes: first.trusted_changes,
  });

  const seenIndices = new Set<number>();
  const seenCases = new Set<string>();
  const mergedCases = [];
  const mergedRecords: SampleRecord[] = [];

  for (const { manifest, records } of loaded) {
    const thisMeta = JSON.stringify({
      project: manifest.project,
      plan: manifest.plan,
      builds: manifest.builds,
      operations: manifest.operations,
      implementations: manifest.implementations,
      code_delta: manifest.code_delta,
      trusted_changes: manifest.trusted_changes,
    });
    if (thisMeta !== canonicalMeta) {
      throw new Error("Shard provenance mismatch across downloaded benchmark artifacts");
    }
    if (expected?.headSha && manifest.builds.current?.commit !== expected.headSha) {
      throw new Error(
        `Shard head commit ${manifest.builds.current?.commit} does not match expected ${expected.headSha}`,
      );
    }
    if (
      expected?.requireAslrDisabled &&
      manifest.host.os === "linux" &&
      manifest.host.aslr !== "disabled"
    ) {
      throw new Error("Linux CI shard ran without ASLR disabled (`setarch -R`)");
    }
    if (manifest.shard) {
      if (seenIndices.has(manifest.shard.index)) {
        throw new Error(`Duplicate shard index ${manifest.shard.index}`);
      }
      seenIndices.add(manifest.shard.index);
    } else if (expected) {
      throw new Error("Expected sharded manifest metadata on CI shard bundle");
    }
    for (const c of manifest.cases) {
      if (seenCases.has(c.id)) throw new Error(`Overlapping case ${c.id} across shards`);
      seenCases.add(c.id);
      mergedCases.push(c);
    }
    mergedRecords.push(...records);
  }
  if (expected && seenIndices.size !== expectedCount) {
    throw new Error(`Expected ${expectedCount} distinct shard indices, got ${seenIndices.size}`);
  }

  const expectedAll = expected?.caseIds ?? first.shard?.all_cases ?? mergedCases.map((c) => c.id);
  if (
    mergedCases.length !== expectedAll.length ||
    mergedCases
      .map((c) => c.id)
      .sort()
      .join("\n") !== [...expectedAll].sort().join("\n")
  ) {
    throw new Error("Merged shards do not cover the complete prepared case inventory");
  }

  const fullManifest: RunManifest = {
    ...first,
    cases: mergedCases.sort((a, b) => a.id.localeCompare(b.id)),
  };
  delete fullManifest.shard;
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "manifest.json"), `${JSON.stringify(fullManifest, null, 2)}\n`);
  await writeFile(
    join(outDir, "samples.jsonl"),
    `${mergedRecords.map((r) => JSON.stringify(r)).join("\n")}\n`,
  );
}
