const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

function makeElement(id) {
  const classes = new Set();
  const attrs = new Map();
  return {
    id,
    textContent: "",
    innerHTML: "",
    title: "",
    hidden: true,
    disabled: false,
    value: "",
    style: {},
    children: [],
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, flag) {
        if (flag === undefined) {
          if (classes.has(c)) classes.delete(c); else classes.add(c);
        } else if (flag) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
      contains(c) { return classes.has(c); },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    append(...nodes) { this.children.push(...nodes); },
    appendChild(node) { this.children.push(node); return node; },
    addEventListener() {},
    closest() { return null; },
  };
}

function setupDom() {
  const elements = new Map();
  for (const id of [
    "pilotModelTrigger",
    "pilotModelLabel",
    "pilotModelBrandIcon",
    "pilotModelPopover",
    "thinkingTrigger",
    "thinkingLabel",
    "thinkingPopover",
    "contextMeterTrigger",
    "contextMeterPct",
    "contextRingProgress",
    "contextPopover",
    "telemetryTrigger",
    "telemetryDot",
    "telemetryLabel",
    "telemetryPopover",
    "atlasEndpoint",
    "liaisonEndpoint",
    "sessionId",
    "userId",
    "reasoningEffortSelect",
  ]) {
    elements.set(id, makeElement(id));
  }
  const storage = new Map();
  global.localStorage = {
    getItem(k) { return storage.has(k) ? storage.get(k) : null; },
    setItem(k, v) { storage.set(k, String(v)); },
    removeItem(k) { storage.delete(k); },
  };
  global.document = {
    getElementById(id) { return elements.get(id) || null; },
    createElement(tag) { return makeElement(tag); },
    addEventListener() {},
  };
  global.window = {
    location: { origin: "http://127.0.0.1:8787" },
    addEventListener() {},
    dispatchEvent() {},
  };
  return elements;
}

const META_SESSION_A = {
  type: "pilot_runtime",
  model: { id: "deepseek-v4", model: "deepseek-v4", provider: "deepseek" },
  available_models: [{ id: "deepseek-v4", model: "deepseek-v4", provider: "deepseek" }],
  context: {
    window_tokens: 100000,
    used_tokens: 40000,
    used_pct: 40.0,
    window_source: "catalog",
    compaction_state: "idle",
    breakdown: [],
  },
  telemetry: { health: "stable", tokens_per_sec: 42 },
};

test("keeps streamed model and context across same-session events and transient inspection failure", async () => {
  const elements = setupDom();
  const stateMod = await import(pathToFileURL(path.resolve(__dirname, "../src/client/core/state.js")).href);
  const ctrl = await import(pathToFileURL(path.resolve(__dirname, "../src/client/chat/agent_controls.js")).href);
  const { state } = stateMod;

  state.sessionId = "sess-a";
  state.activePilotSessionId = "sess-a";
  state.settings = { modelId: "", reasoningEffort: "", temperature: null, maxTokens: null };
  state.pilotRuntime = null;
  state.pilotRuntimeSupported = null;

  // Unknown usage before any metadata should render "—" instead of "0%".
  ctrl.renderAgentControls();
  assert.equal(elements.get("contextMeterPct").textContent, "—");
  assert.equal(elements.get("contextMeterTrigger").classList.contains("unavailable"), true);

  // Pilot streams valid runtime metadata during an active turn.
  ctrl.handlePilotMeta(META_SESSION_A);
  assert.equal(elements.get("pilotModelLabel").textContent, "deepseek-v4");
  assert.equal(elements.get("contextMeterPct").textContent, "40%");

  // A same-session notification must NOT clear runtime metadata or trigger fetch.
  let fetchCalls = 0;
  global.fetch = async () => {
    fetchCalls += 1;
    return {
      json: async () => ({ ok: false, supported: null, transient: true, error: "DEADLINE_EXCEEDED", meta: null }),
    };
  };
  ctrl.handleSessionChange("sess-a");
  assert.equal(fetchCalls, 0);
  assert.equal(elements.get("pilotModelLabel").textContent, "deepseek-v4");
  assert.equal(elements.get("contextMeterPct").textContent, "40%");

  // Even a forced inspection that fails transiently keeps streamed model & 40%.
  await ctrl.refreshPilotRuntime({ force: true });
  assert.equal(fetchCalls, 1);
  assert.equal(state.pilotRuntimeSupported, true);
  assert.equal(elements.get("pilotModelLabel").textContent, "deepseek-v4");
  assert.equal(elements.get("contextMeterPct").textContent, "40%");

  // Switching to a genuinely different session clears runtime and shows "—" until known.
  state.sessionId = "sess-b";
  state.activePilotSessionId = "";
  ctrl.handleSessionChange("sess-b");
  assert.equal(state.pilotRuntime, null);
  assert.equal(elements.get("pilotModelLabel").textContent, "Default model");
  assert.equal(elements.get("contextMeterPct").textContent, "—");
});

test("storage.js does not dispatch robonix:session-change on autosave or rename", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync(path.resolve(__dirname, "../src/client/chat/storage.js"), "utf8");
  const persistStart = src.indexOf("export function persistCurrentConversation");
  const persistEnd = src.indexOf("export function ", persistStart + 10);
  assert.ok(persistStart >= 0 && persistEnd > persistStart);
  assert.equal(src.slice(persistStart, persistEnd).includes("robonix:session-change"), false);

  const renameStart = src.indexOf("export function commitConversationRename");
  const renameEnd = src.indexOf("export function ", renameStart + 10);
  assert.ok(renameStart >= 0 && renameEnd > renameStart);
  assert.equal(src.slice(renameStart, renameEnd).includes("robonix:session-change"), false);
});
