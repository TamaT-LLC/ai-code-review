# TamaT AI Code Review

CodeRabbit 代替として設計された、低コスト・レート制限ゼロの GitHub Actions 向け AI コードレビュー Composite Action です。

| 初回・高リスク変更（`claude-opus-5-5` へ自動振分） | 再 push 増分レビュー（`gemini-4-neon` へ自動振分） |
| --- | --- |
| ![Opus 5.5 による初回フルレビュー出力](docs/images/review-opus.png) | ![Gemini 4 Neon による増分レビュー出力](docs/images/review-neon.png) |

## 主な特徴

- **2モデル自動ルーティング（Opus 5.5 × Gemini 4 Neon）**
  - 初回 PR で中〜大規模（既定 120行以上）または高リスクパス（認証・DB・スキーマ・状態機械・IPC 等）を含む場合 → **`claude-opus-5-5`**（Prompt Caching 有効）
  - 再 push 時の増分レビュー（`synchronize`）および小規模 PR → **`gemini-4-neon`**（`thinkingLevel: LOW/MEDIUM`）
  - **自動フォールバック**: Anthropic がクレジット上限（`402` / `429` / Billing Cap）に達した場合、エラー終了せず **`gemini-4-neon`（`thinkingLevel: HIGH`）** に自動切替
- **増分 Diff 追跡（`<!-- ai-review-sha: ... -->`）**
  - 2回目以降の push では前回レビュー済みコミットからの増分と未解決スレッドのみを確認し、トークン浪費を削減
- **既存規約・設定の自動継承**
  - リポジトリの `AGENTS.md` / `CLAUDE.md` / `GEMINI.md` を自動読み込み
  - `.ai-review.yaml` に加え、既存の `.coderabbit.yaml` の `reviews.path_filters`（`!glob`）も自動継承
- **ノイズ抑制＆AI修正連携**
  - `critical` / `major` のみをインラインコメント（```` ```suggestion ```` 付き）として投稿し、`minor` は折りたたみに格納
  - 末尾に `🤖 Prompt for AI Agent` とモデル・トークン・推定クレジット消費額を表示
- **セキュリティ設計**
  - **Anthropic Workload Identity Federation（OIDC キーレス認証）対応**: 静的な `ANTHROPIC_API_KEY` を保存せず、GitHub Actions の OIDC JWT を短命トークン（`sk-ant-oat01-...`）へ都度交換して認証可能（従来の `ANTHROPIC_API_KEY` とも互換）
  - `pull_request` トリガー限定（Fork PR 自動遮断）、`@ai-review` コメントは `OWNER` / `MEMBER` / `COLLABORATOR` 限定
  - CI エージェントはシェル実行権限を持たず、ワークスペース内に制限された Read-only ツールのみ利用可能

## クイックスタート

```bash
./scripts/install-to-repo.sh TamaT-LLC/your-repo --local-path /path/to/your-repo
```

### Anthropic ID 連携（WIF / キーレス認証）の設定項目

GitHub リポジトリ（または Organization）の **Actions Variables** に以下を設定すると、静的 `ANTHROPIC_API_KEY` なしで認証されます（ワークフローに `permissions: id-token: write` が必要）。

- `ANTHROPIC_ORGANIZATION_ID`（組織 UUID）
- `ANTHROPIC_FEDERATION_RULE_ID`（`fdrl_...`）
- `ANTHROPIC_SERVICE_ACCOUNT_ID`（`svac_...`・任意）
- `ANTHROPIC_WORKSPACE_ID`（`wrkspc_...`・ルールが複数ワークスペースに跨る場合）

## PR コメントコマンド

- `@ai-review` — 自動ルーティングで再レビュー
- `@ai-review opus` — `claude-opus-5-5` を明示指定してレビュー
- `@ai-review neon` — `gemini-4-neon` を明示指定してレビュー
- `@ai-review full` — 前回 SHA を無視して PR 全体のフルレビューを実行
