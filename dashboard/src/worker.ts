import {
  decryptSecretAtRest,
  decryptSessionCookie,
  encryptSecretAtRest,
  encryptSessionCookie,
  generateRandomState,
  type SessionData,
} from "./crypto.ts";
import {
  GitHubApiError,
  OrgMembershipError,
  fetchLatestEngineSha,
  inspectSingleRepo,
  listOrgPeople,
  listOrgRepos,
  mergeInstallPr,
  provisionRepoInstallPr,
  rethrowIfAuthFailure,
  runWithConcurrency,
  upsertRepoSecret,
  upsertRepoVariable,
  verifyOrgMember,
} from "./github-api.ts";

export interface Env {
  ASSETS: { fetch(request: Request): Promise<Response> };
  CONFIG_KV?: {
    get(key: string): Promise<string | null>;
    put(key: string, value: string): Promise<void>;
  };
  ALLOWED_GITHUB_ORG: string;
  ACTION_REPO: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  SESSION_SECRET?: string;
  DEFAULT_GEMINI_API_KEY?: string;
  DEFAULT_ANTHROPIC_ORG_ID?: string;
  DEFAULT_ANTHROPIC_FEDERATION_RULE_ID?: string;
  DEFAULT_ANTHROPIC_SERVICE_ACCOUNT_ID?: string;
  DEFAULT_ANTHROPIC_WORKSPACE_ID?: string;
  DEFAULT_OPENAI_IDENTITY_PROVIDER_ID?: string;
  DEFAULT_OPENAI_SERVICE_ACCOUNT_ID?: string;
  DEFAULT_OPENAI_ORG_ID?: string;
  DEFAULT_OPENAI_PROJECT_ID?: string;
  // Honored ONLY when hostname is localhost / 127.0.0.1 for local dev testing
  LOCAL_DEV_GH_TOKEN?: string;
}

const SESSION_COOKIE = "tamat_ai_review_sess";
const OAUTH_STATE_COOKIE = "tamat_oauth_state";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const REQUIRED_SESSION_VERSION = 2; // v2 enforces `repo workflow read:org` OAuth scopes
const KV_GEMINI_KEY = "gemini_api_key_v1";

async function resolveStoredGeminiApiKey(env: Env): Promise<string | undefined> {
  const fromEnv = (env.DEFAULT_GEMINI_API_KEY || "").trim();
  if (fromEnv) return fromEnv;
  if (!env.CONFIG_KV || !env.SESSION_SECRET) return undefined;
  const rawEnc = await env.CONFIG_KV.get(KV_GEMINI_KEY);
  if (!rawEnc) return undefined;
  const dec = await decryptSecretAtRest(rawEnc, env.SESSION_SECRET);
  return dec?.trim() || undefined;
}

function maskSecretSuffix(secret: string | undefined): string | null {
  if (!secret || secret.length < 6) return null;
  return `...${secret.slice(-4)}`;
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...(extraHeaders ?? {}),
    },
  });
}

function parseCookies(cookieHeader: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = v;
  }
  return out;
}

