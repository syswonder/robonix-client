/// Perception page: one view on the stage, picked from the sidebar. The sidebar
/// groups every source into cameras / map / status / other, each led by a
/// preset that combines the group; every source also has its own view.

function perceptionRenderSettings(entry, stage) {
  const source = perceptionSourceOf(entry);
  if (!source?.render_kinds?.length) return;
  const settings = gatewayEl("details", "render-settings");
  settings.append(gatewayEl("summary", "perception-chip", t("Rendering")));
  const form = gatewayEl("form", "render-settings-form");
  const label = gatewayEl("label", "", t("Render kind"));
  const select = gatewayEl("select");
  select.setAttribute("aria-label", t("Render kind"));
  select.append(new Option(t("Automatic"), ""));
  for (const kind of source.render_kinds) select.append(new Option(t(perceptionRoleLabels[kind] || kind), kind));
  select.value = source.render_kind || "";
  label.append(select);
  const mappingLabel = gatewayEl("label", "", t("Field mapping (JSON)"));
  const mapping = gatewayEl("textarea");
  mapping.setAttribute("aria-label", t("Field mapping (JSON)"));
  mapping.placeholder = '{"pose":"robot_pose"}';
  mapping.value = source.render_mapping || "{}";
  mapping.rows = 4;
  mappingLabel.append(mapping);
  const help = gatewayEl("p", "render-help", t("Map renderer fields to source paths. $ selects a nested message."));
  const fields = (source.message_fields || []).map((field) => field.name).join(", ");
  if (fields) help.append(document.createTextNode(" " + t("Source fields") + ": " + fields));
  const saved = gatewayRenderPreferences()[gatewayRenderIdentity(source)] || {};
  const limits = gatewayPerception.catalog?.stream_limits || {};
  const tuning = [];
  let fpsSelect = null;
  let qualitySelect = null;
  if (source.render_kinds.includes("rgb")) {
    const fpsMax = Number(limits.fps_max) > 0 ? Number(limits.fps_max) : 30;
    // The publisher's measured rate is the real ceiling: asking for more would
    // only repeat the same frame.
    const measured = Number(source.sample_rate_hz);
    const feasible = measured > 0 ? Math.min(fpsMax, measured) : fpsMax;
    const fpsOptions = [5, 10, 15, 30].filter((value) => value <= feasible + 0.5);
    if (!fpsOptions.length) fpsOptions.push(Math.max(1, Math.round(feasible)));
    if (saved.fps && !fpsOptions.includes(Number(saved.fps))) fpsOptions.push(Number(saved.fps));
    fpsOptions.sort((a, b) => a - b);
    const fpsLabel = gatewayEl("label", "", t("Stream FPS"));
    fpsSelect = gatewayEl("select");
    fpsSelect.setAttribute("aria-label", t("Stream FPS"));
    fpsSelect.append(new Option(t("Default"), ""));
    for (const value of fpsOptions) fpsSelect.append(new Option(String(value), String(value)));
    fpsSelect.value = saved.fps ? String(saved.fps) : "";
    fpsLabel.append(fpsSelect);
    const qualityMax = Number(limits.quality_max) > 0 ? Number(limits.quality_max) : 95;
    const qualityOptions = [40, 60, 80, 95].filter((value) => value <= qualityMax);
    if (!qualityOptions.length) qualityOptions.push(qualityMax);
    const qualityLabel = gatewayEl("label", "", t("JPEG quality"));
    qualitySelect = gatewayEl("select");
    qualitySelect.setAttribute("aria-label", t("JPEG quality"));
    qualitySelect.append(new Option(t("Default"), ""));
    for (const value of qualityOptions) qualitySelect.append(new Option(String(value), String(value)));
    qualitySelect.value = saved.quality ? String(saved.quality) : "";
    qualityLabel.append(qualitySelect);
    tuning.push(fpsLabel, qualityLabel);
    if (measured > 0) {
      tuning.push(gatewayEl("p", "render-help",
        t("Source publishes about {fps} fps", { fps: measured.toFixed(1) })));
    }
  }
  const result = gatewayEl("p", "render-result");
  result.setAttribute("role", "status");
  const apply = gatewayEl("button", "perception-chip", t("Apply view"));
  apply.type = "submit";
  const exportButton = gatewayEl("button", "perception-chip", t("Export configuration"));
  exportButton.type = "button";
  const importButton = gatewayEl("button", "perception-chip", t("Import configuration"));
  importButton.type = "button";
  importButton.title = t("Imported entries replace matching settings");
  const file = document.createElement("input");
  file.type = "file";
  file.accept = "application/json,.json";
  file.hidden = true;
  file.setAttribute("aria-label", t("Import configuration file"));
  exportButton.addEventListener("click", async () => {
    try {
      const response = await fetch("/api/interface-config");
      if (!response.ok) throw new Error(t("Configuration unavailable"));
      const url = URL.createObjectURL(new Blob([JSON.stringify(await response.json(), null, 2)], { type: "application/json" }));
      const link = document.createElement("a");
      link.href = url;
      link.download = "robonix-interface-config.json";
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { result.textContent = error.message; }
  });
  importButton.addEventListener("click", () => file.click());
  file.addEventListener("change", async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    try {
      if (selected.size > 1024 * 1024) throw new Error(t("Configuration exceeds 1 MiB"));
      const response = await fetch("/api/interface-config/import", { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(JSON.parse(await selected.text())) });
      if (!response.ok) throw new Error(t("Invalid configuration"));
      gatewayInterfaceConfig = await response.json();
      if (gatewayPerception.catalog) applyWorkspaceCatalog(gatewayPerception.catalog);
    } catch (error) { result.textContent = error.message || t("Invalid configuration"); }
    finally { file.value = ""; }
  });
  form.append(label, mappingLabel, help, ...tuning, apply, exportButton, importButton, file, result);
  settings.append(form);
  gatewayById("perceptionStageActions").append(settings);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    apply.disabled = true;
    result.textContent = t("Checking sample...");
    try {
      const preference = {};
      if (select.value) {
        preference.kind = select.value;
        preference.mapping = mapping.value.trim() || "{}";
      }
      if (fpsSelect?.value) preference.fps = Number(fpsSelect.value);
      if (qualitySelect?.value) preference.quality = Number(qualitySelect.value);
      if (preference.kind) {
        const candidate = gatewayRenderSource(source, preference);
        const response = await fetch(gatewaySourcePath(candidate.snapshot_path, source.id, "snapshot"), { signal: stage.signal });
        if (!response.ok) {
          const error = await response.json();
          throw new Error(error.detail || t("Source unavailable"));
        }
        await response.arrayBuffer();
      }
      const preferences = gatewayRenderPreferences();
      const key = gatewayRenderIdentity(source);
      if (Object.keys(preference).length) preferences[key] = preference;
      else delete preferences[key];
      const bounded = Object.fromEntries(Object.entries(preferences).slice(-200));
      await gatewayUpdateInterfaceConfig(config => { config.perception = bounded; });
      applyWorkspaceCatalog(gatewayPerception.catalog);
    } catch (error) {
      if (!stage.signal.aborted) result.textContent = error.message;
    } finally { apply.disabled = false; }
  });
}

const perceptionGroupsKey = "robonix.perception.groups";
const perceptionSidebarKey = "robonix.perception.sidebar";
const perceptionNarrowMedia = window.matchMedia("(max-width: 1100px)");

const perceptionGroupDefs = [
  { id: "cameras", label: "Cameras", preset: null, color: "#38bdf8" },
  { id: "map", label: "Map", preset: "Map", color: "#34d399" },
  { id: "status", label: "Status", preset: "Status", color: "#aa7bec" },
  { id: "other", label: "Other", preset: null, color: "#94a3b8" },
];

const perceptionRoleGroup = {
  rgb: "cameras", depth: "cameras", snapshot: "cameras", "snapshot-depth": "cameras",
  occupancy_grid: "map", pointcloud: "map", scan2d: "map", pose: "map", odometry: "map",
  joints: "status", imu: "status", gripper: "status", hand: "status",
};

const perceptionRoleLabels = {
  gnss: "GNSS", rgb: "RGB camera", depth: "Depth camera", snapshot: "Snapshot camera", "snapshot-depth": "Depth snapshot",
  occupancy_grid: "Occupancy grid", pointcloud: "Point cloud", scan2d: "Laser scan", pose: "Pose", odometry: "Odometry",
  joints: "Joints", imu: "IMU", gripper: "Gripper", hand: "Hand", fields: "Fields",
};

const perceptionRoleOrder = [
  "rgb", "depth", "snapshot", "snapshot-depth", "occupancy_grid", "pointcloud", "scan2d", "pose", "odometry",
  "joints", "hand", "gripper", "imu", "fields",
];

const perceptionStatusText = {
  ready: "Available", stale: "Last sample expired", waiting: "Waiting", idle: "Not subscribed", down: "Down", empty: "Empty",
};

const perceptionIcons = {
  "preset-cameras": '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>',
  rgb: '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
  depth: '<path d="M2 6c.6.5 1.2 1 2.5 1C7 7 7 5 9.5 5c2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/><path d="M2 12c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/><path d="M2 18c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 2.6 0 2.4 2 5 2 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/>',
  snapshot: '<circle cx="12" cy="12" r="10"/><path d="m14.31 8 5.74 9.94"/><path d="M9.69 8h11.48"/><path d="m7.38 12 5.74-9.94"/><path d="M9.69 16 3.95 6.06"/><path d="M14.31 16H2.83"/><path d="m16.62 12-5.74 9.94"/>',
  "snapshot-depth": '<circle cx="12" cy="12" r="10"/><path d="m14.31 8 5.74 9.94"/><path d="M9.69 8h11.48"/><path d="m7.38 12 5.74-9.94"/><path d="M9.69 16 3.95 6.06"/><path d="M14.31 16H2.83"/><path d="m16.62 12-5.74 9.94"/>',
  "preset-map": '<path d="M14.1 5.6a2 2 0 0 0 1.8 0l3.7-1.9A1 1 0 0 1 21 4.6v12.8a1 1 0 0 1-.6.9l-4.5 2.3a2 2 0 0 1-1.8 0l-4.2-2.1a2 2 0 0 0-1.8 0l-3.7 1.9A1 1 0 0 1 3 19.4V6.6a1 1 0 0 1 .6-.9l4.5-2.3a2 2 0 0 0 1.8 0z"/><path d="M15 5.8v15"/><path d="M9 3.2v15"/>',
  occupancy_grid: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/><path d="M9 3v18"/><path d="M15 3v18"/>',
  pointcloud: '<circle cx="5" cy="17" r="1.6"/><circle cx="10" cy="12" r="1.6"/><circle cx="6" cy="7" r="1.6"/><circle cx="14" cy="18" r="1.6"/><circle cx="16" cy="6" r="1.6"/><circle cx="19" cy="13" r="1.6"/><circle cx="12" cy="3" r="1.6"/>',
  scan2d: '<path d="M19.07 4.93A10 10 0 0 0 6.99 3.34"/><path d="M4 6h.01"/><path d="M2.29 9.62A10 10 0 1 0 21.31 8.35"/><path d="M16.24 7.76A6 6 0 1 0 8.23 16.67"/><path d="M12 18h.01"/><path d="M17.99 11.66A6 6 0 0 1 15.77 16.67"/><circle cx="12" cy="12" r="2"/><path d="m13.41 10.59 5.66-5.66"/>',
  pose: '<polygon points="3 11 22 2 13 21 11 13 3 11"/>',
  odometry: '<polygon points="3 11 22 2 13 21 11 13 3 11"/>',
  "preset-status": '<path d="m12 14 4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
  joints: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="8" y1="20" y2="20"/><line x1="3" x2="3" y1="16" y2="20"/><line x1="21" x2="21" y1="8" y2="12"/><line x1="3" x2="3" y1="8" y2="12"/>',
  hand: '<path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2"/><path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2"/><path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
  gripper: '<path d="M18 11V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2"/><path d="M14 10V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v2"/><path d="M10 10.5V6a2 2 0 0 0-2-2a2 2 0 0 0-2 2v8"/><path d="M18 8a2 2 0 1 1 4 0v6a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"/>',
  imu: '<circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/>',
  fields: '<path d="M12 3v18"/><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M3 15h18"/>',
};

const perceptionMapLayers = [
  { id: "grid", label: "Grid and costmap", roles: ["occupancy_grid"] },
  { id: "pointcloud", label: "Point cloud", roles: ["pointcloud"] },
  { id: "scan2d", label: "Laser scan", roles: ["scan2d"] },
  { id: "pose", label: "Pose and trail", roles: ["pose", "odometry"] },
  { id: "scene", label: "Scene objects and regions", roles: [] },
];

const perceptionDegrees = (radians) => (radians * 180 / Math.PI).toFixed(1) + "°";

function perceptionIcon(role, className) {
  const node = gatewayEl("span", className);
  node.setAttribute("aria-hidden", "true");
  node.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" '
    + 'stroke-linecap="round" stroke-linejoin="round">' + (perceptionIcons[role] || perceptionIcons.fields) + "</svg>";
  return node;
}

function perceptionStatusOf(status) {
  return ["ready", "stale", "waiting", "idle"].includes(status) ? status : "down";
}

/// Sources are lazy: the gateway opens one only when something asks for it
/// and closes it again after a while without a reader. A detached image is
/// the cheapest knock.
const perceptionWakeInFlight = new Map();

function perceptionSchedulePoll(delayMs = 2000) {
  gatewayScheduleCatalog(gatewayPerception, perceptionPollCatalog, delayMs);
}

function perceptionWake(source) {
  const snapshot = gatewaySourcePath(source.snapshot_path, source.id, "snapshot");
  if (!snapshot) return;
  const now = Date.now();
  const lastWake = perceptionWakeInFlight.get(source.id) || 0;
  if (now - lastWake < 900) return;
  perceptionWakeInFlight.set(source.id, now);
  const knock = new Image();
  knock.onload = knock.onerror = () => {
    if (perceptionWakeInFlight.get(source.id) === now) perceptionWakeInFlight.delete(source.id);
  };
  knock.src = gatewayCacheBust(snapshot);
  if (gatewayPerception.request && !gatewayPerception.request.signal.aborted) {
    perceptionSchedulePoll(350);
  }
}

/// POST a read-only query through the gateway. Null when it was rejected.
async function perceptionInvoke(stage, query, body) {
  try {
    const url = gatewayPath(query.invoke_path);
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: stage.signal,
    });
    if (!response.ok) throw new Error("Rejected");
    return await response.json();
  } catch (_) {
    return null;
  }
}

// ── Sidebar entries ────────────────────────────────────────────────────────

function perceptionBuildEntries(catalog) {
  const sources = Array.isArray(catalog.sources) ? catalog.sources : [];
  const queries = catalog.discovery_ok ? (catalog.queries || []) : [];
  const singles = [
    ...sources,
    ...queries.filter(query => ["snapshot", "snapshot-depth"].includes(perceptionRole(query))),
  ].map((item) => {
    const role = perceptionRole(item);
    return {
      id: (item.kind === "query" ? "query:" : "source:") + item.id,
      role,
      typeLabel: item.contract_id === "robonix/service/navigation/costmap" && role === "occupancy_grid"
        ? "Costmap" : perceptionRoleLabels[role] || role,
      title: item.title || item.id,
      status: item.status,
      sourceId: item.kind === "query" ? null : item.id,
      queryId: item.kind === "query" ? item.id : null,
      group: perceptionRoleGroup[role] || "other",
    };
  });
  gatewayPerception.sceneQueries = {
    objects: queries.find((query) => query.contract_id.endsWith("/scene/list_objects") && query.invoke_path),
    regions: queries.find((query) => query.contract_id.endsWith("/scene/list_regions") && query.invoke_path),
  };
  return perceptionGroupDefs.map((group) => {
    const items = singles.filter((item) => item.group === group.id)
      .sort((a, b) => perceptionRoleOrder.indexOf(a.role) - perceptionRoleOrder.indexOf(b.role)
        || a.title.localeCompare(b.title));
    let preset = null;
    const hasMap = group.id === "map" && catalog.discovery_ok
      && (items.length > 0 || Boolean(gatewayPerception.sceneQueries.objects || gatewayPerception.sceneQueries.regions));
    if (group.preset && ((group.id === "map" && hasMap) || (group.id === "status" && items.length))) {
      const statuses = items.map((item) => item.status);
      const mapReady = group.id === "map"
        && (statuses.includes("ready") || Boolean(gatewayPerception.sceneQueries.objects || gatewayPerception.sceneQueries.regions));
      preset = {
        id: "preset:" + group.id,
        role: "preset-" + group.id,
        title: t(group.preset),
        preset: true,
        group: group.id,
        status: statuses.includes("ready") || mapReady ? "ready"
          : statuses.includes("idle") ? "idle" : statuses.includes("waiting") ? "waiting"
            : statuses.includes("stale") ? "stale" : "down",
      };
    }
    return { ...group, preset, items };
  });
}

