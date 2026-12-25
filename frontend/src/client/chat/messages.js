import { handleVoiceEvent, promptBridgeTakeover, stopActiveVoiceSession, syncVoiceControls } from "../audio/audio.js";
import { handlePilotMeta, openModelSwitcher, quickTurnOffThinkingAndRetry } from "./agent_controls.js";
import { capabilityLabel, openRtdlHistory, planCalls, refreshActivePlans, renderPlan, snapshotHasActiveTasks, taskIsActive } from "./rtdl.js";
import { attachmentStore, persistCurrentConversation, schedulePersist, storedBlobKeys } from "./storage.js";
import { $, clear, copyText, maybe, robonixMarkSvg, setButtonLabel, setTextAll, t } from "../core/dom.js";
import { interactionSettings, wsUrl } from "../core/settings.js";
import { MAX_LIVE_BATCHES, TASK_TERMINAL, pendingRenders, scheduleRender, state } from "../core/state.js";

export function autoGrowInput() {
  const input = $("taskInput");
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}

export function renderAttachments() {
  const strip = $("attachmentStrip");
  if (!strip) return;
  clear(strip);
  state.attachments.forEach((item, index) => {
    const pill = document.createElement("button");
    pill.type = "button";
    pill.className = "attachment-pill";
    pill.title = t("Remove attachment");
    pill.textContent = item.name;
    pill.addEventListener("click", () => {
      state.attachments.splice(index, 1);
      renderAttachments();
    });
    strip.appendChild(pill);
  });
}

/**
 * Page & Workspace Routing Lifecycle:
 * - Pages: "chat" (legacy alias "dashboard"), "cockpit", "vitals", "studio", "audio", "settings".
 * - "cockpit" unifies Observe ("perception") and Control ("control") under state.workspaceMode.
 * - gatewayControl.stageHost ("perception" | "control") tracks which renderer owns the center stage.
 */

const expandedErrorDetails = new Set();
let activeTurnStartedAt = 0;
let activeTurnSawSteps = false;
let activeTurnCompletedNoted = false;
const abortedPlanIds = new Set();
const recordedStepKeys = new Set();

export function beginTurnProgress({ reset = true } = {}) {
  if (!reset) return;
  activeTurnStartedAt = Date.now();
  activeTurnSawSteps = false;
  activeTurnCompletedNoted = false;
  recordedStepKeys.clear();
}

export function clearTurnState() {
  expandedErrorDetails.clear();
  abortedPlanIds.clear();
  activeTurnStartedAt = 0;
  activeTurnSawSteps = false;
  activeTurnCompletedNoted = false;
  recordedStepKeys.clear();
  if (streamingFrame) {
    window.cancelAnimationFrame(streamingFrame);
    streamingFrame = 0;
  }
}

function lastUserMessageIndex() {
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    if (state.messages[i].role === "user") return i;
  }
  return -1;
}

function markAbortedPlans() {
  const addId = (id) => {
    const clean = String(id || "").trim();
    if (!clean) return;
    abortedPlanIds.add(clean);
    if (abortedPlanIds.size > 120) {
      abortedPlanIds.delete(abortedPlanIds.values().next().value);
    }
  };
  addId(state.plan?.planId);
  (state.planRecords || []).forEach((record) => addId(record?.plan?.planId));
  (state.taskState?.tasks || []).forEach((task) => {
    (task?.planIds || []).forEach(addId);
  });
}

function findPlanNode(planId, nodeIndex) {
  const id = String(planId || "").trim();
  const idx = Number(nodeIndex);
  if (!Number.isFinite(idx)) return null;
  const record = (state.planRecords || []).find((item) => String(item.plan?.planId || "") === id);
  const plan = record?.plan || (String(state.plan?.planId || "") === id ? state.plan : null);
  if (!plan || !Array.isArray(plan.nodes)) return null;
  return plan.nodes.find((node) => Number(node?.index) === idx) || null;
}

function parseStopRequestedStatus(raw) {
  const clean = String(raw || "").trim();
  const stoppedMatch = clean.match(
    /^stop requested for this session; (\d+) RTDL plan\(s\) left running by earlier turns are being cancelled$/i,
  );
  if (!stoppedMatch) return null;
  const key = "stop requested for this session; {count} RTDL plan(s) left running by earlier turns are being cancelled";
  const params = { count: Number(stoppedMatch[1]) };
  return { i18nKey: key, i18nParams: params, text: t(key, params) };
}

function translatePilotStatus(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return "";
  const stopInfo = parseStopRequestedStatus(clean);
  if (stopInfo) return stopInfo.text;
  const thinkSec = clean.match(/^Thinking\.\.\.\s*\((\d+)s\)$/i);
  if (thinkSec) return t("Thinking... ({seconds}s)", { seconds: thinkSec[1] });
  const compacted = clean.match(/^Context compacted:\s*(\S+)\s*(?:->|→)\s*(\S+)\s*tokens\s*\(saved\s*(\d+)%,\s*(\d+)\s*msgs folded\)$/i);
  if (compacted) {
    return t("Context compacted: {before} → {after} tokens (saved {pct}%, {evicted} msgs folded)", {
      before: compacted[1],
      after: compacted[2],
      pct: compacted[3],
      evicted: compacted[4],
    });
  }
  const compacting = clean.match(/^Compacting conversation context\s*\(([^)]+)\)\.\.\.$/i);
  if (compacting) return t("Compacting conversation context ({detail})...", { detail: compacting[1] });
  return t(clean);
}

const COMPOSITE_ROLLUP_RE = /^RTDL\s+\w+\s+op_id=\S+\s+failed because one or more child nodes failed(?::\s*.*)?$/i;
const COMPOSITE_DETAIL_RE = /^RTDL\s+\w+\s+op_id=\S+\s+(.+?)(?::\s*(.*))?$/i;

function isCompositeChildRollup(reason) {
  return COMPOSITE_ROLLUP_RE.test(String(reason || "").trim());
}

function isLeafExecutionNode(nodeState, planNode = null) {
  const kind = String(nodeState?.nodeKind || planNode?.kind || "").toLowerCase();
  const kindId = Number(nodeState?.nodeKindId ?? planNode?.kindId);
  if (kind === "do" || kindId === 2) return true;
  if (["sequence", "parallel", "if", "repeat", "while", "operator"].includes(kind)) return false;
  if ([0, 1, 3, 4, 5].includes(kindId)) return false;
  return Boolean(nodeState?.leafResult || planNode?.call);
}

function extractLeafOutputError(leafResult) {
  const raw = String(leafResult?.output || "").trim();
  if (!raw || raw[0] !== "{") return "";
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const candidate = parsed.error ?? parsed.detail ?? parsed.message;
      if (typeof candidate === "string") {
        const msg = candidate.trim();
        if (msg) return msg;
      } else if (candidate && typeof candidate === "object") {
        const nested = candidate.message ?? candidate.detail ?? candidate.error;
        if (typeof nested === "string" && nested.trim()) return nested.trim();
      }
    }
  } catch {
    // Non-JSON leaf output.
  }
  return "";
}

function localizeBackendReasonParts(reason, label = "") {
  const clean = String(reason || "").trim();
  if (!clean) return { reason: "", reasonKey: "" };
  if (/^plan was cancelled$/i.test(clean) || /^plan cancelled$/i.test(clean)) {
    return { reason: t("plan was cancelled"), reasonKey: "plan was cancelled" };
  }
  if (isCompositeChildRollup(clean)) {
    return { reason: t("one or more child steps failed"), reasonKey: "one or more child steps failed" };
  }
  const opMatch = clean.match(COMPOSITE_DETAIL_RE);
  if (opMatch) {
    const core = String(opMatch[1] || "").trim();
    const tail = String(opMatch[2] || "").trim();
    if (!tail || (label && tail === label)) return { reason: core, reasonKey: "" };
    return { reason: `${core}: ${tail}`, reasonKey: "" };
  }
  return { reason: clean, reasonKey: "" };
}

const TRANSIENT_PILOT_STATUSES = new Set([
  "Planning the next step",
  "Plan control accepted",
  "Waiting for in-flight work",
  "VLM response delayed; retrying once",
]);

function isTransientPilotStatus(raw) {
  const clean = String(raw || "").trim();
  if (!clean) return false;
  return (
    TRANSIENT_PILOT_STATUSES.has(clean)
    || /^stop requested for this session;/i.test(clean)
    || /^Thinking\.\.\./i.test(clean)
    || /^Compacting conversation context/i.test(clean)
    || /Retry \d+\/\d+ in \d+s/i.test(clean)
    || /Retrying with reasoning_effort=/i.test(clean)
    || /Requesting a (?:correction|more concise plan)/i.test(clean)
    || /^Stream interrupted during thinking/i.test(clean)
    || /^Context window limit reached/i.test(clean)
  );
}

/// Drop transient handshake/heartbeat notices ("Submitted...", "Connected...",
/// "Planning the next step") after the current turn reaches real steps,
/// a reply, or an error so completed turns do not keep leftover bars.
function pruneTransientStatuses(fromLastUser = true) {
  const boundary = fromLastUser ? lastUserMessageIndex() : -1;
  let removed = false;
  for (let i = state.messages.length - 1; i > boundary; i -= 1) {
    if (state.messages[i].role === "status" && state.messages[i].transient) {
      state.messages.splice(i, 1);
      removed = true;
    }
  }
  if (removed) scheduleRender("messages");
}

