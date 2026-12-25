// SPDX-License-Identifier: BSD-2-Clause
// Structured Chinese architectural brief schema (including pinched hourglass & walkthrough) and git merge-base diff ledger.

import { execFileSync } from "node:child_process";
import { posix } from "node:path";
import { z } from "zod";
import { verifyGitCommit } from "../govkit/changes.ts";
import { matchesAnyGlob } from "../govkit/policy.ts";

const ne = z.string().min(1);

export const stratumModuleSchema = z.strictObject({
  id: ne,
  meta: ne,
  desc: ne,
  touched: z.boolean().optional(),
});

export const stratumBandSchema = z.strictObject({
  level: ne,
  title: ne,
  role: ne,
  modules: z.array(stratumModuleSchema).min(1).max(6),
  barrierBelow: ne.optional(),
});

export const hourglassDiagramSchema = z.strictObject({
  topTitle: ne,
  formats: z.array(ne).min(2).max(9),
  gears: z.strictObject({
    title: ne,
    flow: ne,
  }),
  topFunnelLabel: ne,
  bypassLabel: ne.optional(),
  waist: z.strictObject({
    title: ne,
    contract: ne,
    note: ne,
  }),
  bottomFunnelLabel: ne,
  bottomTitle: ne,
  targets: z
    .array(
      z.strictObject({
        name: ne,
        summary: ne,
      }),
    )
    .min(2)
    .max(6),
});

export const walkthroughSchema = z.strictObject({
  title: ne,
  input: ne,
  steps: z
    .array(
      z.strictObject({
        stage: ne,
        action: ne,
        output: ne.optional(),
      }),
    )
    .min(2)
    .max(8),
});

export const mechanismPairSchema = z.strictObject({
  title: ne,
  before: ne,
  after: ne,
});

export const metricCellSchema = z.strictObject({
  label: ne,
  value: ne,
  highlight: z.boolean().optional(),
});

export const clauseReviewSchema = z.strictObject({
  file: ne,
  badge: ne,
  tone: z.enum(["add", "refine", "meta"]).optional(),
  original: ne,
  meaning: ne,
  basis: ne.optional(),
});

export const decisionStampSchema = z.strictObject({
  kind: z.enum(["adopted", "retired", "forbid"]),
  title: ne,
  detail: ne,
});

export const previewBriefSchema = z.strictObject({
  eyebrow: ne.optional(),
  metrics: z.array(metricCellSchema).min(2).max(4).optional(),
  summary: z.strictObject({
    intent: ne,
    tradeoff: ne,
    verification: ne,
  }),
  mechanisms: z.array(mechanismPairSchema).max(8).optional(),
  hourglass: hourglassDiagramSchema.optional(),
  walkthrough: walkthroughSchema.optional(),
  strata: z.array(stratumBandSchema).min(1).max(6).optional(),
  clauses: z.array(clauseReviewSchema).min(1).max(12).optional(),
  decisions: z.array(decisionStampSchema).max(12).optional(),
  boundariesZh: z.record(ne, ne).optional(),
  checks: z
    .strictObject({
      passed: z.array(ne).max(12),
      uncovered: z.array(ne).max(8),
    })
    .optional(),
});

export type HourglassDiagram = z.infer<typeof hourglassDiagramSchema>;
export type WalkthroughSpec = z.infer<typeof walkthroughSchema>;
export type PreviewBrief = z.infer<typeof previewBriefSchema>;

export type FileDelta = {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
  subsystem: string | null;
};

export type GitDiffLedger = {
  mergeBase: string;
  headSha: string;
  commits: { sha: string; subject: string }[];
  files: FileDelta[];
  addedLines: number;
  deletedLines: number;
  touchedModules: string[];
  unmappedDirs: string[];
};

const POLICY_REASON_ZH: Record<string, string> = {
  "plot-isolation":
    "绘图子模块保持纯数据输入与纯 SVG 输出，同时兼容命令行与浏览器渲染，不耦合外部运行时。",
  "govkit-isolation":
    "治理内核 govkit 保持零上层依赖，严禁反向引用 benchkit、dockit 或脚手架模板。",
  "dockit-isolation": "架构提取与预览模块 dockit 仅消费 AST 与基准报告，不依赖项目初始化模板。",
};

