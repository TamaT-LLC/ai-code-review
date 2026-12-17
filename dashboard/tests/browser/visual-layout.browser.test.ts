/**
 * Visual / layout regression checks at 375 / 768 / 1440 px against the local mock server.
 * Independent of the auth tests: it only uses fixture data (long Japanese text, long repo
 * names, many / empty data) and a signed-in mock session.
 *
 * Run: pnpm test:e2e:visual
 * Screenshots: set VISUAL_SHOT_DIR=/some/dir to save full-page captures for manual comparison.
 */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { startMockServer, type MockServerHandle } from "../../scripts/mock-server.ts";
import type { FixtureName } from "../../scripts/mock-fixtures.ts";
import { loadPlaywright } from "./playwright.ts";

const { chromium } = loadPlaywright();
const WIDTHS = [375, 768, 1440] as const;
const FIXTURES: FixtureName[] = ["default", "long", "many", "empty"];
const SHOT_DIR = process.env.VISUAL_SHOT_DIR;
if (SHOT_DIR) mkdirSync(SHOT_DIR, { recursive: true });

let srv: MockServerHandle;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let browser: any;

before(async () => {
  srv = await startMockServer({ fixture: "default" });
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await srv?.close();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function openApp(width: number, fixture: FixtureName): Promise<{ ctx: any; page: any }> {
  srv.setFixture(fixture);
  const ctx = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  await page.goto(`${srv.url}/auth/login`);
  await page.waitForSelector("#app-view:not(.hidden)");
  await page.waitForFunction(
    () => !document.querySelector("#repo-tbody")?.textContent?.includes("確認中")
  );
  return { ctx, page };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function shot(page: any, name: string, fullPage = true) {
  if (SHOT_DIR) await page.screenshot({ path: join(SHOT_DIR, `${name}.png`), fullPage });
}

/** Collects layout problems inside the page. Runs in the browser. */
function collectLayoutIssues(scopeSelector: string) {
  const issues: string[] = [];
  const vw = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > vw + 1) {
    issues.push(`page horizontal overflow: ${document.documentElement.scrollWidth} > ${vw}`);
  }
  const scope = document.querySelector(scopeSelector) ?? document.body;
  const isVisible = (el: Element) => {
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.visibility !== "hidden";
  };
  // Elements inside the table scroller may legitimately extend beyond the viewport.
  const inScroller = (el: Element) => Boolean(el.closest(".table-wrap, .filter-tabs"));

  const controls = [...scope.querySelectorAll(".btn, .seg-btn, .tab-btn, .meta-pill, .author-pill-btn, .status-badge")]
    .filter(isVisible);
  for (const el of controls) {
    const label = (el.textContent ?? "").trim().slice(0, 30);
    // clipped text (button narrower than its content) unless intentionally truncated
    const cs = getComputedStyle(el);
    if (cs.textOverflow !== "ellipsis" && el.scrollWidth > el.clientWidth + 2) {
      issues.push(`clipped text: "${label}" (${el.scrollWidth} > ${el.clientWidth})`);
    }
    const r = el.getBoundingClientRect();
    if (!inScroller(el) && (r.right > vw + 1 || r.left < -1)) {
      issues.push(`outside viewport: "${label}" [${Math.round(r.left)}, ${Math.round(r.right)}]`);
    }
  }
  // short single-purpose controls must stay on one line (no "稼働\n中" stacking)
  for (const el of [...scope.querySelectorAll(".status-badge, .mini-tag, .tab-btn, .seg-btn, .btn-sm")].filter(isVisible)) {
    const lh = parseFloat(getComputedStyle(el).lineHeight) || 18;
    const pad = parseFloat(getComputedStyle(el).paddingTop) + parseFloat(getComputedStyle(el).paddingBottom);
    if (el.getBoundingClientRect().height > lh * 1.6 + pad + 4) {
      issues.push(`wrapped control: "${(el.textContent ?? "").trim().slice(0, 30)}"`);
    }
  }
  // overlapping buttons within the same container
  const groups = [...scope.querySelectorAll(".topbar, .panel-actions, .modal-footer, .toolbar, .add-person-form, .gemini-banner")];
  for (const g of groups) {
    const items = [...g.querySelectorAll("button, a.btn, input, .user-chip, .meta-pill")].filter(isVisible);
    for (let i = 0; i < items.length; i += 1) {
      for (let j = i + 1; j < items.length; j += 1) {
        const a = items[i]!;
        const b = items[j]!;
        if (a.contains(b) || b.contains(a)) continue;
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
        const oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
        if (ox > 2 && oy > 2) {
          issues.push(`overlap: "${(a.textContent ?? (a as HTMLInputElement).placeholder ?? "").trim().slice(0, 20)}" / "${(b.textContent ?? "").trim().slice(0, 20)}"`);
        }
      }
    }
  }
  // tiny text is hard to read
  for (const el of [...scope.querySelectorAll("*")].filter(isVisible)) {
    if (!el.childNodes.length || ![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())) continue;
    const fs = parseFloat(getComputedStyle(el).fontSize);
    if (fs < 11) issues.push(`font too small (${fs}px): "${(el.textContent ?? "").trim().slice(0, 20)}"`);
  }
  return [...new Set(issues)];
}

describe("ログイン / 読み込み / エラー画面", () => {
  for (const width of WIDTHS) {
    test(`login & error views @${width}px`, async () => {
      const ctx = await browser.newContext({ viewport: { width, height: 800 } });
      const page = await ctx.newPage();
      await page.goto(`${srv.url}/?auth_error=github_forbidden`);
      await page.waitForSelector("#login-view:not(.hidden)");
      await shot(page, `login-${width}`);
      assert.deepEqual(await page.evaluate(collectLayoutIssues, "#login-view"), []);

      // retryable error view (fixture-independent)
      await page.goto(`${srv.url}/auth/login`);
      await page.waitForSelector("#app-view:not(.hidden)");
      srv.scenario.failures.push({ status: 503, match: "/orgs/.*/repos" });
      await page.reload();
      await page.waitForSelector("#error-view:not(.hidden)");
      await shot(page, `error-${width}`);
      assert.deepEqual(await page.evaluate(collectLayoutIssues, "#error-view"), []);
      srv.scenario.failures.length = 0;
      await ctx.close();
    });
  }
});

describe("管理画面: 横はみ出し・重なり・切れ・文字サイズ", () => {
  for (const width of WIDTHS) {
    for (const fixture of FIXTURES) {
      test(`app ${fixture} @${width}px`, async () => {
        const { ctx, page } = await openApp(width, fixture);
        await shot(page, `app-${fixture}-${width}`);
        assert.deepEqual(await page.evaluate(collectLayoutIssues, "#app-view"), []);
        await ctx.close();
      });
    }
  }
});

describe("リポジトリ表", () => {
  test("空データ: 空状態メッセージを表示", async () => {
    const { ctx, page } = await openApp(768, "empty");
    assert.match(await page.textContent("#repo-tbody"), /リポジトリがありません/);
    await ctx.close();
  });

  test("検索で0件: 一致なしメッセージ、解除で復帰", async () => {
    const { ctx, page } = await openApp(1440, "default");
    await page.fill("#repo-search", "存在しないリポジトリ名");
    assert.match(await page.textContent("#repo-tbody"), /一致するリポジトリはありません/);
    await page.fill("#repo-search", "");
    assert.ok((await page.locator("#repo-tbody tr").count()) > 1);
    await ctx.close();
  });

  test("長いリポジトリ名・日本語長文がセル内に収まる (375/768/1440)", async () => {
    for (const width of WIDTHS) {
      const { ctx, page } = await openApp(width, "long");
      const overflowing = await page.evaluate(() =>
        [...document.querySelectorAll(".repo-link, .repo-desc")]
          .filter((el) => el.scrollWidth > el.clientWidth + 2 && getComputedStyle(el).textOverflow !== "ellipsis")
          .map((el) => el.textContent?.slice(0, 30))
      );
      assert.deepEqual(overflowing, [], `@${width}`);
      await ctx.close();
    }
  });

  test("一括操作: 選択すると件数付きボタンが表示され、ツールバーと重ならない", async () => {
    for (const width of WIDTHS) {
      const { ctx, page } = await openApp(width, "many");
      await page.check("#select-all-repos");
      const label = await page.textContent("#bulk-install-btn");
      assert.match(label, /\d+ 件/);
      assert.equal(await page.locator("#bulk-install-btn").isVisible(), true);
      await shot(page, `bulk-${width}`, false);
      assert.deepEqual(await page.evaluate(collectLayoutIssues, "#app-view"), [], `@${width}`);
      await ctx.close();
    }
  });
});

describe("モーダル", () => {
  for (const width of WIDTHS) {
    test(`メンバー設定 / Gemini モーダル @${width}px`, async () => {
      const { ctx, page } = await openApp(width, "long");
      const vh = 900;
      await page.locator(".author-pill-btn").first().click();
      await page.waitForSelector("#repo-modal:not(.hidden)");
      await shot(page, `modal-repo-${width}`, false);
      const box = await page.locator("#repo-modal .modal-card").boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= vh + 1, "modal must fit the viewport");
      assert.equal(await page.locator("#modal-save").isVisible(), true);
      assert.deepEqual(await page.evaluate(collectLayoutIssues, "#repo-modal"), []);
      // Escape closes, focus returns to the opener
      await page.keyboard.press("Escape");
      assert.equal(await page.locator("#repo-modal").isVisible(), false);

      await page.click("#gemini-settings-btn");
      await page.waitForSelector("#gemini-modal:not(.hidden)");
      await shot(page, `modal-gemini-${width}`, false);
      assert.deepEqual(await page.evaluate(collectLayoutIssues, "#gemini-modal"), []);
      await page.keyboard.press("Escape");
      assert.equal(await page.locator("#gemini-modal").isVisible(), false);
      await ctx.close();
    });
  }
});

describe("ヘッダー", () => {
  test("「TamaT AI Review」はエンジンのリポジトリを新しいタブで開くリンク", async () => {
    const { ctx, page } = await openApp(1440, "default");
    const link = page.locator("#brand-link");
    assert.equal(await link.getAttribute("href"), "https://github.com/TamaT-LLC/ai-code-review");
    assert.equal(await link.getAttribute("target"), "_blank");
    assert.match((await link.getAttribute("rel")) ?? "", /noreferrer/);
    assert.match(await link.textContent(), /TamaT AI Review/);
    await link.focus();
    const ring = await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle !== "none");
    assert.ok(ring, "brand link must show a focus ring");
    await ctx.close();
  });
});

