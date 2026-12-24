// SPDX-License-Identifier: BSD-2-Clause

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

export function decodeConfig(text: string, filename: string): unknown {
  const extension = extname(filename).toLowerCase();
  if (extension !== ".json" && extension !== ".toml") {
    throw new Error(`Unsupported configuration format: ${filename}; expected .json or .toml`);
  }
  try {
    return extension === ".json" ? JSON.parse(text) : parseToml(text);
  } catch (cause) {
    throw new Error(
      `Cannot parse ${filename}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

export function loadConfigFile<T>(path: string, schema: z.ZodType<T>): T {
  return schema.parse(decodeConfig(readFileSync(path, "utf8"), path));
}

const nonempty = z.string().min(1);
const positiveInt = z.number().int().positive();
const nonnegInt = z.number().int().nonnegative();
const finitePositive = z.number().finite().positive();

export type Execution = "serial" | `t${number}`;

export function parseExecution(value: string): Execution {
  if (value === "serial") return "serial";
  const match = /^t([1-9]\d*)$/.exec(value);
  if (match) {
    const threads = Number(match[1]);
    if (Number.isSafeInteger(threads) && threads <= 1024) return `t${threads}`;
  }
  throw new Error(`Invalid execution "${value}"; expected "serial" or "t<N>"`);
}

export function executionThreads(execution: Execution): number | undefined {
  return execution === "serial" ? undefined : Number(execution.slice(1));
}

export const executionSchema = z.custom<Execution>((val) => {
  if (typeof val !== "string") return false;
  try {
    parseExecution(val);
    return true;
  } catch {
    return false;
  }
});

export function formatCaseId(
  operation: string,
  axisValues: readonly string[],
  execution: Execution,
): string {
  const parts = [operation, ...axisValues];
  if (parts.some((p) => !p || p.includes("/") || p.includes("@") || /\s/.test(p))) {
    throw new Error(`Invalid case ID segment in ${JSON.stringify(parts)}`);
  }
  return `${parts.join("/")}@${execution}`;
}

export function splitCaseId(caseId: string): {
  operation: string;
  axisValues: string[];
  execution: Execution;
} {
  const at = caseId.lastIndexOf("@");
  if (at <= 0) throw new Error(`Case ID "${caseId}" missing "@<execution>" suffix`);
  const execution = parseExecution(caseId.slice(at + 1));
  const segments = caseId.slice(0, at).split("/");
  if (segments.length < 1 || segments.some((s) => !s)) {
    throw new Error(`Invalid case ID path in "${caseId}"`);
  }
  const [operation, ...axisValues] = segments;
  return { operation: operation!, axisValues, execution };
}

export const languageSchema = z.enum(["cpp", "rust", "go", "python", "ts"]);

export const auxMetricDefSchema = z.strictObject({
  id: nonempty,
  label: nonempty,
  unit: z.enum(["ns", "us", "ms", "bytes", "count", "ratio"]),
  lower_is_better: z.boolean().default(true),
});

export const unitSchema = z.enum(["bytes", "items", "calls", "ops"]);

export const operationDefSchema = z.strictObject({
  id: nonempty,
  label: nonempty,
  reference: nonempty,
  parallel_reference: nonempty.optional(),
  unit: unitSchema.default("calls"),
  primary_display: z.enum(["throughput", "latency"]).default("latency"),
  description: z.string().default(""),
  aux_metrics: z.array(auxMetricDefSchema).default([]),
});

const DEFAULT_SAMPLING = {
  paired: { warm_ms: 250, window_ms: 1000, pairs: 30 },
  blocks: {
    short: { count: 3, agreement: 3 },
    extended: { count: 9, agreement: 8 },
    sample_ms: 25,
  },
} as const;

export const catalogSchema = z
  .strictObject({
    schema: z.literal(1),
    project: z.strictObject({
      id: nonempty,
      title: nonempty,
      repo: nonempty,
      primary: nonempty,
      language: languageSchema,
      library_paths: z.array(nonempty).min(1),
    }),
    build: z.strictObject({
      type: z.enum(["cmake", "cargo", "go", "python", "custom"]),
      worker_relpath: nonempty,
      worker_args: z.array(z.string()).default(["--worker"]),
      cmake_target: nonempty.optional(),
      cmake_flags: z.array(z.string()).default([]),
      cargo_package: nonempty.optional(),
      cargo_bin: nonempty.optional(),
      cargo_features: z.array(z.string()).default([]),
      go_dir: nonempty.optional(),
      go_pkg: nonempty.optional(),
      uv_args: z.array(nonempty).default([]),
      custom_build_cmd: z.array(nonempty).optional(),
    }),
    sampling: z
      .strictObject({
        paired: z
          .strictObject({
            warm_ms: positiveInt.default(DEFAULT_SAMPLING.paired.warm_ms),
            window_ms: positiveInt.default(DEFAULT_SAMPLING.paired.window_ms),
            pairs: z.number().int().min(10).max(100).default(DEFAULT_SAMPLING.paired.pairs),
          })
          .default(DEFAULT_SAMPLING.paired),
        blocks: z
          .strictObject({
            short: z
              .strictObject({ count: positiveInt, agreement: positiveInt })
              .default(DEFAULT_SAMPLING.blocks.short),
            extended: z
              .strictObject({ count: positiveInt, agreement: positiveInt })
              .default(DEFAULT_SAMPLING.blocks.extended),
            sample_ms: positiveInt.default(DEFAULT_SAMPLING.blocks.sample_ms),
          })
          .default(DEFAULT_SAMPLING.blocks),
      })
      .default(DEFAULT_SAMPLING),
    axes: z.array(z.strictObject({ id: nonempty, label: nonempty })),
    implementations: z
      .array(
        z.strictObject({
          id: nonempty,
          label: nonempty,
          role: z.enum(["primary", "reference", "peer", "composition"]),
          language: languageSchema,
          stable: z.boolean().default(true),
        }),
      )
      .min(1),
    operations: z.array(operationDefSchema).min(1),
  })
  .refine(
    (cat) => cat.implementations.some((impl) => impl.id === cat.project.primary),
    "project.primary must reference a declared implementation",
  )
  .refine(
    (cat) =>
      cat.operations.every((op) => cat.implementations.some((impl) => impl.id === op.reference)),
    "Every operation.reference must reference a declared implementation",
  );

export type Catalog = z.infer<typeof catalogSchema>;

export const planRuleSchema = z.strictObject({
  operation: nonempty.optional(),
  axes: z.record(z.string(), z.array(nonempty)).optional(),
  executions: z.array(executionSchema).optional(),
});

export const planSchema = z.strictObject({
  schema: z.literal(1),
  name: nonempty,
  implementations: z.array(nonempty).optional(),
  executions: z.array(executionSchema).default(["serial"]),
  pairs: z.number().int().min(10).max(100).optional(),
  blocks: positiveInt.optional(),
  warm_ms: positiveInt.optional(),
  window_ms: positiveInt.optional(),
  sample_ms: positiveInt.optional(),
  shards: positiveInt.optional(),
  include: z.array(planRuleSchema).min(1),
  exclude: z.array(planRuleSchema).default([]),
});

export type Plan = z.infer<typeof planSchema>;

export const workerInfoReplySchema = z.strictObject({
  language: languageSchema,
  compiler: nonempty,
  flags: z.string(),
  isa: nonempty.default("generic"),
});

export const workerCaseDescriptorSchema = z
  .strictObject({
    id: nonempty,
    operation: nonempty,
    axes: z.record(z.string(), nonempty),
    work_units: positiveInt,
    unit: unitSchema.optional(),
    columns: z.array(nonempty).min(1),
  })
  .refine((c) => {
    try {
      return splitCaseId(c.id).operation === c.operation;
    } catch {
      return false;
    }
  }, "Case descriptor id must follow <operation>/<axes>@<execution> and match operation");

export const workerListReplySchema = z.strictObject({
  cases: z.array(workerCaseDescriptorSchema),
});

export const workerPrepareReplySchema = z.strictObject({
  id: nonempty,
  work_units: positiveInt,
  ready: z.literal(true),
});

export const digestSchema = z
  .string()
  .transform((s) => s.toLowerCase())
  .pipe(
    z.string().regex(/^[0-9a-f]{16,64}$/, "Expected 16..64 lowercase hex digest from verification"),
  );

export const workerBatchReplySchema = z.strictObject({
  elapsed_ns: finitePositive,
  batch: positiveInt,
  work_units_per_call: positiveInt,
  digest: digestSchema,
  verified: z.literal(true),
  aux: z.record(z.string(), z.number().finite()).default({}),
  resources: z
    .strictObject({
      peak_extra_bytes: nonnegInt.optional(),
      rss_bytes: nonnegInt.optional(),
      counters: z.record(z.string(), z.number().finite()).optional(),
    })
    .optional(),
});

export type WorkerInfoReply = z.infer<typeof workerInfoReplySchema>;
export type WorkerCaseDescriptor = z.infer<typeof workerCaseDescriptorSchema>;
export type WorkerBatchReply = z.infer<typeof workerBatchReplySchema>;

export const buildProvenanceSchema = z.strictObject({
  commit: nonempty,
  commit_time: z.string().optional(),
  dirty: z.boolean(),
  source_sha256: nonempty,
  binary_sha256: nonempty,
  compiler: nonempty,
  flags: z.string(),
  isa: nonempty,
});

export type BuildProvenance = z.infer<typeof buildProvenanceSchema>;

export const preparedMainSchema = z.strictObject({
  schema: z.literal("benchkit.prepared-main.v1"),
  catalog: catalogSchema,
  project: catalogSchema.shape.project,
  plan: planSchema,
  cases: z.array(workerCaseDescriptorSchema).min(1),
  shardCount: positiveInt,
  blocks: positiveInt,
  phase: z.enum(["explore", "refactor", "ratchet"]),
  build: buildProvenanceSchema,
  codeDelta: z.record(z.string(), z.unknown()).optional(),
});

export type PreparedMain = z.infer<typeof preparedMainSchema>;

export const hostInfoSchema = z.strictObject({
  os: nonempty,
  release: nonempty,
  arch: nonempty,
  uarch: nonempty,
  cpu_model: nonempty,
  logical_cpus: positiveInt,
  affinity: z.string(),
  aslr: z.enum(["disabled", "uncontrolled"]),
  warnings: z.array(z.string()).default([]),
});

export type HostInfo = z.infer<typeof hostInfoSchema>;

export const manifestSchema = z.strictObject({
  schema: z.literal("benchkit.manifest.v1"),
  mode: z.enum(["paired-revisions", "peer-blocks"]),
  created_at: nonempty,
  project: z.strictObject({ id: nonempty, title: nonempty, repo: nonempty, primary: nonempty }),
  plan: z.strictObject({
    name: nonempty,
    pairs_or_blocks: positiveInt,
    agreement: positiveInt.optional(),
    warm_ms: positiveInt,
    window_or_sample_ms: positiveInt,
  }),
  operations: z.array(operationDefSchema),
  implementations: z.array(
    z.strictObject({
      id: nonempty,
      label: nonempty,
      role: z.enum(["primary", "reference", "peer", "composition"]),
      language: languageSchema,
      stable: z.boolean(),
    }),
  ),
  cases: z.array(workerCaseDescriptorSchema).min(1),
  builds: z.record(z.string(), buildProvenanceSchema),
  host: hostInfoSchema,
  code_delta: z
    .strictObject({
      language: nonempty.optional(),
      baseline_loc: nonnegInt,
      current_loc: nonnegInt,
      added: nonnegInt,
      removed: nonnegInt,
      net: z.number().int(),
      uncounted_baseline_loc: nonnegInt.default(0),
      uncounted_current_loc: nonnegInt.default(0),
      subsystems: z.record(z.string(), nonnegInt).default({}),
      languages: z
        .record(
          z.string(),
          z.strictObject({
            baseline_loc: nonnegInt,
            current_loc: nonnegInt,
            added: nonnegInt,
            removed: nonnegInt,
            net: z.number().int(),
            uncounted_baseline_loc: nonnegInt.default(0),
            uncounted_current_loc: nonnegInt.default(0),
            subsystems: z.record(z.string(), nonnegInt).default({}),
          }),
        )
        .optional(),
      files: z.array(
        z.strictObject({
          path: nonempty,
          before: nonnegInt,
          after: nonnegInt,
          added: nonnegInt,
          removed: nonnegInt,
        }),
      ),
    })
    .optional(),
  trusted_changes: z.array(z.string()).default([]),
  shard: z
    .strictObject({ index: positiveInt, count: positiveInt, all_cases: z.array(nonempty) })
    .optional(),
});

export const cohortSummarySchema = z.strictObject({
  active: z.strictObject({
    count: nonnegInt,
    total: positiveInt,
    cases: z.array(nonempty),
    geomean_speedup: finitePositive,
  }),
  fallback: z.strictObject({
    count: nonnegInt,
    total: positiveInt,
    cases: z.array(nonempty),
    clean_count: nonnegInt,
    clean_ratio: z.number().min(0).max(1),
    hook_tax_regressions: z.array(nonempty),
    max_fallback_tax: z.number().min(0).max(1),
  }),
  uninstrumented: z.strictObject({
    count: nonnegInt,
    total: positiveInt,
    cases: z.array(nonempty),
  }),
  telemetry: z.array(nonempty),
});

export type CohortSummary = z.infer<typeof cohortSummarySchema>;
export type RunManifest = z.infer<typeof manifestSchema>;

export const pairSampleSchema = z.strictObject({
  kind: z.literal("pair"),
  case_id: nonempty,
  pair: nonnegInt,
  order: z.enum(["AB", "BA"]),
  baseline_ns: finitePositive,
  current_ns: finitePositive,
  batch: positiveInt,
  work_units: positiveInt,
  digest: digestSchema,
  verified: z.literal(true),
  baseline_aux: z.record(z.string(), z.number().finite()).default({}),
  current_aux: z.record(z.string(), z.number().finite()).default({}),
});

export const blockSampleSchema = z.strictObject({
  kind: z.literal("block"),
  case_id: nonempty,
  column: nonempty,
  block: nonnegInt,
  slot: nonnegInt,
  batch: positiveInt,
  elapsed_ns: finitePositive,
  work_units: positiveInt,
  digest: digestSchema,
  verified: z.literal(true),
  aux: z.record(z.string(), z.number().finite()).default({}),
});

export const resourceSampleSchema = z.strictObject({
  kind: z.literal("resource"),
  case_id: nonempty,
  column: nonempty,
  peak_extra_bytes: nonnegInt.optional(),
  rss_bytes: nonnegInt.optional(),
  counters: z.record(z.string(), z.number().finite()).default({}),
  verified: z.literal(true),
});

export const hostProbeSampleSchema = z.strictObject({
  kind: z.literal("host_probe"),
  phase: z.enum(["start", "end"]),
  group: nonempty,
  unix_s: nonnegInt,
  load1: z.number().nullable(),
  freq_khz: z.number().nullable(),
});

export const sampleRecordSchema = z.discriminatedUnion("kind", [
  pairSampleSchema,
  blockSampleSchema,
  resourceSampleSchema,
  hostProbeSampleSchema,
]);

export type PairSample = z.infer<typeof pairSampleSchema>;
export type BlockSample = z.infer<typeof blockSampleSchema>;
export type ResourceSample = z.infer<typeof resourceSampleSchema>;
export type HostProbeSample = z.infer<typeof hostProbeSampleSchema>;
export type SampleRecord = z.infer<typeof sampleRecordSchema>;

export const historyRecordSchema = z.strictObject({
  schema: z.literal("benchkit.history.v1"),
  id: nonempty,
  time: nonempty,
  hash: nonempty,
  commit_time: nonempty,
  uarch: nonempty,
  isa: nonempty,
  compiler: nonempty,
  column: nonempty,
  core_loc: nonnegInt.optional(),
  core_subsystems: z.record(z.string(), nonnegInt).optional(),
  ratios: z.record(z.string(), z.tuple([finitePositive, finitePositive, finitePositive])),
  ns: z.record(z.string(), z.tuple([finitePositive, finitePositive, finitePositive])),
  work_units: z.record(z.string(), positiveInt),
  memory: z.record(z.string(), nonnegInt).default({}),
  aux: z.record(z.string(), z.record(z.string(), z.number().finite())).default({}),
});

export type HistoryRecord = z.infer<typeof historyRecordSchema>;

export function selectPlanCases(
  allCases: readonly WorkerCaseDescriptor[],
  plan: Plan,
  filterRegex?: string,
): WorkerCaseDescriptor[] {
  const matchesRule = (c: WorkerCaseDescriptor, rule: Plan["include"][number]) => {
    const parsed = splitCaseId(c.id);
    if (rule.operation && rule.operation !== c.operation) return false;
    const allowedExecs = rule.executions ?? plan.executions;
    if (!allowedExecs.includes(parsed.execution)) return false;
    if (rule.axes) {
      for (const [k, vals] of Object.entries(rule.axes)) {
        if (!c.axes[k] || !vals.includes(c.axes[k]!)) return false;
      }
    }
    return true;
  };
  const re = filterRegex ? new RegExp(filterRegex) : null;
  return allCases.filter(
    (c) =>
      plan.include.some((r) => matchesRule(c, r)) &&
      !plan.exclude.some((r) => matchesRule(c, r)) &&
      (!re || re.test(c.id)),
  );
}

export function resolveShardCount(caseCount: number, configured?: number): number {
  if (!Number.isInteger(caseCount) || caseCount < 0) {
    throw new Error(`Invalid benchmark case count ${caseCount}`);
  }
  if (configured !== undefined) {
    if (!Number.isInteger(configured) || configured < 1) {
      throw new Error(`Invalid configured shard count ${configured}`);
    }
    return Math.min(caseCount, configured);
  }
  return Math.min(caseCount, caseCount >= 40 ? 4 : caseCount >= 16 ? 2 : 1);
}

export function shardCases(
  cases: readonly WorkerCaseDescriptor[],
  index: number,
  count: number,
): WorkerCaseDescriptor[] {
  if (
    !Number.isInteger(count) ||
    count < 1 ||
    !Number.isInteger(index) ||
    index < 1 ||
    index > count
  ) {
    throw new Error(`Invalid shard specification ${index}/${count}`);
  }
  const effective = Math.min(count, Math.max(1, cases.length));
  if (index > effective) return [];
  const lanes: WorkerCaseDescriptor[][] = Array.from({ length: effective }, () => []);
  const weights = lanes.map(() => 0);
  const weight = (c: WorkerCaseDescriptor) => Math.log2(Math.max(2, c.work_units)) + 1;
  for (const c of [...cases].sort((a, b) => weight(b) - weight(a) || a.id.localeCompare(b.id))) {
    const lane = weights.indexOf(Math.min(...weights));
    lanes[lane]!.push(c);
    weights[lane]! += weight(c);
  }
  return lanes[index - 1]!.sort((a, b) => a.id.localeCompare(b.id));
}
