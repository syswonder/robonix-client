import { addErrorMessage, addMessage, addStatusLine, addTimeline, beginStream, beginTurnProgress, endStream, handlePilotEvent, hasActiveTurn, settleTurnAfterStream, wireStream } from "../chat/messages.js";
import { snapshotHasActiveTasks } from "../chat/rtdl.js";
import { openSessionDialog } from "../chat/storage.js";
import { requireAccountReady } from "../core/account.js";
import { $, clear, escapeHtml, maybe, routeOption, sanitizeId, setButtonLabel, setText, t } from "../core/dom.js";
import { audioServerWsUrl, collectSettings, interactionSettings, persistSettings, saveSettings, wsUrl } from "../core/settings.js";
import { AUDIO_LOG_MAX_CHARS, AUDIO_LOG_MAX_LINES, state } from "../core/state.js";

export function selectedBridgeProvider() {
  const bridges = (state.audio.route.bridgeProviders || []).map((provider) => provider.id);
  const selected = [maybe("micNodeId")?.value, maybe("speakerNodeId")?.value];
  return selected.find((id) => id && bridges.includes(id)) || "";
}

// Connects this client to the robot's audio bridge. An occupied bridge is never
// taken silently: the user is asked first, and `onConnected` runs afterwards.
export async function connectReverseAudio(providerId, { takeOver = false, onConnected = null } = {}) {
  if (!providerId) return { ok: false, skipped: true };
  const result = await fetch("/api/audio-reverse/connect", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings: collectSettings(), providerId, takeOver }),
  }).then((r) => r.json()).catch((error) => ({ ok: false, error: String(error) }));
  if (result.busy) {
    promptBridgeTakeover(providerId, onConnected);
  } else {
  appendAudioLog(result.ok
    ? t("reverse audio target {target}", { target: result.target })
    : t("reverse audio error: {error}", { error: result.error || "unknown" }));
    if (result.ok && onConnected) onConnected();
  }
  refreshReverseBridge();
  return result;
}

export function promptBridgeTakeover(providerId, onConnected = null) {
  openSessionDialog({
    kind: "takeover",
    onConfirm: () => connectReverseAudio(providerId, { takeOver: true, onConnected }),
  });
}

export async function refreshReverseBridge() {
  const row = maybe("audioBridgeRow");
  const label = maybe("audioBridgeState");
  const button = maybe("audioBridgeAction");
  if (!row || !label || !button) return;
  const provider = selectedBridgeProvider();
  if (!provider) {
    row.hidden = true;
    return;
  }
  const status = await fetch("/api/audio-reverse/status")
    .then((r) => r.json())
    .catch(() => null);
  if (!status || selectedBridgeProvider() !== provider) return;
  const mine = status.connected && status.providerId === provider;
  label.textContent = mine
    ? t("Connected: the robot uses this computer's audio.")
    : status.takenOver && status.providerId === provider
      ? t("Taken over by another client.")
      : t("Not connected: the robot is not using this computer's audio.");
  setButtonLabel(button, status.takenOver && !mine ? t("Take back") : t("Connect"));
  button.hidden = mine;
  row.hidden = false;
}

export async function refreshHandsfree() {
  const button = maybe("handsfreeToggle");
  if (!button || state.handsfree.busy || !collectSettings().atlasEndpoint) return;
  const result = await fetch("/api/handsfree/status", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings: collectSettings() }),
  }).then((r) => r.json()).catch((error) => ({ available: false, state: "unavailable", error: String(error) }));
  state.handsfree = { ...state.handsfree, ...result };
  renderHandsfree();
  syncHandsfreeEventStream();
}

export async function toggleHandsfree() {
  if (state.voiceActive) {
    addStatusLine(t("Stop the active F2 voice session before changing hands-free mode."), "activity", "Stop the active F2 voice session before changing hands-free mode.");
    return;
  }
  if (state.handsfree.busy) return;
  state.handsfree.busy = true;
  renderHandsfree();
  const enabled = !state.handsfree.enabled;
  const result = await fetch("/api/handsfree/set", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings: collectSettings(), enabled }),
  }).then((r) => r.json()).catch((error) => ({ available: false, ok: false, state: "unavailable", error: String(error) }));
  if (result.busy) {
    state.handsfree.busy = false;
    renderHandsfree();
    promptBridgeTakeover(result.providerId, toggleHandsfree);
    return;
  }
  state.handsfree = { ...state.handsfree, ...result, busy: false };
  renderHandsfree();
  syncHandsfreeEventStream();
  addTimeline(result.ok ? "voice" : "error", result.ok
    ? t(enabled ? "robot hands-free enabled" : "robot hands-free disabled")
    : t("hands-free: {error}", { error: result.error || result.detail || t("unavailable") }));
}

export function renderHandsfree() {
  const button = maybe("handsfreeToggle");
  const label = maybe("handsfreeState");
  if (!button || !label) return;
  const status = state.handsfree.state || "unavailable";
  const active = state.handsfree.enabled && ["starting", "listening", "triggered", "acknowledging", "in_voice"].includes(status);
  button.classList.toggle("offline", !active);
  button.classList.toggle("listening", status === "listening");
  button.classList.toggle("recording", status === "suspended");
  button.classList.toggle("busy", state.handsfree.busy || ["triggered", "acknowledging", "in_voice"].includes(status));
  button.classList.toggle("unavailable", status === "unavailable");
  button.classList.toggle("error", status === "error");
  const statusLabels = {
    unavailable: "Hands-free unavailable",
    error: "Hands-free error",
    listening: "Listening",
    acknowledging: "Acknowledging",
    in_voice: "Hands-free active",
    suspended: "Recording",
  };
  const statusLabel = statusLabels[status];
  label.textContent = state.handsfree.busy
    ? t("Hands-free...")
    : statusLabel
      ? t(statusLabel)
        : state.handsfree.enabled
          ? t("Hands-free {status}", { status: t(status) })
          : t("Hands-free off");
  if (status === "unavailable") {
    button.title = state.handsfree.error || t(statusLabel);
  } else if (status === "error") {
    button.title = state.handsfree.lastError || t(statusLabel);
  } else {
    button.title = state.handsfree.keyword
    ? t("Last wake phrase: {phrase}", { phrase: state.handsfree.keyword })
      : t("Robot-local wake phrase configured by Speech");
  }
  syncVoiceControls();
}

export function handsfreeOwnsMicrophone() {
  return Boolean(state.handsfree.enabled && [
    "starting", "listening", "triggered", "acknowledging", "in_voice",
  ].includes(state.handsfree.state));
}

