import { $, clear, maybe, t } from "../core/dom.js";
import { collectSettings, saveSettings } from "../core/settings.js";
import { state } from "../core/state.js";

const BREAKDOWN_COLORS = {
  system_prompt: "#6366f1",
  capabilities: "#3b82f6",
  robot_state: "#06b6d4",
  history_summary: "#a855f7",
  history_messages: "#10b981",
  tool_results: "#f59e0b",
  task_board: "#ec4899",
  reserve: "#64748b",
};

const BREAKDOWN_LABELS = {
  system_prompt: "System & RTDL Protocol",
  capabilities: "Capabilities & Docs",
  robot_state: "Robot Body & Live State",
  history_summary: "Compacted Summary",
  history_messages: "Conversation",
  tool_results: "Tool Results & Vision",
  task_board: "Task Board",
  reserve: "Response Reserve",
};

const EFFORT_ITEMS = [
  { value: "", label: "Auto", short: "Auto", desc: "Use model default" },
  { value: "none", label: "Off", short: "Off", desc: "Fastest, no reasoning" },
  { value: "low", label: "Low", short: "Low", desc: "Brief reasoning" },
  { value: "medium", label: "Medium", short: "Medium", desc: "Balanced depth" },
  { value: "high", label: "High", short: "High", desc: "Deep reasoning" },
];

const RING_CIRCUMFERENCE = 2 * Math.PI * 5.2;

let openPopover = ""; // "" | "model" | "thinking" | "context" | "telemetry"
let runtimeFetchInFlight = false;
let lastRuntimeKey = "";
let onCompactionNotice = null;
let onRetryWithoutThinking = null;

export function registerAgentControlCallbacks({ compactionNotice, retryWithoutThinking } = {}) {
  if (typeof compactionNotice === "function") onCompactionNotice = compactionNotice;
  if (typeof retryWithoutThinking === "function") onRetryWithoutThinking = retryWithoutThinking;
}

