import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_HIGH_RISK_PATTERNS } from "../src/config-loader.ts";
import {
  decideModelRoute,
  isFallbackEligibleError,
  parseCommentCommand,
} from "../src/router.ts";
import type { ExtractedDiff, RepoConfig, TriggerContext } from "../src/types.ts";

const baseConfig: RepoConfig = {
  guidelines: "",
  guidelineFiles: [],
  excludeGlobs: [],
  language: "ja-JP",
  highRiskPatterns: DEFAULT_HIGH_RISK_PATTERNS,
  largePrThreshold: 120,
};

const baseTrigger: TriggerContext = {
  eventName: "pull_request",
  action: "opened",
  prNumber: 42,
  repoOwner: "TamaT-LLC",
  repoName: "anyprojects",
  prTitle: "Update feature",
  prBody: "",
  prAuthor: "TakehiroT",
  isDraft: false,
  isForkPr: false,
  baseSha: "1".repeat(40),
  headSha: "2".repeat(40),
};

function makeDiff(partial: Partial<ExtractedDiff>): ExtractedDiff {
  return {
    mode: "full",
    baseRef: "1".repeat(40),
    headRef: "2".repeat(40),
    previousReviewedSha: null,
    rawDiff: "+const x = 1;",
    changedFiles: ["apps/web/src/Button.tsx"],
    excludedFiles: [],
    addedLines: 20,
    deletedLines: 5,
    validRightLinesByFile: new Map(),
    truncated: false,
    ...partial,
  };
}

const dualOpts = {
  opusModel: "claude-opus-5-5",
  neonModel: "gemini-4-neon",
  hasAnthropicKey: true,
  hasGeminiKey: true,
};

test("routes small low-risk initial PR to Gemini 4 Neon LOW", () => {
  const decision = decideModelRoute(baseTrigger, makeDiff({ addedLines: 30, deletedLines: 10 }), baseConfig, dualOpts);
  assert.equal(decision.primary.provider, "gemini");
  assert.equal(decision.primary.model, "gemini-4-neon");
  assert.equal(decision.primary.thinkingLevel, "LOW");
});

test("routes incremental push (synchronize) to Gemini 4 Neon MEDIUM", () => {
  const decision = decideModelRoute(
    { ...baseTrigger, action: "synchronize" },
    makeDiff({ mode: "incremental", previousReviewedSha: "3".repeat(40), addedLines: 250 }),
    baseConfig,
    dualOpts
  );
  assert.equal(decision.primary.provider, "gemini");
  assert.equal(decision.primary.thinkingLevel, "MEDIUM");
});

test("routes initial large PR to Claude Opus 5.5 with Neon HIGH fallback", () => {
  const decision = decideModelRoute(baseTrigger, makeDiff({ addedLines: 110, deletedLines: 25 }), baseConfig, dualOpts);
  assert.equal(decision.primary.provider, "anthropic");
  assert.equal(decision.primary.model, "claude-opus-5-5");
  assert.equal(decision.fallback?.provider, "gemini");
  assert.equal(decision.fallback?.thinkingLevel, "HIGH");
});

test("routes small high-risk PR (e.g. orchestrator / auth / mcp) to Claude Opus 5.5", () => {
  const decision = decideModelRoute(
    baseTrigger,
    makeDiff({ changedFiles: ["packages/server/src/orchestrator.ts"], addedLines: 15, deletedLines: 2 }),
    baseConfig,
    dualOpts
  );
  assert.equal(decision.primary.provider, "anthropic");
  assert.equal(decision.fallback?.provider, "gemini");
});

test("detects credit-cap and rate-limit errors for fallback", () => {
  assert.equal(isFallbackEligibleError({ status: 402, message: "Payment Required" }), true);
  assert.equal(isFallbackEligibleError({ status: 429, message: "Too Many Requests" }), true);
  assert.equal(
    isFallbackEligibleError({ status: 400, message: "Your credit balance is too low to access the Anthropic API" }),
    true
  );
  assert.equal(isFallbackEligibleError({ status: 401, message: "Invalid API key" }), false);
});

test("parses @ai-review comment commands", () => {
  assert.deepEqual(parseCommentCommand("LGTM? @ai-review opus full"), {
    triggered: true,
    forcedModel: "opus",
    forcedFullDiff: true,
  });
  assert.deepEqual(parseCommentCommand("@ai-review neon"), {
    triggered: true,
    forcedModel: "neon",
    forcedFullDiff: undefined,
  });
  assert.deepEqual(parseCommentCommand("just a normal comment"), { triggered: false });
  assert.deepEqual(parseCommentCommand("@ai-review cross full"), {
    triggered: true,
    forcedModel: "cross",
    forcedFullDiff: true,
  });
  assert.deepEqual(parseCommentCommand("@ai-review astra"), {
    triggered: true,
    forcedModel: "astra",
    forcedFullDiff: undefined,
  });
  assert.deepEqual(parseCommentCommand("@ai-review sonnet"), {
    triggered: true,
    forcedModel: "sonnet",
    forcedFullDiff: undefined,
  });
});

test("3-provider routing runs parallel Opus 5.6 x GPT-6.3 Astra cross-review on high-risk PRs and balances medium PRs to Astra", () => {
  const triOpts = {
    opusModel: "claude-opus-5-6",
    sonnetModel: "claude-sonnet-5-6",
    astraModel: "gpt-6.3-astra",
    neonModel: "gemini-4-neon",
    hasAnthropicKey: true,
    hasOpenAiKey: true,
    hasGeminiKey: true,
  };

  // High-risk PR -> Parallel Cross-Review (Opus 5.6 + Astra HIGH, fallback: Neon HIGH)
  const highRisk = decideModelRoute(
    baseTrigger,
    makeDiff({ changedFiles: ["src/auth/session.ts"], addedLines: 25, deletedLines: 5 }),
    baseConfig,
    triOpts
  );
  assert.equal(highRisk.primary.model, "claude-opus-5-6");
  assert.equal(highRisk.secondary?.model, "gpt-6.3-astra");
  assert.equal(highRisk.secondary?.reasoningEffort, "high");
  assert.equal(highRisk.fallback?.model, "gemini-4-neon");

  // Medium low-risk PR (70 lines) -> GPT-6.3 Astra MEDIUM (fallbacks: Sonnet 5.6 -> Neon MEDIUM)
  const medium = decideModelRoute(
    baseTrigger,
    makeDiff({ addedLines: 55, deletedLines: 15 }),
    baseConfig,
    triOpts
  );
  assert.equal(medium.primary.provider, "openai");
  assert.equal(medium.primary.model, "gpt-6.3-astra");
  assert.equal(medium.fallbacks.length, 2);
  assert.equal(medium.fallbacks[0]?.model, "claude-sonnet-5-6");
  assert.equal(medium.fallbacks[1]?.model, "gemini-4-neon");
});