export function syncVoiceControls() {
  const recordingBlocked = state.voiceActive && !state.ttsPlaying;
  const disabled = recordingBlocked;
  // While capture runs, the start control has nothing left to do and its
  // twin ("Stop recording") is what F2 now triggers. Leaving both on screen
  // showed two conflicting voice buttons at once, so hide this one outright
  // rather than only disabling it.
  const hideStart = state.voiceRecording && state.voiceFinishSupported;
  const title = state.ttsPlaying
      ? t("Interrupt speech and start a new voice turn (F2)")
      : state.voiceActive
        ? t("Voice recording is already active")
        : state.busy
          ? t("Record a spoken instruction for the running task (F2)")
          : t("Start voice recording (F2)");
  maybe("voiceButton")?.toggleAttribute("disabled", disabled);
  if (maybe("voiceButton")) $("voiceButton").title = title;
  document.querySelectorAll("[data-page-action='voice-start']").forEach((button) => {
    button.toggleAttribute("disabled", disabled);
    button.hidden = hideStart;
    button.title = title;
  });
  const micTest = maybe("testMicrophone");
  if (micTest) {
    const micBlocked = handsfreeOwnsMicrophone() || state.voiceActive;
    micTest.toggleAttribute("disabled", micBlocked);
    micTest.title = state.voiceActive
      ? t("An F2 voice session owns this microphone. Stop it before testing the route.")
      : handsfreeOwnsMicrophone()
        ? t("Hands-free owns this microphone. Turn it off before running an exclusive microphone test.")
        : t("Capture one second through the selected Robonix microphone route.");
  }
  const handsfree = maybe("handsfreeToggle");
  if (handsfree) handsfree.toggleAttribute("disabled", state.voiceActive || state.handsfree.busy);
  const finishButton = maybe("finishVoiceButton");
  if (finishButton) {
    const show = state.voiceRecording && state.voiceFinishSupported;
    finishButton.hidden = !show;
    if (show && !state.finishInFlight) {
      finishButton.disabled = false;
      setButtonLabel(finishButton, t("Stop recording"));
    }
    finishButton.title = state.voiceFinishSupported
      ? t("Stop recording and send what you have said so far (F2). Does not cancel the task.")
      : t("This robot does not advertise robonix/system/liaison/voice/finish, so recordings can only end on their own.");
  }
}

export function stopHandsfreeEventStream() {
  if (state.handsfreeReconnect) {
    clearTimeout(state.handsfreeReconnect);
    state.handsfreeReconnect = null;
  }
  if (state.handsfreeSocket) {
    const socket = state.handsfreeSocket;
    state.handsfreeSocket = null;
    socket.close(1000, "hands-free disabled");
  }
}

export function syncHandsfreeEventStream() {
  if (!state.handsfree.enabled || !collectSettings().atlasEndpoint) {
    stopHandsfreeEventStream();
    return;
  }
  const current = state.handsfreeSocket;
  if (current && [WebSocket.CONNECTING, WebSocket.OPEN].includes(current.readyState)) return;
  if (state.handsfreeReconnect) return;

  const socket = new WebSocket(wsUrl("/ws/handsfree-events"));
  state.handsfreeSocket = socket;
  socket.onopen = () => {
    socket.send(JSON.stringify({ settings: collectSettings() }));
    addStatusLine(t("Watching robot hands-free interaction."), "activity", "Watching robot hands-free interaction.", null, { transient: true });
  };
  socket.onmessage = (message) => {
    const payload = JSON.parse(message.data);
    if (payload.type === "voice_event") handleVoiceEvent(payload.event);
    if (payload.type === "accepted") addTimeline("voice", t("hands-free event stream connected"));
    // The stream reconnects every 1.5 s, so say it once instead of prompting each time.
    if (payload.type === "bridge_busy" && !state.handsfreeBridgeBusyShown) {
      state.handsfreeBridgeBusyShown = true;
      addStatusLine(t("The audio bridge is in use by another client."), "activity", "The audio bridge is in use by another client.");
    }
    if (payload.type === "error") addMessage("error", payload.error || t("hands-free event stream failed"));
  };
  socket.onclose = () => {
    if (state.handsfreeSocket === socket) state.handsfreeSocket = null;
    if (!state.handsfree.enabled) return;
    state.handsfreeReconnect = setTimeout(() => {
      state.handsfreeReconnect = null;
      syncHandsfreeEventStream();
    }, 1500);
  };
}


export function stopActiveVoiceSession() {
  const socket = state.activeVoiceSocket;
  if (!state.voiceActive || !socket) return;
  const sendStop = () => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "stop" }));
  };
  if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener("open", sendStop, { once: true });
  else sendStop();
}

export function finishVoiceCapture() {
  // Distinct from stopActiveVoiceSession(): this submits what's been said
  // so far instead of discarding the turn, for when background noise keeps
  // the ASR backend's own silence detection from ever firing.
  const socket = state.activeVoiceSocket;
  if (!state.voiceRecording || !socket || state.finishInFlight) return;
  state.finishInFlight = true;
  const button = maybe("finishVoiceButton");
  if (button) {
    button.disabled = true;
    setButtonLabel(button, t("Stopping"));
  }
  addStatusLine(t("Stopping recording; submitting what has been recognized so far."), "activity", "Stopping recording; submitting what has been recognized so far.", null, { transient: true });
  const send = () => {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "finish" }));
  };
  if (socket.readyState === WebSocket.CONNECTING) socket.addEventListener("open", send, { once: true });
  else send();
}

export function startVoice() {
  if (!requireAccountReady()) return;
  if (state.voiceActive) {
    addStatusLine(t("Voice recording is already active."), "activity", "Voice recording is already active.");
    return;
  }
  const wasBusy = hasActiveTurn();
  if (!wasBusy) beginTurnProgress({ reset: true });
  state.voiceActive = true;
  state.turnReplied = false;
  state.lastTaskStatusKey = "";
  maybe("voiceButton")?.classList.add("active");
  document.querySelectorAll("[data-page-action='voice-start']").forEach((button) => button.classList.add("active"));
  if (maybe("voiceState")) $("voiceState").textContent = t("recording");
  syncVoiceControls();
  addStatusLine(t("Listening for voice input."), "activity", "Listening for voice input.", null, { transient: true });
  addTimeline("voice", wasBusy ? t("voice input for running task") : t("voice session requested"));
  const socket = new WebSocket(wsUrl("/ws/voice"));
  beginStream(socket);
  socket.robonixVoiceMode = "voice";
  state.activeVoiceSocket = socket;
  socket.onopen = () => socket.send(JSON.stringify({
    settings: interactionSettings(wasBusy),
    steer: wasBusy,
    interactionMode: wasBusy ? "steer" : "voice",
    expectedTurnId: wasBusy ? state.activeTurnId : "",
  }));
  wireStream(socket, () => {
    const ownsCapture = state.activeVoiceSocket === socket;
    const lostMidTurn = !socket.robonixAborted
      && !socket.robonixDone
      && !socket.robonixTerminal
      && !socket.robonixErrorSeen
      && !socket.robonixBridgeBusy
      && !state.stopInFlight
      && (
        socket.robonixPartial
        || !state.turnReplied
        || (ownsCapture && state.voiceRecording)
        || Boolean(state.activeTurnId)
        || snapshotHasActiveTasks(state.taskState)
      );
    if (lostMidTurn) {
      socket.robonixErrorSeen = true;
      socket.robonixDisconnected = true;
      socket.robonixErrorText = t("Connection to Robonix voice stream closed unexpectedly");
      addErrorMessage({
        summary: "Connection to Robonix voice stream closed unexpectedly",
        category: "service_unavailable",
      });
      addTimeline("error", t("Connection to Robonix voice stream closed unexpectedly"));
    }
    if (ownsCapture) {
      state.activeVoiceSocket = null;
      state.voiceActive = false;
      state.finishInFlight = false;
      // A socket that dies mid-capture never delivers recording_done, so the
      // flag has to be cleared here too or the control outlives the session.
      state.voiceRecording = false;
    }
    if (!socket.robonixAborted) {
      endStream(socket);
      settleTurnAfterStream(socket);
    }
    if (ownsCapture) finishVoiceCaptureUi();
    syncVoiceControls();
  }, socket);
  syncVoiceControls();
}


