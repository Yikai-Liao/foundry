// SPDX-License-Identifier: BSD-2-Clause

import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { parse as parseToml } from "smol-toml";
import type { z } from "zod";

export function decodeConfig(text: string, filename: string): unknown {
  const extension = extname(filename).toLowerCase();
  if (extension !== ".json" && extension !== ".toml") {
    throw new Error(`Unsupported configuration format: ${filename}; expected .json or .toml`);
  }
  try {
    return extension === ".json" ? JSON.parse(text) : parseToml(text);
  } catch (cause) {
    throw new Error(
      `Cannot parse ${filename}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

export function loadConfigFile<T>(path: string, schema: z.ZodType<T>): T {
  return schema.parse(decodeConfig(readFileSync(path, "utf8"), path));
}
