import type { ExtractedDiff, RepoConfig, RouteDecision, TriggerContext } from "./types.ts";

export interface RouterOptions {
  opusModel: string;
  neonModel: string;
  hasAnthropicKey: boolean;
  hasGeminiKey: boolean;
}

export function isHighRiskDiff(changedFiles: string[], patterns: RegExp[]): string[] {
  const hits: string[] = [];
  for (const file of changedFiles) {
    if (patterns.some((re) => re.test(file))) {
      hits.push(file);
    }
  }
  return hits;
}

export function decideModelRoute(
  trigger: TriggerContext,
  diff: ExtractedDiff,
  config: RepoConfig,
  opts: RouterOptions
): RouteDecision {
  const { opusModel, neonModel, hasAnthropicKey, hasGeminiKey } = opts;

  if (!hasAnthropicKey && !hasGeminiKey) {
    throw new Error("Neither ANTHROPIC_API_KEY nor GEMINI_API_KEY is configured.");
  }

  // Explicit comment override: `@ai-review opus` or `@ai-review neon`
  if (trigger.forcedModel === "opus" && hasAnthropicKey) {
    return {
      primary: { provider: "anthropic", model: opusModel },
      fallback: hasGeminiKey
        ? { provider: "gemini", model: neonModel, thinkingLevel: "HIGH" }
        : undefined,
      reason: "Explicit @ai-review opus override",
    };
  }

  if (trigger.forcedModel === "neon" && hasGeminiKey) {
    return {
      primary: { provider: "gemini", model: neonModel, thinkingLevel: "MEDIUM" },
      reason: "Explicit @ai-review neon override",
    };
  }

  // Only one provider configured -> route directly to available key
  if (!hasAnthropicKey) {
    const totalChanged = diff.addedLines + diff.deletedLines;
    const highRiskHits = isHighRiskDiff(diff.changedFiles, config.highRiskPatterns);
    const thinkingLevel =
      highRiskHits.length > 0 || totalChanged >= config.largePrThreshold
        ? "HIGH"
        : diff.mode === "incremental"
          ? "MEDIUM"
          : "LOW";
    return {
      primary: { provider: "gemini", model: neonModel, thinkingLevel },
      reason: `Gemini-only mode (thinking=${thinkingLevel})`,
    };
  }

  if (!hasGeminiKey) {
    return {
      primary: { provider: "anthropic", model: opusModel },
      reason: "Anthropic-only mode",
    };
  }

  // Dual-key optimal routing (Claude Ultra $200/mo cap + Google AI Ultra $100/mo cap):
  // 1. Incremental push (`synchronize` with previous reviewed SHA) -> Gemini 4 Neon (MEDIUM)
  if (diff.mode === "incremental") {
    return {
      primary: { provider: "gemini", model: neonModel, thinkingLevel: "MEDIUM" },
      reason: `Incremental diff since ${diff.previousReviewedSha?.slice(0, 7)} routed to Neon`,
    };
  }

  // 2. Initial / full review -> check risk and line count
  const totalChanged = diff.addedLines + diff.deletedLines;
  const highRiskHits = isHighRiskDiff(diff.changedFiles, config.highRiskPatterns);

  if (highRiskHits.length > 0 || totalChanged >= config.largePrThreshold) {
    const detail =
      highRiskHits.length > 0
        ? `high-risk path (${highRiskHits[0]})`
        : `${totalChanged} changed lines >= ${config.largePrThreshold}`;
    return {
      primary: { provider: "anthropic", model: opusModel },
      fallback: { provider: "gemini", model: neonModel, thinkingLevel: "HIGH" },
      reason: `Initial PR with ${detail} routed to Opus (fallback: Neon HIGH)`,
    };
  }

  return {
    primary: { provider: "gemini", model: neonModel, thinkingLevel: "LOW" },
    reason: `Small low-risk PR (${totalChanged} lines) routed to Neon LOW`,
  };
}

/**
 * Determine whether an Anthropic error is a credit-limit / billing-cap / rate-limit failure
 * that should trigger automatic fallback to Gemini 4 Neon (HIGH).
 */
export function isFallbackEligibleError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const status = (err as { status?: number }).status;
  const message = String((err as { message?: string }).message ?? "");

  if (status === 402 || status === 429 || status === 529) {
    return true;
  }

  return /credit balance|billing|spending limit|usage limit|rate_limit|overloaded|quota/i.test(
    message
  );
}

/**
 * Parse `@ai-review [opus|neon|full]` directives from an issue comment body.
 */
export function parseCommentCommand(body: string): {
  triggered: boolean;
  forcedModel?: "opus" | "neon";
  forcedFullDiff?: boolean;
} {
  const match = body.match(/(?:^|\s)@ai-review(?:\s+([^\r\n]+))?/i);
  if (!match) return { triggered: false };

  const rest = (match[1] ?? "").toLowerCase();
  const forcedModel = /\bopus\b/.test(rest)
    ? "opus"
    : /\bneon\b/.test(rest)
      ? "neon"
      : undefined;
  const forcedFullDiff = /\bfull\b/.test(rest) ? true : undefined;

  return { triggered: true, forcedModel, forcedFullDiff };
}
