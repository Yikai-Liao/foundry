# Roadmap

This page tracks open enhancements and their acceptance criteria. Current behavior is documented in [`conformance/semantics.md`](conformance/semantics.md) and [`docs/design/engine.md`](docs/design/engine.md).

## `benchkit`

- **In-process linked revision harness (`compare revisions`)**: Support linking renamed baseline and current static libraries into a single address space with repeated-current A/A placement controls for C++ and Rust, matching `tessera-order`'s source-attribution protocol. Done when symbol/section non-folding checks and A/A bounds are verified in `tests/`.
- **Hardware counter and Linux `perf` probe**: Optional non-verdict diagnostic wrapper recording `instructions:u` and `branch-misses:u` on Linux runners without altering `perf_event_paranoid`.

## Ecosystem onboarding

- **Onboard `unipar`**: Wire polyglot `cpp/` layout, work-stealing + async I/O orthogonal cases vs `oneTBB` / `Tokio`, and Core Engine Production SLOC gates.
- **Onboard `symusic` and `pyvec`**: Migrate to `uv` + `scikit-build-core` + `nanobind` and Foundry benchmarks after coordinating worktree changes.
