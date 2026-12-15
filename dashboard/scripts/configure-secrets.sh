#!/usr/bin/env bash
set -euo pipefail

# Helper script to configure Cloudflare Worker secrets for TamaT AI Review Dashboard.
cd "$(dirname "$0")/.."

put_secret() {
  local name="$1"
  local val="$2"
  if [[ -n "$val" ]]; then
    printf "%s" "$val" | npx wrangler secret put "$name"
  fi
}

echo "🔐 Configuring Cloudflare Worker secrets for tamat-ai-review-dashboard..."

if [[ -z "${GITHUB_CLIENT_ID:-}" ]]; then
  read -r -p "GITHUB_CLIENT_ID (from GitHub OAuth App): " GITHUB_CLIENT_ID
fi
put_secret "GITHUB_CLIENT_ID" "${GITHUB_CLIENT_ID:-}"

if [[ -z "${GITHUB_CLIENT_SECRET:-}" ]]; then
  read -r -s -p "GITHUB_CLIENT_SECRET (from GitHub OAuth App): " GITHUB_CLIENT_SECRET
  echo ""
fi
put_secret "GITHUB_CLIENT_SECRET" "${GITHUB_CLIENT_SECRET:-}"

if [[ -z "${DEFAULT_GEMINI_API_KEY:-}" ]]; then
  read -r -s -p "DEFAULT_GEMINI_API_KEY (optional; leave blank to skip): " DEFAULT_GEMINI_API_KEY
  echo ""
fi
put_secret "DEFAULT_GEMINI_API_KEY" "${DEFAULT_GEMINI_API_KEY:-}"

echo "✓ Secrets configured!"
