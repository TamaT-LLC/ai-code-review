import assert from "node:assert/strict";
import test from "node:test";
import { isAuthorAllowedForAutoReview, isRepoAutoReviewEnabled } from "../src/policy.ts";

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
