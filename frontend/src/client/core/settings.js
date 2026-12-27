import { renderSessionChip } from "../chat/storage.js";
import { $, clear, maybe, setText, setTextAll, t } from "./dom.js";
import { stopControl, stopPerception, syncWorkspaceActiveEngine } from "./router.js";
import { DEFAULT_ATLAS_PORT, launchEndpointOverrides, state } from "./state.js";
import { resetStudioState } from "../studio/studio.js";

export function wsUrl(path) {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}${path}`;
}

export function audioServerWsUrl(path) {
  if (!state.audio.wsUrl) return "";
  return `${state.audio.wsUrl.replace(/\/$/, "")}${path}`;
}

export function settingsForStorage(settings, storage) {
  if (!launchEndpointOverrides.size) return settings;
  const saved = { ...settings };
  for (const [field, previous] of launchEndpointOverrides) {
    if (previous[storage] === undefined) delete saved[field];
    else saved[field] = previous[storage];
  }
  saved.atlasEndpoint = buildAtlasEndpoint(saved.robotHost, saved.atlasPort);
  return saved;
}

export function saveSettings(settings = collectSettings()) {
  localStorage.setItem("robonix.settings", JSON.stringify(settingsForStorage(settings, "browser")));
}

export async function persistSettings() {
  const settings = collectSettings();
  saveSettings(settings);
  const persisted = settingsForStorage(settings, "server");
  if (!state.gatewayOverride) persisted.gatewayUrl = $("gatewayUrlSettings").value.trim();
  else delete persisted.gatewayUrl;
  if (!state.gatewayOverride && persisted.gatewayUrl !== state.settings.gatewayUrl && gatewayControl.drive) {
    stopGatewayDrive();
  }
  const result = await fetch("/api/settings", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings: persisted }),
  }).then((response) => response.json()).catch((error) => ({ ok: false, error: String(error) }));
  if (!result.ok) throw new Error(result.error || t("settings write failed"));
  if (!state.gatewayOverride) {
    const changed = state.settings.gatewayUrl !== (result.settings?.gatewayUrl || "");
    state.settings.gatewayUrl = result.settings?.gatewayUrl || "";
    $("gatewayUrlSettings").value = state.settings.gatewayUrl;
    saveSettings({ ...settings, gatewayUrl: state.settings.gatewayUrl });
    if (changed) {
      // The remembered view belongs to the previous gateway.
      gatewayPerception.view = null;
      gatewayPerception.selected = null;
      gatewayPerception.catalog = null;
      gatewayPerception.sources = [];
      gatewayPerception.prefsRestored = false;
      gatewayPerception.view = workspacePreferences().view;
      if (typeof stopGatewayDrive === "function") stopGatewayDrive(true);
      gatewayControl.catalog = null;
      gatewayControl.controllers = [];
      gatewayControl.controller = null;
      resetStudioState();
      if (isWorkspacePage()) {
        stopPerception();
        stopControl();
        gatewayControl.stageHost = state.workspaceMode === "observe" ? "perception" : "control";
        syncWorkspaceActiveEngine();
      }
    }
  }
  return result;
}

export function normalizeRobotHost(raw) {
  return String(raw || "").trim();
}

export function normalizeAtlasPort(raw) {
  const port = Number.parseInt(String(raw || "").trim(), 10);
  return Number.isFinite(port) && port > 0 ? port : DEFAULT_ATLAS_PORT;
}

export function parseAtlasEndpoint(raw) {
  const value = String(raw || "").trim();
  if (!value) return { host: "", port: DEFAULT_ATLAS_PORT };
  const normalized = value.includes("://") ? value : `grpc://${value}`;
  try {
    const url = new URL(normalized);
    return {
      host: url.hostname || "",
      port: url.port ? Number.parseInt(url.port, 10) : DEFAULT_ATLAS_PORT,
    };
  } catch (_) {
    return { host: "", port: DEFAULT_ATLAS_PORT };
  }
}

export function buildAtlasEndpoint(host, port) {
  const cleanHost = normalizeRobotHost(host);
  return cleanHost ? `${cleanHost}:${normalizeAtlasPort(port)}` : "";
}