export function handleVoiceEvent(event, sourceSocket = null) {
  const label = event.statusMessage || event.text || event.error || event.kind;
  // Liaison reports the microphone's own lifecycle, so drive the finish
  // control off these rather than off the socket, which stays open through
  // Pilot and TTS long after capture has ended.
  if (event.kind === "recording_started") setVoiceRecording(true);
  else if (["recording_done", "asr_final", "session_done", "error"].includes(event.kind)) {
    setVoiceRecording(false);
  }
  if (event.kind === "asr_final") {
    const mode = sourceSocket?.robonixVoiceMode || "voice";
    // The recognized utterance opens a new turn: its activity run starts
    // unfolded again and non-steer voice turns get fresh turn-progress metrics.
    beginTurnProgress({ reset: !hasActiveTurn() });
    state.turnReplied = false;
    state.lastTaskStatusKey = "";
    addMessage("user", event.text, mode);
    if (sourceSocket && state.activeVoiceSocket === sourceSocket) {
      state.activeVoiceSocket = null;
      state.voiceActive = false;
      state.finishInFlight = false;
      finishVoiceCaptureUi();
      syncVoiceControls();
    }
  } else if (event.kind === "pilot" && event.pilot) {
    handlePilotEvent(event.pilot, { source: "voice" });
  } else if (event.kind === "tts_started") {
    setTtsAura(true);
    const ttsKey = label || "TTS playback started";
    addStatusLine(t(ttsKey), "activity", ttsKey, null, { transient: true });
    addTimeline("voice", label || t("TTS playback started"));
  } else if (event.kind === "tts_done") {
    setTtsAura(false);
    const skipped = String(label || "").toLowerCase().includes("skipped");
    const ttsKey = skipped ? "Speech synthesis (TTS) failed" : label || "TTS playback done";
    if (skipped) addErrorMessage(event.errorInfo || { summary: ttsKey, category: "voice" });
    else addStatusLine(t(ttsKey), "activity", ttsKey, null, { transient: true });
    addTimeline(skipped ? "error" : "voice", t(ttsKey));
  } else if (event.kind === "error") {
    const info = event.errorInfo || {
      summary: event.error || "voice error",
      detail: event.error || "",
      category: "voice",
    };
    addErrorMessage(info);
    addTimeline("error", info.summary ? t(info.summary, info.summaryParams || undefined) : (event.error || t("voice error")));
  } else {
    addTimeline("voice", label);
  }
}

/// Flip the mic-capture flag and re-sync the controls bound to it. Clearing
/// it also clears any in-flight finish request, since a capture that has
/// ended cannot still be finishing.
export function setVoiceRecording(active) {
  if (state.voiceRecording === active) return;
  state.voiceRecording = active;
  if (!active) state.finishInFlight = false;
  syncVoiceControls();
}

export function finishVoiceCaptureUi() {
  maybe("voiceButton")?.classList.remove("active");
  document.querySelectorAll("[data-page-action='voice-start']").forEach((button) => button.classList.remove("active"));
  if (maybe("voiceState")) $("voiceState").textContent = t("ready");
}


export let voiceFinishSupportedFor = "";

export async function refreshVoiceFinishSupport() {
  // Older liaisons never registered robonix/system/liaison/voice/finish, so
  // absence just means "not upgraded yet" -- keep the button hidden rather
  // than let a click fail with a raw gRPC UNIMPLEMENTED error.
  const settings = collectSettings();
  const key = JSON.stringify(settings);
  // Support does not go away while the settings stay the same; only keep
  // probing (every 7 s) until it shows up or the target changes.
  if (state.voiceFinishSupported && key === voiceFinishSupportedFor) return;
  const result = await fetch("/api/voice/finish-supported", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings }),
  }).then((r) => r.json()).catch(() => ({ supported: false }));
  state.voiceFinishSupported = Boolean(result.supported);
  voiceFinishSupportedFor = state.voiceFinishSupported ? key : "";
  syncVoiceControls();
}


export function updateSessionRoleBadges() {
  const currentMic = maybe("micNodeId")?.value || "";
  const currentSpeaker = maybe("speakerNodeId")?.value || "";

  document.querySelectorAll(".primitive-card").forEach((card) => {
    const pid = card.dataset.providerId;
    const badgeWrap = card.querySelector(".primitive-role-badges");
    if (!badgeWrap) return;
    badgeWrap.innerHTML = "";
    if (pid && pid === currentMic) {
      const b = document.createElement("span");
      b.className = "session-role-badge input";
      b.textContent = t("Session Input");
      badgeWrap.appendChild(b);
    }
    if (pid && pid === currentSpeaker) {
      const b = document.createElement("span");
      b.className = "session-role-badge output";
      b.textContent = t("Session Output");
      badgeWrap.appendChild(b);
    }
  });
}

export function createPrimitiveCardElement(provider, route) {
  const safeId = "prim_" + sanitizeId(provider.id);
  const row = document.createElement("div");
  row.className = "audio-device-row primitive-card";
  row.id = `${safeId}_card`;
  row.dataset.providerId = provider.id;

  const supportsInput = (route.micProviders || []).some((p) => p.id === provider.id) ||
    (route.bridgeProviders || []).some((p) => p.id === provider.id);
  const supportsOutput = (route.speakerProviders || []).some((p) => p.id === provider.id) ||
    (route.bridgeProviders || []).some((p) => p.id === provider.id);

  row.innerHTML = `
    <div class="audio-device-heading">
      <div class="pipeline-icon-badge primitive" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <rect x="9" y="9" width="6" height="6" />
          <path d="M9 1v3" /><path d="M15 1v3" /><path d="M9 20v3" /><path d="M15 20v3" />
          <path d="M20 9h3" /><path d="M20 14h3" /><path d="M1 9h3" /><path d="M1 14h3" />
        </svg>
      </div>
      <div class="prim-info">
        <div class="prim-name-row">
          <span class="primitive-title">${escapeHtml(provider.id)}</span>
        </div>
        <div class="primitive-role-badges"></div>
      </div>
    </div>

    <div class="audio-device-actions">
      <div class="primitive-status-badge" id="${safeId}_status">
        <span class="primitive-status-dot" aria-hidden="true"></span>
        <span class="primitive-status-text" id="${safeId}_statusText">${t("Checking...")}</span>
      </div>
      <button class="button icon-btn compact-button" id="${safeId}_refreshBtn" type="button" title="${t("Refresh")}" data-i18n-title="Refresh">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
        </svg>
      </button>
      <button class="button compact-button takeover-action-btn" id="${safeId}_takeoverBtn" type="button" hidden>
        <span data-i18n="Take over">${t("Take over")}</span>
      </button>
    </div>
    <div class="audio-device-fields">
      ${[
        ["input", "Physical Input Device", supportsInput],
        ["output", "Physical Output Device", supportsOutput],
      ].filter(([, , supported]) => supported).map(([kind, label]) => `
        <label class="audio-device-field">
          <span class="audio-field-label" data-i18n="${label}">${t(label)}</span>
          <select class="audio-select" id="${safeId}_${kind}" disabled></select>
        </label>
      `).join("")}
    </div>
    <small class="audio-device-hint" id="${safeId}_hint" role="status"></small>
  `;

  return row;
}