function perceptionFindEntry(id) {
  for (const group of gatewayPerception.entries || []) {
    if (group.preset?.id === id) return group.preset;
    const item = group.items.find((entry) => entry.id === id);
    if (item) return item;
  }
  return null;
}

function perceptionDefaultEntry() {
  const groups = gatewayPerception.entries;
  const cameras = groups.find(group => group.id === "cameras")?.items || [];
  const presets = groups.map(group => group.preset).filter(Boolean);
  const sources = groups.flatMap(group => group.items);
  return cameras.find(item => item.status === "ready")
    || cameras.find(item => item.status === "idle")
    || presets.find(item => item.status === "ready")
    || sources.find(item => item.status === "ready")
    || presets.find(item => item.status === "idle")
    || cameras[0] || presets[0] || sources[0] || null;
}

function perceptionSourceOf(entry) {
  return gatewayPerception.sources.find((source) => source.id === entry.sourceId) || null;
}

function perceptionQueryOf(entry) {
  return (gatewayPerception.catalog?.queries || []).find((query) => query.id === entry.queryId) || null;
}

function perceptionSetLight(light, status) {
  const state = perceptionStatusOf(status);
  light.dataset.state = state;
  light.querySelector(".perception-light-text").textContent = t(perceptionStatusText[state]);
  light.title = t(perceptionStatusText[state]);
}

/// Dot plus label. When a stage is given the light keeps tracking its source.
function perceptionLight(stage, source) {
  const light = gatewayEl("span", "perception-light");
  light.append(gatewayEl("i", "perception-light-dot"), gatewayEl("span", "perception-light-text"));
  perceptionSetLight(light, source?.status);
  if (stage && source) stage.lights.push({ id: source.id, set: (status) => perceptionSetLight(light, status) });
  return light;
}

function perceptionIsPinnable(item) {
  if (!item) return false;
  if (item.sourceId) return true;
  return item.id === "preset:map" || item.id === "preset:status";
}

function perceptionRow(item) {
  const row = gatewayEl("div", "perception-row" + (item.preset ? " preset" : ""));
  row.dataset.viewId = item.id;
  row.title = item.preset ? t("Everything in this group on one stage")
    : t(item.typeLabel);
  const mainBtn = gatewayEl("button", "perception-row-main");
  mainBtn.type = "button";
  mainBtn.append(
    perceptionIcon(item.role, "perception-row-icon"),
    gatewayEl("span", "perception-row-name", item.title),
    perceptionLight(),
  );
  mainBtn.addEventListener("click", () => {
    perceptionSelect(item.id);
    if (perceptionNarrowMedia.matches) perceptionToggleDrawer(false);
  });
  row.append(mainBtn);

  if (perceptionIsPinnable(item)) {
    const pinBtn = gatewayEl("button", "perception-pin-btn");
    pinBtn.type = "button";
    pinBtn.setAttribute("aria-pressed", "false");
    pinBtn.title = t("Pin to right of main view");
    pinBtn.setAttribute("aria-label", t("Pin to right of main view"));
    pinBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/></svg>';
    pinBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      cockpitBridge.control.togglePinEntry?.(item);
    });
    row.append(pinBtn);
  }
  gatewayPerception.rows.set(item.id, row);
  return row;
}

function perceptionRenderSidebar(force = false) {
  const list = gatewayById("perceptionViewList");
  const groups = gatewayPerception.entries;
  const signature = groups.map((group) => group.id + ":" + group.preset?.id + ":"
    + group.items.map((item) => item.id + item.role + item.title).join(",")).join("|");
  if (force || list.dataset.signature !== signature) {
    list.dataset.signature = signature;
    list.replaceChildren();
    gatewayPerception.rows = new Map();
    for (const group of groups) {
      if (!group.preset) continue;
      const row = perceptionRow(group.preset);
      row.style.setProperty("--group", group.color);
      list.append(row);
    }
    if (gatewayPerception.rows.size && groups.some(group => group.items.length)) {
      list.append(gatewayEl("h3", "perception-source-heading", t("Data sources")));
    }
    for (const group of groups) {
      if (!group.items.length) continue;
      const section = gatewayEl("section", "perception-group");
      section.dataset.group = group.id;
      section.style.setProperty("--group", group.color);
      const head = gatewayEl("button", "perception-group-head");
      head.type = "button";
      const chevron = gatewayEl("span", "perception-group-chevron");
      chevron.setAttribute("aria-hidden", "true");
      chevron.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
      head.append(
        gatewayEl("span", "perception-group-name", t(group.label)),
        gatewayEl("span", "perception-group-count", String(group.items.length)),
        chevron,
      );
      head.addEventListener("click", () => perceptionToggleGroup(group.id));
      const body = gatewayEl("div", "perception-group-body");
      for (const item of group.items) body.append(perceptionRow(item));
      section.append(head, body);
      list.append(section);
    }
    gatewayById("perceptionViewCount").textContent = String(gatewayPerception.rows.size);
    if (!gatewayPerception.rows.size) {
      list.append(gatewayEl("div", "perception-views-empty", t("No views declared")));
    }
  }
  perceptionApplyCollapsed();
  perceptionUpdateRows();
}

function perceptionUpdateRows() {
  const usePerceptionStage = isPerceptionStageHost();
  const activeControlMain = typeof gatewayControl !== "undefined" && !usePerceptionStage
    ? controlClassifySources(gatewayControl.catalog?.sources || [], workspacePreferences().mainSourceId).mainSource?.id
    : null;
  const selected = usePerceptionStage
    ? gatewayPerception.selected
    : (activeControlMain ? "source:" + activeControlMain : null);
  for (const [id, row] of gatewayPerception.rows) {
    const item = perceptionFindEntry(id);
    if (!item) continue;
    row.classList.toggle("on", id === selected);
    row.setAttribute("aria-current", id === selected ? "true" : "false");
    const light = row.querySelector(".perception-light");
    if (light) perceptionSetLight(light, item.status);
    const pinBtn = row.querySelector(".perception-pin-btn");
    if (pinBtn) {
      const pinned = Boolean(cockpitBridge.control.isEntryInRail?.(item));
      pinBtn.classList.toggle("on", pinned);
      pinBtn.setAttribute("aria-pressed", String(pinned));
      const label = t(pinned ? "Remove from right of main view" : "Pin to right of main view");
      pinBtn.title = label;
      pinBtn.setAttribute("aria-label", label);
    }
  }
  for (const section of gatewayById("perceptionViewList").children) {
    const group = gatewayPerception.entries.find((entry) => entry.id === section.dataset.group);
    if (!group) continue;
    const inside = group.items.some((item) => item.id === selected);
    section.classList.toggle("current", Boolean(inside));
    const light = section.querySelector(".perception-group-light");
    if (light) perceptionSetLight(light, group.preset ? group.preset.status
      : (group.items.some((item) => item.status === "ready") ? "ready" : group.items[0]?.status));
  }
}

function perceptionToggleGroup(id) {
  const collapsed = gatewayPerception.collapsed;
  gatewayPerception.collapsed = collapsed.includes(id)
    ? collapsed.filter((entry) => entry !== id) : [...collapsed, id];
  try {
    localStorage.setItem(perceptionGroupsKey, JSON.stringify(gatewayPerception.collapsed));
  } catch (_) { /* private browsing */ }
  perceptionApplyCollapsed();
}

function perceptionApplyCollapsed() {
  const collapsed = gatewayPerception.collapsed;
  for (const section of gatewayById("perceptionViewList").querySelectorAll(".perception-group")) {
    const isCollapsed = collapsed.includes(section.dataset.group);
    section.classList.toggle("collapsed", isCollapsed);
    section.querySelector(".perception-group-head")?.setAttribute("aria-expanded", String(!isCollapsed));
  }
}

// ── Stage plumbing ─────────────────────────────────────────────────────────

function perceptionEvery(stage, fn, ms) {
  const run = () => {
    if (gatewayPerception.stage === stage && !document.hidden) fn();
  };
  stage.timers.push(setInterval(run, ms));
  run();
}

function perceptionFrame(main, className, entry) {
  const frame = gatewayEl("div", "perception-view " + className);
  frame.dataset.viewId = entry.id;
  if (entry.sourceId) frame.dataset.sourceId = entry.sourceId;
  main.append(frame);
  return frame;
}

/// Overlay shown while a view has nothing to display yet.
function perceptionStatePanel(parent) {
  const panel = gatewayEl("div", "perception-view-state");
  const title = gatewayEl("strong");
  const sub = gatewayEl("span");
  const text = gatewayEl("p");
  panel.append(title, sub, text);
  panel.hidden = true;
  parent.append(panel);
  return {
    panel,
    show(source, reason) {
      const status = ["ready", "stale"].includes(source.status) ? "waiting" : perceptionStatusOf(source.status);
      title.textContent = t({ idle: "Connecting", waiting: "Waiting for data", down: "Unavailable" }[status]);
      sub.textContent = source.title || source.id || "";
      const sampleState = gatewaySourceSampleState(source);
      if (!reason && ["expired", "invalid"].includes(sampleState)) {
        text.textContent = [gatewaySourceSampleStateText(source), perceptionSampleAgeText(0, source),
          source.reason && t(source.reason)].filter(Boolean).join(" · ");
      } else {
        text.textContent = reason || t(status === "idle"
          ? "The gateway opens a source only when something asks for it; the first frame is on its way."
          : status === "waiting" ? "The gateway has not received a sample for this contract yet."
            : source.reason || "This contract is not reachable from the host.");
      }
      panel.dataset.state = status;
      panel.hidden = false;
    },
    hide() {
      panel.hidden = true;
    },
  };
}

function perceptionActivateMainHost() {
  const camBox = gatewayById("controlCamera");
  if (camBox) {
    for (const img of camBox.querySelectorAll("img")) img.removeAttribute("src");
    camBox.hidden = true;
  }
  const mainSensor = gatewayById("controlMainSensor");
  if (mainSensor) {
    mainSensor.hidden = true;
    mainSensor.replaceChildren();
    delete mainSensor.dataset.sourceId;
  }
  const main = gatewayById("gatewayMain");
  if (main) main.hidden = false;
}

function perceptionMountStage(entry) {
  perceptionTeardownStage();
  if (typeof gatewayControl !== "undefined") gatewayControl.stageHost = "perception";
  perceptionActivateMainHost();
  const main = gatewayById("gatewayMain");
  main.replaceChildren();
  gatewayById("perceptionStageActions").replaceChildren();

  if (!entry) return;
  const stage = gatewayPerception.stage = {
    id: entry.id, controller: new AbortController(), views: [], timers: [], observers: [], lights: [], refreshers: [], themeRepaints: [], objectUrls: new Set(),
  };
  stage.signal = stage.controller.signal;
  const mount = entry.preset ? perceptionPresets[entry.role.slice(7)] : (perceptionSingles[entry.role] || perceptionMountGeneric);
  mount(entry, main, stage);
  perceptionRenderSettings(entry, stage);
  stage.signature = perceptionStageSignature(entry);
  perceptionEvery(stage, () => perceptionRefreshStage(stage), 1000);
  perceptionUpdateStageChrome(entry);
  if (typeof gatewayControl !== "undefined" && gatewayControl.catalog) {
    cockpitBridge.control.renderSensors?.();
  }
}

function perceptionRefreshStage(stage) {
  const entry = perceptionFindEntry(stage.id);
  if (entry) perceptionUpdateStageChrome(entry);
  for (const light of stage.lights) {
    const source = gatewayPerception.sources.find((item) => item.id === light.id);
    if (source) light.set(source.status);
  }
  stage.refresh?.();
  for (const refresh of stage.refreshers) refresh();
}

function perceptionTeardownStage() {
  const stage = gatewayPerception.stage;
  if (!stage) return;
  gatewayPerception.stage = null;
  stage.controller.abort();
  stage.timers.forEach(clearInterval);
  stage.observers?.forEach((observer) => observer.disconnect());
  stage.objectUrls.forEach((url) => URL.revokeObjectURL(url));
  stage.views.forEach(gatewayCloseView);
  stage.dispose?.();
  stage.scene3d?.dispose();
  const main = gatewayById("gatewayMain");
  // Dropping the element is not enough: a live MJPEG image holds its
  // connection until the source is cleared, and the gateway keeps
  // forwarding for as long as somebody reads.
  for (const img of main.querySelectorAll("img")) img.removeAttribute("src");
  main.replaceChildren();
}

function perceptionSelect(id, persist = true) {
  const entry = perceptionFindEntry(id);
  if (!entry) return;
  if (typeof gatewayControl !== "undefined") {
    gatewayControl.stageHost = "perception";
  }
  gatewayPerception.selected = id;
  if (persist) {
    gatewayPerception.view = id;
    workspacePreferences().view = id;
    saveWorkspacePreferences();
  }
  if (gatewayPerception.stage?.id !== id) perceptionMountStage(entry);
  perceptionUpdateRows();
  perceptionUpdateStageChrome(entry);
}

function perceptionUpdateStageChrome(entry) {
  const pill = gatewayById("perceptionStageState");
  const meta = gatewayById("perceptionStageMeta");
  if (!entry) {
    gatewayById("perceptionStageTitle").textContent = t("No view");
    meta.textContent = "";
    meta.removeAttribute("data-sample-age");
    pill.textContent = t("Empty");
    pill.dataset.state = "empty";
    return;
  }
  gatewayById("perceptionStageTitle").textContent = entry.title;
  const group = gatewayPerception.entries.find((item) => item.id === entry.group);
  const details = entry.preset ? t("{count} sources", { count: group?.items.length || 0 }) : t(entry.typeLabel);
  const source = perceptionSourceOf(entry);
  const age = perceptionSampleAgeText(0, source);
  const sampleText = source?.sample_state ? gatewaySourceSampleStateText(source) : "";
  meta.toggleAttribute("data-sample-age", Boolean(age || sampleText));
  meta.textContent = [sampleText, age].filter(Boolean).join(" · ") || details;
  const state = perceptionStatusOf(entry.status);
  pill.textContent = t(perceptionStatusText[state]);
  pill.title = source ? gatewaySourceSummaryText(source) : "";
  pill.dataset.state = state;
}

function perceptionShowEmpty(reason) {
  perceptionTeardownStage();
  perceptionActivateMainHost();
  const main = gatewayById("gatewayMain");
  main.replaceChildren();
  const panel = gatewayEl("div", "perception-empty");
  const title = gatewayEl("strong", "perception-empty-title", t("No perception sources"));
  const text = gatewayEl("p", "perception-empty-text", reason || t("This robot declares no perception contracts."));
  const list = gatewayEl("ul", "perception-empty-list");
  for (const group of perceptionGroupDefs.filter((item) => item.preset)) {
    const row = gatewayEl("li");
    row.append(gatewayEl("span", "", t(group.label)), gatewayEl("span", "", t("Not declared")));
    list.append(row);
  }
  panel.append(title, text, list);
  main.append(panel);
  gatewayById("perceptionStageActions").replaceChildren();

  perceptionUpdateStageChrome(null);
}

/// The 3D bundle is a separate script; a failed load must not blank the page.
function perceptionCreateScene(host, stage) {
  if (!window.RobonixPerception3D) {
    stage.needs3d = true;
    host.append(gatewayEl("div", "perception-views-empty", t("3D view is unavailable")));
    return null;
  }
  stage.needs3d = false;
  const scene = stage.scene3d = window.RobonixPerception3D.create(host);
  scene.renderer.domElement.setAttribute("aria-label", t("3D view"));
  return scene;
}

function perceptionLegend(rows) {
  const legend = gatewayEl("div", "stage-legend");
  const cells = [];
  for (const [label, extra] of rows) {
    const row = gatewayEl("div", "stage-legend-row");
    const cell = gatewayEl("span", "stage-legend-value");
    row.append(gatewayEl("span", "stage-legend-label", label), cell, ...(extra ? [extra] : []));
    cells.push(cell);
    legend.append(row);
  }
  return { el: legend, cells };
}