function isLocalhostUrl(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

function buildCookieHeader(
  name: string,
  value: string,
  maxAgeSec: number,
  secure: boolean
): string {
  const parts = [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

type AuthResult =
  | { sess: SessionData; reason?: undefined }
  | { sess: null; reason: "missing" | "invalid" };

async function authenticateRequest(request: Request, env: Env, url: URL): Promise<AuthResult> {
  if (isLocalhostUrl(url) && env.LOCAL_DEV_GH_TOKEN) {
    try {
      const member = await verifyOrgMember(env.LOCAL_DEV_GH_TOKEN, env.ALLOWED_GITHUB_ORG);
      return {
        sess: {
          token: env.LOCAL_DEV_GH_TOKEN,
          login: member.login,
          name: member.name,
          avatarUrl: member.avatarUrl,
          role: member.role,
          exp: Date.now() + SESSION_TTL_MS,
        },
      };
    } catch (err) {
      // Only a rejected token / non-member means "not signed in"; outages must surface as retryable.
      if (err instanceof OrgMembershipError) return { sess: null, reason: "invalid" };
      rethrowIfAuthFailure(err);
      throw err;
    }
  }

  if (!env.SESSION_SECRET) return { sess: null, reason: "missing" };
  const cookies = parseCookies(request.headers.get("cookie"));
  const raw = cookies[SESSION_COOKIE];
  if (!raw) return { sess: null, reason: "missing" };
  const sess = await decryptSessionCookie(raw, env.SESSION_SECRET);
  if (!sess || sess.v !== REQUIRED_SESSION_VERSION) return { sess: null, reason: "invalid" };
  return { sess };
}

/** Machine-readable codes the frontend branches on (never parse human text). */
export type ApiErrorCode =
  | "session_missing"
  | "session_invalid"
  | "github_token_invalid"
  | "github_forbidden"
  | "github_rate_limited"
  | "github_unavailable"
  | "github_not_found"
  | "github_error"
  | "csrf_missing"
  | "not_found"
  | "internal_error";

function clearSessionCookieHeader(secure: boolean): string {
  return buildCookieHeader(SESSION_COOKIE, "", 0, secure);
}

/**
 * 401 that tells the client "your sign-in is gone, send the user to /auth/login".
 * Always clears the session cookie so a stale/revoked token can never be replayed.
 */
function reauthResponse(code: ApiErrorCode, message: string, secure: boolean): Response {
  return jsonResponse(
    { error: message, code, reauth: true, retryable: false, loginUrl: "/auth/login" },
    401,
    { "set-cookie": clearSessionCookieHeader(secure) }
  );
}

export function errorToResponse(err: unknown, secure: boolean): Response {
  if (err instanceof GitHubApiError) {
    switch (err.kind) {
      case "auth":
        return reauthResponse(
          "github_token_invalid",
          "GitHub の認証が無効になりました（トークン失効または取り消し）。再ログインしてください。",
          secure
        );
      case "rate_limited": {
        const retryAfter = err.retryAfterSec ?? 60;
        return jsonResponse(
          {
            error: "GitHub API のレート制限に達しました。しばらく待ってから再試行してください。",
            code: "github_rate_limited",
            retryable: true,
            retryAfter,
          },
          429,
          { "retry-after": String(retryAfter) }
        );
      }
      case "forbidden":
        return jsonResponse(
          { error: err.message, code: "github_forbidden", retryable: false },
          403
        );
      case "unavailable":
        return jsonResponse(
          {
            error: "GitHub に一時的に接続できません。時間をおいて再試行してください。",
            code: "github_unavailable",
            retryable: true,
          },
          502
        );
      case "not_found":
        return jsonResponse({ error: err.message, code: "github_not_found", retryable: false }, 404);
      default: {
        // Never forward an upstream 401 here; auth was handled above.
        const status = err.status >= 400 && err.status < 600 && err.status !== 401 ? err.status : 500;
        return jsonResponse(
          { error: err.message, code: "github_error", retryable: status >= 500 },
          status
        );
      }
    }
  }
  return jsonResponse(
    { error: (err as Error)?.message || "Internal error", code: "internal_error", retryable: true },
    500
  );
}

type CallbackErrorCode =
  | "access_denied"
  | "state_mismatch"
  | "oauth_exchange_failed"
  | "token_invalid"
  | "not_member"
  | "membership_pending"
  | "github_forbidden"
  | "github_unavailable";

function callbackErrorRedirect(code: CallbackErrorCode, secure: boolean): Response {
  const headers = new Headers({ location: `/?auth_error=${code}` });
  headers.append("set-cookie", buildCookieHeader(OAUTH_STATE_COOKIE, "", 0, secure));
  headers.append("set-cookie", clearSessionCookieHeader(secure));
  return new Response(null, { status: 302, headers });
}

/** Maps a verifyOrgMember() failure during OAuth callback to a precise reason (not always "not a member"). */
export function classifyCallbackError(err: unknown): CallbackErrorCode {
  if (err instanceof OrgMembershipError) {
    return err.reason === "pending" ? "membership_pending" : "not_member";
  }
  if (err instanceof GitHubApiError) {
    if (err.kind === "auth") return "token_invalid";
    if (err.kind === "forbidden") return "github_forbidden";
    return "github_unavailable"; // rate limit, 5xx, network
  }
  return "github_unavailable";
}

function verifyCsrfHeader(request: Request): boolean {
  return request.headers.get("x-requested-with") === "tamat-dashboard";
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const secureCookie = !isLocalhostUrl(url);
    const org = env.ALLOWED_GITHUB_ORG || "TamaT-LLC";
    const actionRepo = env.ACTION_REPO || "TamaT-LLC/ai-code-review";

    try {
      // --- OAuth Routes ---
      if (url.pathname === "/auth/login" && request.method === "GET") {
        if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.SESSION_SECRET) {
          return jsonResponse(
            {
              error:
                "OAuth secrets (GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET / SESSION_SECRET) are not configured on this Worker yet.",
            },
            500
          );
        }
        const state = generateRandomState();
        const redirectUri = `${url.origin}/auth/callback`;
        const authorizeUrl = new URL("https://github.com/login/oauth/authorize");
        authorizeUrl.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
        authorizeUrl.searchParams.set("redirect_uri", redirectUri);
        authorizeUrl.searchParams.set("scope", "repo workflow read:org");
        authorizeUrl.searchParams.set("state", state);

        return new Response(null, {
          status: 302,
          headers: {
            location: authorizeUrl.toString(),
            "set-cookie": buildCookieHeader(OAUTH_STATE_COOKIE, state, 600, secureCookie),
          },
        });
      }

      if (url.pathname === "/auth/callback" && request.method === "GET") {
        if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.SESSION_SECRET) {
          return new Response("OAuth secrets not configured.", { status: 500 });
        }
        const code = url.searchParams.get("code") || "";
        const state = url.searchParams.get("state") || "";
        const cookies = parseCookies(request.headers.get("cookie"));

        if (url.searchParams.get("error") === "access_denied") {
          return callbackErrorRedirect("access_denied", secureCookie);
        }
        if (!code || !state || cookies[OAUTH_STATE_COOKIE] !== state) {
          return callbackErrorRedirect("state_mismatch", secureCookie);
        }

        let tokenJson: { access_token?: string; error?: string };
        try {
          const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
            method: "POST",
            headers: {
              accept: "application/json",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              client_id: env.GITHUB_CLIENT_ID,
              client_secret: env.GITHUB_CLIENT_SECRET,
              code,
            }),
          });
          if (tokenRes.status >= 500 || tokenRes.status === 429) {
            return callbackErrorRedirect("github_unavailable", secureCookie);
          }
          tokenJson = (await tokenRes.json()) as { access_token?: string; error?: string };
        } catch {
          return callbackErrorRedirect("github_unavailable", secureCookie);
        }
        if (!tokenJson.access_token) {
          return callbackErrorRedirect("oauth_exchange_failed", secureCookie);
        }

        let member: { login: string; name: string; avatarUrl: string; role: string };
        try {
          member = await verifyOrgMember(tokenJson.access_token, org);
        } catch (err) {
          return callbackErrorRedirect(classifyCallbackError(err), secureCookie);
        }

        const sessionPayload: SessionData = {
          v: REQUIRED_SESSION_VERSION,
          token: tokenJson.access_token,
          login: member.login,
          name: member.name,
          avatarUrl: member.avatarUrl,
          role: member.role,
          exp: Date.now() + SESSION_TTL_MS,
        };
        const sealedCookie = await encryptSessionCookie(sessionPayload, env.SESSION_SECRET);

        const headers = new Headers({ location: "/" });
        headers.append(
          "set-cookie",
          buildCookieHeader(SESSION_COOKIE, sealedCookie, SESSION_TTL_MS / 1000, secureCookie)
        );
        headers.append("set-cookie", buildCookieHeader(OAUTH_STATE_COOKIE, "", 0, secureCookie));
        return new Response(null, { status: 302, headers });
      }

      if (url.pathname === "/auth/logout" && request.method === "POST") {
        return jsonResponse({ ok: true }, 200, { "set-cookie": clearSessionCookieHeader(secureCookie) });
      }

      // --- API Routes ---
      if (url.pathname === "/api/me" && request.method === "GET") {
        const { sess, reason } = await authenticateRequest(request, env, url);
        if (!sess) {
          return jsonResponse(
            {
              authenticated: false,
              org,
              reason: reason === "invalid" ? "session_invalid" : "session_missing",
              oauthConfigured: Boolean(
                env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET && env.SESSION_SECRET
              ),
            },
            200,
            reason === "invalid" ? { "set-cookie": clearSessionCookieHeader(secureCookie) } : undefined
          );
        }
        return jsonResponse({
          authenticated: true,
          org,
          user: {
            login: sess.login,
            name: sess.name,
            avatarUrl: sess.avatarUrl,
            role: sess.role,
          },
        });
      }

      if (url.pathname.startsWith("/api/")) {
        const { sess, reason } = await authenticateRequest(request, env, url);
        if (!sess) {
          return reason === "invalid"
            ? reauthResponse(
                "session_invalid",
                "セッションの有効期限が切れたか無効です。再ログインしてください。",
                secureCookie
              )
            : reauthResponse("session_missing", "ログインが必要です。", secureCookie);
        }
        if (request.method !== "GET" && !verifyCsrfHeader(request)) {
          return jsonResponse({ error: "Missing CSRF header", code: "csrf_missing", retryable: false }, 403);
        }

        if (url.pathname === "/api/bootstrap" && request.method === "GET") {
          const [latestSha, repos, people, storedGeminiKey] = await Promise.all([
            fetchLatestEngineSha(sess.token, actionRepo),
            listOrgRepos(sess.token, org),
            listOrgPeople(sess.token, org),
            resolveStoredGeminiApiKey(env),
          ]);

          return jsonResponse({
            org,
            actionRepo,
            latestEngineSha: latestSha,
            user: {
              login: sess.login,
              name: sess.name,
              avatarUrl: sess.avatarUrl,
              role: sess.role,
            },
            serverDefaults: {
              hasAnthropicWifDefaults: Boolean(
                env.DEFAULT_ANTHROPIC_ORG_ID && env.DEFAULT_ANTHROPIC_FEDERATION_RULE_ID
              ),
              hasOpenAiWifDefaults: Boolean(
                env.DEFAULT_OPENAI_IDENTITY_PROVIDER_ID && env.DEFAULT_OPENAI_SERVICE_ACCOUNT_ID
              ),
              hasDefaultGeminiKey: Boolean(storedGeminiKey),
              geminiKeyMask: maskSecretSuffix(storedGeminiKey),
            },
            people,
            repos,
          });
        }

        // POST /api/settings/gemini-key (Save encrypted default Gemini key to KV & bulk-distribute to repos)
        if (url.pathname === "/api/settings/gemini-key" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as {
            geminiApiKey?: string;
            repos?: string[];
          };
          const incomingKey = (body.geminiApiKey ?? "").trim();

          if (incomingKey) {
            if (!env.CONFIG_KV || !env.SESSION_SECRET) {
              return jsonResponse(
                { error: "CONFIG_KV or SESSION_SECRET is not configured on Worker." },
                500
              );
            }
            const encrypted = await encryptSecretAtRest(incomingKey, env.SESSION_SECRET);
            await env.CONFIG_KV.put(KV_GEMINI_KEY, encrypted);
          }

          const activeKey = incomingKey || (await resolveStoredGeminiApiKey(env));
          if (!activeKey) {
            return jsonResponse({ error: "Gemini API キーを入力してください。" }, 400);
          }

          const targetRepos = Array.isArray(body.repos) ? body.repos.slice(0, 100) : [];
          const results = await runWithConcurrency(targetRepos, 6, async (repoName) => {
            try {
              await upsertRepoSecret(sess.token, org, repoName, "GEMINI_API_KEY", activeKey);
              return { repo: repoName, ok: true };
            } catch (err) {
              rethrowIfAuthFailure(err);
              return { repo: repoName, ok: false, error: (err as Error).message };
            }
          });

          return jsonResponse({
            saved: true,
            geminiKeyMask: maskSecretSuffix(activeKey),
            results,
          });
        }

        if (url.pathname === "/api/repos/inspect" && request.method === "POST") {
          const body = (await request.json()) as { repos?: string[]; latestSha?: string };
          const repoNames = Array.isArray(body.repos) ? body.repos.slice(0, 40) : [];
          const latestSha = body.latestSha || (await fetchLatestEngineSha(sess.token, actionRepo));

          const statuses = await runWithConcurrency(repoNames, 6, (repoName) =>
            inspectSingleRepo({
              token: sess.token,
              owner: org,
              repo: repoName,
              actionRepo,
              latestSha,
            })
          );

          return jsonResponse({ statuses });
        }

        // POST /api/repos/:repo/install
        const installMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/install$/);
        if (installMatch?.[1] && request.method === "POST") {
          const repoName = decodeURIComponent(installMatch[1]);
          const body = (await request.json().catch(() => ({}))) as {
            allowedAuthors?: string;
            customGeminiApiKey?: string;
            preferDirectCommit?: boolean;
          };
          const latestSha = await fetchLatestEngineSha(sess.token, actionRepo);

          const storedGeminiKey = await resolveStoredGeminiApiKey(env);
          const res = await provisionRepoInstallPr({
            token: sess.token,
            owner: org,
            repo: repoName,
            actionRepo,
            latestSha,
            allowedAuthors: body.allowedAuthors ?? "*",
            defaults: {
              anthropicOrgId: env.DEFAULT_ANTHROPIC_ORG_ID,
              anthropicFederationRuleId: env.DEFAULT_ANTHROPIC_FEDERATION_RULE_ID,
              anthropicServiceAccountId: env.DEFAULT_ANTHROPIC_SERVICE_ACCOUNT_ID,
              anthropicWorkspaceId: env.DEFAULT_ANTHROPIC_WORKSPACE_ID,
              openAiIdentityProviderId: env.DEFAULT_OPENAI_IDENTITY_PROVIDER_ID,
              openAiServiceAccountId: env.DEFAULT_OPENAI_SERVICE_ACCOUNT_ID,
              openAiOrgId: env.DEFAULT_OPENAI_ORG_ID,
              openAiProjectId: env.DEFAULT_OPENAI_PROJECT_ID,
              geminiApiKey: storedGeminiKey,
            },
            customGeminiApiKey: body.customGeminiApiKey,
            preferDirectCommit: body.preferDirectCommit ?? true,
          });

          const status = await inspectSingleRepo({
            token: sess.token,
            owner: org,
            repo: repoName,
            actionRepo,
            latestSha,
          });

          return jsonResponse({ ...res, status });
        }

        // POST /api/repos/bulk-merge
        if (url.pathname === "/api/repos/bulk-merge" && request.method === "POST") {
          const body = (await request.json().catch(() => ({}))) as {
            targets?: Array<{ repo: string; prNumber: number }>;
          };
          const targets = Array.isArray(body.targets) ? body.targets.slice(0, 60) : [];
          const latestSha = await fetchLatestEngineSha(sess.token, actionRepo);

          const results = await runWithConcurrency(targets, 4, async (item) => {
            try {
              await mergeInstallPr({
                token: sess.token,
                owner: org,
                repo: item.repo,
                prNumber: Number(item.prNumber),
              });
              const status = await inspectSingleRepo({
                token: sess.token,
                owner: org,
                repo: item.repo,
                actionRepo,
                latestSha,
              });
              return { repo: item.repo, ok: true, status };
            } catch (err) {
              rethrowIfAuthFailure(err);
              return { repo: item.repo, ok: false, error: (err as Error).message };
            }
          });

          return jsonResponse({ results });
        }

        // POST /api/repos/:repo/merge-pr
        const mergeMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/merge-pr$/);
        if (mergeMatch?.[1] && request.method === "POST") {
          const repoName = decodeURIComponent(mergeMatch[1]);
          const body = (await request.json()) as { prNumber: number };
          await mergeInstallPr({
            token: sess.token,
            owner: org,
            repo: repoName,
            prNumber: Number(body.prNumber),
          });
          const latestSha = await fetchLatestEngineSha(sess.token, actionRepo);
          const status = await inspectSingleRepo({
            token: sess.token,
            owner: org,
            repo: repoName,
            actionRepo,
            latestSha,
          });
          return jsonResponse({ ok: true, status });
        }

        // POST /api/repos/:repo/toggle
        const toggleMatch = url.pathname.match(/^\/api\/repos\/([^/]+)\/toggle$/);
        if (toggleMatch?.[1] && request.method === "POST") {
          const repoName = decodeURIComponent(toggleMatch[1]);
          const body = (await request.json()) as { enabled: boolean };
          await upsertRepoVariable(
            sess.token,
            org,
            repoName,
            "AI_REVIEW_ENABLED",
            body.enabled ? "true" : "false"
          );
          return jsonResponse({ ok: true, repo: repoName, enabled: Boolean(body.enabled) });
        }

        // POST /api/authors/sync
        if (url.pathname === "/api/authors/sync" && request.method === "POST") {
          const body = (await request.json()) as {
            allowedAuthors: string;
            repos: string[];
          };
          const value = (body.allowedAuthors ?? "").trim() || "*";
          const targetRepos = Array.isArray(body.repos) ? body.repos.slice(0, 100) : [];

          const results = await runWithConcurrency(targetRepos, 8, async (repoName) => {
            try {
              await upsertRepoVariable(
                sess.token,
                org,
                repoName,
                "AI_REVIEW_ALLOWED_AUTHORS",
                value
              );
              return { repo: repoName, ok: true };
            } catch (err) {
              rethrowIfAuthFailure(err);
              return { repo: repoName, ok: false, error: (err as Error).message };
            }
          });

          return jsonResponse({ allowedAuthors: value, results });
        }

        return jsonResponse({ error: "Not Found", code: "not_found", retryable: false }, 404);
      }

      // Delegate everything else to Cloudflare Static Assets (`dashboard/public`)
      return env.ASSETS.fetch(request);
    } catch (err) {
      return errorToResponse(err, secureCookie);
    }
  },
};
