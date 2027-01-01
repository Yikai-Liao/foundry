// SPDX-License-Identifier: BSD-2-Clause

import { SHA40_RE } from "../govkit/foundry_pins.ts";

export const DEFAULT_FOUNDRY_REF = "130d7884f4c3d6e04515992798c18c9eb11d5a24";

export function renderSharedDocs(name: string, owner = "Yikai-Liao") {
  return {
    editorconfig: `root = true

[*]
charset = utf-8
end_of_line = lf
insert_final_newline = true
trim_trailing_whitespace = true
indent_style = space
indent_size = 4

[*.{yml,yaml,json,toml,md,ts}]
indent_size = 2

[*.md]
trim_trailing_whitespace = false
`,
    gitattributes: `* text=auto eol=lf
`,
    license: `BSD 2-Clause License

Copyright (c) 2026 Yikai Liao <lyk-boya@outlook.com>

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
`,
    readme: `<h1 align="center">${name}</h1>

<p align="center">
  <strong>High-throughput multi-language infrastructure engine.</strong><br>
  Shared semantic contracts, differential oracle verification, and mechanical boundaries.
</p>

<p align="center">
  <a href="https://github.com/${owner}/${name}/actions/workflows/ci.yml"><img src="https://github.com/${owner}/${name}/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/${owner}/${name}/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-BSD--2--Clause-blue.svg" alt="License: BSD-2-Clause"></a>
</p>

## Why ${name}

Describe the fundamental cost or memory trade-off ${name} resolves and how one shared engine design serves every operation and language port.

## Quick start

See [\`docs/guide/getting-started.md\`](docs/guide/getting-started.md) for installation and examples.

## Performance

Continuous measurements run on pull requests and \`main\` via [Foundry](https://github.com/${owner}/foundry); see [\`docs/development/benchmarking.md\`](docs/development/benchmarking.md) for local paired A/B screens and peer comparisons.

[![Main performance trend](https://raw.githubusercontent.com/${owner}/${name}/benchmark-data/preview.svg)](docs/development/benchmarking.md)

## When to use something else

Document explicit non-goals and inputs where a simpler or standard-library alternative is preferable.

## Status by language

Each language implementation lives in its own top-level directory and is versioned independently ([\`RELEASING.md\`](RELEASING.md)).

| Capability | C++20 | Rust | Python |
|---|---|---|---|
| Core baseline & differential oracle | Planned | Planned | Planned |

## Learn more

| Topic | Document |
|---|---|
| Shared behavioral and memory guarantees | [\`conformance/semantics.md\`](conformance/semantics.md) |
| Engine boundaries and invariants | [\`docs/design/engine.md\`](docs/design/engine.md) |
| Benchmark commands and physical metrics | [\`docs/development/benchmarking.md\`](docs/development/benchmarking.md) |
| Documentation ownership index | [\`docs/README.md\`](docs/README.md) |

## Contributing

Please read [\`CONTRIBUTING.md\`](CONTRIBUTING.md) before submitting changes. All commits require a [Developer Certificate of Origin](https://developercertificate.org/) sign-off (\`git commit -s\`).

## License

${name} is licensed under the [BSD 2-Clause License](LICENSE).
`,
    agents: `# Working on ${name}

Build a small, reliable engine with shared semantics across language implementations, thin public adapters, and mechanical governance. Prefer fewer concepts and states over extra abstraction. Code and documentation are in English.

## Start with the task

| Task | Read |
|---|---|
| Behavior, safety, or memory guarantees | [Semantics](conformance/semantics.md), [engine reference](docs/design/engine.md), [validation](CONTRIBUTING.md#validation) |
| Performance-sensitive engine changes | [Engine reference](docs/design/engine.md) and [benchmarking](docs/development/benchmarking.md) |
| Mechanical boundaries or Core SLOC | [\`policy.toml\`](policy.toml), [review rules](.agentic-review.md) |
| Documentation, roadmap, or release | [Ownership table](docs/README.md#who-owns-what), [\`ROADMAP.md\`](ROADMAP.md), [\`RELEASING.md\`](RELEASING.md) |

## Development loop

Use the maintained Foundry CLI from the repository root (compact single-line JSON output for agents):

\`\`\`sh
bun run --silent tools check
bun run --silent tools code HEAD
bun run --silent tools plan local
bun run --silent tools compare commit HEAD
bun run --silent tools compare peers --blocks 3
bun run --silent tools status --pr NUMBER
\`\`\`

Keep raw benchmark outputs outside Git. Each language implementation follows its own language idioms inside \`cpp/\`, \`rust/\`, \`go/\`, or \`python/\` while sharing [\`conformance/semantics.md\`](conformance/semantics.md) and \`conformance/vectors/\`.
`,
    review: `# Review rules for ${name}

- **Complete-operation cost.** Judge optimizations on end-to-end calls in \`bench/plans/continuous.toml\` alongside per-language Core Engine Production SLOC (\`bun run --silent tools code\`).
- **Performance evidence.** Any slowdown alert in paired benchmarks that is neither fixed nor documented as an accepted trade-off is a blocking finding.
- **Root causes, not symptoms.** Reject input-shape branches, magic constants without derivation, hardcoded host paths, and unscoped lint suppressions.
- **Oracle coverage.** New operations or ports must pass differential verification in \`conformance/\` and \`bench/\` before adding fast paths.
`,
    contributing: `# Contributing to ${name}

## Validation

Keep tests focused on public contracts, safety/ownership invariants, and boundary conditions. Run \`bun run --silent tools check\` alongside the affected language test suite before committing.

## Performance changes

Pull-request performance acceptance is governed by paired A/B benchmarks (\`time_ratio = T_current / T_baseline\`) outside the 99% exact binomial ±5% deadzone, paired with per-language Core Engine Production SLOC accounting.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/) (\`feat\`, \`fix\`, \`perf\`, \`refactor\`, \`docs\`, \`test\`, \`ci\`, \`build\`) and sign off every commit (\`git commit -s\`).
`,
    roadmap: `# Roadmap

This page tracks unfinished work and explicit acceptance criteria. Current behavior belongs in [\`docs/guide/getting-started.md\`](docs/guide/getting-started.md), [\`docs/design/engine.md\`](docs/design/engine.md), and [\`conformance/semantics.md\`](conformance/semantics.md).
`,
    releasing: `# Releasing

Each language implementation (\`cpp/\`, \`rust/\`, \`go/\`, \`python/\`) is versioned and released according to its ecosystem conventions while sharing \`conformance/\` verification gates.
`,
    docsIndex: `# Documentation

Every fact has one owner. Other pages link to it rather than restating numbers or rules.

## Start here

| Task | Read |
|---|---|
| Install and use the library | [Getting started](guide/getting-started.md) |
| Check behavioral and memory guarantees | [Shared semantics](../conformance/semantics.md) |
| Change core engine internals | [Engine reference](design/engine.md) |
| Run paired or peer benchmarks | [Benchmarking](development/benchmarking.md) |
| Contribute or plan work | [Contributing](../CONTRIBUTING.md), [Roadmap](../ROADMAP.md) |

## Who owns what

| Fact | Owner | Update it when |
|---|---|---|
| Public behavioral, safety, and space guarantees | [\`conformance/semantics.md\`](../conformance/semantics.md) | The public contract changes |
| Module boundaries, representations, and invariants | [\`docs/design/engine.md\`](design/engine.md) | An internal boundary or invariant moves |
| Measurement commands, physical units, and gates | [\`docs/development/benchmarking.md\`](development/benchmarking.md) | A benchmark case, anchor, or metric changes |
| Mechanical AST & SLOC budgets | [\`policy.toml\`](../policy.toml) | A boundary or SLOC rule changes |
| Unfinished work and acceptance criteria | [\`ROADMAP.md\`](../ROADMAP.md) | Work starts, lands, or is closed |
`,
    gettingStarted: `# Getting started

Install and invoke ${name} using your target language toolchain (\`cpp/\`, \`rust/\`, \`go/\`, or \`python/\`). See [\`conformance/semantics.md\`](../../conformance/semantics.md) for behavioral guarantees.
`,
    engineDesign: `# Engine reference

This document owns the internal vocabulary, module boundaries, and invariants of ${name}.

## Knowledge boundaries

| Owner | Complete responsibility | Consumers need to know |
|---|---|---|
| Core engine (\`<lang>/...\`) | Representations, SIMD/parallel primitives, and safety invariants | Complete operations and documented bounds |
| Public adapters | Idiomatic language entry points and input validation | Public types and error/panic contracts |
| \`conformance/\` & \`bench/\` | Cross-language golden vectors, differential oracles, and paired workers | Public APIs only |
`,
    benchmarking: `# Benchmarking

Run the Foundry CLI from the repository root after \`bun install\`:

\`\`\`sh
bun run --silent tools plan local
bun run --silent tools compare commit HEAD
bun run --silent tools compare peers --blocks 3
bun run --silent tools code HEAD --text
\`\`\`

## Metric conventions

- **Statistical ratio (\`timeRatio\`)**: \`T_candidate / T_reference\` (\`< 1.00\` is faster; additive across pipeline stages under Amdahl's Law).
- **Relative speed (\`speedup\`)**: \`T_reference / T_candidate\` (\`> 1.00×\` is faster; exact reciprocal of \`timeRatio\`).
- **Physical units**: \`GB/s\` only for conserved byte streams (\`unit = "bytes"\`), \`ns/item\` for homogeneous element/allocation streams (\`unit = "items"\`), and whole-call latency (\`ns\` / \`µs\` / \`ms\`) for composite tasks (\`unit = "calls"\`).
- **Core Engine Production SLOC**: Tree-sitter AST comment/test-stripped, statement-normalized source lines tracked independently per language implementation.
`,
    semantics: `# Shared semantics

This document defines the behavioral, error/panic, and memory guarantees shared across all language implementations of ${name}.

1. Every public operation produces output equivalent to the reference oracle across empty, boundary, adversarial, and randomized canary inputs.
2. Invalid inputs fail deterministically without undefined behavior, leaks, or partial corruption of caller-owned state.
`,
  };
}

