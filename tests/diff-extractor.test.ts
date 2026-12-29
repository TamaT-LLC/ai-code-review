import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parseExcludeGlobsFromYaml } from "../src/config-loader.ts";
import {
  annotateUnifiedDiffWithRightLines,
  extractDiffFromGit,
  extractLastReviewedSha,
  filterUnifiedDiff,
  formatReviewedShaMarker,
  isExcludedFile,
  parseUnifiedDiff,
} from "../src/diff-extractor.ts";

test("parseExcludeGlobsFromYaml inherits .coderabbit.yaml negative path_filters", () => {
  const yaml = `
language: ja-JP
reviews:
  path_filters:
    - "!tools/statechart/**"
    - "!docs/generated/*.md"
`;
  const globs = parseExcludeGlobsFromYaml(yaml);
  assert.deepEqual(globs, ["tools/statechart/**", "docs/generated/*.md"]);
  assert.equal(isExcludedFile("tools/statechart/out/chart.mmd", globs), true);
  assert.equal(isExcludedFile("apps/server/src/index.ts", globs), false);
});

test("filterUnifiedDiff removes lockfiles and excluded paths while preserving code files", () => {
  const diff = [
    "diff --git a/pnpm-lock.yaml b/pnpm-lock.yaml",
    "--- a/pnpm-lock.yaml",
    "+++ b/pnpm-lock.yaml",
    "@@ -1,2 +1,3 @@",
    " lockfileVersion: '9.0'",
    "+added: true",
    "diff --git a/tools/statechart/out/chart.mmd b/tools/statechart/out/chart.mmd",
    "--- a/tools/statechart/out/chart.mmd",
    "+++ b/tools/statechart/out/chart.mmd",
    "@@ -1 +1,2 @@",
    " graph TD",
    "+A --> B",
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -10,3 +10,4 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
  ].join("\n");

  const { filteredDiff, includedFiles, excludedFiles } = filterUnifiedDiff(diff, [
    "pnpm-lock.yaml",
    "tools/statechart/**",
  ]);

  assert.deepEqual(includedFiles, ["src/app.ts"]);
  assert.deepEqual(excludedFiles, ["pnpm-lock.yaml", "tools/statechart/out/chart.mmd"]);
  assert.ok(filteredDiff.includes("src/app.ts"));
  assert.ok(!filteredDiff.includes("pnpm-lock.yaml"));

  const parsed = parseUnifiedDiff(filteredDiff);
  assert.equal(parsed.addedLines, 2);
  assert.equal(parsed.deletedLines, 1);
  const rightLines = parsed.validRightLinesByFile.get("src/app.ts");
  assert.ok(rightLines?.has(10));
  assert.ok(rightLines?.has(11));
  assert.ok(rightLines?.has(12));
  assert.ok(!rightLines?.has(99));
});

test("extractLastReviewedSha retrieves the latest 40-char marker", () => {
  const sha1 = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const bodies = [
    `First review\n${formatReviewedShaMarker(sha1)}`,
    "Regular human comment",
    `Second review\n${formatReviewedShaMarker(sha2)}`,
  ];
  assert.equal(extractLastReviewedSha(bodies), sha2);
  assert.equal(extractLastReviewedSha(["No marker here"]), null);
});

test("annotateUnifiedDiffWithRightLines prefixes added/context lines with exact 1-based right line numbers", () => {
  const diff = [
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -10,3 +20,4 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4;",
  ].join("\n");

  const annotated = annotateUnifiedDiffWithRightLines(diff);
  assert.ok(annotated.includes("R20   |  const a = 1;"));
  assert.ok(annotated.includes("DEL   | -const b = 2;"));
  assert.ok(annotated.includes("R21   | +const b = 3;"));
  assert.ok(annotated.includes("R22   | +const c = 4;"));
});

test("extractDiffFromGit falls back to baseSha...headSha after rebase onto main so upstream main commits never leak into diff", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-review-rebase-"));
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.email", "test@tamat.jp"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpDir });

    fs.writeFileSync(path.join(tmpDir, "app.ts"), "export const app = 1;\n");
    execFileSync("git", ["add", "."], { cwd: tmpDir });
    execFileSync("git", ["commit", "-m", "initial"], { cwd: tmpDir });

    // Create feature branch and initial reviewed commit
    execFileSync("git", ["checkout", "-b", "feat/branch"], { cwd: tmpDir });
    fs.writeFileSync(path.join(tmpDir, "feature.ts"), "export const feat = 'v1';\n");
    execFileSync("git", ["add", "."], { cwd: tmpDir });
    execFileSync("git", ["commit", "-m", "feat v1"], { cwd: tmpDir });
    const prevReviewedSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: tmpDir,
      encoding: "utf8",
    }).trim();

    // Advance main with an unrelated commit
    execFileSync("git", ["checkout", "main"], { cwd: tmpDir });
    fs.writeFileSync(path.join(tmpDir, "unrelated-main.ts"), "export const hugeMainChange = true;\n");
    execFileSync("git", ["add", "."], { cwd: tmpDir });
    execFileSync("git", ["commit", "-m", "unrelated main commit"], { cwd: tmpDir });
    const newMainSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: tmpDir,
      encoding: "utf8",
    }).trim();

    // Rebase feature branch onto new main
    execFileSync("git", ["checkout", "feat/branch"], { cwd: tmpDir });
    execFileSync("git", ["rebase", "main"], { cwd: tmpDir });
    const rebasedHeadSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: tmpDir,
      encoding: "utf8",
    }).trim();

    const extracted = extractDiffFromGit({
      workspaceRoot: tmpDir,
      baseSha: newMainSha,
      headSha: rebasedHeadSha,
      previousReviewedSha: prevReviewedSha,
      excludeGlobs: [],
    });

    assert.equal(extracted.mode, "full");
    assert.deepEqual(extracted.changedFiles, ["feature.ts"]);
    assert.ok(!extracted.rawDiff.includes("unrelated-main.ts"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