export async function autoApplyPrimitiveDevice(provider, card, kind, deviceId) {
  const safeId = "prim_" + sanitizeId(provider.id);
  const inputSelect = maybe(`${safeId}_input`);
  const outputSelect = maybe(`${safeId}_output`);
  const hintEl = maybe(`${safeId}_hint`);
  if (hintEl) hintEl.textContent = t("Applying...");

  const selects = [inputSelect, outputSelect].filter(Boolean);
  const refreshBtn = maybe(`${safeId}_refreshBtn`);
  if (refreshBtn) refreshBtn.disabled = true;
  selects.forEach((select) => { select.disabled = true; });

  const applyRes = await fetch("/api/audio-route/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      settings: collectSettings(),
      providerId: provider.id,
      [kind === "input" ? "inputId" : "outputId"]: deviceId,
    }),
  }).then((r) => r.json()).catch((err) => ({ ok: false, error: String(err) }));

  let saveError = "";
  const side = kind === "input" ? "mic" : "speaker";
  if (applyRes.ok && provider.id === state.settings[`${side}NodeId`]) {
    const deviceKey = `${side}DeviceId`;
    state.settings[deviceKey] = deviceId;
    if (maybe(deviceKey)) $(deviceKey).value = deviceId;
    try {
      await persistSettings();
    } catch (error) {
      saveError = error.message;
    }
  }
  if (!card.isConnected) return;
  await loadPrimitiveCardDevices(provider, card);
  if (hintEl && (!applyRes.ok || saveError || !hintEl.textContent)) {
    hintEl.classList.toggle("is-error", !applyRes.ok || Boolean(saveError));
    hintEl.textContent = !applyRes.ok
      ? t("Route apply failed: {error}", { error: applyRes.error || t("unknown error") })
      : saveError ? t("Settings save failed: {error}", { error: saveError }) : t("Saved");
  }
}

export async function loadPrimitiveCardDevices(provider, card) {
  const safeId = "prim_" + sanitizeId(provider.id);
  const statusBadge = maybe(`${safeId}_status`);
  const statusText = maybe(`${safeId}_statusText`);
  const inputSelect = maybe(`${safeId}_input`);
  const outputSelect = maybe(`${safeId}_output`);
  const hintEl = maybe(`${safeId}_hint`);
  const takeoverBtn = maybe(`${safeId}_takeoverBtn`);
  const refreshBtn = maybe(`${safeId}_refreshBtn`);

  if (statusText) statusText.textContent = t("Checking...");
  if (statusBadge) statusBadge.className = "primitive-status-badge";
  if (hintEl) {
    hintEl.textContent = "";
    hintEl.classList.remove("is-error");
  }
  if (takeoverBtn) takeoverBtn.hidden = true;
  if (refreshBtn) refreshBtn.disabled = true;
  if (inputSelect) inputSelect.disabled = true;
  if (outputSelect) outputSelect.disabled = true;

  const result = await fetch("/api/audio-route/devices", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings: collectSettings(), providerId: provider.id }),
  }).then((r) => r.json()).catch((err) => ({ error: String(err) }));
  if (!card.isConnected) return;

  if (statusBadge && statusText) {
    if (result.error || result.bridgeError) {
      statusBadge.className = "primitive-status-badge error";
      statusText.textContent = t("Offline");
    } else if (result.isBridge) {
      if (result.mine) {
        statusBadge.className = "primitive-status-badge connected";
        statusText.textContent = t("Connected (this client)");
        if (takeoverBtn) takeoverBtn.hidden = true;
      } else if (result.bridgeConnected) {
        statusBadge.className = "primitive-status-badge busy";
        const occupant = result.bridgeDetail ? `: ${result.bridgeDetail}` : "";
        statusText.textContent = `${t("Occupied")}${occupant}`;
        if (takeoverBtn) {
          takeoverBtn.hidden = false;
          takeoverBtn.onclick = () => promptBridgeTakeover(provider.id, () => loadPrimitiveCardDevices(provider, card));
        }
      } else {
        statusBadge.className = "primitive-status-badge available";
        statusText.textContent = t("Available");
        if (takeoverBtn) takeoverBtn.hidden = true;
      }
    } else {
      statusBadge.className = "primitive-status-badge available";
      statusText.textContent = t("Available");
      if (takeoverBtn) takeoverBtn.hidden = true;
    }
  }

  const deviceError = result.error || result.deviceError;
  const cardError = [deviceError, result.bridgeError].filter(Boolean).join(" · ");
  if (hintEl && cardError) hintEl.textContent = cardError;
  const devices = result.devices || [];
  for (const [select, kind, current] of [
    [inputSelect, "input", result.currentInputId],
    [outputSelect, "output", result.currentOutputId],
  ]) {
    if (!select) continue;
    const choices = devices.filter((device) => device.kind === kind || device.kind === "duplex");
    const selected = choices.find((device) => device.id === current);
    clear(select);
    const canSelectDefault = result.isBridge && !deviceError;
    if (canSelectDefault) routeOption(select, "", t("OS default"));
    if (!selected && (current || !canSelectDefault)) {
      const label = current ? t("{name} (unavailable)", { name: current }) : t(choices.length ? "OS default" : "No devices");
      routeOption(select, current || "", deviceError ? t("Offline") : label);
      select.options[select.options.length - 1].disabled = true;
    }
    choices.forEach((device) => {
      const name = device.name || device.id;
      const duplicate = choices.some((other) => other.id !== device.id && other.name === device.name);
      const details = [device.channels && t("{channels} ch", { channels: device.channels }), duplicate && `#${device.id}`].filter(Boolean);
      routeOption(select, device.id, details.length ? `${name} (${details.join(", ")})` : name);
    });
    select.value = current || "";
    select.title = select.selectedOptions[0]?.textContent || "";
    select.disabled = Boolean(deviceError) || (!choices.length && !canSelectDefault);
    select.onchange = () => autoApplyPrimitiveDevice(provider, card, kind, select.value);
  }
  if (refreshBtn) {
    refreshBtn.disabled = false;
    refreshBtn.onclick = () => loadPrimitiveCardDevices(provider, card);
  }
}

