// SPDX-License-Identifier: BSD-2-Clause

import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { z } from "zod";

export const artifactManifestSchema = z
  .array(
    z.strictObject({
      path: z.string().min(1),
      role: z.enum(["worker", "bundle", "interpreter", "native-extension"]),
      executable: z.boolean(),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
    }),
  )
  .min(1);
export type ArtifactManifest = z.infer<typeof artifactManifestSchema>;

const ignored = new Set([
  ".git",
  "node_modules",
  "_repos",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".cache",
]);

/** Build outputs and environments are not source inputs. Once built, retain their native code. */
export function workspaceEntry(name: string, path: string): "skip" | "native-only" | "include" {
  if (
    ignored.has(name) ||
    /\.py[co]$/.test(name) ||
    path === "bench/results" ||
    path === "bundle/bench/results"
  )
    return "skip";
  if (name === ".venv" || name === "build" || name === "target" || name.startsWith("build-"))
    return "native-only";
  return "include";
}

export function assertInsideRoot(realRoot: string, candidateReal: string, label: string): void {
  if (candidateReal !== realRoot && !candidateReal.startsWith(`${realRoot}${sep}`)) {
    throw new Error(`Path "${label}" escapes repository root`);
  }
}

export async function hashFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/** Enumerate the runnable directory, not the source checkout or the host Python installation. */
export async function artifactManifest(workerPath: string): Promise<ArtifactManifest> {
  if ((await lstat(dirname(workerPath))).isSymbolicLink())
    throw new Error("Artifact root cannot be a symlink");
  const root = await realpath(dirname(workerPath));
  const worker = basename(workerPath);
  const files: ArtifactManifest = [];
  const ancestors = new Set<string>();
  async function walk(dir: string, prefix: string, nativeOnly: boolean) {
    if (ancestors.has(dir)) throw new Error(`Cyclic artifact symlink: ${prefix}`);
    ancestors.add(dir);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const name = entry.name;
      const path = prefix + name;
      const full = join(dir, name);
      const target = entry.isSymbolicLink() ? await realpath(full) : full;
      assertInsideRoot(root, target, path);
      const policy = workspaceEntry(name, path);
      if (policy === "skip") continue;
      const restricted = nativeOnly || policy === "native-only";
      const native = /\.(?:so(?:\.\d+)*|dylib|pyd)$/i.test(name);
      const interpreter = path === "bundle/.venv/bin/python";
      const included = !restricted || native || interpreter;
      if (!included && entry.isFile()) continue;
      const info = await stat(target);
      if (info.isDirectory()) {
        await walk(target, `${path}/`, restricted);
      } else if (info.isFile() && included) {
        files.push({
          path,
          role:
            path === worker
              ? "worker"
              : interpreter
                ? "interpreter"
                : native
                  ? "native-extension"
                  : "bundle",
          executable: Boolean(info.mode & 0o111),
          sha256: await hashFile(target),
        });
      }
    }
    ancestors.delete(dir);
  }
  await walk(root, "", false);
  if (!files.some((file) => file.role === "worker"))
    throw new Error(`Missing worker ${workerPath}`);
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** Seal after inventory, or verify a fresh walk / archived manifest against its prepared seal. */
export function verifyArtifactFingerprint(manifest: ArtifactManifest, expected?: string) {
  const hash = createHash("sha256");
  for (const { path, role, executable, sha256 } of manifest) {
    hash.update(JSON.stringify([path, role, executable, sha256]));
  }
  const digest = hash.digest("hex");
  if (expected !== undefined && digest !== expected) {
    throw new Error(`Worker artifact SHA-256 mismatch: expected ${expected}, got ${digest}`);
  }
  return { artifact_manifest: manifest, artifact_sha256: digest };
}
