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

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-requested-with": "tamat-dashboard",
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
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

  for (const repo of filtered) {
    const st = state.statuses.get(repo.name);
    const isInspecting = state.inspecting.has(repo.name);
    const tr = document.createElement("tr");

    // 1. Checkbox
    const tdCheck = document.createElement("td");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.disabled = Boolean(st?.workflowInstalled && st?.workflowUpToDate);
    cb.checked = state.selectedForInstall.has(repo.name);
    cb.addEventListener("change", () => {
      if (cb.checked) state.selectedForInstall.add(repo.name);
      else state.selectedForInstall.delete(repo.name);
      renderRepos();
    });
    tdCheck.appendChild(cb);

    // 2. Repo Info
    const tdRepo = document.createElement("td");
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
      tdRepo.appendChild(desc);
    }

    // 3. Status
    const tdStatus = document.createElement("td");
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
      wif.textContent = st.hasWifVars ? "Opus WIF ✓" : "WIF 未設定";
      const gem = document.createElement("span");
      gem.className = `mini-tag${st.hasGeminiSecret ? " ok" : ""}`;
      gem.textContent = st.hasGeminiSecret ? "Neon ✓" : "Gemini 未設定";
      if (!st.hasGeminiSecret) {
        gem.style.cursor = "pointer";
        gem.title = "クリックして Gemini API キーを設定・一括配布";
        gem.addEventListener("click", openGeminiModal);
      }
      tdAuth.append(refTag, wif, gem);
    } else {
      tdAuth.innerHTML = `<span class="kpi-sub">-</span>`;
    }

    // 5. Target Authors
    const tdAuthors = document.createElement("td");
    if (st && (st.workflowInstalled || st.openInstallPr)) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "author-pill-btn";
      const raw = (st.allowedAuthors || "*").trim();
      btn.textContent = raw === "*" ? "全員 (*)" : raw === "none" ? "自動OFF (none)" : raw;
      btn.title = "クリックしてこのリポジトリの対象メンバーを個別編集";
      btn.addEventListener("click", () => openRepoModal(repo.name, raw));
      tdAuthors.appendChild(btn);
    } else {
      tdAuthors.innerHTML = `<span class="kpi-sub">-</span>`;
    }

    // 6. Actions
    const tdAct = document.createElement("td");
    tdAct.className = "col-actions";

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
      wrap.style.display = "inline-flex";
      wrap.style.alignItems = "center";
      wrap.style.gap = "10px";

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
      toast(`ステータス取得エラー: ${err.message}`, true);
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
    toast(`一括マージエラー: ${err.message}`, true);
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
    toast(`${repoName} 導入失敗: ${err.message}`, true);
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
    toast(`${repoName} マージ失敗: ${err.message}`, true);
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
    toast(`${repoName} 切替失敗: ${err.message}`, true);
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
    toast(`一括反映エラー: ${err.message}`, true);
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
  $("gemini-modal").classList.remove("hidden");
  $("gemini-key-input").focus();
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
    $("gemini-modal").classList.add("hidden");
    toast(
      targetRepos.length > 0
        ? `Gemini キーを暗号化保存し、${okCount} 件の導入済みリポジトリへ一括配布しました！`
        : "Gemini キーを暗号化保存しました（今後の導入PR作成時に自動配布されます）！"
    );
  } catch (err) {
    toast(`Gemini キー保存エラー: ${err.message}`, true);
  } finally {
    saveBtn.disabled = false;
  }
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

  $("repo-modal").classList.remove("hidden");
}

function bindEvents() {
  $("logout-btn").addEventListener("click", async () => {
    await api("/auth/logout", { method: "POST" });
    window.location.reload();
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
      const batch = targets.slice(i, i + 3);
      await Promise.all(batch.map((repoName) => handleInstallRepo(repoName, null)));
    }
    $("bulk-install-btn").disabled = false;
  });

  $("gemini-settings-btn").addEventListener("click", openGeminiModal);
  $("gemini-banner-btn").addEventListener("click", openGeminiModal);
  $("gemini-modal-cancel").addEventListener("click", () => {
    $("gemini-modal").classList.add("hidden");
  });
  $("gemini-modal-save").addEventListener("click", handleSaveAndSyncGeminiKey);

  $("modal-cancel").addEventListener("click", () => {
    $("repo-modal").classList.add("hidden");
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
      $("repo-modal").classList.add("hidden");
      renderRepos();
    } catch (err) {
      toast(`更新失敗: ${err.message}`, true);
    } finally {
      $("modal-save").disabled = false;
    }
  });
}

async function init() {
  bindEvents();

  try {
    const me = await api("/api/me");
    $("loading-view").classList.add("hidden");

    if (!me.authenticated) {
      $("login-view").classList.remove("hidden");
      if (!me.oauthConfigured) {
        $("oauth-warning").classList.remove("hidden");
      }
      return;
    }

    $("loading-view").classList.remove("hidden");
    const boot = await api("/api/bootstrap");
    $("loading-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");

    state.org = boot.org;
    state.latestEngineSha = boot.latestEngineSha;
    state.user = boot.user;
    state.serverDefaults = boot.serverDefaults;
    state.people = boot.people || [];
    state.repos = boot.repos || [];
    state.selectedAuthors = new Set(state.people.map((p) => p.login));

    $("org-pill").textContent = `Org: ${boot.org}`;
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
    $("loading-view").classList.add("hidden");
    toast(`初期化エラー: ${err.message}`, true);
  }
}

init();
