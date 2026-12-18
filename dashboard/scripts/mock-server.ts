/**
 * Local mock server for the dashboard.
 *
 * Runs the real Worker (`src/worker.ts`) inside Node with:
 *   - an in-process fake of api.github.com and github.com/login/oauth/* (no network),
 *   - an in-memory CONFIG_KV,
 *   - `public/` served as the ASSETS binding,
 *   - throwaway secrets that are generated per process (never real credentials).
 *
 * Usage (standalone):
 *   node scripts/mock-server.ts --port 8788 --fixture default
 *
 * Scenario control (for manual / agent-browser checks):
 *   POST /__mock/control  {"revokeAllTokens":true}
 *   POST /__mock/control  {"failures":[{"status":429,"match":"/orgs/"}]}
 *   POST /__mock/control  {"reset":true}
 *   GET  /__mock/state
 *
 * Tests import `startMockServer()` and drive the same `scenario` object directly.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import nacl from "tweetnacl";
import worker, { type Env } from "../src/worker.ts";
import { buildCallerWorkflowYaml } from "../src/workflow-template.ts";
import { buildFixture, type FixtureName, type MockRepo } from "./mock-fixtures.ts";

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const ORG = "TamaT-LLC";
const ACTION_REPO = "TamaT-LLC/ai-code-review";
const LATEST_SHA = "0123456789abcdef0123456789abcdef01234567";
const OLD_SHA = "fedcba9876543210fedcba9876543210fedcba98";

export interface MockFailureRule {
  /** HTTP status to return, or "network" to make fetch() throw like a dropped connection. */
  status: number | "network";
  /** Substring or regex source matched against "<METHOD> <path>". Omit to match all GitHub API calls. */
  match?: string;
  /** Number of times this rule fires before it is removed. Omit for unlimited. */
  times?: number;
  /** GitHub-style message body. */
  message?: string;
  /** Extra response headers (e.g. x-ratelimit-remaining). */
  headers?: Record<string, string>;
}

export interface MockScenario {
  fixture: FixtureName;
  repos: MockRepo[];
  people: Array<{ login: string; role: "member" | "collaborator" }>;
  viewerLogin: string;
  viewerIsMember: boolean;
  /** token -> valid? */
  tokens: Map<string, boolean>;
  failures: MockFailureRule[];
  /** Artificial latency per path regex, in ms. */
  delays: Array<{ match: string; ms: number }>;
  /** OAuth token exchange behaviour. */
  oauthExchange: "ok" | "bad_verification_code" | "network" | "server_error";
  writes: Array<{ method: string; path: string }>;
  calls: Array<{ method: string; path: string; token: string | null }>;
}

