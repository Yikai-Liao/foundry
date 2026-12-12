// SPDX-License-Identifier: BSD-2-Clause

import { createHash } from "node:crypto";

import type { getOctokit } from "@actions/github";
import { command } from "./process.ts";

export type OctokitClient = ReturnType<typeof getOctokit>;

export const REPORT_MARKER = "foundry-bench-report";

export function qualifyProjectLane(
  project: string,
  lane?: string,
): { displayProject: string; storageProject: string } {
  const trimmed = lane?.trim() || "";
  if (!trimmed) {
    return { displayProject: project, storageProject: project };
  }
  const isAuto = trimmed.startsWith("auto:") && trimmed.length > 5;
  const raw = isAuto
    ? trimmed.slice(5)
    : trimmed.startsWith("lane:") && trimmed.length > 5
      ? trimmed.slice(5)
      : trimmed;
  const kind = isAuto ? "auto" : "explicit";
  const base = raw
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/--+/g, "-")
    .slice(0, 40)
    .replace(/-+$/g, "");
  const digest8 = createHash("sha256").update(`${kind}:${raw}`).digest("hex").slice(0, 8);

  if (isAuto) {
    const storageSuffix = `auto--${base ? `${base}-` : ""}${digest8}`;
    const displayLane =
      /^[^\s<>]+$/.test(raw) && !raw.includes("--") ? `auto:${raw}` : storageSuffix;
    return {
      displayProject: `${project}/${displayLane}`,
      storageProject: `${project}--${storageSuffix}`,
    };
  }

  const cleanStorage = /^[A-Za-z0-9._-]+$/.test(raw) && !raw.includes("--");
  const storageSuffix = cleanStorage ? raw : `key--${base ? `${base}-` : ""}${digest8}`;
  const cleanDisplay =
    /^[^\s<>]+$/.test(raw) &&
    !raw.includes("--") &&
    !raw.startsWith("auto:") &&
    !raw.startsWith("lane:");
  const displayLane = cleanDisplay ? raw : storageSuffix;
  return {
    displayProject: `${project}/${displayLane}`,
    storageProject: `${project}--${storageSuffix}`,
  };
}

export function reportMarker(project: string, sha: string): string {
  return `<!-- ${REPORT_MARKER} project=${project} sha=${sha} -->`;
}

export async function publishBenchmarkImages(params: {
  octokit: OctokitClient;
  owner: string;
  repo: string;
  project: string;
  sha: string;
  prNumber?: number;
  images: { name: string; svg: string }[];
}): Promise<Record<string, string>> {
  if (!params.images.length) return {};
  const branch = "benchmark-images";
  const ref = `refs/heads/${branch}`;
  const repoCoord = { owner: params.owner, repo: params.repo };

  for (let attempt = 0; ; attempt++) {
    const { data: matches } = await params.octokit.rest.git.listMatchingRefs({
      ...repoCoord,
      ref: `heads/${branch}`,
    });
    const head = matches.find((m) => m.ref === ref)?.object.sha;
    const baseTree = head
      ? (await params.octokit.rest.git.getCommit({ ...repoCoord, commit_sha: head })).data.tree.sha
      : undefined;
    const dir = `${params.prNumber ? `pr-${params.prNumber}` : "main"}/${params.project}`;
    const { data: tree } = await params.octokit.rest.git.createTree({
      ...repoCoord,
      base_tree: baseTree,
      tree: params.images.map(({ name, svg }) => ({
        path: `${dir}/${name}.svg`,
        mode: "100644" as const,
        type: "blob" as const,
        content: svg,
      })),
    });
    const { data: commit } = await params.octokit.rest.git.createCommit({
      ...repoCoord,
      tree: tree.sha,
      parents: head ? [head] : [],
      author: {
        name: "github-actions[bot]",
        email: "41898282+github-actions[bot]@users.noreply.github.com",
      },
      message:
        `chore(bench): publish ${params.project} charts for ${params.prNumber ? `PR #${params.prNumber}` : "main"} (${params.sha.slice(0, 7)})\n\n` +
        "Signed-off-by: github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>",
    });
    try {
      if (head) {
        await params.octokit.rest.git.updateRef({
          ...repoCoord,
          ref: `heads/${branch}`,
          sha: commit.sha,
          force: false,
        });
      } else {
        await params.octokit.rest.git.createRef({ ...repoCoord, ref, sha: commit.sha });
      }
    } catch (error) {
      if (
        attempt < 2 &&
        error instanceof Error &&
        "status" in error &&
        (error.status === 409 || error.status === 422)
      ) {
        continue;
      }
      throw error;
    }
    const urls: Record<string, string> = {};
    for (const { name } of params.images) {
      urls[name] =
        `https://raw.githubusercontent.com/${params.owner}/${params.repo}/${commit.sha}/${dir}/${name}.svg`;
    }
    return urls;
  }
}

