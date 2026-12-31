# Engine reference

Foundry comprises three isolated TypeScript subsystems under `src/` plus four zero-dependency worker SDKs under `sdk/`.

## Lifecycle and cohort contracts

`policy.toml` supports `phase = "explore" | "refactor" | "ratchet"` and defaults to `ratchet` for existing repositories. Explore and refactor report SLOC ceilings as structured advisories, with full accounting for production files outside `code.core`. Refactor can enforce monotonic legacy paths and anti-specialization terms, including identifiers extracted from benchmark catalogs.

`benchkit.summary.v1` keeps execution-tier telemetry additive through an optional `cohorts` summary. Active and Fallback cases are listed with cohort counts and geomean speedup. Partial telemetry adds an explicit Uninstrumented cohort and warnings, and fully missing declared execution metrics produce a warning. Fallback hook tax uses the upper speedup bound against 0.95x. Lifecycle evaluation exempts only clean Fallback regressions during explore and refactor, retaining Active, uninstrumented, hook-tax, and correctness failures. `generateBundleReport` computes the lifecycle verdict before writing the report. Blocking regressions take priority over inconclusive comparisons. PR evaluation writes `verdict.json` and a local summary even for `no-baseline` or incomplete (`inconclusive`) runs. Publication may add a chart link but never recomputes the verdict. Both non-decisions map to neutral checks; an incomplete workflow still fails its measurement gate.

`source_sha256` identifies the catalog's declared library inputs before build. After worker inventory, `artifact_sha256` seals a sorted manifest of relative paths, roles, executable bits and content hashes. The worker tree includes the wrapper and bundle; environments and build directories contribute native extensions, plus the materialized uv interpreter, not caches. Measurement checks the staged tree. Merge validates the recorded manifest against its digest and prepared provenance, also rechecking the tree when extracted. Archived RunBundle v1 `binary_sha256` is accepted on read only.

## Knowledge boundaries

| Owner | Complete responsibility | Consumers need to know |
|---|---|---|
| `src/benchkit/schema.ts` | Zod schemas for `catalog.toml`, `plans/*.toml`, NDJSON worker IPC, `RunBundle v1`, and `history.v1` | Validated TypeScript types and `loadConfigFile` |
| `src/benchkit/statistics.ts` | Exact binomial median CIs, A/A-controlled block summaries, geometric mean, and physical unit formatting | `summarizeRatios`, `summarizePairedBlocks`, `formatMetricRate` |
| `src/benchkit/workspace.ts` | Clean worktree/commit snapshotting and `cmake` / `cargo` / `go` / `uv` worker builds | `buildWorkerExecutable`, `buildRevisionPair` |
| `src/benchkit/fingerprint.ts` | Artifact traversal, exclusions, sealing and verification | `artifactManifest`, `verifyArtifactFingerprint` |
| `src/benchkit/runner.ts` | Fresh-process lockstep AB/BA paired execution, shuffled peer blocks, and canary seed checks | `runPairedRevisions`, `runPeerBlocks` |
| `src/benchkit/report.ts`, `report-markdown.ts` & `plot/` | Offline `summary.json`, `report.md`, and pure SVG rendering (`comparison.svg`, `preview.svg`) | `generateBundleReport` |
| `src/benchkit/verdict.ts` & `publish.ts` | Offline PR verdicts and optional GitHub publication | `evaluateContinuousPr`, `publishVerdict` |
| `src/benchkit/history.ts` & `github.ts` | Longitudinal `benchmark-data` JSONL archiving, Check Runs, and PR sticky comments | `publishToHistoryDir`, `readGitHubStatus` |
| `src/govkit/{ast,imports,check,loc}.ts` | Tree-sitter AST comment/test erasure, statement splitting, boundary checks, SPDX, pins, and per-language SLOC | `checkRepositoryGovernance`, `computeCoreCodeDelta` |
| `src/bootstrap/{scaffold,templates}.ts` | Day-0 polyglot repository generation for `cpp`, `rust`, `go`, and `py-cpp` | `scaffoldRepository` |
| `sdk/{cpp,rust,go,python}` | Single-file worker protocol implementations with strict JSON parsing and black-box barriers | `Kernel` interface and `Registry` |

`policy.toml` mechanically enforces that `src/govkit/` never imports `benchkit` or `bootstrap`, that `src/benchkit/plot/` imports no filesystem or process modules, and that every module stays within 550 production SLOC.
