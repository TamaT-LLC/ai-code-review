import assert from "node:assert/strict";
import test from "node:test";
import {
  isAuthorAllowedForAutoReview,
  isAutoReviewOnPushEnabled,
  isRepoAutoReviewEnabled,
  isWipOrDraftTitle,
} from "../src/policy.ts";

test("isRepoAutoReviewEnabled defaults to true and honors false/paused values", () => {
  assert.equal(isRepoAutoReviewEnabled(undefined), true);
  assert.equal(isRepoAutoReviewEnabled(""), true);
  assert.equal(isRepoAutoReviewEnabled("true"), true);
  assert.equal(isRepoAutoReviewEnabled("false"), false);
  assert.equal(isRepoAutoReviewEnabled("FALSE"), false);
  assert.equal(isRepoAutoReviewEnabled("0"), false);
  assert.equal(isRepoAutoReviewEnabled("paused"), false);
});

test("isAuthorAllowedForAutoReview handles wildcard, none, allowlist, and denylist", () => {
  assert.equal(isAuthorAllowedForAutoReview("TakehiroT", undefined), true);
  assert.equal(isAuthorAllowedForAutoReview("TakehiroT", ""), true);
  assert.equal(isAuthorAllowedForAutoReview("TakehiroT", "*"), true);
  assert.equal(isAuthorAllowedForAutoReview("TakehiroT", "none"), false);
  assert.equal(isAuthorAllowedForAutoReview("TakehiroT", "-"), false);

  // Case-insensitive allowlist
  assert.equal(isAuthorAllowedForAutoReview("TakehiroT", "takehirot, Fuelda"), true);
  assert.equal(isAuthorAllowedForAutoReview("Fuelda", "@TakehiroT,@fuelda"), true);
  assert.equal(isAuthorAllowedForAutoReview("kotarotaniguchi0523", "TakehiroT,Fuelda"), false);

  // Negated denylist
  assert.equal(isAuthorAllowedForAutoReview("TakehiroT", "!guest-user"), true);
  assert.equal(isAuthorAllowedForAutoReview("guest-user", "!guest-user"), false);
});

test("isWipOrDraftTitle detects WIP/Draft/DNM prefixes while allowing normal titles", () => {
  assert.equal(isWipOrDraftTitle("[WIP] feat: add queue"), true);
  assert.equal(isWipOrDraftTitle("WIP: refactor server"), true);
  assert.equal(isWipOrDraftTitle("(Draft) UI prototype"), true);
  assert.equal(isWipOrDraftTitle("【作業中】ログイン画面"), true);
  assert.equal(isWipOrDraftTitle("feat: wip-safe draft parser"), false);
  assert.equal(isWipOrDraftTitle("feat(server): add 1-slot SQLite queue"), false);
});

test("isAutoReviewOnPushEnabled defaults to false (one-shot auto-review)", () => {
  assert.equal(isAutoReviewOnPushEnabled(undefined), false);
  assert.equal(isAutoReviewOnPushEnabled(""), false);
  assert.equal(isAutoReviewOnPushEnabled("false"), false);
  assert.equal(isAutoReviewOnPushEnabled("true"), true);
});
