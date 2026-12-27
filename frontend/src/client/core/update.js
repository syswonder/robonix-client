import { copyText, maybe, t } from "./dom.js";
import { activatePage } from "./router.js";

const CHECK_KEY = "robonix.client.updateCheck";
const CHECK_INTERVAL = 6 * 60 * 60 * 1000;

function checkIdentity(data) {
  return JSON.stringify([data.mode, data.version, data.currentSha, data.branch, data.upstream]);
}

function recentCheck(data) {
  try {
    const saved = JSON.parse(localStorage.getItem(CHECK_KEY));
    const age = Date.now() - saved?.time;
    if (saved?.identity === checkIdentity(data) && age >= 0 && age < CHECK_INTERVAL) return saved;
  } catch (_) {}
  return null;
}

function rememberCheck(data) {
  try {
    localStorage.setItem(CHECK_KEY, JSON.stringify({
      identity: checkIdentity(data),
      time: Date.now(),
      available: data.status === "update_available" || data.behindCount > 0,
    }));
  } catch (_) {}
}

const updateState = {
  data: null,
  checking: false,
  applying: false,
  result: null,
  pendingRestart: null,
  error: "",
  copied: false,
  copyTimer: 0,
};

function setUpdateDot(visible) {
  ["settingsUpdateDot", "settingsMenuUpdateDot", "brandUpdateBadge"].forEach((id) => {
    const el = maybe(id);
    if (el) el.hidden = !visible;
  });
}

function statusMeta(data) {
  if (updateState.applying) {
    return { tone: "info", text: t("Pulling latest client...") };
  }
  if (updateState.checking) {
    return { tone: "info", text: t("Checking for updates...") };
  }
  if (updateState.error) {
    return { tone: "danger", text: updateState.error };
  }
  if (updateState.result?.updated) {
    return {
      tone: updateState.pendingRestart ? "warn" : "ok",
      text: updateState.pendingRestart
        ? t("Updated to {sha}. Restart the client service to apply backend changes.", { sha: updateState.result.after })
        : t("Updated to {sha}. Refresh the page to apply.", { sha: updateState.result.after }),
    };
  }
  if (!data) {
    return { tone: "muted", text: t("Version status not checked yet.") };
  }
  if (data.cachedUpdate && ["idle", "package"].includes(data.status)) {
    return { tone: "accent", text: t("An update was found earlier. Check again to see the latest changes.") };
  }
  switch (data.status) {
    case "up_to_date":
      return { tone: "ok", text: t("Already up to date.") };
    case "update_available":
      return {
        tone: "accent",
        text: data.behindCount > 0
          ? t("{count} new commit(s) available on {upstream}.", { count: data.behindCount, upstream: data.upstream || "remote" })
          : data.latestRelease
            ? t("New release available: {tag}", { tag: data.latestRelease })
            : t("Update available."),
      };
    case "dirty":
      return {
        tone: "warn",
        text: data.behindCount > 0
          ? t("{count} update(s) available, but local uncommitted changes block auto-update.", { count: data.behindCount })
          : t("Local uncommitted changes detected ({count}).", { count: data.dirtyCount || 1 }),
      };
    case "ahead":
      return { tone: "ok", text: t("Local branch is ahead of {upstream} ({count}).", { upstream: data.upstream || "remote", count: data.aheadCount || 0 }) };
    case "diverged":
      return { tone: "warn", text: t("Local branch has diverged from {upstream}. Update manually.", { upstream: data.upstream || "remote" }) };
    case "detached":
      return { tone: "warn", text: t("Detached HEAD. Switch to a branch to check updates.") };
    case "no_upstream":
      return { tone: "muted", text: t("Current branch has no upstream tracking branch.") };
    case "package":
      return { tone: "muted", text: t("Installed as a package. Use pip or your package manager to upgrade.") };
    case "error":
      return { tone: "danger", text: data.error || t("Failed to check for updates.") };
    default:
      return { tone: "muted", text: t("Click Check for updates to query the remote repository.") };
  }
}