export function loadStoredSettings() {
  try {
    return JSON.parse(localStorage.getItem("robonix.settings") || "{}");
  } catch (_) {
    return {};
  }
}


export function bindSettings() {
  const gatewayInput = $("gatewayUrlSettings");
  gatewayInput.value = state.settings.gatewayUrl;
  gatewayInput.disabled = state.gatewayOverride;
  if (maybe("robotHost")) $("robotHost").value = state.settings.robotHost || "";
  if (maybe("robotHostSettings")) $("robotHostSettings").value = state.settings.robotHost || "";
  if (maybe("atlasPort")) $("atlasPort").value = state.settings.atlasPort || DEFAULT_ATLAS_PORT;
  if (maybe("atlasPortSettings")) $("atlasPortSettings").value = state.settings.atlasPort || DEFAULT_ATLAS_PORT;
  if (maybe("liaisonEndpoint")) $("liaisonEndpoint").value = state.settings.liaisonEndpoint || "";
  if (maybe("userId")) $("userId").value = state.settings.userId || "";
  if (maybe("settingsUserId")) $("settingsUserId").value = state.settings.userId || "";
  if (maybe("recordSeconds")) $("recordSeconds").value = state.settings.recordSeconds || 30;
  if (maybe("settingsRecordSeconds")) $("settingsRecordSeconds").value = state.settings.recordSeconds || 30;
  if (maybe("language")) $("language").value = state.settings.language || "";
  if (maybe("micNodeId")) $("micNodeId").value = state.settings.micNodeId || "";
  if (maybe("micDeviceId")) $("micDeviceId").value = state.settings.micDeviceId || "";
  if (maybe("speakerNodeId")) $("speakerNodeId").value = state.settings.speakerNodeId || "";
  if (maybe("speakerDeviceId")) $("speakerDeviceId").value = state.settings.speakerDeviceId || "";
  if (maybe("enrollUserId")) $("enrollUserId").value = state.settings.enrollUserId || "";
  if (maybe("enrollUserName")) $("enrollUserName").value = state.settings.enrollUserName || "";
  const endpointEl = maybe("atlasEndpointDisplay");
  if (endpointEl) endpointEl.textContent = `${state.settings.robotHost || "127.0.0.1"}:${state.settings.atlasPort || DEFAULT_ATLAS_PORT}`;
  const userEl = maybe("userDisplay");
  if (userEl) userEl.textContent = state.settings.userId || "voice:client";
  renderSessionChip();

  ["robotHost", "atlasPort", "userId", "language", "liaisonEndpoint"].forEach((id) => {
    maybe(id)?.addEventListener("change", () => syncConnectionSettings(false));
  });
  ["robotHostSettings", "atlasPortSettings", "settingsUserId", "settingsRecordSeconds"].forEach((id) => {
    maybe(id)?.addEventListener("change", () => syncConnectionSettings(true));
  });
  // Changing enrollment fields must not rediscover devices and move the
  // enrollment button while the user is clicking it.
  ["enrollUserId", "enrollUserName", "recordSeconds"].forEach((id) => {
    maybe(id)?.addEventListener("change", () => {
      if (id === "recordSeconds") $("settingsRecordSeconds").value = $(id).value;
      state.settings = collectSettings();
      saveSettings();
    });
  });
  maybe("gatewayUrlSettings")?.addEventListener("change", () => {
    setText("settingsStatus", t("Changed locally. Select Save to persist."));
  });
  maybe("saveClientSettings")?.addEventListener("click", () => syncConnectionSettings(true, true));
}

