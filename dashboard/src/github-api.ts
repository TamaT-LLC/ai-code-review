import { sealGitHubActionsSecret } from "./crypto.ts";
import {
  buildCallerWorkflowYaml,
  buildDisabledCodeRabbitYaml,
  inspectInstalledWorkflowContent,
} from "./workflow-template.ts";

export interface GitHubRepoSummary {
  name: string;
  fullName: string;
  private: boolean;
  archived: boolean;
  defaultBranch: string;
  pushedAt: string;
  description: string;
  htmlUrl: string;
}

export interface GitHubPerson {
  login: string;
  avatarUrl: string;
  role: "member" | "collaborator";
  htmlUrl: string;
}

export interface RepoReviewStatus {
  repo: string;
  workflowInstalled: boolean;
  workflowUpToDate: boolean;
  supportsAuthorFilter: boolean;
  pinnedRef: string | null;
  enabled: boolean;
  allowedAuthors: string;
  hasWifVars: boolean;
  hasOpenAiWifVars: boolean;
  hasGeminiSecret: boolean;
  openInstallPr: {
    number: number;
    url: string;
    headSha: string;
  } | null;
  error?: string;
}

export interface ProvisionDefaults {
  anthropicOrgId?: string;
  anthropicFederationRuleId?: string;
  anthropicServiceAccountId?: string;
  anthropicWorkspaceId?: string;
  openAiIdentityProviderId?: string;
  openAiServiceAccountId?: string;
  openAiOrgId?: string;
  openAiProjectId?: string;
  geminiApiKey?: string;
}

const INSTALL_BRANCH = "ci/add-ai-code-review";

export type GitHubErrorKind =
  | "auth" // 401: token revoked / expired / "Bad credentials" -> session must be discarded
  | "forbidden" // 403 without rate-limit markers: missing scope / repo permission / SSO
  | "rate_limited" // 429, or 403 with rate-limit markers -> retry later
  | "not_found"
  | "unavailable" // 5xx or network failure -> retryable
  | "other";

export class GitHubApiError extends Error {
  status: number;
  kind: GitHubErrorKind;
  retryAfterSec: number | null;
  constructor(
    status: number,
    message: string,
    opts: { kind?: GitHubErrorKind; retryAfterSec?: number | null } = {}
  ) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
    this.kind = opts.kind ?? classifyStatus(status);
    this.retryAfterSec = opts.retryAfterSec ?? null;
  }
}

function classifyStatus(status: number): GitHubErrorKind {
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 429) return "rate_limited";
  if (status === 404) return "not_found";
  if (status >= 500) return "unavailable";
  return "other";
}

/** True when GitHub rejected the token itself (revoked, expired, "Bad credentials"). */
export function isGitHubAuthFailure(err: unknown): err is GitHubApiError {
  return err instanceof GitHubApiError && err.kind === "auth";
}

/**
 * Re-throws errors that must never be downgraded to "degraded data" by best-effort
 * fallbacks. A revoked token has to surface as a 401 so the session gets discarded.
 */
export function rethrowIfAuthFailure(err: unknown): void {
  if (isGitHubAuthFailure(err)) throw err;
}

function parseRetryAfter(res: Response): number | null {
  const ra = res.headers.get("retry-after");
  if (ra && /^\d+$/.test(ra.trim())) return Number(ra.trim());
  const reset = res.headers.get("x-ratelimit-reset");
  if (reset && /^\d+$/.test(reset.trim())) {
    return Math.max(0, Number(reset.trim()) - Math.floor(Date.now() / 1000));
  }
  return null;
}

function classifyResponse(res: Response, body: string): GitHubErrorKind {
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get("x-ratelimit-remaining");
    if (
      res.status === 429 ||
      remaining === "0" ||
      res.headers.has("retry-after") ||
      /rate limit/i.test(body)
    ) {
      return "rate_limited";
    }
  }
  return classifyStatus(res.status);
}

async function ghFetch<T>(
  token: string,
  path: string,
  init?: RequestInit
): Promise<{ status: number; data: T }> {
  let res: Response;
  try {
    res = await fetch(`https://api.github.com${path}`, {
      ...init,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "x-github-api-version": "2022-11-28",
        "user-agent": "tamat-ai-review-dashboard",
        ...(init?.headers ?? {}),
      },
    });
  } catch (err) {
    throw new GitHubApiError(
      502,
      `GitHub API ${init?.method ?? "GET"} ${path} network error: ${(err as Error).message}`,
      { kind: "unavailable" }
    );
  }

  if (res.status === 204) {
    return { status: 204, data: undefined as T };
  }

  const text = await res.text();
  if (!res.ok) {
    const kind = classifyResponse(res, text);
    throw new GitHubApiError(
      res.status,
      `GitHub API ${init?.method ?? "GET"} ${path} failed (${res.status}): ${text.slice(0, 400)}`,
      { kind, retryAfterSec: kind === "rate_limited" ? parseRetryAfter(res) : null }
    );
  }

  return { status: res.status, data: (text ? JSON.parse(text) : undefined) as T };
}