function perceptionChip(text, pressed) {
  const chip = gatewayEl("button", "perception-chip", text);
  chip.type = "button";
  if (pressed !== null && pressed !== undefined) chip.setAttribute("aria-pressed", String(pressed));
  return chip;
}

// ── Shared renderers ───────────────────────────────────────────────────────

// Coordinates are transformed at the source timestamp, never at the current robot pose.
async function perceptionMapTransform(frame, stamp, signal, targetFrame = "map") {
  if (!frame || typeof frame !== "string") throw new Error(t("Missing coordinate frame"));
  if (frame === targetFrame) return { translation: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } };
  if (!Number.isInteger(stamp?.sec) || !Number.isInteger(stamp?.nanosec)
      || stamp.sec < 0 || stamp.nanosec < 0 || stamp.nanosec >= 1000000000
      || (stamp.sec === 0 && stamp.nanosec === 0)) throw new Error(t("Missing sample timestamp"));
  const params = new URLSearchParams({ source_frame: frame, target_frame: targetFrame, sec: stamp.sec, nanosec: stamp.nanosec });
  const response = await fetch("/api/gateway/v1/transforms?" + params, { signal, cache: "no-store" });
  if (!response.ok) throw new Error(t("Coordinate transform unavailable") + ": " + frame + " → " + targetFrame);
  const transform = await response.json();
  const values = ["x", "y", "z"].map(axis => transform.translation?.[axis]);
  const q = ["x", "y", "z", "w"].map(axis => transform.rotation?.[axis]);
  if (!values.every(Number.isFinite) || !q.every(Number.isFinite)
      || Math.abs(Math.hypot(...q) - 1) > 0.001) throw new Error(t("Invalid coordinate transform"));
  return transform;
}

function perceptionTransformPoint(transform, x, y, z = 0) {
  const q = transform.rotation, p = transform.translation;
  const tx = 2 * (q.y * z - q.z * y), ty = 2 * (q.z * x - q.x * z), tz = 2 * (q.x * y - q.y * x);
  return [x + q.w * tx + q.y * tz - q.z * ty + p.x,
    y + q.w * ty + q.z * tx - q.x * tz + p.y,
    z + q.w * tz + q.x * ty - q.y * tx + p.z];
}

function perceptionTransformPoints(transform, positions) {
  const result = new Float32Array(positions.length);
  const q = transform.rotation, p = transform.translation;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i], y = positions[i + 1], z = positions[i + 2];
    const tx = 2 * (q.y * z - q.z * y), ty = 2 * (q.z * x - q.x * z), tz = 2 * (q.x * y - q.y * x);
    result[i] = x + q.w * tx + q.y * tz - q.z * ty + p.x;
    result[i + 1] = y + q.w * ty + q.z * tx - q.x * tz + p.y;
    result[i + 2] = z + q.w * tz + q.x * ty - q.y * tx + p.z;
  }
  return result;
}

function perceptionTransformYaw(transform) {
  const q = transform.rotation;
  if (Math.abs(q.x) > 0.001 || Math.abs(q.y) > 0.001) throw new Error(t("Tilted coordinate transform is not supported for this layer"));
  return Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z));
}

function perceptionAlignPlanar(sample, transform) {
  const [x, y] = perceptionTransformPoint(transform, sample.x, sample.y);
  return { ...sample, x, y, yaw: sample.yaw + perceptionTransformYaw(transform) };
}

function perceptionSamplePose(sample) {
  const { x = 0, y = 0 } = sample.position || {};
  const { x: qx = 0, y: qy = 0, z: qz = 0, w: qw = 1 } = sample.orientation || {};
  return {
    x: Number(x) || 0,
    y: Number(y) || 0,
    yaw: Math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz)),
    linear: Number(sample.linear_velocity?.x) || 0,
    angular: Number(sample.angular_velocity?.z) || 0,
    frame: [sample.frame_id, sample.child_frame_id].filter(Boolean).join(" → "),
    stamp: sample.stamp ? sample.stamp.sec + "." + String(sample.stamp.nanosec ?? 0).padStart(9, "0") : "",
  };
}

function perceptionObserveResize(stage, target, onResize) {
  if (typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => {
    if (gatewayPerception.stage === stage) onResize();
  });
  observer.observe(target);
  stage.observers.push(observer);
}

function perceptionIsLightTheme() {
  return Boolean(
    (typeof window !== "undefined" && window.RobonixTheme?.isLight?.()) ||
      (typeof document !== "undefined" && document.documentElement?.getAttribute("data-theme") === "light"),
  );
}

function perceptionThemeColor(color, light = perceptionIsLightTheme()) {
  if (!light) return color;
  switch (color) {
    case "#fb7185": return "#e11d48";
    case "#34d399": return "#059669";
    case "#38bdf8": return "#0284c7";
    case "#60a5fa": return "#2563eb";
    case "#aa7bec": return "#7c3aed";
    default: return color;
  }
}

/// Rolling responsive line chart, one line per colour.
function perceptionSparkline(fallbackWidth, height, colors, stage = null) {
  const canvas = gatewayEl("canvas", "sparkline");
  canvas.style.width = "100%";
  canvas.style.height = height + "px";
  const lines = colors.map((color) => ({ color, values: [] }));
  const draw = () => {
    const width = canvas.clientWidth || fallbackWidth;
    if (!width) return;
    const light = perceptionIsLightTheme();
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
    }
    const context = canvas.getContext("2d");
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);

    const padX = 6;
    const padY = 8;
    const plotW = Math.max(1, width - padX * 2);
    const plotH = Math.max(1, height - padY * 2);

    // Subtle horizontal gridlines
    context.lineWidth = 1;
    context.strokeStyle = light ? "rgba(15, 23, 42, 0.08)" : "rgba(255, 255, 255, 0.045)";
    for (const frac of [0.25, 0.5, 0.75]) {
      const gy = Math.round(padY + plotH * frac) + 0.5;
      context.beginPath();
      context.moveTo(padX, gy);
      context.lineTo(width - padX, gy);
      context.stroke();
    }

    let rawMin = Infinity;
    let rawMax = -Infinity;
    for (const line of lines) {
      for (const value of line.values) {
        if (!Number.isFinite(value)) continue;
        if (value < rawMin) rawMin = value;
        if (value > rawMax) rawMax = value;
      }
    }
    if (!Number.isFinite(rawMin)) return;

    let min = rawMin;
    let max = rawMax;
    if (max - min < 1e-4) {
      min -= 0.5;
      max += 0.5;
    } else {
      const margin = (max - min) * 0.14;
      min -= margin;
      max += margin;
    }
    const span = max - min;
    const toY = (v) => padY + plotH - ((v - min) / span) * plotH;

    // Zero reference line when signal crosses 0
    if (min < 0 && max > 0) {
      const zy = Math.round(toY(0)) + 0.5;
      context.save();
      context.setLineDash([3, 3]);
      context.strokeStyle = light ? "rgba(15, 23, 42, 0.18)" : "rgba(255, 255, 255, 0.12)";
      context.beginPath();
      context.moveTo(padX, zy);
      context.lineTo(width - padX, zy);
      context.stroke();
      context.restore();
    }

    for (const line of lines) {
      if (!line.values.length) continue;
      const stroke = perceptionThemeColor(line.color, light);
      context.strokeStyle = stroke;
      context.fillStyle = stroke;
      context.lineWidth = 1.6;
      context.lineJoin = "round";
      context.lineCap = "round";

      if (line.values.length === 1) {
        const py = toY(line.values[0]);
        context.beginPath();
        context.arc(width / 2, py, 2.4, 0, Math.PI * 2);
        context.fill();
        continue;
      }

      const points = line.values.map((value, index) => [
        padX + (index / Math.max(1, line.values.length - 1)) * plotW,
        toY(value),
      ]);

      if (lines.length === 1) {
        context.save();
        context.beginPath();
        points.forEach(([px, py], index) => {
          if (index) context.lineTo(px, py);
          else context.moveTo(px, py);
        });
        context.lineTo(points[points.length - 1][0], padY + plotH);
        context.lineTo(points[0][0], padY + plotH);
        context.closePath();
        const grad = context.createLinearGradient(0, padY, 0, padY + plotH);
        grad.addColorStop(0, light ? "rgba(2, 132, 199, 0.18)" : "rgba(56, 189, 248, 0.22)");
        grad.addColorStop(1, light ? "rgba(2, 132, 199, 0.0)" : "rgba(56, 189, 248, 0.0)");
        context.fillStyle = grad;
        context.fill();
        context.restore();
      }

      context.beginPath();
      points.forEach(([px, py], index) => {
        if (index) context.lineTo(px, py);
        else context.moveTo(px, py);
      });
      context.stroke();

      const [lastX, lastY] = points[points.length - 1];
      context.beginPath();
      context.arc(lastX, lastY, 2.3, 0, Math.PI * 2);
      context.fill();
    }
  };
  if (stage) {
    perceptionObserveResize(stage, canvas, draw);
    stage.themeRepaints?.push(draw);
  }
  const push = (vector) => {
    lines.forEach((line, index) => {
      line.values.push(Number(vector?.["xyz"[index]]) || 0);
      if (line.values.length > 100) line.values.shift();
    });
    draw();
  };
  return { canvas, draw, lines, push };
}

/// Artificial horizon: the disc tilts with roll and slides with pitch.
function perceptionHorizon(size, stage = null) {
  const canvas = gatewayEl("canvas", "horizon");
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = size * ratio;
  canvas.height = size * ratio;
  canvas.style.width = size + "px";
  canvas.style.height = size + "px";
  const context = canvas.getContext("2d");
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  const center = size / 2;
  const radius = center - 8;
  let lastRoll = 0;
  let lastPitch = 0;
  const draw = (roll, pitch) => {
    lastRoll = roll;
    lastPitch = pitch;
    const light = perceptionIsLightTheme();
    const step = radius / 0.85;
    context.clearRect(0, 0, size, size);
    context.save();
    context.beginPath();
    context.arc(center, center, radius, 0, Math.PI * 2);
    context.clip();
    context.translate(center, center);
    context.rotate(-roll);
    const horizon = Math.max(-radius, Math.min(radius, pitch * step));

    const skyGrad = context.createLinearGradient(0, -radius, 0, horizon);
    skyGrad.addColorStop(0, light ? "#bae6fd" : "#1d2c4a");
    skyGrad.addColorStop(1, light ? "#e0f2fe" : "#121b30");
    context.fillStyle = skyGrad;
    context.fillRect(-size, -size, size * 2, size + horizon);

    const groundGrad = context.createLinearGradient(0, horizon, 0, radius);
    groundGrad.addColorStop(0, light ? "#cbd5e1" : "#0b0e16");
    groundGrad.addColorStop(1, light ? "#94a3b8" : "#06080d");
    context.fillStyle = groundGrad;
    context.fillRect(-size, horizon, size * 2, size);

    // Horizon line glow
    context.strokeStyle = light ? "rgba(2, 132, 199, 0.88)" : "rgba(56, 189, 248, 0.72)";
    context.lineWidth = 1.4;
    context.beginPath();
    context.moveTo(-size, horizon);
    context.lineTo(size, horizon);
    context.stroke();

    // Pitch ladder
    context.lineWidth = 1;
    context.font = "8.5px 'JetBrains Mono', 'Noto Sans CJK SC', ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "center";
    context.textBaseline = "middle";
    for (const degrees of [-30, -15, 15, 30]) {
      const y = horizon - degrees * step * (Math.PI / 180);
      const half = Math.abs(degrees) === 30 ? 18 : 11;
      context.strokeStyle = light ? "rgba(15, 23, 42, 0.45)" : "rgba(255, 255, 255, 0.28)";
      context.beginPath();
      context.moveTo(-half, y);
      context.lineTo(-4, y);
      context.moveTo(4, y);
      context.lineTo(half, y);
      context.stroke();
      context.fillStyle = light ? "rgba(15, 23, 42, 0.82)" : "rgba(226, 232, 240, 0.6)";
      context.fillText(String(Math.abs(degrees)), 0, y);
    }

    // Roll pointer at top of rotating horizon
    context.fillStyle = light ? "#0284c7" : "#38bdf8";
    context.beginPath();
    context.moveTo(0, -radius + 2);
    context.lineTo(-4, -radius + 8);
    context.lineTo(4, -radius + 8);
    context.closePath();
    context.fill();
    context.restore();

    // Fixed outer bezel and bank ticks
    context.strokeStyle = light ? "rgba(15, 23, 42, 0.2)" : "rgba(255, 255, 255, 0.14)";
    context.lineWidth = 1.5;
    context.beginPath();
    context.arc(center, center, radius, 0, Math.PI * 2);
    context.stroke();

    for (const deg of [-45, -30, -15, 0, 15, 30, 45]) {
      const rad = (deg - 90) * Math.PI / 180;
      const inner = deg === 0 ? radius - 6 : radius - 4;
      context.strokeStyle = deg === 0
        ? (light ? "rgba(109, 40, 217, 0.92)" : "rgba(170, 123, 236, 0.9)")
        : (light ? "rgba(15, 23, 42, 0.35)" : "rgba(255, 255, 255, 0.28)");
      context.lineWidth = deg === 0 ? 1.8 : 1;
      context.beginPath();
      context.moveTo(center + Math.cos(rad) * inner, center + Math.sin(rad) * inner);
      context.lineTo(center + Math.cos(rad) * radius, center + Math.sin(rad) * radius);
      context.stroke();
    }

    // Fixed center gull-wing datum
    context.strokeStyle = light ? "#7c3aed" : "#aa7bec";
    context.lineWidth = 2;
    context.lineCap = "round";
    context.lineJoin = "round";
    context.beginPath();
    context.moveTo(center - 14, center);
    context.lineTo(center - 5, center);
    context.lineTo(center, center + 4.5);
    context.lineTo(center + 5, center);
    context.lineTo(center + 14, center);
    context.stroke();
    context.fillStyle = light ? "#0f172a" : "#fff";
    context.beginPath();
    context.arc(center, center, 2, 0, Math.PI * 2);
    context.fill();
  };
  draw(0, 0);
  stage?.themeRepaints?.push(() => draw(lastRoll, lastPitch));
  return { canvas, draw };
}

let perceptionLimitsPromise = null;

/// URDF joint limits, read once per visit from the client server.
function perceptionJointLimits() {
  if (!perceptionLimitsPromise) {
    perceptionLimitsPromise = fetch("/api/gateway/v1/joint-limits")
      .then((response) => {
        if (!response.ok) throw new Error("Joint limits unavailable");
        return response.json();
      })
      .then((data) => new Map(Object.entries(data.limits || {})
        .filter(([name, pair]) => name && Array.isArray(pair) && pair.length === 2
          && pair.every((value) => typeof value === "number" && Number.isFinite(value))
          && pair[0] <= pair[1])))
      .catch(() => {
        perceptionLimitsPromise = null;
        return new Map();
      });
  }
  return perceptionLimitsPromise;
}

