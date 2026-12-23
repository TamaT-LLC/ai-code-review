const state = {
  org: "",
  latestEngineSha: "",
  user: null,
  serverDefaults: {
    hasAnthropicWifDefaults: false,
    hasDefaultGeminiKey: false,
    geminiKeyMask: null,
  },
  people: [],
  authorMode: "all", // "all" | "selected"
  selectedAuthors: new Set(),
  repos: [],
  statuses: new Map(), // repoName -> RepoReviewStatus
  inspecting: new Set(),
  selectedForInstall: new Set(),
  filter: "all",
  search: "",
  hideArchived: true,
  modalRepo: null,
};

function $(id) {
  return document.getElementById(id);
}

function toast(msg, isError = false) {
  const box = document.createElement("div");
  box.className = `toast${isError ? " error" : ""}`;
  box.textContent = msg;
  $("toast-container").appendChild(box);
  setTimeout(() => box.remove(), 4200);
}

// ---------------------------------------------------------------------------
// Auth-aware API layer
//
// - Any 401 from the Worker means the sign-in is gone (missing/invalid cookie or the
//   GitHub token was revoked). The Worker has already cleared the cookie; we show a
//   single re-login prompt and NEVER auto-redirect (prevents redirect loops) and NEVER
//   auto-resend the failed request (prevents duplicate writes after re-login).
// - `session.epoch` is bumped when auth is lost so responses to requests that were
//   in flight (concurrent 401s, slow successes) are discarded as stale.
// - 403 / 429 / 5xx / network failures are NOT treated as sign-out; they surface as
//   retryable (or permission) errors.
// ---------------------------------------------------------------------------
const session = { epoch: 0, lost: false };

class ApiError extends Error {
  constructor(status, body = {}) {
    super(body.error || (status ? `HTTP ${status}` : "ネットワークエラー"));
    this.name = "ApiError";
    this.status = status;
    this.code = body.code || (status ? `http_${status}` : "network");
    this.retryable = Boolean(body.retryable);
    this.retryAfter = typeof body.retryAfter === "number" ? body.retryAfter : null;
    this.reauth = Boolean(body.reauth) || status === 401;
    /** Silent errors were already handled globally (auth lost / stale) and must not toast. */
    this.silent = Boolean(body.silent);
  }
}

const AUTH_MESSAGES = {
  github_token_invalid:
    "GitHub の認証が無効になりました（トークンの失効・取り消し）。もう一度 GitHub でサインインしてください。",
  session_invalid: "ログインセッションの有効期限が切れました。もう一度サインインしてください。",
  session_missing: "ログイン状態が確認できませんでした。もう一度サインインしてください。",
};

const CALLBACK_MESSAGES = {
  access_denied: "GitHub でのサインインがキャンセルされました。",
  state_mismatch: "サインイン手続きの有効期限が切れました。もう一度お試しください。",
  oauth_exchange_failed: "GitHub との認証コードの交換に失敗しました。もう一度サインインしてください。",
  token_invalid: "GitHub から有効なトークンを取得できませんでした。もう一度サインインしてください。",
  not_member: "この GitHub アカウントは組織の有効なメンバーではありません。",
  membership_pending:
    "組織への招待がまだ承認されていません。GitHub で招待を承認してから再度サインインしてください。",
  github_forbidden:
    "GitHub が組織情報へのアクセスを拒否しました。SSO の認可や OAuth App のアクセス制限を確認してください。",
  github_unavailable: "GitHub に一時的に接続できませんでした。時間をおいて再度サインインしてください。",
};

function isAppVisible() {
  return !$("app-view").classList.contains("hidden");
}

function closeAllModals() {
  for (const el of document.querySelectorAll(".modal-backdrop")) {
    if (el.id !== "reauth-modal") el.classList.add("hidden");
  }
}

function handleAuthLost(body = {}) {
  if (session.lost) return; // concurrent 401s -> show the prompt only once
  session.lost = true;
  session.epoch += 1;
  const message = AUTH_MESSAGES[body.code] || AUTH_MESSAGES.session_missing;
  closeAllModals();

  if (isAppVisible()) {
    // In use: keep the page visible for context, block it with a re-login dialog.
    $("reauth-message").textContent = message;
    $("reauth-modal").classList.remove("hidden");
    $("app-view").setAttribute("inert", "");
    $("reauth-login-btn").focus();
  } else {
    // Initial load: fall back to the sign-in screen with an explanation.
    showLoginView(message, "warn");
  }
}