/** Raised only when GitHub positively reports that the viewer is not an active org member. */
export class OrgMembershipError extends Error {
  reason: "not_member" | "pending";
  constructor(org: string, reason: "not_member" | "pending") {
    super(
      reason === "pending"
        ? `${org} への招待がまだ承認されていません。`
        : `Active membership in ${org} is required.`
    );
    this.name = "OrgMembershipError";
    this.reason = reason;
  }
}

export async function verifyOrgMember(
  token: string,
  org: string
): Promise<{ login: string; name: string; avatarUrl: string; role: string }> {
  const { data: user } = await ghFetch<{
    login: string;
    name: string | null;
    avatar_url: string;
  }>(token, "/user");

  let membership: { state: string; role: string };
  try {
    ({ data: membership } = await ghFetch<{ state: string; role: string }>(
      token,
      `/orgs/${encodeURIComponent(org)}/memberships/${encodeURIComponent(user.login)}`
    ));
  } catch (err) {
    // 404 = not a member (GitHub hides org membership from non-members).
    if (err instanceof GitHubApiError && err.kind === "not_found") {
      throw new OrgMembershipError(org, "not_member");
    }
    throw err;
  }

  if (membership.state !== "active") {
    throw new OrgMembershipError(org, membership.state === "pending" ? "pending" : "not_member");
  }

  return {
    login: user.login,
    name: user.name || user.login,
    avatarUrl: user.avatar_url,
    role: membership.role,
  };
}

export async function fetchLatestEngineSha(token: string, actionRepo: string): Promise<string> {
  try {
    const { data } = await ghFetch<{ sha: string }>(
      token,
      `/repos/${actionRepo}/commits/main`
    );
    return data.sha;
  } catch (err) {
    rethrowIfAuthFailure(err);
    return "v1";
  }
}

export async function listOrgRepos(token: string, org: string): Promise<GitHubRepoSummary[]> {
  const all: GitHubRepoSummary[] = [];
  for (let page = 1; page <= 4; page += 1) {
    const { data } = await ghFetch<
      Array<{
        name: string;
        full_name: string;
        private: boolean;
        archived: boolean;
        default_branch: string;
        pushed_at: string;
        description: string | null;
        html_url: string;
      }>
    >(
      token,
      `/orgs/${encodeURIComponent(org)}/repos?per_page=100&page=${page}&sort=pushed&direction=desc`
    );
    for (const r of data) {
      all.push({
        name: r.name,
        fullName: r.full_name,
        private: r.private,
        archived: r.archived,
        defaultBranch: r.default_branch || "main",
        pushedAt: r.pushed_at,
        description: r.description || "",
        htmlUrl: r.html_url,
      });
    }
    if (data.length < 100) break;
  }
  return all;
}

export async function listOrgPeople(token: string, org: string): Promise<GitHubPerson[]> {
  const map = new Map<string, GitHubPerson>();

  const { data: members } = await ghFetch<
    Array<{ login: string; avatar_url: string; html_url: string }>
  >(token, `/orgs/${encodeURIComponent(org)}/members?per_page=100`);

  for (const m of members) {
    map.set(m.login.toLowerCase(), {
      login: m.login,
      avatarUrl: m.avatar_url,
      role: "member",
      htmlUrl: m.html_url,
    });
  }

  // Outside collaborators endpoint requires org admin; degrade gracefully if non-admin
  try {
    const { data: collabs } = await ghFetch<
      Array<{ login: string; avatar_url: string; html_url: string }>
    >(token, `/orgs/${encodeURIComponent(org)}/outside_collaborators?per_page=100`);
    for (const c of collabs) {
      if (!map.has(c.login.toLowerCase())) {
        map.set(c.login.toLowerCase(), {
          login: c.login,
          avatarUrl: c.avatar_url,
          role: "collaborator",
          htmlUrl: c.html_url,
        });
      }
    }
  } catch (err) {
    rethrowIfAuthFailure(err);
    // Also discover recent PR authors in the org so non-admin users still see collaborators
    try {
      const { data: prs } = await ghFetch<{
        items: Array<{ user: { login: string; avatar_url: string; html_url: string; type: string } }>;
      }>(
        token,
        `/search/issues?q=${encodeURIComponent(`org:${org} is:pr`)}&sort=created&order=desc&per_page=50`
      );
      for (const item of prs.items ?? []) {
        const u = item.user;
        if (!u || u.type === "Bot" || u.login.endsWith("[bot]")) continue;
        if (!map.has(u.login.toLowerCase())) {
          map.set(u.login.toLowerCase(), {
            login: u.login,
            avatarUrl: u.avatar_url,
            role: "collaborator",
            htmlUrl: u.html_url,
          });
        }
      }
    } catch (err) {
      rethrowIfAuthFailure(err);
      // ignore other fallback search errors
    }
  }

  return [...map.values()].sort((a, b) => {
    if (a.role !== b.role) return a.role === "member" ? -1 : 1;
    return a.login.localeCompare(b.login);
  });
}

