import fs from "node:fs";
import { loadRepoConfig } from "./config-loader.ts";
import { mergeCrossReviewResults } from "./cross-merger.ts";
import { extractDiffFromGit } from "./diff-extractor.ts";
import {
  buildPullRequestReviewPayload,
  fetchPreviousReviewState,
  fetchPullRequestDetails,
  publishPullRequestReview,
  type GitHubClientConfig,
} from "./github-publisher.ts";
import { buildSystemPrompt, buildUserPrompt } from "./prompt.ts";
import {
  isAuthorAllowedForAutoReview,
  isAutoReviewOnPushEnabled,
  isRepoAutoReviewEnabled,
  isWipOrDraftTitle,
} from "./policy.ts";
import { runAnthropicReview } from "./providers/anthropic.ts";
import {
  hasAnthropicAuthConfigured,
  parseAnthropicAuthFromEnv,
  resolveAnthropicAuth,
  type AnthropicAuthConfig,
} from "./providers/anthropic-auth.ts";
import { runGeminiReview } from "./providers/gemini.ts";
import { runOpenAiReview } from "./providers/openai.ts";
import {
  hasOpenAiAuthConfigured,
  parseOpenAiAuthFromEnv,
  resolveOpenAiAuth,
  type OpenAiAuthConfig,
} from "./providers/openai-auth.ts";
import { decideModelRoute, isFallbackEligibleError, parseCommentCommand } from "./router.ts";
import type { ProviderRunResult, RouteTarget, TriggerContext } from "./types.ts";

const ALLOWED_COMMENT_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

const IGNORED_BOT_LOGINS = new Set([
  "dependabot[bot]",
  "renovate[bot]",
  "github-actions[bot]",
  "coderabbitai[bot]",
]);

function isBotLogin(login: string): boolean {
  return IGNORED_BOT_LOGINS.has(login.toLowerCase()) || login.toLowerCase().endsWith("[bot]");
}

async function resolveTriggerContext(
  ghCfg: GitHubClientConfig
): Promise<TriggerContext | null> {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const eventPath = process.env.GITHUB_EVENT_PATH ?? "";

  if (!eventPath || !fs.existsSync(eventPath)) {
    throw new Error("GITHUB_EVENT_PATH is missing or unreadable.");
  }

  const event = JSON.parse(fs.readFileSync(eventPath, "utf8")) as Record<string, unknown>;

  if (eventName === "pull_request") {
    const pr = event.pull_request as {
      number: number;
      title: string;
      body: string | null;
      draft: boolean;
      user: { login: string };
      base: { sha: string; repo: { full_name: string } };
      head: { sha: string; repo: { full_name: string } | null };
    };
    const action = String(event.action ?? "");
    const isForkPr = !pr.head.repo || pr.head.repo.full_name !== pr.base.repo.full_name;

    return {
      eventName: "pull_request",
      action,
      prNumber: pr.number,
      repoOwner: ghCfg.owner,
      repoName: ghCfg.repo,
      prTitle: pr.title,
      prBody: pr.body ?? "",
      prAuthor: pr.user.login,
      isDraft: Boolean(pr.draft),
      isForkPr,
      baseSha: pr.base.sha,
      headSha: pr.head.sha,
    };
  }

  if (eventName === "issue_comment") {
    const issue = event.issue as { number: number; pull_request?: unknown };
    const comment = event.comment as {
      body: string;
      author_association: string;
      user: { login: string };
    };

    if (!issue?.pull_request) {
      console.log("[ai-review] Comment is not on a Pull Request; skipping.");
      return null;
    }

    const parsed = parseCommentCommand(comment.body ?? "");
    if (!parsed.triggered) {
      console.log("[ai-review] Comment does not contain @ai-review trigger; skipping.");
      return null;
    }

    const assoc = String(comment.author_association ?? "").toUpperCase();
    if (!ALLOWED_COMMENT_ASSOCIATIONS.has(assoc)) {
      console.log(
        `[ai-review] Security guard: ignoring @ai-review from non-member association (${assoc}).`
      );
      return null;
    }

    const prDetails = await fetchPullRequestDetails(ghCfg, issue.number);

    return {
      eventName: "issue_comment",
      action: "comment",
      prNumber: issue.number,
      repoOwner: ghCfg.owner,
      repoName: ghCfg.repo,
      prTitle: prDetails.title,
      prBody: prDetails.body,
      prAuthor: prDetails.author,
      isDraft: prDetails.isDraft,
      isForkPr: prDetails.isForkPr,
      baseSha: prDetails.baseSha,
      headSha: prDetails.headSha,
      commentAuthorAssociation: assoc,
      forcedModel: parsed.forcedModel,
      forcedFullDiff: parsed.forcedFullDiff,
    };
  }

  console.log(`[ai-review] Unsupported event '${eventName}'; skipping.`);
  return null;
}

