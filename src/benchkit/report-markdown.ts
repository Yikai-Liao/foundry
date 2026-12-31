// SPDX-License-Identifier: BSD-2-Clause

import type { RunManifest } from "./schema.ts";

function mdCell(value: unknown): string {
  return String(value ?? "—")
    .replaceAll("|", "\\|")
    .replace(/[\r\n]+/g, " ");
}

export function markdownTable(
  headers: readonly string[],
  rows: readonly unknown[][],
  rightAligned: readonly number[] = [],
): string {
  const sep = headers.map((_, idx) => (rightAligned.includes(idx) ? "---:" : "---"));
  return [
    `| ${headers.map(mdCell).join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...rows.map((r) => `| ${r.map(mdCell).join(" | ")} |`),
  ].join("\n");
}

export function reportPreamble(manifest: RunManifest): string[] {
  const mdSections: string[] = [];

  if (manifest.trusted_changes.length) {
    mdSections.push(
      `> [!WARNING]\n> Trusted benchmark or governance files changed in this revision: ${manifest.trusted_changes.map((p) => `\`${p}\``).join(", ")}.`,
    );
  }

  if (manifest.code_delta) {
    const cd = manifest.code_delta;
    const sign = cd.net > 0 ? `+${cd.net}` : String(cd.net);
    const subEntries = Object.entries(cd.subsystems);
    const subNote = subEntries.length
      ? `\n\nSubsystems: ${subEntries.map(([k, v]) => `\`${k}\`: **${v}**`).join(" · ")}`
      : "";
    mdSections.push(
      `### Core Engine Production SLOC${subNote}`,
      markdownTable(
        ["Scope", "Baseline", "Current", "+Added", "-Removed", "Net"],
        [
          [
            "**Total**",
            cd.baseline_loc,
            cd.current_loc,
            `+${cd.added}`,
            `-${cd.removed}`,
            `**${sign}**`,
          ],
          ...cd.files.map((f) => [
            `\`${f.path}\``,
            f.before,
            f.after,
            `+${f.added}`,
            `-${f.removed}`,
            f.after - f.before >= 0 ? `+${f.after - f.before}` : String(f.after - f.before),
          ]),
        ],
        [1, 2, 3, 4, 5],
      ),
    );
  }
  return mdSections;
}
