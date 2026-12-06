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

Consumer repositories wire three reusable workflows from `Yikai-Liao/foundry`:

1. `governance.yml`: Runs `foundry check`, Conventional Commits PR title validation, and DCO sign-off verification on every push and pull request.
2. `pr-benchmarks.yml`: Builds merge-base and PR head once on `ubuntu-24.04-arm`, fans out lockstep paired shards under `setarch -R`, and posts Check Run verdicts + SVG charts. Accepts optional `language` input for multi-language repositories.
3. `main-benchmarks.yml`: Runs 9-block shuffled peer comparisons on `main` pushes and commits `preview.svg` + monthly JSONL records to the orphan `benchmark-data` branch.
