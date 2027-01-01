// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

// Use the runtime's parsers so trailing commas, quoted scalars and inline YAML maps work.
declare const Bun: {
  JSONC: { parse(text: string): unknown };
  YAML: { parse(text: string): unknown };
};

export const SHA40_RE = /^[0-9a-f]{40}$/;
const PACKAGE = "@yikai/foundry";
type Pin = { repo: string; sha: string };
type Manifest = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
type Lock = { workspaces?: Record<string, Manifest>; packages?: Record<string, unknown[]> };
type Job = { uses?: string; with?: Record<string, unknown> };

function dependency(pkg?: Manifest) {
  return pkg?.devDependencies?.[PACKAGE] ?? pkg?.dependencies?.[PACKAGE];
}

export async function readFoundryPin(
  root: string,
  diagnostics: string[],
): Promise<Pin | undefined> {
  const manifest = join(root, "package.json");
  if (!existsSync(manifest)) return;
  const raw = await readFile(manifest, "utf8");
  let pkg: Manifest;
  try {
    pkg = JSON.parse(raw);
  } catch {
    diagnostics.push("package.json:1:1 [foundry-pin] cannot parse package manifest");
    return;
  }
  const source = dependency(pkg);
  const match = /^github:([^/#]+\/foundry)(?:#(.*))?$/i.exec(source ?? "");
  if (!match) return;
  const [, repo, sha] = match;
  if (!sha || !SHA40_RE.test(sha)) {
    diagnostics.push(
      `package.json:1:1 [foundry-pin] ${PACKAGE} must pin a 40-character commit SHA`,
    );
    return;
  }

  // A newly generated project has no lock until its first install.
  const lockPath = join(root, "bun.lock");
  if (existsSync(lockPath)) {
    const text = await readFile(lockPath, "utf8");
    try {
      const lock = Bun.JSONC.parse(text) as Lock;
      const workspace = lock.workspaces?.[""];
      if (dependency(workspace) !== source) {
        diagnostics.push(`bun.lock:1:1 [foundry-pin] root workspace must request ${source}`);
      }
      const resolved = lock.packages?.[PACKAGE]?.[0];
      const prefix = `${PACKAGE}@github:${repo}#`;
      const rev =
        typeof resolved === "string" && resolved.startsWith(prefix)
          ? resolved.slice(prefix.length)
          : "";
      if (!/^[0-9a-f]{7,40}$/.test(rev) || !sha.startsWith(rev)) {
        diagnostics.push(
          `bun.lock:1:1 [foundry-pin] ${resolved ?? PACKAGE} must resolve to ${source}`,
        );
      }
    } catch {
      diagnostics.push("bun.lock:1:1 [foundry-pin] cannot parse Bun lockfile");
    }
  }
  return { repo, sha };
}

export function checkFoundryWorkflow(path: string, text: string, pin: Pin): string[] {
  let workflow: { jobs?: Record<string, Job> } | null;
  try {
    workflow = Bun.YAML.parse(text) as typeof workflow;
  } catch {
    return [`${path}:1:1 [foundry-pin] cannot parse workflow YAML`];
  }
  const diagnostics: string[] = [];
  for (const [name, job] of Object.entries(workflow?.jobs ?? {})) {
    const call = /^([^/]+\/foundry)\/\.github\/workflows\/[^@]+(?:@(.*))?$/i.exec(job?.uses ?? "");
    if (!call) continue;
    const label = `${path}:1:1 [foundry-pin] jobs.${name}`;
    if (call[1].toLowerCase() !== pin.repo.toLowerCase() || call[2] !== pin.sha) {
      diagnostics.push(`${label}.uses must reference ${pin.repo} at ${pin.sha}`);
    }
    if (job.with?.["foundry-ref"] !== pin.sha) {
      diagnostics.push(`${label}.with.foundry-ref must explicitly select ${pin.sha}`);
    }
  }
  return diagnostics;
}
