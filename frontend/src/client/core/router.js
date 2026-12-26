import { checkAudioServer, refreshAudioRoute, renderAllPrimitiveCards, renderAudioLog } from "../audio/audio.js";
import { refreshActivePlans } from "../chat/rtdl.js";
import { $, maybe, t } from "./dom.js";
import { state } from "./state.js";

export function resolveWorkspacePage(rawName) {
  if (!rawName) return null;
  if (rawName === "dashboard" || rawName === "chat") {
    return { page: "chat", mode: null, hash: "chat" };
  }
  if (rawName === "perception") {
    return { page: "cockpit", mode: "observe", hash: "perception" };
  }
  if (rawName === "control") {
    return { page: "cockpit", mode: "control", hash: "control" };
  }
  if (rawName === "cockpit") {
    const mode = state.workspaceMode || loadWorkspaceMode();
    return { page: "cockpit", mode, hash: mode === "control" ? "control" : "perception" };
  }
  if (document.querySelector(`[data-page="${rawName}"]`) || document.querySelector(`[data-page-panel="${rawName}"]`)) {
    return { page: rawName, mode: null, hash: rawName };
  }
  return null;
}

export function syncWorkspaceModeUi() {
  const mode = state.workspaceMode || "observe";
  const root = maybe("gatewayControl");
  if (root) root.dataset.workspaceMode = mode;
  document.querySelectorAll(".workspace-mode-btn[data-workspace-mode]").forEach((button) => {
    const active = button.dataset.workspaceMode === mode;
    button.classList.toggle("on", active);
    button.setAttribute("aria-pressed", String(active));
  });
}

export function syncWorkspaceActiveEngine(initial = false) {
  if (isWorkspacePage()) {
    if (initial && typeof gatewayControl !== "undefined") {
      gatewayControl.stageHost = isWorkspaceObserve() ? "perception" : "control";
    }
    startPerception();
    startControl();
  } else {
    stopPerception();
    stopControl();
  }
}

export function setWorkspaceMode(nextMode, options = {}) {
  const mode = nextMode === "control" ? "control" : "observe";
  if (state.activePage !== "cockpit") {
    state.workspaceMode = mode;
    try { localStorage.setItem(workspaceModeKey, mode); } catch (_) {}
    if (options.viewId && typeof gatewayPerception !== "undefined") {
      gatewayPerception.view = options.viewId;
      workspacePreferences().view = options.viewId;
      saveWorkspacePreferences();
    }
    activatePage(mode === "control" ? "control" : "perception");
    return;
  }

  const prevMode = state.workspaceMode || "observe";
  if (prevMode === "control" && mode === "observe") {
    if (typeof stopGatewayDrive === "function") stopGatewayDrive();
    if (typeof controlClosePopovers === "function") controlClosePopovers(false);
  }
  if (options.viewId && typeof perceptionSelect === "function") {
    perceptionSelect(options.viewId);
  }

  state.workspaceMode = mode;
  try {
    localStorage.setItem(workspaceModeKey, mode);
    const nextHash = mode === "control" ? "control" : "perception";
    if (window.location.hash.slice(1) !== nextHash) {
      history.replaceState(null, "", `#${nextHash}`);
    }
  } catch (_) {}

  syncWorkspaceModeUi();
  setTimeout(() => window.dispatchEvent(new Event("resize")), 60);
}

export function syncNewChatNavState() {
  const navChatBtn = maybe("navChatBtn");
  if (!navChatBtn) return;
  const inHistory = state.history.some((item) => item.id === state.sessionId);
  navChatBtn.classList.toggle("active", state.activePage === "chat" && !inHistory);
}

export function activatePage(rawName) {
  const resolved = resolveWorkspacePage(rawName) || resolveWorkspacePage("chat");
  if (!resolved) return;
  const wasCockpit = state.activePage === "cockpit";
  const name = resolved.page;
  if (resolved.mode) {
    state.workspaceMode = resolved.mode;
    try { localStorage.setItem(workspaceModeKey, resolved.mode); } catch (_) {}
    if (!wasCockpit && name === "cockpit" && typeof gatewayControl !== "undefined") {
      gatewayControl.stageHost = resolved.mode === "observe" ? "perception" : "control";
    }
    if (name === "cockpit") {
      try {
        if (!localStorage.getItem(perceptionSidebarKey)) {
          gatewayById("perceptionViews")?.classList.toggle("collapsed", resolved.mode === "control");
          if (typeof perceptionSyncViewsToggle === "function") perceptionSyncViewsToggle();
        }
      } catch (_) {}
    }
  }
  state.activePage = name;
  const workspace = document.querySelector(".workspace");
  if (workspace) workspace.setAttribute("data-active-page", name);
  try {
    localStorage.setItem("robonix.active_page", name);
    if (window.location.hash.slice(1) !== resolved.hash) {
      history.replaceState(null, "", `#${resolved.hash}`);
    }
  } catch (_) {}
  document.querySelectorAll("[data-page]").forEach((button) => {
    if (button.id === "navChatBtn") {
      button.removeAttribute("aria-current");
      return;
    }
    const current = button.dataset.page === name;
    button.classList.toggle("active", current);
    if (current) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  });
  syncNewChatNavState();
  maybe("settingsTriggerBtn")?.classList.toggle("current-section", name === "audio" || name === "settings");
  document.querySelectorAll("[data-page-panel]").forEach((panel) => panel.classList.toggle("active", panel.dataset.pagePanel === name));
  syncWorkspaceModeUi();
  syncWorkspaceActiveEngine();
  window.dispatchEvent(new CustomEvent("robonix:page", { detail: { name, mode: state.workspaceMode } }));
  setTimeout(() => window.dispatchEvent(new Event("resize")), 60);
  if (name === "audio") {
    checkAudioServer();
    renderAudioLog();
    const route = state.audio.route;
    const hasProviders = Boolean(
      route.micProviders?.length || route.speakerProviders?.length || route.bridgeProviders?.length,
    );
    if (!hasProviders || route.error) {
      refreshAudioRoute({ force: true });
    } else if (state.audio.cardsDirty) {
      renderAllPrimitiveCards(route);
    }
  }
  if (name === "chat") {
    refreshActivePlans();
  }
}

/// Drop every pointer into the Pilot turn of the conversation being left.
///
/// interactionSettings() overrides the outgoing session id with
/// activePilotSessionId so a steer reaches the turn it belongs to. Any code
/// path that switches which conversation is on screen must clear these, or
/// the next message is delivered into the previous conversation's history
/// and the planner answers from turns the user never spoke there.

export function startPerception() {
  if (!state.settings.gatewayUrl) {
    perceptionApplyOffline(t("Client Gateway is not configured"));
    return;
  }
  startGatewayPerception();
}

export function stopPerception() {
  if (gatewayPerception.request) stopGatewayPerception();
  else {
    gatewayPerception.pausedByVisibility = false;
    perceptionTeardownStage();
  }
}

export function startControl() {
  const root = $("gatewayControl");
  if (root) {
    root.hidden = false;
    root.dataset.workspaceMode = state.workspaceMode || "observe";
  }
  if (!state.settings.gatewayUrl) {
    controlApplyOffline(t("Client Gateway is not configured"));
    return;
  }
  startGatewayControl();
}

export function stopControl() {
  if (gatewayControl.request) stopGatewayControl();
  else {
    gatewayControl.pausedByVisibility = false;
    $("gatewayControl").hidden = true;
  }
}



// Studio: registered Gateway Links and legacy standalone discovery.
