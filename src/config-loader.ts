import fs from "node:fs";
import path from "node:path";
import type { RepoConfig } from "./types.ts";

export const DEFAULT_EXCLUDE_GLOBS = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "uv.lock",
  "poetry.lock",
  "go.sum",
  "*.min.js",
  "*.min.css",
  "*.map",
  "dist/**",
  ".next/**",
  "build/**",
  "out/**",
  "coverage/**",
  "**/*.generated.*",
  "**/__snapshots__/**",
  "**/*.snap",
];

export const DEFAULT_HIGH_RISK_PATTERNS: RegExp[] = [
  /(^|\/)(auth|oauth|session|jwt|permission|rbac|acl|security|crypto|secret)/i,
  /(^|\/)(billing|payment|stripe|invoice|checkout|subscription|credit)/i,
  /(^|\/)(db|database|migration|migrations|schema|prisma|drizzle|sql|sqlite|event[_-]?log)/i,
  /(^|\/)(orchestrator|state[_-]?machine|daemon|ipc|socket|mcp|bridge)/i,
  /(^|\/)(\.github\/workflows|dockerfile|docker-compose|terraform|k8s|helm)/i,
];

const GUIDELINE_CANDIDATES = [
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".github/REVIEW_GUIDELINES.md",
];

const MAX_GUIDELINES_CHARS = 16_000;

/**
 * Extract `!glob` negative filter patterns from `.coderabbit.yaml` or `.ai-review.yaml`.
 */
export function parseExcludeGlobsFromYaml(rawYaml: string): string[] {
  const results: string[] = [];
  let inExcludeSection = false;

  for (const rawLine of rawYaml.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    // Detect YAML section keys we understand
    if (/^(path_filters|exclude_paths|ignore_paths)\s*:/i.test(trimmed)) {
      inExcludeSection = true;
      continue;
    }

    // Any top-level / sibling key that is not a list item ends the list section
    if (!trimmed.startsWith("-") && /^[a-zA-Z0-9_-]+\s*:/.test(trimmed)) {
      inExcludeSection = false;
      continue;
    }

    if (!inExcludeSection) continue;

    const listMatch = trimmed.match(/^-\s*["']?(.+?)["']?\s*$/);
    if (!listMatch || !listMatch[1]) continue;

    const entry = listMatch[1].trim();
    // CodeRabbit style negative path filter: "!tools/statechart/**"
    if (entry.startsWith("!")) {
      const glob = entry.slice(1).trim();
      if (glob) results.push(glob);
    } else if (/exclude|ignore/i.test(rawYaml)) {
      // `.ai-review.yaml` exclude_paths can list positive globs directly
      results.push(entry);
    }
  }

  return results;
}

export function parseLanguageFromYaml(rawYaml: string): string | null {
  const m = rawYaml.match(/^\s*language\s*:\s*["']?([a-zA-Z-]+)["']?\s*$/m);
  return m?.[1] ?? null;
}

export function loadRepoConfig(
  workspaceRoot: string,
  envOverrides?: { language?: string; largePrThreshold?: number }
): RepoConfig {
  const excludeSet = new Set<string>(DEFAULT_EXCLUDE_GLOBS);
  let yamlLanguage: string | null = null;

  for (const filename of [
    ".ai-review.yaml",
    ".ai-review.yml",
    ".coderabbit.yaml",
    ".coderabbit.yml",
  ]) {
    const fullPath = path.join(workspaceRoot, filename);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const content = fs.readFileSync(fullPath, "utf8");
      for (const glob of parseExcludeGlobsFromYaml(content)) {
        excludeSet.add(glob);
      }
      if (!yamlLanguage) {
        yamlLanguage = parseLanguageFromYaml(content);
      }
    } catch {
      // Ignore unreadable config files
    }
  }

  const guidelineSections: string[] = [];
  const guidelineFiles: string[] = [];
  let charCount = 0;

  for (const relPath of GUIDELINE_CANDIDATES) {
    const fullPath = path.join(workspaceRoot, relPath);
    if (!fs.existsSync(fullPath)) continue;
    try {
      const raw = fs.readFileSync(fullPath, "utf8").trim();
      if (!raw) continue;
      const budget = MAX_GUIDELINES_CHARS - charCount;
      if (budget <= 300) break;
      const clipped =
        raw.length > budget
          ? `${raw.slice(0, budget)}\n...(truncated for token budget)`
          : raw;
      guidelineSections.push(`### ${relPath}\n${clipped}`);
      guidelineFiles.push(relPath);
      charCount += clipped.length;
    } catch {
      // Ignore unreadable guideline files
    }
  }

  return {
    guidelines: guidelineSections.join("\n\n"),
    guidelineFiles,
    excludeGlobs: [...excludeSet],
    language: envOverrides?.language || yamlLanguage || "ja-JP",
    highRiskPatterns: DEFAULT_HIGH_RISK_PATTERNS,
    largePrThreshold: envOverrides?.largePrThreshold ?? 120,
  };
}
