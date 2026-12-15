import { ApiError } from "./anthropic.ts";

export interface AnthropicWifConfig {
  organizationId: string;
  federationRuleId: string;
  serviceAccountId?: string;
  workspaceId?: string;
  audience?: string;
}

export interface AnthropicAuthConfig {
  apiKey?: string;
  wif?: AnthropicWifConfig;
}

export interface ResolvedAnthropicAuth {
  mode: "api-key" | "wif";
  headers: Record<string, string>;
}

const DEFAULT_ANTHROPIC_OIDC_AUDIENCE = "https://api.anthropic.com";

export function parseAnthropicAuthFromEnv(env: NodeJS.ProcessEnv = process.env): AnthropicAuthConfig {
  const apiKey = (env.ANTHROPIC_API_KEY || "").trim() || undefined;
  const organizationId = (env.ANTHROPIC_ORGANIZATION_ID || "").trim();
  const federationRuleId = (env.ANTHROPIC_FEDERATION_RULE_ID || "").trim();
  const serviceAccountId = (env.ANTHROPIC_SERVICE_ACCOUNT_ID || "").trim() || undefined;
  const workspaceId = (env.ANTHROPIC_WORKSPACE_ID || "").trim() || undefined;
  const audience = (env.ANTHROPIC_OIDC_AUDIENCE || "").trim() || DEFAULT_ANTHROPIC_OIDC_AUDIENCE;

  const wif =
    organizationId && federationRuleId
      ? { organizationId, federationRuleId, serviceAccountId, workspaceId, audience }
      : undefined;

  return { apiKey, wif };
}

export function hasAnthropicAuthConfigured(cfg: AnthropicAuthConfig): boolean {
  return Boolean(cfg.apiKey || cfg.wif);
}

export function buildAuthHeaderForToken(token: string): Record<string, string> {
  if (token.startsWith("sk-ant-oat01-")) {
    return { authorization: `Bearer ${token}` };
  }
  return { "x-api-key": token };
}

export async function fetchGitHubOidcJwt(params: {
  requestUrl: string;
  requestToken: string;
  audience: string;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const { requestUrl, requestToken, audience, fetchImpl = fetch } = params;
  const sep = requestUrl.includes("?") ? "&" : "?";
  const url = `${requestUrl}${sep}audience=${encodeURIComponent(audience)}`;

  const res = await fetchImpl(url, {
    method: "GET",
    headers: {
      authorization: `Bearer ${requestToken}`,
      accept: "application/json; api-version=2.0",
    },
  });

  if (!res.ok) {
    const text = await res.text();
    throw new ApiError(
      res.status,
      `Failed to request GitHub Actions OIDC JWT (HTTP ${res.status}): ${text.slice(0, 400)}`
    );
  }

  const data = (await res.json()) as { value?: string };
  if (!data.value) {
    throw new Error("GitHub Actions OIDC endpoint returned an empty JWT value.");
  }
  return data.value;
}

export async function exchangeAnthropicWifToken(params: {
  jwt: string;
  wif: AnthropicWifConfig;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const { jwt, wif, fetchImpl = fetch } = params;

  const payload: Record<string, string> = {
    grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
    assertion: jwt,
    organization_id: wif.organizationId,
    federation_rule_id: wif.federationRuleId,
  };
  if (wif.serviceAccountId) {
    payload.service_account_id = wif.serviceAccountId;
  }
  if (wif.workspaceId) {
    payload.workspace_id = wif.workspaceId;
  }

  const res = await fetchImpl("https://api.anthropic.com/v1/oauth/token", {
    method: "POST",
    headers: {
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new ApiError(
      res.status,
      `Anthropic WIF token exchange failed (HTTP ${res.status}): ${text.slice(0, 500)}`
    );
  }

  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error("Anthropic WIF token exchange returned an empty access_token.");
  }
  return data.access_token;
}

/**
 * Resolve Anthropic auth headers. Static API key takes precedence when explicitly supplied;
 * otherwise exchanges GitHub Actions OIDC JWT via Anthropic Workload Identity Federation (WIF).
 */
export async function resolveAnthropicAuth(
  cfg: AnthropicAuthConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<ResolvedAnthropicAuth> {
  if (cfg.apiKey) {
    return {
      mode: "api-key",
      headers: buildAuthHeaderForToken(cfg.apiKey),
    };
  }

  if (!cfg.wif) {
    throw new Error(
      "Anthropic authentication is not configured (set ANTHROPIC_ORGANIZATION_ID + ANTHROPIC_FEDERATION_RULE_ID for WIF, or ANTHROPIC_API_KEY)."
    );
  }

  const requestUrl = (env.ACTIONS_ID_TOKEN_REQUEST_URL || "").trim();
  const requestToken = (env.ACTIONS_ID_TOKEN_REQUEST_TOKEN || "").trim();
  if (!requestUrl || !requestToken) {
    throw new Error(
      "GitHub Actions OIDC environment variables (ACTIONS_ID_TOKEN_REQUEST_URL / ACTIONS_ID_TOKEN_REQUEST_TOKEN) are missing. Ensure the workflow grants `permissions: id-token: write`."
    );
  }

  const jwt = await fetchGitHubOidcJwt({
    requestUrl,
    requestToken,
    audience: cfg.wif.audience || DEFAULT_ANTHROPIC_OIDC_AUDIENCE,
    fetchImpl,
  });

  const accessToken = await exchangeAnthropicWifToken({
    jwt,
    wif: cfg.wif,
    fetchImpl,
  });

  // Mask minted short-lived token in GitHub Actions logs as defense-in-depth
  if (env.GITHUB_ACTIONS === "true") {
    console.log(`::add-mask::${accessToken}`);
  }

  return {
    mode: "wif",
    headers: { authorization: `Bearer ${accessToken}` },
  };
}
