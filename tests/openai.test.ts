import assert from "node:assert/strict";
import test from "node:test";
import { mergeCrossReviewResults } from "../src/cross-merger.ts";
import { runOpenAiReview } from "../src/providers/openai.ts";
import {
  hasOpenAiAuthConfigured,
  parseOpenAiAuthFromEnv,
  resolveOpenAiAuth,
} from "../src/providers/openai-auth.ts";
import type { ProviderRunResult } from "../src/types.ts";

test("parseOpenAiAuthFromEnv detects keyless WIF configuration without static key", () => {
  const cfg = parseOpenAiAuthFromEnv({
    OPENAI_IDENTITY_PROVIDER_ID: "idp_eb356b1ef76db050cc323e3c",
    OPENAI_SERVICE_ACCOUNT_ID: "user-b86d2644bc3163c71cd27f74",
    OPENAI_ORGANIZATION_ID: "org-EnJtVT5UxDuQNJLqL8KX5bfx",
    OPENAI_PROJECT_ID: "proj_6WXqcyBfAMQDLjOXhol5Rlwz",
  });

  assert.equal(hasOpenAiAuthConfigured(cfg), true);
  assert.equal(cfg.apiKey, undefined);
  assert.equal(cfg.wif?.identityProviderId, "idp_eb356b1ef76db050cc323e3c");
  assert.equal(cfg.wif?.serviceAccountId, "user-b86d2644bc3163c71cd27f74");
  assert.equal(cfg.wif?.audience, "https://api.openai.com/v1");
});

test("resolveOpenAiAuth exchanges GitHub OIDC JWT for short-lived OpenAI token via RFC 8693", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fakeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.startsWith("https://oidc.github.example/token")) {
      return new Response(JSON.stringify({ value: "gh.oidc.jwt" }), { status: 200 });
    }
    if (url === "https://auth.openai.com/oauth/token") {
      return new Response(JSON.stringify({ access_token: "oa-short-lived-token" }), {
        status: 200,
      });
    }
    throw new Error(`Unexpected URL: ${url}`);
  }) as typeof fetch;

  const cfg = parseOpenAiAuthFromEnv({
    OPENAI_IDENTITY_PROVIDER_ID: "idp_123",
    OPENAI_SERVICE_ACCOUNT_ID: "user-456",
    OPENAI_ORGANIZATION_ID: "org-789",
    OPENAI_PROJECT_ID: "proj_abc",
  });

  const resolved = await resolveOpenAiAuth(
    cfg,
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.example/token?foo=1",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-req-token",
    },
    fakeFetch
  );

  assert.equal(resolved.mode, "wif");
  assert.equal(resolved.headers.authorization, "Bearer oa-short-lived-token");
  assert.equal(resolved.headers["OpenAI-Organization"], "org-789");
  assert.equal(resolved.headers["OpenAI-Project"], "proj_abc");
  assert.equal(calls.length, 2);
  assert.ok(calls[0]!.url.includes("audience=https%3A%2F%2Fapi.openai.com%2Fv1"));

  const tokenReqBody = JSON.parse(String(calls[1]!.init?.body));
  assert.equal(tokenReqBody.grant_type, "urn:ietf:params:oauth:grant-type:token-exchange");
  assert.equal(tokenReqBody.subject_token, "gh.oidc.jwt");
  assert.equal(tokenReqBody.identity_provider_id, "idp_123");
  assert.equal(tokenReqBody.service_account_id, "user-456");
});