/// One bar per joint, between its limits. sample is { names, positions,
/// velocities, efforts } in radians, or normalized 0..1 for a hand.
function perceptionJointBars(container, unit) {
  const grid = gatewayEl("div", "joint-grid");
  const note = gatewayEl("p", "joint-note");
  container.append(note, grid);
  const bars = new Map();
  let limits = new Map();
  const degrees = unit === "rad";
  const rangeText = (value) => (degrees ? perceptionDegrees(value) : Number(value).toFixed(2));
  const paint = () => {
    for (const [name, bar] of bars) {
      const known = degrees ? limits.get(name) : [0, 1];
      const [low, high] = known || (degrees ? [-Math.PI, Math.PI] : [0, 1]);
      const ratio = Math.min(1, Math.max(0, (bar.value - low) / (high - low || 1)));
      bar.mark.style.left = ratio * 100 + "%";
      bar.fill.style.width = ratio * 100 + "%";
      bar.track.classList.toggle("unknown", !known);
      bar.low.textContent = rangeText(low);
      bar.high.textContent = rangeText(high);
    }
  };
  const update = (sample) => {
    const names = Array.isArray(sample.names) ? sample.names : [];
    const signature = names.join("|");
    if (grid.dataset.signature !== signature) {
      grid.dataset.signature = signature;
      grid.replaceChildren();
      bars.clear();
      for (const name of names) {
        const card = gatewayEl("div", "joint");
        const head = gatewayEl("div", "joint-head");
        const value = gatewayEl("span", "joint-value", "—");
        head.append(gatewayEl("span", "joint-name", String(name)), value);
        const track = gatewayEl("div", "joint-track");
        const fill = gatewayEl("i", "joint-fill");
        const mark = gatewayEl("b", "joint-mark");
        track.append(fill, mark);
        const range = gatewayEl("div", "joint-range");
        const low = gatewayEl("span", "", "—");
        const high = gatewayEl("span", "", "—");
        range.append(low, high);
        const sub = gatewayEl("div", "joint-sub");
        card.append(head, track, range, sub);
        grid.append(card);
        bars.set(name, { value: 0, mark, fill, track, low, high, valueEl: value, sub });
      }
    }
    note.hidden = names.length > 0;
    note.textContent = degrees ? t("Waiting for joint state") : t("No hand state yet");
    names.forEach((name, index) => {
      const bar = bars.get(name);
      bar.value = Number(sample.positions?.[index]) || 0;
      bar.valueEl.textContent = degrees ? perceptionDegrees(bar.value) : bar.value.toFixed(2);
      bar.sub.textContent = degrees
        ? bar.value.toFixed(3) + " rad · " + (Number(sample.velocities?.[index]) || 0).toFixed(2) + " rad/s · "
          + (Number(sample.efforts?.[index]) || 0).toFixed(2) + " N·m"
        : t("Normalized 0 to 1");
    });
    paint();
  };
  if (degrees) {
    perceptionJointLimits().then((map) => {
      limits = map;
      paint();
    });
  }
  update({ names: [], positions: [] });
  return { update };
}

/// Hand axes arrive as a fields snapshot; pull the per-axis values out.
function perceptionHandJoints(sample) {
  const fields = sample.fields || {};
  const fingerMode = Object.keys(fields).some((key) => key.startsWith("fingers["));
  const names = [];
  const positions = [];
  for (let index = 0; index < 64; index += 1) {
    const prefix = fingerMode ? `fingers[${index}]` : `joints[${index}]`;
    const name = fingerMode
      ? [fields[prefix + ".finger"], fields[prefix + ".type"]].filter(Boolean).join(" · ")
      : fields[prefix + ".name"];
    const value = fields[prefix + ".value"];
    if (typeof name !== "string" || typeof value !== "number") break;
    names.push(name);
    positions.push(value);
  }
  return { names, positions };
}

function perceptionCard(board, title, stage, source) {
  const card = gatewayEl("article", "status-card");
  const head = gatewayEl("header", "status-card-head");
  const titleWrap = gatewayEl("div", "status-card-title-wrap");
  titleWrap.append(gatewayEl("h3", "", t(title)));
  if (source?.title && source.title.toLowerCase() !== title.toLowerCase()) {
    titleWrap.append(gatewayEl("span", "status-card-sub", source.title));
  }
  const light = perceptionLight(stage, source);
  head.append(titleWrap, light);
  const body = gatewayEl("div", "status-card-body");
  const reasonNote = gatewayEl("p", "status-card-reason");
  reasonNote.hidden = true;
  body.append(reasonNote);
  card.append(head, body);
  board.append(card);
  let hasData = false;
  const updateReason = () => {
    const liveSource = source ? (gatewayPerception.sources.find((item) => item.id === source.id) || source) : null;
    if (hasData || !liveSource || liveSource.status === "ready") {
      reasonNote.hidden = true;
      return;
    }
    const status = perceptionStatusOf(liveSource.status);
    reasonNote.textContent = liveSource.reason
      ? t(liveSource.reason)
      : t(perceptionStatusText[status] || "Waiting for data");
    reasonNote.hidden = false;
  };
  updateReason();
  if (stage && source) stage.refreshers.push(updateReason);
  const markLive = () => {
    hasData = true;
    reasonNote.hidden = true;
    if (source && source.status === "idle") perceptionSetLight(light, "ready");
  };
  return { card, body, markLive };
}

function perceptionFormatSigned(value, digits = 2) {
  const num = Number(value) || 0;
  const threshold = Math.pow(10, -digits) / 2;
  return (Math.abs(num) < threshold ? 0 : num).toFixed(digits);
}

function perceptionReadout(label, unit) {
  const row = gatewayEl("div", "readout");
  const value = gatewayEl("strong", "readout-value", "—");
  if (unit) value.append(gatewayEl("small", "readout-unit", unit));
  row.append(gatewayEl("span", "readout-label", t(label)), value);
  return { row, set: (text) => { value.firstChild.textContent = text; } };
}

/// Centre-zero bar for signed values such as velocities.
function perceptionVelocityBar() {
  const track = gatewayEl("div", "vel-track");
  const fill = gatewayEl("i", "vel-fill");
  track.append(fill);
  return {
    track,
    set: (value, scale) => {
      const ratio = Math.min(1, Math.max(-1, value / (scale || 1)));
      fill.style.left = ratio < 0 ? (50 + ratio * 50) + "%" : "50%";
      fill.style.width = Math.abs(ratio) * 50 + "%";
      fill.classList.toggle("is-nonzero", Math.abs(ratio) > 0.02);
    },
  };
}

function perceptionChartBlock(title, unit, canvas, colors, stage = null) {
  const block = gatewayEl("div", "chart-block");
  const head = gatewayEl("div", "chart-head");
  const legend = gatewayEl("span", "chart-legend");
  const keyNodes = [];
  const valueNodes = "xyz".split("").map((axis, index) => {
    const item = gatewayEl("span", "chart-key-wrap");
    const key = gatewayEl("i", "chart-key", axis);
    key.style.color = perceptionThemeColor(colors[index]);
    keyNodes.push(key);
    const val = gatewayEl("span", "chart-val", "0.00");
    item.append(key, val);
    legend.append(item);
    return val;
  });
  stage?.themeRepaints?.push(() => {
    keyNodes.forEach((key, index) => {
      key.style.color = perceptionThemeColor(colors[index]);
    });
  });
  head.append(gatewayEl("span", "chart-title", t(title)), gatewayEl("span", "chart-unit", unit), legend);
  block.append(head, canvas);
  block.update = (vector) => {
    "xyz".split("").forEach((axis, index) => {
      valueNodes[index].textContent = perceptionFormatSigned(vector?.[axis] ?? 0, 2);
    });
  };
  return block;
}

/// Keep one view refreshed: reconnect the WebSocket when it drops and poll
/// the snapshot endpoint while there is no socket.
function perceptionKeepLive(stage, view, entry) {
  stage.views.push(view);
  stage.refreshers.push(() => gatewayRefreshView(view, perceptionSourceOf(entry), stage.signal));
}

// ── Status cards ───────────────────────────────────────────────────────────

function perceptionChassisCard(board, stage, source) {
  const { body, markLive } = perceptionCard(board, "Chassis", stage, source);
  const chip = gatewayEl("span", "status-chip", "—");
  const dial = gatewayEl("div", "dial");
  const needle = gatewayEl("i", "dial-needle");
  const dialDeg = gatewayEl("span", "dial-deg", "0°");
  dial.append(needle, gatewayEl("span", "dial-n", "0°"), dialDeg);
  const top = gatewayEl("div", "status-chassis-top");
  top.append(chip, dial);
  const linear = perceptionReadout("Linear velocity", "m/s");
  const angular = perceptionReadout("Angular velocity", "rad/s");
  const linearBar = perceptionVelocityBar();
  const angularBar = perceptionVelocityBar();
  const velocity = gatewayEl("div", "vel-rows");
  velocity.append(linear.row, linearBar.track, angular.row, angularBar.track);
  const position = perceptionReadout("Position", "m");
  const heading = perceptionReadout("Heading");
  const mode = perceptionReadout("Mode");
  const frame = perceptionReadout("Frame");
  const rows = gatewayEl("div", "readout-grid");
  rows.append(position.row, heading.row, mode.row, frame.row);
  body.append(top, velocity, rows);
  const hasTwist = source.kind === "odometry";
  velocity.hidden = !hasTwist;
  const view = gatewayOpenView(source, {
    onSample(sample) {
      markLive();
      const pose = perceptionSamplePose(sample);
      const parts = [];
      if (pose.linear >= 0.02) parts.push(t("Forward"));
      else if (pose.linear <= -0.02) parts.push(t("Back"));
      if (pose.angular >= 0.02) parts.push(t("Left"));
      else if (pose.angular <= -0.02) parts.push(t("Right"));
      const moving = parts.length > 0;
      chip.textContent = hasTwist ? (moving ? parts.join(" · ") : t("Idle")) : "—";
      chip.dataset.state = moving ? "moving" : "idle";
      linear.set(perceptionFormatSigned(pose.linear, 2));
      angular.set(perceptionFormatSigned(pose.angular, 2));
      linearBar.set(pose.linear, 0.5);
      angularBar.set(pose.angular, 1);
      const deg = -pose.yaw * 180 / Math.PI;
      needle.style.transform = "rotate(" + deg + "deg)";
      dialDeg.textContent = Math.round(pose.yaw * 180 / Math.PI) + "°";
      position.set(`x ${perceptionFormatSigned(pose.x, 2)}   y ${perceptionFormatSigned(pose.y, 2)}`);
      heading.set(perceptionDegrees(pose.yaw));
      frame.set(pose.frame || "—");
    },
  });
  perceptionKeepLive(stage, view, { sourceId: source.id });
  // SLAM mode is the only "mode" the catalog exposes; hide the row without it.
  const modeQuery = (gatewayPerception.catalog?.queries || [])
    .find((query) => query.contract_id?.endsWith("/map/get_mode") && query.invoke_path);
  if (modeQuery) {
    perceptionEvery(stage, async () => {
      const data = await perceptionInvoke(stage, modeQuery, {});
      if (data?.mode) {
        mode.set(t(data.mode === "mapping" ? "Mapping" : data.mode === "localization" ? "Localization" : data.mode));
      }
    }, 5000);
  } else {
    mode.row.hidden = true;
  }
}

function perceptionJointsCard(board, stage, source, title) {
  const role = perceptionRole(source);
  const name = title || (role === "hand" ? "Hand" : (source.contract_id || "").includes("/arm/") ? "Arm" : "Joints");
  const { body, markLive } = perceptionCard(board, name, stage, source);
  const bars = perceptionJointBars(body, role === "hand" ? "norm" : "rad");
  const view = gatewayOpenView(source, {
    onSample: (sample) => {
      markLive();
      bars.update(role === "hand" ? perceptionHandJoints(sample) : sample);
    },
  });
  perceptionKeepLive(stage, view, { sourceId: source.id });
  return bars;
}

function perceptionGripperCard(board, stage, source) {
  const { body, markLive } = perceptionCard(board, "Gripper", stage, source);
  const graphic = gatewayEl("div", "gripper-graphic");
  const left = gatewayEl("i", "gripper-jaw left");
  const right = gatewayEl("i", "gripper-jaw right");
  graphic.append(left, right);
  const track = gatewayEl("div", "gripper-track");
  const fill = gatewayEl("i", "gripper-fill");
  track.append(fill);
  const width = perceptionReadout("Opening", "m");
  const grasp = perceptionReadout("Grasp");
  const motion = perceptionReadout("Jaw motion");
  const rows = gatewayEl("div", "readout-grid");
  rows.append(width.row, grasp.row, motion.row);
  body.append(graphic, track, rows);
  const GRASP = ["Unknown", "Not holding", "Holding", "Slipping"];
  const MOTION = ["Unknown", "Moving", "Stopped"];
  let maxWidth = 0.1;
  let lastSample = null;
  const paintGripper = (sample) => {
    const fields = sample.fields || {};
    const valid = fields.opening_width_valid === true;
    const opening = valid ? Math.max(0, Number(fields.opening_width_m) || 0) : null;
    const ratio = opening === null ? 0 : Math.min(1, opening / maxWidth);
    const graspState = Number(fields.grasp_state) || 0;
    left.style.left = (50 - ratio * 45) + "%";
    right.style.left = (50 + ratio * 45) + "%";
    fill.style.width = ratio * 100 + "%";
    body.dataset.grasp = String(graspState);
    width.set(opening === null ? "—" : opening.toFixed(3));
    grasp.set(t(GRASP[graspState] || "Unknown"));
    motion.set(t(MOTION[Number(fields.motion_state)] || "Unknown"));
  };
  const view = gatewayOpenView(source, {
    onSample(sample) {
      markLive();
      lastSample = sample;
      paintGripper(sample);
    },
  });
  perceptionKeepLive(stage, view, { sourceId: source.id });
  // Widest opening is static metadata, read once so the bar has a full scale.
  const catalog = gatewayPerception.catalog || {};
  const allInfos = (catalog.queries || [])
    .filter((entry) => entry.contract_id?.endsWith("/gripper/info") && entry.invoke_path);
  const info = allInfos.find((entry) => entry.provider_id === source.provider_id)
    || (allInfos.length === 1 ? allInfos[0] : null);
  if (info) {
    perceptionInvoke(stage, info, {}).then((data) => {
      if (data?.opening_width_range_valid && Number(data.max_opening_width_m) > 0) {
        maxWidth = Number(data.max_opening_width_m);
        if (lastSample) paintGripper(lastSample);
      }
    });
  }
}

function perceptionImuCard(board, stage, source) {
  const { body, markLive } = perceptionCard(board, "IMU", stage, source);
  const horizon = perceptionHorizon(136, stage);
  const roll = perceptionReadout("Roll");
  const pitch = perceptionReadout("Pitch");
  const yaw = perceptionReadout("Yaw");
  const readouts = gatewayEl("div", "readout-grid compact");
  readouts.append(roll.row, pitch.row, yaw.row);
  const top = gatewayEl("div", "status-imu-top");
  top.append(horizon.canvas, readouts);
  const colors = ["#fb7185", "#34d399", "#38bdf8"];
  const gyro = perceptionSparkline(420, 68, colors, stage);
  const accel = perceptionSparkline(420, 68, colors, stage);
  const gyroBlock = perceptionChartBlock("Angular velocity", "rad/s", gyro.canvas, colors, stage);
  const accelBlock = perceptionChartBlock("Linear acceleration", "m/s²", accel.canvas, colors, stage);
  const note = gatewayEl("p", "status-card-reason", t("No orientation estimate"));
  note.hidden = true;
  body.append(top, note, gyroBlock, accelBlock);
  const view = gatewayOpenView(source, {
    onSample(sample) {
      markLive();
      const angles = gatewayImuAngles(sample);
      top.hidden = !angles;
      note.hidden = Boolean(angles);
      if (angles) {
        roll.set(perceptionDegrees(angles.roll));
        pitch.set(perceptionDegrees(angles.pitch));
        yaw.set(perceptionDegrees(angles.yaw));
        horizon.draw(angles.roll, angles.pitch);
      } else {
        roll.set("—");
        pitch.set("—");
        yaw.set("—");
      }
      gyro.push(sample.angular_velocity);
      accel.push(sample.linear_acceleration);
      gyroBlock.update(sample.angular_velocity);
      accelBlock.update(sample.linear_acceleration);
    },
  });
  perceptionKeepLive(stage, view, { sourceId: source.id });
}

// ── Single views ───────────────────────────────────────────────────────────

function perceptionSampleAgeText(lastSampleAt, source) {
  const now = Date.now();
  const observedAt = gatewayPerception.catalogReceivedAt;
  const secondsAtPoll = source?.last_sample_age_s ?? source?.sample_age_s;
  const age = Number.isFinite(secondsAtPoll)
    ? secondsAtPoll + (observedAt ? (now - observedAt) / 1000 : 0)
    : lastSampleAt ? (now - lastSampleAt) / 1000 : null;
  if (age === null) return "";
  const seconds = new Intl.NumberFormat(document.documentElement.lang || undefined,
    { maximumFractionDigits: 1 }).format(Math.max(0, age));
  return t("Last data {seconds} s ago", { seconds });
}

function perceptionDataBanner(state) {
  const banner = gatewayEl("div", "stage-banner");
  banner.hidden = true;
  state.panel.before(banner);
  return banner;
}

function perceptionShowBanner(banner, ...parts) {
  const message = parts.filter(Boolean).join(" · ");
  if (banner.textContent !== message) banner.textContent = message;
  banner.hidden = !message;
}

