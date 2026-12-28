import { addStatusLine, addTimeline, autoGrowInput, clearTurnState, renderMessages, renderTimeline } from "./messages.js";
import { renderPlan, treeViewStates } from "./rtdl.js";
import { $, clear, formatConversationTime, maybe, t } from "../core/dom.js";
import { activatePage, syncNewChatNavState } from "../core/router.js";
import { collectSettings } from "../core/settings.js";
import { CONVERSATION_INDEX_KEY, CONVERSATION_KEY_PREFIX, LEGACY_CONVERSATIONS_KEY, MAX_CONVERSATIONS, getSessionId, pendingRenders, state } from "../core/state.js";

/// Conversation objects whose current contents are already on disk. Saving
/// builds a fresh object for the chat on screen, so identity is the dirty bit;
/// code that edits a stored conversation in place must call markConversationDirty.
export const savedConversations = new WeakSet();

export function markConversationDirty(conversation) {
  if (conversation) savedConversations.delete(conversation);
}

/// Image attachments are base64 data URLs; a few screenshots used to push the
/// conversation history past the ~5MB localStorage quota. Their payloads go to
/// IndexedDB instead and the persisted message keeps only `blobKey`. Without
/// IndexedDB (or when a write fails) the old behaviour applies: the data URL
/// stays inline and is stripped only when the quota is hit.
export const attachmentStore = (() => {
  let dbPromise = null;
  let available = typeof indexedDB !== "undefined";
  const open = () => {
    if (!available) return Promise.reject(new Error("indexedDB unavailable"));
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const request = indexedDB.open("robonix-attachments", 1);
        request.onupgradeneeded = () => request.result.createObjectStore("blobs");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }).catch((error) => {
        available = false;
        throw error;
      });
    }
    return dbPromise;
  };
  const run = (mode, body) => open().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction("blobs", mode);
    const result = body(tx.objectStore("blobs"));
    tx.oncomplete = () => resolve(result?.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
  return {
    get available() { return available; },
    put: (key, value) => run("readwrite", (store) => store.put(packBase64(value), key)),
    get: (key) => run("readonly", (store) => store.get(key)).then(unpackBase64),
    // Keys are `<conversationId>/<messageId>/<n>`; "￿" closes the range.
    deletePrefix: (prefix) => run("readwrite", (store) => store.delete(IDBKeyRange.bound(prefix, `${prefix}￿`))),
    clear: () => run("readwrite", (store) => store.clear()),
  };
})();

/// The stored strings are mostly base64 (an attachment's data URL, a camera
/// frame inside a tool output). The longest base64 run is kept as a Blob, a
/// third smaller, and get() rebuilds the exact original string. Only canonical
/// base64 is packed so the round trip is lossless; anything else is stored as
/// given, and records written before this are plain strings.
export const PACK_MIN_BASE64 = 4096;

export function packBase64(text) {
  if (typeof text !== "string" || text.length < PACK_MIN_BASE64) return text;
  const match = /[A-Za-z0-9+/]{4096,}={0,2}/.exec(text);
  if (!match || match[0].length % 4) return text;
  const b64 = match[0];
  let binary;
  try {
    binary = atob(b64);
  } catch {
    return text;
  }
  if (btoa(binary) !== b64) return text;
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return {
    packed: 1,
    head: text.slice(0, match.index),
    tail: text.slice(match.index + b64.length),
    blob: new Blob([bytes]),
  };
}

export function unpackBase64(value) {
  if (!value || typeof value !== "object" || value.packed !== 1) return value;
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      resolve(value.head + url.slice(url.indexOf(",") + 1) + value.tail);
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(value.blob);
  });
}


export function truncateTitle(text, maxChars = 24) {
  if (!text) return "";
  const clean = String(text)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!clean) return "";
  const chars = Array.from(clean);
  if (chars.length > maxChars) {
    return chars.slice(0, maxChars).join("") + "…";
  }
  return clean;
}

export function hasConversationContent(conversation = null) {
  const target = conversation || state;
  if (!target) return false;
  if (target.customTitle && target.title) return true;
  const msgs = target.messages || [];
  const hasUserMsg = msgs.some((m) => m.role === "user" && String(m.text || "").trim());
  if (hasUserMsg) return true;
  if (target.plan || (target.planRecords && target.planRecords.length > 0)) return true;
  return false;
}

export function storageScopeForAccount(account = state.account) {
  if (!account?.keystoneEnabled) return "";
  if (!account.authenticated || !account.user?.userId) return null;
  const atlas = encodeURIComponent(String(account.atlasEndpoint || "").trim());
  const userId = encodeURIComponent(String(account.user.userId).trim());
  return `u:${atlas}:${userId}`;
}

