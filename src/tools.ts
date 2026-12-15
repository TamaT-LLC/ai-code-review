import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const BLOCKED_PATH_PATTERNS = [
  /(^|\/)\.git(\/|$)/,
  /(^|\/)\.env(\.|$)/i,
  /\.(pem|key|p12|pfx|jks)$/i,
  /(^|\/)(id_rsa|id_ed25519|credentials\.json|service-account.*\.json)$/i,
];

const MAX_READ_LINES = 200;
const MAX_GREP_LINES = 80;
const MAX_LIST_ENTRIES = 120;

export interface ToolDefinition {
  name: "read_repo_file" | "grep_repo" | "list_repo_files";
  description: string;
  parameters: Record<string, unknown>;
}

export const REPO_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "read_repo_file",
    description:
      "Read a line slice (max 200 lines) of an existing file inside the repository to verify types, callers, or invariants.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative POSIX path from repository root" },
        start_line: { type: "integer", description: "1-based start line (default 1)" },
        end_line: { type: "integer", description: "1-based inclusive end line (max start_line + 199)" },
      },
      required: ["path"],
    },
  },
  {
    name: "grep_repo",
    description:
      "Search tracked repository files with git grep (fixed-string or basic pattern) to inspect callers, usages, or definitions.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Search string or regex pattern" },
        path_prefix: {
          type: "string",
          description: "Optional subdirectory or file path to narrow the search",
        },
      },
      required: ["pattern"],
    },
  },
  {
    name: "list_repo_files",
    description: "List entries in a repository directory to understand module structure.",
    parameters: {
      type: "object",
      properties: {
        directory: {
          type: "string",
          description: "Relative directory path (empty or '.' for repository root)",
        },
      },
    },
  },
];

