import { applyAudioRoute, checkAudioServer, connectReverseAudio, enrollVoice, finishVoiceCapture, refreshAudioRoute, refreshHandsfree, refreshReverseBridge, refreshVoiceFinishSupport, refreshVoiceprintUsers, renderDeviceHint, renderHandsfree, rerenderAudioRouteForLanguage, selectedBridgeProvider, startAudioServer, startVoice, syncVoiceControls, testMicrophone, testSpeaker, toggleHandsfree } from "./audio/audio.js";
import { bindAgentControls, refreshPilotRuntime, registerAgentControlCallbacks, handleSessionChange } from "./chat/agent_controls.js";
import { addStatusLine, addTimeline, autoGrowInput, completeStopState, handlePilotEvent, renderMessages, renderTimeline, sendTask, setBusy, stopCurrentTask, updatePlanRecordResult, upsertPlanRecord } from "./chat/messages.js";
import { closeActiveRtdl, closeNodeDetail, closeRtdlHistory, currentExecutionContext, detailSelections, executionSummaries, openActiveRtdl, openRtdlHistory, pickRunningIndex, refreshActivePlans, renderActivePlans, renderExecutionDetail, renderGoalPanel, renderHistoryExecutionDetail, renderPlan, renderSavedPlans, selectTask, setSidebarView } from "./chat/rtdl.js";
import { bindSessionDialog, clearHistory, closeSessionDialog, flushPersist, loadConversations, newSession, openConversation, persistCurrentConversation, rememberLastSession, renameConversation, renderHistory, renderSessionChip, restoreLastSession, restoreSessionListState, toggleSessionList } from "./chat/storage.js";
import { bindAccountModal, closeAccountModal, openAccountModal, refreshAccountStatus, renderAccountUi, signOutAccount } from "./core/account.js";
import { $, clear, copyText, maybe, setText, t } from "./core/dom.js";
import { activatePage, resolveWorkspacePage, setWorkspaceMode, startControl, startPerception, stopControl, stopPerception, syncWorkspaceActiveEngine, syncWorkspaceModeUi } from "./core/router.js";
import { bindSettings, buildAtlasEndpoint, collectSettings, loadStoredSettings, parseAtlasEndpoint, persistSettings, refreshSystem, renderSystem, saveSettings, syncConnectionSettings } from "./core/settings.js";
import { bindUpdateControls, renderUpdateCard } from "./core/update.js";
import { DEFAULT_ATLAS_PORT, getSessionId, launchEndpointOverrides, registerRenderers, state } from "./core/state.js";
import { bindStudioControls, renderStudioTabs, syncStudioFrameLang } from "./studio/studio.js";

registerRenderers({ plan: renderPlan, messages: renderMessages, timeline: renderTimeline, history: renderHistory });
state.history = loadConversations();

// Expose globals required by non-bundled Cockpit scripts (gateway.js / perception.js / control.js)
// and Playwright page.evaluate test helpers.
Object.assign(globalThis, {
  $,
  clear,
  copyText,
  t,
  state,
  getSessionId,
  activatePage,
  setWorkspaceMode,
  resolveWorkspacePage,
  syncWorkspaceModeUi,
  syncWorkspaceActiveEngine,
  startPerception,
  stopPerception,
  startControl,
  stopControl,
  renderGoalPanel,
  renderHandsfree,
  persistCurrentConversation,
  loadConversations,
  rememberLastSession,
  refreshSystem,
  refreshActivePlans,
  bindSettings,
  syncConnectionSettings,
  renderMessages,
  renderPlan,
  renderSavedPlans,
  renderActivePlans,
  renderHistory,
  renderTimeline,
  selectTask,
  openConversation,
  newSession,
  clearHistory,
  openAccountModal,
  closeAccountModal,
  refreshAccountStatus,
  signOutAccount,
  openActiveRtdl,
  setBusy,
  completeStopState,
  handlePilotEvent,
  upsertPlanRecord,
  updatePlanRecordResult,
  pickRunningIndex,
  currentExecutionContext,
  executionSummaries,
});

