// SPDX-License-Identifier: BSD-2-Clause

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as D from "../src/dockit/index.ts";

const [O, C] = ["\x3c", "\x3e"];
test("dockit renders Chinese mobile Loci sketch HTML under 60 KB, escapes XSS, and avoids overlap", async () => {
  for (const bad of [
    { prNumber: 0 },
    { prNumber: -1 },
    { title: "" },
    { baseRef: "-f" },
    { z: 1 },
    { brief: { badKey: "x" } },
  ])
    assert.throws(() => D.previewOptionsSchema.parse(bad));
  const mods = ["a", "b", "c", "d", "e"].map((id, i) => ({ id, files: i + 1, loc: 40 * (i + 1) }));
  const edges = ["a:b", "b:c", "c:a", "a:d", "d:e"].map((s) => ({ from: s[0]!, to: s[2]! }));
  const { boxes, width } = D.layoutTopologyNodes(mods, edges);
  assert.equal(width, 360);
  for (let i = 0; i < boxes.length; i++)
    for (let j = i + 1; j < boxes.length; j++) {
      const [u, v] = [boxes[i]!, boxes[j]!];
      const hit = u.x < v.x + v.w && u.x + u.w > v.x && u.y < v.y + v.h && u.y + u.h > v.y;
      assert.equal(hit, false);
    }
  assert.equal(D.renderTopologySketchSvg(mods, edges), D.renderTopologySketchSvg(mods, edges));
  const sig = (i: number) => `template ${O}typename T${C} result${O}T${C} f${i}(int x)`;
  const baseS = { lang: "cpp" as const, kind: "fn" as const, scope: "", file: "p.hpp" };
  const mk = (i: number) => ({ ...baseS, name: `f${i}`, signature: sig(i), line: i + 1 });
  const current = { symbols: Array.from({ length: 240 }, (_, i) => mk(i)), modules: mods, edges };
  const svg = `${O}svg onload="evil()"${C}${O}script${C}bad()${O}/script${C}${O}/svg${C}`;
  const bench: D.BenchEmbed = {
    verdict: "pass",
    measured: 4,
    faster: 3,
    slower: 0,
    geomeanSpeedup: 1.42,
    svg,
  };
  const title = `演示 ${O}script${C}alert(1)${O}/script${C}`;
  const html = D.renderLociPreviewHtml({
    title,
    current,
    bench,
    brief: {
      summary: {
        intent: `收敛 \`core::prim\` ${O}img onerror=x${C}`,
        tradeoff: "下层保持无策略机制",
        verification: "已验证单测通过",
      },
    },
  });
  assert.ok(Buffer.byteLength(html, "utf8") < 60_000);
  for (const tok of [
    'lang="zh-CN"',
    "#FCFBF7",
    "#1F2428",
    "LXGW WenKai Screen",
    "&#60;typename T&#62;",
    "改动主旨：",
    "浅色 / 深色",
    `${O}details class="fold"${C}`,
  ])
    assert.ok(html.includes(tok), `missing token: ${tok}`);
  for (const bad of [
    `${O}script${C}alert`,
    `${O}script${C}bad`,
    'onload="evil()"',
    `${O}img onerror`,
    "Public API & Parameter Contracts",
    "Loci sketchnote architecture & contract sheet",
  ])
    assert.equal(html.includes(bad), false, `unexpected bad token: ${bad}`);
  const [tmp, out] = [await mkdtemp(join(tmpdir(), "dp-")), "out/p.html"];
  try {
    await mkdir(join(tmp, "cpp/include/p"), { recursive: true });
    await writeFile(join(tmp, "policy.toml"), "schema = 1\n");
    await writeFile(join(tmp, "cpp/include/p/p.hpp"), "namespace p { int open(int x); }\n");
    const init = "init -q -b main|config user.name T|config user.email t@e|add -A|commit -qm i";
    for (const c of init.split("|")) execFileSync("git", c.split(" "), { cwd: tmp });
    await writeFile(join(tmp, "cpp/include/p/p.hpp"), "namespace p { int open(int x, int m); }\n");
    const cfg = { baseRef: "HEAD", prNumber: 9, outPath: out };
    const res = await D.buildRepositoryPreview(tmp, cfg);
    assert.ok(res.bytes < 60_000 && existsSync(join(tmp, out)) && res.html.includes("PR #9"));
    await assert.rejects(() => D.buildRepositoryPreview(tmp, { bundleDir: "missing-bundle" }));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
