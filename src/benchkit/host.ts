// SPDX-License-Identifier: BSD-2-Clause

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cpus, loadavg, platform, release, arch as sysArch } from "node:os";
import type { HostInfo, HostProbeSample } from "./schema.ts";

export function normalizeUarch(cpuModel: string, archName: string): string {
  const lower = cpuModel.toLowerCase();
  if (lower.includes("apple")) {
    const mMatch = /apple\s+(m\d+(?:\s+(?:pro|max|ultra))?)/i.exec(cpuModel);
    if (mMatch) return `apple-${mMatch[1]!.toLowerCase().replace(/\s+/g, "-")}`;
    return "apple-silicon";
  }
  if (
    lower.includes("cobalt 100") ||
    lower.includes("neoverse-n2") ||
    lower.includes("neoverse n2")
  ) {
    return "arm64-neoverse-n2";
  }
  if (lower.includes("neoverse-v2") || lower.includes("graviton4")) return "arm64-neoverse-v2";
  if (lower.includes("neoverse-v1") || lower.includes("graviton3")) return "arm64-neoverse-v1";
  if (lower.includes("epyc")) {
    if (/9\d{3}|genoa|bergamo/.test(lower)) return "x86-zen4";
    if (/7\d{3}|milan/.test(lower)) return "x86-zen3";
    return "x86-epyc";
  }
  if (lower.includes("ryzen")) {
    if (/9\d{3}/.test(lower)) return "x86-zen5";
    if (/7\d{3}|8\d{3}/.test(lower)) return "x86-zen4";
    return "x86-ryzen";
  }
  if (lower.includes("xeon")) {
    if (/83\d{2}|84\d{2}|platinum\s+8[34]/.test(lower)) return "x86-xeon-avx512";
    return "x86-xeon";
  }
  const slug = lower
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32);
  return slug ? `${archName}-${slug}` : archName;
}

function detectLinuxCpuModel(): string | undefined {
  if (!existsSync("/proc/cpuinfo")) return undefined;
  const text = readFileSync("/proc/cpuinfo", "utf8");
  const modelName = /^model name\s*:\s*(.+)$/m.exec(text)?.[1]?.trim();
  if (modelName) return modelName;
  const impl = /^CPU implementer\s*:\s*(.+)$/m.exec(text)?.[1]?.trim();
  const part = /^CPU part\s*:\s*(.+)$/m.exec(text)?.[1]?.trim();
  if (impl === "0x41" && part === "0xd49") return "ARM Neoverse-N2";
  if (impl === "0x41" && part === "0xd4f") return "ARM Neoverse-V2";
  if (impl === "0x41" && part === "0xd40") return "ARM Neoverse-V1";
  return undefined;
}

let cachedAslr: boolean | undefined;
export function canDisableAslr(): boolean {
  if (cachedAslr !== undefined) return cachedAslr;
  if (platform() !== "linux") {
    cachedAslr = false;
    return false;
  }
  try {
    execFileSync("setarch", ["-R", "true"], { stdio: "ignore" });
    cachedAslr = true;
  } catch {
    cachedAslr = false;
  }
  return cachedAslr;
}

let cachedTaskset: boolean | undefined;
export function hasTaskset(): boolean {
  if (cachedTaskset !== undefined) return cachedTaskset;
  if (platform() !== "linux") {
    cachedTaskset = false;
    return false;
  }
  try {
    const allowed = readLinuxAllowedCpus() ?? "0";
    const first = parseCpuList(allowed)[0] ?? 0;
    execFileSync("taskset", ["-c", String(first), "true"], { stdio: "ignore" });
    cachedTaskset = true;
  } catch {
    cachedTaskset = false;
  }
  return cachedTaskset;
}

function parseCpuList(spec: string): number[] {
  const list: number[] = [];
  for (const part of spec.split(",")) {
    const trimmed = part.trim();
    const range = /^(\d+)-(\d+)$/.exec(trimmed);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      for (let c = start; c <= end; c++) list.push(c);
    } else if (/^\d+$/.test(trimmed)) {
      list.push(Number(trimmed));
    }
  }
  return list;
}