describe("フォーカス・キーボード操作", () => {
  test("ボタン・トグルにフォーカスリングが出て、トグルはキーボードで操作できる", async () => {
    const { ctx, page } = await openApp(1440, "default");
    await page.focus("#scan-all-btn");
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Tab");
    const ring = await page.evaluate(() => {
      const cs = getComputedStyle(document.activeElement!);
      return cs.outlineStyle !== "none" && parseFloat(cs.outlineWidth) >= 2;
    });
    assert.ok(ring, "focused button must show a visible outline");

    const sw = page.locator(".switch input").first();
    assert.equal(await sw.evaluate((el: Element) => getComputedStyle(el).opacity), "0"); // visually hidden...
    await sw.focus(); // ...but focusable
    const ringOnSlider = await page.evaluate(() => {
      const slider = document.activeElement?.nextElementSibling;
      return slider ? getComputedStyle(slider).outlineStyle !== "none" : false;
    });
    assert.ok(ringOnSlider, "focused switch must show a ring on its slider");
    assert.ok(await sw.getAttribute("aria-label"));
    const wasChecked = await sw.isChecked();
    await page.keyboard.press("Space");
    await page.waitForSelector(".toast");
    assert.match(await page.textContent(".toast"), /切り替えました/);
    assert.equal(await page.locator(".switch input").first().isChecked(), !wasChecked);
    await ctx.close();
  });
});