function upsertTransientStatus(text, i18nKey = "", i18nParams = null, extra = {}) {
  const clean = String(text || "").trim();
  if (!clean) return null;
  if ((state.busy || state.taskRunning) && !state.stopInFlight) {
    state.turnReplied = false;
  }
  const lastUserIdx = lastUserMessageIndex();
  const payloadFields = {
    ...extra,
    role: "status",
    text: clean,
    meta: "",
    attachments: [],
    statusKind: extra.statusKind || "activity",
    transient: true,
  };
  delete payloadFields.i18nKey;
  delete payloadFields.i18nParams;
  if (i18nKey) {
    payloadFields.i18nKey = i18nKey;
    payloadFields.i18nParams = i18nParams;
  }

  let existingIdx = -1;
  for (let i = state.messages.length - 1; i > lastUserIdx; i -= 1) {
    if (state.messages[i].role === "status" && state.messages[i].transient) {
      if (existingIdx === -1) {
        existingIdx = i;
      } else {
        state.messages.splice(i, 1);
        if (existingIdx > i) existingIdx -= 1;
      }
    }
  }
  if (existingIdx !== -1 && existingIdx === state.messages.length - 1) {
    const existing = state.messages[existingIdx];
    Object.assign(existing, payloadFields, { at: Date.now() });
    scheduleRender("messages");
    return existing.id;
  }
  if (existingIdx !== -1) {
    state.messages.splice(existingIdx, 1);
  }
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const insertAt = findTurnInsertIndex();
  state.messages.splice(insertAt, 0, { at: Date.now(), ...payloadFields, id });
  scheduleRender("messages");
  return id;
}

function findTurnInsertIndex() {
  const lastUserIdx = lastUserMessageIndex();
  let insertAt = state.messages.length;
  for (let i = state.messages.length - 1; i > lastUserIdx; i -= 1) {
    const msg = state.messages[i];
    if (msg.role !== "agent" && msg.role !== "error") break;
    insertAt = i;
  }
  return insertAt;
}

/// Insert a permanent execution step for the current turn, keeping it before any
/// streaming or finalized reply in the turn so activity groups never dangle
/// underneath Robonix's answer or split an in-progress agent bubble.
function insertTurnActivity(text, i18nKey = "", i18nParams = null, extra = {}) {
  const clean = String(text || "").trim();
  if (!clean) return null;
  const lastUserIdx = lastUserMessageIndex();
  const insertAt = findTurnInsertIndex();
  const previous = insertAt > lastUserIdx + 1 ? state.messages[insertAt - 1] : null;
  if (previous?.role === "status" && !previous.transient && previous.text === clean) {
    return previous.id;
  }
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  state.messages.splice(insertAt, 0, {
    at: Date.now(),
    ...extra,
    id,
    role: "status",
    text: clean,
    meta: "",
    attachments: [],
    statusKind: extra.statusKind || "activity",
    ...(i18nKey ? { i18nKey, i18nParams } : {}),
  });
  scheduleRender("messages");
  schedulePersist();
  return id;
}