export function renderUpdateCard() {
  const card = maybe("updateSectionCard");
  if (!card) return;
  const data = updateState.data;
  const hasUpdate = Boolean(data?.cachedUpdate || data?.status === "update_available" || (data?.behindCount || 0) > 0);
  setUpdateDot(hasUpdate && !updateState.result?.updated);

  const versionEl = maybe("updateCurrentVersion");
  if (versionEl) {
    const versionText = data?.version ? `v${data.version}` : "—";
    versionEl.textContent = data?.commit ? `${versionText} · ${data.commit}` : versionText;
  }
  const branchEl = maybe("updateBranchBadge");
  if (branchEl) {
    if (data?.mode === "git" && data?.branch) {
      branchEl.textContent = data.branch;
      branchEl.hidden = false;
    } else if (data?.mode === "package") {
      branchEl.textContent = t("Package");
      branchEl.hidden = false;
    } else {
      branchEl.hidden = true;
    }
  }
  const metaEl = maybe("updateSourceMeta");
  if (metaEl) {
    const pieces = [];
    if (data?.upstream) pieces.push(data.upstream);
    if (data?.commitDate) pieces.push(data.commitDate);
    metaEl.textContent = pieces.join(" · ");
    metaEl.hidden = pieces.length === 0;
  }

  const banner = maybe("updateStatusBanner");
  const statusDot = maybe("updateStatusDot");
  const statusText = maybe("updateStatusText");
  const meta = statusMeta(data);
  if (banner) banner.dataset.tone = meta.tone;
  if (statusDot) statusDot.dataset.tone = meta.tone;
  if (statusText) {
    const messages = [meta.text];
    if (data?.status === "update_available" && data.mode === "git" && !updateState.error && !updateState.checking && !updateState.applying) {
      if (!data.officialMain) messages.push(t("One-click updates require main and the official remote."));
      if (data.depsChanged) messages.push(t("Reinstall dependencies and restart the client after updating."));
      else if (data.restartRequired) messages.push(t("Restart the client after updating."));
    }
    if (updateState.pendingRestart && !updateState.result?.updated) {
      messages.push(t("Restart the client to finish the previous update."));
    }
    statusText.textContent = messages.join(" ");
  }

  const list = maybe("updateCommitList");
  if (list) {
    list.replaceChildren();
    const items = !updateState.result?.updated && Array.isArray(data?.updates) ? data.updates : [];
    list.hidden = items.length === 0;
    for (const item of items) {
      const row = document.createElement("div");
      row.className = "update-commit-row";
      const sha = document.createElement("code");
      sha.className = "update-commit-sha";
      sha.textContent = item.sha;
      const subject = document.createElement("span");
      subject.className = "update-commit-subject";
      subject.textContent = item.subject;
      const date = document.createElement("span");
      date.className = "update-commit-date";
      date.textContent = item.date || "";
      row.append(sha, subject, date);
      list.appendChild(row);
    }
  }

  const cmdRow = maybe("updateCommandRow");
  const cmdCode = maybe("updateCommandCode");
  const copyBtn = maybe("updateCopyCmdBtn");
  const command = updateState.pendingRestart?.commandHint || data?.updateCommand || "";
  const showCommand = Boolean(
    command && (
      updateState.pendingRestart?.depsChanged
      || (!updateState.result?.updated && data && (data.status === "package" || data.status === "dirty" || data.status === "diverged" || (data.status === "update_available" && !data.canApply)))
    ),
  );
  if (cmdRow) cmdRow.hidden = !showCommand;
  if (cmdCode) cmdCode.textContent = command;
  if (copyBtn) {
    copyBtn.textContent = updateState.copied ? t("Copied") : t("Copy command");
  }

  const checkBtn = maybe("updateCheckBtn");
  if (checkBtn) {
    checkBtn.disabled = updateState.checking || updateState.applying;
    checkBtn.textContent = updateState.checking ? t("Checking...") : t("Check for updates");
  }
  const applyBtn = maybe("updateApplyBtn");
  if (applyBtn) {
    applyBtn.hidden = !data?.canApply || Boolean(updateState.result?.updated);
    applyBtn.disabled = updateState.checking || updateState.applying;
    applyBtn.textContent = updateState.applying ? t("Updating...") : t("Update now");
  }
  const reloadBtn = maybe("updateReloadBtn");
  if (reloadBtn) {
    reloadBtn.hidden = !updateState.result?.updated || Boolean(updateState.pendingRestart);
    reloadBtn.textContent = t("Refresh page");
  }
  const releaseLink = maybe("updateReleaseLink");
  if (releaseLink) {
    const showLink = Boolean(data?.releaseUrl && !data?.canApply && data?.status === "update_available");
    releaseLink.hidden = !showLink;
    if (showLink) releaseLink.href = data.releaseUrl;
    releaseLink.textContent = t("View release");
  }
}

