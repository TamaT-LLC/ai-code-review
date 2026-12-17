/**
 * Browser E2E for auth recovery (401) against the local mock server.
 * Run: pnpm test:e2e:auth
 */
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { startMockServer, type MockServerHandle } from "../../scripts/mock-server.ts";
import { loadPlaywright } from "./playwright.ts";

const { chromium } = loadPlaywright();

let srv: MockServerHandle;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any, ctx: any, page: any;
let loginNavigations = 0;
const consoleErrors: string[] = [];

before(async () => {
  srv = await startMockServer({ fixture: "default" });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await srv?.close();
});
beforeEach(async () => {
  srv.reset();
  await ctx?.close();
  ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  page = await ctx.newPage();
  loginNavigations = 0;
  consoleErrors.length = 0;
  page.on("request", (r: { url(): string; isNavigationRequest(): boolean }) => {
    if (r.isNavigationRequest() && new URL(r.url()).pathname === "/auth/login") loginNavigations += 1;
  });
  page.on("pageerror", (e: Error) => consoleErrors.push(e.message));
});

const visible = (sel: string) => page.locator(sel).isVisible();

async function signIn() {
  await page.goto(`${srv.url}/auth/login`);
  await page.waitForSelector("#app-view:not(.hidden)");
  await page.waitForFunction(() => !document.querySelector("#repo-tbody")?.textContent?.includes("確認中"));
}

function revokeAll() {
  for (const k of srv.scenario.tokens.keys()) srv.scenario.tokens.set(k, false);
}

async function sessionCookie() {
  const cookies = await ctx.cookies();
  return cookies.find((c: { name: string }) => c.name === "tamat_ai_review_sess");
}

describe("401 からの復帰 (ブラウザ)", () => {
  test("初期表示: 失効トークンで再読み込み → ログイン画面 + 案内 + ボタン、再ログインで復帰", async () => {
    await signIn();
    revokeAll();
    await page.reload();
    await page.waitForSelector("#login-view:not(.hidden)");
    assert.match(await page.textContent("#login-notice"), /GitHub の認証が無効/);
    assert.equal(await visible("#login-btn"), true);
    assert.equal(await visible("#app-view"), false);
    assert.equal(await visible("#error-view"), false);
    assert.equal(await sessionCookie(), undefined, "session cookie must be cleared by the 401");
    assert.equal(loginNavigations, 1, "only the explicit first sign-in, no automatic redirect");

    await page.click("#login-btn");
    await page.waitForSelector("#app-view:not(.hidden)");
    assert.ok(await sessionCookie());
    assert.equal(loginNavigations, 2);
    assert.deepEqual(consoleErrors, []);
  });

  test("利用中: 操作で 401 → 再ログインダイアログを1回だけ表示、エラートーストなし、自動再送なし", async () => {
    await signIn();
    revokeAll();
    // Fire several requests in the same tick (scan all + toggle) to provoke concurrent 401s.
    await page.evaluate(() => {
      (document.getElementById("scan-all-btn") as HTMLButtonElement).click();
      (document.querySelector(".switch input") as HTMLInputElement).click();
    });
    await page.waitForSelector("#reauth-modal:not(.hidden)");
    await page.waitForTimeout(500);
    assert.equal(await page.locator("#reauth-modal:not(.hidden)").count(), 1);
    assert.match(await page.textContent("#reauth-message"), /GitHub の認証が無効/);
    assert.equal(await page.locator(".toast.error").count(), 0, "auth loss must not spam error toasts");
    assert.equal(await page.evaluate(() => document.activeElement?.id), "reauth-login-btn");
    assert.equal(await page.locator("#app-view[inert]").count(), 1, "background must be inert");
    assert.equal(await sessionCookie(), undefined);

    const writesBefore = srv.scenario.writes.length;
    await page.click("#reauth-login-btn");
    await page.waitForSelector("#app-view:not(.hidden)");
    await page.waitForTimeout(800);
    assert.equal(srv.scenario.writes.length, writesBefore, "the failed toggle must not be re-sent automatically");
    assert.equal(writesBefore, 0);
    assert.equal(await visible("#reauth-modal"), false);
    assert.equal(loginNavigations, 2);
  });

  test("古い応答: 失効前に出た遅いリクエストの成功応答は無視される", async () => {
    await signIn();
    const before = await page.textContent("#repo-tbody");
    srv.scenario.delays.push({ match: "actions/variables", ms: 1500 });
    await page.click("#scan-all-btn"); // slow, token still valid at arrival
    await page.waitForTimeout(200);
    revokeAll();
    await page.locator(".switch").first().click(); // -> 401 now
    await page.waitForSelector("#reauth-modal:not(.hidden)");
    await page.waitForTimeout(2500); // let the slow 200 responses arrive
    assert.equal(await page.locator(".toast").count(), 0);
    assert.equal(await visible("#reauth-modal"), true, "stale success must not dismiss the prompt");
    // Rows still show the pre-revocation state (scan results were discarded, not applied)
    assert.equal(await page.locator("#repo-tbody").textContent(), before);
  });

  test("無効 Cookie: 改ざん Cookie で開く → ログイン画面に期限切れ案内", async () => {
    await ctx.addCookies([{ name: "tamat_ai_review_sess", value: "garbage", url: srv.url }]);
    await page.goto(srv.url);
    await page.waitForSelector("#login-view:not(.hidden)");
    assert.match(await page.textContent("#login-notice"), /有効期限が切れました/);
    assert.equal(await sessionCookie(), undefined);
  });

  test("OAuth callback 非会員 → 非会員の案内、URL から auth_error を除去、ループしない", async () => {
    srv.scenario.viewerIsMember = false;
    await page.goto(`${srv.url}/auth/login`);
    await page.waitForSelector("#login-view:not(.hidden)");
    assert.match(await page.textContent("#login-notice"), /有効なメンバーではありません/);
    assert.equal(new URL(page.url()).search, "");
    await page.waitForTimeout(500);
    assert.equal(loginNavigations, 1);
  });

  test("OAuth callback で GitHub 障害 → 非会員扱いしない", async () => {
    srv.scenario.failures.push({ status: 503, match: "memberships", times: 1 });
    await page.goto(`${srv.url}/auth/login`);
    await page.waitForSelector("#login-view:not(.hidden)");
    const msg = await page.textContent("#login-notice");
    assert.match(msg, /一時的に接続できません/);
    assert.doesNotMatch(msg, /メンバーではありません/);
  });
});