async function api(path, options = {}) {
  if (session.lost) throw new ApiError(401, { code: "session_lost", silent: true });
  const epoch = session.epoch;
  let res;
  try {
    res = await fetch(path, {
      credentials: "same-origin",
      ...options,
      headers: {
        "content-type": "application/json",
        "x-requested-with": "tamat-dashboard",
        ...(options.headers || {}),
      },
    });
  } catch {
    if (epoch !== session.epoch) throw new ApiError(0, { code: "stale_response", silent: true });
    throw new ApiError(0, {
      code: "network",
      retryable: true,
      error: "サーバーに接続できませんでした。ネットワークを確認して再試行してください。",
    });
  }
  const data = await res.json().catch(() => ({}));
  if (epoch !== session.epoch) {
    // Response to a request issued before the session was lost: ignore it.
    throw new ApiError(res.status, { code: "stale_response", silent: true });
  }
  if (res.status === 401) {
    handleAuthLost(data);
    throw new ApiError(401, { ...data, silent: true });
  }
  if (!res.ok) {
    throw new ApiError(res.status, data);
  }
  return data;
}

function describeError(err) {
  if (err?.code === "github_rate_limited" && err.retryAfter) {
    return `${err.message}（約 ${err.retryAfter} 秒後に再試行できます）`;
  }
  if (err?.retryable) return `${err.message}（再試行できます）`;
  return err?.message || String(err);
}

/** Toasts an error unless it was already handled globally (auth lost / stale). */
function reportError(prefix, err) {
  if (err?.silent) return;
  toast(`${prefix}: ${describeError(err)}`, true);
}

function currentAllowedAuthorsValue() {
  if (state.authorMode === "all") return "*";
  if (state.selectedAuthors.size === 0) return "none";
  return [...state.selectedAuthors].join(",");
}

function deriveAuthorStateFromStatuses() {
  // Initialize global author filter UI from the first installed repository if customized
  for (const st of state.statuses.values()) {
    if (!st.workflowInstalled) continue;
    const raw = (st.allowedAuthors || "*").trim();
    if (raw && raw !== "*" && raw.toLowerCase() !== "all") {
      state.authorMode = "selected";
      state.selectedAuthors.clear();
      if (raw.toLowerCase() !== "none" && raw !== "-") {
        for (const login of raw.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)) {
          state.selectedAuthors.add(login);
          if (!state.people.some((p) => p.login.toLowerCase() === login.toLowerCase())) {
            state.people.push({
              login,
              avatarUrl: `https://github.com/${encodeURIComponent(login)}.png?size=64`,
              role: "collaborator",
              htmlUrl: `https://github.com/${encodeURIComponent(login)}`,
            });
          }
        }
      }
      renderPeople();
      updateKpis();
      return;
    }
  }
}

function classifyRepo(repo) {
  const st = state.statuses.get(repo.name);
  if (!st) return "unknown";
  if (st.openInstallPr) return "pending";
  if (!st.workflowInstalled) return "uninstalled";
  if (!st.enabled) return "paused";
  if (!st.workflowUpToDate) return "outdated";
  return "active";
}

function updateKpis() {
  let active = 0;
  let pending = 0;
  let paused = 0;
  let scanned = 0;

  for (const repo of state.repos) {
    if (state.hideArchived && repo.archived) continue;
    const st = state.statuses.get(repo.name);
    if (!st) continue;
    scanned += 1;
    if (st.openInstallPr) pending += 1;
    if (st.workflowInstalled) {
      if (st.enabled) active += 1;
      else paused += 1;
    }
  }

  const totalVisible = state.repos.filter((r) => !state.hideArchived || !r.archived).length;
  $("kpi-active").textContent = String(active);
  $("kpi-pending").textContent = String(pending);
  $("kpi-paused").textContent = String(paused);
  $("kpi-scanned").textContent = `${scanned} / ${totalVisible} 件スキャン済み`;
  $("kpi-authors").textContent =
    state.authorMode === "all" ? "全員 (*)" : `${state.selectedAuthors.size} 名のみ`;
}

function renderPeople() {
  $("mode-all-btn").classList.toggle("active", state.authorMode === "all");
  $("mode-selected-btn").classList.toggle("active", state.authorMode === "selected");

  const grid = $("people-grid");
  grid.innerHTML = "";

  for (const person of state.people) {
    const isChecked =
      state.authorMode === "all" ||
      [...state.selectedAuthors].some((x) => x.toLowerCase() === person.login.toLowerCase());

    const label = document.createElement("label");
    label.className = `person-chip${isChecked ? " selected" : ""}${
      state.authorMode === "all" ? " wildcard-dim" : ""
    }`;

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = isChecked;
    checkbox.addEventListener("change", () => {
      if (state.authorMode === "all") {
        // Switching off one person from "all" automatically enters "selected" mode with everyone else selected
        state.authorMode = "selected";
        state.selectedAuthors = new Set(
          state.people.map((p) => p.login).filter((l) => l !== person.login)
        );
      } else if (checkbox.checked) {
        state.selectedAuthors.add(person.login);
      } else {
        for (const item of [...state.selectedAuthors]) {
          if (item.toLowerCase() === person.login.toLowerCase()) {
            state.selectedAuthors.delete(item);
          }
        }
      }
      renderPeople();
      updateKpis();
    });

    const img = document.createElement("img");
    img.src = person.avatarUrl;
    img.alt = person.login;
    img.className = "avatar-sm";

    const nameSpan = document.createElement("span");
    nameSpan.textContent = `@${person.login}`;

    const roleSpan = document.createElement("span");
    roleSpan.className = "person-role";
    roleSpan.textContent = person.role === "member" ? "Member" : "Collab";

    label.append(checkbox, img, nameSpan, roleSpan);
    grid.appendChild(label);
  }
}