export function formatTokensShort(tokens) {
  const n = Number(tokens || 0);
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

function formatDurationMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "—";
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(n >= 10_000 ? 1 : 2)}s`;
}

/**
 * Resolve a dark-theme-friendly brand logo SVG from model / provider / id.
 * Unknown models receive a crisp default geometric chip icon.
 */
export function resolveModelBrand(modelName = "", provider = "", id = "") {
  const hay = `${provider} ${modelName} ${id}`.toLowerCase();

  if (hay.includes("deepseek") || /\bds[-_]/.test(hay)) {
    return {
      key: "deepseek",
      color: "#5b8cff",
      bg: "rgba(91, 140, 255, 0.14)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M4.2 14.3c.7 3.2 3.8 5.4 7.7 5.4 4.7 0 8.1-3 8.1-7.1 0-2.6-1.4-4.7-3.7-5.8-.7-.3-1.4-.5-2.1-.5-1.1 0-2 .6-2.4 1.6-.4-.9-1.3-1.6-2.5-1.6-1.9 0-3.2 1.5-3.2 3.5 0 .7.2 1.3.5 1.8-.9.4-1.8.3-2.5-.3-.3 1-.3 2 .1 3Z" fill="currentColor" opacity="0.22"/>
        <path d="M4.2 14.3c.7 3.2 3.8 5.4 7.7 5.4 4.7 0 8.1-3 8.1-7.1 0-2.6-1.4-4.7-3.7-5.8-.7-.3-1.4-.5-2.1-.5-1.1 0-2 .6-2.4 1.6-.4-.9-1.3-1.6-2.5-1.6-1.9 0-3.2 1.5-3.2 3.5 0 .7.2 1.3.5 1.8-.9.4-1.8.3-2.5-.3-.3 1-.3 2 .1 3Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>
        <circle cx="15" cy="11.6" r="1.2" fill="currentColor"/>
      </svg>`,
    };
  }
  if (hay.includes("openai") || /\b(gpt|o1|o3|o4|chatgpt)\b/.test(hay) || hay.includes("gpt-")) {
    return {
      key: "openai",
      color: "#e5e7eb",
      bg: "rgba(229, 231, 235, 0.12)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3.2a4.3 4.3 0 0 1 3.7 2.2l1.6 2.8a4.3 4.3 0 0 1 0 4.3l-1.6 2.8a4.3 4.3 0 0 1-3.7 2.2"/>
        <path d="M12 20.8a4.3 4.3 0 0 1-3.7-2.2l-1.6-2.8a4.3 4.3 0 0 1 0-4.3l1.6-2.8A4.3 4.3 0 0 1 12 3.2"/>
        <polygon points="12 8.2 15.3 10.1 15.3 13.9 12 15.8 8.7 13.9 8.7 10.1"/>
      </svg>`,
    };
  }
  if (hay.includes("anthropic") || hay.includes("claude")) {
    return {
      key: "anthropic",
      color: "#e08b67",
      bg: "rgba(224, 139, 103, 0.14)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3v18M4.2 7.5l15.6 9M19.8 7.5l-15.6 9"/>
      </svg>`,
    };
  }
  if (hay.includes("google") || hay.includes("gemini")) {
    return {
      key: "google",
      color: "#60a5fa",
      bg: "rgba(96, 165, 250, 0.14)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 2.5c.8 5.2 4.3 8.7 9.5 9.5-5.2.8-8.7 4.3-9.5 9.5-.8-5.2-4.3-8.7-9.5-9.5 5.2-.8 8.7-4.3 9.5-9.5Z"/>
      </svg>`,
    };
  }
  if (hay.includes("qwen") || hay.includes("dashscope") || hay.includes("tongyi") || hay.includes("aliyun")) {
    return {
      key: "qwen",
      color: "#9f87ff",
      bg: "rgba(159, 135, 255, 0.15)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linejoin="round" aria-hidden="true">
        <polygon points="12 2.8 20 7.4 20 16.6 12 21.2 4 16.6 4 7.4"/>
        <circle cx="12" cy="12" r="3.2"/>
        <path d="M14.3 14.3 18 18"/>
      </svg>`,
    };
  }
  if (hay.includes("moonshot") || hay.includes("kimi")) {
    return {
      key: "kimi",
      color: "#e2e8f0",
      bg: "rgba(226, 232, 240, 0.12)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M18.5 14.5A7.5 7.5 0 0 1 9.5 5.5a7.5 7.5 0 1 0 9 9Z"/>
        <circle cx="17.2" cy="6.8" r="1.3" fill="currentColor" stroke="none"/>
      </svg>`,
    };
  }
  if (hay.includes("zhipu") || hay.includes("glm") || hay.includes("bigmodel")) {
    return {
      key: "glm",
      color: "#818cf8",
      bg: "rgba(129, 140, 248, 0.15)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M5 6h14L5 18h14"/>
      </svg>`,
    };
  }
  if (hay.includes("minimax")) {
    return {
      key: "minimax",
      color: "#f472b6",
      bg: "rgba(244, 114, 182, 0.14)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M4 15V9M8 18V6M12 15V9M16 18V6M20 15V9"/>
      </svg>`,
    };
  }
  if (hay.includes("xai") || hay.includes("grok")) {
    return {
      key: "grok",
      color: "#f8fafc",
      bg: "rgba(248, 250, 252, 0.12)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true">
        <circle cx="12" cy="12" r="7.5"/>
        <path d="M6.5 17.5 19 5"/>
      </svg>`,
    };
  }
  if (hay.includes("meta") || hay.includes("llama")) {
    return {
      key: "llama",
      color: "#38bdf8",
      bg: "rgba(56, 189, 248, 0.14)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M18.2 8.2c2.1 0 3.3 1.7 3.3 3.8s-1.2 3.8-3.3 3.8c-2.6 0-4.6-4.5-6.2-6.1-1.6-1.6-3.2-1.5-4.4-1.5-2 0-3.1 1.7-3.1 3.8s1.1 3.8 3.1 3.8c2.6 0 4.6-4.5 6.2-6.1 1.6-1.6 3.2-1.5 4.4-1.5Z"/>
      </svg>`,
    };
  }
  if (hay.includes("mistral")) {
    return {
      key: "mistral",
      color: "#fbbf24",
      bg: "rgba(251, 191, 36, 0.14)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <rect x="3" y="5" width="4" height="14" rx="1"/>
        <rect x="17" y="5" width="4" height="14" rx="1"/>
        <rect x="7" y="9" width="4" height="4" rx="0.8"/>
        <rect x="13" y="9" width="4" height="4" rx="0.8"/>
        <rect x="10" y="13" width="4" height="4" rx="0.8"/>
      </svg>`,
    };
  }
  if (hay.includes("ollama") || hay.includes("vllm") || hay.includes("local")) {
    return {
      key: "local",
      color: "#34d399",
      bg: "rgba(52, 211, 153, 0.14)",
      svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect x="3" y="4" width="18" height="16" rx="2.5"/>
        <path d="m8 10 3 2-3 2M13 14h3"/>
      </svg>`,
    };
  }

  return {
    key: "default",
    color: "#c4b5fd",
    bg: "rgba(196, 181, 253, 0.12)",
    svg: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="2.5"/>
      <rect x="9.5" y="9.5" width="5" height="5" rx="1"/>
      <path d="M9 2v3M15 2v3M9 19v3M15 19v3M19 9h3M19 15h3M2 9h3M2 15h3"/>
    </svg>`,
  };
}

