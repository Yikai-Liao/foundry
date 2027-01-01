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

Consumer repositories wire three reusable workflows and one composite publisher from `Yikai-Liao/foundry`:

1. `governance.yml`: Runs `foundry check`, Conventional Commits PR title validation, and DCO sign-off verification on every push and pull request.
   - Inputs: `language` (default `""`), `cmake-test-flags` (default `""`), `apt-packages` (default `""`), `foundry-ref` (default `"main"`).
2. `pr-benchmarks.yml`: Builds merge-base and PR tip once on `ubuntu-24.04-arm`, fans out lockstep paired shards under `setarch -R`, and publishes Check Run verdicts, SVG charts, and sticky PR comments.
   - Inputs:
     - `runner` (default `"ubuntu-24.04-arm"`): GitHub Actions runner label.
     - `language` (default `""`): Selects `bench/<language>/catalog.toml` when nonempty, otherwise `bench/catalog.toml`.
     - `plan` (default `"continuous"`): Benchmark plan preset or path passed to `foundry continuous prepare --plan`.
     - `python-version` (default `""`): Optional `uv` Python request (such as `"3.15"` or `"3.15t"`); installs that interpreter and forwards `FOUNDRY_PYTHON_VERSION` into both worker build and shard execution so `.python-version` pins do not override explicit ABI lanes.
     - `lane` (default `""`): Optional stable lane identifier distinguishing artifact names, `Benchmarks (<project>/<lane>)` Check Runs, `benchmark-images` paths, and sticky PR comments from all other lanes (including the default un-laned report, even when `lane` matches the project ID). When omitted, a collision-free hashed key is derived from nonempty `(language, non-default plan, python-version)`.
     - `apt-packages` (default `""`), `publish` (default `true`), `foundry-ref` (default `"main"`).
   - Note: `pr-benchmarks.yml` requires a `pull_request` event payload (`if: github.event_name == 'pull_request'`), does not write to `benchmark-data`, and does not accept a `namespace` input.
3. `main-benchmarks.yml`: Runs shuffled peer comparisons on `main` pushes and commits `preview.svg` + monthly JSONL records to the orphan `benchmark-data` branch via `push-benchmark-data`.
   - Inputs: `runner` (default `"ubuntu-24.04-arm"`), `language` (default `""`), `plan` (default `"continuous"`), `python-version` (default `""`), `lane` (default `""`), `namespace` (default `""`), `apt-packages` (default `""`), `blocks` (default `9`), `foundry-ref` (default `"main"`).
   - When `namespace` is nonempty (`/`-separated segments each starting with an ASCII letter or digit, e.g. `"py315"` or `"abi/py315t"`), `push-benchmark-data` writes under `benchmark-data/_lanes/<namespace>/_root`, keeping every namespaced destination prefix-free with respect to both legacy root `<uarch>/preview.svg` outputs and nested parent/child namespaces while sharing one atomic rebase-retry publisher; an empty `namespace` writes to the root of `benchmark-data`.

### Configuring separate ABI or language lanes

When combining PR and `main` benchmark lanes in one workflow triggered by both `pull_request` and `push`, guard each job by event so PR runs do not publish `main` history and `main` pushes do not invoke PR base-SHA preparation:

```yaml
on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

jobs:
  governance:
    uses: Yikai-Liao/foundry/.github/workflows/governance.yml@130d7884f4c3d6e04515992798c18c9eb11d5a24
    with:
      foundry-ref: "130d7884f4c3d6e04515992798c18c9eb11d5a24"

  pr-benchmarks-py315:
    if: github.event_name == 'pull_request'
    needs: [governance]
    permissions:
      contents: write
      checks: write
      pull-requests: write
    uses: Yikai-Liao/foundry/.github/workflows/pr-benchmarks.yml@130d7884f4c3d6e04515992798c18c9eb11d5a24
    with:
      foundry-ref: "130d7884f4c3d6e04515992798c18c9eb11d5a24"
      plan: continuous
      python-version: "3.15"
      lane: py315

  pr-benchmarks-py315t:
    if: github.event_name == 'pull_request'
    needs: [governance]
    permissions:
      contents: write
      checks: write
      pull-requests: write
    uses: Yikai-Liao/foundry/.github/workflows/pr-benchmarks.yml@130d7884f4c3d6e04515992798c18c9eb11d5a24
    with:
      foundry-ref: "130d7884f4c3d6e04515992798c18c9eb11d5a24"
      plan: continuous
      python-version: "3.15t"
      lane: py315t

  main-benchmarks-py315:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    needs: [governance]
    permissions:
      contents: write
    uses: Yikai-Liao/foundry/.github/workflows/main-benchmarks.yml@130d7884f4c3d6e04515992798c18c9eb11d5a24
    with:
      foundry-ref: "130d7884f4c3d6e04515992798c18c9eb11d5a24"
      plan: continuous
      python-version: "3.15"
      namespace: py315

  main-benchmarks-py315t:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    needs: [governance]
    permissions:
      contents: write
    uses: Yikai-Liao/foundry/.github/workflows/main-benchmarks.yml@130d7884f4c3d6e04515992798c18c9eb11d5a24
    with:
      foundry-ref: "130d7884f4c3d6e04515992798c18c9eb11d5a24"
      plan: continuous
      python-version: "3.15t"
      namespace: py315t
```

The configuration above shares the default scaffolded `bench/catalog.toml` and `bench/plans/continuous.toml` out of the box. If a lane instead passes a custom `language: <dir>` or `plan: <name>`, add the corresponding `bench/<dir>/catalog.toml` and `bench/plans/<name>.toml`, and ensure `policy.toml` either uses a top-level `[code]` scope without `[code.languages.*]` or declares a matching `[code.languages.<dir>]` entry for PR code-delta evaluation.
