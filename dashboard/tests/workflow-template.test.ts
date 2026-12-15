import assert from "node:assert/strict";
import test from "node:test";
import {
  buildCallerWorkflowYaml,
  buildDisabledCodeRabbitYaml,
  inspectInstalledWorkflowContent,
} from "../src/workflow-template.ts";

test("buildCallerWorkflowYaml pins 40-char SHA and wires enabled & allowed_authors", () => {
  const sha = "a".repeat(40);
  const yaml = buildCallerWorkflowYaml({
    actionRepo: "TamaT-LLC/ai-code-review",
    pinnedSha: sha,
  });

  assert.ok(yaml.includes(`uses: TamaT-LLC/ai-code-review@${sha} # v1`));
  assert.ok(yaml.includes("enabled: ${{ vars.AI_REVIEW_ENABLED }}"));
  assert.ok(yaml.includes("allowed_authors: ${{ vars.AI_REVIEW_ALLOWED_AUTHORS }}"));

  const inspected = inspectInstalledWorkflowContent(yaml, "TamaT-LLC/ai-code-review", sha);
  assert.equal(inspected.pinnedRef, sha);
  assert.equal(inspected.supportsAuthorFilter, true);
  assert.equal(inspected.isUpToDate, true);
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
