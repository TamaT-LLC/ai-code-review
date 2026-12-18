/**
 * Auth regression tests: Worker + github-api against an in-process GitHub mock.
 * No network, no real OAuth app, no real secrets.
 *
 * Run: pnpm test:auth   (also included in `pnpm test`)
 */
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import worker from "../src/worker.ts";
import { encryptSessionCookie } from "../src/crypto.ts";
import {
  createMockEnv,
  createMockGitHubFetch,
  createScenario,
  type MockScenario,
} from "../scripts/mock-server.ts";

const ORIGIN = "http://127.0.0.1:8788";
const SESSION_COOKIE = "tamat_ai_review_sess";

let scenario: MockScenario;
let env: ReturnType<typeof createMockEnv>;

beforeEach(() => {
  scenario = createScenario("default");
  env = createMockEnv();
  globalThis.fetch = createMockGitHubFetch(scenario, () => ORIGIN) as typeof fetch;
});

function call(
  path: string,
  opts: { cookie?: string; method?: string; body?: unknown; csrf?: boolean } = {}
): Promise<Response> {
  const method = opts.method ?? "GET";
  const headers = new Headers();
  if (opts.cookie) headers.set("cookie", opts.cookie);
  if (opts.csrf ?? method !== "GET") headers.set("x-requested-with", "tamat-dashboard");
  if (opts.body !== undefined) headers.set("content-type", "application/json");
  return worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    }),
    env
  );
}

function cookieValue(res: Response, name: string): string | null {
  for (const c of res.headers.getSetCookie()) {
    if (c.startsWith(`${name}=`)) return c.slice(name.length + 1).split(";")[0] ?? "";
  }
  return null;
}

function clearsSessionCookie(res: Response): boolean {
  return res.headers
    .getSetCookie()
    .some((c) => c.startsWith(`${SESSION_COOKIE}=;`) && /Max-Age=0/.test(c));
}

/** Runs the full mock OAuth dance and returns the session cookie header. */
async function signIn(): Promise<{ cookie: string; token: string }> {
  const login = await call("/auth/login");
  assert.equal(login.status, 302);
  const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
  const stateCookie = cookieValue(login, "tamat_oauth_state")!;
  const cb = await call(`/auth/callback?code=mock&state=${encodeURIComponent(state)}`, {
    cookie: `tamat_oauth_state=${stateCookie}`,
  });
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get("location"), "/");
  const sess = cookieValue(cb, SESSION_COOKIE);
  assert.ok(sess, "session cookie must be issued");
  const token = [...scenario.tokens.keys()].at(-1)!;
  return { cookie: `${SESSION_COOKIE}=${sess}`, token };
}

async function callbackWith(setup: () => void): Promise<string | null> {
  const login = await call("/auth/login");
  const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
  setup();
  const cb = await call(`/auth/callback?code=mock&state=${encodeURIComponent(state)}`, {
    cookie: `tamat_oauth_state=${cookieValue(login, "tamat_oauth_state")}`,
  });
  assert.equal(cb.status, 302);
  const loc = new URL(cb.headers.get("location")!, ORIGIN);
  if (loc.searchParams.has("auth_error")) {
    assert.ok(clearsSessionCookie(cb), "failed callback must not leave a session behind");
    assert.equal(cookieValue(cb, SESSION_COOKIE), "");
  }
  return loc.searchParams.get("auth_error");
}

describe("正常系", () => {
  test("ログイン後 /api/me と /api/bootstrap が成功する", async () => {
    const { cookie } = await signIn();
    const me = await call("/api/me", { cookie });
    assert.equal(me.status, 200);
    assert.equal(((await me.json()) as { authenticated: boolean }).authenticated, true);

    const boot = await call("/api/bootstrap", { cookie });
    assert.equal(boot.status, 200);
    const body = (await boot.json()) as { repos: unknown[]; people: unknown[] };
    assert.ok(body.repos.length > 0);
    assert.ok(body.people.length > 0);
    assert.equal(clearsSessionCookie(boot), false);
  });
});

