// SPDX-License-Identifier: BSD-2-Clause

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { checkFoundryWorkflow, readFoundryPin, SHA40_RE } from "./foundry_pins.ts";
import { type Policy, policySchema } from "./policy.ts";

export interface MonotonicityViolation {
  rule: string;
  kind: "weakened" | "unprovable";
  message: string;
}

export interface MonotonicityReport {
  ok: boolean;
  baseRef: string;
  headRef: string;
  violations: MonotonicityViolation[];
}

const PHASE_ORDER: Record<Policy["phase"], number> = {
  explore: 0,
  refactor: 1,
  ratchet: 2,
};

function isSuperset(head: readonly string[], base: readonly string[]): string[] {
  const headSet = new Set(head);
  return base.filter((item) => !headSet.has(item));
}

function isSubset(head: readonly string[], base: readonly string[]): string[] {
  const baseSet = new Set(base);
  return head.filter((item) => !baseSet.has(item));
}

export function parsePolicyToml(tomlText: string): Policy {
  return policySchema.parse(parseToml(tomlText));
}

export function loadPolicyFromGitRef(repoRoot: string, ref: string): Policy | null {
  try {
    const raw = execFileSync("git", ["show", `${ref}:policy.toml`], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return parsePolicyToml(raw);
  } catch (err) {
    const msg = String(err);
    if (
      /exists on disk, but not in|does not exist in|path 'policy\.toml' does not exist/i.test(msg)
    ) {
      return null;
    }
    throw new Error(`Unable to read policy.toml from git ref ${ref}: ${msg}`);
  }
}

export function comparePolicyMonotonicity(
  base: Policy,
  head: Policy,
  refs: { baseRef?: string; headRef?: string } = {},
): MonotonicityReport {
  const violations: MonotonicityViolation[] = [];
  const add = (rule: string, kind: "weakened" | "unprovable", message: string) =>
    violations.push({ rule, kind, message });

  if (PHASE_ORDER[head.phase] < PHASE_ORDER[base.phase]) {
    add("phase", "weakened", `Governance phase regressed from ${base.phase} to ${head.phase}`);
  }

  if (base.license) {
    if (!head.license) {
      add("license", "weakened", "Removed required [license] SPDX policy section");
    } else {
      if (head.license.spdx !== base.license.spdx) {
        add(
          "license.spdx",
          "unprovable",
          `SPDX identifier changed from ${base.license.spdx} to ${head.license.spdx}`,
        );
      }
      const droppedInc = isSuperset(head.license.include, base.license.include);
      if (droppedInc.length) {
        add(
          "license.include",
          "unprovable",
          `Removed license.include globs: ${droppedInc.join(", ")}`,
        );
      }
      const addedExc = isSubset(head.license.exclude, base.license.exclude);
      if (addedExc.length) {
        add("license.exclude", "weakened", `Added license.exclude globs: ${addedExc.join(", ")}`);
      }
    }
  }

  if (base.lint_suppression.enabled && !head.lint_suppression.enabled) {
    add("lint_suppression.enabled", "weakened", "Disabled lint_suppression enforcement");
  }
  const addedLintExc = isSubset(head.lint_suppression.exclude, base.lint_suppression.exclude);
  if (addedLintExc.length) {
    add(
      "lint_suppression.exclude",
      "weakened",
      `Expanded lint_suppression.exclude: ${addedLintExc.join(", ")}`,
    );
  }

  for (const [k, v] of Object.entries(base.symlinks)) {
    if (head.symlinks[k] !== v) {
      add(`symlinks.${k}`, "weakened", `Required symlink ${k} -> ${v} was removed or altered`);
    }
  }

  const droppedTrusted = isSuperset(head.trusted_files, base.trusted_files);
  if (droppedTrusted.length) {
    add("trusted_files", "weakened", `Removed trusted_files globs: ${droppedTrusted.join(", ")}`);
  }

  for (const pin of ["bun_package_manager", "uv_lock", "workflow_sha"] as const) {
    if (base.pins[pin] && !head.pins[pin]) {
      add(`pins.${pin}`, "weakened", `Disabled pins.${pin}`);
    }
  }

  const headLoc = new Map(head.max_loc.map((r) => [r.name, r]));
  for (const rule of base.max_loc) {
    const next = headLoc.get(rule.name);
    if (!next) {
      add(`max_loc.${rule.name}`, "weakened", `Removed max_loc rule "${rule.name}"`);
      continue;
    }
    if (next.max_lines > rule.max_lines) {
      add(
        `max_loc.${rule.name}`,
        "weakened",
        `Raised max_lines for "${rule.name}" from ${rule.max_lines} to ${next.max_lines}`,
      );
    }
    const dropped = isSuperset(next.files, rule.files);
    if (dropped.length) {
      add(
        `max_loc.${rule.name}.files`,
        "unprovable",
        `Removed files from max_loc "${rule.name}": ${dropped.join(", ")}`,
      );
    }
  }

  const headBounds = new Map(head.boundaries.map((r) => [r.name, r]));
  for (const rule of base.boundaries) {
    const next = headBounds.get(rule.name);
    if (!next) {
      add(`boundaries.${rule.name}`, "weakened", `Removed boundary rule "${rule.name}"`);
      continue;
    }
    for (const field of [
      "files",
      "forbid_includes",
      "forbid_imports",
      "forbid_patterns",
    ] as const) {
      const dropped = isSuperset(next[field], rule[field]);
      if (dropped.length) {
        add(
          `boundaries.${rule.name}.${field}`,
          field === "files" ? "unprovable" : "weakened",
          `Removed ${field} entries from boundary "${rule.name}": ${dropped.join(", ")}`,
        );
      }
    }
    if (rule.allow_external) {
      if (!next.allow_external) {
        add(
          `boundaries.${rule.name}.allow_external`,
          "weakened",
          `Removed allow_external restriction on "${rule.name}"`,
        );
      } else {
        const addedExt = isSubset(next.allow_external, rule.allow_external);
        if (addedExt.length) {
          add(
            `boundaries.${rule.name}.allow_external`,
            "weakened",
            `Expanded allow_external on "${rule.name}": ${addedExt.join(", ")}`,
          );
        }
      }
    }
    if (rule.allow_relative_prefix && next.allow_relative_prefix !== rule.allow_relative_prefix) {
      add(
        `boundaries.${rule.name}.allow_relative_prefix`,
        "unprovable",
        `Changed allow_relative_prefix on "${rule.name}"`,
      );
    }
  }

  const headAllow = new Map(head.directory_allowlists.map((r) => [r.name, r]));
  for (const rule of base.directory_allowlists) {
    const next = headAllow.get(rule.name);
    if (!next) {
      add(
        `directory_allowlists.${rule.name}`,
        "weakened",
        `Removed directory_allowlist "${rule.name}"`,
      );
      continue;
    }
    if (next.dir !== rule.dir) {
      add(`directory_allowlists.${rule.name}.dir`, "unprovable", `Changed dir for "${rule.name}"`);
    }
    const droppedExt = isSuperset(next.extensions, rule.extensions);
    if (droppedExt.length) {
      add(
        `directory_allowlists.${rule.name}.extensions`,
        "weakened",
        `Removed extensions: ${droppedExt.join(", ")}`,
      );
    }
    const addedFiles = isSubset(next.allow_files, rule.allow_files);
    if (addedFiles.length) {
      add(
        `directory_allowlists.${rule.name}.allow_files`,
        "weakened",
        `Expanded allow_files: ${addedFiles.join(", ")}`,
      );
    }
  }

  if (base.code.anti_specialization) {
    const next = head.code.anti_specialization;
    if (!next) {
      add("code.anti_specialization", "weakened", "Removed code.anti_specialization section");
    } else {
      if (
        base.code.anti_specialization.forbid_bench_identifiers &&
        !next.forbid_bench_identifiers
      ) {
        add(
          "code.anti_specialization.forbid_bench_identifiers",
          "weakened",
          "Disabled forbid_bench_identifiers",
        );
      }
      const droppedTerms = isSuperset(
        next.forbidden_terms,
        base.code.anti_specialization.forbidden_terms,
      );
      if (droppedTerms.length) {
        add(
          "code.anti_specialization.forbidden_terms",
          "weakened",
          `Removed forbidden_terms: ${droppedTerms.join(", ")}`,
        );
      }
    }
  }

  if (base.code.legacy) {
    const next = head.code.legacy;
    if (next) {
      const addedLegacy = isSubset(next.globs, base.code.legacy.globs);
      if (addedLegacy.length) {
        add("code.legacy.globs", "weakened", `Expanded legacy globs: ${addedLegacy.join(", ")}`);
      }
      if (
        base.code.legacy.max_lines !== undefined &&
        (next.max_lines === undefined || next.max_lines > base.code.legacy.max_lines)
      ) {
        add("code.legacy.max_lines", "weakened", "Raised or removed code.legacy.max_lines");
      }
    }
  }

  return {
    ok: violations.length === 0,
    baseRef: refs.baseRef ?? "base",
    headRef: refs.headRef ?? "HEAD",
    violations,
  };
}

export async function checkPolicyMonotonicity(
  repoRoot: string,
  baseRef: string,
  headRef?: string,
): Promise<MonotonicityReport> {
  const basePolicy = loadPolicyFromGitRef(repoRoot, baseRef);
  if (!basePolicy) {
    return { ok: true, baseRef, headRef: headRef ?? "working-tree", violations: [] };
  }
  let headPolicy: Policy;
  if (headRef) {
    const loaded = loadPolicyFromGitRef(repoRoot, headRef);
    if (!loaded) {
      return {
        ok: false,
        baseRef,
        headRef,
        violations: [
          { rule: "policy.toml", kind: "weakened", message: `Removed policy.toml at ${headRef}` },
        ],
      };
    }
    headPolicy = loaded;
  } else {
    const headPath = join(repoRoot, "policy.toml");
    if (!existsSync(headPath)) {
      return {
        ok: false,
        baseRef,
        headRef: "working-tree",
        violations: [
          { rule: "policy.toml", kind: "weakened", message: "Removed policy.toml in working tree" },
        ],
      };
    }
    headPolicy = parsePolicyToml(await readFile(headPath, "utf8"));
  }
  return comparePolicyMonotonicity(basePolicy, headPolicy, {
    baseRef,
    headRef: headRef ?? "working-tree",
  });
}

const MUTABLE_BRANCH_RE = /^(?:main|master|head|dev|develop|trunk|latest)$/i;

export function checkWorkflowActionPins(
  relPath: string,
  yamlText: string,
  opts: { requireAllSha?: boolean } = {},
): string[] {
  const diagnostics: string[] = [];
  const lines = yamlText.split(/\r?\n/);
  let inFoundryRefInput = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) continue;

    const usesMatch = /^\s*(?:-\s*)?uses:\s*["']?([^"'\s#]+)["']?/.exec(line);
    if (usesMatch) {
      const spec = usesMatch[1]!;
      if (!spec.startsWith("./") && !spec.startsWith("docker://") && spec.includes("@")) {
        const at = spec.lastIndexOf("@");
        const target = spec.slice(0, at);
        const ref = spec.slice(at + 1);
        const isFoundry = target.startsWith("Yikai-Liao/foundry/");
        if (isFoundry && !SHA40_RE.test(ref)) {
          diagnostics.push(
            `${relPath}:${i + 1}:1 [workflow-pin] Foundry reference "${spec}" must pin a 40-char commit SHA`,
          );
        } else if (MUTABLE_BRANCH_RE.test(ref)) {
          diagnostics.push(
            `${relPath}:${i + 1}:1 [workflow-pin] Mutable branch reference "${spec}" is forbidden; pin an immutable SHA`,
          );
        } else if (opts.requireAllSha && !SHA40_RE.test(ref)) {
          diagnostics.push(
            `${relPath}:${i + 1}:1 [workflow-pin] External reference "${spec}" must pin a 40-char commit SHA`,
          );
        }
      }
    }

    if (/^\s*foundry-ref:\s*$/.test(line)) {
      inFoundryRefInput = true;
      continue;
    }
    if (inFoundryRefInput) {
      const defMatch = /^\s+default:\s*["']?([^"'\s#]+)["']?/.exec(line);
      if (defMatch) {
        const val = defMatch[1]!;
        if (!SHA40_RE.test(val)) {
          diagnostics.push(
            `${relPath}:${i + 1}:1 [workflow-pin] foundry-ref default "${val}" must be a 40-char commit SHA`,
          );
        }
        inFoundryRefInput = false;
      } else if (/^\s{0,6}[A-Za-z0-9_-]+:/.test(line)) {
        inFoundryRefInput = false;
      }
    }
  }
  return diagnostics;
}