/// Keep the last rendered sample when a source fails.
function perceptionWaitForData(stage, view, entry, state) {
  const banner = perceptionDataBanner(state);
  stage.refreshers.push(() => {
    const source = perceptionSourceOf(entry);
    if (!source) return;
    if (view.hasData) {
      state.hide();
      const issue = source.sample_state === "invalid" ? "Sample invalid"
        : source.sample_state === "expired" ? "Last sample expired"
        : source.status === "unavailable" ? "Unavailable"
        : view.refreshFailed && source.status !== "stale" ? "Source update failed" : "";
      perceptionShowBanner(banner, issue && t(issue), issue && source.reason && t(source.reason),
        issue && perceptionSampleAgeText(0, source));
    } else if (source.status !== "ready") {
      state.show(source);
    } else if (Date.now() - view.openedAt > 4000) {
      state.show({ ...source, status: "waiting" });
    }
  });
}

function perceptionDepthLegend() {
  const legend = gatewayEl("div", "depth-legend");
  const low = gatewayEl("span", "", "—");
  const high = gatewayEl("span", "", "—");
  legend.append(low, gatewayEl("i", "depth-legend-bar"), high);
  return { legend, low, high };
}

/// Big picture fed by the MJPEG stream, or by snapshot polling when the
/// camera has no stream.
function perceptionMountCamera(entry, main, stage) {
  const frame = perceptionFrame(main, "view-camera", entry);
  const img = gatewayEl("img", "camera-feed");
  const retained = gatewayEl("canvas", "camera-last-frame");
  retained.hidden = true;
  retained.setAttribute("role", "img");
  retained.setAttribute("aria-label", entry.title);
  const overlay = gatewayEl("div", "camera-overlay");
  const name = gatewayEl("span", "camera-overlay-name", entry.title);
  overlay.append(name);
  frame.append(img, retained, overlay);
  const state = perceptionStatePanel(frame);
  let hasFrame = false;

  function retainFrame() {
    if (!img.naturalWidth || !img.naturalHeight) return;
    if (retained.width !== img.naturalWidth || retained.height !== img.naturalHeight) {
      retained.width = img.naturalWidth;
      retained.height = img.naturalHeight;
    }
    retained.getContext("2d").drawImage(img, 0, 0);
    hasFrame = true;
  }

  function showFrame(source, loaded, failed) {
    img.hidden = !loaded;
    retained.hidden = loaded || !hasFrame;
    if (loaded || hasFrame) state.hide();
    else if (source?.status === "ready" && !failed) state.show({ ...source, status: "waiting" });
    else state.show(source || {}, failed ? t("The camera stream ended.") : "");
  }

  img.addEventListener("load", () => {
    // The shared camera handler has to finish updating its state first.
    queueMicrotask(() => {
      if (stage.signal.aborted) return;
      const source = perceptionSourceOf(entry);
      if (source?.status !== "ready" || !img.getAttribute("src") || !img.naturalWidth) return;
      retainFrame();
      showFrame(source, true, false);
    });
  });
  img.addEventListener("error", () => {
    if (!stage.signal.aborted) showFrame(perceptionSourceOf(entry), false, true);
  });
  stage.refresh = () => {
    const source = perceptionSourceOf(entry);
    if (!img.hidden && img.naturalWidth && source?.status === "ready") retainFrame();
    const camera = gatewayUpdateCamera(img, source);
    if (source?.status === "idle") perceptionWake(source);
    showFrame(source, camera.frameLoaded, camera.failed);
    name.textContent = source?.title || entry.title;
  };
}

/// Decode the replacement before changing the displayed image.
async function perceptionCommitPreview(img, blob, stage) {
  const url = URL.createObjectURL(blob);
  const next = new Image();
  next.src = url;
  try {
    await next.decode();
    if (stage.signal.aborted) return false;
    const old = img.renderObjectUrl;
    img.src = url;
    img.renderObjectUrl = url;
    stage.objectUrls.add(url);
    if (old) {
      stage.objectUrls.delete(old);
      URL.revokeObjectURL(old);
    }
    return true;
  } finally {
    if (img.renderObjectUrl !== url) URL.revokeObjectURL(url);
  }
}

/// The gateway already colourises depth snapshots, so this polls JPEGs.
function perceptionMountDepth(entry, main, stage) {
  const frame = perceptionFrame(main, "view-camera view-depth", entry);
  const img = gatewayEl("img", "camera-feed");
  img.hidden = true;
  img.alt = entry.title;
  const overlay = gatewayEl("div", "camera-overlay");
  const name = gatewayEl("span", "camera-overlay-name", entry.title);
  const { legend, low, high } = perceptionDepthLegend();
  overlay.append(name, legend);
  frame.append(img, overlay);
  const state = perceptionStatePanel(frame);
  const banner = perceptionDataBanner(state);
  let hasFrame = false;
  let pending = false;
  let failed = false;

  function showFrame(source) {
    if (hasFrame) {
      state.hide();
      perceptionShowBanner(banner, failed && t("Snapshot failed"));
    } else if (failed) {
      state.show({ status: "unavailable", title: entry.title }, t("Snapshot failed"));
    } else {
      state.show(source?.status === "ready" ? { ...source, status: "waiting" } : source || {});
    }
  }

  async function refreshDepth(source, snapshot) {
    pending = true;
    try {
      const response = await fetch(snapshot, { signal: stage.signal, cache: "no-store" });
      if (!response.ok) throw new Error("Depth snapshot unavailable");
      const header = response.headers.get("X-Gateway-Layout");
      const layout = header ? JSON.parse(header) : source.binary_layout;
      if (!await perceptionCommitPreview(img, await response.blob(), stage)) return;
      hasFrame = true;
      failed = false;
      img.hidden = false;
      perceptionPaintDepthLegend({ legend, low, high }, { ...source, binary_layout: layout });
    } catch (_) {
      failed = true;
    } finally {
      pending = false;
      if (!stage.signal.aborted) showFrame(perceptionSourceOf(entry));
    }
  }

  stage.refresh = () => {
    const source = perceptionSourceOf(entry);
    showFrame(source);
    if (source?.status === "idle") perceptionWake(source);
    if (source?.status !== "ready" || pending) return;
    const snapshot = gatewaySourcePath(source.snapshot_path, source.id, "snapshot");
    if (snapshot) refreshDepth(source, snapshot);
  };
}

/// Cameras that only expose a snapshot RPC can be previewed by polling it.
function perceptionMountSnapshot(entry, main, stage) {
  const frame = perceptionFrame(main, "view-camera view-snapshot", entry);
  const img = gatewayEl("img", "camera-feed");
  img.alt = entry.title;
  img.hidden = true;
  const flash = gatewayEl("div", "camera-flash");
  const overlay = gatewayEl("div", "camera-overlay");
  const depth = perceptionDepthLegend();
  depth.legend.hidden = true;
  const res = gatewayEl("span", "camera-res");
  overlay.append(gatewayEl("span", "camera-overlay-name", entry.title), res, depth.legend);
  const stamp = gatewayEl("span", "camera-stamp");

  const capture = gatewayEl("button", "camera-capture-pill");
  capture.type = "button";
  capture.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>';
  const captureLabel = gatewayEl("span", "", t("Capture"));
  capture.append(captureLabel);

  const rate = gatewayEl("select", "camera-snapshot-rate");
  rate.setAttribute("aria-label", t("Snapshot refresh rate"));
  for (const [value, label] of [["0", t("Manual")], ["0.5", "0.5 FPS"], ["1", "1 FPS"], ["2", "2 FPS"], ["5", "5 FPS"]]) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    rate.append(option);
  }
  rate.value = "1";
  frame.append(img, flash, overlay, stamp, capture, rate);
  const state = perceptionStatePanel(frame);
  const banner = perceptionDataBanner(state);
  let lastSampleAt = 0;
  let failed = false;
  let timer = null;
  let pending = false;
  let disposed = false;
  const schedule = (delay) => {
    clearTimeout(timer);
    if (!disposed && !stage.signal.aborted && Number(rate.value) > 0) {
      timer = setTimeout(() => snap(false), delay);
    }
  };
  img.addEventListener("load", () => {
    if (img.naturalWidth && img.naturalHeight) {
      res.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
    }
  });
  const showFailure = () => {
    failed = true;
    if (lastSampleAt) {
      perceptionShowBanner(banner, t("Snapshot failed"), perceptionSampleAgeText(lastSampleAt));
    } else {
      state.show({ status: "unavailable", title: entry.title }, t("Snapshot failed"));
    }
  };
  stage.refresh = () => {
    if (failed && lastSampleAt) showFailure();
  };
  const snap = async (manual = false) => {
    if (disposed || pending || stage.signal.aborted) return;
    if (document.hidden && !manual) {
      schedule(1000);
      return;
    }
    const started = performance.now();
    const query = perceptionQueryOf(entry);
    if (!query) {
      showFailure();
      schedule(1000);
      return;
    }
    pending = true;
    capture.disabled = true;
    if (manual || !lastSampleAt) {
      captureLabel.textContent = t("Capturing…");
      if (!lastSampleAt) state.show({ status: "waiting", title: entry.title }, t("Capturing…"));
    }
    try {
      const url = gatewayPath(query.snapshot_path);
      const response = await fetch(url, { signal: stage.signal, cache: "no-store" });
      if (!response.ok) throw new Error("Snapshot rejected");
      const header = response.headers.get("X-Gateway-Layout");
      if (!await perceptionCommitPreview(img, await response.blob(), stage)) return;
      if (header && entry.role === "snapshot-depth") {
        try {
          perceptionPaintDepthLegend(depth, { kind: "depth", binary_layout: JSON.parse(header) });
        } catch (_) { /* ignore invalid layout header */ }
      }
      lastSampleAt = Date.now();
      failed = false;
      img.hidden = false;
      stamp.textContent = new Date(lastSampleAt).toLocaleTimeString();
      state.hide();
      perceptionShowBanner(banner);
      if (manual) {
        flash.classList.remove("is-flashing");
        void flash.offsetWidth;
        flash.classList.add("is-flashing");
      }
    } catch (_) {
      if (!stage.signal.aborted) showFailure();
    } finally {
      pending = false;
      capture.disabled = false;
      captureLabel.textContent = t("Capture");
      const fps = Number(rate.value);
      if (fps > 0) schedule(Math.max(failed ? 1000 : 0, 1000 / fps - (performance.now() - started)));
    }
  };
  stage.dispose = () => {
    disposed = true;
    clearTimeout(timer);
  };
  capture.addEventListener("click", () => { clearTimeout(timer); snap(true); });
  rate.addEventListener("change", () => {
    clearTimeout(timer);
    if (!pending && Number(rate.value) > 0) snap(false);
  });
  snap(false);

}

// The binary endpoint exposes the latest sample. Probe idle sources slowly;
// gatewayRefreshView serializes requests and skips unchanged sequences.
function perceptionRefreshPoints(view, source, signal) {
  if (!source || view.busy) return;
  const now = performance.now();
  if ((source.status !== "ready" || view.refreshFailed) && now < view.nextPointProbe) return;
  view.nextPointProbe = now + 1000;
  gatewayRefreshView(view, source, signal);
}

function perceptionMountCloud(entry, main, stage) {
  const frame = perceptionFrame(main, "view-3d", entry);
  const host = gatewayEl("div", "map3d-host");
  frame.append(host);
  const scene = perceptionCreateScene(host, stage);
  if (!scene) return;
  const state = perceptionStatePanel(host);
  const legend = perceptionLegend([[t("Points"), null], [t("Height"), gatewayEl("i", "height-gradient")]]);
  const reset = perceptionChip(t("Reset view"), null);
  reset.addEventListener("click", () => scene.resetView());
  const tools = gatewayEl("div", "map3d-tools");
  tools.append(reset);
  frame.append(legend.el, tools);
  // The cloud is in the sensor frame, so the robot sits at the origin.
  scene.setFollow(false);
  scene.setPose(0, 0, 0);
  const view = gatewayOpenView(perceptionSourceOf(entry), {
    onBinary(layout, buffer) {
      const points = gatewayDecodeCloud(layout, buffer);
      if (!points) throw new Error("Invalid point cloud");
      scene.setPoints(points);
      legend.cells[0].textContent = String(points.length / 3);
    },
  });
  stage.views.push(view);
  perceptionEvery(stage, () => perceptionRefreshPoints(view, perceptionSourceOf(entry), stage.signal), 100);
  perceptionWaitForData(stage, view, entry, state);

}

function perceptionMountScan(entry, main, stage) {
  const frame = perceptionFrame(main, "view-canvas", entry);
  const canvas = gatewayEl("canvas", "stage-canvas");
  frame.append(canvas);
  const state = perceptionStatePanel(frame);
  const legend = perceptionLegend([[t("Range"), null], [t("Points"), null]]);
  frame.append(legend.el);
  let lastScan = null;
  perceptionObserveResize(stage, frame, () => {
    if (lastScan) drawGatewayScan(canvas, lastScan);
  });
  stage.themeRepaints.push(() => {
    if (lastScan) drawGatewayScan(canvas, lastScan);
  });
  const view = gatewayOpenView(perceptionSourceOf(entry), {
    onBinary(layout, buffer) {
      const scan = gatewayDecodeScan(layout, buffer);
      if (!scan) throw new Error("Invalid laser scan");
      lastScan = scan;
      drawGatewayScan(canvas, scan);
      legend.cells[0].textContent = scan.rangeMin.toFixed(2) + " – " + scan.rangeMax.toFixed(2) + " m";
      legend.cells[1].textContent = String(scan.ranges.length);
    },
  });
  perceptionKeepLive(stage, view, entry);
  perceptionWaitForData(stage, view, entry, state);

}

function perceptionMountGrid(entry, main, stage) {
  const frame = perceptionFrame(main, "view-canvas", entry);
  const canvas = gatewayEl("canvas", "stage-canvas");
  frame.append(canvas);
  const state = perceptionStatePanel(frame);
  const legend = perceptionLegend([
    [t("Occupied (map)"), gatewayEl("i", "swatch occupied")],
    [t("Cost"), gatewayEl("i", "swatch cost")],
    [t("Free"), gatewayEl("i", "swatch free")],
    [t("Size"), null],
  ]);
  frame.append(legend.el);
  let lastGrid = null;
  perceptionObserveResize(stage, frame, () => {
    if (lastGrid) drawGatewayGrid(canvas, lastGrid);
  });
  stage.themeRepaints.push(() => {
    if (lastGrid) drawGatewayGrid(canvas, lastGrid);
  });
  const view = gatewayOpenView(perceptionSourceOf(entry), {
    onBinary(layout, buffer) {
      const grid = gatewayDecodeGrid(layout, buffer);
      if (!grid) throw new Error("Invalid occupancy grid");
      lastGrid = grid;
      drawGatewayGrid(canvas, grid);
      legend.cells[3].textContent = grid.width + " × " + grid.height + " · " + (grid.resolution * 100).toFixed(0) + " cm";
    },
  });
  perceptionKeepLive(stage, view, entry);
  perceptionWaitForData(stage, view, entry, state);

}

