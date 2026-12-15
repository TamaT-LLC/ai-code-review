/**
 * Repository-level runtime toggles controlled via GitHub Actions Variables
 * (`AI_REVIEW_ENABLED` and `AI_REVIEW_ALLOWED_AUTHORS`) for instant 1-second
 * updates from the dashboard without requiring git commits.
 */

export function isRepoAutoReviewEnabled(rawValue: string | undefined): boolean {
  const normalized = (rawValue ?? "").trim().toLowerCase();
  if (!normalized) return true;
  return !["false", "0", "off", "no", "paused", "disabled"].includes(normalized);
}

/**
 * Check whether an automatic pull_request review should run for `prAuthor`.
 *
 * Rules for `rawAllowedAuthors`:
 * - `""` or `"*"` or `"all"`: allow all non-bot authors (default)
 * - `"none"` or `"-"`: block all automatic PR reviews (manual `@ai-review` still works)
 * - `"TakehiroT,Fuelda"`: case-insensitive allowlist of GitHub logins
 * - `"!userA,!userB"`: if all entries start with `!`, treat as denylist
 */
export function isAuthorAllowedForAutoReview(
  prAuthor: string,
  rawAllowedAuthors: string | undefined
): boolean {
  const raw = (rawAllowedAuthors ?? "").trim();
  if (!raw || raw === "*" || raw.toLowerCase() === "all") {
    return true;
  }

  if (raw.toLowerCase() === "none" || raw === "-") {
    return false;
  }

  const tokens = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (tokens.length === 0) return true;

  const authorLower = prAuthor.trim().toLowerCase();
  const allNegated = tokens.every((t) => t.startsWith("!"));

  if (allNegated) {
    const denied = new Set(tokens.map((t) => t.slice(1).toLowerCase()).filter(Boolean));
    return !denied.has(authorLower);
  }

  const allowed = new Set(
    tokens
      .filter((t) => !t.startsWith("!"))
      .map((t) => t.replace(/^@/, "").toLowerCase())
      .filter(Boolean)
  );
  return allowed.has(authorLower);
}