export function translateBoundaryReason(
  name: string,
  rawReason: string,
  overrides?: Record<string, string>,
): string {
  if (overrides?.[name]) return overrides[name]!;
  if (POLICY_REASON_ZH[name]) return POLICY_REASON_ZH[name]!;
  if (/[\u4e00-\u9fff]/.test(rawReason)) return rawReason;
  return `强制隔离边界（${name}）：禁止跨层反向依赖或引入未授权外部包。`;
}

export function resolveEffectiveBaseSha(cwd: string, baseRef: string, headRef = "HEAD"): string {
  const maxBuffer = 8 * 1024 * 1024;
  const bSha = verifyGitCommit(cwd, baseRef, false)!;
  const hSha = verifyGitCommit(cwd, headRef, false)!;
  try {
    const mb = execFileSync("git", ["merge-base", bSha, hSha], {
      cwd,
      encoding: "utf8",
      maxBuffer,
    }).trim();
    return mb || bSha;
  } catch {
    return bSha;
  }
}

export function collectGitDiffLedger(
  cwd: string,
  baseRef?: string,
  headRef = "HEAD",
  subsystems?: Record<string, string[]>,
): GitDiffLedger | undefined {
  if (!baseRef) return undefined;
  const maxBuffer = 16 * 1024 * 1024;
  let mb: string;
  let hSha: string;
  try {
    mb = resolveEffectiveBaseSha(cwd, baseRef, headRef);
    hSha = verifyGitCommit(cwd, headRef, false)!;
  } catch {
    return undefined;
  }
  const git = (...args: string[]) =>
    execFileSync("git", ["--no-pager", ...args], { cwd, encoding: "utf8", maxBuffer });
  const logRaw = git("log", "--no-color", "--format=%h%x09%s", `${mb}..${hSha}`).trim();
  const commits = logRaw
    ? logRaw.split("\n").map((line) => {
        const t = line.indexOf("\t");
        return t > 0
          ? { sha: line.slice(0, t), subject: line.slice(t + 1) }
          : { sha: "", subject: line };
      })
    : [];
  const numRaw = git(
    "diff",
    "--no-color",
    "--no-ext-diff",
    "--numstat",
    "--find-renames",
    mb,
    hSha,
  ).trim();
  const subEntries = Object.entries(subsystems ?? {});
  const touchedSet = new Set<string>();
  const unmappedSet = new Set<string>();
  const files: FileDelta[] = [];
  let [addedLines, deletedLines] = [0, 0];
  for (const row of numRaw ? numRaw.split("\n") : []) {
    const parts = row.split("\t");
    if (parts.length < 3) continue;
    const [aRaw, dRaw, ...pRest] = parts;
    const rawPath = pRest.join("\t").trim();
    const cleanPath = posix.normalize(rawPath.replace(/.*=>\s*([^}]+)\}?$/, "$1"));
    const binary = aRaw === "-" || dRaw === "-";
    const added = binary ? 0 : Number.parseInt(aRaw ?? "0", 10) || 0;
    const deleted = binary ? 0 : Number.parseInt(dRaw ?? "0", 10) || 0;
    addedLines += added;
    deletedLines += deleted;
    const hitSub = subEntries.find(([, globs]) => matchesAnyGlob(cleanPath, globs))?.[0] ?? null;
    if (hitSub) touchedSet.add(hitSub);
    else {
      const segs = cleanPath.split("/");
      unmappedSet.add(segs.length > 1 ? `${segs[0]}/${segs[1]}` : segs[0]!);
    }
    files.push({ path: rawPath, added, deleted, binary, subsystem: hitSub });
  }
  files.sort((a, b) => b.added + b.deleted - (a.added + a.deleted) || a.path.localeCompare(b.path));
  return {
    mergeBase: mb.slice(0, 7),
    headSha: hSha.slice(0, 7),
    commits,
    files,
    addedLines,
    deletedLines,
    touchedModules: [...touchedSet].sort(),
    unmappedDirs: [...unmappedSet].sort(),
  };
}