function closeAllPopovers() {
  openPopover = "";
  ["pilotModelPopover", "thinkingPopover", "contextPopover", "telemetryPopover"].forEach((id) => {
    const el = maybe(id);
    if (el) el.hidden = true;
  });
  ["pilotModelTrigger", "thinkingTrigger", "contextMeterTrigger", "telemetryTrigger"].forEach((id) => {
    const el = maybe(id);
    if (el) {
      el.setAttribute("aria-expanded", "false");
      el.classList.remove("active");
    }
  });
}

function togglePopover(name) {
  if (openPopover === name) {
    closeAllPopovers();
    return;
  }
  closeAllPopovers();
  openPopover = name;
  const map = {
    model: ["pilotModelPopover", "pilotModelTrigger"],
    thinking: ["thinkingPopover", "thinkingTrigger"],
    context: ["contextPopover", "contextMeterTrigger"],
    telemetry: ["telemetryPopover", "telemetryTrigger"],
  };
  const pair = map[name];
  if (!pair) return;
  const [popId, btnId] = pair;
  const pop = maybe(popId);
  const btn = maybe(btnId);
  if (pop) pop.hidden = false;
  if (btn) {
    btn.setAttribute("aria-expanded", "true");
    btn.classList.add("active");
  }
  renderAgentControls();
  if (!state.pilotRuntime && !runtimeFetchInFlight) {
    refreshPilotRuntime({ force: true });
  }
}

export function openModelSwitcher() {
  togglePopover("model");
}

export function setReasoningEffort(nextValue, { apply = true } = {}) {
  const normalized = String(nextValue || "").trim().toLowerCase();
  state.settings.reasoningEffort = normalized;
  const hiddenSelect = maybe("reasoningEffortSelect");
  if (hiddenSelect) hiddenSelect.value = normalized;
  saveSettings();
  renderAgentControls();
  if (apply) {
    refreshPilotRuntime({ applyConfig: true, force: true });
  }
}

export function quickTurnOffThinkingAndRetry() {
  setReasoningEffort("none", { apply: true });
  if (typeof onRetryWithoutThinking === "function") {
    onRetryWithoutThinking();
  }
}

export function handlePilotMeta(meta) {
  if (!meta || typeof meta !== "object") return;
  state.pilotRuntime = meta;
  state.pilotRuntimeSupported = true;
  if (meta.context?.compaction_state === "compacting") {
    state.compacting = true;
  } else if (meta.context?.compaction_state === "completed" || meta.context?.compaction_state === "idle") {
    state.compacting = false;
  }
  renderAgentControls();
}

export async function refreshPilotRuntime({ applyConfig = false, force = false } = {}) {
  const settings = collectSettings();
  const key = `${settings.atlasEndpoint}|${settings.liaisonEndpoint}|${settings.sessionId}|${settings.modelId || ""}|${settings.reasoningEffort || ""}|${settings.temperature ?? ""}|${settings.maxTokens ?? ""}`;
  if (!force && !applyConfig && key === lastRuntimeKey && state.pilotRuntime) return;
  if (runtimeFetchInFlight && !applyConfig) return;
  runtimeFetchInFlight = true;
  try {
    const res = await fetch("/api/pilot/runtime", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings, applyConfig }),
    });
    const data = await res.json().catch(() => ({}));
    if (data && data.supported && data.meta) {
      lastRuntimeKey = key;
      state.pilotRuntimeSupported = true;
      state.pilotRuntime = data.meta;
      renderAgentControls();
    } else if (data && data.supported === false) {
      state.pilotRuntimeSupported = false;
      renderAgentControls();
    }
  } catch (_) {
    // Non-fatal: Pilot may be offline until connected.
  } finally {
    runtimeFetchInFlight = false;
  }
}

async function triggerManualCompaction() {
  if (state.compacting || state.busy) return;
  state.compacting = true;
  renderAgentControls();
  try {
    const settings = collectSettings();
    const res = await fetch("/api/pilot/compact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings }),
    });
    const data = await res.json().catch(() => ({}));
    if (data?.meta) {
      state.pilotRuntime = data.meta;
    }
    if (typeof onCompactionNotice === "function") {
      if (data?.ok) {
        onCompactionNotice(data.message || t("Conversation context compacted."), !data.compacted);
      } else {
        onCompactionNotice(data?.error || t("Context compaction failed."), true);
      }
    }
  } catch (err) {
    if (typeof onCompactionNotice === "function") {
      onCompactionNotice(String(err || t("Context compaction failed.")), true);
    }
  } finally {
    state.compacting = false;
    renderAgentControls();
  }
}