export async function renderAllPrimitiveCards(route) {
  const container = maybe("primitiveCardsContainer");
  if (!container) return;
  state.audio.cardsDirty = false;

  const allProviders = [];
  const seen = new Set();
  [...(route.micProviders || []), ...(route.speakerProviders || []), ...(route.bridgeProviders || [])].forEach((p) => {
    if (p && p.id && !seen.has(p.id)) {
      seen.add(p.id);
      allProviders.push(p);
    }
  });

  if (allProviders.length === 0) {
    container.innerHTML = `<div class="primitive-empty-notice" data-i18n="No audio primitives discovered from Atlas.">${t("No audio primitives discovered from Atlas.")}</div>`;
    return;
  }

  clear(container);
  const cardMap = new Map();
  for (const provider of allProviders) {
    const card = createPrimitiveCardElement(provider, route);
    container.appendChild(card);
    cardMap.set(provider.id, card);
  }

  updateSessionRoleBadges();
  // New cards are translated on creation. A document-wide pass resets live status labels.

  await Promise.all(allProviders.map((p) => loadPrimitiveCardDevices(p, cardMap.get(p.id))));
}

export function renderAudioRouteProviders(route) {
  const mic = maybe("micNodeId");
  const speaker = maybe("speakerNodeId");
  if (!mic || !speaker) return;
  const savedMic = state.settings.micNodeId || "";
  const savedSpeaker = state.settings.speakerNodeId || "";
  clear(mic);
  clear(speaker);
  routeOption(mic, "", t("Select input primitive"));
  routeOption(speaker, "", t("Select output primitive"));
  mic.options[0].disabled = true;
  speaker.options[0].disabled = true;
  (route.micProviders || []).forEach((provider) => {
    routeOption(mic, provider.id, provider.id);
  });
  (route.speakerProviders || []).forEach((provider) => {
    routeOption(speaker, provider.id, provider.id);
  });
  const micAvailable = (route.micProviders || []).some((provider) => provider.id === savedMic);
  const speakerAvailable = (route.speakerProviders || []).some((provider) => provider.id === savedSpeaker);
  if (savedMic && !micAvailable) routeOption(mic, savedMic, t("{name} (unavailable)", { name: savedMic }));
  if (savedSpeaker && !speakerAvailable) routeOption(speaker, savedSpeaker, t("{name} (unavailable)", { name: savedSpeaker }));
  mic.value = savedMic || "";
  speaker.value = savedSpeaker || "";
  mic.disabled = state.audio.applyingRoute || !route.micProviders?.length;
  speaker.disabled = state.audio.applyingRoute || !route.speakerProviders?.length;
  updateSessionRoleBadges();
}

export function renderAudioRouteDevices(side, result) {
  const select = maybe(side === "mic" ? "micDeviceId" : "speakerDeviceId");
  if (!select) return;
  const saved = side === "mic" ? state.settings.micDeviceId || "" : state.settings.speakerDeviceId || "";
  const current = side === "mic" ? result.currentInputId : result.currentOutputId;
  const wantedKind = side === "mic" ? "input" : "output";
  clear(select);
  routeOption(select, "", t("OS default"));
  (result.devices || [])
    .filter((device) => device.kind === wantedKind || device.kind === "duplex")
    .forEach((device) => {
      const suffix = [device.channels ? t("{channels} ch", { channels: device.channels }) : "", device.note || ""].filter(Boolean).join(", ");
      const label = suffix ? `${device.name} (${suffix})` : device.name || device.id;
      routeOption(select, device.id, label);
    });
  const devices = result.devices || [];
  state.audio.route[side === "mic" ? "micCurrent" : "speakerCurrent"] = current || "";
  const target = devices.some((device) => device.id === saved) ? saved : (current || "");
  select.value = target;
  renderDeviceHint(side);
  renderBridgeDeviceReadout(side, result, target);
  const activeNameEl = maybe(side === "mic" ? "micActiveDeviceName" : "speakerActiveDeviceName");
  if (activeNameEl) {
    const activeDevice = devices.find((device) => device.id === current);
    activeNameEl.textContent = activeDevice ? activeDevice.name : t("OS default");
  }
}

export function renderDeviceHint(side) {
  const hint = maybe(side === "mic" ? "micDeviceHint" : "speakerDeviceHint");
  const select = maybe(side === "mic" ? "micDeviceId" : "speakerDeviceId");
  if (!hint || !select) return;
  const route = state.audio.route;
  const current = (side === "mic" ? route.micCurrent : route.speakerCurrent) || "";
  const devices = (side === "mic" ? route.micDevices : route.speakerDevices) || [];
  if (!select.value || select.value === current) {
    hint.textContent = "";
    return;
  }
  const active = devices.find((device) => device.id === current);
  hint.textContent = t("Not applied yet. In use: {device}", { device: active ? active.name : t("OS default") });
}

export function renderBridgeDeviceReadout(side, result, selectedId) {
  const provider = maybe(side === "mic" ? "micNodeId" : "speakerNodeId")?.value || "";
  const target = maybe(side === "mic" ? "bridgeInputDevice" : "bridgeOutputDevice");
  if (!target) return;
  if (provider !== "audio_client_bridge") {
    target.textContent = "—";
    return;
  }
  const device = (result.devices || []).find((entry) => entry.id === selectedId);
  target.textContent = device ? device.name : t("OS default");
}

let audioRouteSeq = 0;

export async function refreshAudioRoute(options = {}) {
  const refresh = maybe("refreshAudioRoute");
  if (refresh?.disabled && !options.force) return;
  const settings = collectSettings();
  if (!settings.atlasEndpoint) return;
  const seq = ++audioRouteSeq;
  if (refresh) refresh.disabled = true;
  try {
    setText("audioRouteStatus", t("Discovering audio primitives from Atlas..."));
    const route = await fetch("/api/audio-route/providers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings }),
    }).then((response) => response.json()).catch((error) => ({ error: String(error) }));
    if (seq !== audioRouteSeq) return;
    if (route.error) {
      state.audio.route = { ...state.audio.route, error: route.error };
      setText("audioRouteStatus", t("Audio route unavailable: {error}", { error: route.error }));
      return;
    }
    setText("audioRouteStatus", "");
    state.audio.route = { ...state.audio.route, ...route, error: "" };
  renderAudioRouteProviders(route);
    // Cards fetch devices per provider; defer them until the audio page is open.
    const tasks = [loadAudioRouteDevices("mic"), loadAudioRouteDevices("speaker")];
    if (state.activePage === "audio") tasks.push(renderAllPrimitiveCards(route));
    else state.audio.cardsDirty = true;
    await Promise.all(tasks);
  state.settings = collectSettings();
  saveSettings();
    await refreshReverseBridge();
  } finally {
    if (refresh) refresh.disabled = false;
  }
}

