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
test("dockit renders Chinese mobile architecture HTML under 60 KB, escapes XSS, and avoids overlap", async () => {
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
  const html = D.renderArchitecturePreviewHtml({
    title,
    current,
    bench,
    brief: {
      metrics: [
        { label: "变更范围", value: "5 文件 · +36 / -6 行" },
        { label: "常驻提示词增量", value: "+56 词 (~72 Tokens)", highlight: true },
      ],
      clauses: [
        {
          file: "software-design-philosophy/SKILL.md",
          badge: `+1 条判断 ${O}script${C}bad()${O}/script${C}`,
          tone: "add",
          original: `When bridging mechanisms ${O}img onerror=x${C}`,
          meaning: "每层必须屏蔽新细节，`core::model` 收敛扇出",
          basis: "SICP §2.2; Ousterhout Ch. 7",
        },
      ],
      summary: {
        intent: `收敛 \`core::prim\` ${O}img onerror=x${C}`,
        tradeoff: "下层保持无策略机制",
        verification: "已验证单测通过",
      },
      hourglass: {
        topTitle: "上宽口：15 种外部字节格式 ⇄",
        formats: ["JSON", "YAML", "Protobuf"],
        gears: {
          title: "字节侧内部三级流水线",
          flow: "formats ↔ core::wire ↔ core::prim",
        },
        topFunnelLabel: "15 种格式收束入腰",
        bypassLabel: "Arrow直连",
        waist: {
          title: "唯一细腰 core::model",
          contract: "ValueSink 写入 ⇄ ValueCursor 读取",
          note: "17 种标准值事件 · 零编码字节",
        },
        bottomFunnelLabel: "同一细腰扇出 4 种落点",
        bottomTitle: "下宽口：4 种内存与校验落点",
        targets: [
          { name: "Validator →", summary: "只读零堆内存判合法终点" },
          { name: "Document ⇄", summary: "可读写树节点 + XPath" },
        ],
      },
      walkthrough: {
        title: "一条 JSON 数据的真实穿行轨迹",
        input: `{"name": "a\\"b", "n": 42}`,
        steps: [
          {
            stage: "1. core::prim 批量找边界",
            action: `SIMD 一次扫 16~64 字节 ${O}script${C}evil()${O}/script${C}`,
            output: "命中引号与反斜杠掩码",
          },
          {
            stage: "2. core::model 过细腰",
            action: "发出标准值事件，与具体字节格式彻底脱钩",
            output: 'MapStart -> Key(name) -> Str(a"b)',
          },
        ],
      },
    },
  });
  assert.ok(Buffer.byteLength(html, "utf8") < 60_000);
  for (const tok of [
    'lang="zh-CN"',
    "#FCFBF7",
    "#1F2428",
    "Noto Sans CJK SC",
    "@media(min-width:900px)",
    "max-width:1080px",
    "grid-template-columns:repeat(4,minmax(0,1fr))",
    "&#60;typename T&#62;",
    "改动主旨：",
    "浅色 / 深色",
    'width="332"',
    'width="216"',
    "Arrow直连",
    "+56 词 (~72 Tokens)",
    "直白释义：",
    "cb-g",
    "二、数据流向沙漏图与真实输入穿行",
    `${O}div class="walk"${C}`,
    `${O}details class="fold"${C}`,
  ])
    assert.ok(html.includes(tok), `missing token: ${tok}`);
  for (const bad of [
    `${O}script${C}alert`,
    `${O}script${C}bad`,
    `${O}script${C}evil`,
    'onload="evil()"',
    `${O}img onerror`,
    "Public API & Parameter Contracts",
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
    execFileSync("git", ["add", "-A"], { cwd: tmp });
    execFileSync("git", ["commit", "-qm", "expand public signature"], { cwd: tmp });
    const cfg = { baseRef: "HEAD~1", prNumber: 9, outPath: out };
    const res = await D.buildRepositoryPreview(tmp, cfg);
    assert.ok(res.bytes < 60_000 && existsSync(join(tmp, out)) && res.html.includes("PR #9"));
    assert.ok(res.html.includes("提交记录（1 条，仅供追溯）"));
    const apiSummary = "查看原始 API 符号差异（新增 0 / 调整 1 / 移除 0，每类最多显示前 25 条）";
    assert.ok(res.html.includes(apiSummary));
    const summaryAt = res.html.indexOf(apiSummary);
    const detailsStart = res.html.lastIndexOf('<details class="fold">', summaryAt);
    const detailsEnd = res.html.indexOf("</details>", summaryAt);
    const changedSignature = res.surface.diff?.changed[0]?.after.signature;
    assert.ok(changedSignature && detailsStart >= 0 && detailsEnd > summaryAt);
    assert.ok(res.html.slice(detailsStart, detailsEnd).includes(changedSignature));
    await assert.rejects(() => D.buildRepositoryPreview(tmp, { bundleDir: "missing-bundle" }));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("dockit marks an empty public API extraction as unverified", () => {
  const html = D.renderArchitecturePreviewHtml({
    title: "Empty API surface",
    current: { symbols: [], modules: [], edges: [] },
    diff: { ...D.diffPublicSymbols([], []), addedEdges: [], removedEdges: [] },
  });
  assert.ok(html.includes("未提取到公开 API 符号，无法判断接口变化"));
  assert.ok(html.includes("未提取到接口"));
  assert.equal(html.includes("全兼容"), false);
});