function getFilteredRepos() {
  const q = state.search.trim().toLowerCase();
  return state.repos.filter((r) => {
    if (state.hideArchived && r.archived) return false;
    if (q && !r.name.toLowerCase().includes(q) && !r.description.toLowerCase().includes(q)) {
      return false;
    }
    if (state.filter === "all") return true;
    const cat = classifyRepo(r);
    if (state.filter === "active") return cat === "active" || cat === "outdated";
    return cat === state.filter;
  });
}

function formatDate(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(
    d.getDate()
  ).padStart(2, "0")}`;
}

function renderRepos() {
  const tbody = $("repo-tbody");
  tbody.innerHTML = "";
  const filtered = getFilteredRepos();

  const pendingTargets = getPendingPrTargets();
  $("bulk-merge-btn").classList.toggle("hidden", pendingTargets.length === 0);
  $("bulk-merge-btn").textContent = `⚡ オープン中の導入PRを一括マージ (${pendingTargets.length}件)`;

  $("bulk-install-btn").classList.toggle("hidden", state.selectedForInstall.size === 0);
  $("bulk-install-btn").textContent = `⚡ 選択した ${state.selectedForInstall.size} 件を一括導入 / @v1切替`;

  const visibleCount = state.repos.filter((r) => !state.hideArchived || !r.archived).length;
  $("repo-count").textContent =
    filtered.length === visibleCount ? `${visibleCount} 件` : `${filtered.length} / ${visibleCount} 件`;

  if (filtered.length === 0) {
    const tr = document.createElement("tr");
    tr.className = "empty-row";
    const td = document.createElement("td");
    td.colSpan = 6;
    const box = document.createElement("div");
    box.className = "empty-state";
    const title = document.createElement("strong");
    const hint = document.createElement("span");
    if (visibleCount === 0) {
      title.textContent = "表示できるリポジトリがありません";
      hint.textContent = state.hideArchived
        ? "Organization にリポジトリがないか、すべてアーカイブ済みです。「アーカイブを非表示」を外すと確認できます。"
        : "Organization にアクセスできるリポジトリがありません。";
    } else {
      title.textContent = "条件に一致するリポジトリはありません";
      hint.textContent = "検索語やフィルターを変更してください。";
    }
    box.append(title, hint);
    td.appendChild(box);
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  for (const repo of filtered) {
    const st = state.statuses.get(repo.name);
    const isInspecting = state.inspecting.has(repo.name);
    const tr = document.createElement("tr");

    // 1. Checkbox
    const tdCheck = document.createElement("td");
    tdCheck.className = "col-check";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.disabled = Boolean(st?.workflowInstalled && st?.workflowUpToDate);
    cb.setAttribute("aria-label", `${repo.name} を一括導入の対象に選択`);
    if (cb.disabled) cb.title = "最新構成で導入済みのため選択不要です";
    cb.checked = state.selectedForInstall.has(repo.name);
    cb.addEventListener("change", () => {
      if (cb.checked) state.selectedForInstall.add(repo.name);
      else state.selectedForInstall.delete(repo.name);
      renderRepos();
    });
    tdCheck.appendChild(cb);

    // 2. Repo Info
    const tdRepo = document.createElement("td");
    tdRepo.className = "col-repo";
    const titleRow = document.createElement("div");
    titleRow.className = "repo-title-row";
    const a = document.createElement("a");
    a.href = repo.htmlUrl;
    a.target = "_blank";
    a.rel = "noreferrer";
    a.className = "repo-link";
    a.textContent = repo.name;
    const vis = document.createElement("span");
    vis.className = "vis-badge";
    vis.textContent = repo.private ? "Private" : "Public";
    const dateSpan = document.createElement("span");
    dateSpan.className = "kpi-sub";
    dateSpan.textContent = formatDate(repo.pushedAt);
    titleRow.append(a, vis, dateSpan);
    tdRepo.appendChild(titleRow);
    if (repo.description) {
      const desc = document.createElement("div");
      desc.className = "repo-desc";
      desc.textContent = repo.description;
      desc.title = repo.description;
      tdRepo.appendChild(desc);
    }

    // 3. Status
    const tdStatus = document.createElement("td");
    tdStatus.dataset.label = "ステータス";
    if (!st) {
      tdStatus.innerHTML = `<span class="status-badge status-none">${
        isInspecting ? "確認中..." : "未確認"
      }</span>`;
    } else if (st.openInstallPr) {
      tdStatus.innerHTML = `<a href="${st.openInstallPr.url}" target="_blank" rel="noreferrer" class="status-badge status-pending">🟡 PR #${st.openInstallPr.number} オープン中</a>`;
    } else if (st.workflowInstalled && !st.enabled) {
      tdStatus.innerHTML = `<span class="status-badge status-paused">⏸ 一時停止中</span>`;
    } else if (st.workflowInstalled && !st.workflowUpToDate) {
      tdStatus.innerHTML = `<span class="status-badge status-active">🟢 稼働中 (更新あり)</span>`;
    } else if (st.workflowInstalled) {
      tdStatus.innerHTML = `<span class="status-badge status-active">🟢 稼働中</span>`;
    } else {
      tdStatus.innerHTML = `<span class="status-badge status-none">⚪ 未導入</span>`;
    }

    // 4. Auth & Config Pills
    const tdAuth = document.createElement("td");
    tdAuth.dataset.label = "認証 / 設定";
    if (st && (st.workflowInstalled || st.openInstallPr)) {
      const refTag = document.createElement("span");
      const isV1 = st.pinnedRef === "v1";
      refTag.className = `mini-tag${isV1 || st.workflowUpToDate ? " ok" : ""}`;
      refTag.textContent = isV1
        ? "@v1 自動追従 ✓"
        : st.pinnedRef
          ? `SHA:${st.pinnedRef.slice(0, 7)}`
          : "ref未検出";
      const wif = document.createElement("span");
      wif.className = `mini-tag${st.hasWifVars ? " ok" : ""}`;
      wif.textContent = st.hasWifVars ? "Opus 5.6 WIF ✓" : "Anthropic WIF 未設定";
      const oai = document.createElement("span");
      oai.className = `mini-tag${st.hasOpenAiWifVars ? " ok" : ""}`;
      oai.textContent = st.hasOpenAiWifVars ? "Astra WIF ✓" : "OpenAI WIF 未設定";
      const gem = document.createElement("span");
      gem.className = `mini-tag${st.hasGeminiSecret ? " ok" : ""}`;
      gem.textContent = st.hasGeminiSecret ? "Neon ✓" : "Gemini 未設定";
      if (!st.hasGeminiSecret) {
        // Real button so it is reachable by keyboard
        const gemBtn = document.createElement("button");
        gemBtn.type = "button";
        gemBtn.className = "mini-tag mini-tag-action";
        gemBtn.textContent = gem.textContent;
        gemBtn.title = "クリックして Gemini API キーを設定・一括配布";
        gemBtn.addEventListener("click", openGeminiModal);
        tdAuth.append(refTag, wif, oai, gemBtn);
      }
      if (st.hasGeminiSecret) tdAuth.append(refTag, wif, oai, gem);
    } else {
      tdAuth.innerHTML = `<span class="kpi-sub">-</span>`;
    }

    // 5. Target Authors
    const tdAuthors = document.createElement("td");
    tdAuthors.dataset.label = "対象メンバー";
    if (st && (st.workflowInstalled || st.openInstallPr)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "author-pill-btn";
      const raw = (st.allowedAuthors || "*").trim();
      btn.textContent = raw === "*" ? "全員 (*)" : raw === "none" ? "自動OFF (none)" : raw;
      btn.title = `${raw}\nクリックしてこのリポジトリの対象メンバーを個別編集`;
      btn.setAttribute("aria-label", `${repo.name} の対象メンバー (${raw}) を編集`);
      btn.addEventListener("click", () => openRepoModal(repo.name, raw));
      tdAuthors.appendChild(btn);
    } else {
      tdAuthors.innerHTML = `<span class="kpi-sub">-</span>`;
    }

    // 6. Actions
    const tdAct = document.createElement("td");
    tdAct.className = "col-actions";
    tdAct.dataset.label = "操作";

    if (!st) {
      const checkBtn = document.createElement("button");
      checkBtn.type = "button";
      checkBtn.className = "btn btn-ghost btn-sm";
      checkBtn.textContent = "確認";
      checkBtn.disabled = isInspecting;
      checkBtn.addEventListener("click", () => inspectReposBatch([repo.name]));
      tdAct.appendChild(checkBtn);
    } else if (st.openInstallPr) {
      const mergeBtn = document.createElement("button");
      mergeBtn.type = "button";
      mergeBtn.className = "btn btn-emerald btn-sm";
      mergeBtn.textContent = `⚡ PR #${st.openInstallPr.number} をマージして有効化`;
      mergeBtn.addEventListener("click", () => handleMergePr(repo.name, st.openInstallPr.number, mergeBtn));
      tdAct.appendChild(mergeBtn);
    } else if (!st.workflowInstalled) {
      const installBtn = document.createElement("button");
      installBtn.type = "button";
      installBtn.className = "btn btn-primary btn-sm";
      installBtn.textContent = "⚡ ワンクリック導入";
      installBtn.addEventListener("click", () => handleInstallRepo(repo.name, installBtn));
      tdAct.appendChild(installBtn);
    } else {
      const wrap = document.createElement("div");
      wrap.className = "action-group";

      if (!st.workflowUpToDate) {
        const upgBtn = document.createElement("button");
        upgBtn.type = "button";
        upgBtn.className = "btn btn-secondary btn-sm";
        upgBtn.textContent = "🔄 @v1 自動追従へ切替";
        upgBtn.addEventListener("click", () => handleInstallRepo(repo.name, upgBtn));
        wrap.appendChild(upgBtn);
      }

      const sw = document.createElement("label");
      sw.className = "switch";
      const swInput = document.createElement("input");
      swInput.type = "checkbox";
      swInput.checked = st.enabled;
      swInput.setAttribute("role", "switch");
      swInput.setAttribute("aria-label", `${repo.name} の自動レビュー`);
      sw.title = st.enabled ? "自動レビュー: ON" : "自動レビュー: 一時停止中";
      swInput.addEventListener("change", () =>
        handleToggleRepo(repo.name, swInput.checked, swInput)
      );
      const slider = document.createElement("span");
      slider.className = "slider";
      wrap.appendChild(sw);
      sw.append(swInput, slider);

      tdAct.appendChild(wrap);
    }

    tr.append(tdCheck, tdRepo, tdStatus, tdAuth, tdAuthors, tdAct);
    tbody.appendChild(tr);
  }
}