export function renderCatalogToml(params: {
  name: string;
  owner: string;
  language: "cpp" | "rust" | "go" | "python";
  libraryPaths: readonly string[];
  buildBlock: string;
  refLabel: string;
}): string {
  const libs = params.libraryPaths.map((p) => `"${p}"`).join(", ");
  return `# SPDX-License-Identifier: BSD-2-Clause
schema = 1

[project]
id = "${params.name}"
title = "${params.name}"
repo = "${params.owner}/${params.name}"
primary = "${params.name}"
language = "${params.language}"
library_paths = [${libs}]

[build]
${params.buildBlock.trim()}

[[axes]]
id = "pattern"
label = "Input Pattern"

[[axes]]
id = "length"
label = "Elements"

[[implementations]]
id = "${params.name}"
label = "${params.name}"
role = "primary"
language = "${params.language}"

[[implementations]]
id = "std-ref"
label = "${params.refLabel}"
role = "reference"
language = "${params.language}"

[[operations]]
id = "checksum"
label = "64-bit Checksum"
reference = "std-ref"
unit = "bytes"
primary_display = "throughput"
`;
}

export function renderPlansToml(): { local: string; continuous: string } {
  return {
    local: `# SPDX-License-Identifier: BSD-2-Clause
schema = 1
name = "local"
executions = ["serial"]
pairs = 15
blocks = 3
warm_ms = 50
window_ms = 150
sample_ms = 10

[[include]]
operation = "checksum"
`,
    continuous: `# SPDX-License-Identifier: BSD-2-Clause
schema = 1
name = "continuous"
executions = ["serial"]
pairs = 30
blocks = 9
warm_ms = 150
window_ms = 500
sample_ms = 25
shards = 2

[[include]]
`,
  };
}