export function createScenario(fixture: FixtureName): MockScenario {
  const fx = buildFixture(fixture);
  return {
    fixture,
    repos: fx.repos,
    people: fx.people,
    viewerLogin: fx.viewerLogin,
    viewerIsMember: true,
    tokens: new Map(),
    failures: [],
    delays: [],
    oauthExchange: "ok",
    writes: [],
    calls: [],
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

function avatarFor(origin: string, login: string): string {
  return `${origin}/__mock/avatar/${encodeURIComponent(login)}.svg`;
}

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

const RECIPIENT_KEYPAIR = nacl.box.keyPair();

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function workflowFor(repo: MockRepo): string | null {
  switch (repo.state) {
    case "active":
    case "paused":
    case "pending":
      return repo.state === "pending" ? null : buildCallerWorkflowYaml({ actionRepo: ACTION_REPO });
    case "outdated":
      return buildCallerWorkflowYaml({ actionRepo: ACTION_REPO, pinnedSha: OLD_SHA });
    default:
      return null;
  }
}

export function createMockGitHubFetch(scenario: MockScenario, origin: () => string) {
  return async function mockFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const method = (init?.method ?? req.method ?? "GET").toUpperCase();

    // --- OAuth token exchange ---
    if (url.hostname === "github.com" && url.pathname === "/login/oauth/access_token") {
      if (scenario.oauthExchange === "network") throw new TypeError("fetch failed");
      if (scenario.oauthExchange === "server_error") {
        return new Response("<html>Unicorn</html>", { status: 502 });
      }
      if (scenario.oauthExchange === "bad_verification_code") {
        return json(200, { error: "bad_verification_code" });
      }
      const token = `mock_tok_${randomBytes(6).toString("hex")}`;
      scenario.tokens.set(token, true);
      return json(200, { access_token: token, token_type: "bearer", scope: "repo,workflow,read:org" });
    }

    if (url.hostname !== "api.github.com") {
      throw new TypeError(`mock-server: blocked outbound request to ${url.href}`);
    }

    const path = url.pathname + url.search;
    const auth = (init?.headers as Record<string, string> | undefined)?.authorization ??
      req.headers.get("authorization");
    const token = auth?.replace(/^Bearer\s+/i, "") ?? null;
    scenario.calls.push({ method, path, token });
    // Token validity is decided when the request arrives (like GitHub), so a slow
    // request started before revocation can still succeed -> lets tests produce stale responses.
    const tokenValidAtArrival = Boolean(token && scenario.tokens.get(token) === true);

    for (const d of scenario.delays) {
      if (new RegExp(d.match).test(`${method} ${path}`)) await sleep(d.ms);
    }

    for (const rule of [...scenario.failures]) {
      if (rule.match && !new RegExp(rule.match).test(`${method} ${path}`)) continue;
      if (rule.times !== undefined) {
        rule.times -= 1;
        if (rule.times <= 0) scenario.failures.splice(scenario.failures.indexOf(rule), 1);
      }
      if (rule.status === "network") throw new TypeError("fetch failed: ECONNRESET");
      return json(
        rule.status,
        { message: rule.message ?? `Mock failure ${rule.status}`, documentation_url: "https://docs.github.com" },
        rule.headers
      );
    }

    if (!tokenValidAtArrival) {
      return json(401, {
        message: "Bad credentials",
        documentation_url: "https://docs.github.com/rest",
        status: "401",
      });
    }

    const segs = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const repoByName = (name: string) => scenario.repos.find((r) => r.name === name);
    const o = origin();

    // GET /user
    if (method === "GET" && url.pathname === "/user") {
      return json(200, { login: scenario.viewerLogin, name: "Mock Viewer", avatar_url: avatarFor(o, scenario.viewerLogin) });
    }
    // GET /orgs/:org/memberships/:login
    if (method === "GET" && segs[0] === "orgs" && segs[2] === "memberships") {
      if (!scenario.viewerIsMember) return json(404, { message: "Not Found" });
      return json(200, { state: "active", role: "admin" });
    }
    // GET /orgs/:org/repos
    if (method === "GET" && segs[0] === "orgs" && segs[2] === "repos") {
      const page = Number(url.searchParams.get("page") ?? "1");
      const per = Number(url.searchParams.get("per_page") ?? "30");
      const slice = scenario.repos.slice((page - 1) * per, page * per);
      return json(
        200,
        slice.map((r) => ({
          name: r.name,
          full_name: `${ORG}/${r.name}`,
          private: r.private,
          archived: r.archived,
          default_branch: "main",
          pushed_at: r.pushedAt,
          description: r.description,
          html_url: `https://github.com/${ORG}/${r.name}`,
        }))
      );
    }
    if (method === "GET" && segs[0] === "orgs" && segs[2] === "members") {
      return json(
        200,
        scenario.people
          .filter((p) => p.role === "member")
          .map((p) => ({ login: p.login, avatar_url: avatarFor(o, p.login), html_url: `https://github.com/${p.login}` }))
      );
    }
    if (method === "GET" && segs[0] === "orgs" && segs[2] === "outside_collaborators") {
      return json(
        200,
        scenario.people
          .filter((p) => p.role === "collaborator")
          .map((p) => ({ login: p.login, avatar_url: avatarFor(o, p.login), html_url: `https://github.com/${p.login}` }))
      );
    }
    if (method === "GET" && segs[0] === "search") {
      return json(200, { items: [] });
    }

    if (segs[0] === "repos") {
      const repoName = segs[2] ?? "";
      if (`${segs[1]}/${repoName}` === ACTION_REPO && segs[3] === "commits") {
        return json(200, { sha: LATEST_SHA });
      }
      const repo = repoByName(repoName);
      if (!repo) return json(404, { message: "Not Found" });
      const rest = segs.slice(3);

      if (method === "GET" && rest.length === 0) return json(200, { default_branch: "main" });

      if (method === "GET" && rest[0] === "contents") {
        const filePath = rest.slice(1).join("/");
        if (filePath === ".github/workflows/ai-review.yml") {
          const wf = workflowFor(repo);
          return wf ? json(200, { content: b64(wf), encoding: "base64" }) : json(404, { message: "Not Found" });
        }
        return json(404, { message: "Not Found" });
      }
      if (rest[0] === "actions" && rest[1] === "variables") {
        if (method === "GET") {
          const variables = [
            { name: "AI_REVIEW_ENABLED", value: repo.state === "paused" ? "false" : "true" },
            { name: "AI_REVIEW_ALLOWED_AUTHORS", value: repo.allowedAuthors },
          ];
          if (repo.hasWif) {
            variables.push(
              { name: "ANTHROPIC_ORGANIZATION_ID", value: "mock-org" },
              { name: "ANTHROPIC_FEDERATION_RULE_ID", value: "mock-rule" }
            );
          }
          return json(200, { variables });
        }
        scenario.writes.push({ method, path: url.pathname });
        const body = JSON.parse(String(init?.body ?? "{}")) as { name?: string; value?: string };
        if (body.name === "AI_REVIEW_ENABLED") {
          if (body.value === "false" && repo.state === "active") repo.state = "paused";
          if (body.value === "true" && repo.state === "paused") repo.state = "active";
        }
        if (body.name === "AI_REVIEW_ALLOWED_AUTHORS" && body.value) repo.allowedAuthors = body.value;
        return new Response(null, { status: 204 });
      }
      if (rest[0] === "actions" && rest[1] === "secrets") {
        if (method === "GET" && rest[2] === "public-key") {
          return json(200, { key_id: "mock-key", key: Buffer.from(RECIPIENT_KEYPAIR.publicKey).toString("base64") });
        }
        if (method === "GET") {
          return json(200, { secrets: repo.hasGemini ? [{ name: "GEMINI_API_KEY" }] : [] });
        }
        scenario.writes.push({ method, path: url.pathname });
        repo.hasGemini = true;
        return new Response(null, { status: 201 });
      }
      if (rest[0] === "pulls" && method === "GET" && rest.length === 1) {
        return json(
          200,
          repo.state === "pending"
            ? [{ number: repo.prNumber ?? 1, html_url: `https://github.com/${ORG}/${repo.name}/pull/${repo.prNumber ?? 1}`, head: { sha: LATEST_SHA } }]
            : []
        );
      }
      if (rest[0] === "pulls" && rest[2] === "merge" && method === "PUT") {
        scenario.writes.push({ method, path: url.pathname });
        repo.state = "active";
        return json(200, { merged: true });
      }
      if (rest[0] === "git") {
        if (method === "GET" && rest[1] === "ref") return json(200, { object: { sha: LATEST_SHA } });
        if (method === "GET" && rest[1] === "commits") return json(200, { tree: { sha: "tree0" } });
        scenario.writes.push({ method, path: url.pathname });
        if (method === "POST" && rest[1] === "trees") return json(201, { sha: "tree1" });
        if (method === "POST" && rest[1] === "commits") return json(201, { sha: "commit1" });
        if (method === "PATCH" && rest[1] === "refs") {
          repo.state = "active";
          return json(200, { object: { sha: "commit1" } });
        }
        if (method === "DELETE") return new Response(null, { status: 204 });
        if (method === "POST" && rest[1] === "refs") return json(201, {});
      }
    }

    return json(404, { message: `mock-server: unhandled ${method} ${path}` });
  };
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

async function serveAsset(request: Request): Promise<Response> {
  const url = new URL(request.url);
  let rel = decodeURIComponent(url.pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  const filePath = normalize(join(PUBLIC_DIR, rel));
  if (!filePath.startsWith(PUBLIC_DIR)) return new Response("Forbidden", { status: 403 });
  try {
    const body = await readFile(filePath);
    return new Response(body, {
      headers: { "content-type": MIME[extname(filePath)] ?? "application/octet-stream" },
    });
  } catch {
    return new Response("Not Found", { status: 404 });
  }
}

function avatarSvg(login: string): string {
  let h = 0;
  for (const ch of login) h = (h * 31 + ch.charCodeAt(0)) % 360;
  const letter = (login[0] ?? "?").toUpperCase().replace(/[<&>]/g, "?");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="hsl(${h},55%,45%)"/><text x="32" y="42" font-size="30" text-anchor="middle" fill="#fff" font-family="sans-serif">${letter}</text></svg>`;
}

export function createMockEnv(): Env & { CONFIG_KV: NonNullable<Env["CONFIG_KV"]> } {
  const kv = new Map<string, string>();
  return {
    ASSETS: { fetch: serveAsset },
    CONFIG_KV: {
      async get(k: string) {
        return kv.get(k) ?? null;
      },
      async put(k: string, v: string) {
        kv.set(k, v);
      },
    },
    ALLOWED_GITHUB_ORG: ORG,
    ACTION_REPO,
    // Throwaway, per-process values: these are NOT real OAuth credentials.
    GITHUB_CLIENT_ID: "mock-client-id",
    GITHUB_CLIENT_SECRET: `mock-client-secret-${randomBytes(8).toString("hex")}`,
    SESSION_SECRET: `mock-session-secret-${randomBytes(16).toString("hex")}`,
  };
}

async function toWebRequest(req: IncomingMessage, origin: string): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else if (v !== undefined) headers.set(k, v);
  }
  const method = req.method ?? "GET";
  return new Request(new URL(req.url ?? "/", origin), {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : Buffer.concat(chunks),
  });
}

async function sendWebResponse(res: ServerResponse, response: Response): Promise<void> {
  const setCookies = response.headers.getSetCookie();
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((v, k) => {
    if (k !== "set-cookie") headers[k] = v;
  });
  if (setCookies.length) headers["set-cookie"] = setCookies;
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

export interface MockServerHandle {
  url: string;
  scenario: MockScenario;
  env: Env;
  setFixture(name: FixtureName): void;
  reset(): void;
  close(): Promise<void>;
}

export async function startMockServer(opts: { port?: number; fixture?: FixtureName } = {}): Promise<MockServerHandle> {
  let scenario = createScenario(opts.fixture ?? "default");
  let origin = "http://127.0.0.1";
  const env = createMockEnv();
  const ghFetch = createMockGitHubFetch(
    new Proxy({} as MockScenario, {
      get: (_t, p) => (scenario as unknown as Record<string | symbol, unknown>)[p],
      set: (_t, p, v) => {
        (scenario as unknown as Record<string | symbol, unknown>)[p] = v;
        return true;
      },
    }),
    () => origin
  );
  globalThis.fetch = ghFetch as typeof fetch;

  const server: Server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", origin);

      if (url.pathname.startsWith("/__mock/avatar/")) {
        const login = decodeURIComponent(url.pathname.slice("/__mock/avatar/".length).replace(/\.svg$/, ""));
        res.writeHead(200, { "content-type": "image/svg+xml" });
        res.end(avatarSvg(login));
        return;
      }
      if (url.pathname === "/__mock/oauth/authorize") {
        // Stand-in for github.com/login/oauth/authorize: immediately "approve".
        const redirectUri = url.searchParams.get("redirect_uri") ?? `${origin}/auth/callback`;
        const back = new URL(redirectUri);
        back.searchParams.set("code", `mock_code_${randomBytes(4).toString("hex")}`);
        back.searchParams.set("state", url.searchParams.get("state") ?? "");
        res.writeHead(302, { location: back.toString() });
        res.end();
        return;
      }
      if (url.pathname === "/__mock/control" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (body.reset) scenario = createScenario(body.fixture ?? scenario.fixture);
        else if (body.fixture) scenario = { ...createScenario(body.fixture), tokens: scenario.tokens };
        if (body.revokeAllTokens) for (const k of scenario.tokens.keys()) scenario.tokens.set(k, false);
        if (Array.isArray(body.failures)) scenario.failures = body.failures;
        if (Array.isArray(body.delays)) scenario.delays = body.delays;
        if (typeof body.viewerIsMember === "boolean") scenario.viewerIsMember = body.viewerIsMember;
        if (body.oauthExchange) scenario.oauthExchange = body.oauthExchange;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url.pathname === "/__mock/state") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            fixture: scenario.fixture,
            writes: scenario.writes,
            calls: scenario.calls.length,
            tokens: [...scenario.tokens.values()],
          })
        );
        return;
      }

      const request = await toWebRequest(req, origin);
      let response = await worker.fetch(request, env);

      // Keep the OAuth dance on localhost: rewrite the github.com authorize redirect.
      const loc = response.headers.get("location");
      if (loc?.startsWith("https://github.com/login/oauth/authorize")) {
        const target = new URL(loc);
        const local = new URL("/__mock/oauth/authorize", origin);
        local.search = target.search;
        const headers = new Headers(response.headers);
        headers.set("location", local.toString());
        response = new Response(null, { status: response.status, headers });
      }
      await sendWebResponse(res, response);
    } catch (err) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`mock-server crash: ${(err as Error).stack}`);
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : opts.port;
  origin = `http://127.0.0.1:${port}`;

  return {
    url: origin,
    get scenario() {
      return scenario;
    },
    env,
    setFixture(name: FixtureName) {
      scenario = { ...createScenario(name), tokens: scenario.tokens };
    },
    reset() {
      scenario = createScenario(scenario.fixture);
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === normalize(process.argv[1])) {
  const args = process.argv.slice(2);
  const port = Number(args[args.indexOf("--port") + 1] || 8788);
  const fixture = (args.includes("--fixture") ? args[args.indexOf("--fixture") + 1] : "default") as FixtureName;
  const handle = await startMockServer({ port, fixture });
  console.log(`mock dashboard listening on ${handle.url} (fixture=${fixture})`);
}
