// SPDX-License-Identifier: BSD-2-Clause

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";

const nonempty = z.string().min(1);

export const boundaryRuleSchema = z.strictObject({
  name: nonempty,
  files: z.array(nonempty).min(1),
  forbid_includes: z.array(nonempty).default([]),
  forbid_imports: z.array(nonempty).default([]),
  forbid_patterns: z.array(nonempty).default([]),
  allow_external: z.array(nonempty).optional(),
  allow_relative_prefix: nonempty.optional(),
  reason: nonempty,
});

export const directoryAllowlistSchema = z.strictObject({
  name: nonempty,
  dir: nonempty,
  extensions: z.array(nonempty).default([".cpp", ".c", ".rs", ".go", ".py"]),
  allow_files: z.array(nonempty),
  reason: nonempty,
});

export const maxLocRuleSchema = z.strictObject({
  name: nonempty,
  files: z.array(nonempty).min(1),
  max_lines: z.number().int().positive(),
  reason: nonempty,
});

export const languageCodeScopeSchema = z.strictObject({
  core: z.array(nonempty).min(1),
  exclude: z.array(nonempty).default([]),
  subsystems: z.record(z.string(), z.array(nonempty)).default({}),
});

export const antiSpecializationSchema = z.strictObject({
  forbid_bench_identifiers: z.boolean().default(false),
  forbidden_terms: z.array(nonempty).default([]),
});

export const legacySchema = z.strictObject({
  globs: z.array(nonempty).default([]),
  max_lines: z.number().int().nonnegative().optional(),
});

export const policySchema = z.strictObject({
  schema: z.literal(1),
  phase: z.enum(["explore", "refactor", "ratchet"]).default("ratchet"),
  enforce_max_loc: z.boolean().default(false),
  license: z
    .strictObject({
      spdx: nonempty,
      include: z.array(nonempty).default([]),
      exclude: z.array(nonempty).default([]),
    })
    .optional(),
  symlinks: z.record(z.string(), nonempty).default({ "CLAUDE.md": "AGENTS.md" }),
  lint_suppression: z
    .strictObject({
      enabled: z.boolean().default(true),
      exclude: z.array(nonempty).default([]),
    })
    .default({ enabled: true, exclude: [] }),
  code: z
    .strictObject({
      core: z.array(nonempty).default([]),
      exclude: z.array(nonempty).default([]),
      subsystems: z.record(z.string(), z.array(nonempty)).default({}),
      languages: z.record(z.string(), languageCodeScopeSchema).default({}),
      anti_specialization: antiSpecializationSchema.optional(),
      legacy: legacySchema.optional(),
    })
    .default({ core: [], exclude: [], subsystems: {}, languages: {} }),
  trusted_files: z
    .array(nonempty)
    .default([
      ".github/**",
      "bench/plans/**",
      "bench/catalog.toml",
      "conformance/**",
      "policy.toml",
      "package.json",
    ]),
  pins: z
    .strictObject({
      bun_package_manager: z.boolean().default(false),
      uv_lock: z.boolean().default(false),
      workflow_sha: z.boolean().default(false),
    })
    .default({ bun_package_manager: false, uv_lock: false, workflow_sha: false }),
  boundaries: z.array(boundaryRuleSchema).default([]),
  directory_allowlists: z.array(directoryAllowlistSchema).default([]),
  max_loc: z.array(maxLocRuleSchema).default([]),
});

export type Policy = z.infer<typeof policySchema>;

export function maxLocIsBlocking(policy: Policy): boolean {
  return policy.phase === "ratchet" || policy.enforce_max_loc;
}

export function loadPolicy(repoRoot: string): Policy {
  const path = join(repoRoot, "policy.toml");
  if (!existsSync(path)) {
    return policySchema.parse({ schema: 1 });
  }
  return policySchema.parse(parseToml(readFileSync(path, "utf8")));
}

/** Convert a simple glob (`**`, `*`, `?`) into a RegExp matching POSIX relative paths. */
export function globToRegExp(glob: string): RegExp {
  let out = "^";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          out += "(?:[\\s\\S]*/)?";
          i += 2;
        } else {
          out += "[\\s\\S]*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (".+^$()|[]\\{}".includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  out += "$";
  return new RegExp(out);
}

export function matchesAnyGlob(relPath: string, globs: readonly string[]): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  return globs.some((g) => globToRegExp(g).test(normalized));
}
