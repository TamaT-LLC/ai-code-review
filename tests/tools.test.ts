import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { executeReadOnlyTool, resolveSafeRepoPath } from "../src/tools.ts";

test("resolveSafeRepoPath blocks traversal and sensitive files", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-review-tools-"));
  fs.writeFileSync(path.join(tmpDir, "safe.ts"), "export const ok = true;\n");
  fs.writeFileSync(path.join(tmpDir, ".env"), "SECRET=123\n");
  fs.mkdirSync(path.join(tmpDir, ".git"));
  fs.writeFileSync(path.join(tmpDir, ".git", "config"), "[core]\n");

  try {
    const resolved = resolveSafeRepoPath(tmpDir, "safe.ts");
    assert.ok(resolved.endsWith("safe.ts"));

    assert.throws(() => resolveSafeRepoPath(tmpDir, "../etc/passwd"), /escapes repository root/);
    assert.throws(() => resolveSafeRepoPath(tmpDir, ".env"), /Access denied/);
    assert.throws(() => resolveSafeRepoPath(tmpDir, ".env.local"), /Access denied/);
    assert.throws(() => resolveSafeRepoPath(tmpDir, ".git/config"), /Access denied/);
    assert.throws(() => resolveSafeRepoPath(tmpDir, "keys/prod.pem"), /Access denied/);

    const readOut = executeReadOnlyTool(tmpDir, "read_repo_file", { path: "safe.ts" });
    assert.ok(readOut.includes("1: export const ok = true;"));

    const blockedOut = executeReadOnlyTool(tmpDir, "read_repo_file", { path: ".env" });
    assert.ok(blockedOut.startsWith("Error: Access denied"));

    const listOut = executeReadOnlyTool(tmpDir, "list_repo_files", { directory: "." });
    assert.ok(listOut.includes("safe.ts"));
    assert.ok(!listOut.includes(".env"));
    assert.ok(!listOut.includes(".git"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