async function inspectReposBatch(repoNames, isInitial = false) {
  const targets = repoNames.filter((n) => !state.inspecting.has(n));
  if (targets.length === 0) return;

  for (const n of targets) state.inspecting.add(n);
  renderRepos();

  for (let i = 0; i < targets.length; i += 20) {
    if (session.lost) {
      for (const n of targets) state.inspecting.delete(n);
      break;
    }
    const chunk = targets.slice(i, i + 20);
    try {
      const res = await api("/api/repos/inspect", {
        method: "POST",
        body: JSON.stringify({ repos: chunk, latestSha: state.latestEngineSha }),
      });
      for (const st of res.statuses || []) {
        state.statuses.set(st.repo, st);
        state.inspecting.delete(st.repo);
      }
    } catch (err) {
      for (const n of chunk) state.inspecting.delete(n);
      reportError(`ステータス取得エラー`, err);
    }
    if (isInitial && i === 0) {
      deriveAuthorStateFromStatuses();
    }
    updateKpis();
    renderRepos();
  }
}

function getPendingPrTargets() {
  const list = [];
  for (const repo of state.repos) {
    if (state.hideArchived && repo.archived) continue;
    const st = state.statuses.get(repo.name);
    if (st?.openInstallPr) {
      list.push({ repo: repo.name, prNumber: st.openInstallPr.number });
    }
  }
  return list;
}

