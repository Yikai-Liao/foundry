---
name: scaffold-infra-repo
description: >-
  Scaffolds a new AI-native high-performance C++, Rust, Go, or Python+C++ infrastructure library
  using Yikai-Liao/foundry's Day-0 iron-cage protocol (AGENTS.md, policy.toml AST boundaries &
  Core Engine LOC budgets, uv + nanobind for Python+C++, differential oracle verification,
  orthogonal multi-regime benchkit workers vs 3rd-party anchors, and Action CI).
  Use this skill whenever the user wants to start, initialize, or bootstrap a new performance-critical
  systems library instead of vibe-coding in an unguarded directory.
---

# Day-0 AI-Native Infrastructure Library Bootstrapper

Never write optimized algorithms in an empty, unguarded directory. Always erect the mechanical verification, Core Engine LOC budget, and benchmark cage **first**, commit a clean naive reference (`Commit #1`), and iterate exclusively inside the closed loop.

## Step 1: Generate the Foundry Skeleton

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

For **`py-cpp`** projects, all Python interpreters, build backends, and C++ bindings MUST be managed portably via **`uv` + `scikit-build-core` + `nanobind`** (`uv lock && uv sync --locked`, `pins.uv_lock = true`):
- Never hardcode OS/machine paths (`/opt/homebrew`, `/Users/...`, `/home/...`) in `CMakeLists.txt` or scripts.
- Never load `.so`/`.dylib` manually via `ctypes.CDLL`; bind C++20 modules cleanly via `nanobind` (falling back to raw CPython `Python_add_library` only for low-level PEP 523 / Vectorcall hooks that `nanobind` cannot express).

## Step 2: Define Architecture Boundaries, Core LOC Subsystems & Orthogonal Benchmarks

1. **Architecture & Semantics (`ARCHITECTURE.md`, `conformance/semantics.md`)**:
   - Separate the single shared `core/` engine from thin declarative `formats/` or `adapters/`.
2. **Mechanical Policy (`policy.toml`)**:
   - Configure `[code].core` and `[code.subsystems]` so `bun run --silent tools code` tracks AST comment/test-stripped Core Engine LOC per subsystem on every PR and `main` commit.
   - Configure `[[max_loc]]` budgets on headers/modules to prevent special-case sprawl.
   - Configure `[[boundaries]]` (`forbid_imports`, `forbid_patterns`) to isolate SIMD (`^hwy/`), runtime headers (`^Python\.h$`), and ban machine-local paths (`/opt/homebrew`, `ctypes\.CDLL`).
3. **Orthogonal, Fast, Authoritative Benchmark Suite (`bench/catalog.toml`, `bench/worker.*`)**:
   - Wire at least **one genuine 3rd-party reference anchor** (`yyjson`, `mimalloc`, stock CPython, `TBB`, etc.).
   - Cover **all orthogonal failure modes** (e.g. polymorphic/megamorphic dispatch, cold compile tax, write barriers, cyclic/high-survival graphs) rather than cherry-picked micro-loops, calibrated so individual calls take `~0.2–2 ms` (`< 20s` local suite, `< 35s` sharded CI).
   - Derive all inputs from `seed` (checked by Foundry's `seed=99991` canary) and verify exact 64-bit output digests outside the timer.

## Step 3: Land `Commit #1` (Clean Reference Baseline)

1. Implement a ~50–100 line obviously-correct baseline in `src/` (zero SIMD, zero manual unrolling).
2. Verify all gates pass:
   ```sh
   bun run --silent tools check
   bun run --silent tools code
   bun run --silent tools compare peers --blocks 3
   ```
3. Commit with DCO sign-off and push:
   ```sh
   git add -A && git commit -s -m "feat: initialize Day-0 contract, oracle, and baseline"
   ```

## Step 4: Closed-Loop Optimization Protocol

For every subsequent `perf(...)` or `refactor(...)` iteration:
- `bun run --silent tools check` — zero AST boundary leaks, path hacks, or unscoped lint suppressions.
- `bun run --silent tools code HEAD` — audit Core Engine LOC delta per subsystem against speedup magnitude.
- `bun run --silent tools compare commit HEAD --pairs 10` — verify statistically significant speedup outside the 99% exact binomial ±5% deadzone with zero regressions.