export async function loadAudioRouteDevices(side) {
  const provider = maybe(side === "mic" ? "micNodeId" : "speakerNodeId")?.value || "";
  const select = maybe(side === "mic" ? "micDeviceId" : "speakerDeviceId");
  const targetNodeEl = maybe(side === "mic" ? "micConfigTargetNode" : "speakerConfigTargetNode");
  if (targetNodeEl) targetNodeEl.textContent = provider || "—";
  if (!provider) {
    if (select) {
      clear(select);
      routeOption(select, "", t("OS default"));
    }
    const activeNameEl = maybe(side === "mic" ? "micActiveDeviceName" : "speakerActiveDeviceName");
    if (activeNameEl) activeNameEl.textContent = "—";
    return;
  }
  const result = await fetch("/api/audio-route/devices", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings: collectSettings(), providerId: provider }),
  }).then((response) => response.json()).catch((error) => ({ error: String(error) }));
  const error = result.error || result.deviceError;
  if (error) {
    if (select) {
      clear(select);
      routeOption(select, "", t("Unavailable: {error}", { error }));
      select.disabled = true;
    }
    setText("audioRouteStatus", t("{provider}: {error}", { provider, error }));
    return;
  }
  if (select) select.disabled = false;
  if (!(result.devices || []).length) {
    if (select) {
      clear(select);
      routeOption(select, "", t("No devices reported by provider"));
      select.disabled = true;
    }
    setText("audioRouteStatus", t("{provider}: provider reported no devices", { provider }));
    return;
  }
  if (side === "mic") state.audio.route.micDevices = result.devices || [];
  else state.audio.route.speakerDevices = result.devices || [];
  renderAudioRouteDevices(side, result);
}

export async function applyAudioRoute(side) {
  const nodeKey = `${side}NodeId`;
  const deviceKey = `${side}DeviceId`;
  const nodeSelect = $(nodeKey);
  const providerId = nodeSelect.value;
  nodeSelect.value = state.settings[nodeKey] || "";
  if (!providerId || state.audio.applyingRoute) return;

  state.audio.applyingRoute = true;
  $("micNodeId").disabled = true;
  $("speakerNodeId").disabled = true;
  const kind = side === "mic" ? "input" : "output";
  const device = maybe(`prim_${sanitizeId(providerId)}_${kind}`);
  const deviceId = device?.value || "";
  setText("audioRouteStatus", t("Applying selected devices..."));
  try {
    if (deviceId) {
  const result = await fetch("/api/audio-route/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          settings: collectSettings(),
          providerId,
          [kind === "input" ? "inputId" : "outputId"]: deviceId,
        }),
      }).then((r) => r.json());
      if (!result.ok) throw new Error(result.error || t("unknown error"));
    }

    state.settings[nodeKey] = providerId;
    state.settings[deviceKey] = deviceId;
    nodeSelect.value = providerId;
    if (maybe(deviceKey)) {
      clear($(deviceKey));
      routeOption($(deviceKey), deviceId, deviceId);
    }
    updateSessionRoleBadges();
    await Promise.all([loadAudioRouteDevices(side), refreshReverseBridge()]);
    try {
      await persistSettings();
    } catch (error) {
      setText("audioRouteStatus", t("Settings save failed: {error}", { error: error.message }));
    return;
  }
    setText("audioRouteStatus", t("Saved"));
  addTimeline("audio", t("audio route applied"));
  } catch (error) {
    setText("audioRouteStatus", t("Route apply failed: {error}", { error: error.message }));
  } finally {
    state.audio.applyingRoute = false;
    $("micNodeId").disabled = !state.audio.route.micProviders?.length;
    $("speakerNodeId").disabled = !state.audio.route.speakerProviders?.length;
  }
}

export async function startAudioServer() {
  appendAudioLog(t("starting client audio device server"));
  const result = await fetch("/api/audio-server/start", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  }).then((r) => r.json());
  renderAudioServer(result);
  await checkAudioServer();
  await refreshAudioRoute();
}

export async function checkAudioServer() {
  const status = await fetch("/api/audio-server/status").then((r) => r.json()).catch((error) => ({ error: String(error) }));
  renderAudioServer(status);
  if (!status.wsUrl) return;
  const target = new URL(status.wsUrl);
  const result = await fetch(`/api/audio-server/health?host=${encodeURIComponent(target.hostname)}&port=${encodeURIComponent(target.port)}`)
    .then((r) => r.json())
    .catch((error) => ({ error: String(error) }));
  renderAudioServer({ ...status, ...result, wsUrl: status.wsUrl, uiUrl: status.uiUrl, logPath: status.logPath });
  if (result.reachable || result.ok) startAudioServerStreams();
}

export function startAudioServerStreams() {
  if (!state.audio.wsUrl) return;
  startAudioVuStream();
  startAudioLogStream();
}

export function startAudioVuStream() {
  if (state.audio.vuSocket && state.audio.vuSocket.readyState <= WebSocket.OPEN) return;
  const url = audioServerWsUrl("/vu");
  if (!url) return;
  const socket = new WebSocket(url);
  state.audio.vuSocket = socket;
  socket.onopen = () => {
    state.audio.vuState = "live";
    setText("audioLevelState", t("live"));
    appendAudioLog(t("VU connected"));
  };
  socket.onmessage = (event) => {
    try {
      const payload = JSON.parse(event.data);
      renderAudioLevel(
        Number(payload.input_level ?? payload.level ?? 0),
        Number(payload.output_level ?? 0),
      );
    } catch (_) {
      renderAudioLevel(0, 0);
    }
  };
  socket.onerror = () => {
    state.audio.vuState = "offline";
    setText("audioLevelState", t("offline"));
  };
  socket.onclose = () => {
    state.audio.vuState = "offline";
    setText("audioLevelState", t("offline"));
    state.audio.vuSocket = null;
  };
}

export function startAudioLogStream() {
  if (state.audio.logSocket && state.audio.logSocket.readyState <= WebSocket.OPEN) return;
  const url = audioServerWsUrl("/log");
  if (!url) return;
  const socket = new WebSocket(url);
  state.audio.logSocket = socket;
  socket.onopen = () => appendAudioLog(t("log stream connected"));
  socket.onmessage = (event) => appendAudioLog(event.data);
  socket.onerror = () => appendAudioLog(t("log stream error"));
  socket.onclose = () => {
    state.audio.logSocket = null;
  };
}

export let audioLevelRaf = 0;
export let latestAudioLevel = 0;
export let latestOutputLevel = 0;

export function renderAudioLevel(level, outputLevel = 0) {
  latestAudioLevel = level;
  latestOutputLevel = outputLevel;
  if (!audioLevelRaf) {
    audioLevelRaf = requestAnimationFrame(flushAudioLevelFrame);
  }
}