async function handleBulkMergePrs() {
  const targets = getPendingPrTargets();
  if (targets.length === 0) return;

  const btn = $("bulk-merge-btn");
  btn.disabled = true;
  try {
    const res = await api("/api/repos/bulk-merge", {
      method: "POST",
      body: JSON.stringify({ targets }),
    });
    let okCount = 0;
    let failCount = 0;
    for (const r of res.results || []) {
      if (r.ok) {
        okCount += 1;
        if (r.status) state.statuses.set(r.repo, r.status);
      } else {
        failCount += 1;
      }
    }
    if (failCount === 0) {
      toast(`${okCount} 件の導入 PR を一括マージし、有効化しました！`);
    } else {
      toast(`${okCount} 件マージ完了 / ${failCount} 件はブランチ保護等で手動確認が必要です`, true);
    }
  } catch (err) {
    reportError(`一括マージエラー`, err);
  } finally {
    btn.disabled = false;
    updateKpis();
    renderRepos();
  }
}

async function handleInstallRepo(repoName, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/repos/${encodeURIComponent(repoName)}/install`, {
      method: "POST",
      body: JSON.stringify({
        allowedAuthors: currentAllowedAuthorsValue(),
        preferDirectCommit: true,
      }),
    });
    if (res.status) state.statuses.set(repoName, res.status);
    state.selectedForInstall.delete(repoName);
    if (res.alreadyInstalledAndCurrent) {
      toast(`${repoName}: すでに最新構成 (@v1) で導入済みです`);
    } else if (res.committedDirectly) {
      toast(`${repoName}: PR不要で即時導入 (@v1 自動追従) 完了しました！`);
    } else {
      toast(`${repoName}: ブランチ保護のため導入 PR #${res.prNumber} を作成しました！`);
    }
  } catch (err) {
    reportError(`${repoName} 導入失敗`, err);
  } finally {
    if (btn) btn.disabled = false;
    updateKpis();
    renderRepos();
  }
}

async function handleMergePr(repoName, prNumber, btn) {
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/repos/${encodeURIComponent(repoName)}/merge-pr`, {
      method: "POST",
      body: JSON.stringify({ prNumber }),
    });
    if (res.status) state.statuses.set(repoName, res.status);
    toast(`${repoName}: PR #${prNumber} をマージし、AI コードレビューを有効化しました！`);
  } catch (err) {
    reportError(`${repoName} マージ失敗`, err);
    if (btn) btn.disabled = false;
  }
  updateKpis();
  renderRepos();
}

