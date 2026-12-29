import { execFileSync } from "node:child_process";
import type { ExtractedDiff } from "./types.ts";

export const REVIEWED_SHA_MARKER_PREFIX = "<!-- ai-review-sha:";
const REVIEWED_SHA_REGEX = /<!--\s*ai-review-sha:\s*([0-9a-f]{40})\s*-->/i;

const MAX_DIFF_CHARS = 140_000;

/**
 * Convert a basic glob pattern (`**`, `*`, `?`) to a RegExp matching POSIX relative paths.
 */
export function globToRegExp(glob: string): RegExp {
  const normalized = glob.replace(/^\/+/, "");
  let regexStr = "^";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
        } else {
          regexStr += ".*";
          i += 2;
        }
      } else {
        regexStr += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
    } else if (ch && ".+^${}()|[]\\".includes(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch ?? "";
      i += 1;
    }
  }

  regexStr += "$";
  return new RegExp(regexStr);
}

export function isExcludedFile(relPath: string, excludeGlobs: string[]): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const basename = normalized.split("/").pop() ?? normalized;

  for (const glob of excludeGlobs) {
    const re = globToRegExp(glob);
    if (re.test(normalized)) return true;
    // Match bare filename globs (like "pnpm-lock.yaml" or "*.min.js") anywhere in tree
    if (!glob.includes("/") && re.test(basename)) return true;
  }
  return false;
}

export function extractLastReviewedSha(bodies: string[]): string | null {
  for (let i = bodies.length - 1; i >= 0; i -= 1) {
    const body = bodies[i];
    if (!body) continue;
    const match = body.match(REVIEWED_SHA_REGEX);
    if (match?.[1]) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

export function formatReviewedShaMarker(sha: string): string {
  return `${REVIEWED_SHA_MARKER_PREFIX} ${sha} -->`;
}

/**
 * Parse a unified diff into valid RIGHT-side line numbers per file and count added/deleted lines.
 * GitHub's PR Review API rejects inline comments whose line is not part of a diff hunk.
 */
export function parseUnifiedDiff(diffText: string): {
  validRightLinesByFile: Map<string, Set<number>>;
  addedLines: number;
  deletedLines: number;
  filesInDiff: string[];
} {
  const validRightLinesByFile = new Map<string, Set<number>>();
  const filesInDiff: string[] = [];
  let currentFile: string | null = null;
  let currentRightLine = 0;
  let inHunk = false;
  let addedLines = 0;
  let deletedLines = 0;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      currentFile = null;
      continue;
    }

    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      if (target === "/dev/null") {
        currentFile = null;
      } else {
        const cleanPath = target.startsWith("b/") ? target.slice(2) : target;
        currentFile = cleanPath;
        if (!validRightLinesByFile.has(cleanPath)) {
          validRightLinesByFile.set(cleanPath, new Set<number>());
          filesInDiff.push(cleanPath);
        }
      }
      continue;
    }

    if (line.startsWith("@@ ")) {
      const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m?.[1] && currentFile) {
        currentRightLine = Number.parseInt(m[1], 10);
        inHunk = true;
      } else {
        inHunk = false;
      }
      continue;
    }

    if (!inHunk || !currentFile) continue;

    if (line.startsWith("+")) {
      validRightLinesByFile.get(currentFile)?.add(currentRightLine);
      currentRightLine += 1;
      addedLines += 1;
    } else if (line.startsWith("-")) {
      deletedLines += 1;
    } else if (line.startsWith(" ")) {
      validRightLinesByFile.get(currentFile)?.add(currentRightLine);
      currentRightLine += 1;
    }
  }

  return { validRightLinesByFile, addedLines, deletedLines, filesInDiff };
}

/**
 * Annotates unified diff hunk lines with explicit 1-based RIGHT-side line numbers (`R42 | +...`)
 * and marks deleted lines (`DEL | -...`) so the LLM never miscounts line offsets or targets
 * left-side deleted lines when emitting inline findings and GitHub `suggestion` blocks.
 */
export function annotateUnifiedDiffWithRightLines(diffText: string): string {
  if (!diffText.trim()) return diffText;

  const out: string[] = [];
  let currentFile: string | null = null;
  let currentRightLine = 0;
  let inHunk = false;

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      currentFile = null;
      out.push(line);
      continue;
    }

    if (line.startsWith("--- ")) {
      out.push(line);
      continue;
    }

    if (line.startsWith("+++ ")) {
      const target = line.slice(4).trim();
      currentFile = target === "/dev/null" ? null : target.startsWith("b/") ? target.slice(2) : target;
      out.push(line);
      continue;
    }

    if (line.startsWith("@@ ")) {
      const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m?.[1] && currentFile) {
        currentRightLine = Number.parseInt(m[1], 10);
        inHunk = true;
      } else {
        inHunk = false;
      }
      out.push(line);
      continue;
    }

    if (!inHunk || !currentFile) {
      out.push(line);
      continue;
    }

    if (line.startsWith("+")) {
      const tag = `R${currentRightLine}`.padEnd(5, " ");
      out.push(`${tag} | ${line}`);
      currentRightLine += 1;
    } else if (line.startsWith("-")) {
      out.push(`DEL   | ${line}`);
    } else if (line.startsWith(" ")) {
      const tag = `R${currentRightLine}`.padEnd(5, " ");
      out.push(`${tag} | ${line}`);
      currentRightLine += 1;
    } else {
      out.push(line);
    }
  }

  return out.join("\n");
}