export function resolveSafeRepoPath(workspaceRoot: string, relPath: string): string {
  const realRoot = fs.realpathSync(workspaceRoot);
  const cleaned = relPath.replace(/\\/g, "/").replace(/^\/+/, "");

  if (cleaned.includes("\0")) {
    throw new Error("Null byte in path is not allowed.");
  }

  for (const blocked of BLOCKED_PATH_PATTERNS) {
    if (blocked.test(cleaned)) {
      throw new Error(`Access denied for sensitive path: ${relPath}`);
    }
  }

  const candidate = path.resolve(realRoot, cleaned || ".");
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Path escapes repository root: ${relPath}`);
  }

  if (fs.existsSync(candidate)) {
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(`${realRoot}${path.sep}`)) {
      throw new Error(`Symlink escapes repository root: ${relPath}`);
    }
    const relReal = path.relative(realRoot, realCandidate).replace(/\\/g, "/");
    for (const blocked of BLOCKED_PATH_PATTERNS) {
      if (blocked.test(relReal)) {
        throw new Error(`Access denied for sensitive target: ${relPath}`);
      }
    }
    return realCandidate;
  }

  return candidate;
}

export function executeReadOnlyTool(
  workspaceRoot: string,
  name: string,
  args: Record<string, unknown>
): string {
  const treeRef = (process.env.AI_REVIEW_GIT_TREE_REF || "").trim();

  try {
    if (name === "read_repo_file") {
      const relPath = String(args.path ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
      if (!relPath) return "Error: 'path' is required.";
      const safePath = resolveSafeRepoPath(workspaceRoot, relPath);
      const startLine = Math.max(1, Number(args.start_line ?? 1) || 1);
      const requestedEnd = Number(args.end_line ?? startLine + MAX_READ_LINES - 1) || startLine + MAX_READ_LINES - 1;
      const endLine = Math.min(requestedEnd, startLine + MAX_READ_LINES - 1);

      let content: string;
      if (treeRef && /^[0-9a-f]{40}$/i.test(treeRef)) {
        try {
          content = execFileSync("git", ["show", `${treeRef}:${relPath}`], {
            cwd: workspaceRoot,
            encoding: "utf8",
            maxBuffer: 4 * 1024 * 1024,
          });
        } catch {
          return `Error: File not found at ${treeRef.slice(0, 7)}: ${relPath}`;
        }
      } else {
        if (!fs.existsSync(safePath) || !fs.statSync(safePath).isFile()) {
          return `Error: File not found: ${relPath}`;
        }
        content = fs.readFileSync(safePath, "utf8");
      }

      const lines = content.split(/\r?\n/);
      const slice = lines.slice(startLine - 1, endLine);
      const numbered = slice.map((l, idx) => `${startLine + idx}: ${l}`).join("\n");
      return `File: ${relPath} (lines ${startLine}-${Math.min(endLine, lines.length)} of ${lines.length})\n${numbered}`;
    }

    if (name === "grep_repo") {
      const pattern = String(args.pattern ?? "").trim();
      if (!pattern) return "Error: 'pattern' is required.";
      const pathPrefix = args.path_prefix ? String(args.path_prefix).trim() : "";

      const useTreeRef = Boolean(treeRef && /^[0-9a-f]{40}$/i.test(treeRef));
      const grepArgs = ["grep", "-n", "-I", "--max-count=20", "-F", "-e", pattern];
      if (useTreeRef) {
        grepArgs.push(treeRef);
      }
      if (pathPrefix) {
        // Validate pathPrefix does not escape workspace or point to blocked paths
        resolveSafeRepoPath(workspaceRoot, pathPrefix);
        grepArgs.push("--", pathPrefix);
      } else {
        grepArgs.push("--", ".");
      }

      try {
        const out = execFileSync("git", grepArgs, {
          cwd: workspaceRoot,
          encoding: "utf8",
          maxBuffer: 4 * 1024 * 1024,
        });
        const treePrefix = useTreeRef ? `${treeRef}:` : "";
        const lines = out
          .split(/\r?\n/)
          .filter((l) => l.length > 0)
          .map((l) => (treePrefix && l.startsWith(treePrefix) ? l.slice(treePrefix.length) : l))
          .filter((l) => {
            const filePart = l.split(":")[0] ?? "";
            return !BLOCKED_PATH_PATTERNS.some((re) => re.test(filePart));
          });
        if (lines.length === 0) return "No matches found.";
        const clipped = lines.slice(0, MAX_GREP_LINES).join("\n");
        return lines.length > MAX_GREP_LINES
          ? `${clipped}\n... (${lines.length - MAX_GREP_LINES} more matches omitted)`
          : clipped;
      } catch (e: unknown) {
        // git grep exits with code 1 when no matches are found
        if ((e as { status?: number }).status === 1) {
          return "No matches found.";
        }
        throw e;
      }
    }

    if (name === "list_repo_files") {
      const dir = String(args.directory ?? ".");
      const safeDir = resolveSafeRepoPath(workspaceRoot, dir);
      const useTreeRef = Boolean(treeRef && /^[0-9a-f]{40}$/i.test(treeRef));

      if (useTreeRef) {
        const cleanedDir = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        const treeSpec =
          !cleanedDir || cleanedDir === "." ? treeRef : `${treeRef}:${cleanedDir}`;
        try {
          const out = execFileSync("git", ["ls-tree", treeSpec], {
            cwd: workspaceRoot,
            encoding: "utf8",
            maxBuffer: 4 * 1024 * 1024,
          });
          const entries = out
            .split(/\r?\n/)
            .filter((l) => l.length > 0)
            .map((line) => {
              const tabIdx = line.indexOf("\t");
              const meta = tabIdx >= 0 ? line.slice(0, tabIdx) : "";
              const entryName = tabIdx >= 0 ? line.slice(tabIdx + 1) : line;
              const objType = meta.split(/\s+/)[1] ?? "blob";
              return { entryName, isDir: objType === "tree" };
            })
            .filter((e) => !BLOCKED_PATH_PATTERNS.some((re) => re.test(e.entryName)))
            .slice(0, MAX_LIST_ENTRIES)
            .map((e) => (e.isDir ? `${e.entryName}/` : e.entryName));
          return entries.join("\n") || "(empty directory)";
        } catch {
          return `Error: Directory not found at ${treeRef.slice(0, 7)}: ${dir}`;
        }
      }

      if (!fs.existsSync(safeDir) || !fs.statSync(safeDir).isDirectory()) {
        return `Error: Directory not found: ${dir}`;
      }
      const entries = fs
        .readdirSync(safeDir, { withFileTypes: true })
        .filter((d) => !BLOCKED_PATH_PATTERNS.some((re) => re.test(d.name)))
        .slice(0, MAX_LIST_ENTRIES)
        .map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
      return entries.join("\n") || "(empty directory)";
    }

    return `Error: Unknown tool '${name}'`;
  } catch (err: unknown) {
    return `Error: ${(err as Error).message}`;
  }
}
