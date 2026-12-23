import { extractLastReviewedSha, formatReviewedShaMarker } from "./diff-extractor.ts";
import type {
  ExtractedDiff,
  ProviderRunResult,
  ReviewFinding,
  TriggerContext,
  UnresolvedThread,
} from "./types.ts";

export interface GitHubClientConfig {
  token: string;
  owner: string;
  repo: string;
}

async function githubRest<T>(
  cfg: GitHubClientConfig,
  endpoint: string,
  init?: RequestInit
): Promise<T> {
  const res = await fetch(`https://api.github.com${endpoint}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${cfg.token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "tamat-ai-code-review",
      ...(init?.headers ?? {}),
    },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub REST ${endpoint} failed (${res.status}): ${text.slice(0, 500)}`);
  }
  return (await res.json()) as T;
}

async function githubGraphql<T>(
  cfg: GitHubClientConfig,
  query: string,
  variables: Record<string, unknown>
): Promise<T> {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${cfg.token}`,
      "content-type": "application/json",
      "user-agent": "tamat-ai-code-review",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub GraphQL failed (${res.status}): ${text.slice(0, 500)}`);
  }
  const json = (await res.json()) as { data?: T; errors?: Array<{ message: string }> };
  if (json.errors?.length) {
    throw new Error(`GitHub GraphQL error: ${json.errors.map((e) => e.message).join("; ")}`);
  }
  if (!json.data) {
    throw new Error("GitHub GraphQL returned empty data.");
  }
  return json.data;
}

export async function fetchPullRequestDetails(
  cfg: GitHubClientConfig,
  prNumber: number
): Promise<{
  title: string;
  body: string;
  author: string;
  isDraft: boolean;
  isForkPr: boolean;
  baseSha: string;
  headSha: string;
}> {
  const pr = await githubRest<{
    title: string;
    body: string | null;
    draft: boolean;
    user: { login: string };
    base: { sha: string; repo: { full_name: string } };
    head: { sha: string; repo: { full_name: string } | null };
  }>(cfg, `/repos/${cfg.owner}/${cfg.repo}/pulls/${prNumber}`);

  const isForkPr = !pr.head.repo || pr.head.repo.full_name !== pr.base.repo.full_name;
  return {
    title: pr.title,
    body: pr.body ?? "",
    author: pr.user.login,
    isDraft: Boolean(pr.draft),
    isForkPr,
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
  };
}

export async function fetchPreviousReviewState(
  cfg: GitHubClientConfig,
  prNumber: number
): Promise<{ previousReviewedSha: string | null; unresolvedThreads: UnresolvedThread[] }> {
  const query = `
    query($owner: String!, $repo: String!, $pr: Int!) {
      repository(owner: $owner, name: $repo) {
        pullRequest(number: $pr) {
          reviews(last: 30) {
            nodes { body }
          }
          comments(last: 30) {
            nodes { body }
          }
          reviewThreads(last: 50) {
            nodes {
              id
              isResolved
              path
              line
              comments(first: 1) {
                nodes {
                  body
                  author { login }
                }
              }
            }
          }
        }
      }
    }
  `;

  try {
    const data = await githubGraphql<{
      repository?: {
        pullRequest?: {
          reviews?: { nodes: Array<{ body: string | null }> };
          comments?: { nodes: Array<{ body: string | null }> };
          reviewThreads?: {
            nodes: Array<{
              id: string;
              isResolved: boolean;
              path: string;
              line: number | null;
              comments: {
                nodes: Array<{ body: string; author?: { login: string } | null }>;
              };
            }>;
          };
        };
      };
    }>(cfg, query, { owner: cfg.owner, repo: cfg.repo, pr: prNumber });

    const pr = data.repository?.pullRequest;
    const bodies = [
      ...(pr?.reviews?.nodes.map((n) => n.body ?? "") ?? []),
      ...(pr?.comments?.nodes.map((n) => n.body ?? "") ?? []),
    ];

    const previousReviewedSha = extractLastReviewedSha(bodies);
    const unresolvedThreads: UnresolvedThread[] = (pr?.reviewThreads?.nodes ?? [])
      .filter((t) => !t.isResolved && t.comments.nodes.length > 0)
      .map((t) => ({
        id: t.id,
        path: t.path,
        line: t.line,
        body: t.comments.nodes[0]?.body ?? "",
        author: t.comments.nodes[0]?.author?.login ?? "unknown",
      }));

    return { previousReviewedSha, unresolvedThreads };
  } catch (err) {
    console.warn(`[ai-review] Failed to fetch previous GraphQL state: ${(err as Error).message}`);
    return { previousReviewedSha: null, unresolvedThreads: [] };
  }
}