async function init() {
  const [defaults, persistedResult] = await Promise.all([
    fetch("/api/defaults").then((r) => r.json()).catch(() => ({})),
    fetch("/api/settings").then((r) => r.json()).catch(() => ({ settings: {} })),
  ]);
  const stored = loadStoredSettings();
  const persisted = persistedResult.ok ? persistedResult.settings || {} : {};
  const atlas = parseAtlasEndpoint(defaults.atlasEndpoint || "");
  state.settings = {
    robotHost: defaults.robotHost || atlas.host || "",
    atlasPort: defaults.atlasPort || atlas.port || DEFAULT_ATLAS_PORT,
    liaisonEndpoint: "",
    userId: "",
    sessionTitle: "",
    recordSeconds: 30,
    language: "",
    micNodeId: "",
    micDeviceId: "",
    speakerNodeId: "",
    speakerDeviceId: "",
    ttsNodeId: "",
    enrollUserId: "",
    enrollUserName: "",
    modelId: "",
    reasoningEffort: "",
    temperature: "",
    maxTokens: "",
    ...defaults,
    ...stored,
    ...persisted,
  };
  // Only explicit endpoint flags override preferences. Keep the originals
  // for saves triggered by unrelated settings or audio discovery.
  for (const [flag, field] of [
    ["ROBONIX_ROBOT_HOST", "robotHost"],
    ["ROBONIX_ATLAS_PORT", "atlasPort"],
  ]) {
    if (!defaults.launchOverrides?.includes(flag)) continue;
    launchEndpointOverrides.set(field, { browser: stored?.[field], server: persisted[field] });
    state.settings[field] = defaults[field];
  }
  state.settings.gatewayUrl = defaults.gatewayUrl || "";
  state.gatewayOverride = Boolean(defaults.gatewayOverride);
  state.settings.atlasEndpoint = buildAtlasEndpoint(state.settings.robotHost, state.settings.atlasPort);
  // An explicitly launched session id wins; otherwise come back to whatever
  // conversation was open before the reload instead of a fresh empty one.
  if (defaults.sessionId) {
    state.sessionId = defaults.sessionId;
    restoreLastSession(defaults.sessionId);
  } else restoreLastSession();
  if (defaults.sessionTitle) state.sessionTitle = defaults.sessionTitle;
  rememberLastSession(state.sessionId);
  bindSettings();
  bindEvents();
  bindAccountModal();
  registerAgentControlCallbacks({
    compactionNotice: (msg, isMinor) => {
      addStatusLine(msg, "activity", msg);
      if (!isMinor) addTimeline("status", msg);
    },
    retryWithoutThinking: () => {
      if (state.lastUserPrompt && !state.busy) {
        const input = $("taskInput");
        if (input) input.value = state.lastUserPrompt;
        sendTask();
      }
    },
  });
  bindAgentControls();
  window.addEventListener('robonix:settings', () => {
    refreshAccountStatus({ openModalIfRequired: true });
    refreshPilotRuntime({ force: true });
    refreshSystem();
    refreshAudioRoute({ force: true });
    refreshVoiceprintUsers();
  });
  window.addEventListener('robonix:account-change', () => {
    refreshPilotRuntime({ force: true });
    refreshHandsfree();
  });
  window.addEventListener('robonix:session-change', (event) => { handleSessionChange(event?.detail?.sessionId ?? state.sessionId); });
  restoreSessionListState();
  refreshVoiceprintUsers();
  bindStudioControls();
  bindUpdateControls();
  renderHistory();
  renderMessages();
  renderTimeline();
  renderPlan();
  await refreshAccountStatus({ openModalIfRequired: true, preferredSessionId: defaults.sessionId || "" });
  refreshSystem();
  refreshPilotRuntime({ force: true });
  refreshActivePlans();
  refreshAudioRoute();
  refreshVoiceFinishSupport();
  // The speaking aura is visible on every page, so its physical output-level
  checkAudioServer();

  const rawTarget = (window.location.hash.slice(1) || localStorage.getItem("robonix.active_page") || "chat").toLowerCase();
  const initialTarget = resolveWorkspacePage(rawTarget);
  activatePage(initialTarget ? rawTarget : "chat");

  window.addEventListener("hashchange", () => {
    const pageFromHash = window.location.hash.slice(1).toLowerCase();
    const resolved = pageFromHash ? resolveWorkspacePage(pageFromHash) : null;
    if (resolved && (state.activePage !== resolved.page || (resolved.mode && state.workspaceMode !== resolved.mode))) {
      activatePage(pageFromHash);
    }
  });

  // Saves are batched (see schedulePersist); land the last batch before the
  // page goes away or into the background, where timers may never fire.
  window.addEventListener("pagehide", flushPersist);
  window.addEventListener("beforeunload", flushPersist);

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      flushPersist();
      if (gatewayPerception.request) {
        stopPerception();
        gatewayPerception.pausedByVisibility = true;
      }
      if (gatewayControl.request) {
        stopControl();
        gatewayControl.pausedByVisibility = true;
      }
    } else {
      if (isWorkspacePage() && gatewayPerception.pausedByVisibility) {
        gatewayPerception.pausedByVisibility = false;
        startPerception();
      }
      if (isWorkspacePage() && gatewayControl.pausedByVisibility) {
        gatewayControl.pausedByVisibility = false;
        startControl();
      }
      refreshSystem();
      if (state.activePage === "chat") {
        refreshActivePlans();
      }
    }
  });

  setInterval(() => { if (!document.hidden) refreshSystem(); }, 7000);
  setInterval(() => { if (!document.hidden && state.activePage === "chat") refreshActivePlans(); }, 2000);
  setInterval(() => { if (!document.hidden) refreshHandsfree(); }, 2500);
  setInterval(() => { if (!document.hidden) refreshReverseBridge(); }, 4000);
  setInterval(() => { if (!document.hidden) refreshVoiceFinishSupport(); }, 7000);
}


