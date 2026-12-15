import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAuthHeaderForToken,
  hasAnthropicAuthConfigured,
  parseAnthropicAuthFromEnv,
  resolveAnthropicAuth,
} from "../src/providers/anthropic-auth.ts";

test("buildAuthHeaderForToken uses x-api-key for static keys and Bearer for OAuth tokens", () => {
  assert.deepEqual(buildAuthHeaderForToken("sk-ant-api03-test"), {
    "x-api-key": "sk-ant-api03-test",
  });
  assert.deepEqual(buildAuthHeaderForToken("sk-ant-oat01-shortlived"), {
    authorization: "Bearer sk-ant-oat01-shortlived",
  });
});

test("parseAnthropicAuthFromEnv detects WIF configuration without static key", () => {
  const cfg = parseAnthropicAuthFromEnv({
    ANTHROPIC_ORGANIZATION_ID: "11111111-2222-3333-4444-555555555555",
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_abc123",
    ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_xyz789",
  });
  assert.equal(hasAnthropicAuthConfigured(cfg), true);
  assert.equal(cfg.apiKey, undefined);
  assert.equal(cfg.wif?.organizationId, "11111111-2222-3333-4444-555555555555");
  assert.equal(cfg.wif?.federationRuleId, "fdrl_abc123");
  assert.equal(cfg.wif?.serviceAccountId, "svac_xyz789");
  assert.equal(cfg.wif?.audience, "https://api.anthropic.com");
});

test("resolveAnthropicAuth exchanges GitHub OIDC JWT for short-lived Anthropic token", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];

  const mockFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });

    if (url.startsWith("https://oidc.github.test/token")) {
      return new Response(JSON.stringify({ value: "eyJhbGciOiJSUzI1NiJ9.mock.jwt" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (url === "https://api.anthropic.com/v1/oauth/token") {
      return new Response(
        JSON.stringify({
          access_token: "sk-ant-oat01-minted-token",
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }

    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  const cfg = parseAnthropicAuthFromEnv({
    ANTHROPIC_ORGANIZATION_ID: "org-uuid-1234",
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_rule_01",
    ANTHROPIC_SERVICE_ACCOUNT_ID: "svac_sa_01",
  });

  const resolved = await resolveAnthropicAuth(
    cfg,
    {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.github.test/token?foo=1",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "gh-oidc-req-token",
    },
    mockFetch
  );

  assert.equal(resolved.mode, "wif");
  assert.deepEqual(resolved.headers, { authorization: "Bearer sk-ant-oat01-minted-token" });
  assert.equal(calls.length, 2);
  assert.equal(
    calls[0]?.url,
    "https://oidc.github.test/token?foo=1&audience=https%3A%2F%2Fapi.anthropic.com"
  );

  const exchangeBody = JSON.parse(String(calls[1]?.init?.body ?? "{}")) as Record<string, string>;
  assert.deepEqual(exchangeBody, {
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: "eyJhbGciOiJSUzI1NiJ9.mock.jwt",
    organization_id: "org-uuid-1234",
    federation_rule_id: "fdrl_rule_01",
    service_account_id: "svac_sa_01",
  });
});

test("resolveAnthropicAuth throws clear error if id-token: write permission is missing", async () => {
  const cfg = parseAnthropicAuthFromEnv({
    ANTHROPIC_ORGANIZATION_ID: "org-uuid-1234",
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_rule_01",
  });

  await assert.rejects(
    () => resolveAnthropicAuth(cfg, {}),
    /permissions: id-token: write/
  );
});