export function flushAudioLevelFrame() {
  audioLevelRaf = 0;
  const level = latestAudioLevel;
  const outputLevel = latestOutputLevel;

  const raw = Math.max(0, Math.min(1, Number.isFinite(level) ? level : 0));
  const display = Math.max(0, Math.min(1, Math.sqrt(raw) * 2.8));
  const outputRaw = Math.max(0, Math.min(1, Number.isFinite(outputLevel) ? outputLevel : 0));
  state.audio.outputLevelTarget = Math.max(0, Math.min(1, Math.pow(outputRaw, 0.4) * 1.5));
  if (state.ttsPlaying || state.audio.outputLevelTarget > 0.002 || state.audio.auraLevel > 0.002) {
    document.body.classList.add("tts-speaking");
    startTtsAuraAnimation();
  }
  const pct = Math.round(display * 100);
  const bar = maybe("audioLevelBar");
  if (bar) bar.style.width = `${pct}%`;
  const label = `${pct}%`;
  const textEl = maybe("audioLevelText");
  if (textEl && textEl.textContent !== label) {
    textEl.textContent = label;
  }
  if (textEl) textEl.title = t("raw RMS {value}", { value: raw.toFixed(4) });
}

export function startTtsAuraAnimation() {
  if (state.audio.auraFrame) return;
  state.audio.auraFrame = requestAnimationFrame(updateTtsAuraFrame);
}

export function updateTtsAuraFrame() {
  state.audio.auraFrame = 0;
  const outputActive = state.audio.outputLevelTarget > 0.002;
  const target = outputActive
    ? state.audio.outputLevelTarget
    : (state.ttsPlaying ? 0.10 : 0);
  const response = target > state.audio.auraLevel ? 0.32 : 0.14;
  state.audio.auraLevel += (target - state.audio.auraLevel) * response;
  if (Math.abs(target - state.audio.auraLevel) < 0.002) {
    state.audio.auraLevel = target;
  }
  const opacity = state.audio.auraLevel > 0
    ? Math.min(1, 0.34 + state.audio.auraLevel * 0.66)
    : 0;
  document.documentElement.style.setProperty("--voice-level", state.audio.auraLevel.toFixed(4));
  document.documentElement.style.setProperty("--voice-opacity", opacity.toFixed(4));
  if (state.ttsPlaying || outputActive || state.audio.auraLevel > 0.002) {
    state.audio.auraFrame = requestAnimationFrame(updateTtsAuraFrame);
  } else {
    document.body.classList.remove("tts-speaking");
  }
}

export function setTtsAura(active) {
  state.ttsPlaying = Boolean(active);
  if (state.ttsPlaying || state.audio.outputLevelTarget > 0.002) {
    document.body.classList.add("tts-speaking");
  }
  startTtsAuraAnimation();
  syncVoiceControls();
}

export let audioLogRaf = 0;

export function appendAudioLog(line) {
  const root = maybe("audioLog");
  if (!root) return;
  const text = normalizeAudioLogLine(line);
  if (!text) return;
  const stamp = new Date().toLocaleTimeString();
  const lines = state.audio.logLines || [];
  const last = lines[lines.length - 1];
  if (last && last.text === text) {
    last.count = (last.count || 1) + 1;
    last.stamp = stamp;
  } else {
    lines.push({ stamp, text, count: 1 });
  }
  state.audio.logLines = lines.slice(-AUDIO_LOG_MAX_LINES);
  if (state.activePage === "audio" && !audioLogRaf) {
    audioLogRaf = requestAnimationFrame(() => {
      audioLogRaf = 0;
    renderAudioLog();
    });
  }
}

export function renderAudioLog() {
  const root = maybe("audioLog");
  if (!root) return;
  root.textContent = `${(state.audio.logLines || []).map((item) => {
    const suffix = item.count > 1 ? ` x${item.count}` : "";
    return `[${item.stamp}] ${item.text}${suffix}`;
  }).join("\n")}\n`;
  root.scrollTop = root.scrollHeight;
  setText("audioLogSummary", t("Audio device log."));
}

export function normalizeAudioLogLine(line) {
  const text = String(line ?? "")
    .replace(/\r/g, "")
    .split("\n")
    .map((item) => item.trim())
    .filter(Boolean)
    .join(" ");
  if (!text) return "";
  if (/^connection open$/i.test(text)) return "";
  if (/^[<>]\s+(TEXT|BINARY|PING|PONG|CLOSE)\b/.test(text)) return "";
  if (/^[=%]\s+/.test(text) && /(connection|keepalive|opcode|frame|close|open)/i.test(text)) return "";
  if (/websockets\.(client|server|protocol|connection)/i.test(text)) return "";
  if (/opening handshake failed/i.test(text)) return "";
  if (/(^|\s)[<>]\s+TEXT\b/.test(text)) return "";
  if (text.length <= AUDIO_LOG_MAX_CHARS) return text;
  return `${text.slice(0, AUDIO_LOG_MAX_CHARS)} ... [${text.length} chars]`;
}

export async function enrollVoice() {
  const userId = $("enrollUserId").value.trim() || $("userId").value.trim();
  const userName = $("enrollUserName").value.trim() || userId;
  const seconds = Number($("recordSeconds").value || 6);
  if (!userId) {
    renderEnroll({ ok: false, error: t("Voice ID is required") });
    return;
  }
  $("enrollState").textContent = t("recording {seconds}s", { seconds });
  $("enrollVoice").classList.add("busy");
  addTimeline("voiceprint", t("recording {seconds}s for {userId}", { seconds, userId }));
  const result = await fetch("/api/voiceprint/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      settings: collectSettings(),
      userId,
      userName,
      seconds,
    }),
  }).then((r) => r.json()).catch((error) => ({ ok: false, error: String(error) }));
  $("enrollVoice").classList.remove("busy");
  renderEnroll(result);
  refreshVoiceprintUsers();
}

export function testDeviceSuffix(device) {
  return device ? ` · ${t("device: {name}", { name: device.name })}` : "";
}

export function setTestStatus(text, level) {
  const status = $("audioTestStatus");
  status.textContent = text;
  status.classList.toggle("is-error", level === "error");
  status.classList.toggle("is-warning", level === "warning");
  status.classList.toggle("is-success", level === "success");
}

export async function testSpeaker() {
  $("testSpeaker").classList.add("busy");
  addTimeline("audio", t("speaker test requested"));
  const result = await fetch("/api/audio/play-test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      settings: collectSettings(),
      text: "Robonix speaker test. 如果你听到这句话，语音播放链路正常。",
    }),
  }).then((r) => r.json()).catch((error) => ({ ok: false, error: String(error) }));
  $("testSpeaker").classList.remove("busy");
  const text = result.ok
    ? t("speaker request completed: sent {bytes} bytes via {endpoint}", { bytes: result.bytes, endpoint: result.speakerEndpoint }) +
    (result.streamed ? ` · ${t("streamed audio")}` : "") +
    testDeviceSuffix(result.device) +
    ` · ${t("Did you hear it? If not, the speaker driver may have failed silently: check the device in use and that nothing else holds it.")}`
    : t("speaker failed: {error}", { error: result.error });
  setTestStatus(text, result.ok ? "success" : "error");
  addMessage(result.ok ? "status" : "error", text);
  addTimeline(result.ok ? "audio" : "error", text);
}