function formatDuration(ms) {
  const safe = Math.max(0, Number(ms) || 0);
  const seconds = safe / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${rem}s`;
}

function formatClockTime(ts) {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export async function sendTask() {
  const text = $("taskInput").value.trim();
  const attachments = state.attachments.slice();
  if (!text && attachments.length === 0) return;

  $("taskInput").value = "";
  autoGrowInput();
  state.attachments = [];
  renderAttachments();
  await dispatchTask(text, attachments);
}

export async function dispatchTask(text, attachments = []) {
  if (!text && attachments.length === 0) return;

  // A still-closing WebSocket or TTS tail is not an active Pilot turn. Only
  // mark input as steer while Pilot has task state that can actually accept it.
  const wasBusy = hasActiveTurn();
  if (!wasBusy) beginTurnProgress();
  state.activeVoiceMode = "voice";
  // A fresh instruction opens a new turn: activity starts unfolded again even
  // when this message steers a task that is already running.
  state.turnReplied = false;
  state.lastTaskStatusKey = "";
  if (text) state.lastUserPrompt = text;
  const display = text || attachments.map((item) => item.name).join(", ");
  addMessage("user", display, wasBusy ? t("added to running task") : (attachments.length ? t("{count} image", { count: attachments.length }) : ""), attachments);
  upsertTransientStatus(
    wasBusy ? t("Sent to the running task; waiting for Pilot to react.") : t("Submitted task; waiting for Pilot stream."),
    wasBusy ? "Sent to the running task; waiting for Pilot to react." : "Submitted task; waiting for Pilot stream.",
  );
  addTimeline("task", wasBusy ? t("added: {text}", { text: display }) : t("task: {text}", { text: display }));
  persistCurrentConversation(display);

  const socket = new WebSocket(wsUrl("/ws/task"));
  beginStream(socket);
  socket.robonixTask = true;
  if (wasBusy) {
    for (const prior of state.interactionSockets) {
      if (prior !== socket && prior.robonixTask) prior.robonixSuperseded = true;
    }
  }
  socket.onopen = () => {
    socket.send(JSON.stringify({
      text,
      // blobKey is a client-side storage detail; the server never sees it.
      attachments: attachments.map(({ blobKey, ...item }) => item),
      settings: interactionSettings(wasBusy),
      steer: wasBusy,
      interactionMode: wasBusy ? "steer" : "task",
      expectedTurnId: wasBusy ? state.activeTurnId : "",
    }));
  };
  wireStream(socket, () => {
    if (socket.robonixAborted) return;
    // A clean transport EOF can still truncate the reply. A newer steer takes
    // over delivery, so the previous subscriber can finish without final_text.
    const incomplete = !socket.robonixDone || socket.robonixPartial || socket.robonixRunning;
    if (incomplete && !socket.robonixErrorSeen && !socket.robonixTerminal
        && !socket.robonixSuperseded && !state.stopInFlight) {
      socket.robonixErrorSeen = true;
      socket.robonixDisconnected = true;
      socket.robonixErrorText = t("Task stream disconnected. Execution outcome unknown.");
      addErrorMessage({
        summary: "Task stream disconnected. Execution outcome unknown.",
        category: "service_unavailable",
      });
      addTimeline("error", socket.robonixErrorText);
    }
    endStream(socket);
    settleTurnAfterStream(socket);
  });
}

/// A SubmitTask stream ends when its turn is over. The terminal status event
/// normally clears these pointers, but a dropped frame (proxy restart, older
/// Pilot) or a server error without a trailing `done` frame left
/// `activeTurnId`/`taskRunning` set forever, locking the UI in steer mode.
export function settleTurnAfterStream(socket) {
  if (state.activeStreams > 0) return;
  const failed = Boolean(socket?.robonixErrorSeen);
  if (!socket?.robonixDone && !failed && snapshotHasActiveTasks(state.taskState)) return;
  if (failed && state.taskState && snapshotHasActiveTasks(state.taskState)) {
    const status = socket.robonixDisconnected ? "unknown" : "failed";
    const reason = String(socket?.robonixErrorText || t("Task failed"));
    state.taskState = {
      ...state.taskState,
      status,
      tasks: (state.taskState.tasks || []).map((task) => (taskIsActive(task)
        ? { ...task, status, statusReason: task.statusReason || reason }
        : task)),
    };
    renderPlan();
    schedulePersist();
  }
  if (!state.activeTurnId && !state.taskRunning && !state.busy) return;
  state.activeTurnId = "";
  state.activePilotSessionId = "";
  state.taskRunning = false;
  state.turnReplied = true;
  activeTurnStartedAt = 0;
  activeTurnSawSteps = false;
  activeTurnCompletedNoted = false;
  recordedStepKeys.clear();
  setBusy(false);
  scheduleRender("messages");
}

export function stopCurrentTask() {
  if (!state.busy || state.stopInFlight) return;
  state.stopInFlight = true;
  markAbortedPlans();
  pruneTransientStatuses();
  const button = $("stopButton");
  button.disabled = true;
  setButtonLabel(button, t("Aborting"));
  // Everything after this point is teardown; keep the transcript folded.
  state.turnReplied = true;
  addStatusLine(t("Abort requested; stopping this session's running task."), "milestone", "Abort requested; stopping this session's running task.");
  addTimeline("cancel", state.activeTurnId
    ? t("abort requested for {turn}", { turn: state.activeTurnId })
    : t("abort requested"));

  stopActiveVoiceSession();

  const socket = new WebSocket(wsUrl("/ws/abort"));
  beginStream(socket);
  socket.onopen = () => socket.send(JSON.stringify({
    settings: interactionSettings(true),
  }));
  wireStream(socket, () => {
    const aborted = Boolean(socket.robonixDone);
    endStream(socket);
    if (aborted) completeStopState();
    else resetStopState();
  }, null, { source: "abort" });
}

export function resetStopState() {
  state.stopInFlight = false;
  $("stopButton").disabled = false;
  setButtonLabel($("stopButton"), t("Stop task"));
}

export function completeStopState() {
  state.taskRunning = false;
  state.activeTurnId = "";
  state.activePilotSessionId = "";
  activeTurnStartedAt = 0;
  activeTurnSawSteps = false;
  activeTurnCompletedNoted = false;
  recordedStepKeys.clear();
  markAbortedPlans();
  pruneTransientStatuses();
  state.taskState = state.taskState ? {
    ...state.taskState,
    status: "canceled",
    tasks: (state.taskState.tasks || []).map(task => taskIsActive(task)
      ? { ...task, status: "canceled" } : task),
  } : null;
  const sockets = [...state.interactionSockets];
  state.interactionSockets.clear();
  state.activeStreams = 0;
  sockets.forEach((socket) => {
    // The close event can arrive after the user has already started another turn.
    socket.robonixAborted = true;
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
  });
  setBusy(false);
  resetStopState();
  refreshActivePlans();
  renderPlan();
  persistCurrentConversation();
}


export function wireStream(socket, done, voiceSocket = null, eventOptions = {}) {
  socket.onmessage = (event) => {
    if (socket.robonixAborted) return;
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch (err) {
      console.warn("robonix: malformed websocket payload", err);
      return;
    }
    if (payload.type === "pilot_event") {
      const item = payload.event;
      if (item.kind === "pilot_meta") {
        handlePilotMeta(item.meta);
        return;
      }
      if (item.kind === "text_chunk") socket.robonixPartial = true;
      if (item.kind === "task_state") {
        socket.robonixRunning = snapshotHasActiveTasks(item.taskState);
        if (!socket.robonixRunning && TASK_TERMINAL.includes(item.taskState?.status)) {
          socket.robonixTerminal = true;
        }
      }
      if (item.kind === "final_text" || (item.kind === "status" && [1, 2].includes(Number(item.status?.state)))) {
        socket.robonixTerminal = true;
      }
      handlePilotEvent(item, eventOptions);
    }
    if (payload.type === "voice_event") {
      const voice = payload.event;
      if (voice.pilot?.kind === "text_chunk") socket.robonixPartial = true;
      if (voice.kind === "error" || voice.pilot?.kind === "final_text"
          || [1, 2].includes(Number(voice.pilot?.status?.state))) socket.robonixTerminal = true;
      handleVoiceEvent(voice, voiceSocket);
    }
    if (payload.type === "accepted") {
      addTimeline("status", t("Connected; waiting for Robonix events."));
      // One connection milestone per page session; every task/voice/abort
      // stream re-sends "accepted" and used to flood the transcript.
      if (!state.connectionAnnounced && eventOptions?.source !== "abort") {
        state.connectionAnnounced = true;
        upsertTransientStatus(t("Connected; waiting for Robonix events."), "Connected; waiting for Robonix events.");
      }
    }
    if (payload.type === "bridge_busy") {
      socket.robonixBridgeBusy = true;
      addStatusLine(t("The audio bridge is in use by another client."), "activity", "The audio bridge is in use by another client.");
      promptBridgeTakeover(payload.providerId, () => addStatusLine(
        t("Audio bridge taken over. Start voice input again."),
        "activity",
        "Audio bridge taken over. Start voice input again.",
      ));
    }
    if (payload.type === "status") addTimeline("status", payload.message || t("status"));
    if (payload.type === "finish_requested") {
      const reason = payload.summary ? t(payload.summary, payload.summaryParams || undefined) : payload.detail;
      addTimeline(payload.ok ? "voice" : "error", reason || (payload.ok ? t("recording stop requested") : t("could not stop recording")));
      // A rejected request leaves the turn recording, so hand the control back
      // rather than stranding the user with a dead "Stopping" button.
      if (!payload.ok) {
        state.finishInFlight = false;
        syncVoiceControls();
      }
    }
    if (payload.type === "error") {
      socket.robonixErrorSeen = true;
      if (eventOptions?.source === "abort") resetStopState();
      if (socket.robonixTask && (socket.robonixPartial || socket.robonixRunning)
          && ["UNAVAILABLE", "CANCELLED", "DEADLINE_EXCEEDED"].includes(payload.code)) {
        socket.robonixDisconnected = true;
        payload = { ...payload, summary: "Task stream disconnected. Execution outcome unknown." };
      }
      const errSummary = payload.summary ? t(payload.summary, payload.summaryParams || undefined) : (payload.error || t("Task failed"));
      socket.robonixErrorText = errSummary;
      addErrorMessage(payload);
      addTimeline("error", errSummary);
    }
    if (payload.type === "done") {
      socket.robonixDone = true;
      socket.close();
    }
  };
  socket.onerror = () => {
    if (eventOptions?.source === "abort") resetStopState();
    // Task sockets also receive close after an error. Report the interruption once there.
    if (socket.robonixTask || socket.robonixErrorSeen || socket.robonixAborted || socket.robonixTerminal) return;
    socket.robonixErrorSeen = true;
    socket.robonixErrorText = t("WebSocket stream connection error");
    addErrorMessage({
      summary: "WebSocket stream connection error",
      category: "service_unavailable",
    });
    addTimeline("error", t("WebSocket stream connection error"));
  };
  socket.onclose = done;
}

function effectivePlanCalls(plan) {
  const nodes = planCalls(plan);
  if (nodes.length) return nodes;
  return Array.isArray(plan?.calls) ? plan.calls.map((call) => ({ call })) : [];
}

function planCallLabel(node) {
  const call = node?.call || {};
  const provider = String(call.providerId || "").trim();
  const contract = String(call.contractId || "").trim();
  const name = String(call.name || "").trim();
  const tail = contract ? contract.split("/").pop() : "";
  if (provider && (name || tail)) return `${provider}.${name || tail}`;
  return name || tail || provider || capabilityLabel(node);
}

function resolveNodeLabel(nodeState) {
  const planNode = findPlanNode(nodeState?.planId, nodeState?.nodeIndex);
  const desc = String(nodeState?.description || planNode?.description || "").trim();
  if (desc) return desc;
  const cap = planNode ? planCallLabel(planNode) : "";
  if (cap && !/^step \d+$/i.test(cap)) return cap;
  const leafName = String(nodeState?.leafResult?.name || nodeState?.leafResult?.contractId || "").trim();
  if (leafName) return leafName;
  const opId = String(nodeState?.opId || "").trim();
  if (opId && !/^\d+-\d+$/.test(opId)) return opId;
  return t("node {index}", { index: nodeState?.nodeIndex ?? 0 });
}

function nodeFailureDetail(nodeState) {
  const planNode = findPlanNode(nodeState?.planId, nodeState?.nodeIndex);
  const label = resolveNodeLabel(nodeState);
  const rawReason = String(
    nodeState?.leafResult?.error
      || nodeState?.operatorDetail
      || extractLeafOutputError(nodeState?.leafResult)
      || "",
  ).trim();
  const { reason, reasonKey } = localizeBackendReasonParts(rawReason, label);
  const nodeUpper = String(nodeState?.state || "FAILED").toUpperCase();
  const isLeaf = isLeafExecutionNode(nodeState, planNode);
  let i18nKey;
  if (nodeUpper === "TIMEOUT") {
    i18nKey = reason ? "Timed out: {label} ({reason})" : "Timed out: {label}";
  } else if (nodeUpper === "CANCELED" || nodeUpper === "CANCELLED") {
    i18nKey = reason ? "Canceled: {label} ({reason})" : "Canceled: {label}";
  } else {
    i18nKey = reason ? "Failed: {label} ({reason})" : "Failed: {label}";
  }
  const i18nParams = reason
    ? { label, reason, ...(reasonKey ? { reasonKey } : {}) }
    : { label };
  const text = t(i18nKey, i18nParams);
  return {
    reason,
    reasonKey,
    rawReason,
    label,
    isLeaf,
    isChildRollup: !isLeaf && isCompositeChildRollup(rawReason),
    i18nKey,
    i18nParams,
    text,
  };
}

function isActionableNodeFailure(item, info) {
  const st = String(item?.state || "").toUpperCase();
  if (["CANCELED", "CANCELLED"].includes(st)) return false;
  const failedState = ["FAILED", "TIMEOUT"].includes(st) || item?.leafResult?.success === false;
  return failedState && !info.isChildRollup && (info.isLeaf || Boolean(info.reason) || st === "TIMEOUT");
}

function taskStateFailureReason(taskState) {
  const tasks = Array.isArray(taskState?.tasks) ? taskState.tasks : [];
  for (const item of tasks) {
    const status = String(item?.status || "").trim().toLowerCase();
    const reason = String(item?.statusReason || "").trim();
    if (reason && ["failed", "timeout", "canceled", "cancelled", "aborted"].includes(status)) {
      const reasonKey = item.reasonKey || reason;
      return { reason: t(reasonKey, item.reasonParams), reasonKey, reasonParams: item.reasonParams };
    }
  }
  return null;
}

export function handlePilotEvent(event, options = {}) {
  const source = options?.source || "task";
  if (event.kind === "text_chunk" && event.textChunk) {
    appendAgent(event.textChunk);
  } else if (event.kind === "final_text" && event.finalText) {
    finalizeAgent(t(event.finalText));
  } else if (event.kind === "plan" && event.plan) {
    state.plan = event.plan;
    upsertPlanRecord(event.plan);
    const calls = effectivePlanCalls(event.plan);
    if (calls.length > 0) {
      if ((state.busy || state.taskRunning) && !state.stopInFlight) {
        state.turnReplied = false;
      }
      activeTurnSawSteps = true;
      pruneTransientStatuses();
      announcePlan(event.plan);
    }
    addTimeline("plan", t("live round {round}: {count} call(s)", { round: event.plan.round, count: calls.length }));
    scheduleRender("plan");
    schedulePersist();
    refreshActivePlans();
  } else if (event.kind === "batch_result" && event.batchResult) {
    state.batches.unshift(event.batchResult);
    // The live list only feeds the current round's view; per-plan history
    // lives in planRecords. Uncapped, a long session serialized every batch
    // ever received on each save.
    if (state.batches.length > MAX_LIVE_BATCHES) state.batches.length = MAX_LIVE_BATCHES;
    (event.batchResult.results || []).forEach((result) => {
      if (Number.isFinite(Number(result.nodeIndex))) state.nodeStates[String(result.nodeIndex)] = result;
    });
    updatePlanRecordResult(event.batchResult.planId, (record) => {
      record.batches.unshift(event.batchResult);
      (event.batchResult.results || []).forEach((result) => {
        if (Number.isFinite(Number(result.nodeIndex))) saveNodeResult(record, result);
      });
    });
    const batchPlanId = String(event.batchResult.planId || "").trim();
    const isAbortedBatch = Boolean(batchPlanId && abortedPlanIds.has(batchPlanId));
    if (event.batchResult.anyFailed && !isAbortedBatch) {
      const failedNotes = (event.batchResult.results || [])
        .map((item) => ({ item, info: nodeFailureDetail(item) }))
        .filter(({ item, info }) => isActionableNodeFailure(item, info));
      if (failedNotes.length) {
        activeTurnSawSteps = true;
        pruneTransientStatuses();
        failedNotes.forEach(({ item, info }) => {
          const failKey = `fail:${batchPlanId}:${item?.nodeIndex ?? info.label}`;
          if (!recordedStepKeys.has(failKey)) {
            recordedStepKeys.add(failKey);
            insertTurnActivity(info.text, info.i18nKey, info.i18nParams, { isError: true });
          }
        });
        addTimeline("error", failedNotes.map(({ info }) => info.text).join("; "));
      } else {
        addTimeline("error", t("round {round} result", { round: event.batchResult.round }));
      }
    } else {
      addTimeline("result", t("round {round} result", { round: event.batchResult.round }));
    }
    scheduleRender("plan");
    schedulePersist();
  } else if (event.kind === "node_state" && event.nodeState) {
    state.nodeStates[String(event.nodeState.nodeIndex)] = event.nodeState;
    updatePlanRecordResult(event.nodeState.planId, (record) => {
      saveNodeResult(record, event.nodeState);
    });
    const nodePlanId = String(event.nodeState.planId || "").trim();
    const isAbortedNode = Boolean(nodePlanId && abortedPlanIds.has(nodePlanId));
    const nodeName = String(event.nodeState.state || "").toUpperCase();
    const isFailure = ["FAILED", "TIMEOUT", "CANCELED", "CANCELLED"].includes(nodeName);
    const info = nodeFailureDetail(event.nodeState);
    addTimeline(isFailure ? "error" : "status", info.text);
    if (!isAbortedNode) {
      if (isActionableNodeFailure(event.nodeState, info)) {
        const failKey = `fail:${nodePlanId}:${event.nodeState.nodeIndex ?? info.label}`;
        if (!recordedStepKeys.has(failKey)) {
          recordedStepKeys.add(failKey);
          activeTurnSawSteps = true;
          pruneTransientStatuses();
          insertTurnActivity(info.text, info.i18nKey, info.i18nParams, { isError: true });
        }
      } else if (nodeName === "SUCCEEDED" && info.isLeaf) {
        const planNode = findPlanNode(nodePlanId, event.nodeState.nodeIndex);
        const desc = String(event.nodeState.description || planNode?.description || "").trim();
        const stepKey = `${nodePlanId}:${event.nodeState.nodeIndex ?? ""}`;
        if (desc && !recordedStepKeys.has(stepKey)) {
          recordedStepKeys.add(stepKey);
          activeTurnSawSteps = true;
          pruneTransientStatuses();
          insertTurnActivity(t("Completed: {label}", { label: desc }), "Completed: {label}", { label: desc });
        }
      }
    }
    scheduleRender("plan");
    schedulePersist();
  } else if (event.kind === "task_state" && event.taskState) {
    state.taskState = event.taskState;
    state.taskStateStale = false;
    if (!state.followLatestTask
        && !(event.taskState.tasks || []).some(task => task.taskId === state.selectedTaskId)) {
      state.selectedTaskId = "";
      state.followLatestTask = true;
    }
    const taskStatus = String(event.taskState.status || "").trim().toLowerCase();
    const failure = taskStateFailureReason(event.taskState);
    const failureReason = failure?.reason || "";
    const hasPlans = Array.isArray(event.taskState.tasks)
      && event.taskState.tasks.some((task) => Array.isArray(task?.planIds) && task.planIds.length > 0);
    const isErr = ["failed", "timeout"].includes(taskStatus);
    if (isErr || hasPlans) {
      activeTurnSawSteps = true;
    }
    state.taskRunning = snapshotHasActiveTasks(event.taskState);
    if (state.taskRunning) {
      state.activePilotSessionId = String(event.sessionId || state.activePilotSessionId || "");
    }
    setBusy(state.activeStreams > 0 || state.taskRunning);
    const taskLabel = t(event.taskState.status || event.taskState.goal || "task update");
    addTimeline(taskStatus === "failed" ? "error" : "status", failureReason ? `${taskLabel}: ${failureReason}` : taskLabel);
    const taskKey = `${taskStatus}|${failureReason}`;
    const taskChanged = taskKey !== state.lastTaskStatusKey;
    if (taskChanged) state.lastTaskStatusKey = taskKey;
    // A finished task can arrive without a final reply; fold the activity run
    // instead of leaving it stuck open until the socket closes.
    if (!state.taskRunning && TASK_TERMINAL.includes(taskStatus)) {
      state.turnReplied = true;
    }
    if (isErr && taskChanged) {
      pruneTransientStatuses();
      if (failureReason) {
        insertTurnActivity(t("Task failed: {reason}", failure), "Task failed: {reason}", failure, { isError: true });
      } else {
        const hasNodeFail = [...recordedStepKeys].some((key) => key.startsWith("fail:"));
        if (!hasNodeFail) {
          const taskText = event.taskState.status || event.taskState.goal || "Task state updated.";
          insertTurnActivity(t(taskText), taskText, null, { isError: true });
        }
      }
    } else if (["done", "completed"].includes(taskStatus)) {
      pruneTransientStatuses();
      if (activeTurnSawSteps && !activeTurnCompletedNoted) {
        activeTurnCompletedNoted = true;
        const elapsed = activeTurnStartedAt ? formatDuration(Date.now() - activeTurnStartedAt) : "";
        if (elapsed) {
          insertTurnActivity(t("Completed in {duration}", { duration: elapsed }), "Completed in {duration}", { duration: elapsed });
        } else {
          insertTurnActivity(t("done"), "done");
        }
      }
    } else if (taskChanged && taskStatus && !["canceled", "cancelled", "aborted"].includes(taskStatus)) {
      const taskText = event.taskState.status || event.taskState.goal || "Task state updated.";
      upsertTransientStatus(t(taskText), taskText);
    }
    // Dedupe can swallow the line above; the fold still has to happen.
    if (state.turnReplied) scheduleRender("messages");
    scheduleRender("plan");
    schedulePersist();
  } else if (event.kind === "status" && event.status) {
    const turnMatch = String(event.status.message || "").match(/^turn_id=(.+)$/);
    if (turnMatch) {
      const wasFreshTurn = !state.activeTurnId;
      state.activeTurnId = turnMatch[1];
      state.activePilotSessionId = String(event.status.sessionId || event.sessionId || "");
      // A new turn is waiting for its answer again.
      state.turnReplied = false;
      state.lastTaskStatusKey = "";
      if (wasFreshTurn && !activeTurnStartedAt) {
        beginTurnProgress({ reset: true });
      }
      return;
    }
    const statusState = Number(event.status.state);
    const statusMessage = String(event.status.message || "").trim();
    const stopStatusInfo = parseStopRequestedStatus(statusMessage);
    const errorInfo = event.status.errorInfo;
    const translatedStatus = errorInfo
      ? t(errorInfo.summary, errorInfo.summaryParams)
      : stopStatusInfo ? stopStatusInfo.text : translatePilotStatus(statusMessage);
    const isTerminalStatus = [1, 2].includes(statusState);
    if (isTerminalStatus) {
      pruneTransientStatuses();
      if (source !== "abort") {
        state.activeTurnId = "";
        state.activePilotSessionId = "";
        state.taskRunning = false;
        // The turn is over even if the socket lingers for TTS: fold the run.
        state.turnReplied = true;
        if (statusState === 2 && state.taskState && snapshotHasActiveTasks(state.taskState)) {
          const reason = translatedStatus || t("Task failed");
          state.taskState = {
            ...state.taskState,
            status: "failed",
            tasks: (state.taskState.tasks || []).map((task) => (taskIsActive(task)
              ? { ...task, status: "failed", statusReason: task.statusReason || reason }
              : task)),
          };
          renderPlan();
          schedulePersist();
        }
        setBusy(state.activeStreams > 0);
        // Completed/Failed usually arrive without a message. Show duration when a
        // plan/task executed or when the turn failed, while keeping pure Q&A clean.
        if (!statusMessage && (statusState === 2 || activeTurnSawSteps) && !activeTurnCompletedNoted) {
          activeTurnCompletedNoted = true;
          const elapsed = activeTurnStartedAt ? formatDuration(Date.now() - activeTurnStartedAt) : "";
          const errExtra = statusState === 2 ? { isError: true } : {};
          const turnStart = lastUserMessageIndex() + 1;
          const hasFailureRow = statusState === 2 && (
            [...recordedStepKeys].some((key) => key.startsWith("fail:"))
            || state.messages.slice(turnStart).some((item) => item.role === "status" && item.isError)
          );
          if (elapsed) {
            const durationKey = statusState === 1 ? "Completed in {duration}" : "Failed after {duration}";
            insertTurnActivity(t(durationKey, { duration: elapsed }), durationKey, { duration: elapsed }, errExtra);
          } else if (statusState === 1 || !hasFailureRow) {
            const doneKey = statusState === 1 ? "done" : "failed";
            insertTurnActivity(t(doneKey), doneKey, null, errExtra);
          }
        }
      }
    }
    const isFailedStatus = statusState === 2;
    addTimeline(
      isFailedStatus ? "error" : (source === "abort" ? "cancel" : "status"),
      translatedStatus || t("state {state}", { state: event.status.state }),
    );
    if ((statusMessage || isFailedStatus) && source !== "abort") {
      if (isFailedStatus && statusMessage !== "interrupted") {
        addErrorMessage(event.status.errorInfo || { summary: "Task failed", detail: statusMessage });
      } else if (statusMessage === "interrupted") {
        if (isTerminalStatus) {
          if (!state.stopInFlight) {
            insertTurnActivity(translatedStatus, "interrupted");
          }
        } else {
          upsertTransientStatus(translatedStatus, "interrupted");
        }
      } else if (/^stop requested for this session;/i.test(statusMessage)) {
        const key = stopStatusInfo?.i18nKey || statusMessage;
        const params = stopStatusInfo?.i18nParams || null;
        if (isTerminalStatus) {
          insertTurnActivity(translatedStatus, key, params);
        } else {
          upsertTransientStatus(translatedStatus, key, params);
        }
      } else if (isTransientPilotStatus(statusMessage) && !isTerminalStatus) {
        upsertTransientStatus(translatedStatus, statusMessage);
      } else {
        insertTurnActivity(translatedStatus, statusMessage);
      }
    }
    if (isTerminalStatus) {
      if (source !== "abort") {
        activeTurnStartedAt = 0;
        activeTurnSawSteps = false;
        activeTurnCompletedNoted = false;
      }
    }
  }
}

export function planRecordKey(plan) {
  const planId = String(plan?.planId || "").trim();
  return planId ? `${planId}:${Number(plan?.round || 0)}` : `round:${Number(plan?.round || 0)}`;
}

export function upsertPlanRecord(plan) {
  const key = planRecordKey(plan);
  const existing = state.planRecords.find((record) => record.key === key);
  if (existing) {
    existing.plan = plan;
    existing.updatedAt = Date.now();
  } else {
    state.planRecords.unshift({ key, plan, nodeStates: {}, batches: [], updatedAt: Date.now() });
    state.planRecords = state.planRecords.slice(0, 80);
  }
  const id = String(plan.planId || "");
  const pending = state.pendingPlanResults.get(id) || [];
  state.pendingPlanResults.delete(id);
  pending.forEach(update => updatePlanRecordResult(id, update));
}

// Preserve the first returned result's order: verification and batch replay
// update its status, but do not make an earlier call look newly executed.
export function saveNodeResult(record, result) {
  const previous = record.nodeStates[String(result.nodeIndex)];
  const hasOutcome = result.leafResult || ["succeeded", "failed", "canceled", "cancelled", "timeout", "aborted"].includes(String(result.state).toLowerCase());
  if (previous?.clientResultSequence) {
    result.clientResultSequence = previous.clientResultSequence;
  } else if (hasOutcome) {
    record.resultSequence = Math.max(Number(record.resultSequence || 0), ...Object.values(record.nodeStates).map(item => Number(item.clientResultSequence || 0))) + 1;
    result.clientResultSequence = record.resultSequence;
  }
  record.nodeStates[String(result.nodeIndex)] = result;
}

export function updatePlanRecordResult(planId, update) {
  const id = String(planId || "").trim();
  let record = state.planRecords.find((item) => String(item.plan?.planId || "") === id);
  if (!record && state.plan && String(state.plan.planId || "") === id) {
    upsertPlanRecord(state.plan);
    record = state.planRecords.find((item) => item.key === planRecordKey(state.plan));
  }
  if (!record) {
    if (!id) return;
    const pending = state.pendingPlanResults.get(id) || [];
    pending.push(update);
    state.pendingPlanResults.set(id, pending.slice(-256));
    if (state.pendingPlanResults.size > 80) state.pendingPlanResults.delete(state.pendingPlanResults.keys().next().value);
    return;
  }
  update(record);
  record.updatedAt = Date.now();
}


export function hasActiveTurn() {
  if (state.activeTurnId) return true;
  // `state.taskState` outlives a turn: Completed/Failed clear `taskRunning` but
  // leave the last snapshot behind, so re-reading its status here kept every
  // later message labelled as a steer into a turn that had already ended.
  return state.taskRunning;
}

export function addMessage(role, text, meta = "", attachments = [], extra = {}) {
  if (role === "user") {
    pruneTransientStatuses();
  }
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  state.messages.push({ at: Date.now(), ...extra, id, role, text, meta, attachments });
  if (role !== "agent") state.activeAgentId = null;
  // The user's own message is rendered and saved at once; robot-side status
  // and replies arrive in bursts and are coalesced to one frame / one write.
  if (role === "user") {
    renderMessages();
    persistCurrentConversation(text);
  } else {
    scheduleRender("messages");
    schedulePersist();
  }
  return id;
}

export function addErrorMessage(payload) {
  pruneTransientStatuses();
  if (typeof payload === "string") {
    const clean = payload.trim() || "Task failed";
    return addMessage("error", t(clean), "", [], {
      i18nKey: clean,
    });
  }
  const summaryKey = String(payload?.summary || payload?.error || "Task failed").trim() || "Task failed";
  const summaryParams = payload?.summaryParams || null;
  const detail = String(payload?.detail || "").trim();
  const code = String(payload?.code || "").trim();
  const category = String(payload?.category || "").trim();
  return addMessage("error", t(summaryKey, summaryParams || undefined), "", [], {
    i18nKey: summaryKey,
    ...(summaryParams ? { i18nParams: summaryParams } : {}),
    ...(detail && detail !== summaryKey ? { errorDetail: detail } : {}),
    ...(code ? { errorCode: code } : {}),
    ...(category ? { errorCategory: category } : {}),
  });
}

/// Ambient narration. `kind` is "activity" for the folded activity group and
/// "milestone" for lifecycle notices (new session, abort) that deserve their
/// own centered divider.
export function addStatusLine(text, kind = "activity", i18nKey = "", i18nParams = null, extra = {}) {
  if (extra?.transient && kind !== "milestone") {
    return upsertTransientStatus(text, i18nKey, i18nParams, { ...extra, statusKind: kind });
  }
  const clean = String(text || "").trim();
  if (!clean) return null;
  if (kind !== "milestone") {
    return insertTurnActivity(clean, i18nKey, i18nParams, { ...extra, statusKind: kind });
  }
  const now = Date.now();
  const last = state.messages[state.messages.length - 1];
  if (last?.role === "status" && !last.transient && last.text === clean && now - (last.at || 0) < 5000) {
    return last.id;
  }
  return addMessage("status", clean, "", [], {
    ...extra,
    statusKind: kind,
    ...(i18nKey ? { i18nKey, i18nParams } : {}),
  });
}

export function announcePlan(plan) {
  const round = Number(plan?.round ?? 0);
  if (!Number.isFinite(round)) return;
  const planId = String(plan?.planId || "").trim();
  const lastUserIdx = lastUserMessageIndex();
  const insertAt = findTurnInsertIndex();
  const last = insertAt > lastUserIdx + 1 ? state.messages[insertAt - 1] : null;
  if (last?.role === "status" && last.statusKind === "plan" && (planId ? last.planId === planId : last.planRound === round)) {
    return;
  }
  const calls = effectivePlanCalls(plan);
  if (!calls.length) return;
  const rawNames = calls.map((node) => planCallLabel(node)).filter(Boolean);
  const names = [];
  const seen = new Set();
  rawNames.forEach((name) => {
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  });
  if (!names.length) return;
  const preview = names.slice(0, 3).join(", ");
  const suffix = names.length > 3
    ? ` ${t("and {count} more", { count: names.length - 3 })}`
    : "";
  const i18nKey = "Calling {names}";
  const i18nParams = { names: `${preview}${suffix}` };
  insertTurnActivity(
    t(i18nKey, i18nParams),
    i18nKey,
    i18nParams,
    { statusKind: "plan", planId, planRound: round, planNames: names },
  );
}

// Streamed chunks, status lines and node events are persisted on a short
// delay: writing localStorage on every event serialized the whole conversation
// dozens of times a second, but never writing it loses what is already on
// screen when the socket drops or the page is reloaded mid-stream. The max
// wait bounds how stale the saved copy can get during a steady stream, and
// pagehide/visibilitychange flush the rest.

export function appendAgent(text) {
  // The reply has begun: activity groups above it should fold immediately.
  state.turnReplied = true;
  if (!state.activeAgentId) {
    pruneTransientStatuses();
    state.activeAgentId = addMessage("agent", "", "Robonix");
  }
  const msg = state.messages.find((item) => item.id === state.activeAgentId);
  if (msg) msg.text += text;
  schedulePersist();
  // Chunks arrive faster than frames; re-parse the markdown once per frame.
  if (!streamingFrame) streamingFrame = window.requestAnimationFrame(renderStreamingAgent);
}

export let streamingFrame = 0;

export function renderStreamingAgent() {
  streamingFrame = 0;
  const msg = state.messages.find((item) => item.id === state.activeAgentId);
  const root = $("messages");
  if (!msg || !root) return;
  // A pending full render (e.g. the bubble was just added) builds it anyway.
  if (pendingRenders.has("messages")) {
    renderMessages();
    return;
  }
  const existingEl = root.querySelector(`[data-message-id="${msg.id}"]`);
  const body = existingEl?.querySelector(".agent-markdown-body");
  if (!body) {
    renderMessages();
    return;
  }
  const isNearBottom = root.scrollHeight - root.scrollTop - root.clientHeight < 80;
  clear(body);
  appendAgentMarkdown(body, msg);
  // Keep the keyed transcript in step so the next renderMessages() does not
  // rebuild a bubble that is already current.
  const block = renderedMessageBlocks.find((item) => item.el === existingEl);
  if (block) block.key = messageBlockKey({ message: msg }, false);
  if (isNearBottom) {
    root.scrollTop = root.scrollHeight;
  }
}

export function finalizeAgent(text) {
  if (!text) {
    state.activeAgentId = null;
    renderMessages();
    return;
  }
  // Covers replies that arrive as one final_text with no streamed chunks.
  state.turnReplied = true;
  pruneTransientStatuses();
  // Status lines interleaved mid-turn clear `activeAgentId` (addMessage drops it
  // for every non-agent role), so a FinalText arriving right after a status such
  // as "Plan control accepted" would open a second bubble for text that was
  // already streamed. Skip trailing status lines and merge into this turn's last
  // agent bubble instead; any other role in between (a user message starts a new
  // turn) means this is genuinely a fresh bubble.
  let targetId = state.activeAgentId;
  if (!targetId) {
    for (let i = state.messages.length - 1; i >= 0; i -= 1) {
      const message = state.messages[i];
      if (message.role === "status") continue;
      if (message.role === "agent") targetId = message.id;
      break;
    }
  }
  const msgIdx = targetId
    ? state.messages.findIndex((item) => item.id === targetId)
    : -1;
  if (msgIdx !== -1) {
    const msg = state.messages[msgIdx];
    const current = msg.text || "";
    msg.text = mergeFinalText(current, text);
    const hasTrailingStatus = state.messages
      .slice(msgIdx + 1)
      .some((item) => item.role === "status");
    if (hasTrailingStatus) {
      state.messages.splice(msgIdx, 1);
      state.messages.push(msg);
    }
  } else {
    addMessage("agent", text, "Robonix");
  }
  state.activeAgentId = null;
  renderMessages();
  persistCurrentConversation();
}

export function mergeFinalText(current, finalText) {
  const currentText = String(current || "");
  const final = String(finalText || "");
  if (!currentText) return final;
  if (!final) return currentText;
  if (final.includes(currentText)) return final;
  if (currentText.includes(final)) return currentText;
  return `${currentText}${currentText.endsWith("\n") ? "" : "\n"}${final}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Minimal Markdown rendering for agent replies.
//
// The planner answers in Markdown (`**bold**`, numbered lists, code spans) but
// the bubble used to draw that source literally because it appended a text node.
// This renders the subset the model actually emits into DOM nodes built with
// createElement/textContent only — never innerHTML — so model output can never
// inject markup or scripts. Only agent bubbles go through here; status/user/RTDL
// messages stay plain text. Deliberately not supported: tables, nested lists,
// and `_`/`__` emphasis (they would mangle snake_case identifiers and tool ids).
// ─────────────────────────────────────────────────────────────────────────────

export const MD_HEADING = /^(#{1,6})\s+(.*)$/;
export const MD_ULIST = /^\s*[-*+]\s+(.*)$/;
export const MD_OLIST = /^\s*(\d+)[.)]\s+(.*)$/;
export const MD_RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
export const MD_FENCE = /^\s*```\s*([\w+-]*)\s*$/;
export const MD_QUOTE = /^\s*>\s?(.*)$/;
export const MD_LINK = /^(https?:\/\/|mailto:)/i;

/// Cache the parsed nodes per message so a long stream does not re-parse every
/// bubble on every chunk. Keyed by the message object, so nothing is stored on
/// the message itself (it is persisted to disk as JSON).
export const markdownCache = new WeakMap();

/// `navigator.clipboard` exists only in secure contexts; a phone opening the
/// client over plain HTTP at the robot's IP has none, so fall back to the
/// legacy copy command there.

export function appendAgentMarkdown(el, message) {
  const source = String(message.text || "");
  let cached = markdownCache.get(message);
  if (!cached || cached.source !== source) {
    cached = { source, nodes: markdownNodes(source) };
    markdownCache.set(message, cached);
  }
  // renderMessages clears the container first, so the cached nodes are detached
  // and safe to re-append.
  cached.nodes.forEach((node) => el.appendChild(node));
}

export function markdownNodes(text) {
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  const nodes = [];
  const paragraph = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const el = document.createElement("p");
    appendInline(el, paragraph.join("\n"));
    nodes.push(el);
    paragraph.length = 0;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = line.match(MD_FENCE);
    if (fence) {
      flushParagraph();
      const body = [];
      i += 1;
      while (i < lines.length && !MD_FENCE.test(lines[i])) {
        body.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume the closing fence when present
      const snippet = document.createElement("div");
      snippet.className = "code-snippet";
      const header = document.createElement("header");
      header.className = "code-snippet-header";
      const langSpan = document.createElement("span");
      langSpan.className = "code-lang";
      langSpan.textContent = fence[1] || "code";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "code-copy-btn";
      copyBtn.title = t("Copy code");
      copyBtn.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span class="copy-text">${t("Copy")}</span>`;
      const codeText = body.join("\n");
      copyBtn.addEventListener("click", () => {
        copyText(codeText).then(() => {
          const span = copyBtn.querySelector(".copy-text");
          if (span) span.textContent = t("Copied!");
          setTimeout(() => {
            if (span) span.textContent = t("Copy");
          }, 2000);
        }).catch(() => {});
      });
      header.append(langSpan, copyBtn);
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      if (fence[1]) code.className = `language-${fence[1]}`;
      code.textContent = codeText;
      pre.appendChild(code);
      snippet.append(header, pre);
      nodes.push(snippet);
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      i += 1;
      continue;
    }
    const heading = line.match(MD_HEADING);
    if (heading) {
      flushParagraph();
      // Keep model headings below the page's own h1/h2 rather than letting a
      // leading `#` outrank the surrounding panel titles.
      const el = document.createElement(`h${Math.min(heading[1].length + 2, 6)}`);
      appendInline(el, heading[2].trim());
      nodes.push(el);
      i += 1;
      continue;
    }
    if (MD_RULE.test(line)) {
      flushParagraph();
      nodes.push(document.createElement("hr"));
      i += 1;
      continue;
    }
    if (MD_QUOTE.test(line)) {
      flushParagraph();
      const quote = document.createElement("blockquote");
      const body = [];
      while (i < lines.length && MD_QUOTE.test(lines[i])) {
        body.push(lines[i].match(MD_QUOTE)[1]);
        i += 1;
      }
      appendInline(quote, body.join("\n"));
      nodes.push(quote);
      continue;
    }
    const ordered = line.match(MD_OLIST);
    if (ordered || MD_ULIST.test(line)) {
      flushParagraph();
      const list = document.createElement(ordered ? "ol" : "ul");
      if (ordered && Number(ordered[1]) > 1) list.start = Number(ordered[1]);
      while (i < lines.length) {
        const item = lines[i].match(ordered ? MD_OLIST : MD_ULIST);
        if (!item) break;
        const li = document.createElement("li");
        appendInline(li, ordered ? item[2] : item[1]);
        list.appendChild(li);
        i += 1;
      }
      nodes.push(list);
      continue;
    }
    paragraph.push(line.trim());
    i += 1;
  }
  flushParagraph();
  return nodes;
}