export function conversationStorageKeys(account = state.account) {
  const scope = storageScopeForAccount(account);
  if (scope === null) return null;
  if (!scope) {
    return {
      scope: "",
      indexKey: CONVERSATION_INDEX_KEY,
      itemPrefix: CONVERSATION_KEY_PREFIX,
      lastSessionKey: "robonix.lastSessionId",
      useLegacy: true,
    };
  }
  return {
    scope,
    indexKey: `${CONVERSATION_INDEX_KEY}.${scope}`,
    itemPrefix: `${CONVERSATION_KEY_PREFIX}${scope}.`,
    lastSessionKey: `robonix.lastSessionId.${scope}`,
    useLegacy: false,
  };
}

export function loadConversations(account = state.account) {
  const keys = conversationStorageKeys(account);
  if (!keys) return [];
  if (!keys.useLegacy) return loadIndexedConversations(account);
  const legacy = localStorage.getItem(LEGACY_CONVERSATIONS_KEY);
  if (legacy === null) return loadIndexedConversations(account);
  try {
    const raw = JSON.parse(legacy);
    if (Array.isArray(raw)) {
      return raw.filter((c) => hasConversationContent(c));
    }
  } catch (_) {
    // Fall through to one-time migration from the old prompt-only history.
  }
  try {
    const oldHistory = JSON.parse(localStorage.getItem("robonix.history") || "[]");
    if (!Array.isArray(oldHistory)) return [];
    return oldHistory
      .slice(0, 18)
      .filter((item) => item.text && item.text.trim())
      .map((item) => ({
        id: getSessionId(),
        title: truncateTitle(item.text, 24) || t("Untitled chat"),
        customTitle: false,
        updatedAt: item.at || Date.now(),
        messages: [{ id: getSessionId(), role: "user", text: item.text, meta: "" }],
        timeline: [],
        plan: null,
        batches: [],
        nodeStates: {},
      }));
  } catch (_) {
    return [];
  }
}

export function readConversationIndex(account = state.account) {
  const keys = conversationStorageKeys(account);
  if (!keys) return [];
  try {
    const ids = JSON.parse(localStorage.getItem(keys.indexKey) || "[]");
    return Array.isArray(ids) ? ids.filter((id) => typeof id === "string") : [];
  } catch (_) {
    return [];
  }
}

export function loadIndexedConversations(account = state.account) {
  const keys = conversationStorageKeys(account);
  if (!keys) return [];
  const conversations = [];
  readConversationIndex(account).forEach((id) => {
    try {
      const conversation = JSON.parse(localStorage.getItem(keys.itemPrefix + id) || "null");
      if (!conversation || typeof conversation !== "object") return;
      savedConversations.add(conversation);
      conversations.push(conversation);
    } catch (_) {
      // One unreadable chat must not take the rest of the sidebar with it.
    }
  });
  return conversations.filter((c) => hasConversationContent(c));
}

/// Move one conversation's image payloads out of the JSON that goes to
/// localStorage. The in-memory attachment keeps its data URL (it is on screen)
/// and gains a `blobKey`; the stored copy keeps only the key. A failed write
/// drops the key again so the next save falls back to inlining the image.
export const storedBlobKeys = new Set();
export const pendingBlobKeys = new Set();
export const failedBlobKeys = new Set();

// Persistence replaces conversation snapshots. Invalidate the current history
// entry by id, not the snapshot captured when the asynchronous write started.
export function payloadWriteSettled(conversation) {
  const current = state.history.find((item) => item.id === conversation.id);
  if (!current) return;
  markConversationDirty(current);
  schedulePersist();
}

export function conversationForStorage(conversation, stripPayloads) {
  const messages = (conversation.messages || [])
    .filter((message) => !message?.transient)
    .map((message, messageIndex) => {
    if (message?.role === "error") {
      const { errorDetail, ...summary } = message;
      return summary;
    }
    if (!message?.attachments?.length) return message;
    const attachments = message.attachments.map((item, itemIndex) => {
      if (!item || typeof item !== "object") return item;
      const key = item.blobKey || `${conversation.id}/${message.id || messageIndex}/${itemIndex}`;
      if (item.dataUrl && attachmentStore.available && !failedBlobKeys.has(key)
          && !storedBlobKeys.has(key) && !pendingBlobKeys.has(key)) {
        pendingBlobKeys.add(key);
        attachmentStore.put(key, item.dataUrl).then(() => {
          storedBlobKeys.add(key);
          item.blobKey = key;
        }).catch(() => {
          failedBlobKeys.add(key);
          if (item.blobKey === key) delete item.blobKey;
        }).finally(() => {
          pendingBlobKeys.delete(key);
          payloadWriteSettled(conversation);
        });
      }
      if (!item.dataUrl) return item;
      // A pending transaction is not a durable copy, including during unload.
      if (storedBlobKeys.has(key)) {
        const { dataUrl, ...meta } = item;
        return { ...meta, blobKey: key };
      }
      const { blobKey, ...inline } = item;
      if (!stripPayloads) return inline;
      const { dataUrl, ...meta } = inline;
      return meta;
    });
    return { ...message, attachments };
  });
  const results = (list) => (Array.isArray(list) ? list.map((r) => resultForStorage(conversation, r, stripPayloads)) : list);
  const nodeStates = (map) => {
    if (!map || typeof map !== "object") return map;
    const out = {};
    Object.entries(map).forEach(([key, r]) => { out[key] = resultForStorage(conversation, r, stripPayloads); });
    return out;
  };
  const batches = (list) => (Array.isArray(list)
    ? list.map((b) => (b && Array.isArray(b.results) ? { ...b, results: results(b.results) } : b))
    : list);
  const planRecords = Array.isArray(conversation.planRecords)
    ? conversation.planRecords.map((record) => (record && typeof record === "object"
      ? { ...record, nodeStates: nodeStates(record.nodeStates), batches: batches(record.batches) }
      : record))
    : conversation.planRecords;
  return {
    ...conversation,
    messages,
    planRecords,
    nodeStates: nodeStates(conversation.nodeStates),
    batches: batches(conversation.batches),
  };
}

