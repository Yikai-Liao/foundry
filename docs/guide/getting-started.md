# Getting started

## Bootstrapping a new polyglot repository

Scaffold a new repository with `cpp/`, `rust/`, `go/`, or `py-cpp` (`uv` + `scikit-build-core` + `nanobind`) structure, `conformance/`, `docs/`, and differential benchmark worker:

```sh
# From a Foundry checkout with Bun 1.5.0
bun install --frozen-lockfile --ignore-scripts
bun src/cli.ts bootstrap --lang cpp --name my-engine --dir ../my-engine
cd ../my-engine
git init -b main
bun install
bun run --silent tools check --workflow-pins
```

For `py-cpp`, run `uv lock` before checking. Bootstrap uses a fixed published Foundry revision by default. Override it with `--foundry-ref <40 lowercase hex characters>` (API: `foundryRef`); `--owner` also selects the owner of the Foundry fork.

## Upgrading Foundry

Update the GitHub dependency, run `bun install`, and commit the refreshed `bun.lock` together with the [workflow changes](../development/benchmarking.md#configuring-separate-abi-or-language-lanes). Each reusable job needs both `uses: <owner>/foundry/.github/workflows/<file>@<sha>` and its own `with.foundry-ref: "<sha>"`. The first selects workflow code; the second selects the CLI instead of inheriting a potentially older default.

The published bootstrap default predates the consistency check. To audit an older pin, run `bun src/cli.ts check --workflow-pins --cwd ../my-engine` from this checkout. Setting `workflow_sha = true` under `[pins]` also enables this check and additionally requires SHAs for other external actions.

The consistency check applies to root `dependencies` or `devDependencies` containing `@yikai/foundry` from `github:<owner>/foundry`. It compares the full package SHA with every Foundry reusable workflow call and its explicit CLI input. When a text `bun.lock` exists it checks the root request and resolved package revision (7–40 matching hex digits). It does not require a lockfile or create a workflow requirement. Other package sources and workflow-only users retain the general action pin checks. This is an offline configuration check, not verification of a running binary or remote commit.

## Polyglot repository layout

Foundry standardizes multi-language systems repositories around [`tessera-order`](https://github.com/Yikai-Liao/tessera-order)'s layout so adding a native `rust/` implementation alongside `cpp/` requires zero directory migration:

```text
<repo>/
├── AGENTS.md & CLAUDE.md       # Agent routing table & engineering rules
├── README.md                   # Problem statement, quick start, status by language
├── RELEASING.md & ROADMAP.md   # Per-language versioning & open work
├── policy.toml                 # AST boundaries, SPDX, pins, per-language Core SLOC
├── conformance/                # Shared language-agnostic semantics & golden vectors
├── docs/                       # Single-owner guide, engine reference & benchmarking docs
├── bench/                      # Shared catalog.toml, plans/, and bench/<lang>/ workers
├── cpp/                        # C++20 implementation (include/, src/, tests/)
├── rust/                       # Native Rust crates (Cargo workspace members)
└── python/                     # Python bindings (managed via uv + nanobind)
```

## Configuring `policy.toml`

Track each language engine's handwritten Core Production SLOC independently under `[code.languages.<lang>]`:

```toml
schema = 1

[license]
spdx = "BSD-2-Clause"
include = ["cpp/**/*.hpp", "cpp/**/*.cpp", "rust/**/*.rs"]

[symlinks]
"CLAUDE.md" = "AGENTS.md"

[code]
core = ["cpp/src/**/*.cpp"]

[code.languages.cpp]
core = ["cpp/src/**/*.cpp"]

[code.languages.rust]
core = ["rust/*/src/**/*.rs"]
```
