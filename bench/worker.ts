// SPDX-License-Identifier: BSD-2-Clause

import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import type { SgNode } from "@ast-grep/napi";
import { extractProductionLines, isCommentKind, parseSourceAst } from "../src/govkit/ast.ts";

function buildCorpus(seed: number): string {
  return Array.from(
    { length: 80 },
    (_, i) =>
      `// Line comment ${i}\n/* block ${i} */\nnamespace ns${i} {\nconstexpr const char* tag_${i} = "// keep-${i}";\ninline int compute_${i}(int x) noexcept { return (x ^ ${i + (seed % 997)}) * 3; }\n}`,
  ).join("\n");
}

const DEFAULT_BYTES = Buffer.byteLength(buildCorpus(1), "utf8");

function referenceLeafWalkLines(src: string): string[] {
  const root = parseSourceAst("cpp", src, "sample.cpp").root();
  const byLine: string[] = [];
  const visit = (node: SgNode) => {
    const kind = String(node.kind());
    if (isCommentKind(kind)) return;
    if (node.isLeaf() || kind.endsWith("_literal") || kind === "string") {
      const startLine = node.range().start.line;
      for (const [offset, part] of node.text().split("\n").entries()) {
        const trimmed = part.trim();
        if (trimmed) {
          byLine[startLine + offset] = `${byLine[startLine + offset] ?? ""} ${trimmed}`.trim();
        }
      }
      return;
    }
    for (const child of node.children()) visit(child);
  };
  visit(root);
  return byLine.filter(Boolean);
}

function digestLines(lines: readonly string[]): string {
  const canonical = lines.map((l) => l.replace(/\s+/g, "")).join("");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

async function main() {
  if (!process.argv.includes("--worker")) {
    const prod = extractProductionLines("sample.cpp", buildCorpus(1));
    console.log(`[OK] ast_loc/cpp_corpus@serial lines=${prod.length} digest=${digestLines(prod)}`);
    return;
  }

  let activeCol = "foundry/serial";
  let corpus = buildCorpus(1);
  let expectedDigest = digestLines(extractProductionLines("sample.cpp", corpus));
  let lastLines: string[] = [];

  const rl = createInterface({ input: process.stdin });
  for await (const raw of rl) {
    const line = raw.trim();
    if (!line) continue;
    const req = JSON.parse(line) as Record<string, unknown>;
    const action = req.action;
    if (action === "info") {
      process.stdout.write(
        `${JSON.stringify({
          language: "ts",
          compiler: `Bun ${process.versions.bun ?? process.version}`,
          flags: "aot",
          isa: process.arch,
        })}\n`,
      );
    } else if (action === "list") {
      process.stdout.write(
        `${JSON.stringify({
          cases: [
            {
              id: "ast_loc/cpp_corpus@serial",
              operation: "ast_loc",
              axes: { subsystem: "cpp_corpus" },
              work_units: DEFAULT_BYTES,
              unit: "bytes",
              columns: ["foundry/serial", "ast-leaf-walk/serial"],
            },
          ],
        })}\n`,
      );
    } else if (action === "prepare") {
      activeCol = String(req.column ?? "foundry/serial");
      const seed = Number(req.seed ?? 1);
      corpus = buildCorpus(seed);
      expectedDigest = digestLines(extractProductionLines("sample.cpp", corpus));
      process.stdout.write(
        `${JSON.stringify({
          id: "ast_loc/cpp_corpus@serial",
          work_units: DEFAULT_BYTES,
          ready: true,
        })}\n`,
      );
    } else if (action === "batch") {
      const batch = Math.max(1, Number(req.batch ?? 1));
      const t0 = process.hrtime.bigint();
      for (let i = 0; i < batch; i++) {
        lastLines = activeCol.startsWith("foundry/")
          ? extractProductionLines("sample.cpp", corpus)
          : referenceLeafWalkLines(corpus);
      }
      const elapsed_ns = Math.max(1, Number(process.hrtime.bigint() - t0));
      const gotDigest = digestLines(lastLines);
      if (gotDigest !== expectedDigest) {
        process.stdout.write(
          `${JSON.stringify({ error: `Digest mismatch: ${gotDigest} != ${expectedDigest}` })}\n`,
        );
        process.exit(1);
      }
      process.stdout.write(
        `${JSON.stringify({
          elapsed_ns,
          batch,
          work_units_per_call: DEFAULT_BYTES,
          digest: gotDigest,
          verified: true,
          aux: {},
        })}\n`,
      );
    }
  }
}

await main();
