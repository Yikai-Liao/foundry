// SPDX-License-Identifier: BSD-2-Clause

import { existsSync } from "node:fs";
import { cp, mkdir, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  renderCatalogToml,
  renderPlansToml,
  renderSharedDocs,
  renderWorkflowCi,
} from "./templates.ts";

export type ScaffoldLang = "cpp" | "rust" | "go" | "py-cpp";

export interface BootstrapOptions {
  name: string;
  lang: ScaffoldLang;
  targetDir: string;
  owner?: string;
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

  const docs = renderSharedDocs(name);
  await write("LICENSE", docs.license);
  await write("AGENTS.md", docs.agents);
  await write(".agentic-review.md", docs.review);
  await write("ARCHITECTURE.md", docs.architecture);
  await write("conformance/semantics.md", docs.semantics);
  await write(
    "package.json",
    `${JSON.stringify(
      {
        name: `${name}-devkit`,
        private: true,
        type: "module",
        scripts: { tools: "foundry", check: "foundry check" },
        devDependencies: { "@yikai/foundry": `github:${owner}/foundry#main` },
        packageManager: "bun@1.4.5",
      },
      null,
      2,
    )}\n`,
  );

  const claudePath = join(root, "CLAUDE.md");
  if (!existsSync(claudePath)) {
    await symlink("AGENTS.md", claudePath);
    created.push("CLAUDE.md");
  }

  const plans = renderPlansToml();
  await write("bench/plans/local.toml", plans.local);
  await write("bench/plans/continuous.toml", plans.continuous);
  await write(".github/workflows/ci.yml", renderWorkflowCi(owner, opts.lang));
  await write(
    ".gitignore",
    `build/\nbuild-*/\ntarget/\nbin/\nnode_modules/\nbench/results/\n.venv/\n__pycache__/\n*.egg-info/\n.DS_Store\n*.log\n`,
  );

  if (opts.lang === "cpp") {
    await write(
      "policy.toml",
      `# SPDX-License-Identifier: BSD-2-Clause\nschema = 1\n\n[license]\nspdx = "BSD-2-Clause"\ninclude = ["include/**/*.hpp", "src/**/*.cpp", "tests/**/*.cpp", "bench/worker.cpp"]\n\n[symlinks]\n"CLAUDE.md" = "AGENTS.md"\n\n[code]\ncore = ["include/**/*.hpp", "src/**/*.cpp"]\n\n[[boundaries]]\nname = "public-header-isolation"\nfiles = ["include/**/*.hpp"]\nforbid_includes = ["^hwy/", "Python\\\\.h"]\nreason = "Public C++ headers must stay portable and free of private SIMD/runtime headers."\n`,
    );
    await write(
      `include/${ident}/${ident}.hpp`,
      `// SPDX-License-Identifier: BSD-2-Clause\n#pragma once\n#include <cstdint>\n#include <span>\nnamespace ${ident} {\nstd::uint64_t checksum_u64(std::span<const std::uint64_t> values) noexcept;\n}  // namespace ${ident}\n`,
    );
    await write(
      "src/core.cpp",
      `// SPDX-License-Identifier: BSD-2-Clause\n#include <${ident}/${ident}.hpp>\nnamespace ${ident} {\nstd::uint64_t checksum_u64(std::span<const std::uint64_t> values) noexcept {\n  std::uint64_t acc = 0;\n  for (std::uint64_t v : values) acc = (acc ^ v) * 0x9e3779b97f4a7c15ULL;\n  return acc;\n}\n}  // namespace ${ident}\n`,
    );
    await write(
      "tests/test_smoke.cpp",
      `// SPDX-License-Identifier: BSD-2-Clause\n#include <${ident}/${ident}.hpp>\n#include <array>\n#include <cassert>\nint main() {\n  constexpr std::array<std::uint64_t, 4> data{1, 2, 3, 4};\n  assert(${ident}::checksum_u64(data) != 0);\n  return 0;\n}\n`,
    );
    await copySdk("cpp/benchkit.hpp", "bench/benchkit.hpp");
    await write(
      "bench/worker.cpp",
      `// SPDX-License-Identifier: BSD-2-Clause
#include "benchkit.hpp"
#include <${ident}/${ident}.hpp>
#include <vector>

namespace {
std::uint64_t reference_checksum(std::span<const std::uint64_t> values) noexcept {
  std::uint64_t acc = 0;
  for (std::uint64_t v : values) acc = (acc ^ v) * 0x9e3779b97f4a7c15ULL;
  return acc;
}

class ChecksumKernel final : public benchkit::Kernel {
 public:
  ChecksumKernel(bool primary, std::size_t n, std::uint64_t seed) : primary_(primary), data_(n) {
    for (std::size_t i = 0; i < n; ++i) data_[i] = benchkit::mix64(seed + i);
    expected_ = reference_checksum(data_);
  }
  void run_batch(std::size_t batch) override {
    for (std::size_t b = 0; b < batch; ++b) {
      benchkit::do_not_optimize(data_.data());
      last_ = primary_ ? ${ident}::checksum_u64(data_) : reference_checksum(data_);
      benchkit::do_not_optimize(last_);
    }
  }
  benchkit::VerifyResult verify(std::size_t) override {
    if (last_ != expected_) return {.ok = false, .error = "Oracle mismatch"};
    return {.ok = true, .digest = last_, .peak_extra_bytes = 0};
  }
 private:
  bool primary_;
  std::vector<std::uint64_t> data_;
  std::uint64_t expected_ = 0;
  std::uint64_t last_ = 0;
};
}  // namespace

int main(int argc, char** argv) {
  benchkit::Registry reg;
  reg.add_case({
      .id = "checksum/random/65536@serial",
      .operation = "checksum",
      .axes = {{"pattern", "random"}, {"length", "65536"}},
      .work_units = 65536 * sizeof(std::uint64_t),
      .unit = "bytes",
      .columns = {"${name}/serial", "std-ref/serial"},
      .prepare = [](std::string_view col, std::uint64_t seed) {
        return std::make_unique<ChecksumKernel>(col.starts_with("${name}/"), 65536, seed);
      },
  });
  return reg.run_cli(argc, argv);
}
`,
    );
    await write(
      "CMakeLists.txt",
      `# SPDX-License-Identifier: BSD-2-Clause\ncmake_minimum_required(VERSION 3.22)\nproject(${ident} LANGUAGES CXX)\nset(CMAKE_CXX_STANDARD 20)\nset(CMAKE_CXX_STANDARD_REQUIRED ON)\nset(CMAKE_CXX_EXTENSIONS OFF)\noption(BUILD_TESTING "Build unit tests" ON)\noption(BUILD_BENCHMARKS "Build benchmark worker" ON)\nadd_library(${ident} STATIC src/core.cpp)\ntarget_include_directories(${ident} PUBLIC include)\nif(BUILD_TESTING)\n  enable_testing()\n  add_executable(${ident}_test tests/test_smoke.cpp)\n  target_link_libraries(${ident}_test PRIVATE ${ident})\n  add_test(NAME smoke COMMAND ${ident}_test)\nendif()\nif(BUILD_BENCHMARKS)\n  add_executable(${ident}_bench_worker bench/worker.cpp)\n  target_link_libraries(${ident}_bench_worker PRIVATE ${ident})\nendif()\n`,
    );
    await write(
      "bench/catalog.toml",
      renderCatalogToml({
        name,
        owner,
        language: "cpp",
        libraryPaths: ["include", "src"],
        buildBlock: `type = "cmake"\nworker_relpath = "${ident}_bench_worker"\ncmake_target = "${ident}_bench_worker"\ncmake_flags = ["-DBUILD_TESTING=OFF", "-DBUILD_BENCHMARKS=ON"]`,
        refLabel: "C++20 Scalar Reference",
      }),
    );
  } else if (opts.lang === "rust") {
    await write(
      "policy.toml",
      `# SPDX-License-Identifier: BSD-2-Clause\nschema = 1\n\n[license]\nspdx = "BSD-2-Clause"\ninclude = ["src/**/*.rs"]\n\n[symlinks]\n"CLAUDE.md" = "AGENTS.md"\n\n[code]\ncore = ["src/lib.rs"]\n`,
    );
    await write(
      "Cargo.toml",
      `[package]\nname = "${name}"\nversion = "0.1.0"\nedition = "2024"\nlicense = "BSD-2-Clause"\n\n[[bin]]\nname = "${name}-bench-worker"\npath = "src/bin/bench_worker.rs"\n`,
    );
    await write(
      "Cargo.lock",
      `# This file is automatically @generated by Cargo.\n# It is not intended for manual editing.\nversion = 4\n\n[[package]]\nname = "${name}"\nversion = "0.1.0"\n`,
    );
    await write(
      "src/lib.rs",
      `// SPDX-License-Identifier: BSD-2-Clause\n\npub fn checksum_u64(values: &[u64]) -> u64 {\n    values.iter().fold(0u64, |acc, &v| (acc ^ v).wrapping_mul(0x9e3779b97f4a7c15))\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n    #[test]\n    fn smoke() {\n        assert_ne!(checksum_u64(&[1, 2, 3, 4]), 0);\n    }\n}\n`,
    );
    await copySdk("rust/benchkit.rs", "src/bin/benchkit_sdk.rs");
    await write(
      "src/bin/bench_worker.rs",
      `// SPDX-License-Identifier: BSD-2-Clause
#[path = "benchkit_sdk.rs"]
mod benchkit_sdk;

use std::collections::BTreeMap;
use benchkit_sdk::black_box;
use ${ident}::checksum_u64;

fn reference_checksum(values: &[u64]) -> u64 {
    let mut acc = 0u64;
    for &v in values {
        acc = (acc ^ v).wrapping_mul(0x9e3779b97f4a7c15);
    }
    acc
}

struct ChecksumKernel {
    primary: bool,
    data: Vec<u64>,
    expected: u64,
    last: u64,
}

impl benchkit_sdk::Kernel for ChecksumKernel {
    fn run_batch(&mut self, batch: usize) {
        for _ in 0..batch {
            let slice = black_box(self.data.as_slice());
            self.last = black_box(if self.primary {
                checksum_u64(slice)
            } else {
                reference_checksum(slice)
            });
        }
    }
    fn verify(&mut self, _batch: usize) -> benchkit_sdk::VerifyResult {
        benchkit_sdk::VerifyResult {
            ok: self.last == self.expected,
            digest: self.last,
            aux: BTreeMap::new(),
            peak_extra_bytes: Some(0),
            error: if self.last == self.expected { String::new() } else { "oracle mismatch".into() },
        }
    }
}

fn main() {
    let mut axes = BTreeMap::new();
    axes.insert("pattern".into(), "random".into());
    axes.insert("length".into(), "65536".into());
    let cases = vec![benchkit_sdk::CaseDef {
        id: "checksum/random/65536@serial".into(),
        operation: "checksum".into(),
        axes,
        work_units: 65536 * 8,
        unit: "bytes".into(),
        columns: vec!["${name}/serial".into(), "std-ref/serial".into()],
        prepare: Box::new(|col, seed| {
            let data: Vec<u64> = (0..65536u64)
                .map(|i| seed.wrapping_add(i).wrapping_mul(0x9e3779b97f4a7c15))
                .collect();
            let expected = reference_checksum(&data);
            Ok(Box::new(ChecksumKernel {
                primary: col.starts_with("${name}/"),
                data,
                expected,
                last: 0,
            }))
        }),
    }];
    std::process::exit(benchkit_sdk::run_cli(&cases, "rustc", "release"));
}
`,
    );
    await write(
      "bench/catalog.toml",
      renderCatalogToml({
        name,
        owner,
        language: "rust",
        libraryPaths: ["src/lib.rs"],
        buildBlock: `type = "cargo"\nworker_relpath = "release/${name}-bench-worker"\ncargo_bin = "${name}-bench-worker"`,
        refLabel: "Rust Scalar Reference",
      }),
    );
  } else if (opts.lang === "go") {
    const modPath = `github.com/${owner}/${name}`;
    await write(
      "policy.toml",
      `# SPDX-License-Identifier: BSD-2-Clause\nschema = 1\n\n[license]\nspdx = "BSD-2-Clause"\ninclude = ["**/*.go"]\n\n[symlinks]\n"CLAUDE.md" = "AGENTS.md"\n\n[code]\ncore = ["*.go"]\nexclude = ["*_test.go"]\n`,
    );
    await write("go.mod", `module ${modPath}\n\ngo 1.24\n`);
    await write(
      `${ident}.go`,
      `// SPDX-License-Identifier: BSD-2-Clause\npackage ${ident}\n\nfunc ChecksumU64(values []uint64) uint64 {\n\tvar acc uint64\n\tfor _, v := range values {\n\t\tacc = (acc ^ v) * 0x9e3779b97f4a7c15\n\t}\n\treturn acc\n}\n`,
    );
    await write(
      `${ident}_test.go`,
      `// SPDX-License-Identifier: BSD-2-Clause\npackage ${ident}\n\nimport "testing"\n\nfunc TestSmoke(t *testing.T) {\n\tif ChecksumU64([]uint64{1, 2, 3, 4}) == 0 {\n\t\tt.Fatal("expected non-zero checksum")\n\t}\n}\n`,
    );
    await copySdk("go/benchkit.go", "internal/benchkit/benchkit.go");
    await write(
      "cmd/bench-worker/main.go",
      `// SPDX-License-Identifier: BSD-2-Clause
package main

import (
	"os"
	"runtime"
	"strings"

	lib "${modPath}"
	"${modPath}/internal/benchkit"
)

func refChecksum(values []uint64) uint64 {
	var acc uint64
	for _, v := range values {
		acc = (acc ^ v) * 0x9e3779b97f4a7c15
	}
	return acc
}

type kernel struct {
	primary  bool
	data     []uint64
	expected uint64
	last     uint64
}

func (k *kernel) Restore(int) {}
func (k *kernel) RunBatch(batch int) {
	for range batch {
		if k.primary {
			k.last = lib.ChecksumU64(k.data)
		} else {
			k.last = refChecksum(k.data)
		}
		runtime.KeepAlive(k.last)
	}
}
func (k *kernel) Verify(int) benchkit.VerifyResult {
	if k.last != k.expected {
		return benchkit.VerifyResult{OK: false, Error: "oracle mismatch"}
	}
	zero := uint64(0)
	return benchkit.VerifyResult{OK: true, Digest: k.last, PeakExtraBytes: &zero}
}

func main() {
	cases := []benchkit.CaseDef{{
		ID:        "checksum/random/65536@serial",
		Operation: "checksum",
		Axes:      map[string]string{"pattern": "random", "length": "65536"},
		WorkUnits: 65536 * 8,
		Unit:      "bytes",
		Columns:   []string{"${name}/serial", "std-ref/serial"},
		Prepare: func(col string, seed uint64) (benchkit.Kernel, error) {
			data := make([]uint64, 65536)
			for i := range data {
				data[i] = (seed + uint64(i)) * 0x9e3779b97f4a7c15
			}
			return &kernel{
				primary:  strings.HasPrefix(col, "${name}/"),
				data:     data,
				expected: refChecksum(data),
			}, nil
		},
	}}
	os.Exit(benchkit.RunCLI(cases, "release"))
}
`,
    );
    await write(
      "bench/catalog.toml",
      renderCatalogToml({
        name,
        owner,
        language: "go",
        libraryPaths: [`${ident}.go`],
        buildBlock: `type = "go"\nworker_relpath = "worker"\ngo_dir = "."\ngo_pkg = "./cmd/bench-worker"`,
        refLabel: "Go Scalar Reference",
      }),
    );
  } else {
    // py-cpp (uv + scikit-build-core + nanobind C++20 extension)
    await write(
      "policy.toml",
      `# SPDX-License-Identifier: BSD-2-Clause\nschema = 1\n\n[license]\nspdx = "BSD-2-Clause"\ninclude = ["src/**/*.cpp", "python/**/*.py", "tests/**/*.py", "bench/worker.py", "CMakeLists.txt"]\n\n[symlinks]\n"CLAUDE.md" = "AGENTS.md"\n\n[pins]\nbun_package_manager = true\nuv_lock = true\n\n[code]\ncore = ["src/**/*.cpp", "python/${ident}/**/*.py"]\n`,
    );
    await write(
      "pyproject.toml",
      `[build-system]\nrequires = ["scikit-build-core>=0.10", "nanobind>=2.4"]\nbuild-backend = "scikit_build_core.build"\n\n[project]\nname = "${name}"\nversion = "0.1.0"\nrequires-python = ">=3.11"\ndependencies = []\n\n[tool.scikit-build]\nwheel.packages = ["python/${ident}"]\ncmake.build-type = "Release"\n`,
    );
    await write(
      "CMakeLists.txt",
      `# SPDX-License-Identifier: BSD-2-Clause\ncmake_minimum_required(VERSION 3.22)\nproject(${ident} LANGUAGES CXX)\nset(CMAKE_CXX_STANDARD 20)\nset(CMAKE_CXX_STANDARD_REQUIRED ON)\nset(CMAKE_CXX_EXTENSIONS OFF)\nfind_package(Python REQUIRED COMPONENTS Interpreter Development.Module)\nfind_package(nanobind CONFIG REQUIRED)\nnanobind_add_module(_core NB_STATIC src/bindings.cpp)\ninstall(TARGETS _core LIBRARY DESTINATION ${ident})\n`,
    );
    await write(
      "src/bindings.cpp",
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
    await copySdk("python/benchkit.py", "bench/benchkit.py");
    await write(
      "bench/worker.py",
      `# SPDX-License-Identifier: BSD-2-Clause
import benchkit
import ${ident}

def ref_checksum(data: bytes) -> int:
    acc = 0
    for b in data:
        acc = ((acc ^ b) * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return acc

class ChecksumKernel:
    def __init__(self, primary: bool, seed: int) -> None:
        self.primary = primary
        self.data = bytes(((seed + i) * 131) & 0xFF for i in range(4096))
        self.expected = ref_checksum(self.data)
        self.last = 0

    def restore(self, batch: int) -> None:
        pass

    def run_batch(self, batch: int) -> None:
        fn = ${ident}.checksum_bytes if self.primary else ref_checksum
        for _ in range(batch):
            self.last = fn(self.data)

    def verify(self, batch: int) -> benchkit.VerifyResult:
        if self.last != self.expected:
            return benchkit.VerifyResult(ok=False, digest="", error="oracle mismatch")
        return benchkit.VerifyResult(ok=True, digest=f"{self.last:016x}", peak_extra_bytes=0)

if __name__ == "__main__":
    reg = benchkit.Registry()
    reg.add_case(
        benchkit.CaseDef(
            id="checksum/random/4096@serial",
            operation="checksum",
            axes={"pattern": "random", "length": "4096"},
            work_units=4096,
            unit="bytes",
            columns=["${name}/serial", "std-ref/serial"],
            prepare=lambda col, seed: ChecksumKernel(col.startswith("${name}/"), seed),
        )
    )
    raise SystemExit(reg.run_cli())
`,
    );
    await write(
      "bench/catalog.toml",
      renderCatalogToml({
        name,
        owner,
        language: "python",
        libraryPaths: ["src", "python"],
        buildBlock: `type = "python"\nworker_relpath = "bench/worker.py"`,
        refLabel: "CPython Reference",
      }),
    );
  }

  return { root, filesCreated: created };
}
