// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import * as D from "../src/dockit/index.ts";
import { checkBoundariesForFile, loadPolicy } from "../src/govkit/index.ts";

const tags = (f: string, s: string) =>
  D.extractPublicSymbols(f, s).map((x) => `${x.kind}:${x.name}`);
const names = (xs: readonly D.PublicSymbol[]) => xs.map((s) => s.name);

describe("dockit polyglot AST public API surface extraction & diffing", () => {
  test("rejects malformed surface options and enforces dockit/govkit AST boundaries", () => {
    for (const bad of [{ public_files: [] }, { public_files: [""] }, { unknown_option: true }])
      assert.throws(() => D.surfaceOptionsSchema.parse(bad));
    const pol = loadPolicy(resolve(import.meta.dirname, ".."));
    const hit = (p: string, m: string, t: string) =>
      checkBoundariesForFile(p, `import "${m}";`, pol).some((d) => d.includes(t));
    assert.ok(hit("src/govkit/x.ts", "../dockit/index.ts", "[govkit-isolation]"));
    assert.ok(hit("src/dockit/x.ts", "../bootstrap/scaffold.ts", "[dockit-isolation]"));
  });

  test("extracts public symbols across C++20, Rust, Go, Python, and TypeScript", () => {
    const tpl = ["template ", "<", "typename T", ">"].join("");
    const cpp = `#ifndef P_H\n#define P_H\nnamespace pkg {\nconstexpr int MAX = 16;\nusing id_t = unsigned;\nstruct fwd;\nstruct scope { int v; };\nvoid hook(void (*cb)(int));\n${tpl} const T* get(int i /* c */) { return nullptr; }\nnamespace detail { void s(); }\n}\n#endif`;
    const cSyms = D.extractPublicSymbols("cpp/include/pkg/pkg.hpp", cpp);
    const expC = "const:pkg::MAX|type:pkg::id_t|type:pkg::scope|fn:pkg::hook|fn:pkg::get".split(
      "|",
    );
    assert.deepEqual(
      cSyms.map((s) => `${s.kind}:${s.name}`),
      expC,
    );
    assert.equal(cSyms.find((s) => s.name === "pkg::get")?.signature.includes("/*"), false);
    const rs = `pub const CAP: usize = 8;\npub struct Arena(u32);\npub(crate) fn p() {}\n#[cfg(test)]\npub fn t() {}\npub mod sub { pub fn run(x: i32) -> i32 { x } }`;
    assert.deepEqual(tags("rust/core/src/lib.rs", rs), ["const:CAP", "type:Arena", "fn:sub::run"]);
    const go = `package p\nconst Max, priv = 8, 2\ntype Eng struct{}\ntype hid struct{}\nfunc (e *Eng) Close() error { return nil }\nfunc (h *hid) S() {}\nfunc Parse(s string) int { return 0 }\nfunc h() {}`;
    assert.deepEqual(tags("pkg/p/a.go", go), ["const:Max", "type:Eng", "fn:Eng.Close", "fn:Parse"]);
    const py = `__all__ = ["Scope", "run"]\n@dataclass\nclass Scope:\n  x: int = 1\ndef run(n: int) -> int:\n  return n\ndef extra() -> int:\n  return 0\ndef _p() -> None:\n  pass`;
    assert.deepEqual(tags("python/pkg/__init__.py", py), ["type:Scope", "fn:run"]);
    const ts = `export interface Opts { a: number }\nexport type Id = string;\nexport const VER = 1;\nexport function run(x: Id): number { return 1; }\nfunction loc() {}`;
    assert.deepEqual(tags("src/index.ts", ts), ["type:Opts", "type:Id", "const:VER", "fn:run"]);
  });

  test("filters detail globs and computes added, removed, and signature-changed API diffs", () => {
    const [h, det] = ["cpp/include/p/api.hpp", "cpp/include/p/detail/r.hpp"];
    const b0 = new Map([
      [h, "namespace p { int open(int f); int old_fn(); }"],
      [det, "namespace p { int raw(); }"],
    ]);
    const a0 = new Map([[h, "namespace p { int open(int f, int m); int new_fn(); }"]]);
    const [base, next] = [D.collectPublicSymbols(b0), D.collectPublicSymbols(a0)];
    const d = D.diffPublicSymbols(base, next);
    assert.equal(names(base).includes("p::raw"), false);
    assert.deepEqual(names(d.added), ["p::new_fn"]);
    assert.deepEqual(names(d.removed), ["p::old_fn"]);
    assert.deepEqual(
      d.changed.map((c) => c.after.name),
      ["p::open"],
    );
  });
});