async function handleToggleRepo(repoName, enabled, inputEl) {
  inputEl.disabled = true;
  try {
    await api(`/api/repos/${encodeURIComponent(repoName)}/toggle`, {
      method: "POST",
      body: JSON.stringify({ enabled }),
    });
    const prev = state.statuses.get(repoName);
    if (prev) state.statuses.set(repoName, { ...prev, enabled });
    toast(`${repoName}: 自動レビューを ${enabled ? "ON (稼働中)" : "一時停止"} に切り替えました`);
  } catch (err) {
    inputEl.checked = !enabled;
    reportError(`${repoName} 切替失敗`, err);
  } finally {
    inputEl.disabled = false;
    updateKpis();
    renderRepos();
  }
}

async function handleSyncAuthorsGlobal() {
  const targetRepos = [...state.statuses.values()]
    .filter((st) => st.workflowInstalled || st.openInstallPr)
    .map((st) => st.repo);

  if (targetRepos.length === 0) {
    toast("先に少なくとも1つのリポジトリを導入またはスキャンしてください", true);
    return;
  }

  const btn = $("sync-authors-btn");
  btn.disabled = true;
  const val = currentAllowedAuthorsValue();

  try {
    const res = await api("/api/authors/sync", {
      method: "POST",
      body: JSON.stringify({ allowedAuthors: val, repos: targetRepos }),
    });
    const okCount = (res.results || []).filter((r) => r.ok).length;
    for (const r of res.results || []) {
      if (r.ok && state.statuses.has(r.repo)) {
        state.statuses.set(r.repo, { ...state.statuses.get(r.repo), allowedAuthors: val });
      }
    }
    toast(`${okCount} 件の導入済みリポジトリへ対象メンバー (${val}) を即時反映しました！`);
  } catch (err) {
    reportError(`一括反映エラー`, err);
  } finally {
    btn.disabled = false;
    updateKpis();
    renderRepos();
  }
}

function refreshGeminiHeaderState() {
  const hasGem = state.serverDefaults.hasDefaultGeminiKey;
  const mask = state.serverDefaults.geminiKeyMask;
  const btn = $("gemini-settings-btn");
  btn.textContent = hasGem
    ? `🔑 自動配布: WIF + Gemini (${mask || "設定済"}) ✓`
    : "🔑 Gemini キー未設定 (クリックで登録)";
  btn.classList.toggle("warn", !hasGem);
  $("gemini-banner").classList.toggle("hidden", hasGem);
}

function openGeminiModal() {
  const hasGem = state.serverDefaults.hasDefaultGeminiKey;
  const mask = state.serverDefaults.geminiKeyMask;
  $("gemini-current-status").textContent = hasGem
    ? `現在の状態: 暗号化保存済み (${mask || "有効"}) — 空欄のまま実行すると未設定リポへ再配布します`
    : "現在の状態: 未設定 — Google AI Studio のキーを貼り付けてください";
  $("gemini-key-input").value = "";
  openModal("gemini-modal", $("gemini-key-input"));
}

async function handleSaveAndSyncGeminiKey() {
  const rawKey = $("gemini-key-input").value.trim();
  if (!rawKey && !state.serverDefaults.hasDefaultGeminiKey) {
    toast("Gemini API キーを入力してください", true);
    return;
  }

  const targetRepos = [...state.statuses.values()]
    .filter((st) => st.workflowInstalled || st.openInstallPr)
    .map((st) => st.repo);

  const saveBtn = $("gemini-modal-save");
  saveBtn.disabled = true;
  try {
    const res = await api("/api/settings/gemini-key", {
      method: "POST",
      body: JSON.stringify({
        geminiApiKey: rawKey || undefined,
        repos: targetRepos,
      }),
    });
    state.serverDefaults.hasDefaultGeminiKey = true;
    state.serverDefaults.geminiKeyMask = res.geminiKeyMask;
    for (const r of res.results || []) {
      if (r.ok && state.statuses.has(r.repo)) {
        state.statuses.set(r.repo, { ...state.statuses.get(r.repo), hasGeminiSecret: true });
      }
    }
    const okCount = (res.results || []).filter((r) => r.ok).length;
    refreshGeminiHeaderState();
    renderRepos();
    closeModal("gemini-modal");
    toast(
      targetRepos.length > 0
        ? `Gemini キーを暗号化保存し、${okCount} 件の導入済みリポジトリへ一括配布しました！`
        : "Gemini キーを暗号化保存しました（今後の導入PR作成時に自動配布されます）！"
    );
  } catch (err) {
    reportError(`Gemini キー保存エラー`, err);
  } finally {
    saveBtn.disabled = false;
  }
}

let modalOpener = null;

function openModal(id, focusEl) {
  modalOpener = document.activeElement;
  $(id).classList.remove("hidden");
  (focusEl || $(id).querySelector("button, input, a"))?.focus();
}

function closeModal(id) {
  $(id).classList.add("hidden");
  if (modalOpener && document.contains(modalOpener)) modalOpener.focus();
  modalOpener = null;
}