describe("失効と区別されるエラー (ブラウザ)", () => {
  test("429: 再試行可能なエラー画面 → 再試行で復帰、セッション維持", async () => {
    await signIn();
    srv.scenario.failures.push({ status: 429, match: "/orgs/.*/repos", headers: { "retry-after": "5" } });
    await page.reload();
    await page.waitForSelector("#error-view:not(.hidden)");
    assert.match(await page.textContent("#error-message"), /レート制限/);
    assert.equal(await visible("#error-retry-btn"), true);
    assert.equal(await visible("#login-view"), false);
    assert.ok(await sessionCookie(), "rate limit must not sign the user out");
    srv.scenario.failures.length = 0;
    await page.click("#error-retry-btn");
    await page.waitForSelector("#app-view:not(.hidden)");
  });

  test("5xx / 通信障害: 再試行ボタン付きエラー画面", async () => {
    await signIn();
    for (const status of [503, "network"] as const) {
      srv.scenario.failures.push({ status, match: "/orgs/.*/repos" });
      await page.reload();
      await page.waitForSelector("#error-view:not(.hidden)");
      assert.match(await page.textContent("#error-message"), /一時的に接続できません/);
      assert.equal(await visible("#error-retry-btn"), true);
      assert.ok(await sessionCookie());
      srv.scenario.failures.length = 0;
    }
  });

  test("403 権限不足: 再試行ではなく再ログイン案内、Cookie は維持", async () => {
    await signIn();
    srv.scenario.failures.push({ status: 403, match: "/orgs/.*/repos", message: "Resource not accessible" });
    await page.reload();
    await page.waitForSelector("#error-view:not(.hidden)");
    assert.match(await page.textContent("#error-title"), /権限が不足/);
    assert.equal(await visible("#error-retry-btn"), false);
    assert.equal(await visible("#error-relogin-btn"), true);
    assert.ok(await sessionCookie());
  });

  test("利用中の 429 はトーストのみでダイアログを出さない", async () => {
    await signIn();
    srv.scenario.failures.push({ status: 429, match: "actions/variables", headers: { "retry-after": "9" } });
    await page.locator(".switch").first().click();
    await page.waitForSelector(".toast.error");
    assert.match(await page.textContent(".toast.error"), /レート制限/);
    assert.equal(await visible("#reauth-modal"), false);
  });
});