function activeModelEntry() {
  const models = state.pilotRuntime?.available_models || [];
  if (state.settings.modelId) {
    const found = models.find((m) => m.id === state.settings.modelId);
    if (found) return found;
    return { id: state.settings.modelId, model: state.settings.modelId, provider: "" };
  }
  const metaModel = state.pilotRuntime?.model;
  if (metaModel) {
    return { id: metaModel.id || "", model: metaModel.model || metaModel.id || "", provider: metaModel.provider || "" };
  }
  return { id: "", model: "", provider: "" };
}

function renderModelTriggerAndPopover() {
  const trigger = maybe("pilotModelTrigger");
  const label = maybe("pilotModelLabel");
  const iconEl = maybe("pilotModelBrandIcon");
  const active = activeModelEntry();
  const displayName = active.model || active.id || t("Default model");
  const brand = resolveModelBrand(active.model, active.provider, active.id);

  if (label) {
    label.textContent = displayName;
  }
  if (iconEl) {
    iconEl.innerHTML = brand.svg;
    iconEl.style.color = brand.color;
  }
  if (trigger) {
    trigger.title = active.provider
      ? `${t("Model")}: ${displayName} (${active.provider})`
      : `${t("Model")}: ${displayName}`;
  }

  const pop = maybe("pilotModelPopover");
  if (!pop || pop.hidden) return;
  clear(pop);

  const header = document.createElement("div");
  header.className = "popover-header";
  const title = document.createElement("strong");
  title.textContent = t("Model Catalog");
  const count = document.createElement("span");
  count.className = "popover-sub";
  const models = state.pilotRuntime?.available_models || [];
  count.textContent = models.length
    ? t("{count} configured", { count: models.length })
    : t("Pilot default");
  header.append(title, count);
  pop.appendChild(header);

  const list = document.createElement("div");
  list.className = "model-option-list";

  if (!models.length) {
    const empty = document.createElement("div");
    empty.className = "popover-empty";
    empty.textContent = state.pilotRuntimeSupported === false
      ? t("Connected Pilot does not advertise runtime model catalog.")
      : t("Connect to Pilot to inspect configured models.");
    list.appendChild(empty);
  } else {
    const currentId = state.settings.modelId || state.pilotRuntime?.model?.id || "";
    models.forEach((item) => {
      const btn = document.createElement("button");
      btn.type = "button";
      const isSelected = item.id === currentId || (!currentId && item.is_default);
      btn.className = `model-option-row${isSelected ? " selected" : ""}${!item.available ? " unavailable" : ""}`;
      btn.disabled = !item.available;

      const itemBrand = resolveModelBrand(item.model, item.provider, item.id);
      const rowMain = document.createElement("div");
      rowMain.className = "model-option-main";

      const badge = document.createElement("span");
      badge.className = "model-brand-badge";
      badge.style.color = itemBrand.color;
      badge.style.backgroundColor = itemBrand.bg;
      badge.innerHTML = itemBrand.svg;

      const info = document.createElement("div");
      info.className = "model-option-info";

      const top = document.createElement("div");
      top.className = "model-option-top";
      const name = document.createElement("span");
      name.className = "model-option-name";
      name.textContent = item.model || item.id;
      const right = document.createElement("span");
      right.className = "model-option-badges";
      if (item.context_window_tokens) {
        const ctxTag = document.createElement("span");
        ctxTag.className = "mini-tag";
        ctxTag.textContent = formatTokensShort(item.context_window_tokens);
        right.appendChild(ctxTag);
      }
      if (isSelected) {
        const check = document.createElement("span");
        check.className = "mini-tag accent";
        check.textContent = t("Active");
        right.appendChild(check);
      }
      top.append(name, right);

      const meta = document.createElement("div");
      meta.className = "model-option-meta";
      const parts = [item.provider];
      if (item.id && item.id !== item.model) parts.push(item.id);
      const feats = Object.entries(item.features || {})
        .filter(([, enabled]) => enabled)
        .map(([k]) => k);
      if (feats.length) parts.push(feats.join(" · "));
      if (!item.available && item.missing_api_key_env) {
        parts.push(t("Missing {env}", { env: item.missing_api_key_env }));
      }
      meta.textContent = parts.filter(Boolean).join(" · ");

      info.append(top, meta);
      rowMain.append(badge, info);
      btn.appendChild(rowMain);

      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        state.settings.modelId = item.is_default ? "" : item.id;
        saveSettings();
        closeAllPopovers();
        renderAgentControls();
        refreshPilotRuntime({ applyConfig: true, force: true });
      });
      list.appendChild(btn);
    });
  }
  pop.appendChild(list);
}