test("runOpenAiReview executes Responses API tool loop with previous_response_id and submit_review", async () => {
  const requests: Array<Record<string, unknown>> = [];
  let step = 0;

  const fakeFetch: typeof fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(JSON.parse(String(init?.body)));
    step += 1;

    if (step === 1) {
      return new Response(
        JSON.stringify({
          id: "resp_turn1",
          output: [
            {
              type: "function_call",
              call_id: "call_list",
              name: "list_repo_files",
              arguments: JSON.stringify({ directory: "." }),
            },
          ],
          usage: {
            input_tokens: 1000,
            input_tokens_details: { cached_tokens: 200 },
            output_tokens: 80,
          },
        }),
        { status: 200 }
      );
    }

    return new Response(
      JSON.stringify({
        id: "resp_turn2",
        output: [
          {
            type: "function_call",
            call_id: "call_submit",
            name: "submit_review",
            arguments: JSON.stringify({
              summary: "Astra 検証完了。問題なし。",
              verdict: "approve",
              walkthrough: [{ path: "src/index.ts", summary: "エントリポイント更新" }],
              findings: [],
            }),
          },
        ],
        usage: {
          input_tokens: 1100,
          input_tokens_details: { cached_tokens: 900 },
          output_tokens: 120,
        },
      }),
      { status: 200 }
    );
  }) as typeof fetch;

  const res = await runOpenAiReview({
    authHeaders: { authorization: "Bearer test" },
    model: "gpt-6.3-astra",
    reasoningEffort: "high",
    systemPrompt: "sys",
    userPrompt: "usr",
    workspaceRoot: process.cwd(),
    maxToolTurns: 3,
    fetchImpl: fakeFetch,
  });

  assert.equal(res.provider, "openai");
  assert.equal(res.model, "gpt-6.3-astra");
  assert.equal(res.toolTurnsUsed, 1);
  assert.equal(res.review.verdict, "approve");
  assert.equal(requests[1]?.previous_response_id, "resp_turn1");
});

test("mergeCrossReviewResults deduplicates overlapping findings and marks consensus", () => {
  const opusRun: ProviderRunResult = {
    provider: "anthropic",
    model: "claude-opus-5-6",
    review: {
      summary: "認証境界の検証漏れを確認しました。",
      verdict: "request_changes",
      walkthrough: [{ path: "src/auth.ts", summary: "トークン検証の追加" }],
      findings: [
        {
          path: "src/auth.ts",
          line: 42,
          severity: "critical",
          title: "Org ID スコープ検証が欠落している",
          body: "別テナントのトークンで参照可能です。",
          suggestion: "if (user.orgId !== req.orgId) throw new ForbiddenError();",
        },
      ],
    },
    usage: { inputTokens: 2000, cachedInputTokens: 500, outputTokens: 300, estimatedCostUsd: 0.012 },
    toolTurnsUsed: 1,
  };

  const astraRun: ProviderRunResult = {
    provider: "openai",
    model: "gpt-6.3-astra",
    reasoningEffort: "high",
    review: {
      summary: "テナント境界と非同期エラー処理に指摘があります。",
      verdict: "comment",
      walkthrough: [
        { path: "src/auth.ts", summary: "認証チェック" },
        { path: "src/worker.ts", summary: "ワーカー処理" },
      ],
      findings: [
        {
          path: "src/auth.ts",
          line: 43,
          severity: "major",
          title: "テナントID比較漏れ",
          body: "req.orgId との一致確認が必要です。",
        },
        {
          path: "src/worker.ts",
          line: 88,
          severity: "major",
          title: "例外時のロック解放漏れ",
          body: "finally ブロックで release() を呼んでください。",
        },
      ],
    },
    usage: { inputTokens: 1800, cachedInputTokens: 400, outputTokens: 250, estimatedCostUsd: 0.009 },
    toolTurnsUsed: 1,
  };

  const merged = mergeCrossReviewResults(opusRun, astraRun);
  assert.deepEqual(merged.secondaryModels, ["gpt-6.3-astra"]);
  assert.equal(merged.review.findings.length, 2);
  assert.ok(merged.review.findings[0]!.title.includes("🤝 [両モデル一致: Opus 5.6 + GPT-6.3 Astra]"));
  assert.equal(merged.review.findings[0]!.severity, "critical");
  assert.ok(merged.review.findings[1]!.title.startsWith("[GPT-6.3 Astra]"));
  assert.equal(merged.review.walkthrough.length, 2);
  assert.equal(merged.usage.inputTokens, 3800);
});