function bindEvents() {
  document.querySelectorAll("[data-sidebar-view]").forEach((item) => {
    item.addEventListener("click", () => setSidebarView(item.dataset.sidebarView));
  });
  setSidebarView(state.sidebarView);
  $("composer").addEventListener("submit", (event) => {
    event.preventDefault();
    sendTask();
  });
  $("taskInput").addEventListener("input", autoGrowInput);
  $("taskInput").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    const form = $("composer");
    if (typeof form.requestSubmit === "function") {
      form.requestSubmit();
    } else {
      form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    }
  });
  $("taskInput").addEventListener("focus", () => {
    // On iOS Safari / mobile Chrome, scroll messages to bottom after keyboard shows
    setTimeout(() => {
      const messages = $("messages");
      if (messages) messages.scrollTop = messages.scrollHeight;
    }, 320);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", () => {
      if (document.activeElement === $("taskInput")) {
        const messages = $("messages");
        if (messages) messages.scrollTop = messages.scrollHeight;
      }
    });
  }
  window.addEventListener("keydown", (event) => {
    if (event.key !== "F2") return;
    if (isWorkspaceControl() && gatewayControl.drive) return;
    event.preventDefault();
    if (state.voiceRecording) {
      if (state.voiceFinishSupported) finishVoiceCapture();
      else addStatusLine(t("This robot cannot stop a recording on request; it ends on silence or at the record-seconds limit."), "activity", "This robot cannot stop a recording on request; it ends on silence or at the record-seconds limit.");
      return;
    }
    if (state.voiceActive) return;
    startVoice();
  });
  $("stopButton").addEventListener("click", stopCurrentTask);
  maybe("finishVoiceButton")?.addEventListener("click", finishVoiceCapture);
  maybe("voiceButton")?.addEventListener("click", startVoice);
  $("refreshSystem").addEventListener("click", refreshSystem);
  maybe("handsfreeToggle")?.addEventListener("click", toggleHandsfree);
  renderHandsfree();
  maybe("sessionListToggle")?.addEventListener("click", toggleSessionList);
  maybe("newSessionAction")?.addEventListener("click", newSession);
  maybe("renameSession")?.addEventListener("click", () => renameConversation(state.sessionId));
  const sessionListActions = maybe("sessionListActions");
  const sessionListActionsTrigger = maybe("sessionListActionsTrigger");
  maybe("clearHistory")?.addEventListener("click", () => {
    sessionListActions.open = false;
    sessionListActionsTrigger.focus();
    clearHistory();
  });
  document.addEventListener("click", (event) => {
    if (sessionListActions?.open && !sessionListActions.contains(event.target)) {
      sessionListActions.open = false;
    }
  });
  bindSessionDialog();
  maybe("connectNow")?.addEventListener("click", async () => {
    state.settings = collectSettings();
    await persistSettings().catch((error) => addTimeline("error", t("settings save failed: {error}", { error })));
    addTimeline("system", t("connecting to {endpoint}", { endpoint: `${state.settings.robotHost}:${state.settings.atlasPort}` }));
    refreshSystem();
  });
  maybe("startAudioServer")?.addEventListener("click", startAudioServer);
  maybe("checkAudioServer")?.addEventListener("click", checkAudioServer);
  maybe("refreshAudioDevices")?.addEventListener("click", refreshAudioRoute);
  maybe("refreshAudioRoute")?.addEventListener("click", refreshAudioRoute);
  maybe("audioBridgeAction")?.addEventListener("click", () => connectReverseAudio(selectedBridgeProvider()));
  maybe("micDeviceId")?.addEventListener("change", () => {
    state.settings.micDeviceId = maybe("micDeviceId")?.value || "";
    renderDeviceHint("mic");
    saveSettings();
  });
  maybe("speakerDeviceId")?.addEventListener("change", () => {
    state.settings.speakerDeviceId = maybe("speakerDeviceId")?.value || "";
    renderDeviceHint("speaker");
    saveSettings();
  });
  maybe("micNodeId")?.addEventListener("change", () => applyAudioRoute("mic"));
  maybe("speakerNodeId")?.addEventListener("change", () => applyAudioRoute("speaker"));
  maybe("enrollVoice")?.addEventListener("click", enrollVoice);
  maybe("testMicrophone")?.addEventListener("click", testMicrophone);
  maybe("testSpeaker")?.addEventListener("click", testSpeaker);
  const newChat = $("navChatBtn");
  newChat.addEventListener("click", (event) => {
    if (event.detail <= 1) newSession();
  });
  newChat.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.repeat) event.preventDefault();
  });
  document.querySelectorAll("[data-page]").forEach((button) => {
    if (button !== newChat) button.addEventListener("click", () => activatePage(button.dataset.page));
  });
  document.querySelectorAll("[data-page-link]").forEach((button) => {
    button.addEventListener("click", () => activatePage(button.dataset.pageLink));
  });
  document.querySelectorAll(".workspace-mode-btn[data-workspace-mode]").forEach((button) => {
    button.addEventListener("click", () => setWorkspaceMode(button.dataset.workspaceMode));
  });
  document.querySelectorAll("[data-page-action='voice-start']").forEach((button) => {
    button.addEventListener("click", startVoice);
  });
  maybe("openRtdlHistory")?.addEventListener("click", openRtdlHistory);
  maybe("closeRtdlHistory")?.addEventListener("click", closeRtdlHistory);
  maybe("openActiveRtdl")?.addEventListener("click", openActiveRtdl);
  maybe("closeActiveRtdl")?.addEventListener("click", closeActiveRtdl);
  maybe("toggleInspector")?.addEventListener("click", () => {
    const sidebar = $("chatSidebar");
    if (sidebar) {
      const isOpen = sidebar.classList.toggle("open");
      maybe("toggleInspector")?.classList.toggle("active", isOpen);
      maybe("toggleInspector")?.setAttribute("aria-pressed", String(isOpen));
      setTimeout(() => window.dispatchEvent(new Event("resize")), 320);
    }
  });
  maybe("closeInspectorBtn")?.addEventListener("click", () => {
    const sidebar = $("chatSidebar");
    if (sidebar) sidebar.classList.remove("open");
    maybe("toggleInspector")?.classList.remove("active");
    maybe("toggleInspector")?.setAttribute("aria-pressed", "false");
    setTimeout(() => window.dispatchEvent(new Event("resize")), 320);
  });
  const settingsTrigger = maybe("settingsTriggerBtn");
  const settingsPopover = maybe("settingsMenuPopover");
  function setSettingsPopover(open) {
    if (!settingsTrigger || !settingsPopover) return;
    settingsPopover.hidden = !open;
    settingsTrigger.classList.toggle("active", open);
    settingsTrigger.setAttribute("aria-expanded", String(open));
  }
  if (settingsTrigger && settingsPopover) {
    settingsTrigger.addEventListener("click", () => setSettingsPopover(settingsPopover.hidden));
    document.addEventListener("click", (event) => {
      if (!settingsPopover.hidden && !event.target.closest("#settingsDropdownWrapper")) {
        setSettingsPopover(false);
      }
    });
    settingsPopover.addEventListener("click", (event) => {
      if (event.target.closest("[data-page]")) setSettingsPopover(false);
    });
  }

  // Mobile Sidebar Drawer Management
  const desktopLayout = window.matchMedia("(min-width: 861px)");
  const navRail = document.querySelector(".nav-rail");
  const sidebarBackdrop = maybe("sidebarBackdrop");
  const mobileNavToggle = maybe("mobileNavToggle");
  const sidebarCloseBtn = maybe("sidebarCloseBtn");

  function setMobileSidebar(open) {
    if (!navRail) return;
    const shouldOpen = open ?? !navRail.classList.contains("open");
    if (!shouldOpen && !desktopLayout.matches && navRail.contains(document.activeElement)) {
      mobileNavToggle?.focus();
    }
    navRail.inert = !desktopLayout.matches && !shouldOpen;
    navRail.classList.toggle("open", shouldOpen);
    sidebarBackdrop?.classList.toggle("active", shouldOpen);
    mobileNavToggle?.classList.toggle("active", shouldOpen);
    mobileNavToggle?.setAttribute("aria-expanded", String(shouldOpen));
  }

  mobileNavToggle?.addEventListener("click", (e) => {
    e.stopPropagation();
    setMobileSidebar();
  });
  sidebarCloseBtn?.addEventListener("click", () => setMobileSidebar(false));
  sidebarBackdrop?.addEventListener("click", () => setMobileSidebar(false));

  navRail?.addEventListener("click", (event) => {
    const navItem = event.target.closest("[data-page], .history-open");
    if (navItem && !desktopLayout.matches) {
      setMobileSidebar(false);
    }
  });

  // Desktop Sidebar Collapse (n8n-style icon-only rail)
  const appShell = document.querySelector(".app-shell");
  const sidebarCollapseBtn = maybe("sidebarCollapseBtn");

  // The icon rail is a desktop layout. Its rules outrank the mobile drawer's,
  // so below the breakpoint the classes are dropped while the saved
  // preference is kept for when the window widens again.
  function savedSidebarCollapsed() {
    try {
      return localStorage.getItem("robonix.sidebar_collapsed") === "true";
    } catch (_) {
      return false;
    }
  }

  function setSidebarCollapsed(collapsed, { persist = true } = {}) {
    if (!navRail || !appShell) return;
    const isCollapsed = collapsed ?? !navRail.classList.contains("collapsed");
    const applied = isCollapsed && desktopLayout.matches;
    navRail.classList.toggle("collapsed", applied);
    appShell.classList.toggle("sidebar-collapsed", applied);
    if (persist) {
      try {
        localStorage.setItem("robonix.sidebar_collapsed", isCollapsed ? "true" : "false");
      } catch (_) {}
    }
    if (sidebarCollapseBtn) {
      const leftIcon = sidebarCollapseBtn.querySelector(".collapse-icon-left");
      const rightIcon = sidebarCollapseBtn.querySelector(".collapse-icon-right");
      if (leftIcon) leftIcon.style.display = applied ? "none" : "block";
      if (rightIcon) rightIcon.style.display = applied ? "block" : "none";
      const titleKey = applied ? "Expand sidebar" : "Collapse sidebar";
      sidebarCollapseBtn.setAttribute("title", t(titleKey));
      sidebarCollapseBtn.setAttribute("aria-label", t(titleKey));
    }
    // The width changes in one step, so the new size is already measurable.
    window.dispatchEvent(new Event("resize"));
  }

  setMobileSidebar(false);
  if (savedSidebarCollapsed()) setSidebarCollapsed(true, { persist: false });
  desktopLayout.addEventListener("change", () => {
    setMobileSidebar(false);
    setSidebarCollapsed(savedSidebarCollapsed(), { persist: false });
  });

  sidebarCollapseBtn?.addEventListener("click", () => setSidebarCollapsed());
  maybe("activeRtdlModal")?.addEventListener("click", (event) => {
    if (event.target === event.currentTarget) closeActiveRtdl();
  });
  maybe("rtdlHistoryModal")?.addEventListener("click", (event) => {
    if (event.target === event.currentTarget) closeRtdlHistory();
  });
  maybe("closeCallDetail")?.addEventListener("click", () => {
    const modal = $("callDetailModal");
    if (!modal) return;
    if (typeof modal.close === "function") modal.close();
    else modal.removeAttribute("open");
  });
  maybe("callDetailModal")?.addEventListener("click", event => {
    if (event.target !== event.currentTarget) return;
    const r = event.currentTarget.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) {
      if (typeof event.currentTarget.close === "function") event.currentTarget.close();
      else event.currentTarget.removeAttribute("open");
    }
  });
  maybe("closeNodeDetail")?.addEventListener("click", closeNodeDetail);
  maybe("nodeDetailModal")?.addEventListener("click", (event) => {
    if (event.target === event.currentTarget) closeNodeDetail();
  });
  // One Escape closes one layer, the topmost first. The call-detail <dialog>
  // closes itself on Escape before this listener runs, so its `open` flag is
  // already false here; capture-phase tracking catches that press instead.
  let dialogEscape = false;
  window.addEventListener("keydown", (event) => {
    dialogEscape = event.key === "Escape" && Boolean(maybe("callDetailModal")?.open);
  }, true);
  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (dialogEscape || maybe("callDetailModal")?.open) return;
    if (!maybe("accountModal")?.hidden) return closeAccountModal();
    if (!maybe("sessionDialog")?.hidden) return closeSessionDialog();
    if (sessionListActions?.open) {
      sessionListActions.open = false;
      sessionListActionsTrigger.focus();
      return;
    }
    if (settingsPopover && !settingsPopover.hidden) {
      setSettingsPopover(false);
      settingsTrigger?.focus();
      return;
    }
    if (!maybe("nodeDetailModal")?.hidden) return closeNodeDetail();
    if (!maybe("activeRtdlModal")?.hidden) return closeActiveRtdl();
    if (!maybe("rtdlHistoryModal")?.hidden) return closeRtdlHistory();
    if ($("chatSidebar")?.classList.contains("open")) {
      $("chatSidebar").classList.remove("open");
      maybe("toggleInspector")?.classList.remove("active");
      maybe("toggleInspector")?.setAttribute("aria-pressed", "false");
      setTimeout(() => window.dispatchEvent(new Event("resize")), 320);
    }
  });
}


