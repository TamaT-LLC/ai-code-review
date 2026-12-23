export type Severity = "critical" | "major" | "minor";

export type ProviderKind = "anthropic" | "openai" | "gemini";

export type GeminiThinkingLevel = "LOW" | "MEDIUM" | "HIGH";

export type OpenAiReasoningEffort = "low" | "medium" | "high";

export interface ReviewFinding {
  path: string;
  line: number;
  end_line?: number;
  severity: Severity;
  title: string;
  body: string;
  suggestion?: string;
}

export interface ReviewResult {
  summary: string;
  verdict: "approve" | "comment" | "request_changes";
  walkthrough: Array<{ path: string; summary: string }>;
  findings: ReviewFinding[];
  resolved_thread_notes?: string[];
  agent_fix_prompt?: string;
}

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface ProviderRunResult {
  provider: ProviderKind;
  model: string;
  thinkingLevel?: GeminiThinkingLevel;
  reasoningEffort?: OpenAiReasoningEffort;
  secondaryModels?: string[];
  review: ReviewResult;
  usage: TokenUsage;
  toolTurnsUsed: number;
  fallbackFrom?: {
    provider: ProviderKind;
    model: string;
    reason: string;
  };
}

export interface UnresolvedThread {
  id: string;
  path: string;
  line: number | null;
  body: string;
  author: string;
}

export interface ExtractedDiff {
  mode: "full" | "incremental";
  baseRef: string;
  headRef: string;
  previousReviewedSha: string | null;
  rawDiff: string;
  changedFiles: string[];
  excludedFiles: string[];
  addedLines: number;
  deletedLines: number;
  validRightLinesByFile: Map<string, Set<number>>;
  truncated: boolean;
}

export interface RepoConfig {
  guidelines: string;
  guidelineFiles: string[];
  excludeGlobs: string[];
  language: string;
  highRiskPatterns: RegExp[];
  largePrThreshold: number;
}

export interface RouteTarget {
  provider: ProviderKind;
  model: string;
  thinkingLevel?: GeminiThinkingLevel;
  reasoningEffort?: OpenAiReasoningEffort;
}

export interface RouteDecision {
  primary: RouteTarget;
  /** When set, runs concurrently with `primary` for cross-model consensus review */
  secondary?: RouteTarget;
  /** Ordered fallback chain if primary (or cross-review) hits credit/rate limits */
  fallbacks: RouteTarget[];
  /** Kept as alias of `fallbacks[0]` for backward compatibility */
  fallback?: RouteTarget;
  reason: string;
}

export type ForcedModelDirective = "opus" | "sonnet" | "astra" | "neon" | "cross";

export interface TriggerContext {
  eventName: "pull_request" | "issue_comment";
  action: string;
  prNumber: number;
  repoOwner: string;
  repoName: string;
  prTitle: string;
  prBody: string;
  prAuthor: string;
  isDraft: boolean;
  isForkPr: boolean;
  baseSha: string;
  headSha: string;
  commentAuthorAssociation?: string;
  forcedModel?: ForcedModelDirective;
  forcedFullDiff?: boolean;
}
