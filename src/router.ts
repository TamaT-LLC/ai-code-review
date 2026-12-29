import type {
  ExtractedDiff,
  ForcedModelDirective,
  RepoConfig,
  RouteDecision,
  RouteTarget,
  TriggerContext,
} from "./types.ts";

export interface RouterOptions {
  opusModel: string;
  sonnetModel?: string;
  astraModel?: string;
  neonModel: string;
  hasAnthropicKey: boolean;
  hasOpenAiKey?: boolean;
  hasGeminiKey: boolean;
  enableHighRiskCrossReview?: boolean;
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

function buildDecision(params: {
  primary: RouteTarget;
  secondary?: RouteTarget;
  candidates: Array<RouteTarget | undefined>;
  reason: string;
}): RouteDecision {
  const { primary, secondary, candidates, reason } = params;
  const fallbacks = candidates.filter((c): c is RouteTarget => {
    if (!c) return false;
    if (c.provider === primary.provider && c.model === primary.model) return false;
    if (secondary && c.provider === secondary.provider && c.model === secondary.model) return false;
    return true;
  });

  return {
    primary,
    secondary,
    fallbacks,
    fallback: fallbacks[0],
    reason,
  };
}

export function decideModelRoute(
  trigger: TriggerContext,
  diff: ExtractedDiff,
  config: RepoConfig,
  opts: RouterOptions
): RouteDecision {
  const opusModel = opts.opusModel;
  const sonnetModel = opts.sonnetModel || "claude-sonnet-5-6";
  const astraModel = opts.astraModel || "gpt-6.3-astra";
  const neonModel = opts.neonModel;
  const hasAnthropicKey = opts.hasAnthropicKey;
  const hasOpenAiKey = Boolean(opts.hasOpenAiKey);
  const hasGeminiKey = opts.hasGeminiKey;
  const enableHighRiskCrossReview = opts.enableHighRiskCrossReview ?? true;

  if (!hasAnthropicKey && !hasOpenAiKey && !hasGeminiKey) {
    throw new Error("No AI provider (Anthropic, OpenAI, or Gemini) is configured.");
  }

  const opusTarget: RouteTarget | undefined = hasAnthropicKey
    ? { provider: "anthropic", model: opusModel }
    : undefined;
  const sonnetTarget: RouteTarget | undefined = hasAnthropicKey
    ? { provider: "anthropic", model: sonnetModel }
    : undefined;
  const astraHigh: RouteTarget | undefined = hasOpenAiKey
    ? { provider: "openai", model: astraModel, reasoningEffort: "high" }
    : undefined;
  const astraMed: RouteTarget | undefined = hasOpenAiKey
    ? { provider: "openai", model: astraModel, reasoningEffort: "medium" }
    : undefined;
  const neonHigh: RouteTarget | undefined = hasGeminiKey
    ? { provider: "gemini", model: neonModel, thinkingLevel: "HIGH" }
    : undefined;
  const neonMed: RouteTarget | undefined = hasGeminiKey
    ? { provider: "gemini", model: neonModel, thinkingLevel: "MEDIUM" }
    : undefined;
  const neonLow: RouteTarget | undefined = hasGeminiKey
    ? { provider: "gemini", model: neonModel, thinkingLevel: "LOW" }
    : undefined;

  // 1. Explicit comment overrides: `@ai-review [cross|opus|sonnet|astra|neon]`
  if (trigger.forcedModel === "cross") {
    if (opusTarget && astraHigh) {
      return buildDecision({
        primary: opusTarget,
        secondary: astraHigh,
        candidates: [neonHigh],
        reason: "Explicit @ai-review cross (Opus 5.6 × GPT-6.3 Astra)",
      });
    }
    if (opusTarget && neonHigh) {
      return buildDecision({
        primary: opusTarget,
        secondary: neonHigh,
        candidates: [],
        reason: "Explicit @ai-review cross (Opus 5.6 × Gemini 4 Neon)",
      });
    }
  }

  if (trigger.forcedModel === "opus" && opusTarget) {
    return buildDecision({
      primary: opusTarget,
      candidates: [astraHigh, neonHigh],
      reason: "Explicit @ai-review opus override",
    });
  }

  if (trigger.forcedModel === "sonnet" && sonnetTarget) {
    return buildDecision({
      primary: sonnetTarget,
      candidates: [astraMed, neonMed],
      reason: "Explicit @ai-review sonnet override",
    });
  }

  if (trigger.forcedModel === "astra" && astraHigh) {
    return buildDecision({
      primary: astraHigh,
      candidates: [opusTarget, neonHigh],
      reason: "Explicit @ai-review astra override",
    });
  }

  if (trigger.forcedModel === "neon" && neonMed) {
    return buildDecision({
      primary: neonMed,
      candidates: [astraMed, sonnetTarget],
      reason: "Explicit @ai-review neon override",
    });
  }

  // 2. Incremental push (`synchronize` with previous reviewed SHA) -> fast delta check
  if (diff.mode === "incremental") {
    if (neonMed) {
      return buildDecision({
        primary: neonMed,
        candidates: [astraMed, sonnetTarget],
        reason: `Incremental diff since ${diff.previousReviewedSha?.slice(0, 7)} routed to Neon`,
      });
    }
    if (astraMed) {
      return buildDecision({
        primary: astraMed,
        candidates: [sonnetTarget],
        reason: `Incremental diff since ${diff.previousReviewedSha?.slice(0, 7)} routed to Astra`,
      });
    }
    return buildDecision({
      primary: sonnetTarget ?? opusTarget!,
      candidates: [],
      reason: "Incremental diff routed to Anthropic",
    });
  }

  // 3. Initial / full review -> check risk and changed line count
  const totalChanged = diff.addedLines + diff.deletedLines;
  const highRiskHits = isHighRiskDiff(diff.changedFiles, config.highRiskPatterns);

  // 3a. High-risk paths -> Parallel Cross-Model Review (Opus 5.6 × GPT-6.3 Astra) when both available!
  if (highRiskHits.length > 0) {
    const detail = `high-risk path (${highRiskHits[0]})`;
    if (enableHighRiskCrossReview && opusTarget && astraHigh) {
      return buildDecision({
        primary: opusTarget,
        secondary: astraHigh,
        candidates: [neonHigh],
        reason: `High-risk PR (${detail}) routed to parallel cross-review (Opus 5.6 × GPT-6.3 Astra)`,
      });
    }
    if (opusTarget) {
      return buildDecision({
        primary: opusTarget,
        candidates: [astraHigh, neonHigh],
        reason: `Initial PR with ${detail} routed to Opus`,
      });
    }
    if (astraHigh) {
      return buildDecision({
        primary: astraHigh,
        candidates: [neonHigh],
        reason: `Initial PR with ${detail} routed to Astra HIGH`,
      });
    }
    return buildDecision({
      primary: neonHigh!,
      candidates: [],
      reason: "Gemini-only mode (thinking=HIGH)",
    });
  }

  // 3b. Large non-high-risk PR (>= largePrThreshold, default 120 lines) -> Opus 5.6 (3-stage fallback: Astra -> Neon)
  if (totalChanged >= config.largePrThreshold) {
    const detail = `${totalChanged} changed lines >= ${config.largePrThreshold}`;
    if (opusTarget) {
      return buildDecision({
        primary: opusTarget,
        candidates: [astraHigh, neonHigh],
        reason: `Initial large PR (${detail}) routed to Opus`,
      });
    }
    if (astraHigh) {
      return buildDecision({
        primary: astraHigh,
        candidates: [neonHigh],
        reason: `Initial large PR (${detail}) routed to Astra HIGH`,
      });
    }
    return buildDecision({
      primary: neonHigh!,
      candidates: [],
      reason: "Gemini-only mode (thinking=HIGH)",
    });
  }

  // 3c. Medium initial PR (50..largePrThreshold-1 lines) -> GPT-6.3 Astra when 3-provider pool is active
  // (Balances the $200/mo OpenAI credit pool alongside Anthropic $200/mo and Gemini $100/mo)
  const mediumThreshold = Math.min(50, Math.floor(config.largePrThreshold / 2));
  if (totalChanged >= mediumThreshold && astraMed) {
    return buildDecision({
      primary: astraMed,
      candidates: [sonnetTarget, neonMed],
      reason: `Medium initial PR (${totalChanged} lines) routed to GPT-6.3 Astra`,
    });
  }

  // 3d. Small low-risk PR -> Gemini 4 Neon LOW (fallbacks: Astra -> Sonnet)
  if (neonLow) {
    return buildDecision({
      primary: neonLow,
      candidates: [astraMed, sonnetTarget],
      reason: `Small low-risk PR (${totalChanged} lines) routed to Neon LOW`,
    });
  }

  if (astraMed) {
    return buildDecision({
      primary: astraMed,
      candidates: [sonnetTarget],
      reason: `Small low-risk PR (${totalChanged} lines) routed to Astra`,
    });
  }

  return buildDecision({
    primary: sonnetTarget ?? opusTarget!,
    candidates: [],
    reason: "Anthropic-only mode",
  });
}

/**
 * Determine whether a provider error is a credit-limit / billing-cap / rate-limit / transient failure
 * that should trigger automatic fallback to the next provider in the chain.
 */
export function isFallbackEligibleError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const status = (err as { status?: number }).status;
  const message = String((err as { message?: string }).message ?? "");

