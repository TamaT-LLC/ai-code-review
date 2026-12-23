import { ApiError } from "./anthropic.ts";
import { fetchGitHubOidcJwt } from "./anthropic-auth.ts";

export interface OpenAiWifConfig {
  identityProviderId: string;
  serviceAccountId: string;
  organizationId?: string;
  projectId?: string;
  audience?: string;
}

export interface OpenAiAuthConfig {
  apiKey?: string;
  organizationId?: string;
  projectId?: string;
  wif?: OpenAiWifConfig;
}

export interface ResolvedOpenAiAuth {
  mode: "api-key" | "wif";
  headers: Record<string, string>;
}

const DEFAULT_OPENAI_OIDC_AUDIENCE = "https://api.openai.com/v1";

export function parseOpenAiAuthFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAiAuthConfig {
  const apiKey = (env.OPENAI_API_KEY || "").trim() || undefined;
  const identityProviderId = (env.OPENAI_IDENTITY_PROVIDER_ID || "").trim();
  const serviceAccountId = (env.OPENAI_SERVICE_ACCOUNT_ID || "").trim();
  const organizationId = (env.OPENAI_ORGANIZATION_ID || "").trim() || undefined;
  const projectId = (env.OPENAI_PROJECT_ID || "").trim() || undefined;
  const audience = (env.OPENAI_OIDC_AUDIENCE || "").trim() || DEFAULT_OPENAI_OIDC_AUDIENCE;

  const wif =
    identityProviderId && serviceAccountId
      ? {
          identityProviderId,
          serviceAccountId,
          organizationId,
          projectId,
          audience,
        }
      : undefined;

  return { apiKey, organizationId, projectId, wif };
}

export function hasOpenAiAuthConfigured(cfg: OpenAiAuthConfig): boolean {
  return Boolean(cfg.apiKey || cfg.wif);
}

export async function exchangeOpenAiWifToken(params: {
  jwt: string;
  wif: OpenAiWifConfig;
  fetchImpl?: typeof fetch;
}): Promise<string> {
  const { jwt, wif, fetchImpl = fetch } = params;

  const payload: Record<string, string> = {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    subject_token: jwt,
    identity_provider_id: wif.identityProviderId,
    service_account_id: wif.serviceAccountId,
  };

  const res = await fetchImpl("https://auth.openai.com/oauth/token", {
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
      `OpenAI WIF token exchange failed (HTTP ${res.status}): ${text.slice(0, 500)}`
    );
  }

  const data = (await res.json()) as { access_token?: string };
  if (!data.access_token) {
    throw new Error("OpenAI WIF token exchange returned an empty access_token.");
  }
  return data.access_token;
}

/**
 * Resolve OpenAI auth headers. Static API key takes precedence when explicitly supplied;
 * otherwise exchanges GitHub Actions OIDC JWT via OpenAI Workload Identity Federation (WIF).
 */
export async function resolveOpenAiAuth(
  cfg: OpenAiAuthConfig,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch
): Promise<ResolvedOpenAiAuth> {
  const scopeHeaders: Record<string, string> = {};
  if (cfg.organizationId) {
    scopeHeaders["OpenAI-Organization"] = cfg.organizationId;
  }
  if (cfg.projectId) {
    scopeHeaders["OpenAI-Project"] = cfg.projectId;
  }

  if (cfg.apiKey) {
    return {
      mode: "api-key",
      headers: {
        authorization: `Bearer ${cfg.apiKey}`,
        ...scopeHeaders,
      },
    };
  }

  if (!cfg.wif) {
    throw new Error(
      "OpenAI authentication is not configured (set OPENAI_IDENTITY_PROVIDER_ID + OPENAI_SERVICE_ACCOUNT_ID for WIF, or OPENAI_API_KEY)."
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
    audience: cfg.wif.audience || DEFAULT_OPENAI_OIDC_AUDIENCE,
    fetchImpl,
  });

  const accessToken = await exchangeOpenAiWifToken({
    jwt,
    wif: cfg.wif,
    fetchImpl,
  });

  if (env.GITHUB_ACTIONS === "true") {
    console.log(`::add-mask::${accessToken}`);
  }

  return {
    mode: "wif",
    headers: {
      authorization: `Bearer ${accessToken}`,
      ...scopeHeaders,
    },
  };
}
