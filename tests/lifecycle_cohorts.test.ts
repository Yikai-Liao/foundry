// SPDX-License-Identifier: BSD-2-Clause

import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { deriveCohorts } from "../src/benchkit/cohorts.ts";
import { policySchema } from "../src/govkit/policy.ts";

describe("lifecycle policy phases", () => {
  it("defaults omitted phase to ratchet and accepts every lifecycle phase", () => {
    assert.equal(policySchema.parse({ schema: 1 }).phase, "ratchet");
    for (const phase of ["explore", "refactor", "ratchet"] as const) {
      assert.equal(policySchema.parse({ schema: 1, phase }).phase, phase);
    }
  });

  it("accepts anti-specialization and legacy controls", () => {
    const policy = policySchema.parse({
      schema: 1,
      phase: "refactor",
      code: {
        anti_specialization: { forbid_bench_identifiers: true, forbidden_terms: ["special_case"] },
        legacy: { globs: ["legacy/**"], max_lines: 100 },
      },
    });
    assert.equal(policy.code.anti_specialization?.forbid_bench_identifiers, true);
    assert.deepEqual(policy.code.legacy?.globs, ["legacy/**"]);
  });
});

describe("execution cohorts", () => {
  it("omits cohorts without execution telemetry", () => {
    assert.equal(deriveCohorts([{ id: "case", speedup: 1, aux: {} }]), undefined);
  });

  it("classifies a single zero compiled_functions counter as fallback", () => {
    const summary = deriveCohorts([
      { id: "fallback", speedup: 1, aux: { compiled_functions: 0 } },
      { id: "active", speedup: 2, aux: { compiled_functions: 3 } },
    ]);
    assert.deepEqual(summary?.active.cases, ["active"]);
    assert.deepEqual(summary?.fallback.cases, ["fallback"]);
  });

  it("uses confidence upper bounds and reports clean and taxed fallback cases", () => {
    const summary = deriveCohorts([
      ...Array.from({ length: 5 }, (_, index) => ({
        id: `active-${index}`,
        speedup: 81.36,
        aux: { native_calls: 1 },
      })),
      ...Array.from({ length: 54 }, (_, index) => ({
        id: `fallback-${index}`,
        speedup: 1,
        speedup_high: 1,
        aux: { compiled_functions: 0 },
      })),
      { id: "hook-tax", speedup: 0.69, speedup_high: 0.7, aux: { compiled_functions: 0 } },
    ]);
    assert.equal(summary?.active.count, 5);
    assert.equal(summary?.fallback.count, 55);
    assert.equal(summary?.fallback.clean_count, 54);
    assert.deepEqual(summary?.fallback.hook_tax_regressions, ["hook-tax"]);
  });

  it("supports a configured fallback tax threshold", () => {
    const summary = deriveCohorts(
      [{ id: "fallback", speedup: 0.92, speedup_high: 0.96, aux: { compiled_functions: 0 } }],
      0.05,
    );
    assert.deepEqual(summary?.fallback.hook_tax_regressions, []);
  });
});