export async function syncConnectionSettings(fromSettings = false, persist = false) {
  const hostSource = (fromSettings || document.activeElement?.id === "robotHostSettings") && maybe("robotHostSettings") ? "robotHostSettings" : "robotHost";
  const portSource = (fromSettings || document.activeElement?.id === "atlasPortSettings") && maybe("atlasPortSettings") ? "atlasPortSettings" : "atlasPort";
  const host = maybe(hostSource) ? normalizeRobotHost($(hostSource).value) : "";
  const port = maybe(portSource) ? normalizeAtlasPort($(portSource).value) : DEFAULT_ATLAS_PORT;
  if (host !== normalizeRobotHost(state.settings.robotHost)) launchEndpointOverrides.delete("robotHost");
  if (port !== normalizeAtlasPort(state.settings.atlasPort)) launchEndpointOverrides.delete("atlasPort");
  if (maybe("robotHost")) $("robotHost").value = host;
  if (maybe("robotHostSettings")) $("robotHostSettings").value = host;
  if (maybe("atlasPort")) $("atlasPort").value = port;
  if (maybe("atlasPortSettings")) $("atlasPortSettings").value = port;
  const userSource = (fromSettings || document.activeElement?.id === "settingsUserId") && maybe("settingsUserId") ? "settingsUserId" : "userId";
  const secondsSource = (fromSettings || document.activeElement?.id === "settingsRecordSeconds") && maybe("settingsRecordSeconds") ? "settingsRecordSeconds" : "recordSeconds";
  if (maybe("userId") && maybe(userSource)) $("userId").value = $(userSource).value.trim();
  if (maybe("settingsUserId") && maybe(userSource)) $("settingsUserId").value = $(userSource).value.trim();
  if (maybe("recordSeconds") && maybe(secondsSource)) $("recordSeconds").value = $(secondsSource).value;
  if (maybe("settingsRecordSeconds") && maybe(secondsSource)) $("settingsRecordSeconds").value = $(secondsSource).value;
  const syncEndpoint = maybe("atlasEndpointDisplay");
  if (syncEndpoint) syncEndpoint.textContent = `${host || "127.0.0.1"}:${port || DEFAULT_ATLAS_PORT}`;
  const syncUser = maybe("userDisplay");
  if (syncUser) syncUser.textContent = (maybe(userSource) ? $(userSource).value.trim() : "") || "voice:client";
  state.settings = collectSettings();
  saveSettings();
  window.dispatchEvent(new CustomEvent("robonix:settings"));
  if (!persist) {
    setText("settingsStatus", t("Changed locally. Select Save to persist."));
    return;
  }
  setText("settingsStatus", t("Saving..."));
  try {
    const result = await persistSettings();
    setText("settingsStatus", t("Saved to {path}.", { path: result.path }));
  } catch (error) {
    setText("settingsStatus", t("Save failed: {error}", { error }));
  }
}

export function collectSettings() {
  const keystoneUserId = state.account?.keystoneEnabled && state.account?.user?.userId
    ? state.account.user.userId
    : "";
  return {
    gatewayUrl: state.settings.gatewayUrl || "",
    robotHost: normalizeRobotHost(maybe("robotHost")?.value || state.settings.robotHost || ""),
    atlasPort: normalizeAtlasPort(maybe("atlasPort")?.value || state.settings.atlasPort || DEFAULT_ATLAS_PORT),
    atlasEndpoint: buildAtlasEndpoint(
      maybe("robotHost")?.value || state.settings.robotHost || "",
      maybe("atlasPort")?.value || state.settings.atlasPort || DEFAULT_ATLAS_PORT,
    ),
    liaisonEndpoint: maybe("liaisonEndpoint")?.value.trim() || state.settings.liaisonEndpoint || "",
    userId: keystoneUserId || maybe("userId")?.value.trim() || state.settings.userId || "",
    authSessionToken: state.account?.sessionToken || "",
    sessionId: state.sessionId,
    recordSeconds: Number(maybe("recordSeconds")?.value || state.settings.recordSeconds || 30),
    language: maybe("language")?.value.trim() || state.settings.language || "",
    micNodeId: maybe("micNodeId")?.value.trim() || state.settings.micNodeId || "",
    micDeviceId: maybe("micDeviceId")?.value.trim() || state.settings.micDeviceId || "",
    speakerNodeId: maybe("speakerNodeId")?.value.trim() || state.settings.speakerNodeId || "",
    speakerDeviceId: maybe("speakerDeviceId")?.value.trim() || state.settings.speakerDeviceId || "",
    ttsNodeId: state.settings.ttsNodeId || "",
    enrollUserId: maybe("enrollUserId")?.value.trim() || state.settings.enrollUserId || "",
    enrollUserName: maybe("enrollUserName")?.value.trim() || state.settings.enrollUserName || "",
    modelId: state.settings.modelId || "",
    reasoningEffort: maybe("reasoningEffortSelect")?.value ?? state.settings.reasoningEffort ?? "",
    temperature: state.settings.temperature ?? "",
    maxTokens: state.settings.maxTokens ?? "",
  };
}