function renderThinkingTriggerAndPopover() {
  const current = String(state.settings.reasoningEffort || "").trim().toLowerCase();
  const trigger = maybe("thinkingTrigger");
  const label = maybe("thinkingLabel");
  const hiddenSelect = maybe("reasoningEffortSelect");
  if (hiddenSelect && hiddenSelect.value !== current) {
    hiddenSelect.value = current;
  }

  const found = EFFORT_ITEMS.find((item) => item.value === current) || EFFORT_ITEMS[0];
  if (label) {
    label.textContent = current === "" ? `${t("Thinking")}: ${t("Auto")}` : `${t("Thinking")}: ${t(found.label)}`;
  }
  if (trigger) {
    const isBoosted = ["low", "medium", "high"].includes(current);
    const isOff = current === "none";
    trigger.classList.toggle("thinking-boost", isBoosted);
    trigger.classList.toggle("thinking-off", isOff);
  }

  const pop = maybe("thinkingPopover");
  if (!pop || pop.hidden) return;
  clear(pop);

  const header = document.createElement("div");
  header.className = "popover-header";
  const title = document.createElement("strong");
  title.textContent = t("Thinking level");
  header.appendChild(title);
  pop.appendChild(header);

  const list = document.createElement("div");
  list.className = "thinking-option-list";
  EFFORT_ITEMS.forEach((item) => {
    const btn = document.createElement("button");
    btn.type = "button";
    const selected = item.value === current;
    btn.className = `thinking-option-row${selected ? " selected" : ""}`;

    const left = document.createElement("div");
    left.className = "thinking-option-text";
    const name = document.createElement("span");
    name.className = "thinking-option-name";
    name.textContent = t(item.label);
    const desc = document.createElement("span");
    desc.className = "thinking-option-desc";
    desc.textContent = t(item.desc);
    left.append(name, desc);

    btn.appendChild(left);
    if (selected) {
      const check = document.createElement("span");
      check.className = "thinking-check";
      check.textContent = "✓";
      btn.appendChild(check);
    }

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      closeAllPopovers();
      setReasoningEffort(item.value, { apply: true });
    });
    list.appendChild(btn);
  });
  pop.appendChild(list);
}