/// Tool outputs (a camera frame comes back as a ~60KB string) are the other
/// bulk: the same result is referenced from the live nodeStates, the live
/// batches and the plan record's copies of both, so one call was written to
/// localStorage four times. The payload goes to IndexedDB once per call and the
/// stored leafResult keeps `outputRef`; the detail view loads it on demand
/// (see leafResultForDisplay). Same fallbacks as attachments: inline without
/// IndexedDB or after a failed write, dropped only when the quota is hit.
export const LARGE_OUTPUT_CHARS = 4096;
export const storedOutputKeys = new Set();
export const pendingOutputKeys = new Set();
export const failedOutputKeys = new Set();

export function outputKeyFor(conversation, result) {
  const leaf = result.leafResult;
  const id = leaf.callId || `${result.planId || "plan"}:${result.nodeIndex ?? "node"}`;
  return `${conversation.id}/out/${id}`;
}

export function resultForStorage(conversation, result, stripPayloads) {
  const leaf = result?.leafResult;
  if (!leaf || typeof leaf !== "object") return result;
  const output = leaf.output;
  if (typeof output !== "string" || output.length <= LARGE_OUTPUT_CHARS) {
    // Restored and not opened since: the ref is all there is to keep.
    return result;
  }
  const key = leaf.outputRef || outputKeyFor(conversation, result);
  if (attachmentStore.available && !failedOutputKeys.has(key)) {
    if (!storedOutputKeys.has(key) && !pendingOutputKeys.has(key)) {
      pendingOutputKeys.add(key);
      attachmentStore.put(key, output).then(() => {
        storedOutputKeys.add(key);
      }).catch(() => {
        failedOutputKeys.add(key);
      }).finally(() => {
        pendingOutputKeys.delete(key);
        payloadWriteSettled(conversation);
      });
    }
    if (storedOutputKeys.has(key)) {
      const { output: _omit, ...meta } = leaf;
      return { ...result, leafResult: { ...meta, outputRef: key, outputChars: output.length } };
    }
  }
  if (!stripPayloads) return result;
  const { output: _omit, ...meta } = leaf;
  return { ...result, leafResult: { ...meta, outputOmitted: true, outputChars: output.length } };
}

/// The leafResult to show in a detail pane. A restored result carries only
/// `outputRef`; fetch it once, keep it on the object, and redraw whichever
/// pane is still showing that node.

