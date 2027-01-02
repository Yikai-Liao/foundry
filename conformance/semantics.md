# Shared semantics

This document defines the worker IPC protocol, statistical decision rules, physical unit conventions, and AST Core Engine Production SLOC rules shared by Foundry and every consumer repository.

## Worker NDJSON IPC (`RunBundle v1`)

Every benchmark worker (`sdk/cpp/benchkit.hpp`, `sdk/rust/benchkit.rs`, `sdk/go/benchkit.go`, `sdk/python/benchkit.py`) runs as an isolated OS process reading newline-delimited JSON requests on `stdin` and writing single-line JSON replies on `stdout`:

1. `{"action":"info"}` -> compiler identity, optimization flags, and active ISA.
2. `{"action":"list"}` -> registered `CaseDef` descriptors (`<operation>/<axes>@<execution>`), conserved `work_units`, physical `unit`, and `columns`.
3. `{"action":"prepare","case_id":...,"column":...,"seed":...}` -> materializes inputs outside the clock. Canary seeds (`seed = 99991`) must alter input values and resulting output digests.
4. `{"action":"batch","case_id":...,"batch":N}` -> runs `restore(N)` outside the clock, times `run_batch(N)` monotonically (`elapsed_ns > 0`), and calls `verify(N)` outside the clock returning `verified: true` and a 16..64 hex deterministic `digest`. Any mismatch or `batch < 1` exits nonzero.

## First-principles metric conventions

1. **Ground-truth samples (`samples.jsonl`)**: Store only extensive, additive physical quantities (`elapsed_ns`, `batch`, and conserved `work_units`). Never store pre-averaged harmonic rates.
2. **Statistical cost ratio (`timeRatio = T_candidate / T_reference`)**:
   - `< 1.00` means faster; `> 1.00` means slower.
   - Linearly additive across pipeline stages under Amdahl's Law (`tau_total = tau_stage1 + tau_stage2`) and bounded as `T_candidate -> 0`.
   - Aggregated across cases strictly via geometric mean `exp(mean(ln(timeRatio)))`.
3. **Headline relative speed (`speedup = T_reference / T_candidate = 1 / timeRatio`)**:
   - `> 1.00×` means faster; `< 1.00×` means slower.
   - Never conflate `timeRatio` and `speedup` under an unlabeled `ratio` field.
4. **Physical display units**:
   - `unit = "bytes"` + `throughput`: `GB/s` / `MB/s` (conserved payload byte length).
   - `unit = "items"` + `latency`: `ns/item` / `µs/item` (conserved element or allocation count).
   - `unit = "calls"` (`work_units = 1`) + `latency`: whole-call `ns` / `µs` / `ms` (composite algorithmic or graph workloads where synthetic `ops/s` is physically meaningless).
5. **Decision gates**:
   - `paired-revisions`: exact binomial >= 99% two-sided confidence interval on `current_ns / baseline_ns` (normal approximation above `n = 500`); alerts require the entire interval to clear the `±5%` deadzone (`high < 0.95` faster, `low > 1.05` slower).
   - `peer-blocks`: shuffled multi-implementation blocks with two primary calls (`primary` and `primary-aa`) bounding per-run A/A noise.

## Lifecycle governance and benchmark cohorts

Policies may set `phase = "explore"`, `"refactor"`, or `"ratchet"`. Omitted phase defaults to `ratchet`. `[[max_loc]]` ceilings are blocking in ratchet and advisory in explore and refactor. Set the top-level `enforce_max_loc = true` to make them blocking in all phases. Base policy comparison rejects disabling this setting once enabled. Both `foundry check` (`uncountedProdLoc`) and `foundry code` report production lines outside `code.core` and `code.exclude`, including when the core scope is empty. Anti-specialization controls scan core files in every phase, respect exclusions, and parse identifiers from catalog TOML files. In refactor, `[code.legacy]` compares total matching production SLOC against `foundry check --base <ref>` (default: `HEAD`), accounting for deleted and newly added files. An optional absolute legacy budget applies independently of the baseline.

Benchmark reports may include an additive `cohorts` field. Execution-tier or activity telemetry partitions instrumented cases into Active and Fallback cohorts. When any case is instrumented, cases without telemetry are listed separately under `uninstrumented` and produce a warning. Declared execution metrics that are entirely absent also produce a warning. Missing telemetry never grants a fallback exemption.

The ledger reports active coverage and geomean speedup, clean fallback coverage, and fallback hook-tax regressions whose upper speedup bound is below 0.95. For paired comparisons, this upper bound is the reciprocal of the lower CI99 time-ratio bound. Explore and refactor exempt only clean Fallback case regressions. Active case regressions, uninstrumented case regressions, hook-tax regressions, and correctness failures remain blocking. Ratchet and omitted phases retain ordinary regression gates. Reports compute the lifecycle-aware verdict before persisting `summary.json` and `report.md`, including chart URL re-renders.

## Core Engine Production SLOC

`govkit` (`foundry code` and `max_loc` in `foundry check`) measures **statement-normalized AST Production SLOC**:

- Tree-sitter parses `C`, `C++`, `Rust`, `Go`, `Python`, and `TypeScript`, erasing all line/block comments and Rust `#[test]` / `#[cfg(test)]` items and submodules.
- Sibling statements or declarations packed onto the same physical line inside a statement/declaration container are split onto separate logical lines so horizontal line-packing yields zero reduction.
- Multi-language repositories declare per-language scopes under `[code.languages.<lang>]` so parallel `cpp/` and `rust/` implementations are accounted independently rather than summed together.
