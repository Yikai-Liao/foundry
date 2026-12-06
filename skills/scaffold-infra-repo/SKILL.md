---
name: scaffold-infra-repo
description: >-
  Scaffolds a new AI-native, polyglot-ready C++, Rust, Go, or Python+C++ infrastructure library
  using Yikai-Liao/foundry's Day-0 iron-cage protocol (Tessera multi-language layout, AGENTS.md,
  conformance/semantics.md, docs/, policy.toml AST boundaries & per-language Core SLOC budgets,
  uv + nanobind for Python+C++, differential oracle verification, and Action CI).
  Use this skill whenever the user wants to start, initialize, or bootstrap a new performance-critical
  systems library instead of vibe-coding in an unguarded directory.
---

# Day-0 AI-Native Polyglot Infrastructure Library Bootstrapper

Never write optimized algorithms in an empty, unguarded directory, and never dump single-language `include/` or `src/` trees directly at repository root when a library may grow native Rust/C++/Go/Python implementations. Erect the polyglot mechanical cage **first**, commit a clean naive reference (`Commit #1`), and iterate exclusively inside the closed loop.

## Step 1: Generate the Polyglot Foundry Skeleton

Run the Foundry bootstrapper (`cpp`, `rust`, `go`, or `py-cpp`):

```sh
bun ../foundry/src/cli.ts bootstrap \
  --lang <cpp|rust|go|py-cpp> \
  --name <repo-name> \
  --dir ./<repo-name>
cd ./<repo-name>
git init -b main
bun install
```

Generated repositories follow `tessera-order`'s multi-language architecture:
- Language implementations live in dedicated top-level directories (`cpp/`, `rust/`, `go/`, `python/`) with thin root workspace forwarders (`CMakeLists.txt`, `Cargo.toml`, `go.work`, or `pyproject.toml`). C++20 projects include `.clang-format`, `.clang-tidy`, `-Wall -Wextra -Wpedantic` (MSVC `/W4 /utf-8 /permissive-`), and `cpp/AGENTS.md` (with `cpp/CLAUDE.md -> AGENTS.md`).
- `conformance/semantics.md` (+ `conformance/vectors/`) owns language-agnostic contracts above all language ports.
- `docs/` (`README.md`, `guide/getting-started.md`, `design/engine.md`, `development/benchmarking.md`) owns shared design and measurement rules (`Every fact has one owner`; never create a duplicate root `ARCHITECTURE.md`).
- `bench/` (`catalog.toml`, `plans/`, `bench/<lang>/`) keeps all benchmark code in one place with zero committed raw JSON results.
- For **`py-cpp`**, manage interpreters, builds, and C++ bindings portably via **`uv` + `scikit-build-core` + `nanobind`** (`uv lock && uv sync --locked`, `pins.uv_lock = true`). Never hardcode host paths (`/opt/homebrew`, `/Users/`, `/home/`) or use `ctypes.CDLL`.

## Step 2: Define Shared Semantics, Per-Language Core SLOC & Honest Metrics

1. Edit `conformance/semantics.md` and `docs/design/engine.md` before writing fast paths.
2. Configure `policy.toml`:
   - Configure `[code.languages.<lang>]` to count handwritten core engine files only (excluding public adapters, tests, and machine-generated tables).
   - Add `[[boundaries]]` (`forbid_includes` / `forbid_imports` / `forbid_patterns`) to isolate SIMD (`<hwy/highway.h>`), `<Python.h>`, and internal headers.
3. Configure `bench/catalog.toml` using first-principles physical units:
   - `unit = "bytes"` (`GB/s`) only for conserved byte streams;
   - `unit = "items"` (`ns/item`) for homogeneous element/allocation streams;
   - `unit = "calls"` (`work_units = 1`, latency `ns`/`µs`/`ms`) for composite program/graph tasks (never invent synthetic `ops/s`).

## Step 3: Land `Commit #1` (Naive Reference + Oracle)

1. Implement the simplest ~50-line baseline in `<lang>/` and wire at least one external reference anchor in `bench/<lang>/`.
2. Verify all gates pass:
   ```sh
   bun run --silent tools check
   bun run --silent tools code HEAD --text
   bun run --silent tools compare peers --blocks 3
   ```
3. Commit with DCO sign-off (`git commit -s`) and push to `origin/main`.
