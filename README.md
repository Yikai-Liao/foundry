<h1 align="center">Foundry</h1>

<p align="center">
  <strong>Shared benchmark engine, mechanical governance, and Day-0 scaffolder for polyglot systems libraries.</strong><br>
  One CLI and IPC contract across C++20, Rust, Go, and Python + C++ repositories.
</p>

<p align="center">
  <a href="https://github.com/Yikai-Liao/foundry/actions/workflows/ci.yml"><img src="https://github.com/Yikai-Liao/foundry/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/Yikai-Liao/foundry/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-BSD--2--Clause-blue.svg" alt="License: BSD-2-Clause"></a>
  <img src="https://img.shields.io/badge/runtime-Bun%201.4-f9f1e1.svg" alt="Bun 1.4">
</p>

## Why Foundry

High-performance systems repositories across C++, Rust, Go, and Python quickly diverge when each project maintains its own benchmark harness, ad-hoc CI scripts, and unwritten architectural rules. Worse, autonomous coding agents optimize whatever metric is unguarded—overfitting micro-loops, packing multiple statements onto single lines to game line limits, or leaking private SIMD and runtime headers across module boundaries.

Foundry extracts the shared verification, measurement, and governance substrate originally proven in [`tessera-order`](https://github.com/Yikai-Liao/tessera-order) into one zero-overhead package:

- **One NDJSON worker protocol (`benchkit`).** Language workers (`C++20`, `Rust`, `Go`, `Python`) measure timed batches and compute deterministic 64-bit output digests outside the clock; Foundry owns paired AB/BA scheduling, shuffled A/A peer blocks, exact binomial confidence intervals, and offline SVG rendering.
- **First-principles physical metrics.** Raw storage records additive `elapsed_ns` and conserved `work_units`. Reports separate `timeRatio` (`T_cand / T_ref`, `< 1.00` faster, additive under Amdahl's Law) from `speedup` (`T_ref / T_cand`, `> 1.00×` faster) and allow `GB/s` only on conserved byte streams (`unit = "bytes"`), `ns/item` on element streams (`unit = "items"`), and whole-call latency on composite tasks (`unit = "calls"`).
- **Mechanical AST governance (`govkit`).** Enforces SPDX headers, symlink parity (`CLAUDE.md -> AGENTS.md`), scoped lint suppressions with reasons, AST include/import containment, and statement-normalized Core Engine Production SLOC tracked independently per language implementation.
- **Action-native continuous tracking.** Reusable GitHub Actions workflows run sharded paired PR gates and publish longitudinal `benchmark-data` SVG trends without dedicated external servers.
- **Polyglot Day-0 scaffolding (`bootstrap`).** Initializes new `cpp/`, `rust/`, `go/`, or `py-cpp` (`uv` + `scikit-build-core` + `nanobind`) repositories with `conformance/`, `docs/`, `bench/<lang>/`, and Commit #1 differential oracles in place.

## Quick start

Add Foundry to a repository's `package.json`:

```json
{
  "private": true,
  "type": "module",
  "scripts": {
    "tools": "foundry",
    "check": "foundry check"
  },
  "devDependencies": {
    "@yikai/foundry": "github:Yikai-Liao/foundry#main"
  },
  "packageManager": "bun@1.4.5"
}
```

Run the agent-first CLI from any consumer repository root:

```sh
bun run --silent tools check
bun run --silent tools code HEAD --text
bun run --silent tools compare commit HEAD
bun run --silent tools compare peers --blocks 3
```

| Command | Use |
|---|---|
| `tools check` | Enforce AST include/import boundaries, SPDX headers, symlinks, toolchain pins, and SLOC caps |
| `tools code [base] [--lang L]` | Compare statement-normalized AST Core Engine Production SLOC per language |
| `tools plan [preset] [--lang L]` | Validate and preview selected benchmark cases without timing |
| `tools compare commit [rev]` | Run lockstep fresh-process AB/BA paired revision comparisons |
| `tools compare peers` | Run shuffled A/A-controlled blocks against 3rd-party reference anchors |
| `tools report <dir>` | Regenerate `summary.json`, `report.md`, and `comparison.svg` offline |
| `tools status [ref \| --pr N]` | Read exact-SHA GitHub workflow states and benchmark verdicts |
| `foundry bootstrap` | Scaffold a Day-0 polyglot repository (`cpp`, `rust`, `go`, `py-cpp`) |

## Ecosystem

| Repository | Languages | Domain | Reference anchors |
|---|---|---|---|
| [`tessera-order`](https://github.com/Yikai-Liao/tessera-order) | Rust, Go (C++ planned) | Stable radix ordering, argsort, and selection in O(√n) scratch | `std`, `rayon`, `glidesort`, `vqsort`, `ips4o` |
| [`dct8`](https://github.com/Yikai-Liao/dct8) | C++20 (Rust planned) | Lexical 4 GiB arena and hardware write-watched `Gen-Stride-Immix` local GC | Microsoft `mimalloc`, system `malloc` |
| [`flexser`](https://github.com/Yikai-Liao/flexser) | C++20 (Rust planned) | Multi-dialect serde, DOM tape, XPath, and zero-copy Apache Arrow bridge | `yyjson`, `pugixml`, `simdjson`, `toml++` |
| [`v16`](https://github.com/Yikai-Liao/v16) | C++20, Python 3.15+ | Zero-frame PEP 523 / Vectorcall native JIT for CPython 3.15+ | CPython 3.15, C++20 `-O3` (`nanobind`) |
| [`unipar`](https://github.com/Yikai-Liao/unipar) | C++20 (Rust planned) | Unified async I/O and work-stealing parallel compute | `oneTBB`, `Taskflow`, `Tokio`, `Rayon` |

## Performance

Foundry dogfoods its own benchmark pipeline by measuring its native Tree-sitter span-erasure SLOC extractor (`src/govkit/ast.ts`) against a full N-API AST leaf walk.

[![Main performance trend](https://raw.githubusercontent.com/Yikai-Liao/foundry/benchmark-data/preview.svg)](docs/development/benchmarking.md)

## When to use something else

- **Sub-nanosecond single-instruction microbenchmarks**: process-level batch IPC and external digest verification target complete operations (`>= 50 ns` per call or batched streams), not isolated CPU instruction latency tables; use hardware cycle counters or `llvm-mca` for instruction-level modeling.
- **Non-Git directories**: revision pairing, provenance hashing, and Core SLOC diffs require a Git worktree.
- **Browser-only JavaScript packages without native or systems workloads**: standard Vitest/Playwright runners are simpler when cross-language workers and AST include boundaries are unnecessary.

## Learn more

| Topic | Document |
|---|---|
| Getting started and consumer configuration | [`docs/guide/getting-started.md`](docs/guide/getting-started.md) |
| IPC protocol, statistical gates, and SLOC semantics | [`conformance/semantics.md`](conformance/semantics.md) |
| Internal architecture (`benchkit`, `govkit`, `bootstrap`) | [`docs/design/engine.md`](docs/design/engine.md) |
| Benchmark commands and first-principles metrics | [`docs/development/benchmarking.md`](docs/development/benchmarking.md) |
| Documentation ownership index | [`docs/README.md`](docs/README.md) |

## Contributing

Bug reports, statistical edge cases, and multi-language SDK improvements are welcome. Read [`CONTRIBUTING.md`](CONTRIBUTING.md) first; every commit is signed off under the [Developer Certificate of Origin](https://developercertificate.org/) (`git commit -s`).

## License

Foundry is licensed under the [BSD 2-Clause License](LICENSE).
