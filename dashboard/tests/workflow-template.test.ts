import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCallerWorkflowYaml,
  buildDisabledCodeRabbitYaml,
  inspectInstalledWorkflowContent,
} from "../src/workflow-template.ts";

test("buildCallerWorkflowYaml defaults to @v1 floating major tag so engine updates require zero rotation", () => {
  const sha = "a".repeat(40);
  const yaml = buildCallerWorkflowYaml({
    actionRepo: "TamaT-LLC/ai-code-review",
  });

  assert.ok(yaml.includes("uses: TamaT-LLC/ai-code-review@v1"));
  assert.ok(yaml.includes("enabled: ${{ vars.AI_REVIEW_ENABLED }}"));
  assert.ok(yaml.includes("allowed_authors: ${{ vars.AI_REVIEW_ALLOWED_AUTHORS }}"));

  const inspected = inspectInstalledWorkflowContent(yaml, "TamaT-LLC/ai-code-review", sha);
  assert.equal(inspected.pinnedRef, "v1");
  assert.equal(inspected.supportsAuthorFilter, true);
  assert.equal(inspected.isUpToDate, true);
});

test("buildCallerWorkflowYaml supports 40-char SHA pinning for strict actions-policy repositories", () => {
  const sha = "b".repeat(40);
  const yaml = buildCallerWorkflowYaml({
    actionRepo: "TamaT-LLC/ai-code-review",
    pinnedSha: sha,
  });

  assert.ok(yaml.includes(`uses: TamaT-LLC/ai-code-review@${sha} # v1`));

  const strictInspected = inspectInstalledWorkflowContent(yaml, "TamaT-LLC/ai-code-review", sha, {
    requiresShaPinning: true,
  });
  assert.equal(strictInspected.pinnedRef, sha);
  assert.equal(strictInspected.isUpToDate, true);

  // On a normal repo without actions-policy.json, an old SHA-pinned workflow is flagged to migrate to @v1
  const normalInspected = inspectInstalledWorkflowContent(yaml, "TamaT-LLC/ai-code-review", sha, {
    requiresShaPinning: false,
  });
  assert.equal(normalInspected.isUpToDate, false);
});

test("buildDisabledCodeRabbitYaml preserves existing path_filters while disabling auto_review", () => {
  const existing = `language: ja-JP
reviews:
  path_filters:
    - "!tools/statechart/**"
`;
  const merged = buildDisabledCodeRabbitYaml(existing);
  assert.ok(merged.includes("auto_review:\n    enabled: false"));
  assert.ok(merged.includes('"!tools/statechart/**"'));
});