function openRepoModal(repoName, currentVal) {
  state.modalRepo = repoName;
  $("modal-title").textContent = `${repoName} の対象メンバー設定`;
  $("modal-authors-input").value = currentVal;

  const picks = $("modal-quick-picks");
  picks.innerHTML = "";
  const allBtn = document.createElement("button");
  allBtn.type = "button";
  allBtn.className = "btn btn-ghost btn-sm";
  allBtn.textContent = "全員 (*)";
  allBtn.addEventListener("click", () => {
    $("modal-authors-input").value = "*";
  });
  picks.appendChild(allBtn);

  for (const p of state.people) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn btn-ghost btn-sm";
    b.textContent = `+ ${p.login}`;
    b.title = p.login;
    b.addEventListener("click", () => {
      const cur = $("modal-authors-input").value.trim();
      if (!cur || cur === "*" || cur === "none") {
        $("modal-authors-input").value = p.login;
      } else {
        const set = new Set(cur.split(/[,\s]+/).filter(Boolean));
        set.add(p.login);
        $("modal-authors-input").value = [...set].join(",");
      }
    });
    picks.appendChild(b);
  }

  openModal("repo-modal", $("modal-authors-input"));
}

function bindEvents() {
  $("logout-btn").addEventListener("click", async () => {
    try {
      await fetch("/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { "x-requested-with": "tamat-dashboard" },
      });
    } finally {
      window.location.assign("/");
    }
  });

  $("error-retry-btn").addEventListener("click", () => {
    loadDashboard();
  });

  $("mode-all-btn").addEventListener("click", () => {
    state.authorMode = "all";
    renderPeople();
    updateKpis();
  });

  $("mode-selected-btn").addEventListener("click", () => {
    state.authorMode = "selected";
    if (state.selectedAuthors.size === 0) {
      for (const p of state.people.filter((x) => x.role === "member")) {
        state.selectedAuthors.add(p.login);
      }
    }
    renderPeople();
    updateKpis();
  });

  $("add-person-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const raw = $("add-person-input").value.trim().replace(/^@/, "");
    if (!raw) return;
    if (!state.people.some((p) => p.login.toLowerCase() === raw.toLowerCase())) {
      state.people.push({
        login: raw,
        avatarUrl: `https://github.com/${encodeURIComponent(raw)}.png?size=64`,
        role: "collaborator",
        htmlUrl: `https://github.com/${encodeURIComponent(raw)}`,
      });
    }
    state.authorMode = "selected";
    state.selectedAuthors.add(raw);
    $("add-person-input").value = "";
    renderPeople();
    updateKpis();
  });

  $("sync-authors-btn").addEventListener("click", handleSyncAuthorsGlobal);

  $("repo-search").addEventListener("input", (e) => {
    state.search = e.target.value;
    renderRepos();
  });

  $("hide-archived").addEventListener("change", (e) => {
    state.hideArchived = e.target.checked;
    updateKpis();
    renderRepos();
  });

  for (const btn of $("filter-tabs").querySelectorAll(".tab-btn")) {
    btn.addEventListener("click", () => {
      for (const b of $("filter-tabs").querySelectorAll(".tab-btn")) b.classList.remove("active");
      btn.classList.add("active");
      state.filter = btn.dataset.filter;
      renderRepos();
    });
  }

  $("scan-all-btn").addEventListener("click", () => {
    const names = state.repos
      .filter((r) => !state.hideArchived || !r.archived)
      .map((r) => r.name);
    inspectReposBatch(names);
  });

  $("select-all-repos").addEventListener("change", (e) => {
    const filtered = getFilteredRepos();
    if (e.target.checked) {
      for (const r of filtered) {
        const st = state.statuses.get(r.name);
        if (!st?.workflowInstalled || !st?.workflowUpToDate) {
          state.selectedForInstall.add(r.name);
        }
      }
    } else {
      state.selectedForInstall.clear();
    }
    renderRepos();
  });

  $("bulk-merge-btn").addEventListener("click", handleBulkMergePrs);

  $("bulk-install-btn").addEventListener("click", async () => {
    const targets = [...state.selectedForInstall];
    $("bulk-install-btn").disabled = true;
    for (let i = 0; i < targets.length; i += 3) {
      if (session.lost) break; // never keep firing writes after the session is gone
      const batch = targets.slice(i, i + 3);
      await Promise.all(batch.map((repoName) => handleInstallRepo(repoName, null)));
    }
    $("bulk-install-btn").disabled = false;
  });

  $("gemini-settings-btn").addEventListener("click", openGeminiModal);
  $("gemini-banner-btn").addEventListener("click", openGeminiModal);
  $("gemini-modal-cancel").addEventListener("click", () => {
    closeModal("gemini-modal");
  });
  $("gemini-modal-save").addEventListener("click", handleSaveAndSyncGeminiKey);

  // Escape / backdrop click closes dismissible modals (not the re-login dialog).
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    for (const id of ["repo-modal", "gemini-modal"]) {
      if (!$(id).classList.contains("hidden")) closeModal(id);
    }
  });
  for (const id of ["repo-modal", "gemini-modal"]) {
    $(id).addEventListener("click", (e) => {
      if (e.target === $(id)) closeModal(id);
    });
  }

  $("modal-cancel").addEventListener("click", () => {
    closeModal("repo-modal");
  });

  $("modal-save").addEventListener("click", async () => {
    if (!state.modalRepo) return;
    const val = $("modal-authors-input").value.trim() || "*";
    $("modal-save").disabled = true;
    try {
      await api("/api/authors/sync", {
        method: "POST",
        body: JSON.stringify({ allowedAuthors: val, repos: [state.modalRepo] }),
      });
      const prev = state.statuses.get(state.modalRepo);
      if (prev) state.statuses.set(state.modalRepo, { ...prev, allowedAuthors: val });
      toast(`${state.modalRepo}: 対象メンバーを '${val}' に更新しました`);
      closeModal("repo-modal");
      renderRepos();
    } catch (err) {
      reportError(`更新失敗`, err);
    } finally {
      $("modal-save").disabled = false;
    }
  });
}

