# Working on Foundry

Build a small, deterministic verification, benchmarking, and governance engine shared across C++20, Rust, Go, and Python + C++ systems repositories. Prefer explicit schemas, pure data transformations, and single-owner rules over extra layers. Code and documentation are in English.

## Start with the task

| Task | Read |
|---|---|
| IPC protocol, statistical verdicts, or SLOC semantics | [Shared semantics](conformance/semantics.md), [engine reference](docs/design/engine.md) |
| `benchkit` runner, workspace snapshots, or SVG charts | [Engine reference](docs/design/engine.md), [benchmarking](docs/development/benchmarking.md) |
| `govkit` AST rules, boundaries, or `[code.languages]` | [`policy.toml`](policy.toml), [`src/govkit/`](src/govkit/) |
| Day-0 repository scaffolding or SDKs | [`src/bootstrap/`](src/bootstrap/), [`sdk/`](sdk/), [`skills/scaffold-infra-repo/SKILL.md`](skills/scaffold-infra-repo/SKILL.md) |
| Commit, PR, or roadmap | [`CONTRIBUTING.md`](CONTRIBUTING.md), [`ROADMAP.md`](ROADMAP.md), [ownership table](docs/README.md#who-owns-what) |

## Development loop

Run from the repository root with Bun 1.4.5:

- Lint and self-governance gate: `bun run lint`
- Typecheck: `bun run typecheck`
- Unit and multi-language SDK e2e suite: `bun test`
- Core Engine Production SLOC delta: `bun src/cli.ts code HEAD --text`
- Self-benchmark screen: `bun src/cli.ts compare peers --blocks 3`
- Build standalone AOT binary: `bun run aot:build`

Keep raw benchmark outputs outside Git (`bench/results/` and `target/` are ignored).

## Design boundaries

- **`govkit` independence**: `src/govkit/` never imports from `src/benchkit/` or `src/bootstrap/`.
- **Pure SVG plotting**: `src/benchkit/plot/` accepts typed data structures and returns deterministic SVG strings with zero filesystem, child-process, or network access.
- **Portable toolchains**: Python + C++ builds execute exclusively through `uv` (`pyproject.toml` + `uv.lock`) + `scikit-build-core` + `nanobind`; never hardcode host paths (`/opt/homebrew`, `/Users/`, `/home/`) or load shared libraries via `ctypes.CDLL`.
- **Focused modules**: Every source file under `src/` stays within `policy.toml`'s 550 production SLOC budget.
