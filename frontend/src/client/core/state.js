const renderers = { plan: null, messages: null, timeline: null, history: null };

export function registerRenderers(map) {
  Object.assign(renderers, map);
}

export const SIDEBAR_VIEWS = ["rtdl", "executor", "events"];
export const TASK_ACTIVE = ["in_progress", "running", "planning", "executing"];
export const TASK_TERMINAL = ["done", "completed", "failed", "cancelled", "canceled", "aborted", "superseded"];

// Conversations used to live in one localStorage blob that was re-serialized
// in full (30 chats, megabytes) on every streamed event. Each conversation now
// has its own key plus an ordered index, so a save only rewrites the chats that
// changed. The legacy blob is still read, and wins while it exists, so an older
// build's data (or one written by hand) is migrated on the next save.
export const LEGACY_CONVERSATIONS_KEY = "robonix.conversations";
export const CONVERSATION_INDEX_KEY = "robonix.conversations.index";
export const CONVERSATION_KEY_PREFIX = "robonix.conversation.";
export const MAX_CONVERSATIONS = 30;
export const MAX_LIVE_BATCHES = 80;


/// Renders requested by streamed events are coalesced into one per frame: a
/// burst of node_state events used to rebuild every plan tree once per event.
/// Each render function drops its own name from the set, so a direct call
/// satisfies a pending request.
export const pendingRenders = new Set();
export let renderFrame = 0;

export function scheduleRender(...names) {
  names.forEach((name) => pendingRenders.add(name));
  if (!renderFrame) renderFrame = window.requestAnimationFrame(flushRenders);
}

export function flushRenders() {
  renderFrame = 0;
  if (pendingRenders.has("plan")) renderers.plan?.();
  if (pendingRenders.has("messages")) renderers.messages?.();
  if (pendingRenders.has("timeline")) renderers.timeline?.();
  if (pendingRenders.has("history")) renderers.history?.();
  pendingRenders.clear();
}

export const state = {
  workspaceMode: typeof loadWorkspaceMode === "function" ? loadWorkspaceMode() : "observe",
  settings: {},
  account: {
    checked: false,
    keystoneEnabled: false,
    signupEnabled: false,
    authenticated: false,
    passwordChangeRequired: false,
    sessionToken: "",
    expiresAtMs: 0,
    user: null,
    atlasEndpoint: "",
  },
  sessionId: getSessionId(),
  sessionTitle: "",
  customTitle: false,
  attachments: [],
  messages: [],
  timeline: [],
  plan: null,
  planRecords: [],
  pendingPlanResults: new Map(),
  lastExecutionByTask: new Map(),
  taskState: null,
  taskStateStale: false,
  selectedTaskId: "",
  followLatestTask: true,
  sidebarView: "rtdl",
  batches: [],
  nodeStates: {},
  executorPlans: [],
  executorPlansReady: false,
  executorPlanIds: new Set(),
  executorMissingPolls: new Map(),
  activeAgentId: null,
  history: [],
  busy: false,
  taskRunning: false,
  // Whether the robot has started answering the current turn. Activity groups
  // stay expanded while we are still waiting, then fold away as soon as the
  // reply begins so the answer is not interleaved with ambient status lines.
  turnReplied: false,
  // Last task_state key (status + goal). Pilot re-sends the same state on many
  // events; only transitions deserve a line in the transcript.
  lastTaskStatusKey: "",
  // Manual open/closed choices for activity groups, keyed by first message id.
  expandedActivities: new Map(),
  // The "connected" milestone is worth one line per page session, not one per
  // task/voice/abort socket.
  connectionAnnounced: false,
  activeStreams: 0,
  interactionSockets: new Set(),
  activeTurnId: "",
  activePilotSessionId: "",
  stopInFlight: false,
  voiceActive: false,
  activeVoiceSocket: null,
  activeVoiceMode: "voice",
  voiceFinishSupported: false,
  finishInFlight: false,
  // Whether the microphone is actually capturing right now. Distinct from
  // voiceActive, which stays true through ASR, Pilot, and TTS playback --
  // the finish control only makes sense while audio is still being recorded.
  voiceRecording: false,
  ttsPlaying: false,
  handsfree: { available: false, enabled: false, state: "unavailable", busy: false },
  // Last /api/system payload, so a language switch can re-render the
  // connection summary without waiting for the next 7 s poll.
  lastSystemData: null,
  pilotRuntime: null,
  pilotRuntimeSupported: null,
  compacting: false,
  lastUserPrompt: "",
  handsfreeSocket: null,
  handsfreeReconnect: null,
  audio: {
    port: 60000,
    wsUrl: "",
    applyingRoute: false,
    cardsDirty: true,
    vuSocket: null,
    vuState: "idle",
    logSocket: null,
    logLines: [],
    outputLevelTarget: 0,
    auraLevel: 0,
    auraFrame: 0,
    route: { micProviders: [], speakerProviders: [], micDevices: [], speakerDevices: [] },
  },
};

export const DEFAULT_ATLAS_PORT = 50051;
export const AUDIO_LOG_MAX_LINES = 120;
export const AUDIO_LOG_MAX_CHARS = 260;
export const launchEndpointOverrides = new Map();

export function getSessionId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