function severityBadge(severity: ReviewFinding["severity"]): string {
  if (severity === "critical") return "🔴 **CRITICAL**";
  if (severity === "major") return "🟠 **MAJOR**";
  return "🟡 **MINOR**";
}

function formatInlineComment(f: ReviewFinding): string {
  const parts = [`${severityBadge(f.severity)}: ${f.title}`, "", f.body];
  if (f.suggestion) {
    parts.push("", "```suggestion", f.suggestion, "```");
  }
  return parts.join("\n");
}

export interface BuiltPullRequestReview {
  body: string;
  event: "COMMENT";
  commit_id: string;
  comments: Array<{
    path: string;
    line: number;
    start_line?: number;
    side: "RIGHT";
    start_side?: "RIGHT";
    body: string;
  }>;
}

export function buildPullRequestReviewPayload(params: {
  trigger: TriggerContext;
  diff: ExtractedDiff;
  run: ProviderRunResult;
  routeReason: string;
}): BuiltPullRequestReview {
  const { trigger, diff, run, routeReason } = params;
  const { review, usage } = run;

  const inlineComments: BuiltPullRequestReview["comments"] = [];
  const offHunkMajorFindings: ReviewFinding[] = [];
  const minorFindings: ReviewFinding[] = [];

  for (const finding of review.findings) {
    if (finding.severity === "minor") {
      minorFindings.push(finding);
      continue;
    }

    const validLines = diff.validRightLinesByFile.get(finding.path);
    const targetLine = finding.end_line ?? finding.line;
    const isMultiLine =
      finding.end_line !== undefined &&
      finding.end_line > finding.line &&
      validLines?.has(finding.line) &&
      validLines?.has(finding.end_line);

    if (validLines && validLines.has(targetLine)) {
      inlineComments.push({
        path: finding.path,
        line: isMultiLine ? finding.end_line! : finding.line,
        ...(isMultiLine ? { start_line: finding.line, start_side: "RIGHT" as const } : {}),
        side: "RIGHT",
        body: formatInlineComment(finding),
      });
    } else {
      offHunkMajorFindings.push(finding);
    }
  }

  const criticalCount = review.findings.filter((f) => f.severity === "critical").length;
  const majorCount = review.findings.filter((f) => f.severity === "major").length;
  const minorCount = minorFindings.length;

  const modeLabel =
    diff.mode === "incremental"
      ? `増分レビュー (\`${diff.previousReviewedSha?.slice(0, 7)}..${diff.headRef.slice(0, 7)}\`)`
      : `フルレビュー (\`${diff.baseRef.slice(0, 7)}...${diff.headRef.slice(0, 7)}\`)`;

  const lines: string[] = [
    `## 🤖 AI Code Review (${modeLabel})`,
    "",
    review.summary,
    "",
    `- **Findings**: 🔴 Critical: ${criticalCount} / 🟠 Major: ${majorCount} / 🟡 Minor: ${minorCount}`,
  ];

  if (review.walkthrough.length > 0) {
    lines.push("", "### 変更ウォークスルー", "| File | Summary |", "| --- | --- |");
    for (const item of review.walkthrough) {
      lines.push(`| \`${item.path}\` | ${item.summary.replace(/\|/g, "\\|")} |`);
    }
  }

  if (offHunkMajorFindings.length > 0) {
    lines.push("", "### Diff範囲外の重要指摘（インライン対象外）");
    for (const f of offHunkMajorFindings) {
      lines.push(
        `- ${severityBadge(f.severity)} \`${f.path}:${f.line}\` **${f.title}**`,
        `  ${f.body.replace(/\n/g, "\n  ")}`
      );
    }
  }

  if (review.resolved_thread_notes && review.resolved_thread_notes.length > 0) {
    lines.push("", "### 既出スレッドの確認結果");
    for (const note of review.resolved_thread_notes) {
      lines.push(`- ${note}`);
    }
  }

  if (minorFindings.length > 0) {
    lines.push(
      "",
      `<details><summary>🟡 Minor / 軽微な改善メモ (${minorFindings.length}件)</summary>`,
      ""
    );
    for (const f of minorFindings) {
      lines.push(`- \`${f.path}:${f.line}\` **${f.title}**: ${f.body}`);
    }
    lines.push("", "</details>");
  }

  const actionableFindings = review.findings.filter(
    (f) => f.severity === "critical" || f.severity === "major"
  );
  if (actionableFindings.length > 0 || review.agent_fix_prompt) {
    const autoPrompt =
      review.agent_fix_prompt ||
      [
        "以下の critical / major レビュー指摘を確認し、妥当なものを修正した上で lint / typecheck / test を実行してください:",
        ...actionableFindings.map(
          (f, i) => `${i + 1}. [${f.severity}] ${f.path}:${f.line} - ${f.title}: ${f.body}`
        ),
      ].join("\n");

    lines.push(
      "",
      "<details><summary>🤖 Prompt for AI Agent</summary>",
      "",
      "```text",
      autoPrompt,
      "```",
      "",
      "</details>"
    );
  }

  const modelBadge = run.secondaryModels?.length
    ? `\`${run.model}\` × ${run.secondaryModels.map((m) => `\`${m}\``).join(" × ")}`
    : run.thinkingLevel
      ? `\`${run.model}\` (thinking: \`${run.thinkingLevel}\`)`
      : run.reasoningEffort
        ? `\`${run.model}\` (reasoning: \`${run.reasoningEffort}\`)`
        : `\`${run.model}\``;

  const fallbackNote = run.fallbackFrom
    ? ` | ⚠️ Fallback from \`${run.fallbackFrom.model}\` (${run.fallbackFrom.reason})`
    : "";

  lines.push(
    "",
    "---",
    `<sub>Model: ${modelBadge} | Route: ${routeReason}${fallbackNote} | Tool turns: ${run.toolTurnsUsed} | Tokens: in ${usage.inputTokens.toLocaleString()} (cached ${usage.cachedInputTokens.toLocaleString()}) / out ${usage.outputTokens.toLocaleString()} | Est. credit: ~$${usage.estimatedCostUsd.toFixed(4)} | Comment \`@ai-review cross\`, \`@ai-review opus\`, \`@ai-review astra\`, or \`@ai-review full\` to re-run</sub>`,
    formatReviewedShaMarker(trigger.headSha)
  );

  return {
    body: lines.join("\n"),
    // Always post COMMENT so AI never hard-blocks merges due to a false positive
    event: "COMMENT",
    commit_id: trigger.headSha,
    comments: inlineComments,
  };
}

export async function publishPullRequestReview(
  cfg: GitHubClientConfig,
  prNumber: number,
  payload: BuiltPullRequestReview
): Promise<void> {
  try {
    await githubRest(cfg, `/repos/${cfg.owner}/${cfg.repo}/pulls/${prNumber}/reviews`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    // If GitHub rejects any inline line coordinates (422), retry gracefully without inline comments
    if (payload.comments.length > 0 && String((err as Error).message).includes("(422)")) {
      console.warn(
        "[ai-review] GitHub rejected inline coordinates (422); falling back to body-only review."
      );
      const degradedBody = [
        payload.body,
        "",
        "### インライン投稿フォールバック一覧",
        ...payload.comments.map((c) => `- \`${c.path}:${c.line}\`\n${c.body}`),
      ].join("\n");

      await githubRest(cfg, `/repos/${cfg.owner}/${cfg.repo}/pulls/${prNumber}/reviews`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          body: degradedBody,
          event: "COMMENT",
          commit_id: payload.commit_id,
          comments: [],
        }),
      });
      return;
    }
    throw err;
  }
}
