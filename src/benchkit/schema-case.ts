// SPDX-License-Identifier: BSD-2-Clause

import { z } from "zod";

export type Execution = "serial" | `t${number}`;

export function parseExecution(value: string): Execution {
  if (value === "serial") return "serial";
  const match = /^t([1-9]\d*)$/.exec(value);
  if (match) {
    const threads = Number(match[1]);
    if (Number.isSafeInteger(threads) && threads <= 1024) return `t${threads}`;
  }
  throw new Error(`Invalid execution "${value}"; expected "serial" or "t<N>"`);
}

export function executionThreads(execution: Execution): number | undefined {
  return execution === "serial" ? undefined : Number(execution.slice(1));
}

export const executionSchema = z.custom<Execution>((val) => {
  if (typeof val !== "string") return false;
  try {
    parseExecution(val);
    return true;
  } catch {
    return false;
  }
});

export function formatCaseId(
  operation: string,
  axisValues: readonly string[],
  execution: Execution,
): string {
  const parts = [operation, ...axisValues];
  if (parts.some((p) => !p || p.includes("/") || p.includes("@") || /\s/.test(p))) {
    throw new Error(`Invalid case ID segment in ${JSON.stringify(parts)}`);
  }
  return `${parts.join("/")}@${execution}`;
}

export function splitCaseId(caseId: string): {
  operation: string;
  axisValues: string[];
  execution: Execution;
} {
  const at = caseId.lastIndexOf("@");
  if (at <= 0) throw new Error(`Case ID "${caseId}" missing "@<execution>" suffix`);
  const execution = parseExecution(caseId.slice(at + 1));
  const segments = caseId.slice(0, at).split("/");
  if (segments.length < 1 || segments.some((s) => !s)) {
    throw new Error(`Invalid case ID path in "${caseId}"`);
  }
  const [operation, ...axisValues] = segments;
  return { operation: operation!, axisValues, execution };
}