function hideAllViews() {
  for (const id of ["login-view", "loading-view", "error-view", "app-view"]) {
    $(id).classList.add("hidden");
  }
}

function showLoginView(message, tone = "warn") {
  hideAllViews();
  const notice = $("login-notice");
  if (message) {
    notice.textContent = message;
    notice.className = `alert-box${tone === "error" ? " alert-error" : ""}`;
  } else {
    notice.className = "alert-box hidden";
  }
  $("login-view").classList.remove("hidden");
}

function showErrorView(err) {
  hideAllViews();
  const isForbidden = err?.status === 403 || err?.code === "github_forbidden";
  $("error-title").textContent = isForbidden
    ? "GitHub の権限が不足しています"
    : err?.retryable
      ? "GitHub の情報を読み込めませんでした"
      : "ダッシュボードを表示できませんでした";
  $("error-message").textContent = isForbidden
    ? `${err.message} — 必要な権限（repo / workflow / read:org、SSO 認可）を持つアカウントで再ログインしてください。`
    : describeError(err);
  // Permission problems are not fixed by retrying; network/5xx/rate limits are.
  $("error-retry-btn").classList.toggle("hidden", isForbidden);
  $("error-relogin-btn").classList.toggle("hidden", !isForbidden);
  $("error-view").classList.remove("hidden");
}

let loadInFlight = false;

async function loadDashboard() {
  if (loadInFlight || session.lost) return;
  loadInFlight = true;
  hideAllViews();
  $("loading-view").classList.remove("hidden");
  try {
    const me = await api("/api/me");
    if (!me.authenticated) {
      showLoginView(
        me.reason === "session_invalid" ? AUTH_MESSAGES.session_invalid : "",
        "warn"
      );
      if (!me.oauthConfigured) $("oauth-warning").classList.remove("hidden");
      return;
    }

    const boot = await api("/api/bootstrap");
    hideAllViews();
    $("app-view").classList.remove("hidden");

    state.org = boot.org;
    state.latestEngineSha = boot.latestEngineSha;
    state.user = boot.user;
    state.serverDefaults = boot.serverDefaults;
    state.people = boot.people || [];
    state.repos = boot.repos || [];
    state.statuses = new Map();
    state.selectedAuthors = new Set(state.people.map((p) => p.login));

    $("org-pill").textContent = `Org: ${boot.org}`;
    if (/^[\w.-]+\/[\w.-]+$/.test(boot.actionRepo || "")) {
      $("brand-link").href = `https://github.com/${boot.actionRepo}`;
      $("brand-link").title = `${boot.actionRepo} を GitHub で開く`;
    }
    $("engine-pill").textContent = `Engine: @v1 (${String(boot.latestEngineSha).slice(0, 7)})`;
    refreshGeminiHeaderState();
    $("user-avatar").src = boot.user.avatarUrl;
    $("user-login").textContent = boot.user.login;
    $("user-role").textContent = boot.user.role;

    renderPeople();
    updateKpis();
    renderRepos();

    // Automatically inspect the 30 most recently pushed active repos right away
    const initialTargets = state.repos
      .filter((r) => !r.archived)
      .slice(0, 30)
      .map((r) => r.name);
    inspectReposBatch(initialTargets, true);
  } catch (err) {
    if (err?.silent) return; // auth lost -> login view already shown
    showErrorView(err);
  } finally {
    loadInFlight = false;
  }
}

function consumeCallbackError() {
  const params = new URLSearchParams(window.location.search);
  const code = params.get("auth_error");
  if (!code) return null;
  params.delete("auth_error");
  const qs = params.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${qs ? `?${qs}` : ""}`);
  return CALLBACK_MESSAGES[code] || "サインインに失敗しました。もう一度お試しください。";
}

async function init() {
  bindEvents();
  const callbackError = consumeCallbackError();
  if (callbackError) {
    // The callback already cleared cookies; do not auto-retry sign-in (no redirect loops).
    showLoginView(callbackError, "error");
    return;
  }
  await loadDashboard();
}

init();
