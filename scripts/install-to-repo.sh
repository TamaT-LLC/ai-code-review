#!/usr/bin/env bash
set -euo pipefail

# One-command installer for TamaT-LLC/ai-code-review into any GitHub repository.
# Supports keyless Anthropic Workload Identity Federation (WIF / OIDC) via GitHub Variables
# as well as static API keys via GitHub Secrets.
#
# Usage:
#   ./scripts/install-to-repo.sh TamaT-LLC/anyprojects [--local-path /path/to/clone] [--action-ref TamaT-LLC/ai-code-review@v1] [--skip-secrets]

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <owner/repo> [--local-path <dir>] [--action-ref <owner/repo@ref>] [--skip-secrets]" >&2
  exit 1
fi

TARGET_REPO="$1"
shift

LOCAL_PATH=""
ACTION_REF="TamaT-LLC/ai-code-review@v1"
SKIP_SECRETS="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local-path)
      LOCAL_PATH="$2"
      shift 2
      ;;
    --action-ref)
      ACTION_REF="$2"
      shift 2
      ;;
    --skip-secrets)
      SKIP_SECRETS="true"
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

if [[ "$SKIP_SECRETS" != "true" ]]; then
  echo "🔐 Configuring Anthropic WIF (Variables) and/or API keys (Secrets) on ${TARGET_REPO}..."

  # 1. Anthropic Keyless WIF (preferred: stored as non-secret GitHub Actions Variables)
  if [[ -n "${ANTHROPIC_ORGANIZATION_ID:-}" ]]; then
    gh variable set ANTHROPIC_ORGANIZATION_ID --body "$ANTHROPIC_ORGANIZATION_ID" -R "$TARGET_REPO"
    echo "  ✓ Set variable ANTHROPIC_ORGANIZATION_ID"
  else
    read -r -p "  ANTHROPIC_ORGANIZATION_ID (UUID for keyless WIF; blank to skip): " INPUT_ORG
    if [[ -n "$INPUT_ORG" ]]; then
      gh variable set ANTHROPIC_ORGANIZATION_ID --body "$INPUT_ORG" -R "$TARGET_REPO"
      echo "  ✓ Set variable ANTHROPIC_ORGANIZATION_ID"
    fi
  fi

  if [[ -n "${ANTHROPIC_FEDERATION_RULE_ID:-}" ]]; then
    gh variable set ANTHROPIC_FEDERATION_RULE_ID --body "$ANTHROPIC_FEDERATION_RULE_ID" -R "$TARGET_REPO"
    echo "  ✓ Set variable ANTHROPIC_FEDERATION_RULE_ID"
  else
    read -r -p "  ANTHROPIC_FEDERATION_RULE_ID (fdrl_... for keyless WIF; blank to skip): " INPUT_RULE
    if [[ -n "$INPUT_RULE" ]]; then
      gh variable set ANTHROPIC_FEDERATION_RULE_ID --body "$INPUT_RULE" -R "$TARGET_REPO"
      echo "  ✓ Set variable ANTHROPIC_FEDERATION_RULE_ID"
    fi
  fi

  if [[ -n "${ANTHROPIC_SERVICE_ACCOUNT_ID:-}" ]]; then
    gh variable set ANTHROPIC_SERVICE_ACCOUNT_ID --body "$ANTHROPIC_SERVICE_ACCOUNT_ID" -R "$TARGET_REPO"
    echo "  ✓ Set variable ANTHROPIC_SERVICE_ACCOUNT_ID"
  else
    read -r -p "  ANTHROPIC_SERVICE_ACCOUNT_ID (svac_... optional; blank to skip): " INPUT_SVAC
    if [[ -n "$INPUT_SVAC" ]]; then
      gh variable set ANTHROPIC_SERVICE_ACCOUNT_ID --body "$INPUT_SVAC" -R "$TARGET_REPO"
      echo "  ✓ Set variable ANTHROPIC_SERVICE_ACCOUNT_ID"
    fi
  fi

  if [[ -n "${ANTHROPIC_WORKSPACE_ID:-}" ]]; then
    gh variable set ANTHROPIC_WORKSPACE_ID --body "$ANTHROPIC_WORKSPACE_ID" -R "$TARGET_REPO"
    echo "  ✓ Set variable ANTHROPIC_WORKSPACE_ID"
  fi

  # 2. Optional static ANTHROPIC_API_KEY fallback (only if WIF was not configured)
  if [[ -n "${ANTHROPIC_API_KEY:-}" ]]; then
    printf "%s" "$ANTHROPIC_API_KEY" | gh secret set ANTHROPIC_API_KEY -R "$TARGET_REPO"
    echo "  ✓ Set secret ANTHROPIC_API_KEY from environment"
  fi

  # 3. Gemini API key (Google AI Ultra $100/mo credit)
  if [[ -n "${GEMINI_API_KEY:-}" ]]; then
    printf "%s" "$GEMINI_API_KEY" | gh secret set GEMINI_API_KEY -R "$TARGET_REPO"
    echo "  ✓ Set secret GEMINI_API_KEY from environment"
  else
    read -r -s -p "  GEMINI_API_KEY (Google AI Ultra $100/mo credit; blank to skip): " INPUT_GEMINI
    echo ""
    if [[ -n "$INPUT_GEMINI" ]]; then
      printf "%s" "$INPUT_GEMINI" | gh secret set GEMINI_API_KEY -R "$TARGET_REPO"
      echo "  ✓ Set secret GEMINI_API_KEY"
    fi
  fi