function decodeBase64Utf8(b64: string): string {
  const clean = b64.replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

async function getRepoTextFile(
  token: string,
  owner: string,
  repo: string,
  filePath: string,
  ref?: string
): Promise<string | null> {
  try {
    const q = ref ? `?ref=${encodeURIComponent(ref)}` : "";
    const { data } = await ghFetch<{ content?: string; encoding?: string }>(
      token,
      `/repos/${owner}/${repo}/contents/${filePath}${q}`
    );
    if (data.content && data.encoding === "base64") {
      return decodeBase64Utf8(data.content);
    }
    return null;
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) {
      return null;
    }
    throw err;
  }
}

export async function inspectSingleRepo(params: {
  token: string;
  owner: string;
  repo: string;
  actionRepo: string;
  latestSha: string;
}): Promise<RepoReviewStatus> {
  const { token, owner, repo, actionRepo, latestSha } = params;

  try {
    const [workflowText, actionsPolicyText, renovateText, varsRes, secretsRes, prsRes] =
      await Promise.all([
        getRepoTextFile(token, owner, repo, ".github/workflows/ai-review.yml"),
        getRepoTextFile(token, owner, repo, ".github/actions-policy.json"),
        getRepoTextFile(token, owner, repo, "renovate.json"),
        ghFetch<{ variables: Array<{ name: string; value: string }> }>(
          token,
          `/repos/${owner}/${repo}/actions/variables?per_page=100`
        ).catch((err) => {
          rethrowIfAuthFailure(err);
          return { data: { variables: [] as Array<{ name: string; value: string }> } };
        }),
        ghFetch<{ secrets: Array<{ name: string }> }>(
          token,
          `/repos/${owner}/${repo}/actions/secrets?per_page=100`
        ).catch((err) => {
          rethrowIfAuthFailure(err);
          return { data: { secrets: [] as Array<{ name: string }> } };
        }),
        ghFetch<Array<{ number: number; html_url: string; head: { sha: string } }>>(
          token,
          `/repos/${owner}/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${INSTALL_BRANCH}`)}`
        ).catch((err) => {
          rethrowIfAuthFailure(err);
          return { data: [] as Array<{ number: number; html_url: string; head: { sha: string } }> };
        }),
      ]);

    const varMap = new Map<string, string>();
    for (const v of varsRes.data.variables ?? []) {
      varMap.set(v.name, v.value);
    }
    const secretSet = new Set((secretsRes.data.secrets ?? []).map((s) => s.name));

    const requiresShaPinning =
      Boolean(actionsPolicyText) || Boolean(renovateText?.includes("pinGitHubActionDigests"));

    const wfInfo = workflowText
      ? inspectInstalledWorkflowContent(workflowText, actionRepo, latestSha, {
          requiresShaPinning,
        })
      : { pinnedRef: null, isUpToDate: false, supportsAuthorFilter: false };

    const rawEnabled = (varMap.get("AI_REVIEW_ENABLED") ?? "true").trim().toLowerCase();
    const enabled = !["false", "0", "off", "no", "paused"].includes(rawEnabled);
    const allowedAuthors = varMap.get("AI_REVIEW_ALLOWED_AUTHORS") ?? "*";

    const hasWifVars =
      Boolean(varMap.get("ANTHROPIC_ORGANIZATION_ID")) &&
      Boolean(varMap.get("ANTHROPIC_FEDERATION_RULE_ID"));
    const hasOpenAiWifVars =
      Boolean(varMap.get("OPENAI_IDENTITY_PROVIDER_ID")) &&
      Boolean(varMap.get("OPENAI_SERVICE_ACCOUNT_ID"));
    const hasGeminiSecret = secretSet.has("GEMINI_API_KEY");

    const openPr = prsRes.data[0];

    return {
      repo,
      workflowInstalled: Boolean(workflowText),
      workflowUpToDate: wfInfo.isUpToDate,
      supportsAuthorFilter: wfInfo.supportsAuthorFilter,
      pinnedRef: wfInfo.pinnedRef,
      enabled,
      allowedAuthors,
      hasWifVars,
      hasOpenAiWifVars,
      hasGeminiSecret,
      openInstallPr: openPr
        ? { number: openPr.number, url: openPr.html_url, headSha: openPr.head.sha }
        : null,
    };
  } catch (err) {
    rethrowIfAuthFailure(err);
    return {
      repo,
      workflowInstalled: false,
      workflowUpToDate: false,
      supportsAuthorFilter: false,
      pinnedRef: null,
      enabled: true,
      allowedAuthors: "*",
      hasWifVars: false,
      hasOpenAiWifVars: false,
      hasGeminiSecret: false,
      openInstallPr: null,
      error: (err as Error).message,
    };
  }
}

export async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  let failed = false;

  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length && !failed) {
      const idx = cursor;
      cursor += 1;
      try {
        results[idx] = await worker(items[idx]!);
      } catch (err) {
        // Stop handing out new items (e.g. after a revoked token) instead of
        // hammering GitHub with requests that are certain to fail.
        failed = true;
        throw err;
      }
    }
  });

  await Promise.all(runners);
  return results;
}

export async function upsertRepoVariable(
  token: string,
  owner: string,
  repo: string,
  name: string,
  value: string
): Promise<void> {
  try {
    await ghFetch(token, `/repos/${owner}/${repo}/actions/variables/${encodeURIComponent(name)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, value }),
    });
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) {
      await ghFetch(token, `/repos/${owner}/${repo}/actions/variables`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, value }),
      });
      return;
    }
    throw err;
  }
}

