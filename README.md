# Foundry

Unified benchmark engine (`benchkit`), AI-native mechanical governance suite (`govkit`), Action-native continuous performance workflows, and Day-0 repository scaffolder for Yikai Liao's high-performance systems ecosystem.

## Ecosystem Portfolio

| Library | Stack | Domain | Reference Baselines |
|---|---|---|---|
| **[tessera-order](https://github.com/Yikai-Liao/tessera-order)** | Rust, Go | SIMD ordering, argsort, selection & bucket partition | `std`, `rayon`, `glidesort`, `ips4o`, `vqsort`, DuckDB |
| **[flexser](https://github.com/Yikai-Liao/flexser)** | C++20 | High-throughput multi-format serde, Arrow bridge, lossless media & archives | `yyjson`, `simdjson`, `pugixml`, `toml++` |
| **[dct8](https://github.com/Yikai-Liao/dct8)** | C++20 | Non-intrusive local GC (`Gen-Stride-Immix`) & 4 GiB `lexical_arena` | Microsoft `mimalloc`, system `malloc`, Go `Green Tea GC` |
| **[unipar](https://github.com/Yikai-Liao/unipar)** | C++20 | Unified async I/O & work-stealing parallel compute | Intel `oneTBB`, `Taskflow`, Rust `Tokio` + `Rayon`, `io_uring` |
| **[v16](https://github.com/Yikai-Liao/v16)** | C++20, Python 3.15+ | CPython PEP 523 / Vectorcall JIT engine (backed by `dct8` + `unipar`) | CPython 3.15, C++20 `-O3`, NumPy, V8 |
| **[symusic](https://github.com/Yikai-Liao/symusic) & [pyvec](https://github.com/Yikai-Liao/pyvec)** | C++20, `nanobind` | Symbolic music toolkit & zero-copy typed Python vector containers | `mido`, `pretty_midi`, `midifile`, `nanobind::ndarray` |

## Unified Agent-First CLI

Every repository in the ecosystem exposes the identical command contract via `"@yikai/foundry"`:

```sh
bun run --silent tools check                   # AST boundaries, SPDX, symlinks & lint-suppression gate
bun run --silent tools code HEAD               # AST-stripped core production LOC delta
bun run --silent tools plan local              # Preview benchmark cases & compiler provenance
bun run --silent tools compare commit HEAD     # Lockstep fresh-process AB/BA paired revision screen
bun run --silent tools compare peers           # Shuffled A/A-controlled comparison vs 3rd-party anchors
bun run --silent tools report <bundle-dir>     # Offline deterministic SVG + Markdown + JSON regeneration
bun run --silent tools status --pr 42          # Exact-SHA GitHub Check Runs & benchmark verdicts
```

## Bootstrapping a New Systems Library (Day-0 Protocol)

Never start a new Go / Rust / C++ library in an unguarded empty directory. Scaffold the complete AI-native iron cage with a Commit #1 naive reference and differential oracle in 5 seconds:

```sh
bunx --bun github:Yikai-Liao/foundry bootstrap --lang cpp --name my-fast-lib
```

## License

[BSD-2-Clause](LICENSE)
