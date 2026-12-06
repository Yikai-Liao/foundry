# Working on Foundry

Foundry is the ecosystem control plane, shared benchmark engine (`benchkit`), AI-native mechanical governance suite (`govkit`), reusable CI library, and Day-0 project scaffolder for Yikai Liao's high-performance systems repositories (`tessera-order`, `flexser`, `dct8`, `unipar`, `v16`, `symusic`, `pyvec`, and future Go/Rust/C++ libraries). Prefer fewer concepts, states, and independently maintained rules over bespoke per-repo tooling. Code and documentation are in English.

## Start with the task

| Task | Read |
|---|---|
| `benchkit` schema, IPC protocol, statistics, or figures | [`ARCHITECTURE.md`](ARCHITECTURE.md#benchkit-contract), `src/benchkit/schema.ts`, `src/benchkit/statistics.ts` |
| Language worker SDKs (`C++20`, `Rust`, `Go`, `Python`) | [`ARCHITECTURE.md`](ARCHITECTURE.md#language-worker-sdks), `sdk/` |
| `govkit` AST boundaries, lint-suppression rules, or LOC accounting | [`ARCHITECTURE.md`](ARCHITECTURE.md#govkit-contract), `src/govkit/` |
| Day-0 new library scaffolding | [`ARCHITECTURE.md`](ARCHITECTURE.md#day-0-bootstrap-protocol), `src/bootstrap/scaffold.ts` |
| Reusable GitHub Actions workflows or AOT binaries | `.github/workflows/`, `.github/actions/` |

## Core design discipline

- **Single authority across the ecosystem.** Every schema (`benchkit.manifest.v1`, `samples.jsonl`, `summary.json`, `benchmark-data`), statistical test (exact binomial ≥99% median CI with ±5% deadzone; A/A block envelope), figure template, and AST governance rule has one owner in Foundry. Consumer repositories hold only declarative `bench/catalog.toml`, `bench/plans/*.toml`, `policy.toml`, and thin domain workers.
- **Zero unverified timing.** Every `pair` or `block` observation must carry `verified: true` and a non-empty 64-bit output `digest` computed outside the timed region. Parsers reject unverified or mismatched digests fail-closed.
- **Plot isolation.** `src/benchkit/plot/` remains pure data-in, deterministic SVG-out with zero filesystem, network, or Node subprocess imports so identical templates serve CLI offline reports and browser dashboards.
- **Compact agent-first CLI.** Subprocess logs stream to `<out>.log`; stdout prints one compact JSON summary line unless `--verbose` is requested.

## Commands

```sh
bun install --frozen-lockfile
bun run format
bun run lint
bun run typecheck
bun test
bun run aot:build
```

Use Conventional Commits (`feat(benchkit): ...`, `fix(govkit): ...`), sign off with `git commit -s`, and ensure every new TypeScript, C++, Rust, Go, Python, or shell file starts with `SPDX-License-Identifier: BSD-2-Clause`.