export function interactionSettings(useActiveTurn = false) {
  const settings = collectSettings();
  if (useActiveTurn && state.activePilotSessionId) {
    settings.sessionId = state.activePilotSessionId;
  }
  return settings;
}

// The right sidebar keeps all three panels in the DOM but shows one at a time;
// the menu at the top of the column picks which. Panels are never rebuilt, so
// the goal card, the execution tree, the node detail, and the event log keep
// rendering into them while they are hidden.

export async function refreshSystem() {
  const atlas = buildAtlasEndpoint($("robotHost").value, $("atlasPort").value);
  if (!atlas) {
    renderSystem({ error: t("Set Robot Host and Atlas Port first."), summary: { state: "offline" }, requiredContracts: [], providers: [] });
    return;
  }
  const data = await fetch(`/api/system?atlas=${encodeURIComponent(atlas)}`).then((r) => r.json()).catch((error) => ({ error: String(error) }));
  renderSystem(data);
}

export function renderSystem(data) {
  state.lastSystemData = data;
  const summary = data.summary || {};
  const stateLabel = data.error ? "offline" : summary.state || "unknown";
  const offline = stateLabel === "offline";
  const online = ["ready", "idle", "degraded"].includes(stateLabel);
  $("connectionState").textContent = t(stateLabel);
  $("refreshSystem").classList.toggle("offline", offline);
  $("refreshSystem").classList.toggle("online", online);
  $("refreshSystem").classList.toggle("degraded", stateLabel === "degraded");
  maybe("endpointBadge")?.classList.toggle("online", online);
  maybe("endpointBadge")?.classList.toggle("offline", offline);
  if (maybe("connectNow")) {
    const connectBtn = $("connectNow");
    const label = connectBtn.querySelector(".connect-label") || connectBtn;
    label.textContent = online ? t("Connected") : t("Connect");
    connectBtn.classList.toggle("connected", online);
    connectBtn.title = online ? t("Atlas is reachable") : t("Check Atlas connection");
  }
  if (maybe("metricState")) $("metricState").textContent = t(stateLabel);
  if (maybe("metricActive")) $("metricActive").textContent = String(summary.active || 0);
  if (maybe("metricErrors")) $("metricErrors").textContent = String(summary.errors || 0);
  renderRobotState(data);

  const contractRoot = maybe("contractList");
  if (!contractRoot) return;
  clear(contractRoot);
  (data.requiredContracts || []).forEach((item) => {
    const row = document.createElement("div");
    row.className = "contract-row";
    const label = document.createElement("strong");
    label.textContent = item.label;
    const status = document.createElement("span");
    status.className = item.available ? "ok" : "warn";
    status.textContent = item.available ? item.providers.join(", ") : t("missing");
    row.append(label, status);
    contractRoot.appendChild(row);
  });

  const providerRoot = maybe("providerList");
  if (!providerRoot) return;
  clear(providerRoot);
  if (data.error) {
    const row = document.createElement("div");
    row.className = "provider-row";
    row.textContent = data.error;
    providerRoot.appendChild(row);
    return;
  }
  (data.providers || []).forEach((provider) => {
    const row = document.createElement("div");
    row.className = "provider-row";
    const title = document.createElement("strong");
    title.textContent = provider.id;
    const meta = document.createElement("span");
    meta.textContent = `${provider.kind}  ${provider.state}  ${provider.capabilities.length} ${t("cap(s)")}`;
    row.append(title, meta);
    providerRoot.appendChild(row);
  });
}