async function collectYamlFiles(rootDir: string, baseRel: string): Promise<string[]> {
  if (!existsSync(rootDir)) return [];
  const out: string[] = [];
  for (const entry of await readdir(rootDir, { withFileTypes: true })) {
    const abs = join(rootDir, entry.name);
    const rel = `${baseRel}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...(await collectYamlFiles(abs, rel)));
    } else if (/\.ya?ml$/.test(entry.name)) {
      out.push(rel);
    }
  }
  return out.sort();
}

export async function checkRepositoryWorkflowPins(
  repoRoot: string,
  opts: { requireAllSha?: boolean } = {},
): Promise<string[]> {
  const files = [
    ...(await collectYamlFiles(join(repoRoot, ".github", "workflows"), ".github/workflows")),
    ...(await collectYamlFiles(join(repoRoot, ".github", "actions"), ".github/actions")),
  ];
  const diagnostics: string[] = [];
  const pin = await readFoundryPin(repoRoot, diagnostics);
  for (const rel of files) {
    const text = await readFile(join(repoRoot, rel), "utf8");
    diagnostics.push(...checkWorkflowActionPins(rel, text, opts));
    if (pin && rel.startsWith(".github/workflows/")) {
      diagnostics.push(...checkFoundryWorkflow(rel, text, pin));
    }
  }
  return diagnostics;
}
