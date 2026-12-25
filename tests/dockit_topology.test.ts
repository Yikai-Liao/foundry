// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as D from "../src/dockit/index.ts";

test("dockit builds 5-language module graphs and diffs git revisions fail-closed", async () => {
  for (const bad of [{ baseRef: "-n" }, { subsystems: { a: [] } }, { extra: 1 }])
    assert.throws(() => D.topologyOptionsSchema.parse(bad));
  const files = new Map(
    [
      "cpp/src/core/eng.hpp|namespace p { int core_fn(); }",
      'cpp/src/api/api.cpp|// #include "fake.hpp"\n#include "../core/eng.hpp"\nint api() { return p::core_fn(); }',
      "rust/c/src/io/mod.rs|pub fn read() {}",
      "rust/c/src/vm/mod.rs|// use crate::fake;\nuse crate::{io::read};\npub fn step() { read(); }",
      "pkg/io/buf.go|package io\nfunc Read() {}",
      'pkg/codec/dec.go|package codec\nimport (\n  "io"\n  "example.com/r/pkg/io"\n)\nfunc Dec() {}',
      "python/src/core/op.py|def op():\n  return 1",
      "python/src/api/run.py|from ..core import op\ndef run():\n  return op()",
      "src/a/x.ts|export const X = 1;",
      'src/b/y.ts|import { X } from "../a/x.js";\nexport const Y = X + 1;',
    ].map((r) => [r.split("|")[0]!, `${r.split("|")[1]}\n`] as const),
  );
  const g = D.extractModuleGraph(files);
  const expE =
    "cpp/api->cpp/core,pkg/codec->pkg/io,python/api->python/core,rust/c/vm->rust/c/io,src/b->src/a";
  assert.equal(g.edges.map((e) => `${e.from}->${e.to}`).join(), expE);
  assert.ok(g.modules.every((m) => m.files === 1 && m.loc >= 1));
  const tmp = await mkdtemp(join(tmpdir(), "dt-"));
  const ext = await mkdtemp(join(tmpdir(), "dx-"));
  const w = (p: string, s: string) => writeFile(join(tmp, p), s);
  const git = (c: string) => execFileSync("git", c.split(" "), { cwd: tmp });
  try {
    for (const d of ["cpp/include/p", "cpp/src/core", "cpp/src/api"])
      await mkdir(join(tmp, d), { recursive: true });
    const pol =
      'schema = 1\n[code.subsystems]\ncore = ["cpp/src/core/**"]\napi = ["cpp/include/**", "cpp/src/api/**"]\n';
    await w("policy.toml", pol);
    await w("cpp/include/p/p.hpp", "namespace p { int run(int x); int old_fn(); }\n");
    await w("cpp/src/core/c.hpp", "int c_step();\n");
    await w("cpp/src/api/a.cpp", "int a_entry() { return 0; }\n");
    const init = "init -q -b main|config user.name T|config user.email t@e|add -A|commit -qm v1";
    for (const c of init.split("|")) git(c);
    await w("cpp/include/p/p.hpp", "namespace p { int run(int x, int y); int add(); }\n");
    await w("cpp/src/api/a.cpp", '#include "../core/c.hpp"\nint a_entry() { return c_step(); }\n');
    for (const c of ["add -A", "commit -qm v2"]) git(c);
    const rRev = await D.analyzeRepositorySurface(tmp, { baseRef: "HEAD~1", headRef: "HEAD" });
    assert.equal(rRev.diff?.added.map((s) => s.name).join(), "p::add");
    assert.equal(rRev.diff?.removed.map((s) => s.name).join(), "p::old_fn");
    assert.equal(rRev.diff?.changed.map((c) => c.after.name).join(), "p::run");
    assert.deepEqual(rRev.diff?.addedEdges, [{ from: "api", to: "core" }]);
    await rm(join(tmp, "cpp/src/api/a.cpp"));
    const rWt = await D.analyzeRepositorySurface(tmp, { baseRef: "HEAD" });
    assert.deepEqual(rWt.diff?.removedEdges, [{ from: "api", to: "core" }]);
    await assert.rejects(() => D.analyzeRepositorySurface(tmp, { baseRef: "deadbeef" }));
    await writeFile(join(ext, "leak.cpp"), "int leak;\n");
    await symlink(join(ext, "leak.cpp"), join(tmp, "cpp/src/api/leak.cpp"));
    await assert.rejects(() => D.analyzeRepositorySurface(tmp));
  } finally {
    for (const d of [tmp, ext]) await rm(d, { recursive: true, force: true });
  }
});