function perceptionMountPose(entry, main, stage) {
  const frame = perceptionFrame(main, "view-pose", entry);
  const map = gatewayEl("div", "pose-map");
  const canvas = gatewayEl("canvas", "pose-canvas");
  map.append(canvas);
  const state = perceptionStatePanel(map);
  const position = perceptionReadout("Position", "m");
  const heading = perceptionReadout("Heading");
  const linear = perceptionReadout("Linear velocity", "m/s");
  const angular = perceptionReadout("Angular velocity", "rad/s");
  const frameRow = perceptionReadout("Frame");
  const stamp = perceptionReadout("Timestamp");
  const rows = gatewayEl("div", "readout-grid");
  rows.append(position.row, heading.row, linear.row, angular.row, frameRow.row, stamp.row);
  const panel = gatewayEl("aside", "pose-readouts");
  panel.append(gatewayEl("h3", "", t(perceptionRoleLabels[entry.role])), rows);
  frame.append(map, panel);
  linear.row.hidden = angular.row.hidden = entry.role !== "odometry";
  const trail = [];
  let pose = null;
  let poseStamp = "";
  let paintFrame = 0;
  const paint = () => {
    paintFrame = 0;
    if (!pose) return;
    position.set("x " + pose.x.toFixed(2) + "   y " + pose.y.toFixed(2));
    heading.set(perceptionDegrees(pose.yaw));
    linear.set(pose.linear.toFixed(2));
    angular.set(pose.angular.toFixed(2));
    frameRow.set(pose.frame || "—");
    stamp.set(poseStamp || "—");
    state.hide();
    const context = gatewayFitCanvas(canvas);
    if (!context) return;
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    let minX = pose.x;
    let maxX = pose.x;
    let minY = pose.y;
    let maxY = pose.y;
    for (const [x, y] of trail) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const half = Math.max(2.5, (maxX - minX) / 2 * 1.15, (maxY - minY) / 2 * 1.15);
    const centerX = (minX + maxX) / 2;
    const centerY = (minY + maxY) / 2;
    const scale = Math.min(width, height) / (2 * half);
    const toPx = (x, y) => [width / 2 + (x - centerX) * scale, height / 2 - (y - centerY) * scale];
    const step = half > 8 ? 5 : 1;
    const light = perceptionIsLightTheme();
    context.lineWidth = 1;
    context.font = "10px 'JetBrains Mono', 'Noto Sans CJK SC', ui-monospace, SFMono-Regular, Menlo, monospace";
    context.fillStyle = light ? "rgba(71, 85, 105, 0.9)" : "rgba(107, 114, 128, 0.9)";
    context.textAlign = "left";
    context.textBaseline = "bottom";
    for (let x = Math.floor((centerX - half) / step) * step; x <= centerX + half; x += step) {
      const [px] = toPx(x, centerY);
      context.strokeStyle = x === 0
        ? (light ? "rgba(124, 58, 237, 0.55)" : "rgba(170, 123, 236, 0.5)")
        : (light ? "rgba(15, 23, 42, 0.09)" : "rgba(255, 255, 255, 0.06)");
      context.beginPath();
      context.moveTo(px, 0);
      context.lineTo(px, height);
      context.stroke();
      if (x) context.fillText((x > 0 ? "+" : "") + x + " m", px + 3, height - 6);
    }
    for (let y = Math.floor((centerY - half) / step) * step; y <= centerY + half; y += step) {
      const [, py] = toPx(centerX, y);
      context.strokeStyle = y === 0
        ? (light ? "rgba(124, 58, 237, 0.55)" : "rgba(170, 123, 236, 0.5)")
        : (light ? "rgba(15, 23, 42, 0.09)" : "rgba(255, 255, 255, 0.06)");
      context.beginPath();
      context.moveTo(0, py);
      context.lineTo(width, py);
      context.stroke();
      if (y) context.fillText((y > 0 ? "+" : "") + y + " m", 6, py - 3);
    }
    if (trail.length > 1) {
      context.strokeStyle = light ? "#2563eb" : "#60a5fa";
      context.lineWidth = 2;
      context.lineJoin = "round";
      context.beginPath();
      trail.forEach(([x, y], index) => {
        const [px, py] = toPx(x, y);
        if (index) context.lineTo(px, py);
        else context.moveTo(px, py);
      });
      context.stroke();
    }
    const [rx, ry] = toPx(pose.x, pose.y);
    context.save();
    context.translate(rx, ry);
    context.rotate(-pose.yaw);
    context.fillStyle = light ? "#059669" : "#34d399";
    context.beginPath();
    context.moveTo(11, 0);
    context.lineTo(-7, 8);
    context.lineTo(-4, 0);
    context.lineTo(-7, -8);
    context.closePath();
    context.fill();
    context.restore();
  };
  const schedulePaint = () => {
    if (!paintFrame) paintFrame = requestAnimationFrame(paint);
  };
  perceptionObserveResize(stage, map, paint);
  stage.themeRepaints.push(schedulePaint);
  stage.dispose = () => {
    if (paintFrame) cancelAnimationFrame(paintFrame);
  };
  const view = gatewayOpenView(perceptionSourceOf(entry), {
    onSample(sample) {
      pose = perceptionSamplePose(sample);
      poseStamp = pose.stamp;
      const last = trail[trail.length - 1];
      if (!last || Math.hypot(last[0] - pose.x, last[1] - pose.y) > 0.02) {
        trail.push([pose.x, pose.y]);
        if (trail.length > 3000) trail.shift();
      }
      schedulePaint();
    },
  });
  perceptionKeepLive(stage, view, entry);
  perceptionWaitForData(stage, view, entry, state);

}

function perceptionMountJoints(entry, main, stage) {
  const frame = perceptionFrame(main, "view-status", entry);
  const board = gatewayEl("div", "status-board single");
  frame.append(board);
  perceptionJointsCard(board, stage, perceptionSourceOf(entry));

}

function perceptionMountGripper(entry, main, stage) {
  const frame = perceptionFrame(main, "view-status", entry);
  const board = gatewayEl("div", "status-board single");
  frame.append(board);
  perceptionGripperCard(board, stage, perceptionSourceOf(entry));

}

function perceptionMountImu(entry, main, stage) {
  const frame = perceptionFrame(main, "view-status", entry);
  const board = gatewayEl("div", "status-board single");
  frame.append(board);
  perceptionImuCard(board, stage, perceptionSourceOf(entry));

}

function perceptionFormatValue(value) {
  if (value === null || value === undefined) return "—";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(3)));
  if (typeof value === "boolean") return t(value ? "Yes" : "No");
  return typeof value === "string" ? value || '""' : JSON.stringify(value);
}

function perceptionSplitIndexedFields(fields) {
  const scalars = [];
  const buckets = new Map();
  for (const [path, value] of Object.entries(fields || {})) {
    const match = /^(.+?)\[(\d+)\](.*)$/.exec(path);
    if (match) {
      const base = match[1] + (match[3] || "");
      const idx = Number(match[2]);
      if (!buckets.has(base)) buckets.set(base, []);
      buckets.get(base).push({ path, idx, value });
    } else {
      scalars.push([path, value]);
    }
  }
  const groups = [];
  for (const [base, items] of buckets.entries()) {
    if (items.length >= 3) {
      items.sort((a, b) => a.idx - b.idx);
      groups.push({ base, items });
    } else {
      for (const item of items) scalars.push([item.path, item.value]);
    }
  }
  return { scalars, groups };
}

function perceptionMountGnss(entry, main, stage) {
  const source = perceptionSourceOf(entry);
  const frame = perceptionFrame(main, "view-status", entry);
  const board = gatewayEl("div", "status-board single");
  frame.append(board);
  const { body, markLive } = perceptionCard(board, "GNSS", stage, source);
  const grid = gatewayEl("div", "readout-grid");
  const positionSamples = perceptionReadout("Position samples");
  const solution = perceptionReadout("Position solution");
  const latitude = perceptionReadout("Latitude", "°");
  const longitude = perceptionReadout("Longitude", "°");
  const altitude = perceptionReadout("Ellipsoid height", "m");
  const accuracy = perceptionReadout("Horizontal uncertainty");
  const satellites = perceptionReadout("Satellites");
  const hdop = perceptionReadout("HDOP");
  hdop.row.title = t("Horizontal dilution of precision (unitless)");
  grid.append(...[positionSamples, solution, latitude, longitude, altitude, accuracy, satellites, hdop]
    .map(readout => readout.row));
  body.append(grid);

  const gnss = {};
  const paint = () => {
    const liveSource = perceptionSourceOf(entry) || source;
    const data = gatewayGnssReading(gnss, liveSource);
    positionSamples.set(gatewaySourceSampleStateText(liveSource));
    solution.set(data ? t(data.fixLabel) : "—");
    latitude.set(data?.lat?.toFixed(6) ?? "—");
    longitude.set(data?.lon?.toFixed(6) ?? "—");
    altitude.set(data?.alt?.toFixed(1) ?? "—");
    accuracy.set(gatewayGnssAccuracyText(data) || "—");
    satellites.set(data?.sats ?? "—");
    hdop.set(data?.hdop?.toFixed(2) ?? "—");
  };
  const view = gatewayOpenView(source, {
    onSample(sample) {
      gnss.rawFix = sample;
      markLive();
      paint();
    },
  });
  perceptionKeepLive(stage, view, entry);
  stage.refreshers.push(() => {
    gatewayRefreshGnssStatus(gnss, gatewayGnssStatusSource(source, gatewayPerception.sources), stage.signal, paint);
    paint();
  });
  stage.dispose = () => { if (gnss.qualityView) gatewayCloseView(gnss.qualityView); };
  paint();
}

function perceptionMountFields(entry, main, stage) {
  const frame = perceptionFrame(main, "view-fields", entry);
  const board = gatewayEl("div", "fields-board");
  const toolbar = gatewayEl("div", "fields-toolbar");
  const search = gatewayEl("input", "fields-search");
  search.type = "search";
  search.placeholder = t("Filter fields…");
  search.setAttribute("aria-label", t("Filter fields…"));
  const summary = gatewayEl("span", "fields-summary", "");
  toolbar.append(search, summary);

  const grid = gatewayEl("div", "metric-grid");
  const groupGrid = gatewayEl("div", "metric-groups");
  const note = gatewayEl("p", "metric-note", t("Showing a sample of fields"));
  note.hidden = true;
  board.append(toolbar, grid, groupGrid, note);
  frame.append(board);

  const state = perceptionStatePanel(frame);
  const cards = new Map();
  const groupCards = new Map();
  let lastHints = "";
  let filterQuery = "";

  const applyFilter = () => {
    const q = filterQuery.trim().toLowerCase();
    for (const [path, item] of cards) {
      const label = item.label.toLowerCase();
      item.card.hidden = Boolean(q && !path.toLowerCase().includes(q) && !label.includes(q));
    }
    for (const [base, item] of groupCards) {
      item.card.hidden = Boolean(q && !base.toLowerCase().includes(q));
    }
  };
  search.addEventListener("input", () => {
    filterQuery = search.value;
    applyFilter();
  });

  const view = gatewayOpenView(perceptionSourceOf(entry), {
    onSample(sample) {
      const fields = sample.fields || {};
      const hints = perceptionSourceOf(entry)?.field_display || {};
      const hintsKey = JSON.stringify(hints);
      if (lastHints !== hintsKey) {
        lastHints = hintsKey;
        grid.replaceChildren();
        groupGrid.replaceChildren();
        cards.clear();
        groupCards.clear();
      }

      const { scalars, groups } = perceptionSplitIndexedFields(fields);
      const presentScalars = new Set(scalars.map(([p]) => p));
      for (const [path, existing] of cards) {
        if (!presentScalars.has(path)) {
          existing.card.remove();
          cards.delete(path);
        }
      }

      for (const [path, value] of scalars) {
        const label = hints[path]?.label || path;
        let entryCard = cards.get(path);
        const typeKind = typeof value === "number" ? "numeric"
          : typeof value === "boolean" ? "boolean" : "string";
        if (!entryCard || entryCard.typeKind !== typeKind) {
          const card = gatewayEl("article", "metric " + typeKind);
          const name = gatewayEl("span", "metric-label", label);
          name.title = path;
          const valueEl = gatewayEl("strong", "metric-value");
          card.append(name, valueEl);
          let spark = null;
          let rangeEl = null;
          if (typeKind === "numeric") {
            rangeEl = gatewayEl("span", "metric-range");
            card.append(rangeEl);
            spark = perceptionSparkline(180, 38, ["#38bdf8"], stage);
            card.append(spark.canvas);
          }
          if (entryCard) entryCard.card.replaceWith(card);
          else grid.append(card);
          entryCard = {
            card, valueEl, spark, rangeEl, typeKind, label,
            unit: hints[path]?.unit, min: Infinity, max: -Infinity,
          };
          cards.set(path, entryCard);
        }

        if (typeKind === "boolean") {
          entryCard.valueEl.className = "metric-value metric-bool " + (value ? "is-true" : "is-false");
          entryCard.valueEl.textContent = perceptionFormatValue(value);
        } else {
          entryCard.valueEl.textContent = perceptionFormatValue(value)
            + (entryCard.unit && typeof value === "number" ? " " + entryCard.unit : "");
        }

        if (entryCard.spark && typeof value === "number" && Number.isFinite(value)) {
          entryCard.min = Math.min(entryCard.min, value);
          entryCard.max = Math.max(entryCard.max, value);
          if (entryCard.rangeEl && entryCard.min < entryCard.max) {
            entryCard.rangeEl.textContent = `${perceptionFormatValue(entryCard.min)} – ${perceptionFormatValue(entryCard.max)}`;
          }
          entryCard.spark.lines[0].values.push(value);
          if (entryCard.spark.lines[0].values.length > 40) entryCard.spark.lines[0].values.shift();
          entryCard.spark.draw();
        }
      }

      const presentGroups = new Set(groups.map((g) => g.base));
      for (const [base, existing] of groupCards) {
        if (!presentGroups.has(base)) {
          existing.card.remove();
          groupCards.delete(base);
        }
      }

      for (const group of groups) {
        const len = group.items.length;
        const allNumeric = group.items.every((item) => typeof item.value === "number");
        const cols = allNumeric && len === 9 ? 3 : allNumeric && (len === 12 || len === 16) ? 4 : 0;
        let gCard = groupCards.get(group.base);
        if (!gCard || gCard.len !== len || gCard.cols !== cols) {
          const card = gatewayEl("article", "metric-group-card");
          const head = gatewayEl("header", "metric-group-head");
          const title = gatewayEl("span", "metric-label", group.base);
          title.title = group.base;
          const dimText = cols === 3 ? "3×3" : cols === 4 && len === 12 ? "3×4"
            : cols === 4 ? "4×4" : `[${len}]`;
          const badge = gatewayEl("span", "metric-group-badge", dimText);
          head.append(title, badge);
          const body = gatewayEl("div", cols ? "metric-matrix cols-" + cols : "metric-array-list");
          const cells = [];
          for (const item of group.items) {
            const cell = gatewayEl("div", cols ? "metric-matrix-cell" : "metric-array-chip");
            if (!cols) cell.append(gatewayEl("span", "metric-array-idx", `[${item.idx}]`));
            const val = gatewayEl("strong", "metric-array-val", "—");
            cell.append(val);
            body.append(cell);
            cells.push(val);
          }
          card.append(head, body);
          if (gCard) gCard.card.replaceWith(card);
          else groupGrid.append(card);
          gCard = { card, cells, len, cols };
          groupCards.set(group.base, gCard);
        }
        group.items.forEach((item, index) => {
          gCard.cells[index].textContent = perceptionFormatValue(item.value);
        });
      }

      grid.hidden = scalars.length === 0;
      groupGrid.hidden = groups.length === 0;
      const parts = [t("{count} fields", { count: scalars.length })];
      if (groups.length) parts.push(t("{count} arrays", { count: groups.length }));
      summary.textContent = parts.join(" · ");
      applyFilter();
      note.hidden = !sample.truncated;
      state.hide();
    },
  });
  perceptionKeepLive(stage, view, entry);
  perceptionWaitForData(stage, view, entry, state);

}

function perceptionRenderJsonTokens(container, value, indent = 0) {
  const pad = "  ".repeat(indent);
  if (value === null) {
    container.append(gatewayEl("span", "json-null", "null"));
    return;
  }
  if (typeof value === "boolean") {
    container.append(gatewayEl("span", "json-bool", String(value)));
    return;
  }
  if (typeof value === "number") {
    container.append(gatewayEl("span", "json-num", String(value)));
    return;
  }
  if (typeof value === "string") {
    container.append(gatewayEl("span", "json-str", JSON.stringify(value)));
    return;
  }
  if (Array.isArray(value)) {
    if (!value.length) {
      container.append(gatewayEl("span", "json-punc", "[]"));
      return;
    }
    container.append(gatewayEl("span", "json-punc", "[\n"));
    value.forEach((item, index) => {
      container.append(document.createTextNode(pad + "  "));
      perceptionRenderJsonTokens(container, item, indent + 1);
      container.append(gatewayEl("span", "json-punc", index < value.length - 1 ? ",\n" : "\n"));
    });
    container.append(gatewayEl("span", "json-punc", pad + "]"));
    return;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value);
    if (!entries.length) {
      container.append(gatewayEl("span", "json-punc", "{}"));
      return;
    }
    container.append(gatewayEl("span", "json-punc", "{\n"));
    entries.forEach(([k, v], index) => {
      container.append(
        document.createTextNode(pad + "  "),
        gatewayEl("span", "json-key", JSON.stringify(k)),
        gatewayEl("span", "json-punc", ": "),
      );
      perceptionRenderJsonTokens(container, v, indent + 1);
      container.append(gatewayEl("span", "json-punc", index < entries.length - 1 ? ",\n" : "\n"));
    });
    container.append(gatewayEl("span", "json-punc", pad + "}"));
    return;
  }
  container.append(document.createTextNode(String(value)));
}

