# Foundry Architecture

Foundry provides the shared control plane for all `Yikai-Liao/*` systems libraries so every repository shares one benchmark schema, one statistical & visual grammar, one AST-enforced anti-cheat governance gate, and one GitHub Actions CI pipeline without external SaaS bottlenecks.

## Ecosystem Registry

| Repository | Stack | Role & Anchor Peers |
|---|---|---|
| `tessera-order` | Rust, Go | SIMD ordering & selection engine (`std`, `rayon`, `glidesort`, `ips4o`, `vqsort`, Go `slices`) |
| `flexser` | C++20 | High-throughput multi-format serde, columnar bridge, lossless media & archives (`yyjson`, `simdjson`, `pugixml`, `toml++`) |
| `dct8` | C++20 | Non-intrusive local GC (`Gen-Stride-Immix`) & 4 GiB `lexical_arena` (`mimalloc`, system `malloc`, Go `Green Tea GC`) |
| `unipar` | C++20 | Unified async I/O & work-stealing parallel compute (`oneTBB`, `Taskflow`, `Tokio`, `Rayon`, `io_uring`) |
| `v16` | C++20, Python 3.15+ | CPython PEP 523/Vectorcall JIT backed by `dct8` and `unipar` (CPython 3.15, C++20 `-O3`, NumPy, V8) |
| `symusic` & `pyvec` | C++20, `nanobind` | Symbolic music representation & zero-copy typed Python vector containers (`mido`, `pretty_midi`, `midifile`, `nanobind::ndarray`) |

## `benchkit` Contract

1. **Declarative Catalog (`bench/catalog.toml`) & Plans (`bench/plans/*.toml`)**:
   - Generic faceted case identities: `<operation>/<axis_1>/.../<axis_k>@<execution>`.
   - Automatic throughput/latency derivation from `unit = "bytes" | "ops" | "items"` and `work_units`.
2. **Lockstep IPC (`benchkit.ipc.v1`)**:
   - Line-delimited JSON over `stdin`/`stdout` (`info`, `list`, `prepare`, `batch`).
   - `batch` restores inputs outside the clock, runs `count` iterations inside the clock, and verifies semantic equivalence + 64-bit `digest` outside the clock.
3. **Persisted `RunBundle v1` (`bench/results/<session>/`)**:
   - `manifest.json`: `benchkit.manifest.v1` provenance, build hashes, ISA tier, and CPU `uarch` fingerprint.
   - `samples.jsonl`: Append-only discriminated union (`pair`, `block`, `resource`, `host_probe`).
   - `summary.json`, `report.md`, `*.svg`: Pure offline functions of `(manifest.json, samples.jsonl)`.
4. **Action-Native `benchmark-data` History**:
   - Partitioned by `<uarch>/<implementation>/YYYY-MM.jsonl` on homogeneous `ubuntu-24.04-arm` (`neoverse-n2`) and uarch-tagged `ubuntu-24.04` x86 runners, tracking dimensionless speedup ratios vs pinned 3rd-party anchors alongside memory peaks and core production LOC.

## Language Worker SDKs

Single-file, zero-dependency worker adapters in `sdk/`:
- `sdk/cpp/benchkit.hpp` (C++20 header-only)
- `sdk/rust/benchkit.rs` (Rust std-only module)
- `sdk/go/benchkit.go` (Go stdlib-only file)
- `sdk/python/benchkit.py` (Python 3.10+ stdlib-only module)

## `govkit` Contract

Declarative `policy.toml` enforced via `@ast-grep/napi` across C, C++, Rust, Go, Python, and TypeScript:
- License header (`SPDX-License-Identifier`) & canonical symlink (`CLAUDE.md -> AGENTS.md`) verification.
- Scoped lint-suppression rules (banning unscoped `NOLINT`, `#pragma clang/GCC diagnostic ignored`, `#[allow(warnings)]`, bare `# type: ignore` / `# noqa` without reason).
- Module/header boundary rules (e.g., banning `<hwy/highway.h>` in public headers or `<Python.h>` in pure C++ substrates).
- Single-header amalgamation / synced SDK file hash checks.
- AST comment- and test-stripped core production LOC delta (`foundry code`).

## Day-0 Bootstrap Protocol

`foundry bootstrap --lang <cpp|rust|go|py-cpp> --name <repo>` generates the complete AI-native iron cage (`AGENTS.md`, `.agentic-review.md`, `policy.toml`, `bench/catalog.toml`, `bench/plans/{local,continuous}.toml`, thin worker + oracle harness, and `.github/workflows/ci.yml` calling Foundry's reusable workflows) before optimization work begins.