function renderContextTriggerAndPopover() {
  const trigger = maybe("contextMeterTrigger");
  const pctEl = maybe("contextMeterPct");
  const ringEl = maybe("contextRingProgress");
  const ctx = state.pilotRuntime?.context || null;

  const pct = typeof ctx?.used_pct === "number" ? ctx.used_pct : null;
  const used = ctx?.used_tokens || 0;
  const win = ctx?.window_tokens || null;
  const compacting = Boolean(state.compacting || ctx?.compaction_state === "compacting");

  if (trigger) {
    trigger.classList.toggle("compacting", compacting);
    trigger.classList.toggle("warn", !compacting && pct !== null && pct >= 65 && pct < 85);
    trigger.classList.toggle("danger", !compacting && pct !== null && pct >= 85);
    trigger.title = win
      ? `${t("Context Window")}: ${formatTokensShort(used)} / ${formatTokensShort(win)} (${(pct ?? 0).toFixed(1)}%)`
      : t("Context window usage and compaction");
  }
  if (pctEl) {
    if (compacting) {
      pctEl.textContent = t("Compacting...");
    } else if (pct !== null && win) {
      pctEl.textContent = `${Math.round(pct)}%`;
    } else if (used > 0) {
      pctEl.textContent = `${formatTokensShort(used)}`;
    } else {
      pctEl.textContent = "0%";
    }
  }
  if (ringEl) {
    const ratio = pct !== null ? Math.min(1, Math.max(pct > 0 ? 0.04 : 0, pct / 100)) : 0;
    ringEl.style.strokeDasharray = `${RING_CIRCUMFERENCE.toFixed(2)}`;
    ringEl.style.strokeDashoffset = `${(RING_CIRCUMFERENCE * (1 - ratio)).toFixed(2)}`;
  }

  const pop = maybe("contextPopover");
  if (!pop || pop.hidden) return;
  clear(pop);

  const header = document.createElement("div");
  header.className = "popover-header";
  const titleWrap = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = t("Context Window");
  const sub = document.createElement("div");
  sub.className = "popover-sub";
  const active = activeModelEntry();
  const modelName = active.model || active.id || t("Default model");
  const sourceLabel = ctx?.window_source && ctx.window_source !== "unavailable" ? ` · ${ctx.window_source}` : "";
  sub.textContent = `${modelName}${sourceLabel}`;
  titleWrap.append(title, sub);

  const totalBadge = document.createElement("div");
  totalBadge.className = "context-total-badge";
  if (win) {
    totalBadge.textContent = `${formatTokensShort(used)} / ${formatTokensShort(win)} (${(pct ?? 0).toFixed(1)}%)`;
  } else {
    totalBadge.textContent = `${formatTokensShort(used)} ${t("tokens")}`;
  }
  header.append(titleWrap, totalBadge);
  pop.appendChild(header);

  const breakdown = Array.isArray(ctx?.breakdown) ? ctx.breakdown : [];
  const barTrack = document.createElement("div");
  barTrack.className = "context-bar-track";
  const barDenom = win || Math.max(used + (ctx?.reserve_tokens || 0), 1);
  breakdown.forEach((item) => {
    if (!item.tokens || item.tokens <= 0) return;
    const seg = document.createElement("span");
    seg.className = "context-bar-segment";
    const widthPct = Math.max(1.2, Math.min(100, (item.tokens / barDenom) * 100));
    seg.style.width = `${widthPct}%`;
    seg.style.backgroundColor = BREAKDOWN_COLORS[item.key] || "#64748b";
    seg.title = `${t(BREAKDOWN_LABELS[item.key] || item.label)}: ${formatTokensShort(item.tokens)} (${Number(item.pct || 0).toFixed(1)}%)`;
    barTrack.appendChild(seg);
  });
  pop.appendChild(barTrack);

  const rowsRoot = document.createElement("div");
  rowsRoot.className = "context-breakdown-list";
  const visibleItems = breakdown.filter(
    (item) => item.tokens > 0 || item.key === "history_messages" || item.key === "reserve",
  );
  if (!visibleItems.length) {
    const empty = document.createElement("div");
    empty.className = "popover-empty";
    empty.textContent = t("Send a message or connect to Pilot to inspect live context breakdown.");
    rowsRoot.appendChild(empty);
  } else {
    visibleItems.forEach((item) => {
      const row = document.createElement("div");
      row.className = "context-breakdown-row";
      const left = document.createElement("span");
      left.className = "context-row-label";
      const swatch = document.createElement("span");
      swatch.className = "context-swatch";
      swatch.style.backgroundColor = BREAKDOWN_COLORS[item.key] || "#64748b";
      const text = document.createElement("span");
      text.textContent = t(BREAKDOWN_LABELS[item.key] || item.label);
      left.append(swatch, text);

      const right = document.createElement("span");
      right.className = "context-row-val";
      right.textContent = `${formatTokensShort(item.tokens)} (${Number(item.pct || 0).toFixed(1)}%)`;
      row.append(left, right);
      rowsRoot.appendChild(row);
    });
  }
  pop.appendChild(rowsRoot);

  if (ctx) {
    const metaLine = document.createElement("div");
    metaLine.className = "context-meta-line";
    const chips = [t("{count} msgs", { count: ctx.history_message_count || 0 })];
    if (ctx.image_count > 0) chips.push(t("{count} image(s)", { count: ctx.image_count }));
    if (ctx.prompt_tokens_actual) {
      chips.push(`${t("Actual prompt")}: ${formatTokensShort(ctx.prompt_tokens_actual)}`);
    }
    if (ctx.cached_tokens_actual) {
      chips.push(`${t("Cached")}: ${formatTokensShort(ctx.cached_tokens_actual)}`);
    }
    metaLine.textContent = chips.join(" · ");
    pop.appendChild(metaLine);
  }

  const compactBox = document.createElement("div");
  compactBox.className = "context-compaction-box";

  const compactInfo = document.createElement("div");
  compactInfo.className = "context-compaction-info";
  if (compacting) {
    compactInfo.textContent = t("Compacting conversation context...");
    compactBox.classList.add("active");
  } else if (ctx?.last_compaction) {
    const lc = ctx.last_compaction;
    compactInfo.textContent = t(
      "Last compaction ({trigger}): {before} → {after} (-{pct}%, {evicted} msgs folded)",
      {
        trigger: t(lc.trigger || "auto"),
        before: formatTokensShort(lc.before_tokens),
        after: formatTokensShort(lc.after_tokens),
        pct: Math.round(lc.saved_pct || 0),
        evicted: lc.evicted_messages || 0,
      },
    );
  } else {
    const countLabel = ctx?.compaction_count
      ? t("Compacted {count} time(s)", { count: ctx.compaction_count })
      : t("Auto-compacts when history nears the window limit.");
    compactInfo.textContent = countLabel;
  }

  const compactBtn = document.createElement("button");
  compactBtn.type = "button";
  compactBtn.id = "compactContextBtn";
  compactBtn.className = "compact-action-btn";
  compactBtn.disabled = compacting || state.busy || !state.pilotRuntimeSupported;
  compactBtn.textContent = compacting ? t("Compacting...") : t("Compact now");
  compactBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    triggerManualCompaction();
  });

  compactBox.append(compactInfo, compactBtn);
  pop.appendChild(compactBox);
}

