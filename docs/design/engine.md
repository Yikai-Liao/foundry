# Engine reference

Foundry comprises four isolated TypeScript subsystems under `src/` plus four zero-dependency worker SDKs under `sdk/`.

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
| `src/dockit/topology.ts` | Polyglot AST internal module dependency graph (`#include`, `use`, `import`), production SLOC per module, and git-revision API/topology diffing | `extractModuleGraph`, `buildSurfaceSnapshot`, `diffSurfaceSnapshots`, `analyzeRepositorySurface` |
| `src/dockit/preview.ts` | Self-contained Loci sketchnote HTML mobile preview renderer, deterministic `seed = 42` layered module topology SVG, and verified `RunBundle` embed | `layoutTopologyNodes`, `renderTopologySketchSvg`, `renderLociPreviewHtml`, `buildRepositoryPreview` |
| `src/govkit/{ast,imports,check,loc}.ts` | Tree-sitter AST comment/test erasure, statement splitting, boundary checks, SPDX, pins, and per-language SLOC | `checkRepositoryGovernance`, `computeCoreCodeDelta` |
| `src/bootstrap/{scaffold,templates}.ts` | Day-0 polyglot repository generation for `cpp`, `rust`, `go`, and `py-cpp` | `scaffoldRepository` |
| `sdk/{cpp,rust,go,python}` | Single-file worker protocol implementations with strict JSON parsing and black-box barriers | `Kernel` interface and `Registry` |

`policy.toml` mechanically enforces that `src/govkit/` never imports `benchkit`, `dockit`, or `bootstrap`, that `src/dockit/` never imports `bootstrap`, that `src/benchkit/plot/` imports no filesystem or process modules, and that every module stays within 550 production SLOC.