async function executeTarget(params: {
  target: RouteTarget;
  anthropicAuth: AnthropicAuthConfig;
  openAiAuth: OpenAiAuthConfig;
  geminiApiKey: string;
  systemPrompt: string;
  userPrompt: string;
  workspaceRoot: string;
  maxToolTurns: number;
}): Promise<ProviderRunResult> {
  const {
    target,
    anthropicAuth,
    openAiAuth,
    geminiApiKey,
    systemPrompt,
    userPrompt,
    workspaceRoot,
    maxToolTurns,
  } = params;

  if (target.provider === "anthropic") {
    const resolved = await resolveAnthropicAuth(anthropicAuth);
    console.log(`[ai-review] Authenticated to Anthropic via ${resolved.mode}`);
    return runAnthropicReview({
      authHeaders: resolved.headers,
      model: target.model,
      systemPrompt,
      userPrompt,
      workspaceRoot,
      maxToolTurns,
    });
  }

  if (target.provider === "openai") {
    const resolved = await resolveOpenAiAuth(openAiAuth);
    console.log(`[ai-review] Authenticated to OpenAI via ${resolved.mode}`);
    return runOpenAiReview({
      authHeaders: resolved.headers,
      model: target.model,
      reasoningEffort: target.reasoningEffort ?? "medium",
      systemPrompt,
      userPrompt,
      workspaceRoot,
      maxToolTurns,
    });
  }

  return runGeminiReview({
    apiKey: geminiApiKey,
    model: target.model,
    thinkingLevel: target.thinkingLevel ?? "MEDIUM",
    systemPrompt,
    userPrompt,
    workspaceRoot,
    maxToolTurns,
  });
}