/**
 * Filter a multi-file unified diff string by excluding files that match `excludeGlobs`.
 */
export function filterUnifiedDiff(
  rawDiff: string,
  excludeGlobs: string[]
): { filteredDiff: string; includedFiles: string[]; excludedFiles: string[] } {
  if (!rawDiff.trim()) {
    return { filteredDiff: "", includedFiles: [], excludedFiles: [] };
  }

  const sections = rawDiff.split(/(?=^diff --git )/m).filter((s) => s.trim().length > 0);
  const keptSections: string[] = [];
  const includedFiles: string[] = [];
  const excludedFiles: string[] = [];

  for (const section of sections) {
    const headerMatch = section.match(/^diff --git a\/(.+?) b\/(.+?)$/m);
    const filePath = headerMatch?.[2] ?? headerMatch?.[1] ?? "";
    if (!filePath) continue;

    if (isExcludedFile(filePath, excludeGlobs)) {
      excludedFiles.push(filePath);
    } else {
      keptSections.push(section);
      includedFiles.push(filePath);
    }
  }

  return {
    filteredDiff: keptSections.join("\n"),
    includedFiles,
    excludedFiles,
  };
}

function gitRefExists(workspaceRoot: string, ref: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${ref}^{commit}`], {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function isGitAncestor(workspaceRoot: string, ancestorRef: string, descendantRef: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestorRef, descendantRef], {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function ensureCommitFetched(workspaceRoot: string, sha: string): void {
  if (!/^[0-9a-f]{40}$/i.test(sha) || gitRefExists(workspaceRoot, sha)) {
    return;
  }
  try {
    const token = (process.env.GITHUB_TOKEN || "").trim();
    const args: string[] = [];
    if (token) {
      const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
      args.push("-c", `http.https://github.com/.extraheader=AUTHORIZATION: basic ${basic}`);
    }
    args.push("fetch", "--no-tags", "--depth=50", "origin", sha);
    execFileSync("git", args, {
      cwd: workspaceRoot,
      stdio: "ignore",
    });
  } catch {
    // Best-effort fetch; caller diff will report if unreachable
  }
}

export function extractDiffFromGit(params: {
  workspaceRoot: string;
  baseSha: string;
  headSha: string;
  previousReviewedSha: string | null;
  excludeGlobs: string[];
  forcedFullDiff?: boolean;
}): ExtractedDiff {
  const { workspaceRoot, baseSha, headSha, previousReviewedSha, excludeGlobs, forcedFullDiff } =
    params;

  // On `issue_comment` triggers, actions/checkout checks out the default branch (to satisfy CodeQL
  // untrusted-checkout rules), so fetch baseSha and headSha objects directly into .git without checkout.
  ensureCommitFetched(workspaceRoot, baseSha);
  ensureCommitFetched(workspaceRoot, headSha);
  if (previousReviewedSha) {
    ensureCommitFetched(workspaceRoot, previousReviewedSha);
  }

  let mode: "full" | "incremental" = "full";
  let effectiveBase = baseSha;

  // Only use `previousReviewedSha..headSha` when `previousReviewedSha` is a true ancestor of `headSha`.
  // After `git rebase main`, `previousReviewedSha` is no longer an ancestor, and `prev..head` would
  // mistakenly include every unrelated commit merged into `main`! Falling back to `baseSha...headSha`
  // keeps post-rebase `@ai-review` strictly scoped to this PR's own changes.
  if (
    !forcedFullDiff &&
    previousReviewedSha &&
    previousReviewedSha !== headSha &&
    gitRefExists(workspaceRoot, previousReviewedSha) &&
    isGitAncestor(workspaceRoot, previousReviewedSha, headSha)
  ) {
    mode = "incremental";
    effectiveBase = previousReviewedSha;
  }

  // Use two-dot diff when comparing exact commit SHAs so incremental pushes match exact delta
  const rangeExpr = mode === "incremental" ? `${effectiveBase}..${headSha}` : `${baseSha}...${headSha}`;
  let rawGitDiff: string;
  try {
    rawGitDiff = execFileSync("git", ["diff", "--unified=3", rangeExpr], {
      cwd: workspaceRoot,
      encoding: "utf8",
      maxBuffer: 48 * 1024 * 1024,
    });
  } catch {
    // Fallback to two-dot diff if merge-base is missing in shallow checkout
    rawGitDiff = execFileSync("git", ["diff", "--unified=3", `${effectiveBase}..${headSha}`], {
      cwd: workspaceRoot,
      encoding: "utf8",
      maxBuffer: 48 * 1024 * 1024,
    });
  }

  const { filteredDiff, includedFiles, excludedFiles } = filterUnifiedDiff(
    rawGitDiff,
    excludeGlobs
  );

  const parsed = parseUnifiedDiff(filteredDiff);
  const truncated = filteredDiff.length > MAX_DIFF_CHARS;
  const finalDiff = truncated
    ? `${filteredDiff.slice(0, MAX_DIFF_CHARS)}\n\n... [Diff truncated at ${MAX_DIFF_CHARS} characters]`
    : filteredDiff;

  return {
    mode,
    baseRef: effectiveBase,
    headRef: headSha,
    previousReviewedSha: mode === "incremental" ? previousReviewedSha : null,
    rawDiff: finalDiff,
    changedFiles: includedFiles,
    excludedFiles,
    addedLines: parsed.addedLines,
    deletedLines: parsed.deletedLines,
    validRightLinesByFile: parsed.validRightLinesByFile,
    truncated,
  };
}