export async function upsertRepoSecret(
  token: string,
  owner: string,
  repo: string,
  secretName: string,
  secretPlaintext: string
): Promise<void> {
  const { data: pubKey } = await ghFetch<{ key_id: string; key: string }>(
    token,
    `/repos/${owner}/${repo}/actions/secrets/public-key`
  );
  const encryptedValue = sealGitHubActionsSecret(secretPlaintext, pubKey.key);

  await ghFetch(
    token,
    `/repos/${owner}/${repo}/actions/secrets/${encodeURIComponent(secretName)}`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        encrypted_value: encryptedValue,
        key_id: pubKey.key_id,
      }),
    }
  );
}

export async function provisionRepoInstallPr(params: {
  token: string;
  owner: string;
  repo: string;
  actionRepo: string;
  latestSha: string;
  allowedAuthors: string;
  defaults: ProvisionDefaults;
  customGeminiApiKey?: string;
  preferDirectCommit?: boolean;
}): Promise<{
  prNumber: number;
  prUrl: string;
  alreadyInstalledAndCurrent?: boolean;
  committedDirectly?: boolean;
}> {
  const {
    token,
    owner,
    repo,
    actionRepo,
    latestSha,
    allowedAuthors,
    defaults,
    customGeminiApiKey,
    preferDirectCommit = true,
  } = params;

  // 1. Get repo metadata & default branch HEAD commit
  const { data: repoMeta } = await ghFetch<{ default_branch: string }>(
    token,
    `/repos/${owner}/${repo}`
  );
  const defaultBranch = repoMeta.default_branch || "main";

  let baseCommitSha: string;
  try {
    const { data: refData } = await ghFetch<{ object: { sha: string } }>(
      token,
      `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(defaultBranch)}`
    );
    baseCommitSha = refData.object.sha;
  } catch (err) {
    if (err instanceof GitHubApiError && (err.status === 404 || err.status === 409)) {
      throw new GitHubApiError(
        400,
        `${owner}/${repo} にはまだ初期コミットがないため導入 PR を作成できません。`
      );
    }
    throw err;
  }

  // 2. Provision Variables & Secrets immediately
  const varJobs: Array<Promise<void>> = [
    upsertRepoVariable(token, owner, repo, "AI_REVIEW_ENABLED", "true"),
    upsertRepoVariable(token, owner, repo, "AI_REVIEW_ALLOWED_AUTHORS", allowedAuthors || "*"),
  ];

  if (defaults.anthropicOrgId) {
    varJobs.push(
      upsertRepoVariable(token, owner, repo, "ANTHROPIC_ORGANIZATION_ID", defaults.anthropicOrgId)
    );
  }
  if (defaults.anthropicFederationRuleId) {
    varJobs.push(
      upsertRepoVariable(
        token,
        owner,
        repo,
        "ANTHROPIC_FEDERATION_RULE_ID",
        defaults.anthropicFederationRuleId
      )
    );
  }
  if (defaults.anthropicServiceAccountId) {
    varJobs.push(
      upsertRepoVariable(
        token,
        owner,
        repo,
        "ANTHROPIC_SERVICE_ACCOUNT_ID",
        defaults.anthropicServiceAccountId
      )
    );
  }
  if (defaults.anthropicWorkspaceId) {
    varJobs.push(
      upsertRepoVariable(
        token,
        owner,
        repo,
        "ANTHROPIC_WORKSPACE_ID",
        defaults.anthropicWorkspaceId
      )
    );
  }
  if (defaults.openAiIdentityProviderId) {
    varJobs.push(
      upsertRepoVariable(
        token,
        owner,
        repo,
        "OPENAI_IDENTITY_PROVIDER_ID",
        defaults.openAiIdentityProviderId
      )
    );
  }
  if (defaults.openAiServiceAccountId) {
    varJobs.push(
      upsertRepoVariable(
        token,
        owner,
        repo,
        "OPENAI_SERVICE_ACCOUNT_ID",
        defaults.openAiServiceAccountId
      )
    );
  }
  if (defaults.openAiOrgId) {
    varJobs.push(
      upsertRepoVariable(token, owner, repo, "OPENAI_ORGANIZATION_ID", defaults.openAiOrgId)
    );
  }
  if (defaults.openAiProjectId) {
    varJobs.push(
      upsertRepoVariable(token, owner, repo, "OPENAI_PROJECT_ID", defaults.openAiProjectId)
    );
  }

  const geminiKey = (customGeminiApiKey || defaults.geminiApiKey || "").trim();
  if (geminiKey) {
    varJobs.push(upsertRepoSecret(token, owner, repo, "GEMINI_API_KEY", geminiKey));
  }

  await Promise.all(varJobs);

  // 3. Build desired workflow & .coderabbit.yaml content
  const [existingWorkflow, existingCodeRabbit, actionsPolicyText, renovateText] = await Promise.all([
    getRepoTextFile(token, owner, repo, ".github/workflows/ai-review.yml", defaultBranch),
    getRepoTextFile(token, owner, repo, ".coderabbit.yaml", defaultBranch),
    getRepoTextFile(token, owner, repo, ".github/actions-policy.json", defaultBranch),
    getRepoTextFile(token, owner, repo, "renovate.json", defaultBranch),
  ]);

  const requiresShaPinning =
    Boolean(actionsPolicyText) || Boolean(renovateText?.includes("pinGitHubActionDigests"));
  const desiredWorkflow = buildCallerWorkflowYaml({
    actionRepo,
    pinnedSha: requiresShaPinning ? latestSha : "v1",
  });
  const desiredCodeRabbit = buildDisabledCodeRabbitYaml(existingCodeRabbit);

  if (
    existingWorkflow &&
    existingWorkflow.trim() === desiredWorkflow.trim() &&
    existingCodeRabbit &&
    existingCodeRabbit.trim() === desiredCodeRabbit.trim()
  ) {
    return { prNumber: 0, prUrl: "", alreadyInstalledAndCurrent: true };
  }

  // 4. Create atomic Git commit
  const { data: baseCommit } = await ghFetch<{ tree: { sha: string } }>(
    token,
    `/repos/${owner}/${repo}/git/commits/${baseCommitSha}`
  );

  let newTree: { sha: string };
  try {
    const res = await ghFetch<{ sha: string }>(
      token,
      `/repos/${owner}/${repo}/git/trees`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          base_tree: baseCommit.tree.sha,
          tree: [
            {
              path: ".github/workflows/ai-review.yml",
              mode: "100644",
              type: "blob",
              content: desiredWorkflow,
            },
            {
              path: ".coderabbit.yaml",
              mode: "100644",
              type: "blob",
              content: desiredCodeRabbit,
            },
          ],
        }),
      }
    );
    newTree = res.data;
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 404) {
      throw new GitHubApiError(
        403,
        "GitHub トークンに workflow 権限（または対象リポへの書き込み権限）がありません。一度再ログインして workflow スコープを承認してください。"
      );
    }
    throw err;
  }

  const isUpgrade = Boolean(existingWorkflow);
  const commitMessage = isUpgrade
    ? "ci: switch AI code review workflow to @v1 auto-tracking"
    : "ci: add self-hosted AI code review workflow (Opus 5.5 / Gemini 4 Neon)";

  const { data: newCommit } = await ghFetch<{ sha: string }>(
    token,
    `/repos/${owner}/${repo}/git/commits`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        message: commitMessage,
        tree: newTree.sha,
        parents: [baseCommitSha],
      }),
    }
  );

  // 4b. Fast-path: attempt safe fast-forward commit directly on defaultBranch when permitted
  // (Automatically falls back to opening a PR if the repository has branch protection / rulesets)
  if (preferDirectCommit) {
    try {
      await ghFetch(
        token,
        `/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(defaultBranch)}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sha: newCommit.sha,
            force: false,
          }),
        }
      );

      // Clean up any stale install branch best-effort
      try {
        await ghFetch(token, `/repos/${owner}/${repo}/git/refs/heads/${INSTALL_BRANCH}`, {
          method: "DELETE",
        });
      } catch (err) {
        rethrowIfAuthFailure(err);
        // ignore if install branch did not exist
      }

      return { prNumber: 0, prUrl: "", committedDirectly: true };
    } catch (err) {
      if (
        !(err instanceof GitHubApiError) ||
        err.kind === "rate_limited" ||
        ![403, 409, 422].includes(err.status)
      ) {
        throw err;
      }
      // Protected branch / ruleset active -> fall back cleanly to PR creation below
    }
  }

  // Create or force-update branch `ci/add-ai-code-review`
  try {
    await ghFetch(token, `/repos/${owner}/${repo}/git/refs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ref: `refs/heads/${INSTALL_BRANCH}`,
        sha: newCommit.sha,
      }),
    });
  } catch (err) {
    if (err instanceof GitHubApiError && err.status === 422) {
      await ghFetch(token, `/repos/${owner}/${repo}/git/refs/heads/${INSTALL_BRANCH}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sha: newCommit.sha,
          force: true,
        }),
      });
    } else {
      throw err;
    }
  }

  // 5. Reuse open PR if present, otherwise open a new PR
  const { data: existingPrs } = await ghFetch<Array<{ number: number; html_url: string }>>(
    token,
    `/repos/${owner}/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${INSTALL_BRANCH}`)}`
  );

  if (existingPrs[0]) {
    return { prNumber: existingPrs[0].number, prUrl: existingPrs[0].html_url };
  }

  const { data: createdPr } = await ghFetch<{ number: number; html_url: string }>(
    token,
    `/repos/${owner}/${repo}/pulls`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: commitMessage,
        head: INSTALL_BRANCH,
        base: defaultBranch,
        body: [
          "## 概要",
          "TamaT AI Review Dashboard から自動生成された AI コードレビュー導入 / 更新 PR です。",
          "",
          "## 設定済み内容",
          "- `.github/workflows/ai-review.yml`: `Claude Opus 5.5`（キーレス WIF）× `Gemini 4 Neon` 自動ルーティング",
          "- `.coderabbit.yaml`: CodeRabbit 自動発火の停止（既存の `path_filters` は維持）",
          "- GitHub Actions Variables (`ANTHROPIC_*`, `AI_REVIEW_ENABLED`, `AI_REVIEW_ALLOWED_AUTHORS`) および `GEMINI_API_KEY` 自動プロビジョニング済み",
        ].join("\n"),
      }),
    }
  );

  return { prNumber: createdPr.number, prUrl: createdPr.html_url };
}

export async function mergeInstallPr(params: {
  token: string;
  owner: string;
  repo: string;
  prNumber: number;
}): Promise<void> {
  const { token, owner, repo, prNumber } = params;

  await ghFetch(token, `/repos/${owner}/${repo}/pulls/${prNumber}/merge`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ merge_method: "squash" }),
  });

  // Clean up install branch best-effort
  try {
    await ghFetch(token, `/repos/${owner}/${repo}/git/refs/heads/${INSTALL_BRANCH}`, {
      method: "DELETE",
    });
  } catch (err) {
    rethrowIfAuthFailure(err);
    // ignore if GitHub auto-deletes head branches
  }
}
