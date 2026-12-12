# Contributing to Foundry

## Development

Install dependencies with `bun install --frozen-lockfile`. Run all local checks before committing:

```sh
bun run format
bun run lint
bun run typecheck
bun test
```

`tests/sdks.test.ts` exercises all four scaffolded language stacks (`cpp`, `rust`, `go`, `py-cpp` via `uv` + `nanobind`), adversarial JSON IPC inputs, seed-sensitivity canaries, and snapshot relocation.

## Validation

Keep tests focused on schema invariants, statistical edge cases, AST boundary anti-bypass rules, relocated AOT binary execution, and end-to-end multi-language worker contracts. Do not weaken digest length checks, `verified: true` assertions, or provenance hash checks.

## Pull request titles

Foundry accepts Conventional Commits titles up to 500 Unicode code points including the prefix and optional scope. The summary shares this limit and must contain at least two characters. Omit the trailing period.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) (`feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `ci`, `build`) with a concise summary (<= 72 characters) and sign off every commit (`git commit -s`).