export async function refreshUpdateStatus({ check = false, silent = false } = {}) {
  if (updateState.checking || updateState.applying) return;
  updateState.checking = true;
  if (!silent) {
    updateState.error = "";
    renderUpdateCard();
  }
  try {
    const response = await fetch(`/api/update/status?check=${check ? 1 : 0}`, { cache: "no-store" });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const payload = await response.json();
    if (check) {
      updateState.result = null;
      rememberCheck(payload);
    } else {
      payload.cachedUpdate = recentCheck(payload)?.available;
    }
    updateState.data = payload;
    updateState.error = "";
  } catch (error) {
    if (updateState.data) updateState.data.canApply = false;
    if (!silent) {
      updateState.error = t("Failed to check for updates: {error}", { error: error?.message || error });
    }
  } finally {
    updateState.checking = false;
    renderUpdateCard();
  }
}

async function applyUpdate() {
  if (updateState.checking || updateState.applying || !updateState.data?.canApply) return;
  const { currentSha, targetSha } = updateState.data;
  updateState.applying = true;
  updateState.error = "";
  updateState.result = null;
  renderUpdateCard();
  try {
    const response = await fetch("/api/update/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedHead: currentSha, targetSha }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(payload?.detail || `HTTP ${response.status}`);
    }
    updateState.result = payload;
    if (payload.updated) {
      if (payload.restartRequired && !updateState.pendingRestart?.depsChanged) {
        updateState.pendingRestart = payload;
      }
      updateState.data = {
        ...updateState.data,
        commit: payload.after || updateState.data.commit,
        currentSha: targetSha,
        commitDate: updateState.data.updates?.[0]?.date || "",
        behindCount: 0,
        updates: [],
        canApply: false,
        status: "up_to_date",
      };
    }
  } catch (error) {
    updateState.data.canApply = false;
    updateState.error = t("Update failed: {error}", { error: error?.message || error });
  } finally {
    updateState.applying = false;
    renderUpdateCard();
  }
}

export function bindUpdateControls() {
  const checkBtn = maybe("updateCheckBtn");
  if (checkBtn && !checkBtn.dataset.bound) {
    checkBtn.dataset.bound = "1";
    checkBtn.addEventListener("click", () => refreshUpdateStatus({ check: true }));
  }
  const brandBadge = maybe("brandUpdateBadge");
  if (brandBadge && !brandBadge.dataset.bound) {
    brandBadge.dataset.bound = "1";
    brandBadge.addEventListener("click", () => {
      activatePage("settings");
      const navRail = document.querySelector(".nav-rail");
      if (navRail?.classList.contains("open")) {
        navRail.classList.remove("open");
        maybe("sidebarBackdrop")?.classList.remove("visible");
        maybe("mobileNavToggle")?.setAttribute("aria-expanded", "false");
      }
      requestAnimationFrame(() => {
        maybe("updateSectionCard")?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    });
  }
  const applyBtn = maybe("updateApplyBtn");
  if (applyBtn && !applyBtn.dataset.bound) {
    applyBtn.dataset.bound = "1";
    applyBtn.addEventListener("click", applyUpdate);
  }
  const reloadBtn = maybe("updateReloadBtn");
  if (reloadBtn && !reloadBtn.dataset.bound) {
    reloadBtn.dataset.bound = "1";
    reloadBtn.addEventListener("click", () => window.location.reload());
  }
  const copyBtn = maybe("updateCopyCmdBtn");
  if (copyBtn && !copyBtn.dataset.bound) {
    copyBtn.dataset.bound = "1";
    copyBtn.addEventListener("click", async () => {
      const cmd = maybe("updateCommandCode")?.textContent?.trim() || "";
      if (!cmd) return;
      try {
        await copyText(cmd);
        updateState.copied = true;
        renderUpdateCard();
        clearTimeout(updateState.copyTimer);
        updateState.copyTimer = setTimeout(() => {
          updateState.copied = false;
          renderUpdateCard();
        }, 2000);
      } catch (_) {}
    });
  }

  renderUpdateCard();
  // Load local version immediately without hitting the network.
  refreshUpdateStatus({ check: false, silent: true }).then(() => {
    // Run one quiet background check shortly after startup to surface the subtle badge.
    setTimeout(() => {
      const data = updateState.data;
      if (data && !recentCheck(data) && !updateState.result && !updateState.error) {
        refreshUpdateStatus({ check: true, silent: true });
      }
    }, 1500);
  });
}