export async function publishPrComment(params: {
  octokit: OctokitClient;
  owner: string;
  repo: string;
  prNumber: number;
  project: string;
  sha: string;
  markdown: string;
}): Promise<void> {
  const repoCoord = { owner: params.owner, repo: params.repo };
  const { data: pr } = await params.octokit.rest.pulls.get({
    ...repoCoord,
    pull_number: params.prNumber,
  });
  if (pr.state !== "open" || pr.head.sha !== params.sha) return;

  const comments = (
    await params.octokit.paginate(params.octokit.rest.issues.listComments, {
      ...repoCoord,
      issue_number: params.prNumber,
      per_page: 100,
    })
  ).filter(
    (c) =>
      c.user?.login === "github-actions[bot]" &&
      Boolean(c.body?.includes(`<!-- ${REPORT_MARKER} project=${params.project} sha=`)),
  );

  const tag = reportMarker(params.project, params.sha);
  const fullBody = `${tag}\n${params.markdown}`.slice(0, 65000);
  const existing = comments.find((c) => c.body?.startsWith(tag));

  if (existing) {
    await params.octokit.rest.issues.updateComment({
      ...repoCoord,
      comment_id: existing.id,
      body: fullBody,
    });
    const { node } = await params.octokit.graphql<{ node: { isMinimized: boolean } }>(
      "query($id: ID!) { node(id: $id) { ... on IssueComment { isMinimized } } }",
      { id: existing.node_id },
    );
    if (node.isMinimized) {
      await params.octokit.graphql(
        "mutation($id: ID!) { unminimizeComment(input: {subjectId: $id}) { clientMutationId } }",
        { id: existing.node_id },
      );
    }
  } else {
    await params.octokit.rest.issues.createComment({
      ...repoCoord,
      issue_number: params.prNumber,
      body: fullBody,
    });
  }

  for (const old of comments) {
    if (old.id === existing?.id) continue;
    await params.octokit.graphql(
      "mutation($id: ID!) { minimizeComment(input: {subjectId: $id, classifier: OUTDATED}) { clientMutationId } }",
      { id: old.node_id },
    );
  }
}

export async function publishCheckRun(params: {
  octokit: OctokitClient;
  owner: string;
  repo: string;
  project: string;
  sha: string;
  conclusion: "success" | "failure" | "neutral";
  title: string;
  summary: string;
  detailsUrl?: string;
}): Promise<void> {
  const runUrl =
    params.detailsUrl ??
    (process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : undefined);
  await params.octokit.rest.checks.create({
    owner: params.owner,
    repo: params.repo,
    name: `Benchmarks (${params.project})`,
    head_sha: params.sha,
    status: "completed",
    conclusion: params.conclusion,
    ...(runUrl ? { details_url: runUrl } : {}),
    output: {
      title: params.title,
      summary: params.summary.slice(0, 65000),
    },
  });
}

export async function readGitHubStatus(
  repoRoot: string,
  target: { pr?: string; ref?: string },
  details = false,
): Promise<Record<string, unknown>> {
  const remoteUrl = await command("git", ["remote", "get-url", "origin"], {
    cwd: repoRoot,
    capture: true,
  });
  const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(remoteUrl.trim());
  if (!match) throw new Error(`Cannot determine GitHub owner/repo from remote "${remoteUrl}"`);
  const slug = match[1]!;

  let headSha: string;
  let refLabel: string;
  if (target.pr) {
    const prJson = JSON.parse(
      await command("gh", ["api", `repos/${slug}/pulls/${encodeURIComponent(target.pr)}`], {
        cwd: repoRoot,
        capture: true,
      }),
    );
    headSha = prJson.head.sha;
    refLabel = `pr #${target.pr}`;
  } else {
    const ref = target.ref ?? "main";
    const commitJson = JSON.parse(
      await command("gh", ["api", `repos/${slug}/commits/${encodeURIComponent(ref)}`], {
        cwd: repoRoot,
        capture: true,
      }),
    );
    headSha = commitJson.sha;
    refLabel = ref;
  }

  const checksJson = JSON.parse(
    await command(
      "gh",
      ["api", "--paginate", `repos/${slug}/commits/${headSha}/check-runs?per_page=100`],
      { cwd: repoRoot, capture: true },
    ),
  );
  const runs: Array<Record<string, unknown>> = checksJson.check_runs ?? [];
  const benchChecks = runs.filter((r) => String(r.name).startsWith("Benchmarks ("));

  return {
    repository: slug,
    target: { ref: refLabel, head: headSha },
    checks: runs.map((r) => ({
      name: r.name,
      status: r.status,
      conclusion: r.conclusion,
      ...(details ? { url: r.html_url, title: (r.output as Record<string, unknown>)?.title } : {}),
    })),
    benchmarks: benchChecks.map((b) => ({
      name: b.name,
      status: b.status,
      conclusion: b.conclusion,
      title: (b.output as Record<string, unknown>)?.title ?? null,
      ...(details ? { summary: (b.output as Record<string, unknown>)?.summary ?? null } : {}),
    })),
  };
}
