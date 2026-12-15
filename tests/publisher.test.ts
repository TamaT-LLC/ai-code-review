import assert from "node:assert/strict";
import test from "node:test";
import { buildPullRequestReviewPayload } from "../src/github-publisher.ts";
import type { ExtractedDiff, ProviderRunResult, TriggerContext } from "../src/types.ts";

test("buildPullRequestReviewPayload separates inline critical/major, off-hunk, minor, and AI prompt", () => {
  const headSha = "f".repeat(40);
  const trigger: TriggerContext = {
    eventName: "pull_request",
    action: "opened",
    prNumber: 7,
    repoOwner: "TamaT-LLC",
    repoName: "anyprojects",
    prTitle: "Test PR",
    prBody: "",
    prAuthor: "TakehiroT",
    isDraft: false,
    isForkPr: false,
    baseSha: "a".repeat(40),
    headSha,
  };

  const diff: ExtractedDiff = {
    mode: "full",
    baseRef: "a".repeat(40),
    headRef: headSha,
    previousReviewedSha: null,
    rawDiff: "",
    changedFiles: ["src/core.ts"],
    excludedFiles: [],
    addedLines: 40,
    deletedLines: 10,
    validRightLinesByFile: new Map([["src/core.ts", new Set([10, 11, 12])]]),
    truncated: false,
  };

  const run: ProviderRunResult = {
    provider: "gemini",
    model: "gemini-4-neon",
    thinkingLevel: "HIGH",
    toolTurnsUsed: 2,
    usage: {
      inputTokens: 12000,
      cachedInputTokens: 4000,
      outputTokens: 1500,
      estimatedCostUsd: 0.0471,
    },
    fallbackFrom: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      reason: "Anthropic credit/rate cap",
    },
    review: {
      summary: "状態遷移に1件の重大な競合があります。",
      verdict: "request_changes",
      walkthrough: [{ path: "src/core.ts", summary: "ターン遷移処理を更新" }],
      findings: [
        {
          path: "src/core.ts",
          line: 11,
          severity: "critical",
          title: "Semaphore 外での git 書き込み",
          body: "共有 .git への操作は Semaphore(1) 内で直列化してください。",
          suggestion: "await gitSem.run(() => writeCheckpoint());",
        },
        {
          path: "src/core.ts",
          line: 99,
          severity: "major",
          title: "Diff外の行に対する重要指摘",
          body: "呼び出し側でもエラーハンドリングが必要です。",
        },
        {
          path: "src/core.ts",
          line: 12,
          severity: "minor",
          title: "変数名の明確化",
          body: "より意図が伝わる名前にすると読みやすくなります。",
        },
      ],
    },
  };

  const payload = buildPullRequestReviewPayload({
    trigger,
    diff,
    run,
    routeReason: "High-risk path",
  });

  // Only the in-hunk critical finding becomes an inline comment
  assert.equal(payload.comments.length, 1);
  assert.equal(payload.comments[0]?.line, 11);
  assert.ok(payload.comments[0]?.body.includes("```suggestion"));

  // Off-hunk major degrades into body; minor goes into <details>; AI prompt & fallback & SHA marker included
  assert.ok(payload.body.includes("Diff範囲外の重要指摘"));
  assert.ok(payload.body.includes("🟡 Minor / 軽微な改善メモ (1件)"));
  assert.ok(payload.body.includes("🤖 Prompt for AI Agent"));
  assert.ok(payload.body.includes("Fallback from `claude-opus-5-5`"));
  assert.ok(payload.body.includes(`<!-- ai-review-sha: ${headSha} -->`));
});
