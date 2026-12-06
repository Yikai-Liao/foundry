---
name: scaffold-infra-repo
description: >-
  Scaffolds a new AI-native high-performance C++, Rust, Go, or Python+C++ infrastructure library
  using Yikai-Liao/foundry's Day-0 iron-cage protocol (AGENTS.md, policy.toml AST boundaries,
  differential oracle verification, benchkit worker vs 3rd-party anchors, and Action CI).
  Use this skill whenever the user wants to start, initialize, or bootstrap a new performance-critical
  systems library instead of vibe-coding in an unguarded directory.
---

# Day-0 AI-Native Infrastructure Library Bootstrapper

Never write optimized algorithms in an empty, unguarded directory. Always erect the mechanical verification and benchmark cage **first**, commit a trivial naive reference (`Commit #1`), and iterate exclusively inside the closed loop.

## Step 1: Generate the Foundry Skeleton

Run the Foundry bootstrapper from `/Users/lyk/code`:

```sh
export PATH="$HOME/.bun/bin:$PATH"
bun /Users/lyk/code/foundry/src/cli.ts bootstrap \
  --lang <cpp|rust|go|py-cpp> \
  --name <repo-name> \
  --dir /Users/lyk/code/<repo-name>
```

Initialize Git and link `@yikai/foundry` locally for zero-latency CLI calls:

```sh
cd /Users/lyk/code/<repo-name>
git init -b main
bun install
```

## Step 2: Define Domain Contracts & Differential Oracle BEFORE Fast Paths

1. Edit `ARCHITECTURE.md` and `conformance/semantics.md` to define the single shared `core/` engine vs thin public `adapters/`.
2. Configure `policy.toml`:
   - Set `[code].core` to the exact core engine source globs so `bun run --silent tools code` tracks net LOC cost on every experiment.
   - Add `[[boundaries]]` (`forbid_includes` / `forbid_imports`) to mechanically isolate SIMD (`<hwy/highway.h>`), runtime headers (`<Python.h>`), or internal headers from public facades.
3. Wire at least **one external 3rd-party or standard-library reference anchor** into `bench/catalog.toml` and `bench/worker.*`:
   - `verify()` MUST compute a deterministic 64-bit output digest outside the clock and assert exact semantic equivalence against the reference oracle (including under randomized canary seeds such as `seed = 99991`).

## Step 3: Land `Commit #1` (Naive Reference Implementation)

1. Implement the simplest, obviously-correct ~50-line baseline in `src/` (zero SIMD, zero manual unrolling, zero special cases).
2. Verify all four gates pass before any optimization work:
   ```sh
   bun run --silent tools check
   bun run --silent tools plan local
   bun run --silent tools compare peers --blocks 3
   ```
3. Commit with DCO sign-off:
   ```sh
   git add -A && git commit -s -m "feat: initialize Day-0 contract, oracle, and naive baseline"
   ```

## Step 4: Closed-Loop Optimization Protocol

For every subsequent `perf(...)` or `feat(...)` iteration:
- Run `bun run --silent tools check` to verify zero AST boundary leaks or unscoped lint suppressions.
- Run `bun run --silent tools code HEAD` to audit core engine LOC growth against speedup magnitude.
- Run `bun run --silent tools compare commit HEAD` to verify statistically significant speedup outside the 99% exact binomial ±5% deadzone.
