import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

test("executeReadOnlyTool reads, greps, and lists from AI_REVIEW_GIT_TREE_REF when checked out on main", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ai-review-git-tree-"));
  const prevRef = process.env.AI_REVIEW_GIT_TREE_REF;

  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.email", "test@tamat.jp"], { cwd: tmpDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: tmpDir });

    fs.writeFileSync(path.join(tmpDir, "base.ts"), "export const version = 1;\n");
    execFileSync("git", ["add", "."], { cwd: tmpDir });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpDir });

    execFileSync("git", ["checkout", "-b", "feat/pr"], { cwd: tmpDir });
    fs.mkdirSync(path.join(tmpDir, "src"));
    fs.writeFileSync(path.join(tmpDir, "src", "feature.ts"), "export const magicToken = 42;\n");
    execFileSync("git", ["add", "."], { cwd: tmpDir });
    execFileSync("git", ["commit", "-m", "add feature"], { cwd: tmpDir });
    const prHeadSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: tmpDir,
      encoding: "utf8",
    }).trim();

    // Switch working tree back to main (simulating `issue_comment` default branch checkout)
    execFileSync("git", ["checkout", "main"], { cwd: tmpDir });
    process.env.AI_REVIEW_GIT_TREE_REF = prHeadSha;

    const readOut = executeReadOnlyTool(tmpDir, "read_repo_file", { path: "src/feature.ts" });
    assert.ok(readOut.includes("magicToken = 42"));

    const grepOut = executeReadOnlyTool(tmpDir, "grep_repo", { pattern: "magicToken" });
    assert.ok(grepOut.includes("src/feature.ts:1:export const magicToken = 42;"));
    assert.ok(!grepOut.includes(prHeadSha));

    const rootList = executeReadOnlyTool(tmpDir, "list_repo_files", { directory: "." });
    assert.ok(rootList.includes("src/"));

    const subList = executeReadOnlyTool(tmpDir, "list_repo_files", { directory: "src" });
    assert.ok(subList.includes("feature.ts"));
  } finally {
    if (prevRef === undefined) delete process.env.AI_REVIEW_GIT_TREE_REF;
    else process.env.AI_REVIEW_GIT_TREE_REF = prevRef;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
