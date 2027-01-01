// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { cp, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderClangFormat, renderClangTidy, renderCppAgentsMd } from "./cpp_standards.ts";
import {
  DEFAULT_FOUNDRY_REF,
  renderCatalogToml,
  renderPlansToml,
  renderSharedDocs,
  renderWorkflowCi,
} from "./templates.ts";
import {
  renderCppWorker,
  renderGoWorker,
  renderPythonWorker,
  renderRustWorker,
} from "./workers.ts";

export type ScaffoldLang = "cpp" | "rust" | "go" | "py-cpp";

export interface BootstrapOptions {
  name: string;
  lang: ScaffoldLang;
  targetDir: string;
  owner?: string;
  foundryRef?: string;
}

function sdkRootDir(): string {
  const candidates = [
    resolve(dirname(fileURLToPath(import.meta.url)), "../../sdk"),
    resolve(dirname(process.execPath), "../sdk"),
    resolve(process.cwd(), "sdk"),
  ];
  return candidates.find((d) => existsSync(d)) ?? candidates[0]!;
}

export async function scaffoldRepository(opts: BootstrapOptions): Promise<{
  root: string;
  filesCreated: string[];
}> {
  const owner = opts.owner ?? "Yikai-Liao";
  const foundryRef = opts.foundryRef ?? DEFAULT_FOUNDRY_REF;
  const workflow = renderWorkflowCi(owner, opts.lang, foundryRef);
  const name = opts.name;
  const ident = name.replace(/[^a-zA-Z0-9_]/g, "_");
  const root = resolve(opts.targetDir);
  await mkdir(root, { recursive: true });

  const created: string[] = [];
  const write = async (relPath: string, content: string) => {
    const full = join(root, relPath);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
    created.push(relPath);
  };
  const copySdk = async (sdkRel: string, dstRel: string) => {
    const src = join(sdkRootDir(), sdkRel);
    if (!existsSync(src)) throw new Error(`Missing Foundry SDK file: ${src}`);
    const dst = join(root, dstRel);
    await mkdir(dirname(dst), { recursive: true });
    await cp(src, dst);
    created.push(dstRel);
  };
  const ensureLink = async (relLink: string, target: string) => {
    const full = join(root, relLink);
    await mkdir(dirname(full), { recursive: true });
    if (!existsSync(full)) {
      await symlink(target, full);
      created.push(relLink);
    }
  };

  const docs = renderSharedDocs(name, owner);
  await write(".editorconfig", docs.editorconfig);
  await write(".gitattributes", docs.gitattributes);
  await write("LICENSE", docs.license);
  await write("README.md", docs.readme);
  await write("AGENTS.md", docs.agents);
  await write(".agentic-review.md", docs.review);
  await write("CONTRIBUTING.md", docs.contributing);
  await write("ROADMAP.md", docs.roadmap);
  await write("RELEASING.md", docs.releasing);
  await write("conformance/semantics.md", docs.semantics);
  await write("docs/README.md", docs.docsIndex);
  await write("docs/guide/getting-started.md", docs.gettingStarted);
  await write("docs/design/engine.md", docs.engineDesign);
  await write("docs/development/benchmarking.md", docs.benchmarking);
  await write(
    "package.json",
    `${JSON.stringify(
      {
        name: `${name}-devkit`,
        private: true,
        type: "module",
        scripts: { tools: "foundry", check: "foundry check" },
        devDependencies: { "@yikai/foundry": `github:${owner}/foundry#${foundryRef}` },
        packageManager: "bun@1.5.0",
      },
      null,
      2,
    )}\n`,
  );
  await ensureLink("CLAUDE.md", "AGENTS.md");

  const plans = renderPlansToml();
  await write("bench/plans/local.toml", plans.local);
  await write("bench/plans/continuous.toml", plans.continuous);
  await write(".github/workflows/ci.yml", workflow);
  await write(
    ".gitignore",
    `build/\nbuild-*/\ntarget/\nbin/\nnode_modules/\nbench/results/\n.venv/\n__pycache__/\n*.egg-info/\n.DS_Store\n*.log\n`,
  );

  if (opts.lang === "cpp") {
    await write(
      "policy.toml",
      `# SPDX-License-Identifier: BSD-2-Clause
schema = 1

[license]
spdx = "BSD-2-Clause"
include = ["CMakeLists.txt", "cpp/CMakeLists.txt", "cpp/include/**/*.hpp", "cpp/src/**/*.cpp", "cpp/tests/**/*.cpp", "bench/cpp/worker.cpp"]

[symlinks]
"CLAUDE.md" = "AGENTS.md"
"cpp/CLAUDE.md" = "AGENTS.md"