export async function testMicrophone() {
  const button = $("testMicrophone");
  button.classList.add("busy");
  addTimeline("audio", t("microphone test requested"));
  const result = await fetch("/api/audio/mic-test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ settings: collectSettings(), seconds: 1.0 }),
  }).then((r) => r.json()).catch((error) => ({ ok: false, error: String(error) }));
  button.classList.remove("busy");
  if (result.busy) {
    promptBridgeTakeover(result.providerId, testMicrophone);
    return;
  }
  const nearSilent = result.ok && result.warning === "near_silence";
  const peak = result.peakDbfs == null ? "-∞" : result.peakDbfs;
  const text = result.ok
    ? t("microphone ok: {bytes} bytes in {ms} ms, RMS {rms}, peak {peak} dBFS", {
      bytes: result.bytes, ms: result.captureMs, rms: result.rms, peak,
    }) + testDeviceSuffix(result.device) +
    (nearSilent ? ` · ${t("Near silence: the device may be unplugged, muted or the wrong input.")}` : "")
    : t("microphone failed: {error}", { error: result.error });
  setTestStatus(text, !result.ok ? "error" : nearSilent ? "warning" : "success");
  addMessage(result.ok ? "status" : "error", text);
  addTimeline(result.ok ? "audio" : "error", text);
}

export function renderEnroll(result) {
  $("enrollState").textContent = result.ok ? t("enrolled") : t("failed");
  if (result.ok && result.userId) {
    applyVoiceUser(result.userId);
  }
  const text = result.ok
    ? t(`${result.alreadyEnrolled ? "using existing" : "enrolled"} voice:{userId} ({bytes} bytes)`, { userId: result.userId, bytes: result.bytes })
    : t("enroll failed: {error}", { error: result.error });
  addTimeline("voiceprint", text);
  const root = $("audioServerStatus");
  clear(root);
  const div = document.createElement("div");
  div.className = result.ok ? "ok" : "bad";
  div.textContent = text;
  root.appendChild(div);
  if (result.ok && result.message) {
    const note = document.createElement("div");
    note.className = "small";
    note.textContent = result.message;
    root.appendChild(note);
  }
}

export async function refreshVoiceprintUsers() {
  const el = $("voiceprintUsers");
  if (!el) return;
  try {
    const result = await fetch("/api/voiceprint/users", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: collectSettings() }),
    }).then((r) => r.json());
    clear(el);
    if (!result.ok) {
      el.textContent = t("voiceprint users unavailable: {error}", { error: result.error || "" });
      return;
    }
    const users = result.users || [];
    if (!users.length) {
      el.textContent = t("No enrolled users. If the voiceprint model changed, existing records were skipped and must be re-enrolled.");
      return;
    }
    const summary = document.createElement("div");
    summary.textContent = t("{count} enrolled:", { count: result.count ?? users.length });
    el.appendChild(summary);
    users.forEach((user) => {
      const row = document.createElement("div");
      row.className = "voiceprint-user-row";
      const name = document.createElement("span");
      name.textContent = user.user_name || user.user_id;
      name.title = user.user_id || "";
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "button form-button";
      remove.textContent = t("Delete");
      remove.title = t("Remove this enrolled speaker");
      remove.addEventListener("click", () => deleteVoiceprintUser(user, remove));
      row.append(name, remove);
      el.appendChild(row);
    });
  } catch (error) {
    el.textContent = t("voiceprint users unavailable: {error}", { error: String(error) });
  }
}

export async function deleteVoiceprintUser(user, button) {
  const userId = user.user_id || "";
  if (!userId) return;
  button.disabled = true;
  try {
    const result = await fetch("/api/voiceprint/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ settings: collectSettings(), userId }),
    }).then((r) => r.json());
    if (!result.ok) {
      addTimeline("error", t("delete voiceprint failed: {error}", { error: result.error || "" }));
      button.disabled = false;
      return;
    }
    addTimeline("voiceprint", t("removed voiceprint user {userId}", { userId }));
    await refreshVoiceprintUsers();
  } catch (error) {
    addTimeline("error", t("delete voiceprint failed: {error}", { error: String(error) }));
    button.disabled = false;
  }
}

export function applyVoiceUser(rawUserId) {
  const id = normalizeVoiceId(rawUserId);
  if (!id) return;
  $("userId").value = `voice:${id}`;
  state.settings.userId = `voice:${id}`;
  saveSettings();
  // Enrolment changes the operator outside of the settings form, so refresh the
  // header badge here or it keeps showing the previous user.
  const userEl = maybe("userDisplay");
  if (userEl) userEl.textContent = state.settings.userId;
}

export function normalizeVoiceId(rawUserId) {
  const value = String(rawUserId || "").trim();
  if (!value) return "";
  if (value.startsWith("voice:")) return value.slice("voice:".length).trim();
  if (value.startsWith("local:")) return value.slice("local:".length).trim();
  return value;
}

export function renderAudioServer(result) {
  const root = maybe("audioServerStatus");
  if (!root) return;
  clear(root);
  if (result.wsUrl) state.audio.wsUrl = result.wsUrl;
  const online = Boolean(result.ok || result.reachable);
  setText("audioServerState", online ? t("online") : t("offline"));
  setText("audioServerSummary", online ? (result.url || result.wsUrl || t("Audio device server reachable.")) : (result.error || t("Client audio device server is offline.")));
  const lines = [
    online ? t("ok") : t("not reachable"),
    result.error || "",
    result.wsUrl || "",
    result.uiUrl || result.url || "",
    result.logPath || "",
  ].filter(Boolean);
  lines.forEach((line) => {
    const div = document.createElement("div");
    div.className = online ? "ok" : "warn";
    div.textContent = line;
    root.appendChild(div);
  });
  appendAudioLog(lines.join(" | "));
}


/** The route selects bake translated option text ("OS default", "2 ch"); rebuild it from cached data. */
export function rerenderAudioRouteForLanguage() {
  const route = state.audio.route;
  if (route.micProviders.length || route.speakerProviders.length) {
    const keep = { mic: maybe("micNodeId")?.value, speaker: maybe("speakerNodeId")?.value };
    renderAudioRouteProviders(route);
    if (maybe("micNodeId") && keep.mic !== undefined) $("micNodeId").value = keep.mic;
    if (maybe("speakerNodeId") && keep.speaker !== undefined) $("speakerNodeId").value = keep.speaker;
  }
  ["mic", "speaker"].forEach((side) => {
    const select = maybe(side === "mic" ? "micDeviceId" : "speakerDeviceId");
    const devices = side === "mic" ? route.micDevices : route.speakerDevices;
    if (!select || !devices.length) return;
    const keep = select.value;
    renderAudioRouteDevices(side, {
      devices,
      currentInputId: route.micCurrent || "",
      currentOutputId: route.speakerCurrent || "",
    });
    select.value = keep;
    renderDeviceHint(side);
  });
  updateSessionRoleBadges();
}