async function main() {
  const workspaceRoot = process.env.GITHUB_WORKSPACE || process.cwd();
  const repoFull = process.env.GITHUB_REPOSITORY || "";
  const [owner, repo] = repoFull.split("/");
  const githubToken = process.env.GITHUB_TOKEN || "";

  if (!owner || !repo || !githubToken) {
    throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN must be set.");
  }

  const ghCfg: GitHubClientConfig = { token: githubToken, owner, repo };
  const trigger = await resolveTriggerContext(ghCfg);
  if (!trigger) return;

  // Security guard 1: Block external fork PRs from consuming org API credits
  if (trigger.isForkPr) {
    console.log("[ai-review] Security guard: Fork PR detected; skipping automated review.");
    return;
  }

  // Skip Draft, WIP title, follow-up push (`synchronize`), Bot, Paused Repo, or Filtered Author PRs on automatic triggers
  // (Manual `@ai-review` comments from Org members remain active anytime)
  if (trigger.eventName === "pull_request") {
    if (!isRepoAutoReviewEnabled(process.env.AI_REVIEW_ENABLED)) {
      console.log("[ai-review] Auto-review is paused (AI_REVIEW_ENABLED=false); skipping.");
      return;
    }
    if (trigger.isDraft) {
      console.log("[ai-review] Draft PR; skipping until ready_for_review.");
      return;
    }
    if (isWipOrDraftTitle(trigger.prTitle)) {
      console.log(
        `[ai-review] WIP/Draft PR title detected ('${trigger.prTitle}'); skipping automatic review.`
      );
      return;
    }
    if (
      trigger.action === "synchronize" &&
      !isAutoReviewOnPushEnabled(process.env.AI_REVIEW_AUTO_ON_PUSH)
    ) {
      console.log(
        "[ai-review] Follow-up push (synchronize) auto-review is disabled to conserve credits; comment '@ai-review' when ready for re-review."
      );
      return;
    }
    if (isBotLogin(trigger.prAuthor)) {
      console.log(`[ai-review] Bot PR (${trigger.prAuthor}); skipping.`);
      return;
    }
    if (!isAuthorAllowedForAutoReview(trigger.prAuthor, process.env.AI_REVIEW_ALLOWED_AUTHORS)) {
      console.log(
        `[ai-review] PR author '${trigger.prAuthor}' is not included in AI_REVIEW_ALLOWED_AUTHORS ('${process.env.AI_REVIEW_ALLOWED_AUTHORS ?? ""}'); skipping automatic review.`
      );
      return;
    }
  }

  const anthropicAuth = parseAnthropicAuthFromEnv();
  const hasAnthropic = hasAnthropicAuthConfigured(anthropicAuth);
  const openAiAuth = parseOpenAiAuthFromEnv();
  const hasOpenAi = hasOpenAiAuthConfigured(openAiAuth);
  const geminiApiKey = (process.env.GEMINI_API_KEY || "").trim();
  const opusModel = (process.env.AI_REVIEW_OPUS_MODEL || "claude-opus-5-6").trim();
  const sonnetModel = (process.env.AI_REVIEW_SONNET_MODEL || "claude-sonnet-5-6").trim();
  const astraModel = (process.env.AI_REVIEW_ASTRA_MODEL || "gpt-6.3-astra").trim();
  const neonModel = (process.env.AI_REVIEW_NEON_MODEL || "gemini-4-neon").trim();
  const enableHighRiskCrossReview =
    (process.env.AI_REVIEW_CROSS_HIGH_RISK ?? "true").trim().toLowerCase() !== "false";
  const largePrThreshold = Number.parseInt(process.env.AI_REVIEW_LARGE_PR_THRESHOLD || "120", 10) || 120;
  const maxToolTurns = Number.parseInt(process.env.AI_REVIEW_MAX_TOOL_TURNS || "4", 10) || 4;
  const language = (process.env.AI_REVIEW_LANGUAGE || "").trim() || undefined;
  const dryRun = (process.env.AI_REVIEW_DRY_RUN || "").toLowerCase() === "true";

  if (!dryRun && !hasAnthropic && !hasOpenAi && !geminiApiKey) {
    console.log(
      "[ai-review] None of Anthropic (WIF/key), OpenAI (WIF/key), or GEMINI_API_KEY is configured; skipping."
    );
    return;
  }

  const config = loadRepoConfig(workspaceRoot, { language, largePrThreshold });
  const prevState = await fetchPreviousReviewState(ghCfg, trigger.prNumber);

  // Enforce one-shot automatic review per PR unless AI_REVIEW_AUTO_ON_PUSH=true
  // (Prevents duplicate full reviews if a reviewed PR is toggled to draft and back or reopened)
  if (trigger.eventName === "pull_request" && prevState.previousReviewedSha) {
    if (
      prevState.previousReviewedSha === trigger.headSha ||
      !isAutoReviewOnPushEnabled(process.env.AI_REVIEW_AUTO_ON_PUSH)
    ) {
      console.log(
        `[ai-review] PR #${trigger.prNumber} already received automatic review at ${prevState.previousReviewedSha.slice(0, 7)}; comment '@ai-review' for on-demand re-review.`
      );
      return;
    }
  }

  const diff = extractDiffFromGit({
    workspaceRoot,
    baseSha: trigger.baseSha,
    headSha: trigger.headSha,
    previousReviewedSha: prevState.previousReviewedSha,
    excludeGlobs: config.excludeGlobs,
    forcedFullDiff: trigger.forcedFullDiff,
  });

  if (diff.changedFiles.length === 0 || !diff.rawDiff.trim()) {
    console.log("[ai-review] No reviewable diff after exclude filters; skipping.");
    return;
  }

  // On issue_comment triggers, read_repo_file reads directly from headSha git object storage
  if (trigger.eventName === "issue_comment") {
    process.env.AI_REVIEW_GIT_TREE_REF = trigger.headSha;
  }

  const route = decideModelRoute(trigger, diff, config, {
    opusModel,
    sonnetModel,
    astraModel,
    neonModel,
    hasAnthropicKey: dryRun ? true : hasAnthropic,
    hasOpenAiKey: dryRun ? true : hasOpenAi,
    hasGeminiKey: dryRun ? true : Boolean(geminiApiKey),
    enableHighRiskCrossReview,
  });

  const routeSummary = route.secondary
    ? `${route.primary.provider}:${route.primary.model} x ${route.secondary.provider}:${route.secondary.model}`
    : `${route.primary.provider}:${route.primary.model}`;

  console.log(
    `[ai-review] PR #${trigger.prNumber} mode=${diff.mode} files=${diff.changedFiles.length} (+${diff.addedLines}/-${diff.deletedLines}) route=${routeSummary} (${route.reason})`
  );

  if (dryRun) {
    console.log(
      JSON.stringify(
        {
          trigger: { prNumber: trigger.prNumber, eventName: trigger.eventName },
          diff: {
            mode: diff.mode,
            changedFiles: diff.changedFiles,
            excludedFiles: diff.excludedFiles,
            addedLines: diff.addedLines,
            deletedLines: diff.deletedLines,
          },
          guidelineFiles: config.guidelineFiles,
          route,
        },
        null,
        2
      )
    );
    return;
  }

  const systemPrompt = buildSystemPrompt(config);
  const userPrompt = buildUserPrompt({
    trigger,
    diff,
    unresolvedThreads: prevState.unresolvedThreads,
  });

  const execCommon = {
    anthropicAuth,
    openAiAuth,
    geminiApiKey,
    systemPrompt,
    userPrompt,
    workspaceRoot,
    maxToolTurns,
  };

  let runResult: ProviderRunResult | undefined;
  let crossFailure: { target: RouteTarget; err: unknown } | null = null;

  if (route.secondary) {
    // Parallel Cross-Model Review (e.g. Claude Opus 5.6 × GPT-6.3 Astra)
    const [pSettled, sSettled] = await Promise.allSettled([
      executeTarget({ ...execCommon, target: route.primary }),
      executeTarget({ ...execCommon, target: route.secondary }),
    ]);

    if (pSettled.status === "fulfilled" && sSettled.status === "fulfilled") {
      runResult = mergeCrossReviewResults(pSettled.value, sSettled.value);
    } else if (pSettled.status === "fulfilled" && sSettled.status === "rejected") {
      console.warn(
        `[ai-review] Secondary ${route.secondary.model} failed (${(sSettled.reason as Error)?.message?.slice(0, 120)}); publishing primary ${route.primary.model} result.`
      );
      runResult = pSettled.value;
    } else if (sSettled.status === "fulfilled" && pSettled.status === "rejected") {
      console.warn(
        `[ai-review] Primary ${route.primary.model} failed (${(pSettled.reason as Error)?.message?.slice(0, 120)}); publishing secondary ${route.secondary.model} result.`
      );
      runResult = {
        ...sSettled.value,
        fallbackFrom: {
          provider: route.primary.provider,
          model: route.primary.model,
          reason: `${route.primary.provider} unavailable`,
        },
      };
    } else if (pSettled.status === "rejected") {
      const err = pSettled.reason;
      const secErr = (sSettled as PromiseRejectedResult).reason;
      if (!isFallbackEligibleError(err) && !isFallbackEligibleError(secErr)) {
        throw err;
      }
      crossFailure = isFallbackEligibleError(err)
        ? { target: route.primary, err }
        : { target: route.secondary, err: secErr };
    }
  }

  if (!runResult) {
    const chain = route.secondary ? route.fallbacks : [route.primary, ...route.fallbacks];
    let firstFailure: { target: RouteTarget; err: unknown } | null = crossFailure;

    for (const candidate of chain) {
      try {
        const res = await executeTarget({ ...execCommon, target: candidate });
        runResult = firstFailure
          ? {
              ...res,
              fallbackFrom: {
                provider: firstFailure.target.provider,
                model: firstFailure.target.model,
                reason: `${firstFailure.target.provider} credit/rate cap`,
              },
            }
          : res;
        break;
      } catch (err) {
        if (!firstFailure) {
          firstFailure = { target: candidate, err };
        }
        if (isFallbackEligibleError(err)) {
          console.warn(
            `[ai-review] ${candidate.model} hit limit/error (${(err as Error).message.slice(0, 120)}); trying next fallback provider...`
          );
          continue;
        }
        throw err;
      }
    }

    if (!runResult) {
      if (firstFailure && isFallbackEligibleError(firstFailure.err)) {
        console.warn(
          `::warning::[ai-review] All configured AI review providers have reached their credit/rate limits (${(firstFailure.err as Error).message.slice(0, 140)}). Skipping review gracefully without failing CI.`
        );
        return;
      }
      throw (firstFailure?.err as Error) ?? new Error("All configured AI review providers failed.");
    }
  }

  const payload = buildPullRequestReviewPayload({
    trigger,
    diff,
    run: runResult,
    routeReason: route.reason,
  });

  await publishPullRequestReview(ghCfg, trigger.prNumber, payload);
  console.log(
    `[ai-review] Published review on PR #${trigger.prNumber}: findings=${runResult.review.findings.length} inline=${payload.comments.length} est_cost=$${runResult.usage.estimatedCostUsd.toFixed(4)}`
  );
}

main().catch((err) => {
  console.error(`[ai-review] Fatal error: ${(err as Error).stack ?? err}`);
  process.exit(1);
});