function renderTelemetryTriggerAndPopover() {
  const trigger = maybe("telemetryTrigger");
  const dot = maybe("telemetryDot");
  const label = maybe("telemetryLabel");
  const metrics = state.pilotRuntime?.telemetry || null;
  const health = metrics?.health || "stable";

  if (dot) {
    dot.className = `health-dot ${health}`;
  }
  if (trigger) {
    trigger.classList.toggle("warn", health === "recovering" || health === "degraded");
    trigger.classList.toggle("danger", health === "error");
  }
  if (label) {
    if (health === "recovering") {
      label.textContent = t("Recovering");
    } else if (health === "error") {
      label.textContent = t("Model issue");
    } else if (metrics?.tokens_per_sec) {
      const tps = `${Math.round(Number(metrics.tokens_per_sec))} tok/s`;
      const lat = metrics.ttft_ms ? ` · ${formatDurationMs(metrics.ttft_ms)}` : "";
      label.textContent = `${tps}${lat}`;
    } else if (metrics?.latency_ms) {
      label.textContent = formatDurationMs(metrics.latency_ms);
    } else {
      label.textContent = t("Metrics");
    }
  }

  const pop = maybe("telemetryPopover");
  if (!pop || pop.hidden) return;
  clear(pop);

  const header = document.createElement("div");
  header.className = "popover-header";
  const title = document.createElement("strong");
  title.textContent = t("Model Telemetry & Config");
  const healthPill = document.createElement("span");
  healthPill.className = `health-pill ${health}`;
  const healthText = health === "recovering"
    ? t("Recovering")
    : health === "error"
      ? t("Error")
      : health === "degraded"
        ? t("Degraded")
        : t("Stable");
  healthPill.textContent = healthText;
  header.append(title, healthPill);
  pop.appendChild(header);

  if (metrics?.health_detail) {
    const detailBanner = document.createElement("div");
    detailBanner.className = `telemetry-banner ${health}`;
    detailBanner.textContent = metrics.health_detail;
    pop.appendChild(detailBanner);
  }

  const grid = document.createElement("div");
  grid.className = "telemetry-grid";
  const stats = [
    {
      label: t("Output Speed"),
      value: metrics?.tokens_per_sec ? `${Number(metrics.tokens_per_sec).toFixed(1)} tok/s` : "—",
    },
    {
      label: t("TTFT"),
      value: formatDurationMs(metrics?.ttft_ms),
    },
    {
      label: t("Latency"),
      value: formatDurationMs(metrics?.latency_ms),
    },
    {
      label: t("Cache Hit"),
      value: typeof metrics?.cache_hit_pct === "number"
        ? `${metrics.cache_hit_pct.toFixed(0)}%${typeof metrics.session_cache_hit_pct === "number" ? ` (${metrics.session_cache_hit_pct.toFixed(0)}%)` : ""}`
        : "—",
    },
    {
      label: t("Reasoning"),
      value: formatDurationMs(metrics?.reasoning_ms),
    },
    {
      label: t("Auto-Recovered"),
      value: `${metrics?.recovered_errors || 0} / ${metrics?.total_requests || 0}`,
    },
  ];
  stats.forEach((item) => {
    const cell = document.createElement("div");
    cell.className = "telemetry-stat";
    const k = document.createElement("span");
    k.className = "telemetry-stat-label";
    k.textContent = item.label;
    const v = document.createElement("strong");
    v.className = "telemetry-stat-val";
    v.textContent = item.value;
    cell.append(k, v);
    grid.appendChild(cell);
  });
  pop.appendChild(grid);

  if (metrics && (metrics.connection_retries || metrics.output_retries || metrics.prompt_tokens)) {
    const foot = document.createElement("div");
    foot.className = "context-meta-line";
    const parts = [];
    if (metrics.prompt_tokens) {
      parts.push(`${t("Prompt")}: ${formatTokensShort(metrics.prompt_tokens)}`);
    }
    if (metrics.completion_tokens) {
      parts.push(`${t("Output")}: ${formatTokensShort(metrics.completion_tokens)}`);
    }
    if (metrics.connection_retries) {
      parts.push(`${t("Net retries")}: ${metrics.connection_retries}`);
    }
    if (metrics.output_retries) {
      parts.push(`${t("Output retries")}: ${metrics.output_retries}`);
    }
    foot.textContent = parts.join(" · ");
    pop.appendChild(foot);
  }

  const cfgBox = document.createElement("div");
  cfgBox.className = "telemetry-config-box";
  const cfgTitle = document.createElement("div");
  cfgTitle.className = "telemetry-config-title";
  cfgTitle.textContent = t("Generation Parameters");
  cfgBox.appendChild(cfgTitle);

  const cfgRow = document.createElement("div");
  cfgRow.className = "telemetry-config-row";

  const tempWrap = document.createElement("label");
  tempWrap.className = "telemetry-field";
  const tempLbl = document.createElement("span");
  tempLbl.textContent = t("Temperature");
  const tempInput = document.createElement("input");
  tempInput.type = "number";
  tempInput.step = "0.1";
  tempInput.min = "0";
  tempInput.max = "2";
  tempInput.placeholder = t("Auto");
  tempInput.value = state.settings.temperature !== "" && state.settings.temperature != null
    ? String(state.settings.temperature)
    : "";
  tempWrap.append(tempLbl, tempInput);

  const maxWrap = document.createElement("label");
  maxWrap.className = "telemetry-field";
  const maxLbl = document.createElement("span");
  maxLbl.textContent = t("Max Tokens");
  const maxInput = document.createElement("input");
  maxInput.type = "number";
  maxInput.step = "256";
  maxInput.min = "256";
  maxInput.max = "131072";
  maxInput.placeholder = t("Auto");
  maxInput.value = state.settings.maxTokens !== "" && state.settings.maxTokens != null
    ? String(state.settings.maxTokens)
    : "";
  maxWrap.append(maxLbl, maxInput);

  cfgRow.append(tempWrap, maxWrap);
  cfgBox.appendChild(cfgRow);

  const cfgActions = document.createElement("div");
  cfgActions.className = "telemetry-config-actions";

  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "compact-action-btn secondary";
  resetBtn.textContent = t("Reset");
  resetBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    state.settings.temperature = "";
    state.settings.maxTokens = "";
    saveSettings();
    refreshPilotRuntime({ applyConfig: true, force: true });
    renderAgentControls();
  });

  const applyBtn = document.createElement("button");
  applyBtn.type = "button";
  applyBtn.className = "compact-action-btn";
  applyBtn.textContent = t("Apply");
  applyBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    const rawTemp = tempInput.value.trim();
    const rawMax = maxInput.value.trim();
    const parsedTemp = rawTemp === "" ? "" : Number(rawTemp);
    const parsedMax = rawMax === "" ? "" : Number.parseInt(rawMax, 10);
    state.settings.temperature = (parsedTemp !== "" && Number.isFinite(parsedTemp) && parsedTemp >= 0 && parsedTemp <= 2)
      ? parsedTemp
      : "";
    state.settings.maxTokens = (parsedMax !== "" && Number.isFinite(parsedMax) && parsedMax >= 256 && parsedMax <= 131072)
      ? parsedMax
      : "";
    saveSettings();
    refreshPilotRuntime({ applyConfig: true, force: true });
    closeAllPopovers();
    renderAgentControls();
  });

  cfgActions.append(resetBtn, applyBtn);
  cfgBox.appendChild(cfgActions);
  pop.appendChild(cfgBox);
}