describe("無効 Cookie / Cookie なし", () => {
  test("改ざん Cookie: /api/me は未認証 + Cookie 破棄、API は session_invalid の 401", async () => {
    const cookie = `${SESSION_COOKIE}=not-a-valid-cookie`;
    const me = await call("/api/me", { cookie });
    assert.equal(me.status, 200);
    const meBody = (await me.json()) as { authenticated: boolean; reason: string };
    assert.equal(meBody.authenticated, false);
    assert.equal(meBody.reason, "session_invalid");
    assert.ok(clearsSessionCookie(me));

    const boot = await call("/api/bootstrap", { cookie });
    assert.equal(boot.status, 401);
    const body = (await boot.json()) as { code: string; reauth: boolean; loginUrl: string };
    assert.equal(body.code, "session_invalid");
    assert.equal(body.reauth, true);
    assert.equal(body.loginUrl, "/auth/login");
    assert.ok(clearsSessionCookie(boot));
  });

  test("期限切れ / 旧バージョン Cookie も session_invalid", async () => {
    const expired = await encryptSessionCookie(
      { v: 2, token: "t", login: "x", name: "x", avatarUrl: "", role: "member", exp: Date.now() - 1 },
      env.SESSION_SECRET!
    );
    const oldVersion = await encryptSessionCookie(
      { v: 1, token: "t", login: "x", name: "x", avatarUrl: "", role: "member", exp: Date.now() + 60_000 },
      env.SESSION_SECRET!
    );
    for (const v of [expired, oldVersion]) {
      const res = await call("/api/bootstrap", { cookie: `${SESSION_COOKIE}=${v}` });
      assert.equal(res.status, 401);
      assert.equal(((await res.json()) as { code: string }).code, "session_invalid");
    }
  });

  test("Cookie なし: session_missing の 401", async () => {
    const res = await call("/api/bootstrap");
    assert.equal(res.status, 401);
    const body = (await res.json()) as { code: string; reauth: boolean };
    assert.equal(body.code, "session_missing");
    assert.equal(body.reauth, true);
  });
});

describe("GitHub トークン失効 (Bad credentials)", () => {
  test("/api/me は認証済みでも /api/bootstrap は github_token_invalid の 401 で Cookie を破棄", async () => {
    const { cookie, token } = await signIn();
    scenario.tokens.set(token, false); // revoked on GitHub's side

    const me = await call("/api/me", { cookie });
    assert.equal(((await me.json()) as { authenticated: boolean }).authenticated, true);

    const boot = await call("/api/bootstrap", { cookie });
    assert.equal(boot.status, 401);
    const body = (await boot.json()) as { code: string; reauth: boolean; retryable: boolean };
    assert.equal(body.code, "github_token_invalid");
    assert.equal(body.reauth, true);
    assert.equal(body.retryable, false);
    assert.ok(clearsSessionCookie(boot), "revoked token must clear the session cookie");
  });

  test("最新 SHA 取得だけが 401 でも握り潰さない (以前は v1 にフォールバックしていた)", async () => {
    const { cookie } = await signIn();
    scenario.failures.push({ status: 401, match: "commits/main", message: "Bad credentials" });
    const boot = await call("/api/bootstrap", { cookie });
    assert.equal(boot.status, 401);
    assert.equal(((await boot.json()) as { code: string }).code, "github_token_invalid");
  });

  test("outside_collaborators / search のフォールバックでも 401 は伝播する", async () => {
    const { cookie } = await signIn();
    scenario.failures.push({ status: 401, match: "outside_collaborators", message: "Bad credentials" });
    const boot = await call("/api/bootstrap", { cookie });
    assert.equal(boot.status, 401);
  });

  test("ステータス取得 (inspect) はリポジトリ別エラーではなく 401 を返す", async () => {
    const { cookie, token } = await signIn();
    scenario.tokens.set(token, false);
    const res = await call("/api/repos/inspect", {
      cookie,
      method: "POST",
      body: { repos: ["web-frontend", "api-gateway"], latestSha: "v1" },
    });
    assert.equal(res.status, 401);
    assert.ok(clearsSessionCookie(res));
  });

  test("一括反映は失効時に 401 を返し、それ以上の書き込みを止める", async () => {
    const { cookie, token } = await signIn();
    const many = Array.from({ length: 40 }, (_, i) => `repo-${i}`);
    scenario.repos.push(
      ...many.map((name) => ({ ...scenario.repos[0]!, name }))
    );
    scenario.tokens.set(token, false);
    const res = await call("/api/authors/sync", {
      cookie,
      method: "POST",
      body: { allowedAuthors: "*", repos: many },
    });
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as { code: string }).code, "github_token_invalid");
    const attempted = scenario.calls.filter((c) => c.path.includes("/actions/variables")).length;
    assert.ok(attempted <= 8, `scheduling must stop after the first 401 (attempted ${attempted})`);
  });

  test("同時 401: 並行リクエストすべてが機械判別可能な 401 になる", async () => {
    const { cookie, token } = await signIn();
    scenario.tokens.set(token, false);
    const results = await Promise.all([
      call("/api/bootstrap", { cookie }),
      call("/api/repos/inspect", { cookie, method: "POST", body: { repos: ["docs"] } }),
      call("/api/repos/web-frontend/toggle", { cookie, method: "POST", body: { enabled: false } }),
    ]);
    for (const r of results) {
      assert.equal(r.status, 401);
      assert.equal(((await r.json()) as { code: string }).code, "github_token_invalid");
    }
    assert.equal(scenario.writes.length, 0, "no write must reach GitHub with a revoked token");
  });
});