export function renderWorkflowCi(
  owner: string,
  lang: "cpp" | "rust" | "go" | "py-cpp",
  foundryRef = DEFAULT_FOUNDRY_REF,
): string {
  if (!SHA40_RE.test(foundryRef)) {
    throw new Error("--foundry-ref must be a 40-character lowercase hexadecimal commit SHA");
  }
  const call = (
    workflow: string,
  ) => `uses: ${owner}/foundry/.github/workflows/${workflow}.yml@${foundryRef}
    with:
      foundry-ref: "${foundryRef}"`;
  const testSteps =
    lang === "cpp"
      ? `      - name: Build & CTest
        run: |
          cmake -B build -DCMAKE_BUILD_TYPE=Release
          cmake --build build -j 4
          ctest --test-dir build --output-on-failure`
      : lang === "rust"
        ? `      - uses: dtolnay/rust-toolchain@stable
      - run: cargo test --workspace --all-targets`
        : lang === "go"
          ? `      - uses: actions/setup-go@v5
        with:
          go-version: "1.24"
      - run: go test ./go/...`
          : `      - uses: astral-sh/setup-uv@v5
      - run: |
          uv sync --locked --no-editable
          uv run python -m unittest discover -s tests`;

  return `# SPDX-License-Identifier: BSD-2-Clause
name: CI

on:
  pull_request:
    branches: [main]
  push:
    branches: [main]

permissions:
  contents: write
  checks: write
  pull-requests: write

jobs:
  governance:
    ${call("governance")}

  test:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v4
${testSteps}

  pr-benchmarks:
    if: github.event_name == 'pull_request'
    needs: [governance, test]
    ${call("pr-benchmarks")}

  main-benchmarks:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    needs: [governance, test]
    ${call("main-benchmarks")}
`;
}
