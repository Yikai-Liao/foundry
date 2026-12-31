// SPDX-License-Identifier: BSD-2-Clause

import { createHash } from "node:crypto";
import { constants, existsSync } from "node:fs";
import {
  chmod,
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { cpus, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
  artifactManifest,
  assertInsideRoot,
  verifyArtifactFingerprint,
  workspaceEntry,
} from "./fingerprint.ts";
import { command, diagnostic } from "./process.ts";
import type { BuildProvenance, Catalog } from "./schema.ts";

export { hashFile } from "./fingerprint.ts";

export async function hashPaths(root: string, relPaths: readonly string[]): Promise<string> {
  const realRoot = await realpath(root);
  const hash = createHash("sha256");
  const files: { key: string; full: string }[] = [];

  async function walk(rel: string) {
    const full = resolve(root, rel);
    const lst = await lstat(full).catch(() => null);
    if (!lst) return;
    const targetReal = await realpath(full).catch(() => null);
    if (!targetReal) return;
    assertInsideRoot(realRoot, targetReal, rel);
    const st = await stat(targetReal);
    if (st.isFile()) {
      files.push({ key: rel.replaceAll("\\", "/"), full: targetReal });
    } else if (st.isDirectory()) {
      for (const entry of (await readdir(targetReal)).sort()) {
        if (workspaceEntry(entry, join(rel, entry)) !== "include") continue;
        await walk(join(rel, entry));
      }
    }
  }

  for (const p of relPaths) await walk(p);
  for (const { key, full } of files.sort((a, b) => a.key.localeCompare(b.key))) {
    hash.update(`${key}\0`);
    hash.update(await readFile(full));
    hash.update("\0");
  }
  return hash.digest("hex");
}

export async function isGitDirty(root: string): Promise<boolean> {
  const status = await command("git", ["status", "--porcelain"], { cwd: root, capture: true });
  return status.length > 0;
}

export async function resolveCommitMeta(
  root: string,
  ref = "HEAD",
  allowUnborn = false,
): Promise<{ sha: string; time: string }> {
  try {
    const out = await command("git", ["show", "-s", "--format=%H|%cI", `${ref}^{commit}`], {
      cwd: root,
      capture: true,
    });
    const [sha, time] = out.split("|");
    return { sha: sha!, time: time! };
  } catch (err) {
    if (allowUnborn && ref === "HEAD") {
      return { sha: "0".repeat(40), time: new Date().toISOString() };
    }
    throw err;
  }
}

async function copyWorkspaceTree(
  srcRoot: string,
  dstRoot: string,
  skipPrefixes: readonly string[] = [],
): Promise<void> {
  const realRoot = await realpath(srcRoot);
  async function walk(relDir: string) {
    const srcDir = relDir ? join(realRoot, relDir) : realRoot;
    for (const entry of await readdir(srcDir)) {
      const relPath = relDir ? `${relDir}/${entry}` : entry;
      if (workspaceEntry(entry, relPath) !== "include") continue;
      if (skipPrefixes.some((lp) => relPath === lp || relPath.startsWith(`${lp}/`))) continue;
      const fullSrc = join(realRoot, relPath);
      const targetReal = await realpath(fullSrc).catch(() => null);
      if (!targetReal) continue;
      assertInsideRoot(realRoot, targetReal, relPath);
      const st = await stat(targetReal);
      const fullDst = join(dstRoot, relPath);
      if (st.isDirectory()) {
        await mkdir(fullDst, { recursive: true });
        await walk(relPath);
      } else if (st.isFile()) {
        await mkdir(dirname(fullDst), { recursive: true });
        await cp(targetReal, fullDst);
      }
    }
  }
  await walk("");
}

export async function buildWorkerExecutable(
  checkoutRoot: string,
  catalog: Catalog,
  buildDir: string,
  destBinaryPath: string,
  originRepoRoot = checkoutRoot,
): Promise<{ binaryPath: string; sourceSha256: string }> {
  await mkdir(buildDir, { recursive: true });
  await mkdir(dirname(destBinaryPath), { recursive: true });
  const jobs = String(Math.max(1, cpus().length));
  const sourceSha256 = await hashPaths(checkoutRoot, catalog.project.library_paths);

  switch (catalog.build.type) {
    case "cmake": {
      const target = catalog.build.cmake_target;
      if (!target) throw new Error("catalog.build.cmake_target is required for type = 'cmake'");
      const stampPath = join(buildDir, ".foundry-cmake-stamp");
      const stampVal = `${checkoutRoot}|${catalog.build.cmake_flags.join(";")}`;
      if (
        existsSync(join(buildDir, "CMakeCache.txt")) &&
        (await readFile(stampPath, "utf8").catch(() => "")) !== stampVal
      ) {
        await rm(join(buildDir, "CMakeCache.txt"), { force: true });
      }
      const cfgArgs = [
        "-S",
        checkoutRoot,
        "-B",
        buildDir,
        "-DCMAKE_BUILD_TYPE=Release",
        ...catalog.build.cmake_flags,
      ];
      if (process.arch === "x64") {
        const prev = process.env.CXXFLAGS ?? "";
        cfgArgs.push(`-DCMAKE_CXX_FLAGS=${`${prev} -falign-functions=64`.trim()}`);
      }
      diagnostic(`[build] cmake ${cfgArgs.join(" ")}`);
      await command("cmake", cfgArgs, { cwd: checkoutRoot });
      await writeFile(stampPath, stampVal);
      await command("cmake", ["--build", buildDir, "--target", target, "-j", jobs], {
        cwd: checkoutRoot,
      });
      break;
    }
    case "cargo": {
      const args = ["build", "--release", "--locked", "--target-dir", buildDir];
      if (catalog.build.cargo_package) args.push("-p", catalog.build.cargo_package);
      if (catalog.build.cargo_bin) args.push("--bin", catalog.build.cargo_bin);
      if (catalog.build.cargo_features.length) {
        args.push("--features", catalog.build.cargo_features.join(","));
      }
      await command("cargo", args, {
        cwd: checkoutRoot,
        env: { CARGO_PROFILE_BENCH_DEBUG: "0" },
      });
      break;
    }
    case "go": {
      const goDir = resolve(checkoutRoot, catalog.build.go_dir ?? ".");
      const pkg = catalog.build.go_pkg ?? ".";
      await command("go", ["build", "-o", destBinaryPath, pkg], { cwd: goDir });
      break;
    }
    case "python":
    case "python-scikit-build":
    case "python-maturin": {
      const requestedPy = process.env.FOUNDRY_PYTHON_VERSION?.trim() || "";
      if (requestedPy && !/^[A-Za-z0-9._+-]+$/.test(requestedPy)) {
        throw new Error(`Invalid FOUNDRY_PYTHON_VERSION: "${requestedPy}"`);
      }
      const bundleDir = join(dirname(destBinaryPath), "bundle");
      await rm(bundleDir, { recursive: true, force: true });
      await mkdir(bundleDir, { recursive: true });
      await copyWorkspaceTree(checkoutRoot, bundleDir);
      if (!existsSync(join(bundleDir, "pyproject.toml"))) {
        throw new Error('Python worker build requires a uv-managed "pyproject.toml"');
      }
      const syncArgs = ["sync", "--no-editable", "--no-dev"];
      if (existsSync(join(bundleDir, "uv.lock"))) syncArgs.push("--locked");
      const rawUvArgs = catalog.build.uv_args;
      for (let i = 0; i < rawUvArgs.length; i++) {
        const arg = rawUvArgs[i]!;
        if (requestedPy && (arg === "--python" || arg === "-p")) {
          i += 1;
          continue;
        }
        if (requestedPy && (arg.startsWith("--python=") || arg.startsWith("-p="))) {
          continue;
        }
        syncArgs.push(arg);
      }
      if (requestedPy) syncArgs.push("--python", requestedPy);
      const pyBuildEnv: Record<string, string> = {
        UV_PROJECT_ENVIRONMENT: join(bundleDir, ".venv"),
        FOUNDRY_BUILD_DIR: join(bundleDir, "build"),
        FOUNDRY_OUT_BIN: destBinaryPath,
        FOUNDRY_REPO_ROOT: originRepoRoot,
        ...(requestedPy ? { UV_PYTHON: requestedPy, UV_NO_PYTHON_DOWNLOADS: "0" } : {}),
      };
      await command("uv", syncArgs, { cwd: bundleDir, env: pyBuildEnv });
      if (catalog.build.type === "python-maturin") {
        const matArgs = ["run", "--no-sync"];
        if (requestedPy) matArgs.push("--python", requestedPy);
        matArgs.push("--", "maturin", "develop", "--release");
        if (catalog.build.maturin_manifest) {
          matArgs.push("--manifest-path", catalog.build.maturin_manifest);
        }
        matArgs.push(...catalog.build.maturin_args);
        await command("uv", matArgs, {
          cwd: bundleDir,
          env: {
            ...pyBuildEnv,
            VIRTUAL_ENV: join(bundleDir, ".venv"),
            CARGO_TARGET_DIR: join(buildDir, "maturin-target"),
          },
        });
      }
      if (catalog.build.custom_build_cmd?.length) {
        const runArgs = ["run", "--no-sync"];
        if (requestedPy) runArgs.push("--python", requestedPy);
        runArgs.push("--", ...catalog.build.custom_build_cmd);
        await command("uv", runArgs, { cwd: bundleDir, env: pyBuildEnv });
      }
      // uv normally links bin/python outside the venv. Materialize the entry point so
      // artifact verification can reject every escaping link, including a replaced interpreter.
      const interpreter = join(bundleDir, ".venv/bin/python");
      if ((await lstat(interpreter)).isSymbolicLink()) {
        const copy = join(bundleDir, ".venv/bin/.foundry-python");
        await copyFile(interpreter, copy, constants.COPYFILE_EXCL);
        await rename(copy, interpreter);
      }
      const relScript = catalog.build.worker_relpath.replaceAll("\\", "/");
      const pyArg = requestedPy ? ` --python "${requestedPy}"` : "";
      const wrapper = [
        "#!/usr/bin/env sh",
        'HERE="$(cd "$(dirname "$0")" && pwd)"',
        'if [ -x "$HERE/bundle/.venv/bin/python" ]; then',
        `  exec "$HERE/bundle/.venv/bin/python" "$HERE/bundle/${relScript}" "$@"`,
        "fi",
        `exec uv run --no-sync${pyArg} --project "$HERE/bundle" python "$HERE/bundle/${relScript}" "$@"`,
        "",
      ].join("\n");
      await writeFile(destBinaryPath, wrapper);
      await chmod(destBinaryPath, 0o755);
      break;
    }
    case "custom": {
      if (catalog.build.custom_build_cmd?.length) {
        const [prog, ...rest] = catalog.build.custom_build_cmd;
        await command(prog!, rest, {
          cwd: checkoutRoot,
          env: {
            FOUNDRY_BUILD_DIR: buildDir,
            FOUNDRY_OUT_BIN: destBinaryPath,
            FOUNDRY_REPO_ROOT: originRepoRoot,
          },
        });
      }
      break;
    }
  }

  const isPython =
    catalog.build.type === "python" ||
    catalog.build.type === "python-scikit-build" ||
    catalog.build.type === "python-maturin";
  if (catalog.build.type !== "go" && !isPython) {
    const fromBuild = resolve(buildDir, catalog.build.worker_relpath);
    const fromRoot = resolve(checkoutRoot, catalog.build.worker_relpath);
    const src = existsSync(fromBuild) ? fromBuild : fromRoot;
    if (resolve(src) !== resolve(destBinaryPath)) await cp(src, destBinaryPath);
    await chmod(destBinaryPath, 0o755);
  }

  return {
    binaryPath: destBinaryPath,
    sourceSha256,
  };
}

/**
 * Create a clean working-tree snapshot with `libraryPaths` replaced by `baselineRef`.
 * Returns `{ kind: "no-baseline" }` if none of `libraryPaths` existed at `baselineRef`.
 */
export async function withBaselineSnapshot<T>(
  repoRoot: string,
  baselineRef: string,
  libraryPaths: readonly string[],
  run: (snapshotDir: string) => Promise<T>,
): Promise<{ kind: "no-baseline" } | { kind: "ok"; value: T }> {
  const realRoot = await realpath(repoRoot);
  const normalizedLibs = libraryPaths.map((lp) => {
    const resolved = resolve(realRoot, lp);
    assertInsideRoot(realRoot, resolved, lp);
    return relative(realRoot, resolved).replaceAll("\\", "/");
  });

  // Verify baselineRef exists fail-closed; check whether libraryPaths existed in baselineRef.
  await resolveCommitMeta(repoRoot, baselineRef, false);
  const treeCheck = await command(
    "git",
    ["ls-tree", "-d", "--name-only", baselineRef, "--", ...normalizedLibs],
    { cwd: repoRoot, capture: true },
  ).catch(() => "");
  const fileCheck = treeCheck
    ? treeCheck
    : await command("git", ["ls-tree", "--name-only", baselineRef, "--", ...normalizedLibs], {
        cwd: repoRoot,
        capture: true,
      });
  if (!fileCheck.trim()) return { kind: "no-baseline" };

  const scratchRoot = await mkdtemp(join(tmpdir(), "foundry-snap-"));
  const snapDir = join(scratchRoot, "snapshot");
  await mkdir(snapDir, { recursive: true });

  try {
    await copyWorkspaceTree(realRoot, snapDir, normalizedLibs);
    if (existsSync(join(realRoot, "node_modules"))) {
      await symlink(join(realRoot, "node_modules"), join(snapDir, "node_modules"));
    }
    const archiveTar = join(scratchRoot, "baseline.tar");
    await command(
      "git",
      ["archive", "--format=tar", "-o", archiveTar, baselineRef, "--", ...normalizedLibs],
      { cwd: repoRoot },
    );
    await command("tar", ["-xf", archiveTar, "-C", snapDir]);
    return { kind: "ok", value: await run(snapDir) };
  } finally {
    await rm(scratchRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function createBuildProvenance(params: {
  commit: string;
  commit_time?: string;
  dirty: boolean;
  sourceSha256: string;
  binaryPath: string;
  abi_lane?: string;
  compiler: string;
  flags: string;
  isa: string;
}): Promise<BuildProvenance> {
  const abiLane = params.abi_lane?.trim() || process.env.FOUNDRY_BENCH_LANE?.trim() || undefined;
  return {
    commit: params.commit,
    commit_time: params.commit_time,
    dirty: params.dirty,
    source_sha256: params.sourceSha256,
    ...verifyArtifactFingerprint(await artifactManifest(params.binaryPath)),
    ...(abiLane ? { abi_lane: abiLane } : {}),
    compiler: params.compiler,
    flags: params.flags,
    isa: params.isa,
  };
}
