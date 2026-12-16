import { handleVoiceEvent, promptBridgeTakeover, stopActiveVoiceSession, syncVoiceControls } from "../audio/audio.js";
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

export async function sendTask() {
  const text = $("taskInput").value.trim();
  const attachments = state.attachments.slice();
  if (!text && attachments.length === 0) return;

  // A still-closing WebSocket or TTS tail is not an active Pilot turn. Only
  // mark input as steer while Pilot has task state that can actually accept it.
  const wasBusy = hasActiveTurn();
  state.activeVoiceMode = "voice";
  // A fresh instruction opens a new turn: activity starts unfolded again even
  // when this message steers a task that is already running.
  state.turnReplied = false;
  state.lastTaskStatusKey = "";
  const display = text || attachments.map((item) => item.name).join(", ");
  addMessage("user", display, wasBusy ? t("added to running task") : (attachments.length ? t("{count} image", { count: attachments.length }) : ""), attachments);
  addStatusLine(
    wasBusy ? t("Sent to the running task; waiting for Pilot to react.") : t("Submitted task; waiting for Pilot stream."),
    "activity",
    wasBusy ? "Sent to the running task; waiting for Pilot to react." : "Submitted task; waiting for Pilot stream.",
  );
  addTimeline("task", wasBusy ? t("added: {text}", { text: display }) : t("task: {text}", { text: display }));
  persistCurrentConversation(display);
  $("taskInput").value = "";
  autoGrowInput();
  state.attachments = [];
  renderAttachments();

  const socket = new WebSocket(wsUrl("/ws/task"));
  beginStream(socket);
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
    endStream(socket);
    settleTurnAfterStream(socket);
  });
}

/// A SubmitTask stream ends when its turn is over. The terminal status event
/// normally clears these pointers, but a dropped frame (proxy restart, older
/// Pilot) left `activeTurnId`/`taskRunning` set forever, so every later
/// instruction was labelled as a steer into a turn that had already ended.
export function settleTurnAfterStream(socket) {
  if (state.activeStreams > 0) return;
  if (!socket.robonixDone && snapshotHasActiveTasks(state.taskState)) return;
  if (!state.activeTurnId && !state.taskRunning) return;
  state.activeTurnId = "";
  state.activePilotSessionId = "";
  state.taskRunning = false;
  state.turnReplied = true;
  setBusy(false);
  scheduleRender("messages");
}

export function stopCurrentTask() {
  if (!state.busy || state.stopInFlight) return;
  state.stopInFlight = true;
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
  socket.onopen = () => socket.send(JSON.stringify({
    settings: interactionSettings(true),
  }));
  wireStream(socket, () => (socket.robonixDone ? completeStopState() : resetStopState()));
  socket.addEventListener("message", (event) => {
    const payload = JSON.parse(event.data);
    if (payload.type === "error") resetStopState();
  });
  socket.addEventListener("error", resetStopState);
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
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
  });
  setBusy(false);
  refreshActivePlans();
  renderPlan();
  persistCurrentConversation();
}


export function wireStream(socket, done, voiceSocket = null) {
  socket.onmessage = (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch (err) {
      console.warn("robonix: malformed websocket payload", err);
      return;
    }
    if (payload.type === "pilot_event") handlePilotEvent(payload.event);
    if (payload.type === "voice_event") handleVoiceEvent(payload.event, voiceSocket);
    if (payload.type === "accepted") {
      addTimeline("status", t("Connected; waiting for Robonix events."));
      // One connection milestone per page session; every task/voice/abort
      // stream re-sends "accepted" and used to flood the transcript.
      if (!state.connectionAnnounced) {
        state.connectionAnnounced = true;
        addStatusLine(t("Connected; waiting for Robonix events."), "milestone", "Connected; waiting for Robonix events.");
      }
    }
    if (payload.type === "bridge_busy") {
      addStatusLine(t("The audio bridge is in use by another client."), "activity", "The audio bridge is in use by another client.");
      promptBridgeTakeover(payload.providerId, () => addStatusLine(
        t("Audio bridge taken over. Start voice input again."),
        "activity",
        "Audio bridge taken over. Start voice input again.",
      ));
    }
    if (payload.type === "status") addTimeline("status", payload.message || t("status"));
    if (payload.type === "finish_requested") {
      addTimeline(payload.ok ? "voice" : "error", payload.detail || (payload.ok ? t("recording stop requested") : t("could not stop recording")));
      // A rejected request leaves the turn recording, so hand the control back
      // rather than stranding the user with a dead "Stopping" button.
      if (!payload.ok) {
        state.finishInFlight = false;
        syncVoiceControls();
      }
    }
    if (payload.type === "error") addMessage("error", payload.error);
    if (payload.type === "done") {
      socket.robonixDone = true;
      socket.close();
    }
  };
  socket.onerror = () => addMessage("error", t("stream failed"));
  socket.onclose = done;
}