export function saveConversations(account = state.account) {
  const keys = conversationStorageKeys(account);
  if (!keys) return;
  const trySet = (key, value) => {
    try {
      localStorage.setItem(key, value);
      return true;
    } catch (error) {
      if (error?.name !== "QuotaExceededError") throw error;
      return false;
    }
  };

  const previousIds = readConversationIndex(account);
  const indexed = new Set(previousIds);
  const legacyPresent = keys.useLegacy && localStorage.getItem(LEGACY_CONVERSATIONS_KEY) !== null;
  const pendingIds = new Set();
  const overwritten = new Map();
  const write = (conversations, { strip = false, all = false } = {}) => {
    // Strip indexed chats first: shrinking their existing records can free
    // space for a new chat without deleting anything the old index needs.
    const ordered = strip
      ? [...conversations].sort((a, b) => Number(indexed.has(b.id)) - Number(indexed.has(a.id)))
      : conversations;
    for (const conversation of ordered) {
      if (!all && savedConversations.has(conversation)) continue;
      const key = keys.itemPrefix + conversation.id;
      const payload = JSON.stringify(conversationForStorage(conversation, strip));
      if (indexed.has(conversation.id) && !overwritten.has(key)) {
        overwritten.set(key, localStorage.getItem(key));
      }
      if (!trySet(key, payload)) return false;
      if (!indexed.has(conversation.id)) pendingIds.add(conversation.id);
      savedConversations.add(conversation);
    }
    return trySet(keys.indexKey, JSON.stringify(conversations.map((c) => c.id)));
  };
  const forgetDropped = (keptIds) => {
    const kept = new Set(keptIds);
    for (const id of new Set([...previousIds, ...pendingIds])) {
      if (kept.has(id)) continue;
      localStorage.removeItem(keys.itemPrefix + id);
      if (indexed.has(id)) attachmentStore.deletePrefix(`${id}/`).catch(() => {});
    }
  };
  const commit = (conversations) => {
    forgetDropped(conversations.map((c) => c.id));
    if (legacyPresent) localStorage.removeItem(LEGACY_CONVERSATIONS_KEY);
  };

  let candidates = state.history.slice(0, MAX_CONVERSATIONS);
  // The legacy blob remains the recovery copy until every chat has been
  // written and the new index has committed. It wins on reload until then.
  if (legacyPresent) candidates.forEach(markConversationDirty);
  if (write(candidates)) {
    commit(candidates);
    return;
  }
  // Try smaller records before dropping any conversation. Never drop an
  // indexed chat (or one still in the legacy blob) merely to satisfy quota:
  // its old copy must remain reachable if a later write fails.
  while (candidates.length) {
    if (write(candidates, { strip: true, all: true })) {
      commit(candidates);
      return;
    }
    if (legacyPresent || candidates.length <= 1 || indexed.has(candidates.at(-1).id)) break;
    const dropped = candidates.pop();
    if (pendingIds.delete(dropped.id)) localStorage.removeItem(keys.itemPrefix + dropped.id);
  }
  // Remove unindexed writes before restoring indexed records. Undo growth
  // before undoing shrinkage, so the original records still fit the quota.
  pendingIds.forEach((id) => localStorage.removeItem(keys.itemPrefix + id));
  const changed = [...overwritten].filter(([key, original]) => localStorage.getItem(key) !== original);
  changed.sort(([a, oldA], [b, oldB]) =>
    ((localStorage.getItem(b)?.length || 0) - (oldB?.length || 0))
    - ((localStorage.getItem(a)?.length || 0) - (oldA?.length || 0)));
  for (const [key, original] of changed) {
    if (original === null) localStorage.removeItem(key);
    else localStorage.setItem(key, original);
  }
  state.history.forEach(markConversationDirty);
  if (keys.useLegacy) {
    // Replace the legacy key atomically, but never remove indexed recovery
    // copies to make room. A reload must remain safe even between operations.
    const fallback = state.history.slice(0, MAX_CONVERSATIONS);
    while (fallback.length) {
      const payload = JSON.stringify(fallback.map((item) => conversationForStorage(item, true)));
      if (trySet(LEGACY_CONVERSATIONS_KEY, payload)) {
        // The loader prefers the committed legacy copy, so cleanup is now safe.
        localStorage.removeItem(keys.indexKey);
        const kept = new Set(fallback.map((item) => item.id));
        previousIds.forEach((id) => {
          localStorage.removeItem(keys.itemPrefix + id);
          if (!kept.has(id)) attachmentStore.deletePrefix(`${id}/`).catch(() => {});
        });
        return;
      }
      fallback.pop();
    }
  }
  // Never addStatusLine() here: it appends a message, which persists, which
  // lands back in this function.
  console.warn("robonix: browser storage is full; conversation history was not saved");
}

/// Record which conversation is on screen so a reload can return to it.
/// Without this every refresh landed in a brand-new empty session and the
/// work looked lost, even though it was still in the sidebar.
export function rememberLastSession(sessionId, account = state.account) {
  const keys = conversationStorageKeys(account);
  if (!keys) return;
  if (sessionId) sessionStorage.setItem(keys.lastSessionKey, sessionId);
  else sessionStorage.removeItem(keys.lastSessionKey);
  localStorage.removeItem(keys.lastSessionKey);
}

/// Reopen the conversation that was last on screen. Only restores one whose
/// transcript actually survived, so a stale id cannot strand the user in an
/// empty session that no longer exists.
export function restoreLastSession(sessionId = "", account = state.account) {
  const keys = conversationStorageKeys(account);
  if (!keys) return false;
  const lastId = sessionId || sessionStorage.getItem(keys.lastSessionKey) || "";
  if (!lastId) return false;
  const conversation = state.history.find((item) => item.id === lastId);
  if (!conversation) return false;
  state.sessionId = conversation.id;
  state.sessionTitle = conversation.title || "";
  state.customTitle = Boolean(conversation.customTitle);
  state.messages = (conversation.messages || []).filter((item) => !item?.transient).map((item) => ({ ...item }));
  state.timeline = (conversation.timeline || []).map((item) => ({ ...item }));
  state.plan = conversation.plan || null;
  state.planRecords = conversation.planRecords || [];
  state.batches = conversation.batches || [];
  state.nodeStates = conversation.nodeStates || {};
  // Last known snapshot, not a live status: a fresh task_state event (from
  // the next message, or a turn that was still streaming) overwrites it.
  state.taskState = conversation.taskState || null;
  state.taskStateStale = Boolean(state.taskState);
  state.selectedTaskId = conversation.selectedTaskId || "";
  state.followLatestTask = conversation.followLatestTask !== false;
  return true;
}