function readLinuxAllowedCpus(): string | undefined {
  if (!existsSync("/proc/self/status")) return undefined;
  const text = readFileSync("/proc/self/status", "utf8");
  return /^Cpus_allowed_list:\s*(.+)$/m.exec(text)?.[1]?.trim();
}

export function selectPhysicalCores(allowedCpus?: string, maxLanes = 2): number[] {
  const effectiveSpec =
    allowedCpus ?? (platform() === "linux" ? readLinuxAllowedCpus() : undefined);
  const candidates = effectiveSpec
    ? parseCpuList(effectiveSpec)
    : Array.from({ length: Math.max(1, cpus().length) }, (_, i) => i);
  if (platform() !== "linux") return candidates.slice(0, maxLanes);
  const seenCores = new Set<string>();
  const physical: number[] = [];
  for (const cpu of candidates) {
    const pkgPath = `/sys/devices/system/cpu/cpu${cpu}/topology/physical_package_id`;
    const corePath = `/sys/devices/system/cpu/cpu${cpu}/topology/core_id`;
    if (existsSync(pkgPath) && existsSync(corePath)) {
      const key = `${readFileSync(pkgPath, "utf8").trim()}:${readFileSync(corePath, "utf8").trim()}`;
      if (seenCores.has(key)) continue;
      seenCores.add(key);
    }
    physical.push(cpu);
    if (physical.length >= maxLanes) break;
  }
  return physical.length ? physical : candidates.slice(0, 1);
}

export function inspectHost(cpuAffinity?: string, requireAslrOff = false): HostInfo {
  const os = platform();
  const osRelease = release();
  const archName = sysArch();
  const nodeCpus = cpus();
  const cpuModel =
    detectLinuxCpuModel() ?? nodeCpus[0]?.model?.trim() ?? `${os}-${archName}-generic`;
  const uarch = normalizeUarch(cpuModel, archName);
  const aslrDisabled = canDisableAslr();
  if (requireAslrOff && os === "linux" && !aslrDisabled) {
    throw new Error("Linux CI benchmark requires `setarch -R` support to disable ASLR");
  }
  const warnings: string[] = [];
  if (os === "linux") {
    const govPath = "/sys/devices/system/cpu/cpu0/cpufreq/scaling_governor";
    if (existsSync(govPath)) {
      const gov = readFileSync(govPath, "utf8").trim();
      if (gov !== "performance")
        warnings.push(`CPU scaling_governor is "${gov}" (not performance)`);
    }
  }
  return {
    os,
    release: osRelease,
    arch: archName,
    uarch,
    cpu_model: cpuModel,
    logical_cpus: Math.max(1, nodeCpus.length),
    affinity: cpuAffinity ?? "unpinned",
    aslr: aslrDisabled ? "disabled" : "uncontrolled",
    warnings,
  };
}

export function wrapWorkerCommand(
  executable: string,
  args: readonly string[],
  options: { cpu?: string; disableAslr?: boolean } = {},
): { program: string; args: string[] } {
  let cmd = [executable, ...args];
  if (options.disableAslr && canDisableAslr()) cmd = ["setarch", "-R", ...cmd];
  if (options.cpu && hasTaskset()) cmd = ["taskset", "-c", options.cpu, ...cmd];
  return { program: cmd[0]!, args: cmd.slice(1) };
}

export function probeHostState(phase: "start" | "end", group: string): HostProbeSample {
  const unix_s = Math.floor(Date.now() / 1000);
  const load1 = Number.isFinite(loadavg()[0]) ? Number(loadavg()[0]!.toFixed(3)) : null;
  let freq_khz: number | null = null;
  const freqPath = "/sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq";
  if (existsSync(freqPath)) {
    const parsed = Number(readFileSync(freqPath, "utf8").trim());
    if (Number.isFinite(parsed)) freq_khz = parsed;
  }
  return { kind: "host_probe", phase, group, unix_s, load1, freq_khz };
}
