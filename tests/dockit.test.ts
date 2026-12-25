// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import * as D from "../src/dockit/index.ts";
import { checkBoundariesForFile, loadPolicy } from "../src/govkit/index.ts";

test("dockit validates schema, boundaries, 5-language const/var, members, overloads, and scopes", () => {
  for (const bad of [{ public_files: [] }, { public_files: [""] }, { unknown_option: true }])
    assert.throws(() => D.surfaceOptionsSchema.parse(bad));
  const pol = loadPolicy(resolve(import.meta.dirname, ".."));
  const hit = (p: string, m: string, t: string) =>
    checkBoundariesForFile(p, `import "${m}";`, pol).some((d) => d.includes(t));
  assert.ok(hit("src/govkit/x.ts", "../dockit/index.ts", "[govkit-isolation]"));
  assert.ok(hit("src/dockit/x.ts", "../bootstrap/scaffold.ts", "[dockit-isolation]"));
  const tpl = ["template ", "<", "typename T", ">"].join("");
  for (const raw of [
    `cpp/include/p/p.hpp const:pkg::MAX|var:pkg::ptr|type:pkg::id_t|type:pkg::s|fn:pkg::h|fn:pkg::get\nnamespace pkg { constexpr int MAX = 16; const char* ptr; using id_t = int; struct fwd; struct s { int v; }; void h(void (*cb)(int)); ${tpl} const T* get(int i /* c */) { return 0; } namespace detail { void x(); } }`,
    "rust/c/src/lib.rs const:CAP|var:CNT|type:M|fn:sub::run\npub const CAP: usize = 8;\npub static mut CNT: u32 = 0;\npub enum M { A }\npub(crate) fn p() {}\n#[cfg(test)]\npub fn t() {}\npub mod sub { pub fn run(x: i32) -> i32 { x } }",
    "pkg/p/a.go const:Max|var:Port|type:Eng|fn:Eng.Close|fn:Parse\npackage p\nconst Max, priv = 8, 2\nvar Port = 80\ntype Eng struct{ Cap int; sec int }\ntype hid struct{}\nfunc (e *Eng) Close() error { return nil }\nfunc (h *hid) S() {}\nfunc Parse(s string) int { return 0 }\nfunc h() {}",
    'python/p/__init__.py type:Scope|fn:run\n__all__ = ["Scope", "run"]\n@dataclass\nclass Scope:\n  def reset(self) -> None:\n    pass\ndef run(n: int) -> int:\n  return n\ndef extra() -> int:\n  return 0',
    'src/index.ts type:Opts|const:VER|var:mode|fn:run\nexport interface Opts { a: number }\nexport const VER = 1;\nexport let mode = "fast";\nexport function run(x: string): number { return 1; }\nfunction loc() {}',
  ]) {
    const [head, ...rest] = raw.split("\n");
    const [f, exp] = head!.split(" ");
    const syms = D.extractPublicSymbols(f!, rest.join("\n"));
    assert.equal(syms.map((x) => `${x.kind}:${x.name}`).join("|"), exp);
    assert.ok(syms.every((s) => !s.signature.includes("/*")));
  }
  const paths = ["cpp/include/p/a.hpp", "rust/c/src/lib.rs", "pkg/a/x.go", "pkg/b/x.go"];
  const gB = "package b\nfunc Parse() {}";
  const [s0, s1, s2] = [
    "namespace p { struct box { int a; int get() { return 1; } private: int s_; }; int open(int f); }|pub enum Kind { A }|package a\ntype Cfg struct { Cap int; sec int }\nfunc Parse() {}",
    "namespace p { struct box { int a; int get() { return 9; } private: long s_; }; int open(int f); }|pub enum Kind { A }|package a\ntype Cfg struct { Cap int; sec int64 }\nfunc Parse() {}",
    "namespace p { struct box { int a; int b; int get() { return 9; } }; int open(int f); int open(int f, int m); }|pub enum Kind { A, B }|package a\ntype Cfg struct { Cap int64; sec int64 }\nfunc Parse(x int) {}",
  ].map((r) => D.collectPublicSymbols(new Map(paths.map((k, i) => [k, r.split("|")[i] ?? gB]))));
  assert.equal(s0!.filter((s) => s.name === "Parse").length, 2);
  assert.deepEqual(D.diffPublicSymbols(s0!, s1!), { added: [], removed: [], changed: [] });
  const d = D.diffPublicSymbols(s0!, s2!);
  assert.equal(d.added.map((s) => s.name).join(), "p::open");
  assert.equal(
    d.changed
      .map((c) => c.after.name)
      .sort()
      .join(),
    "Cfg,Kind,Parse,p::box",
  );
});

test("dockit follows TypeScript barrel exports and preserves aliases", () => {
  const files = new Map([
    [
      "src/index.ts",
      'export * from "./api/index.ts";\nexport { hidden as visible } from "./api/hidden.ts";',
    ],
    [
      "src/api/index.ts",
      'export * from "./run.ts";\nexport * as namespace from "./run.ts";\nexport * from "./local-entry.ts";',
    ],
    [
      "src/api/run.ts",
      "export function run(x: number): number { return x; }\nexport default class Hidden {}",
    ],
    ["src/api/hidden.ts", "export function hidden(): void {}\nexport const alsoHidden = 1;"],
    [
      "src/api/local.ts",
      "const localValue = 1;\nfunction localCall() {}\nexport { localValue as publicValue, localCall };",
    ],
    ["src/api/local-entry.ts", 'export * from "./local.ts";'],
    ["src/api/unreferenced/index.ts", "export const indexed = 1;"],
    ["src/cycle/index.ts", 'export * from "./a.ts";'],
    ["src/cycle/a.ts", 'export function fromA() {}\nexport * from "./b.ts";'],
    ["src/cycle/b.ts", 'export function fromB() {}\nexport * from "./a.ts";'],
  ]);
  const symbols = D.collectPublicSymbols(files);
  assert.deepEqual(symbols.map((symbol) => symbol.name).sort(), [
    "fromA",
    "fromB",
    "indexed",
    "localCall",
    "publicValue",
    "run",
    "visible",
  ]);
  assert.equal(symbols.find((symbol) => symbol.name === "visible")?.kind, "fn");
});