export function handlePilotEvent(event) {
  if (event.kind === "text_chunk" && event.textChunk) {
    appendAgent(event.textChunk);
  } else if (event.kind === "final_text" && event.finalText) {
    finalizeAgent(t(event.finalText));
  } else if (event.kind === "plan" && event.plan) {
    state.plan = event.plan;
    upsertPlanRecord(event.plan);
    announcePlan(event.plan);
    addTimeline("plan", t("live round {round}: {count} call(s)", { round: event.plan.round, count: planCalls(event.plan).length }));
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
    addTimeline(event.batchResult.anyFailed ? "error" : "result", t("round {round} result", { round: event.batchResult.round }));
    scheduleRender("plan");
    schedulePersist();
  } else if (event.kind === "node_state" && event.nodeState) {
    state.nodeStates[String(event.nodeState.nodeIndex)] = event.nodeState;
    updatePlanRecordResult(event.nodeState.planId, (record) => {
      saveNodeResult(record, event.nodeState);
    });
    addTimeline(event.nodeState.state === "FAILED" ? "error" : "status", `${event.nodeState.opId || t("node {index}", { index: event.nodeState.nodeIndex })} ${t(event.nodeState.state)}`);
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
    state.taskRunning = snapshotHasActiveTasks(event.taskState);
    if (state.taskRunning) {
      state.activePilotSessionId = String(event.sessionId || state.activePilotSessionId || "");
    }
    setBusy(state.activeStreams > 0 || state.taskRunning);
    addTimeline("status", t(event.taskState.status || event.taskState.goal || "task update"));
    const taskKey = `${taskStatus}|${String(event.taskState.goal || "")}`;
    const taskChanged = taskKey !== state.lastTaskStatusKey;
    if (taskChanged) state.lastTaskStatusKey = taskKey;
    // A finished task can arrive without a final reply; fold the activity run
    // instead of leaving it stuck open until the socket closes.
    if (!state.taskRunning && TASK_TERMINAL.includes(taskStatus)) {
      state.turnReplied = true;
    }
    if (taskChanged) {
      const taskText = event.taskState.status || event.taskState.goal || "Task state updated.";
      addStatusLine(t(taskText), "activity", taskText);
    }
    // Dedupe can swallow the line above; the fold still has to happen.
    if (state.turnReplied) scheduleRender("messages");
    scheduleRender("plan");
    schedulePersist();
  } else if (event.kind === "status" && event.status) {
    const turnMatch = String(event.status.message || "").match(/^turn_id=(.+)$/);
    if (turnMatch) {
      state.activeTurnId = turnMatch[1];
      state.activePilotSessionId = String(event.status.sessionId || event.sessionId || "");
      // A new turn is waiting for its answer again.
      state.turnReplied = false;
      state.lastTaskStatusKey = "";
      return;
    }
    if ([1, 2].includes(Number(event.status.state))) {
      state.activeTurnId = "";
      state.activePilotSessionId = "";
      state.taskRunning = false;
      // The turn is over even if the socket lingers for TTS: fold the run.
      state.turnReplied = true;
      setBusy(state.activeStreams > 0);
      // Completed/Failed usually arrive without a message. Without this line
      // the activity group kept previewing the last "in_progress" status and
      // looked like it was still running after the answer.
      if (!event.status.message) {
        const doneKey = Number(event.status.state) === 1 ? "done" : "failed";
        addStatusLine(t(doneKey), "activity", doneKey);
      }
    }
    addTimeline(
      "status",
      event.status.message ? t(event.status.message) : t("state {state}", { state: event.status.state }),
    );
    if (event.status.message) {
      addStatusLine(t(event.status.message), "activity", event.status.message);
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

/// Ambient narration. `kind` is "activity" for the folded activity group and
/// "milestone" for lifecycle notices (new session, abort) that deserve their
/// own centered divider.
export function addStatusLine(text, kind = "activity", i18nKey = "", i18nParams = null) {
  const clean = String(text || "").trim();
  if (!clean) return null;
  const now = Date.now();
  const last = state.messages[state.messages.length - 1];
  if (last?.role === "status" && last.text === clean && now - (last.at || 0) < 5000) {
    return last.id;
  }
  return addMessage("status", clean, "", [], {
    statusKind: kind,
    ...(i18nKey ? { i18nKey, i18nParams } : {}),
  });
}

export function announcePlan(plan) {
  const round = Number(plan?.round ?? 0);
  if (!round) return;
  const last = state.messages[state.messages.length - 1];
  if (last?.role === "status" && last.planRound === round) return;
  const calls = planCalls(plan);
  const names = calls.map((node) => capabilityLabel(node)).filter(Boolean);
  const preview = names.slice(0, 3).join(", ");
  const suffix = names.length > 3
    ? ` ${t("and {count} more", { count: names.length - 3 })}`
    : "";
  const i18nKey = names.length ? "Calling {names}" : "RTDL plan round {round}";
  const i18nParams = names.length ? { names: `${preview}${suffix}` } : { round };
  addMessage(
    "status",
    t(i18nKey, i18nParams),
    "",
    [],
    { statusKind: "plan", planRound: round, planNames: names, i18nKey, i18nParams },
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
    return;
  }
  // Covers replies that arrive as one final_text with no streamed chunks.
  state.turnReplied = true;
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
  const msg = targetId
    ? state.messages.find((item) => item.id === targetId)
    : null;
  if (msg) {
    const current = msg.text || "";
    msg.text = mergeFinalText(current, text);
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
  const kind = message.statusKind || (message.planRound ? "plan" : "activity");
  return kind !== "milestone";
}

export function activityTime(message) {
  return message.at ? new Date(message.at).toLocaleTimeString() : "";
}

export function activityLink(message) {
  if (!message.planRound) return null;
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
    if (!message.planNames.length) {
      return t("RTDL plan round {round}", { round: message.planRound });
    }
    const preview = message.planNames.slice(0, 3).join(", ");
    const suffix = message.planNames.length > 3
      ? ` ${t("and {count} more", { count: message.planNames.length - 3 })}`
      : "";
    return t("Calling {names}", { names: `${preview}${suffix}` });
  }
  if (message.i18nKey) return t(message.i18nKey, message.i18nParams || undefined);
  // Rows persisted before i18nKey existed only carry text, which may be the
  // English key or an already translated Chinese value.
  if (message.role === "status") return window.RobonixI18N?.translateStored?.(message.text) || message.text || "";
  return message.text || "";
}

export function activityRow(message) {
  const row = document.createElement("div");
  row.className = "activity-row";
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

/// One lone status is already a single line, so it does not earn a disclosure
/// control; the group header only appears once there is something to fold.
export function renderActivityLine(message, live) {
  const line = document.createElement("div");
  line.className = `activity-line${live ? " live" : ""}`;
  const dot = document.createElement("span");
  dot.className = "activity-dot";
  line.appendChild(dot);
  line.appendChild(activityRow(message));
  return line;
}

/// `live` is true while we are still waiting for the robot's reply and this is
/// the newest block on screen: the run stays open and follows its own tail.
export function renderActivityGroup(entries, live) {
  const key = entries[0].id;
  const stored = state.expandedActivities.get(key);
  const open = stored === undefined ? live : stored;
  const group = document.createElement("section");
  group.className = `activity-group${live ? " live" : ""}${open ? " open" : ""}`;

  const summary = document.createElement("button");
  summary.type = "button";
  summary.className = "activity-summary";
  summary.setAttribute("aria-expanded", String(open));
  summary.title = t(open ? "Collapse activity" : "Expand activity");

  const dot = document.createElement("span");
  dot.className = "activity-dot";
  const count = document.createElement("span");
  count.className = "activity-count";
  count.textContent = t("{count} activity events", { count: entries.length });
  const preview = document.createElement("span");
  preview.className = "activity-preview";
  preview.textContent = messageText(entries[entries.length - 1]);
  const chevron = document.createElement("span");
  chevron.className = "activity-chevron";
  chevron.setAttribute("aria-hidden", "true");
  chevron.textContent = "▾";
  summary.append(dot, count, preview, chevron);

  const body = document.createElement("div");
  body.className = "activity-body";
  body.hidden = !open;
  entries.forEach((entry) => body.appendChild(activityRow(entry)));

  summary.addEventListener("click", () => {
    const next = summary.getAttribute("aria-expanded") !== "true";
    state.expandedActivities.set(key, next);
    summary.setAttribute("aria-expanded", String(next));
    summary.title = t(next ? "Collapse activity" : "Expand activity");
    group.classList.toggle("open", next);
    body.hidden = !next;
    if (next) body.scrollTop = body.scrollHeight;
  });

  group.append(summary, body);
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
    el.appendChild(header);

    const body = document.createElement("div");
    body.className = "agent-markdown-body";
    appendAgentMarkdown(body, message);
    el.appendChild(body);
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
    const first = entries[0].id;
    const expanded = state.expandedActivities.get(first);
    return `a|${lang}|${live}|${expanded}|${entries.map((entry) => entry.id).join(",")}`;
  }
  const message = block.message;
  const attachments = (message.attachments || []).map((item) => (item?.dataUrl ? "d" : "k")).join("");
  return `m|${lang}|${message.id}|${message.role}|${message.statusKind || ""}|${message.meta || ""}|${attachments}|${String(message.text || "").length}|${message.text}`;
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
    empty.innerHTML = `
      <div class="empty-chat-avatar" aria-hidden="true">
        ${robonixMarkSvg(34, 34)}
      </div>
      <h3 class="empty-chat-title">Robonix</h3>
    `;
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
      if (body && !body.hidden) body.scrollTop = body.scrollHeight;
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
  if (wasBusy && !value && !state.turnReplied) {
    state.turnReplied = true;
    renderMessages();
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
  if (!value) resetStopState();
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
  if (socket) state.interactionSockets.delete(socket);
  state.activeStreams = Math.max(0, state.activeStreams - 1);
  setBusy(state.activeStreams > 0 || state.taskRunning);
}