export function renderRobotState(data) {
  if (!document.querySelector("[data-robot-state-list]")) return;
  const contracts = data.requiredContracts || [];
  const summary = data.summary || {};
  const recording = Boolean(state.voiceRecording);
  const audioReady = contractAvailable(contracts, "Speaker") || contractAvailable(contracts, "TTS");
  const rows = [
    { label: t("Base"), icon: "B", ok: contractAvailable(contracts, "Executor") || contractAvailable(contracts, "Liaison submit"), status: t("OK"), value: "0.00 m/s", source: "mock" },
    { label: t("Arm"), icon: "A", ok: summary.errors === 0, status: t("OK"), value: t("Idle"), source: "mock" },
    { label: t("Head / Camera"), icon: "C", ok: true, status: t("OK"), value: t("Tracking"), source: "mock" },
    { label: t("Battery"), icon: "P", ok: true, status: "86%", value: "2h 14m", source: "mock", battery: 86 },
    { label: t("Localization"), icon: "L", ok: !data.error, status: t("OK"), value: "0.04 m", source: "mock", separated: true },
    { label: t("Navigation"), icon: "N", ok: contractAvailable(contracts, "Executor"), status: state.busy ? t("Moving") : t("Ready"), value: state.busy ? "0.32 m" : "0.00 m", source: "derived", warn: state.busy },
    { label: t("Audio Input"), icon: "M", ok: contractAvailable(contracts, "Mic") || contractAvailable(contracts, "ASR"), status: recording ? t("Listening") : t("Standby"), value: "", source: "real", wave: recording },
    { label: t("Audio Output"), icon: "S", ok: audioReady, status: state.ttsPlaying ? t("Speaking") : t("Ready"), value: "", source: "real", wave: state.ttsPlaying },
    { label: t("Connection"), icon: "O", ok: !data.error, status: data.error ? t("Offline") : t("Online"), value: "", source: "real", separated: true },
    { label: t("Safety"), icon: "!", ok: summary.errors === 0, status: summary.errors ? t("{count} error(s)", { count: summary.errors }) : t("OK"), value: "", source: "derived", danger: summary.errors > 0 },
  ];
  setTextAll("[data-robot-mode]", data.error ? t("Offline") : state.busy ? t("Executing") : t("Ready"));
  document.querySelectorAll("[data-robot-state-list]").forEach((root) => {
    clear(root);
    rows.forEach((item) => {
      const row = document.createElement("div");
      row.className = `robot-state-row${item.separated ? " separated" : ""}`;
      row.title = t("source: {source}", { source: item.source });
      const icon = document.createElement("span");
      icon.className = `state-icon ${item.danger ? "danger" : item.ok ? "ok" : "warn"}`;
      icon.textContent = item.icon;
      const label = document.createElement("strong");
      label.textContent = item.label;
      const stateEl = document.createElement("span");
      stateEl.className = item.danger ? "bad" : item.warn ? "warn" : item.ok ? "ok" : "warn";
      stateEl.textContent = item.status;
      const value = document.createElement("span");
      value.textContent = item.value;
      row.append(icon, label, stateEl, value);
      root.appendChild(row);
      if (item.battery) {
        const bar = document.createElement("div");
        bar.className = "battery-meter";
        const fill = document.createElement("span");
        fill.style.width = `${item.battery}%`;
        bar.appendChild(fill);
        root.appendChild(bar);
      }
      if (item.wave) {
        const wave = document.createElement("span");
        wave.className = "audio-wave";
        value.appendChild(wave);
      }
    });
  });
}

export function contractAvailable(contracts, label) {
  const found = contracts.find((item) => item.label === label);
  return Boolean(found?.available);
}

/// Make `base` unique among the other conversations by appending a counter,
/// so a sidebar of identically-named chats stays tellable apart. Only the
/// conversation being written is renamed; existing titles are left alone.
///
/// An existing " (n)" is stripped before counting, so deriving a name from an
/// already-numbered one yields "123 (3)" rather than compounding it into
/// "123 (2) (2)".