function perceptionMountGeneric(entry, main, stage) {
  const frame = perceptionFrame(main, "view-generic", entry);
  const inspector = gatewayEl("div", "generic-inspector");
  const bar = gatewayEl("div", "generic-toolbar");
  const titleBadge = gatewayEl("span", "generic-badge", t("Raw JSON"));
  const keysMeta = gatewayEl("span", "generic-meta", "");
  const actions = gatewayEl("div", "generic-actions");
  const modeBtn = gatewayEl("button", "perception-chip", t("Compact"));
  modeBtn.type = "button";
  const copyBtn = gatewayEl("button", "perception-chip", t("Copy"));
  copyBtn.type = "button";
  actions.append(modeBtn, copyBtn);
  bar.append(titleBadge, keysMeta, actions);

  const pre = gatewayEl("pre", "gateway-generic-sample", "{}");
  const tip = gatewayEl("div", "generic-tip", t("Use Rendering above to map custom fields to Pose, IMU, or Camera."));
  inspector.append(bar, pre, tip);
  frame.append(inspector);

  let lastSample = null;
  let compact = false;
  const paint = () => {
    if (!lastSample) return;
    if (compact) {
      pre.textContent = JSON.stringify(lastSample);
    } else {
      pre.replaceChildren();
      perceptionRenderJsonTokens(pre, lastSample);
    }
  };
  modeBtn.addEventListener("click", () => {
    compact = !compact;
    modeBtn.textContent = t(compact ? "Pretty" : "Compact");
    paint();
  });
  copyBtn.addEventListener("click", async () => {
    if (!lastSample) return;
    try {
      await navigator.clipboard?.writeText(JSON.stringify(lastSample, null, 2));
      copyBtn.textContent = t("Copied");
      setTimeout(() => { copyBtn.textContent = t("Copy"); }, 1400);
    } catch (_) { /* clipboard unavailable */ }
  });

  const state = perceptionStatePanel(frame);
  const view = gatewayOpenView(perceptionSourceOf(entry), {
    onSample: (sample) => {
      lastSample = sample;
      const keyCount = sample && typeof sample === "object" ? Object.keys(sample).length : 0;
      keysMeta.textContent = t("{count} keys", { count: keyCount });
      paint();
      state.hide();
    },
  });
  perceptionKeepLive(stage, view, entry);
  perceptionWaitForData(stage, view, entry, state);

}

const perceptionSingles = {
  rgb: perceptionMountCamera,
  depth: perceptionMountDepth,
  snapshot: perceptionMountSnapshot,
  "snapshot-depth": perceptionMountSnapshot,
  pointcloud: perceptionMountCloud,
  scan2d: perceptionMountScan,
  occupancy_grid: perceptionMountGrid,
  pose: perceptionMountPose,
  odometry: perceptionMountPose,
  joints: perceptionMountJoints,
  hand: perceptionMountJoints,
  gripper: perceptionMountGripper,
  imu: perceptionMountImu,
  fields: perceptionMountFields,
  gnss: perceptionMountGnss,
};

// ── Presets ────────────────────────────────────────────────────────────────

function perceptionPaintDepthLegend(legend, source) {
  const layout = source.binary_layout;
  const colorized = source.kind === "depth" && layout
    && ["16uc1", "32fc1"].includes(String(layout.encoding).toLowerCase());
  legend.legend.hidden = !colorized;
  if (colorized) {
    legend.low.textContent = Number(layout.min).toFixed(2) + " " + (layout.unit || "m");
    legend.high.textContent = Number(layout.max).toFixed(2) + " " + (layout.unit || "m");
  }
}

/// Preset: rotatable 3D map with every layer on and a corner switch per layer.
function perceptionMountMap(entry, main, stage) {
  const frame = perceptionFrame(main, "view-3d", entry);
  const host = gatewayEl("div", "map3d-host");
  frame.append(host);
  const scene = perceptionCreateScene(host, stage);
  if (!scene) return;
  const sources = gatewayPerception.sources;
  const queries = gatewayPerception.sceneQueries;
  const selections = workspacePreferences().map;
  const { candidates, chosen } = selectMapLayers(sources, selections);
  const panel = gatewayEl("div", "map3d-layers");
  panel.append(gatewayEl("div", "map3d-title", t("Layers")));
  const toggles = new Map();
  for (const layer of perceptionMapLayers) {
    const members = layer.roles.length ? sources.filter((source) => layer.roles.includes(source.kind)) : [];
    const available = layer.id === "scene" ? Boolean(queries.objects || queries.regions)
      : layer.id === "pose" ? Boolean(chosen.pose) : members.length > 0;
    const label = gatewayEl("label", "map3d-layer" + (available ? "" : " missing"));
    const input = gatewayEl("input");
    input.type = "checkbox";
    input.checked = available;
    input.disabled = !available;
    const light = perceptionLight();
    light.classList.add("map3d-light");
    light.hidden = !available;
    label.append(input, gatewayEl("i", "map3d-swatch " + layer.id), gatewayEl("span", "", t(layer.label)), light);
    label.title = available ? "" : t("Not declared");
    input.addEventListener("change", () => scene.setLayer(layer.id, input.checked));
    panel.append(label);
    toggles.set(layer.id, { input, light, roles: layer.roles, available });
    scene.setLayer(layer.id, input.checked);
  }
  const fixedFrames = new Set(["map", "odom"]);
  let fixedFrame = typeof selections.fixedFrame === "string" && selections.fixedFrame ? selections.fixedFrame : "map";
  fixedFrames.add(fixedFrame);
  const frameLabel = gatewayEl("label", "map3d-source");
  frameLabel.append(gatewayEl("span", "", t("Fixed frame")));
  const frameSelect = gatewayEl("select");
  frameSelect.setAttribute("aria-label", t("Fixed frame"));
  const registerFrame = (frameId) => {
    if (!frameId || typeof frameId !== "string" || fixedFrames.has(frameId)) return;
    fixedFrames.add(frameId);
    const option = gatewayEl("option");
    option.value = frameId;
    option.textContent = frameId;
    frameSelect.append(option);
  };
  for (const frameId of fixedFrames) {
    const option = gatewayEl("option");
    option.value = frameId;
    option.textContent = frameId;
    frameSelect.append(option);
  }
  frameSelect.value = fixedFrame;
  frameLabel.append(frameSelect);
  panel.append(frameLabel);

  const alignment = gatewayEl("div", "map3d-alignment");
  alignment.setAttribute("role", "status");
  alignment.hidden = true;
  const ages = gatewayEl("div", "stage-banner map3d-sample-ages");
  ages.hidden = true;
  const layerNames = { pointcloud: "Point cloud", scan2d: "Laser scan",
    occupancy_grid: "Occupancy grid", pose: "Robot pose" };
  const layerSamples = new Map();
  const alignmentErrors = new Map();
  function reportAlignment(key, message) {
    if (message) alignmentErrors.set(key, message);
    else alignmentErrors.delete(key);
    alignment.textContent = [...alignmentErrors.entries()].map(([layer, reason]) => layer + ": " + reason).join(" · ");
    alignment.hidden = alignmentErrors.size === 0;
  }
  const alignmentVersions = {};
  async function aligned(kind, frameId, stamp, apply) {
    const key = t(layerNames[kind]);
    registerFrame(frameId);
    const version = alignmentVersions[key] = (alignmentVersions[key] || 0) + 1;
    try {
      const transform = await perceptionMapTransform(frameId, stamp, stage.signal, fixedFrame);
      if (stage.signal.aborted || alignmentVersions[key] !== version) return false;
      apply(transform);
      layerSamples.set(kind, Date.now());
      reportAlignment(key, "");
      return true;
    } catch (error) {
      if (stage.signal.aborted || alignmentVersions[key] !== version) return false;
      reportAlignment(key, error.message || t("Coordinate transform unavailable"));
      return false;
    }
  }
  const follow = perceptionChip(t("Follow robot"), true);
  follow.addEventListener("click", () => {
    const next = follow.getAttribute("aria-pressed") !== "true";
    follow.setAttribute("aria-pressed", String(next));
    scene.setFollow(next);
  });
  let layersOpen = false;
  panel.hidden = !layersOpen;
  const layersBtn = perceptionChip(t("Layers"), layersOpen);
  layersBtn.setAttribute("aria-controls", "map3dLayers");
  panel.id = "map3dLayers";
  layersBtn.addEventListener("click", () => {
    layersOpen = !layersOpen;
    panel.hidden = !layersOpen;
    layersBtn.setAttribute("aria-pressed", String(layersOpen));
  });
  const modeSwitch = gatewayEl("div", "map-mode-switch");
  modeSwitch.setAttribute("role", "group");
  modeSwitch.setAttribute("aria-label", t("Map"));
  const modeBtns = new Map();
  let mapDim = "3d";
  for (const [dim, label, tip] of [["2d", "2D", "Switch to 2D view"], ["3d", "3D", "Switch to 3D view"]]) {
    const btn = gatewayEl("button", "map-mode-btn" + (dim === mapDim ? " on" : ""), t(label));
    btn.type = "button";
    btn.dataset.mapMode = dim;
    btn.setAttribute("aria-pressed", String(dim === mapDim));
    btn.title = t(tip);
    btn.addEventListener("click", () => {
      if (mapDim === dim) return;
      mapDim = dim;
      for (const [k, b] of modeBtns) {
        const active = k === dim;
        b.classList.toggle("on", active);
        b.setAttribute("aria-pressed", String(active));
      }
      scene.setViewMode?.(dim);
    });
    modeBtns.set(dim, btn);
    modeSwitch.append(btn);
  }
  const tools = gatewayEl("div", "map3d-tools");
  tools.append(follow, layersBtn, modeSwitch);
  const legend = perceptionLegend([[t("Points"), null], [t("Height"), gatewayEl("i", "height-gradient")]]);
  frame.append(panel, tools, alignment, legend.el, ages);
  const stats = () => {
    legend.cells[0].textContent = String(scene.stats().points);
  };
  const layerViews = new Map();
  const clearLayer = (kind) => {
    const key = t(layerNames[kind]);
    alignmentVersions[key] = (alignmentVersions[key] || 0) + 1;
    layerSamples.delete(kind);
    reportAlignment(key, "");
    if (kind === "pointcloud") {
      scene.setPoints(new Float32Array(0));
      stats();
    } else if (kind === "scan2d") {
      scene.setScan(new Float32Array(0));
      stats();
    } else if (kind === "occupancy_grid") {
      scene.setGrid(null);
    } else if (kind === "pose") {
      stage.pose = null;
      scene.robot.visible = false;
      scene.hasPose = false;
      scene.trailPoints.length = 0;
      scene.trail.geometry.setDrawRange(0, 0);
      scene.requestRender();
    }
  };
  const closeLayer = (kind) => {
    const prev = layerViews.get(kind);
    if (!prev) return;
    layerViews.delete(kind);
    gatewayCloseView(prev);
    const index = stage.views.indexOf(prev);
    if (index >= 0) stage.views.splice(index, 1);
  };
  const layerSinkFor = (kind) => {
    if (kind === "pointcloud") {
      return {
        async onBinary(layout, buffer) {
          const points = gatewayDecodeCloud(layout, buffer);
          if (!points) throw new Error("Invalid point cloud");
          return aligned("pointcloud", layout.frame_id, layout.stamp, transform => {
            scene.setPoints(perceptionTransformPoints(transform, points));
            stats();
          });
        },
      };
    }
    if (kind === "scan2d") {
      return {
        async onBinary(layout, buffer) {
          const scan = gatewayDecodeScan(layout, buffer);
          if (!scan) throw new Error("Invalid laser scan");
          const points = gatewayScanPoints(scan);
          const positions = new Float32Array(points.length / 2 * 3);
          for (let index = 0; index < points.length / 2; index += 1) {
            positions[index * 3] = points[index * 2];
            positions[index * 3 + 1] = points[index * 2 + 1];
          }
          return aligned("scan2d", layout.frame_id, layout.stamp, transform => {
            const mapped = perceptionTransformPoints(transform, positions);
            // LaserScan is a 2D map overlay; retain the transformed XY but draw it above the grid.
            for (let i = 2; i < mapped.length; i += 3) mapped[i] = 0.08;
            scene.setScan(mapped);
            scene.setScanPose(0, 0, 0);
            stats();
          });
        },
      };
    }
    if (kind === "occupancy_grid") {
      return {
        async onBinary(layout, buffer) {
          const grid = gatewayDecodeGrid(layout, buffer);
          if (!grid) throw new Error("Invalid occupancy grid");
          return aligned("occupancy_grid", layout.frame_id, layout.stamp, transform => {
            const alignedGrid = perceptionAlignPlanar(grid, transform);
            scene.setGrid(alignedGrid);
            if (!stage.pose) {
              const cx = grid.width * grid.resolution / 2, cy = grid.height * grid.resolution / 2;
              scene.setHome(alignedGrid.x + Math.cos(alignedGrid.yaw) * cx - Math.sin(alignedGrid.yaw) * cy,
                alignedGrid.y + Math.sin(alignedGrid.yaw) * cx + Math.cos(alignedGrid.yaw) * cy);
            }
          });
        },
      };
    }
    return {
      async onSample(sample) {
        const pose = perceptionSamplePose(sample);
        await aligned("pose", sample.frame_id, sample.stamp, transform => {
          stage.pose = { ...perceptionAlignPlanar(pose, transform), frame: fixedFrame };
          scene.setPose(stage.pose.x, stage.pose.y, stage.pose.yaw);
        });
      },
    };
  };
  const mountLayer = (kind, source) => {
    closeLayer(kind);
    if (!source) return null;
    const view = gatewayOpenView(source, layerSinkFor(kind));
    layerViews.set(kind, view);
    stage.views.push(view);
    return view;
  };
  for (const [kind, items] of Object.entries(candidates)) {
    if (!items.length) continue;
    const toggle = toggles.get(kind === "occupancy_grid" ? "grid" : kind).input;
    const syncLayer = () => {
      clearLayer(kind);
      const view = mountLayer(kind, toggle.checked ? chosen[kind] : null);
      if (view) gatewayRefreshView(view, chosen[kind], stage.signal);
    };
    toggle.addEventListener("change", syncLayer);
    if (toggle.checked) mountLayer(kind, chosen[kind]);
    const label = gatewayEl("label", "map3d-source");
    label.append(gatewayEl("span", "", t(layerNames[kind])));
    const select = gatewayEl("select");
    select.setAttribute("aria-label", t("Source") + " · " + t(layerNames[kind]));
    for (const item of items) {
      const option = gatewayEl("option");
      option.value = item.id;
      option.textContent = (item.provider_id || item.title || item.id) + " · " + (item.contract_id || item.kind);
      select.append(option);
    }
    select.value = chosen[kind].id;
    select.addEventListener("change", () => {
      selections[kind] = select.value;
      saveWorkspacePreferences();
      const nextSource = items.find((item) => item.id === select.value) || null;
      chosen[kind] = nextSource;
      syncLayer();
      stage.signature = perceptionStageSignature(entry);
    });
    label.append(select);
    panel.append(label);
  }

  const sceneLight = toggles.get("scene").light;
  let sceneBusy = false;
  let sceneVersion = 0;
  const pollScene = async () => {
    const liveQueries = gatewayPerception.sceneQueries;
    if (sceneBusy || !toggles.get("scene").input.checked || (!liveQueries.objects && !liveQueries.regions)) return;
    sceneBusy = true;
    const version = sceneVersion;
    const targetFrame = fixedFrame;
    try {
      const [objects, regions] = await Promise.all([
        liveQueries.objects ? perceptionInvoke(stage, liveQueries.objects, {}) : null,
        liveQueries.regions ? perceptionInvoke(stage, liveQueries.regions, {}) : null,
      ]);
      if (stage.signal.aborted || version !== sceneVersion) return;
      if (objects?.objects) stage.objects = objects.objects;
      if (regions?.regions) stage.regions = regions.regions;
      const failed = (liveQueries.objects && !objects) || (liveQueries.regions && !regions);
      perceptionSetLight(sceneLight, failed ? "stale" : "ready");
      const payload = { objects: [], regions: [] };
      let missingFrame = false;
      for (const object of stage.objects || []) {
        if (!object.frame_id) { missingFrame = true; continue; }
        registerFrame(object.frame_id);
        try {
          const transform = await perceptionMapTransform(object.frame_id, object.stamp, stage.signal, targetFrame);
          const angle = perceptionTransformYaw(transform);
          const [x, y, z] = perceptionTransformPoint(transform, Number(object.x) || 0,
            Number(object.y) || 0, Number(object.z) || 0);
          payload.objects.push({ ...object, x, y, z, yaw: (Number(object.yaw) || 0) + angle });
        } catch (_) { missingFrame = true; }
      }
      for (const region of stage.regions || []) {
        if (!region.frame_id) { missingFrame = true; continue; }
        registerFrame(region.frame_id);
        try {
          const transform = await perceptionMapTransform(region.frame_id, region.stamp, stage.signal, targetFrame);
          perceptionTransformYaw(transform);
          const points = [];
          for (let i = 0; i + 1 < (region.points_xy || []).length; i += 2) {
            const [x, y] = perceptionTransformPoint(transform, region.points_xy[i], region.points_xy[i + 1]);
            points.push(x, y);
          }
          payload.regions.push({ ...region, points_xy: points });
        } catch (_) { missingFrame = true; }
      }
      if (stage.signal.aborted || version !== sceneVersion) return;
      reportAlignment(t("Scene objects and regions"), missingFrame ? t("Some scene data has no usable coordinate transform") : "");
      const signature = JSON.stringify(payload);
      if (signature === stage.sceneSignature) return;
      stage.sceneSignature = signature;
      scene.setScene(payload);
    } finally {
      sceneBusy = false;
    }
  };
  toggles.get("scene").input.addEventListener("change", (event) => {
    if (event.target.checked) pollScene();
  });
  frameSelect.addEventListener("change", () => {
    fixedFrame = frameSelect.value || "map";
    selections.fixedFrame = fixedFrame;
    saveWorkspacePreferences();
    sceneVersion += 1;
    alignmentErrors.clear();
    alignment.hidden = true;
    stage.sceneSignature = "";
    scene.setScene({ objects: [], regions: [] });
    for (const [kind, view] of layerViews) {
      clearLayer(kind);
      gatewayCloseView(view);
      view.lastEtag = "";
      view.lastSequence = "";
    }
    scene.setHome(0, 0);
    stage.refresh?.();
    pollScene();
  });
  perceptionEvery(stage, pollScene, 5000);
  function refreshLayers(pointsOnly) {
    for (const [kind, view] of layerViews) {
      const points = kind === "scan2d" || kind === "pointcloud";
      if (points !== pointsOnly) continue;
      const source = gatewayPerception.sources.find(item => item.id === view.source.id);
      if (points) perceptionRefreshPoints(view, source, stage.signal);
      else gatewayRefreshView(view, source, stage.signal);
    }
  }
  perceptionEvery(stage, () => refreshLayers(true), 100);
  stage.refresh = () => {
    refreshLayers(false);
    const layerAges = [];
    for (const [kind, view] of layerViews) {
      const source = gatewayPerception.sources.find(item => item.id === view.source.id);
      const age = perceptionSampleAgeText(layerSamples.get(kind), source);
      if (age) layerAges.push(t(layerNames[kind]) + " · " + age);
    }
    perceptionShowBanner(ages, ...layerAges);
    for (const { light, roles } of toggles.values()) {
      if (!roles.length) continue;
      const members = gatewayPerception.sources.filter((item) => roles.includes(item.kind));
      if (members.length) {
        perceptionSetLight(light, members.some((m) => m.status === "ready") ? "ready" : members[0].status);
      }
    }
  };

}