export function appendInline(parent, text) {
  // A fresh regex per call: the recursive calls below would otherwise share one
  // global lastIndex, which a nested scan resets to 0 and the outer loop then
  // rescans from the start forever.
  const pattern =
    /(`+)([\s\S]*?)\1|\*\*([\s\S]+?)\*\*|\*([\s\S]+?)\*|\[([^\]]+)\]\(([^)\s]+)\)|\n/g;
  let last = 0;
  let match;
  while ((match = pattern.exec(text))) {
    if (match.index > last) {
      parent.appendChild(document.createTextNode(text.slice(last, match.index)));
    }
    last = pattern.lastIndex;
    if (match[2] !== undefined) {
      const code = document.createElement("code");
      code.textContent = match[2].trim();
      parent.appendChild(code);
    } else if (match[3] !== undefined) {
      const strong = document.createElement("strong");
      appendInline(strong, match[3]);
      parent.appendChild(strong);
    } else if (match[4] !== undefined) {
      const em = document.createElement("em");
      appendInline(em, match[4]);
      parent.appendChild(em);
    } else if (match[5] !== undefined) {
      const href = match[6];
      if (MD_LINK.test(href)) {
        const link = document.createElement("a");
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        appendInline(link, match[5]);
        parent.appendChild(link);
      } else {
        parent.appendChild(document.createTextNode(match[5]));
      }
    } else {
      parent.appendChild(document.createElement("br"));
    }
  }
  if (last < text.length) {
    parent.appendChild(document.createTextNode(text.slice(last)));
  }
}

/// Status lines and plan announcements form the ambient activity run that
/// folds between conversational turns. Milestones stay outside the run.
export function isActivityMessage(message) {
  if (message.role !== "status") return false;
  const kind = message.statusKind || (message.planRound != null ? "plan" : "activity");
  return kind !== "milestone";
}

export function activityTime(message) {
  return message.at ? new Date(message.at).toLocaleTimeString() : "";
}

export function activityLink(message) {
  if (message.planRound == null) return null;
  const action = document.createElement("button");
  action.type = "button";
  action.className = "message-link";
  action.textContent = t("Show RTDL");
  action.addEventListener("click", () => {
    openRtdlHistory();
  });
  return action;
}

/// Status text is stored together with its i18n key when the client authored
/// it, so switching language re-renders the transcript instead of leaving the
/// old language behind. Messages without a key keep their raw text.
export function messageText(message) {
  if (!message) return "";
  if (message.statusKind === "plan" && Array.isArray(message.planNames)) {
    const uniqueNames = [];
    const seen = new Set();
    message.planNames.forEach((name) => {
      if (name && !seen.has(name)) {
        seen.add(name);
        uniqueNames.push(name);
      }
    });
    if (!uniqueNames.length) {
      return t("RTDL plan round {round}", { round: message.planRound });
    }
    const preview = uniqueNames.slice(0, 3).join(", ");
    const suffix = uniqueNames.length > 3
      ? ` ${t("and {count} more", { count: uniqueNames.length - 3 })}`
      : "";
    return t("Calling {names}", { names: `${preview}${suffix}` });
  }
  if (message.i18nKey) {
    let params = message.i18nParams;
    if (params && params.reasonKey) {
      params = { ...params, reason: t(params.reasonKey, params.reasonParams) };
    }
    return t(message.i18nKey, params || undefined);
  }
  // Rows persisted before i18nKey existed only carry text, which may be the
  // English key or an already translated Chinese value.
  if (message.role === "status") return window.RobonixI18N?.translateStored?.(message.text) || message.text || "";
  return message.text || "";
}

export function activityRow(message) {
  const row = document.createElement("div");
  row.className = `activity-row${isFailureActivityEntry(message) ? " is-error" : ""}`;
  const stamp = activityTime(message);
  if (stamp) {
    const time = document.createElement("span");
    time.className = "activity-time";
    time.textContent = stamp;
    row.appendChild(time);
  }
  const text = document.createElement("span");
  text.className = "activity-text";
  text.textContent = messageText(message);
  row.appendChild(text);
  const link = activityLink(message);
  if (link) row.appendChild(link);
  return row;
}

const FAILURE_STATUS_I18N_KEYS = new Set([
  "failed",
  "Failed after {duration}",
  "Failed: {label}",
  "Failed: {label} ({reason})",
  "Timed out: {label}",
  "Timed out: {label} ({reason})",
  "Task failed: {reason}",
]);

function isFailureActivityEntry(entry) {
  if (entry?.isError || entry?.statusKind === "error") return true;
  if (entry?.i18nKey) return FAILURE_STATUS_I18N_KEYS.has(entry.i18nKey);
  return /\b(failed|timeout|timed out)\b/i.test(String(entry?.text || ""));
}

function activityGroupKey(entries) {
  const durable = entries.find((item) => !item?.transient);
  return (durable || entries[0]).id;
}

/// One lone status is already a single line, so it does not earn a disclosure
/// control; the group header only appears once there is something to fold.
export function renderActivityLine(message, live) {
  const line = document.createElement("div");
  line.className = `activity-line${live ? " live" : ""}${isFailureActivityEntry(message) ? " has-error" : ""}`;
  const dot = document.createElement("span");
  dot.className = "activity-dot";
  line.appendChild(dot);
  line.appendChild(activityRow(message));
  return line;
}

/// `live` is true while we are still waiting for the robot's reply and this is
/// the newest block on screen: the run stays open and follows its own tail.
export function renderActivityGroup(entries, live) {
  const key = activityGroupKey(entries);
  const stored = state.expandedActivities.get(key);
  const open = stored === undefined ? live : stored;
  const hasError = entries.some(isFailureActivityEntry);
  const group = document.createElement("section");
  group.className = `activity-group${live ? " live" : ""}${open ? " open" : ""}${hasError ? " has-error" : ""}`;

  const summary = document.createElement("button");
  summary.type = "button";
  summary.className = "activity-summary";
  summary.setAttribute("aria-expanded", String(open));
  summary.title = t(open ? "Collapse activity" : "Expand activity");

  const dot = document.createElement("span");
  dot.className = "activity-dot";
  const count = document.createElement("span");
  count.className = "activity-count";
  count.textContent = live
    ? t("{count} steps in progress", { count: entries.length })
    : t("{count} execution steps", { count: entries.length });
  const preview = document.createElement("span");
  preview.className = "activity-preview";
  preview.textContent = messageText(entries[entries.length - 1]);
  const chevron = document.createElement("span");
  chevron.className = "activity-chevron";
  chevron.setAttribute("aria-hidden", "true");
  chevron.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`;
  summary.append(dot, count, preview, chevron);

  const accordion = document.createElement("div");
  accordion.className = "activity-accordion";
  const body = document.createElement("div");
  body.className = "activity-body";
  body.setAttribute("aria-hidden", String(!open));
  entries.forEach((entry) => body.appendChild(activityRow(entry)));
  accordion.appendChild(body);

  summary.addEventListener("click", () => {
    const next = summary.getAttribute("aria-expanded") !== "true";
    state.expandedActivities.set(key, next);
    summary.setAttribute("aria-expanded", String(next));
    summary.title = t(next ? "Collapse activity" : "Expand activity");
    group.classList.toggle("open", next);
    body.setAttribute("aria-hidden", String(!next));
    if (next) body.scrollTop = body.scrollHeight;
  });

  group.append(summary, accordion);
  return group;
}

export function renderActivityRun(entries, live) {
  return entries.length === 1
    ? renderActivityLine(entries[0], live)
    : renderActivityGroup(entries, live);
}

export function renderMessageElement(message) {
  if (message.role === "status" && message.statusKind === "milestone") {
    const divider = document.createElement("div");
    divider.className = "status-divider";
    divider.textContent = messageText(message);
    return divider;
  }
  const el = document.createElement("div");
  el.className = `message ${message.role}`;
  el.dataset.messageId = message.id;
  // Legacy status rows carried meta="status"; the label is noise and the role
  // is already obvious from the styling. Agent messages show their identity
  // in .assistant-header (single logo + "Robonix") so omit .meta to avoid duplication.
  if (message.meta && message.role !== "status" && message.role !== "agent") {
    const meta = document.createElement("span");
    meta.className = "meta";
    // Stored rows keep the translated label, so a wording change only reaches
    // new messages. Reverse-map known values back through the i18n table.
    meta.textContent = window.RobonixI18N?.translateStored?.(message.meta) || message.meta;
    el.appendChild(meta);
  }
  if (message.role === "agent") {
    const isStreaming = message.id === state.activeAgentId;
    if (isStreaming) el.classList.add("is-streaming");
    const header = document.createElement("div");
    header.className = "assistant-header";
    const avatar = document.createElement("div");
    avatar.className = "assistant-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.innerHTML = robonixMarkSvg(16, 16);
    const name = document.createElement("span");
    name.className = "assistant-name";
    name.textContent = "Robonix";
    header.append(avatar, name);
    if (isStreaming) {
      const streamingPill = document.createElement("span");
      streamingPill.className = "assistant-streaming-pill";
      streamingPill.textContent = t("Responding…");
      header.appendChild(streamingPill);
    }
    const clock = formatClockTime(message.at);
    if (clock) {
      const time = document.createElement("span");
      time.className = "assistant-time";
      time.textContent = clock;
      header.appendChild(time);
    }
    el.appendChild(header);

    const body = document.createElement("div");
    body.className = "agent-markdown-body";
    appendAgentMarkdown(body, message);
    el.appendChild(body);
  } else if (message.role === "error") {
    const row = document.createElement("div");
    row.className = "error-row";

    const dot = document.createElement("span");
    dot.className = "error-dot";
    dot.setAttribute("aria-hidden", "true");
    row.appendChild(dot);

    const summary = document.createElement("span");
    summary.className = "error-summary";
    summary.textContent = messageText(message);
    row.appendChild(summary);

    const hasDetail = Boolean(message.errorDetail || message.errorCode);
    let detailPanel = null;
    if (hasDetail) {
      const actions = document.createElement("span");
      actions.className = "error-inline-actions";
      const detailOpen = expandedErrorDetails.has(message.id);
      detailPanel = document.createElement("div");
      detailPanel.className = "error-detail-panel";
      detailPanel.hidden = !detailOpen;
      const pre = document.createElement("pre");
      pre.className = "error-detail-pre";
      pre.textContent = message.errorDetail || message.errorCode;
      detailPanel.appendChild(pre);
      const infoBtn = document.createElement("button");
      infoBtn.type = "button";
      infoBtn.className = `error-icon-btn error-info-btn${detailOpen ? " active" : ""}`;
      const detailTitle = message.errorCode
        ? `${t("Technical details")} (${message.errorCode})`
        : t("Technical details");
      infoBtn.title = detailTitle;
      infoBtn.setAttribute("aria-label", detailTitle);
      infoBtn.setAttribute("aria-expanded", String(detailOpen));
      infoBtn.innerHTML = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg>`;
      infoBtn.addEventListener("click", () => {
        const next = detailPanel.hidden;
        if (next) expandedErrorDetails.add(message.id);
        else expandedErrorDetails.delete(message.id);
        detailPanel.hidden = !next;
        infoBtn.setAttribute("aria-expanded", String(next));
        infoBtn.classList.toggle("active", next);
      });
      actions.appendChild(infoBtn);
      row.appendChild(actions);
    }
    el.appendChild(row);
    if (["vlm_output_limit", "vlm_incomplete", "vlm_timeout", "vlm_http", "vlm_context_limit", "vlm_config"].includes(message.errorCategory || "")) {
      const quickBar = document.createElement("div");
      quickBar.className = "error-recovery-bar";
      if (["vlm_output_limit", "vlm_incomplete", "vlm_timeout"].includes(message.errorCategory || "") && state.lastUserPrompt) {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "error-recovery-btn";
        retryBtn.textContent = t("Turn off Thinking & Retry");
        retryBtn.addEventListener("click", () => quickTurnOffThinkingAndRetry());
        quickBar.appendChild(retryBtn);
      }
      const switchBtn = document.createElement("button");
      switchBtn.type = "button";
      switchBtn.className = "error-recovery-btn secondary";
      switchBtn.textContent = t("Switch Model");
      switchBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        openModelSwitcher();
      });
      quickBar.appendChild(switchBtn);
      el.appendChild(quickBar);
    }
    if (detailPanel) el.appendChild(detailPanel);
  } else {
    el.appendChild(document.createTextNode(message.text));
  }
  if (Array.isArray(message.attachments) && message.attachments.length) {
    const images = document.createElement("div");
    images.className = "message-images";
    message.attachments.forEach((item) => {
      const img = document.createElement("img");
      if (item.dataUrl) {
        img.src = item.dataUrl;
      } else if (item.blobKey) {
        // Restored from storage: the payload lives in IndexedDB.
        attachmentStore.get(item.blobKey).then((dataUrl) => {
          if (!dataUrl) return;
          item.dataUrl = dataUrl;
          storedBlobKeys.add(item.blobKey);
          img.src = dataUrl;
        }).catch(() => {});
      }
      img.alt = item.name || t("attachment");
      images.appendChild(img);
    });
    el.appendChild(images);
  }
  return el;
}

/// Elements renderMessages() put on screen last time, one per block, with the
/// key they were built from. A status burst used to tear down and rebuild the
/// whole transcript (markdown included) per event; now only blocks whose key
/// changed are rebuilt and the rest stay in place.
export let renderedMessageBlocks = [];

export function messageBlockKey(block, live) {
  const lang = window.RobonixI18N?.lang?.() || "";
  if (block.activity) {
    const entries = block.activity;
    const first = activityGroupKey(entries);
    const expanded = state.expandedActivities.get(first);
    return `a|${lang}|${live}|${expanded}|${entries.map((entry) => `${entry.id}:${entry.text}`).join(",")}`;
  }
  const message = block.message;
  const attachments = (message.attachments || []).map((item) => (item?.dataUrl ? "d" : "k")).join("");
  const detailOpen = message.role === "error" ? expandedErrorDetails.has(message.id) : false;
  const isStreaming = Boolean(message.role === "agent" && message.id === state.activeAgentId);
  return `m|${lang}|${message.id}|${message.role}|${message.statusKind || ""}|${message.meta || ""}|${message.errorCode || ""}|${Boolean(message.errorDetail)}|${detailOpen}|${isStreaming}|${attachments}|${String(message.text || "").length}|${message.text}`;
}

export function renderMessages() {
  pendingRenders.delete("messages");
  const root = $("messages");
  if (!root) return;
  // Only follow the tail when the reader is already there; status bursts must
  // not yank the view away from history the user is reading.
  const stick = root.scrollHeight - root.scrollTop - root.clientHeight < 80;

  const blocks = [];
  let run = [];
  const flushRun = () => {
    if (!run.length) return;
    blocks.push({ activity: run });
    run = [];
  };
  state.messages.forEach((message) => {
    if (isActivityMessage(message)) {
      run.push(message);
      return;
    }
    flushRun();
    blocks.push({ message });
  });
  flushRun();

  // Something else replaced the transcript's children (or this is the first
  // render): rebuild from scratch rather than diff against stale bookkeeping.
  const expected = renderedMessageBlocks.length || (root.firstChild ? -1 : 0);
  if (expected !== root.childElementCount || renderedMessageBlocks.some((item) => item.el.parentNode !== root)) {
    clear(root);
    renderedMessageBlocks = [];
  }
  if (state.messages.length === 0) {
    clear(root);
    renderedMessageBlocks = [];
    const empty = document.createElement("div");
    empty.className = "empty-chat-hero";
    const avatar = document.createElement("div");
    avatar.className = "empty-chat-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.innerHTML = robonixMarkSvg(34, 34);
    const title = document.createElement("h3");
    title.className = "empty-chat-title";
    title.textContent = "Robonix";
    empty.append(avatar, title);
    root.appendChild(empty);
    if (stick) root.scrollTop = root.scrollHeight;
    return;
  }

  const next = blocks.map((block, index) => {
    const live = Boolean(block.activity)
      && index === blocks.length - 1
      && !state.turnReplied
      && (state.busy || state.taskRunning);
    const key = messageBlockKey(block, live);
    const previous = renderedMessageBlocks[index];
    if (previous && previous.key === key) return previous;
    const el = block.activity
      ? renderActivityRun(block.activity, live)
      : renderMessageElement(block.message);
    if (previous) root.replaceChild(el, previous.el);
    else root.appendChild(el);
    if (live) {
      const body = el.querySelector(".activity-body");
      if (body && el.classList.contains("open")) body.scrollTop = body.scrollHeight;
    }
    return { key, el };
  });
  renderedMessageBlocks.slice(next.length).forEach((item) => item.el.remove());
  renderedMessageBlocks = next;

  if (stick) root.scrollTop = root.scrollHeight;
}

export function addTimeline(kind, text) {
  state.timeline.unshift({ kind, text, at: new Date().toLocaleTimeString() });
  state.timeline = state.timeline.slice(0, 80);
  scheduleRender("timeline");
  schedulePersist();
}

export function renderTimeline() {
  pendingRenders.delete("timeline");
  setTextAll("[data-event-summary]", String(state.timeline.length));
  const rows = state.timeline;
  document.querySelectorAll("[data-event-list]").forEach((root) => {
    clear(root);
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "event-empty";
      empty.textContent = t("No task events yet.");
      root.appendChild(empty);
      return;
    }
    rows.forEach((item) => {
      const row = document.createElement("div");
      row.className = "event-row";
      row.textContent = `[${item.at}] ${String(item.kind || t("event")).toUpperCase()} ${item.text || ""}`;
      root.appendChild(row);
    });
  });
}


export function setBusy(value) {
  const wasBusy = state.busy;
  state.busy = value;
  // Idle is the final "reply is over" signal for streams that end without a
  // final_text or a terminal task state.
  if (wasBusy && !value) {
    pruneTransientStatuses();
    if (!state.turnReplied || state.activeAgentId) {
      state.turnReplied = true;
      state.activeAgentId = null;
      renderMessages();
    }
  }
  maybe("composer")?.classList.toggle("steer-active", value);
  const input = maybe("taskInput");
  if (input) {
    input.placeholder = value
      ? t("Steer running task...")
      : t("Type a message or press F2 to speak...");
  }
  const sendBtn = maybe("sendButton");
  if (sendBtn) {
    sendBtn.classList.toggle("busy", value);
    sendBtn.classList.toggle("steer-mode", value);
    const sendIcon = sendBtn.querySelector(".send-icon");
    const steerIcon = sendBtn.querySelector(".steer-icon");
    if (sendIcon) sendIcon.style.display = value ? "none" : "";
    if (steerIcon) steerIcon.style.display = value ? "" : "none";
    setButtonLabel(sendBtn, value ? t("Steer") : t("Send"));
    sendBtn.title = value ? t("Send to the running task (Enter)") : t("Send task (Enter)");
    sendBtn.setAttribute("aria-label", value ? t("Steer") : t("Send"));
  }
  if (maybe("stopButton")) $("stopButton").hidden = !value;
  // Left enabled while busy on purpose: a disabled button swallows the click
  // and the "abort the running task first" guard never gets to explain
  // itself, which reads as the control being broken.
  if (maybe("newSessionAction")) $("newSessionAction").disabled = false;
  if (!value && !state.stopInFlight) resetStopState();
  maybe("voiceButton")?.classList.toggle("busy", value);
  document.querySelectorAll("[data-page-action='voice-start']").forEach((button) => {
    button.classList.toggle("busy", value);
    // Same button either way: it starts a recording. Whether that recording
    // opens a new task or adds to the running one is context, not a separate
    // control, so the label stays put and only the tooltip explains it.
    setButtonLabel(button, t("Start recording"));
  });
  // syncVoiceControls owns the tooltip and the hidden state for this button.
  syncVoiceControls();
}

export function beginStream(socket = null) {
  if (socket) state.interactionSockets.add(socket);
  state.activeStreams += 1;
  setBusy(true);
}

export function endStream(socket = null) {
  if (socket && !state.interactionSockets.delete(socket)) return;
  state.activeStreams = Math.max(0, state.activeStreams - 1);
  setBusy(state.activeStreams > 0 || state.taskRunning);
}
