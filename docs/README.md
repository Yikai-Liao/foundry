# Documentation

Every fact has one owner. Other pages link to it rather than duplicating schemas, thresholds, or command tables.

## Start here

| Task | Read |
|---|---|
| Adopt Foundry in a repository or scaffold a new library | [Getting started](guide/getting-started.md) |
| Check IPC, statistical, unit, or SLOC contracts | [Shared semantics](../conformance/semantics.md) |
| Modify `benchkit`, `govkit`, or `bootstrap` | [Engine reference](design/engine.md) |
| Run paired screens, peer benchmarks, or CI workflows | [Benchmarking](development/benchmarking.md) |
| Contribute or inspect planned work | [Contributing](../CONTRIBUTING.md), [Roadmap](../ROADMAP.md) |

## Who owns what

| Fact | Owner | Update it when |
|---|---|---|
| IPC wire schema, statistical rules, physical units, and AST SLOC rules | [`conformance/semantics.md`](../conformance/semantics.md) | Protocol, statistical, or SLOC semantics change |
| Internal module boundaries (`benchkit`, `govkit`, `bootstrap`, `sdk`) | [`docs/design/engine.md`](design/engine.md) | Module responsibilities or boundaries move |
| Consumer onboarding and `policy.toml` / `catalog.toml` setup | [`docs/guide/getting-started.md`](guide/getting-started.md) | Configuration syntax or setup steps change |
| CLI benchmark commands and reusable GitHub Actions | [`docs/development/benchmarking.md`](development/benchmarking.md) | CLI flags or CI workflows change |
| Day-0 scaffolding procedure for coding agents | [`skills/scaffold-infra-repo/SKILL.md`](../skills/scaffold-infra-repo/SKILL.md) | Bootstrap conventions change |
| Unfinished features | [`ROADMAP.md`](../ROADMAP.md) | Work starts, lands, or is dropped |
