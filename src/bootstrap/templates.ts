// SPDX-License-Identifier: BSD-2-Clause

export function renderSharedDocs(name: string) {
  return {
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
    agents: `# Working on ${name}

Build a small, principled, high-throughput library where one shared core engine owns fundamental mechanisms and thin public adapters expose domain contracts. Code and documentation are in English.

## Start with the task

| Task | Read |
|---|---|
| Core engine invariants or architecture | [\`ARCHITECTURE.md\`](ARCHITECTURE.md) |
| Semantic contracts & differential oracle | [\`conformance/semantics.md\`](conformance/semantics.md) |
| Performance experiments & CI feedback | \`bench/catalog.toml\`, \`bench/plans/continuous.toml\` |
| Mechanical boundaries & lint rules | \`policy.toml\`, [\`.agentic-review.md\`](.agentic-review.md) |

## Development loop

Use the shared Foundry CLI from the repository root (compact 1-line JSON stdout for agents):

\`\`\`sh
bun run --silent tools check
bun run --silent tools plan local
bun run --silent tools code HEAD
bun run --silent tools compare commit HEAD
bun run --silent tools compare peers --blocks 3
bun run --silent tools status --pr NUMBER
\`\`\`

## Design & anti-cheat discipline

- **Optimize the shared core, never overfit a benchmark.** Never add input-size/field-count special cases, pre-computed lookup caches, or unverified fast paths.
- **Zero unverified timing.** Every benchmark case must verify semantic equivalence and output a deterministic 64-bit digest outside the clock, including under randomized canary seeds.
- **Keep boundaries mechanical.** Express layer isolation and forbidden includes/imports in \`policy.toml\`. Never suppress compiler or linter checks without local scope and an explicit reason.
`,
    review: `# Review rules for ${name}

- **Complete-operation cost.** Judge every optimization on end-to-end calls in \`bench/plans/continuous.toml\` alongside net core production LOC (\`bun run --silent tools code\`).
- **Performance evidence.** Any slowdown alert in paired benchmarks that is neither fixed nor justified as an accepted trade-off is a blocking finding.
- **Root causes, not symptoms.** Reject benchmark-shape branches, magic constants without derivation, and unscoped lint suppressions.
- **Oracle coverage.** New operations or formats must wire differential verification in \`conformance/\` and \`bench/\` before adding fast paths.
`,
    architecture: `# ${name} Architecture

- **Core Engine**: Owns representations, SIMD/parallel primitives, and invariants. Zero leakage of adapter-specific or private backend headers into public facades.
- **Public Facade / Adapters**: Thin, declarative entry points delegating to the core engine.
- **Verification & Benchmarks (\`conformance/\`, \`bench/\`)**: Differential oracle against reference baselines + lockstep \`benchkit\` worker.
`,
    semantics: `# ${name} Semantic Contract

1. Every public operation must produce bitwise-identical (or documented bounded-ULP) output to the reference oracle across empty, boundary, adversarial, and randomized canary inputs.
2. Invalid inputs fail deterministically without undefined behavior, leaks, or partial mutation of caller-owned state.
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
label = "64-bit Stream Checksum"
reference = "std-ref"
unit = "bytes"
primary_display = "throughput"
`;
}

export function renderPlansToml() {
  return {
    local: `# SPDX-License-Identifier: BSD-2-Clause
schema = 1
name = "local"
executions = ["serial"]
pairs = 12
blocks = 3
warm_ms = 40
window_ms = 200
sample_ms = 15

[[include]]
`,
    continuous: `# SPDX-License-Identifier: BSD-2-Clause
schema = 1
name = "continuous"
executions = ["serial"]
pairs = 30
blocks = 9
warm_ms = 180
window_ms = 900
sample_ms = 25
shards = 2

[[include]]
`,
  };
}

export function renderWorkflowCi(owner: string, lang: string): string {
  return `# SPDX-License-Identifier: BSD-2-Clause
name: CI & Continuous Benchmarks

on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:

permissions:
  contents: read

jobs:
  governance:
    uses: ${owner}/foundry/.github/workflows/governance.yml@main
    with:
      language: ${lang}

  pr-benchmarks:
    if: github.event_name == 'pull_request'
    needs: governance
    uses: ${owner}/foundry/.github/workflows/pr-benchmarks.yml@main
    permissions:
      contents: write
      checks: write
      pull-requests: write
    with:
      publish: \${{ github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]' }}

  main-benchmarks:
    if: github.event_name == 'push' && github.ref == 'refs/heads/main'
    needs: governance
    uses: ${owner}/foundry/.github/workflows/main-benchmarks.yml@main
    permissions:
      contents: write
`;
}