export function forgetActiveTurn() {
  clearTurnState();
  state.activeTurnId = "";
  state.activePilotSessionId = "";
  state.taskState = null;
  state.taskStateStale = false;
  state.selectedTaskId = "";
  state.followLatestTask = true;
  state.pendingPlanResults.clear();
  state.lastExecutionByTask.clear();
  treeViewStates.clear();
  state.taskRunning = false;
  state.turnReplied = false;
  state.lastTaskStatusKey = "";
  state.expandedActivities.clear();
}

/// Pilot compacts a conversation's memory only when it receives an explicit
/// `session_end`; switching to another session id alone leaves the previous
/// conversation uncompacted. Fire and forget: the switch must not wait on it.
/// Only a session the user actually spoke in has Pilot memory to compact;
/// status lines alone (a fresh "new session" notice) do not count.
export function notifySessionEnd() {
  if (!state.messages.some((item) => item.role === "user")) return;
  const settings = collectSettings();
  if (!settings.sessionId) return;
  fetch("/api/session/end", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ settings }),
    keepalive: true,
  }).catch(() => {});
}

export function newSession() {
  if (state.busy) {
    if (state.activePage !== "chat") activatePage("chat");
    addStatusLine(t("Abort the running task before starting a new session."), "milestone", "Abort the running task before starting a new session.");
    return;
  }
  persistCurrentConversation();
  notifySessionEnd();
  state.sessionId = getSessionId();
  rememberLastSession(state.sessionId);
  forgetActiveTurn();
  state.sessionTitle = "";
  state.customTitle = false;
  state.messages = [];
  state.timeline = [];
  state.plan = null;
  state.planRecords = [];
  state.batches = [];
  state.nodeStates = {};
  state.activeAgentId = null;
  renderSessionChip();
  window.dispatchEvent(new CustomEvent('robonix:session-change', { detail: { sessionId: state.sessionId } }));
  // Pilot keys conversation history by session id, so a fresh id is what
  // actually drops the old turns from the next prompt.
  addTimeline("status", t("new session {id}", { id: state.sessionId.slice(0, 8) }));
  renderMessages();
  renderTimeline();
  renderPlan();
  renderHistory();
  if (state.activePage !== "chat") {
    activatePage("chat");
  }
}

export function currentConversationTitle() {
  return state.sessionTitle || truncateTitle(firstUserMessage(), 24) || t("Untitled chat");
}

export function renderSessionChip() {
  const title = state.sessionTitle || firstUserMessage() || t("What should Robonix do?");
  const display = maybe("sessionTitleDisplay");
  if (display) display.textContent = truncateTitle(title, 72);
}


export let persistTimer = 0;
export let persistDeadline = 0;
export const PERSIST_DELAY_MS = 400;
export const PERSIST_MAX_WAIT_MS = 2000;

export function schedulePersist() {
  const now = Date.now();
  if (!persistDeadline) persistDeadline = now + PERSIST_MAX_WAIT_MS;
  if (persistTimer) window.clearTimeout(persistTimer);
  persistTimer = window.setTimeout(flushPersist, Math.max(0, Math.min(PERSIST_DELAY_MS, persistDeadline - now)));
}

export function cancelPendingPersist() {
  if (persistTimer) window.clearTimeout(persistTimer);
  persistTimer = 0;
  persistDeadline = 0;
}

export function flushPersist() {
  if (!persistTimer && !persistDeadline) return;
  cancelPendingPersist();
  persistCurrentConversation();
}


