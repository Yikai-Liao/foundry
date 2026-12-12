# Benchmarking

## Local workflow

```sh
# Validate catalog and selected cases (use --lang <lang> when bench/<lang>/catalog.toml exists)
bun run --silent tools plan local

# Screen working-tree changes against HEAD with lockstep AB/BA process pairs
bun run --silent tools compare commit HEAD --pairs 15

# Compare against 3rd-party reference baselines in shuffled A/A-controlled blocks
bun run --silent tools compare peers --blocks 3

# Inspect Core Engine Production SLOC delta
bun run --silent tools code HEAD --text
```

## Reusable GitHub Actions

Consumer repositories wire three reusable workflows and one composite history publisher from `Yikai-Liao/foundry`:

1. `governance.yml`: Runs `foundry check`, Conventional Commits PR title validation, and DCO sign-off verification on every push and pull request.
   - Inputs: `language` (default `""`), `cmake-test-flags` (default `""`), `apt-packages` (default `""`), `foundry-ref` (default `"main"`).
2. `pr-benchmarks.yml`: Builds merge-base and PR head once on `ubuntu-24.04-arm`, fans out lockstep paired shards under `setarch -R`, and publishes Check Run verdicts, SVG charts, and sticky PR comments.
   - Inputs:
     - `runner` (default `"ubuntu-24.04-arm"`): GitHub Actions runner label.
     - `language` (default `""`): Selects `bench/<language>/catalog.toml` when nonempty, otherwise `bench/catalog.toml`.
     - `plan` (default `"continuous"`): Benchmark plan preset or path passed to `foundry continuous prepare --plan`.
     - `python-version` (default `""`): Optional `uv` Python request (such as `"3.15"` or `"3.15t"`); installs that interpreter and forwards `FOUNDRY_PYTHON_VERSION` into both worker build and shard execution so `.python-version` pins do not override explicit ABI lanes.
     - `lane` (default `""`): Optional stable lane identifier distinguishing artifact names, `Benchmarks (<project>/<lane>)` Check Runs, `benchmark-images` paths, and sticky PR comments when multiple calls in the same PR share a catalog `project.id` or `language`. When omitted, a deterministic key is derived from nonempty `(language, non-default plan, python-version)`.
     - `apt-packages` (default `""`), `publish` (default `true`), `foundry-ref` (default `"main"`).
   - Note: `pr-benchmarks.yml` does not write to `benchmark-data` and does not accept a `namespace` input.
3. `main-benchmarks.yml`: Runs shuffled peer comparisons on `main` pushes and commits `preview.svg` + monthly JSONL records to the orphan `benchmark-data` branch via `push-benchmark-data`.
   - Inputs: `runner` (default `"ubuntu-24.04-arm"`), `language` (default `""`), `plan` (default `"continuous"`), `python-version` (default `""`), `lane` (default `""`), `namespace` (default `""`), `apt-packages` (default `""`), `blocks` (default `9`), `foundry-ref` (default `"main"`).
   - When `namespace` is nonempty (clean single-line relative path segments, e.g. `"py315"` or `"py315t"`), `push-benchmark-data` isolates that lane's history under `benchmark-data/<namespace>` while sharing one atomic rebase-retry publisher; an empty `namespace` writes to the root of `benchmark-data`.

### Configuring separate ABI or language lanes

To benchmark regular CPython `3.15` and free-threaded `3.15t` concurrently in one consumer workflow without artifact, report, or history collisions:

```yaml
  pr-benchmarks-py315:
    uses: Yikai-Liao/foundry/.github/workflows/pr-benchmarks.yml@main
    with:
      language: py315
      plan: continuous
      python-version: "3.15"
      lane: v16-py315

  pr-benchmarks-py315t:
    uses: Yikai-Liao/foundry/.github/workflows/pr-benchmarks.yml@main
    with:
      language: py315t
      plan: continuous_315t
      python-version: "3.15t"
      lane: v16-py315t

  main-benchmarks-py315:
    uses: Yikai-Liao/foundry/.github/workflows/main-benchmarks.yml@main
    with:
      language: py315
      plan: continuous
      python-version: "3.15"
      namespace: py315

  main-benchmarks-py315t:
    uses: Yikai-Liao/foundry/.github/workflows/main-benchmarks.yml@main
    with:
      language: py315t
      plan: continuous_315t
      python-version: "3.15t"
      namespace: py315t
```