/// Preset: chassis, arm or hand, gripper and IMU as one board.
function perceptionMountStatus(entry, main, stage) {
  const frame = perceptionFrame(main, "view-status", entry);
  const board = gatewayEl("div", "status-board");
  frame.append(board);
  const sources = gatewayPerception.sources;
  const { chassis, limbs, grippers, gripper, imus, imu } = selectStatusSources(sources);
  const gripperList = grippers || (gripper ? [gripper] : []);
  const imuList = imus || (imu ? [imu] : []);
  if (!chassis && !limbs.length && !gripperList.length && !imuList.length) {
    board.append(gatewayEl("div", "perception-views-empty", t("No status sources declared")));
    return;
  }
  if (chassis) perceptionChassisCard(board, stage, chassis);
  for (const source of limbs) perceptionJointsCard(board, stage, source);
  for (const source of gripperList) perceptionGripperCard(board, stage, source);
  for (const source of imuList) perceptionImuCard(board, stage, source);

}

const perceptionPresets = { map: perceptionMountMap, status: perceptionMountStatus };

// ── Page lifecycle ─────────────────────────────────────────────────────────

function perceptionStageSignature(entry) {
  if (!entry.preset) return entry.role + (perceptionSourceOf(entry)?.render_query || "");
  const group = gatewayPerception.entries.find((item) => item.id === entry.group);
  const itemsSig = (group?.items || []).map((item) => item.id + item.role + (perceptionSourceOf(item)?.render_query || "")).join(",");
  if (entry.group !== "map") return itemsSig;
  const sq = gatewayPerception.sceneQueries;
  const { chosen } = selectMapLayers(gatewayPerception.sources, workspacePreferences().map);
  return JSON.stringify([itemsSig, Object.values(chosen).map(s => s?.id), sq.objects?.id, sq.regions?.id]);
}

function perceptionApplyCatalog(catalog, sources) {
  gatewayPerception.catalog = catalog;
  gatewayPerception.sources = sources;
  gatewayPerception.entries = perceptionBuildEntries({ ...catalog, sources: gatewayPerception.sources });
  // The user's own pick wins; the fallback is only what is shown until it
  // comes back, never what is remembered.
  const wanted = perceptionFindEntry(gatewayPerception.view) || perceptionFindEntry(gatewayPerception.selected)
    || perceptionDefaultEntry();
  gatewayPerception.selected = wanted ? wanted.id : null;
  perceptionRenderSidebar();
  const usePerceptionStage = isPerceptionStageHost();
  if (usePerceptionStage) {
    if (!wanted) {
      perceptionShowEmpty(t("No Gateway data sources"));
    } else {
      const signature = perceptionStageSignature(wanted);
      const stage = gatewayPerception.stage;
      if (!stage || stage.id !== wanted.id || stage.signature !== signature) perceptionMountStage(wanted);
    }
    gatewayById("perceptionGatewayStatus").textContent = gatewayPerception.catalogIssue
      ? t(gatewayPerception.catalogIssue) : !catalog.discovery_ok
        ? t("Atlas discovery unavailable") : wanted ? "" : t("No Gateway data sources");
  }
}

function perceptionApplyOffline(message, { fromControl = false } = {}) {
  gatewayPerception.catalogIssue = "";
  gatewayPerception.catalogReceivedAt = 0;
  gatewayPerception.catalog = null;
  gatewayPerception.sources = [];
  gatewayPerception.entries = perceptionGroupDefs.map((group) => ({ ...group, preset: null, items: [] }));
  gatewayPerception.selected = null;
  perceptionRenderSidebar();
  const usePerceptionStage = isPerceptionStageHost();
  if (usePerceptionStage) {
    perceptionShowEmpty(message || t("Gateway unavailable"));
    const pill = gatewayById("perceptionStageState");
    pill.textContent = message ? t("Not connected") : t("Gateway unavailable");
    pill.dataset.state = "down";
    gatewayById("perceptionGatewayStatus").textContent = message || t("Gateway unavailable");
  }
  if (!fromControl && !gatewayControl.request) {
    cockpitBridge.control.applyOffline?.(message);
  }
}

function perceptionCatalogUnavailable(reason = "Gateway directory update failed. Retrying…") {
  if (!gatewayPerception.catalog?.discovery_ok) {
    perceptionApplyOffline(t(reason), { fromControl: true });
    return;
  }
  gatewayPerception.catalogIssue = reason;
  gatewayById("perceptionGatewayStatus").textContent = t(reason);
}

function perceptionPollCatalog() {
  return gatewayPollCatalog(gatewayPerception, applyWorkspaceCatalog, workspaceCatalogUnavailable, perceptionPollCatalog);
}

function perceptionSyncViewsToggle() {
  const views = gatewayById("perceptionViews");
  const toggle = gatewayById("perceptionViewsToggle");
  if (!views || !toggle) return;
  const open = perceptionNarrowMedia.matches
    ? gatewayPerception.drawerOpen
    : !views.classList.contains("collapsed");
  views.inert = !open;
  toggle.classList.toggle("active", open);
  toggle.setAttribute("aria-expanded", String(open));
  toggle.setAttribute("aria-pressed", String(open));
}

function perceptionToggleDrawer(open) {
  const views = gatewayById("perceptionViews");
  if (!views) return;
  if (perceptionNarrowMedia.matches) {
    const drawerOpen = open === undefined ? !gatewayPerception.drawerOpen : Boolean(open);
    gatewayPerception.drawerOpen = drawerOpen;
    views.classList.toggle("drawer-open", drawerOpen);
    gatewayById("perceptionViewsBackdrop").hidden = !drawerOpen;
    perceptionSyncViewsToggle();
    if (drawerOpen && !views.contains(document.activeElement)) {
      const active = views.querySelector(".perception-row.active") || gatewayById("perceptionViewsClose");
      active?.focus({ preventScroll: true });
    } else if (!drawerOpen && views.contains(document.activeElement)) {
      gatewayById("perceptionViewsToggle")?.focus({ preventScroll: true });
    }
    return;
  }
  const nextOpen = open === undefined ? views.classList.contains("collapsed") : Boolean(open);
  views.classList.toggle("collapsed", !nextOpen);
  gatewayPerception.drawerOpen = false;
  gatewayById("perceptionViewsBackdrop").hidden = true;
  try {
    localStorage.setItem(perceptionSidebarKey, nextOpen ? "open" : "collapsed");
  } catch (_) { /* private browsing */ }
  perceptionSyncViewsToggle();
  if (!nextOpen && views.contains(document.activeElement)) {
    gatewayById("perceptionViewsToggle")?.focus({ preventScroll: true });
  }
}

/// ↑ / ↓ walk the sidebar in display order, expanding a folded group if needed.
function perceptionStep(delta) {
  const ids = [...gatewayPerception.rows.keys()];
  if (!ids.length) return;
  const index = ids.indexOf(gatewayPerception.selected);
  const targetIndex = index === -1
    ? (delta > 0 ? 0 : ids.length - 1)
    : (index + delta + ids.length) % ids.length;
  const next = ids[targetIndex];
  if (!next) return;
  const target = perceptionFindEntry(next);
  if (!target?.preset && gatewayPerception.collapsed.includes(target?.group)) perceptionToggleGroup(target.group);
  perceptionSelect(next);
  const row = gatewayPerception.rows.get(next);
  row?.scrollIntoView({ block: "nearest" });
  const views = gatewayById("perceptionViews");
  if (views && !views.inert) row?.querySelector(".perception-row-main")?.focus({ preventScroll: true });
}

function perceptionOnKeydown(event) {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  if (event.target.closest("input,textarea,select,[contenteditable]")) return;
  if (!isWorkspacePage() || gatewayById("gatewayControl")?.hidden) return;
  if (typeof gatewayControl !== "undefined" && gatewayControl.drive) return;
  if (document.querySelector(".modal-backdrop:not([hidden]), dialog[open], #settingsPopover:not([hidden])")) return;
  if (event.key === "Escape") {
    if (perceptionNarrowMedia.matches && gatewayPerception.drawerOpen) {
      event.preventDefault();
      perceptionToggleDrawer(false);
    }
    return;
  }
  const stage = gatewayPerception.stage;
  if (!stage) return;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (event.target.closest("button,summary,details,a") && !event.target.closest("#perceptionViews")) return;
    event.preventDefault();
    perceptionStep(event.key === "ArrowDown" ? 1 : -1);
  }
}

function perceptionRelabel() {
  if (!isWorkspacePage() && !gatewayPerception.request) return;
  if (gatewayPerception.catalog) {
    gatewayPerception.entries = perceptionBuildEntries({ ...gatewayPerception.catalog, sources: gatewayPerception.sources });
  }
  perceptionRenderSidebar(true);
  if (isPerceptionStageHost()) {
    const stage = gatewayPerception.stage;
    if (stage) perceptionMountStage(perceptionFindEntry(stage.id));
    else if (gatewayPerception.catalog) applyWorkspaceCatalog(gatewayPerception.catalog);
    else if (gatewayPerception.request) perceptionApplyOffline();
    else if (isWorkspacePage() && !state.settings.gatewayUrl) {
      perceptionApplyOffline(t("Client Gateway is not configured"));
    }
  }
}

function perceptionRestorePreferences() {
  gatewayPerception.collapsed = [];
  try {
    gatewayPerception.view = workspacePreferences().view;
    const collapsed = JSON.parse(localStorage.getItem(perceptionGroupsKey) || "[]");
    if (Array.isArray(collapsed)) gatewayPerception.collapsed = collapsed;
    const sidebarState = localStorage.getItem(perceptionSidebarKey);
    const defaultCollapsed = sidebarState ? sidebarState === "collapsed" : !isWorkspaceObserve();
    gatewayById("perceptionViews")?.classList.toggle("collapsed", defaultCollapsed);
  } catch (_) { /* private browsing */ }
  perceptionSyncViewsToggle();
}

async function startGatewayPerception() {
  try { await gatewayLoadInterfaceConfig(); } catch (_) { /* retain browser preferences */ }
  if (!isWorkspacePage()) return;
  if (!gatewayPerception.prefsRestored) {
    gatewayPerception.prefsRestored = true;
    perceptionRestorePreferences();
  } else {
    perceptionSyncViewsToggle();
  }
  try { await import("/static/perception3d.bundle.js"); }
  catch (_) { /* The 2D views remain available. */ }
  if (!isWorkspacePage()) return;
  if (gatewayPerception.stage?.needs3d && window.RobonixPerception3D) {
    const entry = perceptionFindEntry(gatewayPerception.stage.id);
    if (entry) perceptionMountStage(entry);
  }
  if (document.hidden) {
    gatewayPerception.pausedByVisibility = true;
    return;
  }
  gatewayPerception.pausedByVisibility = false;
  if (gatewayControl.request) return;
  if (gatewayPerception.request) return;
  gatewayPerception.request = new AbortController();
  perceptionPollCatalog();
}

function stopGatewayPerception() {
  gatewayPerception.request?.abort();
  gatewayPerception.request = null;
  gatewayPerception.pausedByVisibility = false;
  gatewayPerception.nextPollAt = 0;
  gatewayPerception.catalogIssue = "";
  gatewayPerception.catalogReceivedAt = 0;
  gatewayPerception.catalog = null;
  clearTimeout(gatewayPerception.timer);
  gatewayPerception.timer = null;
  perceptionTeardownStage();
  perceptionLimitsPromise = null;
  gatewayPerception.drawerOpen = false;
  gatewayById("perceptionViews")?.classList.remove("drawer-open");
  gatewayById("perceptionViewsBackdrop").hidden = true;
  perceptionSyncViewsToggle();
}

gatewayById("perceptionViewsToggle").addEventListener("click", () => perceptionToggleDrawer());
gatewayById("perceptionViewsClose").addEventListener("click", () => perceptionToggleDrawer(false));
gatewayById("perceptionViewsBackdrop").addEventListener("click", () => perceptionToggleDrawer(false));
perceptionNarrowMedia.addEventListener("change", () => {
  if (!perceptionNarrowMedia.matches) {
    gatewayPerception.drawerOpen = false;
    gatewayById("perceptionViews")?.classList.remove("drawer-open");
    gatewayById("perceptionViewsBackdrop").hidden = true;
  }
  perceptionSyncViewsToggle();
});
document.addEventListener("keydown", perceptionOnKeydown);
window.addEventListener("robonix:i18n", perceptionRelabel);
window.addEventListener("robonix:theme", () => {
  gatewayPerception.stage?.themeRepaints?.forEach((fn) => fn());
});

if (typeof cockpitBridge !== "undefined") {
  Object.assign(cockpitBridge.perception, {
    select: perceptionSelect,
    teardownStage: perceptionTeardownStage,
    updateRows: perceptionUpdateRows,
    applyOffline: perceptionApplyOffline,
    syncViewsToggle: perceptionSyncViewsToggle,
    toggleDrawer: perceptionToggleDrawer,
    statusOf: perceptionStatusOf,
    statusText: perceptionStatusText,
    roleLabels: perceptionRoleLabels,
  });
}
