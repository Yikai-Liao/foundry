# Engine reference

Foundry comprises four isolated TypeScript subsystems under `src/` plus four zero-dependency worker SDKs under `sdk/`.

## Lifecycle and cohort contracts

`policy.toml` supports `phase = "explore" | "refactor" | "ratchet"` and defaults to `ratchet` for existing repositories. Explore and refactor report SLOC ceilings as structured advisories, with full accounting for production files outside `code.core`. Refactor can enforce monotonic legacy paths and anti-specialization terms, including identifiers extracted from benchmark catalogs.

`benchkit.summary.v1` keeps execution-tier telemetry additive through an optional `cohorts` summary. Active and Fallback cases are listed with cohort counts and geomean speedup. Partial telemetry adds an explicit Uninstrumented cohort and warnings, and fully missing declared execution metrics produce a warning. Fallback hook tax uses the upper speedup bound against 0.95x. Lifecycle evaluation exempts only clean Fallback regressions during explore and refactor, retaining Active, uninstrumented, hook-tax, and correctness failures. `generateBundleReport` owns the final persisted verdict through `lifecycle.ts`, with the same phase applied on chart URL re-renders.

## Knowledge boundaries

| Owner | Complete responsibility | Consumers need to know |
|---|---|---|
| `src/benchkit/schema.ts` | Zod schemas for `catalog.toml`, `plans/*.toml`, NDJSON worker IPC, `RunBundle v1`, and `history.v1` | Validated TypeScript types and `loadConfigFile` |
| `src/benchkit/statistics.ts` | Exact binomial median CIs, A/A-controlled block summaries, geometric mean, and physical unit formatting | `summarizeRatios`, `summarizePairedBlocks`, `formatMetricRate` |
| `src/benchkit/workspace.ts` | Clean worktree/commit snapshotting and `cmake` / `cargo` / `go` / `uv` worker builds | `buildWorkerExecutable`, `buildRevisionPair` |
| `src/benchkit/runner.ts` | Fresh-process lockstep AB/BA paired execution, shuffled peer blocks, and canary seed checks | `runPairedRevisions`, `runPeerBlocks` |
| `src/benchkit/report.ts` & `plot/` | Offline `summary.json`, `report.md`, and pure SVG rendering (`comparison.svg`, `preview.svg`) | `generateBundleReport` |
| `src/benchkit/history.ts` & `github.ts` | Longitudinal `benchmark-data` JSONL archiving, Check Runs, and PR sticky comments | `publishToHistoryDir`, `publishContinuousPr`, `readGitHubStatus` |
| `src/dockit/surfaces.ts` | Polyglot Tree-sitter public API symbol extraction (`C++`, `Rust`, `Go`, `Python`, `TS`), path glob filtering, and signature diffing | `extractPublicSymbols`, `collectPublicSymbols`, `diffPublicSymbols` |
| `src/govkit/{ast,imports,check,loc}.ts` | Tree-sitter AST comment/test erasure, statement splitting, boundary checks, SPDX, pins, and per-language SLOC | `checkRepositoryGovernance`, `computeCoreCodeDelta` |
| `src/bootstrap/{scaffold,templates}.ts` | Day-0 polyglot repository generation for `cpp`, `rust`, `go`, and `py-cpp` | `scaffoldRepository` |
| `sdk/{cpp,rust,go,python}` | Single-file worker protocol implementations with strict JSON parsing and black-box barriers | `Kernel` interface and `Registry` |

`policy.toml` mechanically enforces that `src/govkit/` never imports `benchkit`, `dockit`, or `bootstrap`, that `src/dockit/` never imports `bootstrap`, that `src/benchkit/plot/` imports no filesystem or process modules, and that every module stays within 550 production SLOC.
