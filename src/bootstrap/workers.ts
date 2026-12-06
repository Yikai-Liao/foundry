// SPDX-License-Identifier: BSD-2-Clause

export function renderCppWorker(name: string, ident: string): string {
  return `// SPDX-License-Identifier: BSD-2-Clause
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
`;
}

export function renderRustWorker(name: string, ident: string): string {
  return `// SPDX-License-Identifier: BSD-2-Clause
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
`;
}

export function renderGoWorker(owner: string, name: string, modPath: string): string {
  return `// SPDX-License-Identifier: BSD-2-Clause
package main

import (
	"os"
	"runtime"
	"strings"

	lib "${modPath}"
	"github.com/${owner}/${name}/bench/go/internal/benchkit"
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
`;
}

export function renderPythonWorker(name: string, ident: string): string {
  return `# SPDX-License-Identifier: BSD-2-Clause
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
`;
}
