import assert from "node:assert/strict";
import test from "node:test";
import { parseExcludeGlobsFromYaml } from "../src/config-loader.ts";
import {
  annotateUnifiedDiffWithRightLines,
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
