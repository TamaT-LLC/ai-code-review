#!/usr/bin/env bash
set -euo pipefail

# One-command installer for TamaT-LLC/ai-code-review into any GitHub repository.
# Usage:
#   ./scripts/install-to-repo.sh TamaT-LLC/anyprojects [--local-path /path/to/clone] [--action-ref TamaT-LLC/ai-code-review@v1]

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <owner/repo> [--local-path <dir>] [--action-ref <owner/repo@ref>] [--skip-secrets]" >&2
  exit 1
fi

TARGET_REPO="$1"
shift

LOCAL_PATH=""
ACTION_REF="TamaT-LLC/ai-code-review@main"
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
  echo "🔐 Configuring GitHub Actions secrets on ${TARGET_REPO}..."

  if [[ -n "${ANTHROPIC_API_KEY:-}" ]]; then
    printf "%s" "$ANTHROPIC_API_KEY" | gh secret set ANTHROPIC_API_KEY -R "$TARGET_REPO"
    echo "  ✓ Set ANTHROPIC_API_KEY from environment"
  else
    read -r -s -p "  ANTHROPIC_API_KEY (Claude Ultra $200/mo credit; leave blank to skip): " INPUT_ANTHROPIC
    echo ""
    if [[ -n "$INPUT_ANTHROPIC" ]]; then
      printf "%s" "$INPUT_ANTHROPIC" | gh secret set ANTHROPIC_API_KEY -R "$TARGET_REPO"
      echo "  ✓ Set ANTHROPIC_API_KEY"
    fi
  fi

  if [[ -n "${GEMINI_API_KEY:-}" ]]; then
    printf "%s" "$GEMINI_API_KEY" | gh secret set GEMINI_API_KEY -R "$TARGET_REPO"
    echo "  ✓ Set GEMINI_API_KEY from environment"
  else
    read -r -s -p "  GEMINI_API_KEY (Google AI Ultra $100/mo credit; leave blank to skip): " INPUT_GEMINI
    echo ""
    if [[ -n "$INPUT_GEMINI" ]]; then
      printf "%s" "$INPUT_GEMINI" | gh secret set GEMINI_API_KEY -R "$TARGET_REPO"
      echo "  ✓ Set GEMINI_API_KEY"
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

concurrency:
  group: ai-review-\${{ github.event.pull_request.number || github.event.issue.number }}
  cancel-in-progress: true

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
    steps:
      - name: Checkout PR head
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
        with:
          ref: \${{ github.event_name == 'issue_comment' && format('refs/pull/{0}/head', github.event.issue.number) || github.event.pull_request.head.sha }}
          fetch-depth: 0
          persist-credentials: false

      - name: Run AI Code Review
        uses: ${ACTION_REF}
        with:
          github_token: \${{ secrets.GITHUB_TOKEN }}
          anthropic_api_key: \${{ secrets.ANTHROPIC_API_KEY }}
          gemini_api_key: \${{ secrets.GEMINI_API_KEY }}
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