/// Re-render every dynamic region after a language switch. Static markup is
/// handled by i18n.js walking data-i18n; this covers everything app.js writes
/// from state.
function handleI18nChange() {
  renderSessionChip();
  renderAccountUi();
  renderMessages();
  renderTimeline();
  renderPlan();
  renderActivePlans(state.activePlansError);
  renderHistory();
  restoreSessionListState();
  // The argument payload embeds a translated status, so an open node popup has
  // to be rebuilt for the new language (renderPlan skips it on purpose).
  if (detailSelections.live) {
    renderExecutionDetail(detailSelections.live.node, detailSelections.live.status, detailSelections.live.nodeState);
  }
  if (detailSelections.history) {
    renderHistoryExecutionDetail(detailSelections.history.node, detailSelections.history.status, detailSelections.history.nodeState);
  }
  renderHandsfree();
  syncVoiceControls();
  setText("voiceState", state.voiceRecording ? t("recording") : t("ready"));
  setText("audioLevelState", t(state.audio.vuState));
  if (state.lastSystemData) renderSystem(state.lastSystemData);
  setBusy(state.busy);
  renderUpdateCard();
  renderStudioTabs();
  syncStudioFrameLang();
  rerenderAudioRouteForLanguage();
}


window.addEventListener("robonix:i18n", handleI18nChange);

init();