fi

WORKFLOW_CONTENT=$(cat <<EOF
name: AI Code Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  issue_comment:
    types: [created]

permissions:
  contents: read
  pull-requests: write
  id-token: write

jobs:
  review:
    name: AI Code Review (Opus / Neon)
    runs-on: ubuntu-latest
    timeout-minutes: 10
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
      - name: Resolve verified PR head (block Fork PRs on issue_comment)
        id: pr
        uses: actions/github-script@60a0d83039c74a4aee543508d2ffcb1c3799cdea # v7.0.1
        with:
          script: |
            if (context.eventName === 'pull_request') {
              const pr = context.payload.pull_request;
              core.setOutput('allowed', String(pr.head.repo?.full_name === context.payload.repository.full_name));
              core.setOutput('head_sha', pr.head.sha);
              return;
            }
            const { data: pr } = await github.rest.pulls.get({
              owner: context.repo.owner,
              repo: context.repo.repo,
              pull_number: context.payload.issue.number,
            });
            const sameRepo = pr.head.repo?.full_name === pr.base.repo.full_name;
            if (!sameRepo) {
              core.info('Security guard: skipping @ai-review on external fork PR.');
            }
            core.setOutput('allowed', String(sameRepo));
            core.setOutput('head_sha', pr.head.sha);

      - name: Checkout verified PR head
        if: steps.pr.outputs.allowed == 'true'
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          ref: \${{ steps.pr.outputs.head_sha }}
          fetch-depth: 0
          persist-credentials: false

      - name: Run AI Code Review
        if: steps.pr.outputs.allowed == 'true'
        uses: ${ACTION_REF}
        with:
          github_token: \${{ secrets.GITHUB_TOKEN }}
          anthropic_organization_id: \${{ vars.ANTHROPIC_ORGANIZATION_ID }}
          anthropic_federation_rule_id: \${{ vars.ANTHROPIC_FEDERATION_RULE_ID }}
          anthropic_service_account_id: \${{ vars.ANTHROPIC_SERVICE_ACCOUNT_ID }}
          anthropic_workspace_id: \${{ vars.ANTHROPIC_WORKSPACE_ID }}
          anthropic_api_key: \${{ secrets.ANTHROPIC_API_KEY }}
          gemini_api_key: \${{ secrets.GEMINI_API_KEY }}
          enabled: \${{ vars.AI_REVIEW_ENABLED }}
          allowed_authors: \${{ vars.AI_REVIEW_ALLOWED_AUTHORS }}
EOF
)

if [[ -n "$LOCAL_PATH" ]]; then
  mkdir -p "${LOCAL_PATH}/.github/workflows"
  printf "%s\n" "$WORKFLOW_CONTENT" > "${LOCAL_PATH}/.github/workflows/ai-review.yml"
  echo "✓ Wrote ${LOCAL_PATH}/.github/workflows/ai-review.yml"
else
  echo ""
  echo "=== Save the following as .github/workflows/ai-review.yml in ${TARGET_REPO} ==="
  printf "%s\n" "$WORKFLOW_CONTENT"
fi