[code]
core = ["cpp/include/**/*.hpp", "cpp/src/**/*.cpp"]

[code.languages.cpp]
core = ["cpp/include/**/*.hpp", "cpp/src/**/*.cpp"]

[[boundaries]]
name = "public-header-isolation"
files = ["cpp/include/**/*.hpp"]
forbid_includes = ["^hwy/", "Python\\\\.h"]
reason = "Public C++ headers must stay portable and free of private SIMD/runtime headers."
`,
    );
    await write(".clang-format", renderClangFormat());
    await write(".clang-tidy", renderClangTidy());
    await write("cpp/AGENTS.md", renderCppAgentsMd(name, "cpp"));
    await ensureLink("cpp/CLAUDE.md", "AGENTS.md");
    await write(
      `cpp/include/${ident}/${ident}.hpp`,
      `// SPDX-License-Identifier: BSD-2-Clause
#pragma once

#include <cstdint>
#include <span>

namespace ${ident} {

[[nodiscard]] std::uint64_t checksum_u64(std::span<const std::uint64_t> values) noexcept;

}   // namespace ${ident}
`,
    );
    await write(
      "cpp/src/core.cpp",
      `// SPDX-License-Identifier: BSD-2-Clause
#include "${ident}/${ident}.hpp"

namespace ${ident} {

std::uint64_t checksum_u64(std::span<const std::uint64_t> values) noexcept {
    std::uint64_t acc = 0;
    for (std::uint64_t v : values) {
        acc = (acc ^ v) * 0x9e3779b97f4a7c15ULL;
    }
    return acc;
}

}   // namespace ${ident}
`,
    );
    await write(
      "cpp/tests/test_smoke.cpp",
      `// SPDX-License-Identifier: BSD-2-Clause
#include <array>
#include <cassert>
#include <cstdint>

#include "${ident}/${ident}.hpp"

int main() {
    constexpr std::array<std::uint64_t, 4> DATA{1, 2, 3, 4};
    assert(${ident}::checksum_u64(DATA) != 0);
    return 0;
}
`,
    );
    await copySdk("cpp/benchkit.hpp", "bench/cpp/benchkit.hpp");
    await write("bench/cpp/worker.cpp", renderCppWorker(name, ident));
    await write(
      "cpp/CMakeLists.txt",
      `# SPDX-License-Identifier: BSD-2-Clause
