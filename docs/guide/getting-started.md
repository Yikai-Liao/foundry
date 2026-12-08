# Getting started

## Bootstrapping a new polyglot repository

Scaffold a new repository with `cpp/`, `rust/`, `go/`, or `py-cpp` (`uv` + `scikit-build-core` + `nanobind`) structure, `conformance/`, `docs/`, and differential benchmark worker:

```sh
bunx --bun github:Yikai-Liao/foundry bootstrap --lang cpp --name my-engine --dir ./my-engine
cd ./my-engine
git init -b main
bun install
bun run --silent tools check
```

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

[pr]
max_changed_files = 8
max_added_lines = 280
exempt_pure_deletion = true
exclude = ["*.lock", "bun.lock", "Cargo.lock", "uv.lock"]
[decisions]
dir = "docs/decisions"
```

When `foundry check --base <ref>` runs, `[pr]` enforces `max_changed_files` and `max_added_lines` (net added lines across non-excluded paths), rejects added or modified binary blobs (`[pr-binary]`), and exempts pure deletions only when every non-excluded changed path was deleted (`exempt_pure_deletion = true`). Markdown files under `[decisions].dir` (default `docs/decisions`, excluding unprefixed `README.md`) use `+++` TOML frontmatter (`id`, `title`, `status = "proposed" | "accepted" | "superseded"`, optional `kind = "decision" | "forbid"`, `anchors`, `retires`, `supersedes`) to verify live AST code/region anchors (`path#symbol`) and reject lingering retired files or symbols; `foundry check --base <ref>` also reports touched active anchors in `hitDecisions`.