export function uniqueConversationTitle(base, selfId) {
  const stem = String(base).replace(/\s*\(\d+\)$/, "").trim() || t("Untitled chat");
  const taken = new Set(
    state.history.filter((item) => item.id !== selfId).map((item) => item.title)
  );
  if (!taken.has(stem)) return stem;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${stem} (${suffix})`;
    if (!taken.has(candidate)) return candidate;
  }
}

export function persistCurrentConversation(titleHint = "", force = false) {
  // This write covers whatever a scheduled one would have saved.
  cancelPendingPersist();
  const hasContent = hasConversationContent(state);
  if (!hasContent && !force) return;
  const existingIndex = state.history.findIndex((item) => item.id === state.sessionId);
  const existing = existingIndex >= 0 ? state.history[existingIndex] : null;

  let baseTitle = "";
  if (state.customTitle && state.sessionTitle) {
    baseTitle = state.sessionTitle;
  } else {
    const firstPrompt = firstUserMessage();
    if (firstPrompt) {
      baseTitle = truncateTitle(firstPrompt, 24);
    } else if (titleHint) {
      baseTitle = truncateTitle(titleHint, 24);
    } else if (existing?.title) {
      baseTitle = existing.title;
    } else if (state.sessionTitle) {
      baseTitle = state.sessionTitle;
    } else {
      baseTitle = t("Untitled chat");
    }
  }

  const title = uniqueConversationTitle(baseTitle, state.sessionId);
  state.sessionTitle = title;
  renderSessionChip();

  const conversation = {
    id: state.sessionId,
    title,
    customTitle: Boolean(state.customTitle),
    updatedAt: Date.now(),
    messages: state.messages.map((item) => ({ ...item })),
    timeline: state.timeline.map((item) => ({ ...item })),
    plan: state.plan,
    planRecords: state.planRecords,
    batches: state.batches,
    nodeStates: state.nodeStates,
    taskState: state.taskState,
    selectedTaskId: state.selectedTaskId,
    followLatestTask: state.followLatestTask,
  };

  // Update in place. Hoisting the current conversation to the front on every
  // save re-sorted the sidebar just from visiting a chat, so rows moved out
  // from under the pointer mid-click. New conversations still go on top.
  if (existingIndex >= 0) state.history[existingIndex] = conversation;
  else state.history = [conversation, ...state.history].slice(0, MAX_CONVERSATIONS);
  saveConversations();
  renderHistory();
}

export let renderedHistorySignature = "";
export const SESSION_LIST_COLLAPSED_KEY = "robonix.session_list_collapsed";
export let sessionDialogAction = null;
export let sessionDialogReturnFocus = null;

export function toggleSessionList() {
  const section = maybe("sessionListSection");
  const toggle = maybe("sessionListToggle");
  const list = maybe("historyList");
  if (!section || !toggle || !list) return;
  const collapsed = !section.classList.contains("collapsed");
  section.classList.toggle("collapsed", collapsed);
  list.hidden = collapsed;
  toggle.setAttribute("aria-expanded", String(!collapsed));
  toggle.setAttribute("aria-label", t(collapsed ? "Expand session list" : "Collapse session list"));
  try {
    localStorage.setItem(SESSION_LIST_COLLAPSED_KEY, String(collapsed));
  } catch (_) {}
}

export function restoreSessionListState() {
  let collapsed = false;
  try {
    collapsed = localStorage.getItem(SESSION_LIST_COLLAPSED_KEY) === "true";
  } catch (_) {}
  const section = maybe("sessionListSection");
  if (!section) return;
  section.classList.toggle("collapsed", collapsed);
  if (maybe("historyList")) maybe("historyList").hidden = collapsed;
  maybe("sessionListToggle")?.setAttribute("aria-expanded", String(!collapsed));
  maybe("sessionListToggle")?.setAttribute("aria-label", t(collapsed ? "Expand session list" : "Collapse session list"));
}

export function renderHistory() {
  pendingRenders.delete("history");
  syncNewChatNavState();
  const root = $("historyList");
  if (!root) return;
  // Every save re-rendered the sidebar; with saves per event that rebuilt 30
  // rows (and their SVG icons) dozens of times a second for no visible change.
  const signature = JSON.stringify([
    window.RobonixI18N?.lang?.() || "",
    state.sessionId,
    state.history.map((item) => [item.id, item.title, formatConversationTime(item.updatedAt)]),
  ]);
  if (signature === renderedHistorySignature && root.childElementCount) return;
  renderedHistorySignature = signature;
  clear(root);
  if (!state.history.length) {
    const empty = document.createElement("div");
    empty.className = "history-empty";
    empty.textContent = t("No saved conversations yet.");
    root.appendChild(empty);
    return;
  }
  state.history.forEach((item) => {
    const row = document.createElement("div");
    row.className = `history-item${item.id === state.sessionId ? " active" : ""}`;

    const open = document.createElement("button");
    open.type = "button";
    open.className = "history-open";
    open.title = item.title;

    const title = document.createElement("strong");
    title.textContent = item.title || t("Untitled chat");

    const meta = document.createElement("span");
    meta.textContent = formatConversationTime(item.updatedAt);

    open.append(title, meta);
    open.addEventListener("click", () => openConversation(item.id));

    const actions = document.createElement("div");
    actions.className = "history-actions";

    if (item.id !== state.sessionId) {
      const rename = document.createElement("button");
      rename.type = "button";
      rename.className = "history-action-btn history-rename";
      rename.title = t("Rename conversation");
      rename.setAttribute("aria-label", t("Rename {name}", { name: item.title || t("conversation") }));
      rename.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`;
      rename.addEventListener("click", (event) => {
        event.stopPropagation();
        renameConversation(item.id);
      });
      actions.appendChild(rename);
    }

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "history-action-btn history-delete";
    remove.title = t("Delete conversation");
    remove.setAttribute("aria-label", t("Delete {name}", { name: item.title || t("conversation") }));
    remove.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/></svg>`;
    remove.addEventListener("click", (event) => {
      event.stopPropagation();
      deleteConversation(item.id);
    });

    actions.appendChild(remove);
    row.append(open, actions);
    root.appendChild(row);
  });
}

export function bindSessionDialog() {
  const dialog = maybe("sessionDialog");
  const form = maybe("sessionDialogForm");
  if (!dialog || !form) return;
  maybe("sessionDialogClose")?.addEventListener("click", closeSessionDialog);
  maybe("sessionDialogCancel")?.addEventListener("click", closeSessionDialog);
  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Tab") return;
    const focusable = [...dialog.querySelectorAll('button:not([disabled]):not([hidden]), input:not([disabled]):not([hidden]), [href], [tabindex]:not([tabindex="-1"])')]
      .filter((element) => element.getClientRects().length);
    if (!focusable.length) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) closeSessionDialog();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (sessionDialogAction?.kind === "rename") {
      const nextTitle = maybe("sessionDialogInput")?.value.trim() || "";
      if (!nextTitle) {
        maybe("sessionDialogInput")?.focus();
        return;
      }
      commitConversationRename(sessionDialogAction.sessionId, nextTitle);
    } else if (sessionDialogAction?.kind === "clear") {
      performClearHistory();
    } else if (sessionDialogAction?.kind === "takeover") {
      sessionDialogAction.onConfirm?.();
    }
    closeSessionDialog();
  });
}

export const SESSION_DIALOG_COPY = {
  rename: {
    kicker: "Session",
    title: "Rename session",
    description: "Choose a clear name so you can find this session later.",
    submit: "Save name",
  },
  clear: {
    kicker: "Clear sessions",
    title: "Clear all sessions?",
    description: "Are you sure you want to clear all conversation history? This cannot be undone.",
    submit: "Clear all sessions",
    destructive: true,
  },
  takeover: {
    kicker: "Audio bridge",
    title: "Take over the audio bridge?",
    description: "Another client is using this robot's audio bridge. Taking it over interrupts that client's voice session, and the robot's spoken replies and hands-free wake-up will use this computer from now on.",
    submit: "Take over",
  },
};

export function openSessionDialog(action) {
  const dialog = maybe("sessionDialog");
  const title = maybe("sessionDialogTitle");
  const kicker = maybe("sessionDialogKicker");
  const label = maybe("sessionDialogLabel");
  const input = maybe("sessionDialogInput");
  const description = maybe("sessionDialogDescription");
  const submit = maybe("sessionDialogSubmit");
  if (!dialog || !action) return;
  sessionDialogReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  sessionDialogAction = action;
  const isRename = action.kind === "rename";
  const copy = SESSION_DIALOG_COPY[action.kind] || SESSION_DIALOG_COPY.clear;
  if (kicker) kicker.textContent = t(copy.kicker);
  if (title) title.textContent = t(copy.title);
  if (label) {
    label.textContent = t("Session name");
    label.hidden = !isRename;
  }
  if (input) {
    input.hidden = !isRename;
    input.value = isRename ? action.currentTitle : "";
  }
  if (description) description.textContent = t(copy.description);
  if (submit) {
    submit.textContent = t(copy.submit);
    submit.classList.toggle("destructive", Boolean(copy.destructive));
  }
  dialog.hidden = false;
  document.body.classList.add("session-dialog-open");
  requestAnimationFrame(() => (isRename ? input : maybe("sessionDialogCancel"))?.focus());
}

export function closeSessionDialog() {
  const dialog = maybe("sessionDialog");
  if (!dialog || dialog.hidden) return;
  dialog.hidden = true;
  document.body.classList.remove("session-dialog-open");
  sessionDialogAction = null;
  const returnFocus = sessionDialogReturnFocus;
  sessionDialogReturnFocus = null;
  requestAnimationFrame(() => {
    if (returnFocus?.isConnected) returnFocus.focus();
    else maybe("renameSession")?.focus();
  });
}

export function renameConversation(sessionId) {
  if (state.busy) {
    addStatusLine(t("Renaming is unavailable while a task is running."), "milestone", "Renaming is unavailable while a task is running.");
    return;
  }
  if (sessionId === state.sessionId) persistCurrentConversation("", true);
  const conversation = state.history.find((item) => item.id === sessionId);
  const currentTitle = conversation?.title || (sessionId === state.sessionId ? currentConversationTitle() : t("Untitled chat"));
  openSessionDialog({ kind: "rename", sessionId, currentTitle });
}

export function commitConversationRename(sessionId, rawTitle) {
  const title = uniqueConversationTitle(rawTitle, sessionId);
  if (sessionId === state.sessionId) {
    state.sessionTitle = title;
    state.customTitle = true;
    renderSessionChip();
  }
  const conversation = state.history.find((item) => item.id === sessionId);
  if (conversation) {
    conversation.title = title;
    conversation.customTitle = true;
    conversation.updatedAt = Date.now();
    markConversationDirty(conversation);
  } else if (sessionId === state.sessionId) {
    persistCurrentConversation(title, true);
  }
  saveConversations();
  renderHistory();
}

export function deleteConversation(sessionId) {
  if (sessionId === state.sessionId && state.busy) {
    addStatusLine(t("Abort the running task before starting a new session."), "milestone", "Abort the running task before starting a new session.");
    return;
  }
  // A scheduled save of the chat being deleted would bring it straight back.
  if (sessionId === state.sessionId) cancelPendingPersist();
  else flushPersist();
  state.history = state.history.filter((item) => item.id !== sessionId);
  saveConversations();
  if (sessionId === state.sessionId) {
    notifySessionEnd();
    state.sessionId = getSessionId();
    rememberLastSession(state.sessionId);
    forgetActiveTurn();
    state.sessionTitle = "";
    state.customTitle = false;
    state.messages = [];
    state.timeline = [];
    state.plan = null;
    state.planRecords = [];
    state.batches = [];
    state.nodeStates = {};
    state.activeAgentId = null;
    renderSessionChip();
  window.dispatchEvent(new CustomEvent('robonix:session-change', { detail: { sessionId: state.sessionId } }));
    renderMessages();
    renderTimeline();
    renderPlan();
  }
  renderHistory();
}

export function clearHistory() {
  if (state.busy) {
    addStatusLine(t("Abort the running task before starting a new session."), "milestone", "Abort the running task before starting a new session.");
    return;
  }
  if (!state.history.length && !state.messages.length) return;
  openSessionDialog({ kind: "clear" });
}

export function performClearHistory() {
  cancelPendingPersist();
  const keys = conversationStorageKeys();
  state.history = [];
  saveConversations();
  if (keys?.useLegacy) {
    attachmentStore.clear().catch(() => {});
  }
  notifySessionEnd();
  state.sessionId = getSessionId();
  rememberLastSession(state.sessionId);
  forgetActiveTurn();
  state.sessionTitle = "";
  state.customTitle = false;
  state.messages = [];
  state.timeline = [];
  state.plan = null;
  state.planRecords = [];
  state.batches = [];
  state.nodeStates = {};
  state.activeAgentId = null;
  renderSessionChip();
  window.dispatchEvent(new CustomEvent('robonix:session-change', { detail: { sessionId: state.sessionId } }));
  renderMessages();
  renderTimeline();
  renderPlan();
  renderHistory();
}

export function openConversation(sessionId) {
  if (sessionId === state.sessionId) {
    if (state.activePage !== "chat") activatePage("chat");
    return;
  }
  // A running turn streams its events into whatever conversation is on
  // screen, so switching mid-flight would file another session's replies
  // here. Refuse, but say why -- returning silently reads as a dead list.
  if (state.busy) {
    addStatusLine(t("A task is still running in this session. Abort it before switching conversations."), "milestone", "A task is still running in this session. Abort it before switching conversations.");
    return;
  }
  persistCurrentConversation();
  const conversation = state.history.find((item) => item.id === sessionId);
  if (!conversation) return;
  notifySessionEnd();
  state.sessionId = conversation.id;
  rememberLastSession(conversation.id);
  state.sessionTitle = conversation.title || "";
  state.customTitle = Boolean(conversation.customTitle);
  forgetActiveTurn();
  state.messages = (conversation.messages || []).filter((item) => !item?.transient).map((item) => ({ ...item }));
  state.timeline = (conversation.timeline || []).map((item) => ({ ...item }));
  state.plan = conversation.plan || null;
  state.planRecords = conversation.planRecords || [];
  state.batches = conversation.batches || [];
  state.nodeStates = conversation.nodeStates || {};
  // forgetActiveTurn() above cleared this; restore the last known snapshot
  // (a fresh task_state event, if this session is still live, overwrites it).
  state.taskState = conversation.taskState || null;
  state.taskStateStale = Boolean(state.taskState);
  state.selectedTaskId = conversation.selectedTaskId || "";
  state.followLatestTask = conversation.followLatestTask !== false;
  state.activeAgentId = null;
  renderSessionChip();
  window.dispatchEvent(new CustomEvent('robonix:session-change', { detail: { sessionId: state.sessionId } }));
  $("taskInput").value = "";
  autoGrowInput();
  renderMessages();
  renderTimeline();
  renderPlan();
  renderHistory();
  if (state.activePage !== "chat") {
    activatePage("chat");
  }
}

export function reloadScopedConversations(preferredSessionId = "") {
  cancelPendingPersist();
  state.history = loadConversations();
  state.sessionId = getSessionId();
  state.sessionTitle = "";
  state.customTitle = false;
  state.attachments = [];
  state.messages = [];
  state.timeline = [];
  state.plan = null;
  state.planRecords = [];
  state.batches = [];
  state.nodeStates = {};
  state.taskState = null;
  state.taskStateStale = false;
  state.selectedTaskId = "";
  state.activeAgentId = null;
  clearTurnState();
  if (preferredSessionId) {
    state.sessionId = preferredSessionId;
    restoreLastSession(preferredSessionId);
  } else {
    restoreLastSession();
  }
  rememberLastSession(state.sessionId);
  renderSessionChip();
  renderHistory();
  renderMessages();
  renderTimeline();
  renderPlan();
  window.dispatchEvent(new CustomEvent("robonix:session-change"));
}

export function firstUserMessage() {
  const user = state.messages.find((item) => item.role === "user" && item.text);
  return user ? user.text : "";
}
