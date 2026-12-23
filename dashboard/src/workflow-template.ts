export function buildCallerWorkflowYaml(params: {
  actionRepo: string;
  pinnedSha?: string;
}): string {
  const { actionRepo, pinnedSha } = params;
  const actionRef =
    pinnedSha && /^[0-9a-f]{40}$/i.test(pinnedSha)
      ? `${actionRepo}@${pinnedSha} # v1`
      : `${actionRepo}@v1`;

  return `name: AI Code Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]

permissions: {}

jobs:
  review:
    name: AI Code Review (Opus 5.6 / Astra / Neon)
    runs-on: ubuntu-latest
    timeout-minutes: 10
    permissions:
      contents: read
      pull-requests: write
      id-token: write
    if: >-
      (github.event_name == 'pull_request' &&
        github.event.pull_request.head.repo.full_name == github.repository &&
        !github.event.pull_request.draft) ||
      (github.event_name == 'issue_comment' &&
        github.event.issue.pull_request &&
        contains(github.event.comment.body, '@ai-review') &&
        contains(fromJson('["OWNER","MEMBER","COLLABORATOR"]'), github.event.comment.author_association))
    concurrency:
      group: ai-review-\${{ github.event.pull_request.number || github.event.issue.number }}
      cancel-in-progress: true
    steps:
      - name: Checkout repository
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          fetch-depth: 0
          persist-credentials: false

      - name: Run AI Code Review
        uses: ${actionRef}
        with:
          github_token: \${{ secrets.GITHUB_TOKEN }}
          anthropic_organization_id: \${{ vars.ANTHROPIC_ORGANIZATION_ID }}
          anthropic_federation_rule_id: \${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}
          anthropic_service_account_id: \${{ vars.ANTHROPIC_SERVICE_ACCOUNT_ID }}
          anthropic_workspace_id: \${{ vars.ANTHROPIC_WORKSPACE_ID }}
          anthropic_api_key: \${{ secrets.ANTHROPIC_API_KEY }}
          openai_identity_provider_id: \${{ vars.OPENAI_IDENTITY_PROVIDER_ID }}
          openai_service_account_id: \${{ vars.OPENAI_SERVICE_ACCOUNT_ID }}
          openai_organization_id: \${{ vars.OPENAI_ORGANIZATION_ID }}
          openai_project_id: \${{ vars.OPENAI_PROJECT_ID }}
          openai_api_key: \${{ secrets.OPENAI_API_KEY }}
          gemini_api_key: \${{ secrets.GEMINI_API_KEY }}
          enabled: \${{ vars.AI_REVIEW_ENABLED }}
          allowed_authors: \${{ vars.AI_REVIEW_ALLOWED_AUTHORS }}
`;
}

/**
 * Ensures `.coderabbit.yaml` disables `reviews.auto_review.enabled` so CodeRabbit
 * does not double-fire or consume hourly quotas, while preserving existing path_filters.
 */
export function buildDisabledCodeRabbitYaml(existingYaml: string | null): string {
  if (!existingYaml || !existingYaml.trim()) {
    return `language: ja-JP
reviews:
  auto_review:
    enabled: false
`;
  }

  if (/^\s*auto_review\s*:/m.test(existingYaml)) {
    return existingYaml.replace(
      /(auto_review\s*:\s*(?:\r?\n\s+[^\r\n]+)*?\r?\n\s+enabled\s*:\s*)true/i,
      "$1false"
    );
  }

  if (/^reviews\s*:/m.test(existingYaml)) {
    return existingYaml.replace(
      /^reviews\s*:\s*$/m,
      `reviews:\n  auto_review:\n    enabled: false`
    );
  }

  return `${existingYaml.trimEnd()}\nreviews:\n  auto_review:\n    enabled: false\n`;
}

export function inspectInstalledWorkflowContent(
  yaml: string,
  actionRepo: string,
  _latestSha: string,
  options?: { requiresShaPinning?: boolean }
): {
  pinnedRef: string | null;
  isUpToDate: boolean;
  supportsAuthorFilter: boolean;
  supportsOpenAiWif: boolean;
} {
  const escapedRepo = actionRepo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const refMatch = yaml.match(new RegExp(`uses:\\s*${escapedRepo}@([^\\s#]+)`));
  const pinnedRef = refMatch?.[1] ?? null;
  const supportsAuthorFilter =
    yaml.includes("AI_REVIEW_ALLOWED_AUTHORS") && yaml.includes("AI_REVIEW_ENABLED");
  const supportsOpenAiWif =
    yaml.includes("OPENAI_IDENTITY_PROVIDER_ID") && yaml.includes("OPENAI_SERVICE_ACCOUNT_ID");
  const isCodeQlSafe = !yaml.includes("steps.pr.outputs.head_sha");

  const requiresShaPinning = Boolean(options?.requiresShaPinning);
  const refMatchesDesired = requiresShaPinning
    ? Boolean(pinnedRef && /^[0-9a-f]{40}$/i.test(pinnedRef))
    : pinnedRef === "v1";

  const isUpToDate =
    refMatchesDesired && supportsAuthorFilter && supportsOpenAiWif && isCodeQlSafe;

  return { pinnedRef, isUpToDate, supportsAuthorFilter, supportsOpenAiWif };
}
