// SPDX-License-Identifier: BSD-2-Clause

import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { inspectHost, probeHostState, selectPhysicalCores, wrapWorkerCommand } from "./host.ts";
import { command, diagnostic } from "./process.ts";
import {
  type BlockSample,
  type BuildProvenance,
  type Catalog,
  type PairSample,
  type Plan,
  type ResourceSample,
  type RunManifest,
  splitCaseId,
  type WorkerBatchReply,
  type WorkerCaseDescriptor,
  type WorkerInfoReply,
  workerBatchReplySchema,
  workerInfoReplySchema,
  workerListReplySchema,
  workerPrepareReplySchema,
} from "./schema.ts";

function shuffleWithSeed<T>(items: readonly T[], seedText: string): T[] {
  const copy = [...items];
  let state = 0x811c9dc5;
  for (let i = 0; i < seedText.length; i++) {
    state ^= seedText.charCodeAt(i);
    state = Math.imul(state, 0x01000193) >>> 0;
  }
  if (state === 0) state = 0x9e3779b9;
  for (let i = copy.length - 1; i > 0; i--) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const j = Math.floor(((state >>> 0) / 0x100000000) * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

export async function queryWorkerInventory(
  workerPath: string,
  workerArgs: readonly string[],
): Promise<{ info: WorkerInfoReply; cases: WorkerCaseDescriptor[] }> {
  let info!: WorkerInfoReply;
  let cases!: WorkerCaseDescriptor[];
  await command(`./${basename(workerPath)}`, [...workerArgs], {
    cwd: dirname(workerPath),
    env: { PYTHONDONTWRITEBYTECODE: "1" },
    interact: async (exchange) => {
      const ask = async (payload: object) => {
        const parsed = JSON.parse(await exchange(JSON.stringify(payload)));
        if (parsed && typeof parsed === "object" && "error" in parsed) {
          throw new Error(`Worker IPC failed: ${parsed.error}`);
        }
        return parsed;
      };
      info = workerInfoReplySchema.parse(await ask({ action: "info" }));
      cases = workerListReplySchema.parse(await ask({ action: "list" })).cases;
    },
  });
  return { info, cases };
}

async function runSingleWorkerSample(params: {
  workerPath: string;
  workerArgs: readonly string[];
  caseDef: WorkerCaseDescriptor;
  column: string;
  seed: number;
  warmBatches: number;
  batch: number;
  canarySeed?: number;
  cpu?: string;
  disableAslr: boolean;
}): Promise<{ reply: WorkerBatchReply; canaryDigest?: string }> {
  const wrapped = wrapWorkerCommand(`./${basename(params.workerPath)}`, params.workerArgs, {
    cpu: params.cpu,
    disableAslr: params.disableAslr,
  });
  let reply!: WorkerBatchReply;
  let canaryDigest: string | undefined;
  await command(wrapped.program, wrapped.args, {
    cwd: dirname(params.workerPath),
    interact: async (exchange) => {
      const ask = async (payload: object) => {
        const parsed = JSON.parse(await exchange(JSON.stringify(payload)));
        if (parsed && typeof parsed === "object" && "error" in parsed) {
          throw new Error(
            `Worker error on ${params.caseDef.id} (${params.column}): ${parsed.error}`,
          );
        }
        return parsed;
      };
      if (params.canarySeed !== undefined) {
        workerPrepareReplySchema.parse(
          await ask({
            action: "prepare",
            case_id: params.caseDef.id,
            column: params.column,
            seed: params.canarySeed,
          }),
        );
        const canary = workerBatchReplySchema.parse(
          await ask({ action: "batch", case_id: params.caseDef.id, batch: 1 }),
        );
        if (canary.work_units_per_call !== params.caseDef.work_units) {
          throw new Error(`Work units mismatch on canary ${params.caseDef.id}`);
        }
        canaryDigest = canary.digest;
      }
      workerPrepareReplySchema.parse(
        await ask({
          action: "prepare",
          case_id: params.caseDef.id,
          column: params.column,
          seed: params.seed,
        }),
      );
      if (params.warmBatches > 0) {
        workerBatchReplySchema.parse(
          await ask({ action: "batch", case_id: params.caseDef.id, batch: params.warmBatches }),
        );
      }
      reply = workerBatchReplySchema.parse(
        await ask({ action: "batch", case_id: params.caseDef.id, batch: params.batch }),
      );
      if (reply.work_units_per_call !== params.caseDef.work_units) {
        throw new Error(`Work units mismatch on ${params.caseDef.id}`);
      }
    },
  });
  return { reply, canaryDigest };
}

async function calibrateBatch(params: {
  workerPath: string;
  workerArgs: readonly string[];
  caseDef: WorkerCaseDescriptor;
  column: string;
  warmMs: number;
  targetSampleMs: number;
  cpu?: string;
  disableAslr: boolean;
}): Promise<{ batch: number; warmBatches: number; canaryDigest: string }> {
  const { reply: probe, canaryDigest } = await runSingleWorkerSample({
    workerPath: params.workerPath,
    workerArgs: params.workerArgs,
    caseDef: params.caseDef,
    column: params.column,
    seed: 1,
    warmBatches: 1,
    batch: 1,
    canarySeed: 99991,
    cpu: params.cpu,
    disableAslr: params.disableAslr,
  });
  const singleNs = Math.max(100, probe.elapsed_ns);
  const batch = Math.max(1, Math.min(65536, Math.round((params.targetSampleMs * 1e6) / singleNs)));
  const warmBatches = Math.max(1, Math.min(4096, Math.round((params.warmMs * 1e6) / singleNs)));
  return { batch, warmBatches, canaryDigest: canaryDigest! };
}

async function writeBundleHeader(outDir: string, manifest: RunManifest) {
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const samplesPath = join(outDir, "samples.jsonl");
  await writeFile(samplesPath, "");
  return async (rec: unknown) => {
    await appendFile(samplesPath, `${JSON.stringify(rec)}\n`);
  };
}

function toResourceRecord(
  caseId: string,
  column: string,
  res: WorkerBatchReply["resources"],
): ResourceSample | null {
  if (!res) return null;
  return {
    kind: "resource",
    case_id: caseId,
    column,
    ...(res.peak_extra_bytes !== undefined ? { peak_extra_bytes: res.peak_extra_bytes } : {}),
    ...(res.rss_bytes !== undefined ? { rss_bytes: res.rss_bytes } : {}),
    counters: res.counters ?? {},
    verified: true,
  };
}

export async function runPairedRevisions(params: {
  outDir: string;
  catalog: Catalog;
  plan: Plan;
  cases: readonly WorkerCaseDescriptor[];
  baselineWorkerPath: string;
  currentWorkerPath: string;
  builds: { baseline: BuildProvenance; current: BuildProvenance };
  cpu?: string;
  requireAslrOff?: boolean;
  codeDelta?: RunManifest["code_delta"];
  trustedChanges?: string[];
  shard?: RunManifest["shard"];
}): Promise<RunManifest> {
  const cores = selectPhysicalCores(params.cpu, 1);
  const serialCpu = cores.length ? String(cores[0]) : undefined;
  const host = inspectHost(params.cpu ?? serialCpu, params.requireAslrOff);
  const disableAslr = host.aslr === "disabled";

  const pairs = params.plan.pairs ?? params.catalog.sampling.paired.pairs;
  const warmMs = params.plan.warm_ms ?? params.catalog.sampling.paired.warm_ms;
  const windowMs = params.plan.window_ms ?? params.catalog.sampling.paired.window_ms;
  const sampleMs = Math.max(5, Math.round(windowMs / pairs));
  const perPairWarmMs = Math.max(2, Math.round(warmMs / pairs));

  const primaryImpl = params.catalog.implementations.find(
    (i) => i.id === params.catalog.project.primary,
  )!;

  const manifest: RunManifest = {
    schema: "benchkit.manifest.v1",
    mode: "paired-revisions",
    created_at: new Date().toISOString(),
    project: {
      id: params.catalog.project.id,
      title: params.catalog.project.title,
      repo: params.catalog.project.repo,
      primary: params.catalog.project.primary,
    },
    plan: {
      name: params.plan.name,
      pairs_or_blocks: pairs,
      warm_ms: warmMs,
      window_or_sample_ms: windowMs,
    },
    operations: params.catalog.operations,
    implementations: params.catalog.implementations.map((i) => ({
      id: i.id,
      label: i.label,
      role: i.role,
      language: i.language,
      stable: i.stable,
    })),
    cases: [...params.cases],
    builds: params.builds,
    host,
    ...(params.codeDelta ? { code_delta: params.codeDelta } : {}),
    trusted_changes: params.trustedChanges ?? [],
    ...(params.shard ? { shard: params.shard } : {}),
  };

  const appendRecord = await writeBundleHeader(params.outDir, manifest);

  for (const c of params.cases) {
    const { execution } = splitCaseId(c.id);
    const column = `${primaryImpl.id}/${execution}`;
    const execCpu = execution === "serial" ? serialCpu : params.cpu;

    diagnostic(`[paired] calibrating ${c.id} (${pairs} pairs)`);
    await appendRecord(probeHostState("start", c.id));

    const cal = await calibrateBatch({
      workerPath: params.currentWorkerPath,
      workerArgs: params.catalog.build.worker_args,
      caseDef: c,
      column,
      warmMs: perPairWarmMs,
      targetSampleMs: sampleMs,
      cpu: execCpu,
      disableAslr,
    });
    const baseCanary = await runSingleWorkerSample({
      workerPath: params.baselineWorkerPath,
      workerArgs: params.catalog.build.worker_args,
      caseDef: c,
      column,
      seed: 1,
      warmBatches: 0,
      batch: 1,
      canarySeed: 99991,
      cpu: execCpu,
      disableAslr,
    });
    if (primaryImpl.stable && baseCanary.canaryDigest !== cal.canaryDigest) {
      throw new Error(
        `Canary seed=99991 digest mismatch on ${c.id}: baseline=${baseCanary.canaryDigest} vs current=${cal.canaryDigest}`,
      );
    }

    let lastResources: WorkerBatchReply["resources"];
    for (let p = 0; p < pairs; p++) {
      const order: "AB" | "BA" = p % 2 === 0 ? "AB" : "BA";
      const paths =
        order === "AB"
          ? ([params.baselineWorkerPath, params.currentWorkerPath] as const)
          : ([params.currentWorkerPath, params.baselineWorkerPath] as const);

      const first = (
        await runSingleWorkerSample({
          workerPath: paths[0],
          workerArgs: params.catalog.build.worker_args,
          caseDef: c,
          column,
          seed: 1,
          warmBatches: cal.warmBatches,
          batch: cal.batch,
          cpu: execCpu,
          disableAslr,
        })
      ).reply;
      const second = (
        await runSingleWorkerSample({
          workerPath: paths[1],
          workerArgs: params.catalog.build.worker_args,
          caseDef: c,
          column,
          seed: 1,
          warmBatches: cal.warmBatches,
          batch: cal.batch,
          cpu: execCpu,
          disableAslr,
        })
      ).reply;

      const [baseReply, currReply] = order === "AB" ? [first, second] : [second, first];
      if (primaryImpl.stable && baseReply.digest !== currReply.digest) {
        throw new Error(
          `Digest mismatch on ${c.id}: baseline=${baseReply.digest} vs current=${currReply.digest}`,
        );
      }
      lastResources = currReply.resources ?? lastResources;

      const pairSample: PairSample = {
        kind: "pair",
        case_id: c.id,
        pair: p,
        order,
        baseline_ns: baseReply.elapsed_ns / cal.batch,
        current_ns: currReply.elapsed_ns / cal.batch,
        batch: cal.batch,
        work_units: c.work_units,
        digest: currReply.digest,
        verified: true,
        baseline_aux: baseReply.aux,
        current_aux: currReply.aux,
      };
      await appendRecord(pairSample);
    }

    const resRec = toResourceRecord(c.id, column, lastResources);
    if (resRec) await appendRecord(resRec);
    await appendRecord(probeHostState("end", c.id));
  }
  return manifest;
}

export async function runPeerBlocks(params: {
  outDir: string;
  catalog: Catalog;
  plan: Plan;
  cases: readonly WorkerCaseDescriptor[];
  workerPath: string;
  build: BuildProvenance;
  blocksCount?: number;
  cpu?: string;
  requireAslrOff?: boolean;
  codeDelta?: RunManifest["code_delta"];
  shard?: RunManifest["shard"];
}): Promise<RunManifest> {
  const cores = selectPhysicalCores(params.cpu, 1);
  const serialCpu = cores.length ? String(cores[0]) : undefined;
  const host = inspectHost(params.cpu ?? serialCpu, params.requireAslrOff);
  const disableAslr = host.aslr === "disabled";

  const blocks =
    params.blocksCount ?? params.plan.blocks ?? params.catalog.sampling.blocks.extended.count;
  const agreement =
    blocks <= params.catalog.sampling.blocks.short.count
      ? params.catalog.sampling.blocks.short.agreement
      : Math.max(Math.ceil((blocks * 8) / 9), blocks - 1);
  const sampleMs = params.plan.sample_ms ?? params.catalog.sampling.blocks.sample_ms;
  const warmMs = params.plan.warm_ms ?? sampleMs;

  const selectedImplIds = new Set(
    params.plan.implementations ?? params.catalog.implementations.map((i) => i.id),
  );
  selectedImplIds.add(params.catalog.project.primary);
  for (const op of params.catalog.operations) selectedImplIds.add(op.reference);

  const manifest: RunManifest = {
    schema: "benchkit.manifest.v1",
    mode: "peer-blocks",
    created_at: new Date().toISOString(),
    project: {
      id: params.catalog.project.id,
      title: params.catalog.project.title,
      repo: params.catalog.project.repo,
      primary: params.catalog.project.primary,
    },
    plan: {
      name: params.plan.name,
      pairs_or_blocks: blocks,
      agreement,
      warm_ms: warmMs,
      window_or_sample_ms: sampleMs,
    },
    operations: params.catalog.operations,
    implementations: params.catalog.implementations.map((i) => ({
      id: i.id,
      label: i.label,
      role: i.role,
      language: i.language,
      stable: i.stable,
    })),
    cases: [...params.cases],
    builds: { current: params.build },
    host,
    ...(params.codeDelta ? { code_delta: params.codeDelta } : {}),
    trusted_changes: [],
    ...(params.shard ? { shard: params.shard } : {}),
  };

  const appendRecord = await writeBundleHeader(params.outDir, manifest);

  for (const c of params.cases) {
    const { execution } = splitCaseId(c.id);
    const execCpu = execution === "serial" ? serialCpu : params.cpu;
    const activeCols = c.columns.filter((col) => selectedImplIds.has(col.split("/")[0]!));
    const primaryCol = `${params.catalog.project.primary}/${execution}`;
    const primaryAaCol = `${params.catalog.project.primary}-aa/${execution}`;
    if (!activeCols.includes(primaryCol)) continue;

    diagnostic(`[peers] measuring ${c.id} across ${activeCols.length} columns (${blocks} blocks)`);
    await appendRecord(probeHostState("start", c.id));

    const calByCol = new Map<string, { batch: number; warmBatches: number }>();
    let expectedCanary: string | undefined;
    for (const col of activeCols) {
      const cal = await calibrateBatch({
        workerPath: params.workerPath,
        workerArgs: params.catalog.build.worker_args,
        caseDef: c,
        column: col,
        warmMs: Math.max(5, Math.round(warmMs / blocks)),
        targetSampleMs: sampleMs,
        cpu: execCpu,
        disableAslr,
      });
      const implMeta = params.catalog.implementations.find((i) => i.id === col.split("/")[0]!);
      if (implMeta?.stable) {
        if (!expectedCanary) expectedCanary = cal.canaryDigest;
        else if (expectedCanary !== cal.canaryDigest) {
          throw new Error(
            `Canary seed=99991 mismatch on ${c.id} (${col}): ${cal.canaryDigest} != ${expectedCanary}`,
          );
        }
      }
      calByCol.set(col, cal);
    }
    calByCol.set(primaryAaCol, calByCol.get(primaryCol)!);

    const schedulePool = [...activeCols, primaryAaCol];
    const latestResources = new Map<string, WorkerBatchReply["resources"]>();

    for (let b = 0; b < blocks; b++) {
      const order = shuffleWithSeed(schedulePool, `${c.id}:block:${b}`);
      let canonicalDigest: string | undefined;
      for (const [slot, col] of order.entries()) {
        const realCol = col === primaryAaCol ? primaryCol : col;
        const cal = calByCol.get(col)!;
        const { reply } = await runSingleWorkerSample({
          workerPath: params.workerPath,
          workerArgs: params.catalog.build.worker_args,
          caseDef: c,
          column: realCol,
          seed: 1,
          warmBatches: cal.warmBatches,
          batch: cal.batch,
          cpu: execCpu,
          disableAslr,
        });
        const implMeta = params.catalog.implementations.find(
          (i) => i.id === realCol.split("/")[0]!,
        );
        if (implMeta?.stable) {
          if (!canonicalDigest) canonicalDigest = reply.digest;
          else if (canonicalDigest !== reply.digest) {
            throw new Error(
              `Cross-implementation digest mismatch on ${c.id} (${realCol}): ${reply.digest} != ${canonicalDigest}`,
            );
          }
        }
        if (col !== primaryAaCol && reply.resources) latestResources.set(col, reply.resources);
        const sample: BlockSample = {
          kind: "block",
          case_id: c.id,
          column: col,
          block: b,
          slot,
          batch: cal.batch,
          elapsed_ns: reply.elapsed_ns,
          work_units: c.work_units,
          digest: reply.digest,
          verified: true,
          aux: reply.aux,
        };
        await appendRecord(sample);
      }
    }

    for (const [col, res] of latestResources) {
      const rec = toResourceRecord(c.id, col, res);
      if (rec) await appendRecord(rec);
    }
    await appendRecord(probeHostState("end", c.id));
  }
  return manifest;
}