describe("再ログイン", () => {
  test("失効後に再ログインすると新しい Cookie で復旧する", async () => {
    const first = await signIn();
    scenario.tokens.set(first.token, false);
    assert.equal((await call("/api/bootstrap", { cookie: first.cookie })).status, 401);

    const second = await signIn();
    assert.notEqual(second.cookie, first.cookie);
    const boot = await call("/api/bootstrap", { cookie: second.cookie });
    assert.equal(boot.status, 200);
  });
});

describe("失効と区別すべきエラー (Cookie は維持)", () => {
  const cases: Array<{
    name: string;
    rule: MockScenario["failures"][number];
    status: number;
    code: string;
    retryable: boolean;
  }> = [
    {
      name: "403 権限不足",
      rule: { status: 403, match: "/orgs/.*/repos", message: "Resource not accessible by integration" },
      status: 403,
      code: "github_forbidden",
      retryable: false,
    },
    {
      name: "403 + x-ratelimit-remaining: 0 はレート制限",
      rule: {
        status: 403,
        match: "/orgs/.*/repos",
        message: "API rate limit exceeded",
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 30) },
      },
      status: 429,
      code: "github_rate_limited",
      retryable: true,
    },
    {
      name: "429 レート制限",
      rule: { status: 429, match: "/orgs/.*/repos", headers: { "retry-after": "17" } },
      status: 429,
      code: "github_rate_limited",
      retryable: true,
    },
    {
      name: "5xx 障害",
      rule: { status: 503, match: "/orgs/.*/repos" },
      status: 502,
      code: "github_unavailable",
      retryable: true,
    },
    {
      name: "通信障害",
      rule: { status: "network", match: "/orgs/.*/repos" },
      status: 502,
      code: "github_unavailable",
      retryable: true,
    },
  ];

  for (const c of cases) {
    test(c.name, async () => {
      const { cookie } = await signIn();
      scenario.failures.push(c.rule);
      const res = await call("/api/bootstrap", { cookie });
      assert.equal(res.status, c.status);
      const body = (await res.json()) as { code: string; retryable: boolean; reauth?: boolean; retryAfter?: number };
      assert.equal(body.code, c.code);
      assert.equal(body.retryable, c.retryable);
      assert.notEqual(body.reauth, true);
      assert.equal(clearsSessionCookie(res), false, "non-auth failures must keep the session");
      if (c.code === "github_rate_limited") {
        assert.ok(Number(res.headers.get("retry-after")) > 0);
        assert.ok((body.retryAfter ?? 0) > 0);
      }
      // After the transient failure clears, the same cookie works again (retryable).
      scenario.failures.length = 0;
      assert.equal((await call("/api/bootstrap", { cookie })).status, 200);
    });
  }

  test("CSRF ヘッダーなしは csrf_missing の 403", async () => {
    const { cookie } = await signIn();
    const res = await call("/api/repos/docs/toggle", {
      cookie,
      method: "POST",
      body: { enabled: true },
      csrf: false,
    });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code: string }).code, "csrf_missing");
  });
});

describe("OAuth callback の失敗分類 (一律に非会員としない)", () => {
  test("非会員 (membership 404) → not_member", async () => {
    assert.equal(await callbackWith(() => (scenario.viewerIsMember = false)), "not_member");
  });
  test("/user が 401 → token_invalid", async () => {
    assert.equal(
      await callbackWith(() => scenario.failures.push({ status: 401, match: "GET /user$" })),
      "token_invalid"
    );
  });
  test("membership 403 (SSO / OAuth App 制限) → github_forbidden", async () => {
    assert.equal(
      await callbackWith(() => scenario.failures.push({ status: 403, match: "memberships" })),
      "github_forbidden"
    );
  });
  test("membership 5xx / 429 / 通信障害 → github_unavailable", async () => {
    for (const status of [502, 429, "network"] as const) {
      assert.equal(
        await callbackWith(() => scenario.failures.push({ status, match: "memberships", times: 1 })),
        "github_unavailable"
      );
    }
  });
  test("コード交換失敗 → oauth_exchange_failed、交換時の障害 → github_unavailable", async () => {
    assert.equal(
      await callbackWith(() => (scenario.oauthExchange = "bad_verification_code")),
      "oauth_exchange_failed"
    );
    assert.equal(await callbackWith(() => (scenario.oauthExchange = "network")), "github_unavailable");
    assert.equal(await callbackWith(() => (scenario.oauthExchange = "server_error")), "github_unavailable");
  });
  test("state 不一致 / ユーザーキャンセル", async () => {
    const r1 = await call("/auth/callback?code=x&state=bad", { cookie: "tamat_oauth_state=other" });
    assert.equal(new URL(r1.headers.get("location")!, ORIGIN).searchParams.get("auth_error"), "state_mismatch");
    const r2 = await call("/auth/callback?error=access_denied&state=x");
    assert.equal(new URL(r2.headers.get("location")!, ORIGIN).searchParams.get("auth_error"), "access_denied");
  });
  test("成功時は auth_error なしで / へ", async () => {
    assert.equal(await callbackWith(() => {}), null);
  });
});