  if (status === 402 || status === 429 || status === 503 || status === 529) {
    return true;
  }

  return /credit balance|credit_balance_exhausted|no credits remaining|insufficient_quota|billing|spending limit|usage limit|rate_limit|overloaded|quota/i.test(
    message
  );
}

/**
 * Parse `@ai-review [cross|opus|sonnet|astra|openai|neon|gemini|full]` directives from an issue comment body.
 */
export function parseCommentCommand(body: string): {
  triggered: boolean;
  forcedModel?: ForcedModelDirective;
  forcedFullDiff?: boolean;
} {
  const match = body.match(/(?:^|\s)@ai-review(?:\s+([^\r\n]+))?/i);
  if (!match) return { triggered: false };

  const rest = (match[1] ?? "").toLowerCase();
  const forcedModel: ForcedModelDirective | undefined = /\bcross\b/.test(rest)
    ? "cross"
    : /\bopus\b/.test(rest)
      ? "opus"
      : /\bsonnet\b/.test(rest)
        ? "sonnet"
        : /\b(astra|openai|gpt|codex)\b/.test(rest)
          ? "astra"
          : /\b(neon|gemini)\b/.test(rest)
            ? "neon"
            : undefined;
  const forcedFullDiff = /\bfull\b/.test(rest) ? true : undefined;

  return { triggered: true, forcedModel, forcedFullDiff };
}