export function renderAgentControls() {
  renderModelTriggerAndPopover();
  renderThinkingTriggerAndPopover();
  renderContextTriggerAndPopover();
  renderTelemetryTriggerAndPopover();
}

export function bindAgentControls() {
  maybe("pilotModelTrigger")?.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePopover("model");
  });
  maybe("thinkingTrigger")?.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePopover("thinking");
  });
  maybe("contextMeterTrigger")?.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePopover("context");
  });
  maybe("telemetryTrigger")?.addEventListener("click", (e) => {
    e.stopPropagation();
    togglePopover("telemetry");
  });
  maybe("reasoningEffortSelect")?.addEventListener("change", (e) => {
    setReasoningEffort(e.target.value, { apply: true });
  });

  ["pilotModelPopover", "thinkingPopover", "contextPopover", "telemetryPopover"].forEach((id) => {
    maybe(id)?.addEventListener("click", (e) => e.stopPropagation());
  });

  document.addEventListener("click", (e) => {
    if (!openPopover) return;
    if (e.target.closest(".composer-popover") || e.target.closest(".composer-pill") || e.target.closest(".composer-ghost-metric")) {
      return;
    }
    closeAllPopovers();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && openPopover) {
      closeAllPopovers();
    }
  });
  window.addEventListener("robonix:i18n", () => renderAgentControls());
  renderAgentControls();
}
