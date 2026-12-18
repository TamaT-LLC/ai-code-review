/**
 * Deterministic fixtures for the local mock server. All names/descriptions are synthetic.
 */
export type RepoState = "active" | "outdated" | "pending" | "paused" | "uninstalled";
export type FixtureName = "default" | "long" | "many" | "empty";

export interface MockRepo {
  name: string;
  description: string;
  private: boolean;
  archived: boolean;
  pushedAt: string;
  state: RepoState;
  allowedAuthors: string;
  hasWif: boolean;
  hasGemini: boolean;
  prNumber?: number;
}

export interface Fixture {
  viewerLogin: string;
  people: Array<{ login: string; role: "member" | "collaborator" }>;
  repos: MockRepo[];
}

function day(n: number): string {
  return new Date(Date.UTC(2026, 11, 16) - n * 86_400_000).toISOString();
}

const STATES: RepoState[] = ["active", "outdated", "pending", "paused", "uninstalled"];

function repo(i: number, name: string, description: string, overrides: Partial<MockRepo> = {}): MockRepo {
  const state = STATES[i % STATES.length]!;
  return {
    name,
    description,
    private: i % 3 !== 0,
    archived: false,
    pushedAt: day(i),
    state,
    allowedAuthors: "*",
    hasWif: state !== "uninstalled",
    hasGemini: i % 2 === 0,
    prNumber: state === "pending" ? 100 + i : undefined,
    ...overrides,
  };
}

export function buildFixture(name: FixtureName): Fixture {
  const basePeople: Fixture["people"] = [
    { login: "mock-admin", role: "member" },
    { login: "alice-dev", role: "member" },
    { login: "bob-reviewer", role: "member" },
    { login: "carol-ops", role: "member" },
    { login: "external-dev", role: "collaborator" },
  ];

  if (name === "empty") {
    return { viewerLogin: "mock-admin", people: [{ login: "mock-admin", role: "member" }], repos: [] };
  }

  if (name === "long") {
    const longJa =
      "これは非常に長い日本語の説明文です。顧客向け管理画面・請求処理・通知配信・バッチ集計を含むモノレポで、複数チームが並行して開発しているため、レビュー対象者や導入状況を細かく確認する必要があります。改行されない長文でもレイアウトが崩れないことを確認します。";
    return {
      viewerLogin: "mock-admin-with-a-really-long-github-login-name",
      people: [
        ...basePeople,
        { login: "a-very-long-github-username-for-layout-testing-0001", role: "member" },
        { login: "another-extremely-long-collaborator-login-name", role: "collaborator" },
      ],
      repos: [
        repo(0, "customer-portal-and-billing-platform-monorepo-with-extremely-long-name-v2", longJa, {
          allowedAuthors: "alice-dev,bob-reviewer,carol-ops,a-very-long-github-username-for-layout-testing-0001",
        }),
        repo(1, "super-long-repository-name-without-any-hyphen-breaks-abcdefghijklmnopqrstuvwxyz0123456789", longJa),
        repo(2, "日本語リポジトリ名テスト-社内ツール群", longJa),
        repo(3, "short", "短い説明"),
        repo(4, "infra-terraform-modules-shared-across-all-production-and-staging-accounts", longJa),
        repo(5, "notification-service", ""),
      ],
    };
  }

  if (name === "many") {
    const people: Fixture["people"] = [...basePeople];
    for (let i = 0; i < 36; i += 1) {
      people.push({ login: `member-${String(i).padStart(2, "0")}`, role: i % 5 === 0 ? "collaborator" : "member" });
    }
    const repos: MockRepo[] = [];
    for (let i = 0; i < 140; i += 1) {
      repos.push(
        repo(i, `service-${String(i).padStart(3, "0")}`, i % 4 === 0 ? "API サーバー（社内向け）" : "", {
          archived: i % 17 === 16,
        })
      );
    }
    return { viewerLogin: "mock-admin", people, repos };
  }

  return {
    viewerLogin: "mock-admin",
    people: basePeople,
    repos: [
      repo(0, "web-frontend", "社内向けダッシュボードのフロントエンド"),
      repo(1, "api-gateway", "認証・課金 API のゲートウェイ"),
      repo(2, "mobile-app", "iOS / Android アプリ"),
      repo(3, "data-pipeline", "夜間バッチ集計"),
      repo(4, "docs", "開発者向けドキュメント"),
      repo(5, "infra", "Terraform"),
      repo(6, "legacy-admin", "旧管理画面", { archived: true }),
    ],
  };
}
