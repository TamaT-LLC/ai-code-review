import fs from "node:fs";
import { loadRepoConfig } from "./config-loader.ts";
import { extractDiffFromGit } from "./diff-extractor.ts";
import {
  buildPullRequestReviewPayload,
  fetchPreviousReviewState,
  fetchPullRequestDetails,
  publishPullRequestReview,
  type GitHubClientConfig,
} from "./github-publisher.ts";
import { buildSystemPrompt, buildUserPrompt } from "./prompt.ts";
import { isAuthorAllowedForAutoReview, isRepoAutoReviewEnabled } from "./policy.ts";
import { runAnthropicReview } from "./providers/anthropic.ts";
import {
  hasAnthropicAuthConfigured,
  parseAnthropicAuthFromEnv,
  resolveAnthropicAuth,
  type AnthropicAuthConfig,
} from "./providers/anthropic-auth.ts";
import { runGeminiReview } from "./providers/gemini.ts";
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
  geminiApiKey: string;
  systemPrompt: string;
  userPrompt: string;
  workspaceRoot: string;
  maxToolTurns: number;
}): Promise<ProviderRunResult> {
  const {
    target,
    anthropicAuth,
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

  // Skip Draft, Bot, Paused Repo, or Filtered Author PRs on automatic triggers
  // (Manual `@ai-review` comments from Org members remain active even when auto-review is paused)
  if (trigger.eventName === "pull_request") {
    if (!isRepoAutoReviewEnabled(process.env.AI_REVIEW_ENABLED)) {
      console.log("[ai-review] Auto-review is paused (AI_REVIEW_ENABLED=false); skipping.");
      return;
    }
    if (trigger.isDraft) {
      console.log("[ai-review] Draft PR; skipping until ready_for_review.");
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
  const geminiApiKey = (process.env.GEMINI_API_KEY || "").trim();
  const opusModel = (process.env.AI_REVIEW_OPUS_MODEL || "claude-opus-5-5").trim();
  const neonModel = (process.env.AI_REVIEW_NEON_MODEL || "gemini-4-neon").trim();
  const largePrThreshold = Number.parseInt(process.env.AI_REVIEW_LARGE_PR_THRESHOLD || "120", 10) || 120;
  const maxToolTurns = Number.parseInt(process.env.AI_REVIEW_MAX_TOOL_TURNS || "4", 10) || 4;
  const language = (process.env.AI_REVIEW_LANGUAGE || "").trim() || undefined;
  const dryRun = (process.env.AI_REVIEW_DRY_RUN || "").toLowerCase() === "true";

  if (!dryRun && !hasAnthropic && !geminiApiKey) {
    console.log(
      "[ai-review] Neither Anthropic (WIF or API key) nor GEMINI_API_KEY is configured; skipping."
    );
    return;
  }

  const config = loadRepoConfig(workspaceRoot, { language, largePrThreshold });
  const prevState = await fetchPreviousReviewState(ghCfg, trigger.prNumber);

  // If this exact HEAD SHA was already reviewed and this isn't a manual re-run, skip
  if (
    trigger.eventName === "pull_request" &&
    prevState.previousReviewedSha === trigger.headSha
  ) {
    console.log(`[ai-review] HEAD ${trigger.headSha.slice(0, 7)} already reviewed; skipping.`);
    return;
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
    neonModel,
    hasAnthropicKey: dryRun ? true : hasAnthropic,
    hasGeminiKey: dryRun ? true : Boolean(geminiApiKey),
  });

  console.log(
    `[ai-review] PR #${trigger.prNumber} mode=${diff.mode} files=${diff.changedFiles.length} (+${diff.addedLines}/-${diff.deletedLines}) route=${route.primary.provider}:${route.primary.model} (${route.reason})`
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

  let runResult: ProviderRunResult;
  try {
    runResult = await executeTarget({
      target: route.primary,
      anthropicAuth,
      geminiApiKey,
      systemPrompt,
      userPrompt,
      workspaceRoot,
      maxToolTurns,
    });
  } catch (err) {
    if (route.fallback && isFallbackEligibleError(err)) {
      const reason = (err as Error).message.slice(0, 120);
      console.warn(
        `[ai-review] Primary ${route.primary.model} hit limit/error (${reason}); falling back to ${route.fallback.model} (${route.fallback.thinkingLevel}).`
      );
      const fallbackResult = await executeTarget({
        target: route.fallback,
        anthropicAuth,
        geminiApiKey,
        systemPrompt,
        userPrompt,
        workspaceRoot,
        maxToolTurns,
      });
      runResult = {
        ...fallbackResult,
        fallbackFrom: {
          provider: route.primary.provider,
          model: route.primary.model,
          reason: "Anthropic credit/rate cap",
        },
      };
    } else {
      throw err;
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