add_library(${ident} STATIC src/core.cpp)
add_library(${ident}::${ident} ALIAS ${ident})
target_compile_features(${ident} PUBLIC cxx_std_20)
target_include_directories(${ident} PUBLIC $<BUILD_INTERFACE:\${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_compile_options(${ident} PRIVATE
  $<$<CXX_COMPILER_ID:MSVC>:/W4;/utf-8;/permissive->
  $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-Wall;-Wextra;-Wpedantic>
)
if(BUILD_TESTING)
  add_executable(${ident}_test tests/test_smoke.cpp)
  target_link_libraries(${ident}_test PRIVATE ${ident}::${ident})
  target_compile_options(${ident}_test PRIVATE
    $<$<CXX_COMPILER_ID:MSVC>:/W4;/utf-8;/permissive->
    $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-Wall;-Wextra;-Wpedantic>
  )
  add_test(NAME smoke COMMAND ${ident}_test)
endif()
`,
    );
    await write(
      "CMakeLists.txt",
      `# SPDX-License-Identifier: BSD-2-Clause
cmake_minimum_required(VERSION 3.22)
project(${ident} LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
option(BUILD_TESTING "Build unit tests" ON)
option(BUILD_BENCHMARKS "Build benchmark worker" ON)
if(BUILD_TESTING)
  enable_testing()
endif()
add_subdirectory(cpp)
if(BUILD_BENCHMARKS)
  add_executable(${ident}_bench_worker bench/cpp/worker.cpp)
  target_link_libraries(${ident}_bench_worker PRIVATE ${ident}::${ident})
endif()
`,
    );
    await write(
      "bench/catalog.toml",
      renderCatalogToml({
        name,
        owner,
        language: "cpp",
        libraryPaths: ["cpp/include", "cpp/src"],
        buildBlock: `type = "cmake"\nworker_relpath = "${ident}_bench_worker"\ncmake_target = "${ident}_bench_worker"\ncmake_flags = ["-DBUILD_TESTING=OFF", "-DBUILD_BENCHMARKS=ON"]`,
        refLabel: "C++20 Scalar Reference",
      }),
    );
  } else if (opts.lang === "rust") {
    await write(
      "policy.toml",
      `# SPDX-License-Identifier: BSD-2-Clause
schema = 1

[license]
spdx = "BSD-2-Clause"
include = ["rust/**/*.rs", "bench/rust/**/*.rs"]

[symlinks]
"CLAUDE.md" = "AGENTS.md"

[code]
core = ["rust/${name}/src/**/*.rs"]

[code.languages.rust]
core = ["rust/${name}/src/**/*.rs"]
`,
    );
    await write(
      "Cargo.toml",
      `[workspace]\nresolver = "2"\nmembers = ["rust/${name}", "bench/rust"]\n`,
    );
    await write(
      `rust/${name}/Cargo.toml`,
      `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\nlicense = "BSD-2-Clause"\n`,
    );
    await write(
      `rust/${name}/src/lib.rs`,
      `// SPDX-License-Identifier: BSD-2-Clause\n\npub fn checksum_u64(values: &[u64]) -> u64 {\n    values.iter().fold(0u64, |acc, &v| (acc ^ v).wrapping_mul(0x9e3779b97f4a7c15))\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn smoke() {\n        assert_ne!(checksum_u64(&[1, 2, 3, 4]), 0);\n    }\n}\n`,
    );
    await write(
      "bench/rust/Cargo.toml",
      `[package]\nname = "${name}-bench"\nversion = "0.1.0"\nedition = "2024"\npublish = false\n\n[[bin]]\nname = "${name}-bench-worker"\npath = "src/main.rs"\n\n[dependencies]\n${name} = { path = "../../rust/${name}" }\n`,
    );
    await write(
      "Cargo.lock",
      `# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "${name}"\nversion = "0.1.0"\n\n[[package]]\nname = "${name}-bench"\nversion = "0.1.0"\ndependencies = [\n "${name}",\n]\n`,
    );
    await copySdk("rust/benchkit.rs", "bench/rust/src/benchkit_sdk.rs");
    await write("bench/rust/src/main.rs", renderRustWorker(name, ident));
    await write(
      "bench/catalog.toml",
      renderCatalogToml({
        name,
        owner,
        language: "rust",
        libraryPaths: [`rust/${name}`],
        buildBlock: `type = "cargo"\nworker_relpath = "release/${name}-bench-worker"\ncargo_package = "${name}-bench"\ncargo_bin = "${name}-bench-worker"`,
        refLabel: "Rust Scalar Reference",
      }),
    );
  } else if (opts.lang === "go") {
    const modRoot = `github.com/${owner}/${name}/go`;
    const pkgPath = `${modRoot}/${name}`;
    await write(
      "policy.toml",
      `# SPDX-License-Identifier: BSD-2-Clause
schema = 1

[license]
spdx = "BSD-2-Clause"
include = ["go/**/*.go", "bench/go/**/*.go"]

[symlinks]
"CLAUDE.md" = "AGENTS.md"
"go/CLAUDE.md" = "AGENTS.md"

[code]
core = ["go/${name}/*.go"]
exclude = ["**/*_test.go"]

[code.languages.go]
core = ["go/${name}/*.go"]
exclude = ["**/*_test.go"]
`,
    );
    await write(
      "go/AGENTS.md",
      `# Go implementation rules\n\nFollow idiomatic Go inside \`go/\` while preserving [\`conformance/semantics.md\`](../conformance/semantics.md).\n`,
    );
    await ensureLink("go/CLAUDE.md", "AGENTS.md");
    await write("go.work", `go 1.24\n\nuse (\n\t./go\n\t./bench/go\n)\n`);
    await write("go/go.mod", `module ${modRoot}\n\ngo 1.24\n`);
    await write(
      `go/${name}/${ident}.go`,
      `// SPDX-License-Identifier: BSD-2-Clause\npackage ${ident}\n\nfunc ChecksumU64(values []uint64) uint64 {\n\tvar acc uint64\n\tfor _, v := range values {\n\t\tacc = (acc ^ v) * 0x9e3779b97f4a7c15\n\t}\n\treturn acc\n}\n`,
    );
    await write(
      `go/${name}/${ident}_test.go`,
      `// SPDX-License-Identifier: BSD-2-Clause\npackage ${ident}\n\nimport "testing"\n\nfunc TestSmoke(t *testing.T) {\n\tif ChecksumU64([]uint64{1, 2, 3, 4}) == 0 {\n\t\tt.Fatal("expected non-zero checksum")\n\t}\n}\n`,
    );
    await write(
      "bench/go/go.mod",
      `module github.com/${owner}/${name}/bench/go\n\ngo 1.24\n\nrequire ${modRoot} v0.0.0\n\nreplace ${modRoot} => ../../go\n`,
    );
    await copySdk("go/benchkit.go", "bench/go/internal/benchkit/benchkit.go");
    await write("bench/go/main.go", renderGoWorker(owner, name, pkgPath));
    await write(
      "bench/catalog.toml",
      renderCatalogToml({
        name,
        owner,
        language: "go",
        libraryPaths: ["go"],
        buildBlock: `type = "go"\nworker_relpath = "worker"\ngo_dir = "bench/go"\ngo_pkg = "."`,
        refLabel: "Go Scalar Reference",
      }),
    );
  } else {
    // py-cpp (uv + scikit-build-core + nanobind C++20 extension)
    await write(
      "policy.toml",
      `# SPDX-License-Identifier: BSD-2-Clause
schema = 1

[license]
spdx = "BSD-2-Clause"
include = ["CMakeLists.txt", "cpp/**/*.cpp", "python/**/*.py", "tests/**/*.py", "bench/python/*.py"]

[symlinks]
"CLAUDE.md" = "AGENTS.md"
"cpp/CLAUDE.md" = "AGENTS.md"

[pins]
bun_package_manager = true
uv_lock = true

[code]
core = ["cpp/src/**/*.cpp"]

[code.languages.cpp]
core = ["cpp/src/**/*.cpp"]
`,
    );
    await write(".clang-format", renderClangFormat());
    await write(".clang-tidy", renderClangTidy());
    await write("cpp/AGENTS.md", renderCppAgentsMd(name, "py-cpp"));
    await ensureLink("cpp/CLAUDE.md", "AGENTS.md");
    await write(
      "pyproject.toml",
      `[build-system]\nrequires = ["scikit-build-core>=0.10", "nanobind>=2.4"]\nbuild-backend = "scikit_build_core.build"\n\n[project]\nname = "${name}"\nversion = "0.1.0"\nrequires-python = ">=3.11"\ndependencies = []\n\n[tool.scikit-build]\nwheel.packages = ["python/${ident}"]\ncmake.build-type = "Release"\n`,
    );
    await write(
      "CMakeLists.txt",
      `# SPDX-License-Identifier: BSD-2-Clause
cmake_minimum_required(VERSION 3.22)
project(${ident} LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
find_package(Python REQUIRED COMPONENTS Interpreter Development.Module)
find_package(nanobind CONFIG REQUIRED)
nanobind_add_module(_core NB_STATIC cpp/src/bindings.cpp)
target_compile_options(_core PRIVATE
  $<$<CXX_COMPILER_ID:MSVC>:/W4;/utf-8;/permissive->
  $<$<NOT:$<CXX_COMPILER_ID:MSVC>>:-Wall;-Wextra;-Wpedantic>
)
install(TARGETS _core LIBRARY DESTINATION ${ident})
`,
    );
    await write(
      "cpp/src/bindings.cpp",
      `// SPDX-License-Identifier: BSD-2-Clause\n#include <nanobind/nanobind.h>\n#include <cstdint>\n\nnamespace nb = nanobind;\n\nnamespace {\nstd::uint64_t checksum_bytes(nb::bytes data) noexcept {\n  const auto* ptr = reinterpret_cast<const std::uint8_t*>(data.c_str());\n  std::uint64_t acc = 0;\n  for (std::size_t i = 0; i < data.size(); ++i) {\n    acc = (acc ^ ptr[i]) * 0x100000001b3ULL;\n  }\n  return acc;\n}\n}  // namespace\n\nNB_MODULE(_core, m) {\n  m.def("checksum_bytes", &checksum_bytes);\n}\n`,
    );
    await write(
      `python/${ident}/__init__.py`,
      `# SPDX-License-Identifier: BSD-2-Clause\nfrom ._core import checksum_bytes\n\n__all__ = ["checksum_bytes"]\n`,
    );
    await write(
      "tests/test_smoke.py",
      `# SPDX-License-Identifier: BSD-2-Clause\nimport unittest\nimport ${ident}\n\nclass SmokeTest(unittest.TestCase):\n    def test_checksum(self) -> None:\n        self.assertNotEqual(${ident}.checksum_bytes(b"hello"), 0)\n\nif __name__ == "__main__":\n    unittest.main()\n`,
    );
    await copySdk("python/benchkit.py", "bench/python/benchkit.py");
    await write("bench/python/worker.py", renderPythonWorker(name, ident));
    await write(
      "bench/catalog.toml",
      renderCatalogToml({
        name,
        owner,
        language: "python",
        libraryPaths: ["cpp", "python"],
        buildBlock: `type = "python"\nworker_relpath = "bench/python/worker.py"`,
        refLabel: "CPython Reference",
      }),
    );
  }

  return { root, filesCreated: created };
}
