import { $, clear, maybe, t } from "../core/dom.js";
import { collectSettings, saveSettings } from "../core/settings.js";
import { state } from "../core/state.js";
import { resolveModelBrand } from "./model_icons.js";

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
let lastPilotSessionId = "";
let runtimeGeneration = 0;
let metaEpoch = 0;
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

export { resolveModelBrand };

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

export function handleSessionChange(nextSessionId = state.sessionId) {
  const nextId = String(nextSessionId || "");
  if (nextId && nextId === lastPilotSessionId) return;
  lastPilotSessionId = nextId;
  runtimeGeneration += 1;
  metaEpoch += 1;
  lastRuntimeKey = "";
  state.pilotRuntime = null;
  state.compacting = false;
  renderAgentControls();
  refreshPilotRuntime({ force: true });
}

export function handlePilotMeta(meta) {
  if (!meta || typeof meta !== "object") return;
  const activeSession = String(state.activePilotSessionId || state.sessionId || "");
  if (activeSession) lastPilotSessionId = activeSession;
  metaEpoch += 1;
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
  const reqSessionId = String(settings.sessionId || "");
  if (reqSessionId && !lastPilotSessionId) lastPilotSessionId = reqSessionId;
  const key = `${settings.atlasEndpoint}|${settings.liaisonEndpoint}|${reqSessionId}|${settings.modelId || ""}|${settings.reasoningEffort || ""}|${settings.temperature ?? ""}|${settings.maxTokens ?? ""}`;
  if (!force && !applyConfig && key === lastRuntimeKey && state.pilotRuntime) return;
  if (runtimeFetchInFlight && !applyConfig) return;
  const reqGeneration = runtimeGeneration;
  const reqMetaEpoch = metaEpoch;
  runtimeFetchInFlight = true;
  try {
    const res = await fetch("/api/pilot/runtime", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ settings, applyConfig }),
    });
    const data = await res.json().catch(() => ({}));
    // Ignore stale responses if the user switched sessions while inspect was in flight.
    if (reqGeneration !== runtimeGeneration || String(collectSettings().sessionId || "") !== reqSessionId) {
      return;
    }
    if (data && data.supported && data.meta) {
      lastRuntimeKey = key;
      state.pilotRuntimeSupported = true;
      if (applyConfig || reqMetaEpoch === metaEpoch || !state.pilotRuntime) {
        state.pilotRuntime = data.meta;
      } else if (
        Array.isArray(data.meta.available_models)
        && data.meta.available_models.length > 0
        && (!Array.isArray(state.pilotRuntime.available_models) || state.pilotRuntime.available_models.length === 0)
      ) {
        state.pilotRuntime = { ...state.pilotRuntime, available_models: data.meta.available_models };
      }
      renderAgentControls();
    } else if (data && data.supported === false && data.ok !== false) {
      if (!state.pilotRuntime) {
        state.pilotRuntimeSupported = false;
        renderAgentControls();
      }
    }
  } catch (_) {
    // Non-fatal: keep last known runtime metadata across transient errors.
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

  const usageKnown = Boolean(ctx) && ((pct !== null && Boolean(win)) || used > 0);
  if (trigger) {
    trigger.classList.toggle("compacting", compacting);
    trigger.classList.toggle("unavailable", !compacting && !usageKnown);
    trigger.classList.toggle("warn", !compacting && pct !== null && pct >= 65 && pct < 85);
    trigger.classList.toggle("danger", !compacting && pct !== null && pct >= 85);
    trigger.title = win
      ? `${t("Context Window")}: ${formatTokensShort(used)} / ${formatTokensShort(win)} (${(pct ?? 0).toFixed(1)}%)`
      : usageKnown
        ? `${t("Context Window")}: ${formatTokensShort(used)} ${t("tokens")}`
        : t("Context usage unavailable");
  }
  if (pctEl) {
    if (compacting) {
      pctEl.textContent = t("Compacting...");
    } else if (pct !== null && win) {
      pctEl.textContent = `${Math.round(pct)}%`;
    } else if (used > 0) {
      pctEl.textContent = `${formatTokensShort(used)}`;
    } else {
      pctEl.textContent = "—";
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
  } else if (usageKnown) {
    totalBadge.textContent = `${formatTokensShort(used)} ${t("tokens")}`;
  } else {
    totalBadge.textContent = t("Unavailable");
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
  const health = ["stable", "recovering", "degraded", "error"].includes(metrics?.health)
    ? metrics.health
    : "unknown";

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
        : health === "stable"
          ? t("Stable")
          : t("Unknown");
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
  window.addEventListener("robonix:theme", () => renderAgentControls());
  renderAgentControls();
}
