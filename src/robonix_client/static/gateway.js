/// Client Gateway plumbing shared by the Perception and Control pages:
/// catalog state, source subscriptions, binary decoders and painters.

const gatewayPerception = {
  timer: null,
  tick: null,
  request: null,
  catalog: null,
  catalogReceivedAt: 0,
  catalogIssue: "",
  sources: [],
  entries: [],
  sceneQueries: {},
  selected: null,
  view: null,
  rows: new Map(),
  collapsed: [],
  drawerOpen: false,
  prefsRestored: false,
  pausedByVisibility: false,
};

const gatewayStatus = { waiting: "Waiting for data", unavailable: "Unavailable", ready: "Live" };

function gatewaySourceSampleState(source) {
  const state = source?.sample_state;
  if (["available", "never_received", "expired", "invalid"].includes(state)) return state;
  if (source?.status === "ready") return "available";
  if (source?.status === "waiting") return "never_received";
  if (source?.status === "stale") return "expired";
  if (source?.decode_error || source?.reason === "Sample could not be decoded") return "invalid";
  return "unknown";
}

function gatewaySourceSampleStateText(source) {
  return t({
    available: "Sample received",
    never_received: "No sample received",
    expired: "Last sample expired",
    invalid: "Sample invalid",
    unknown: "Source data state unknown",
  }[gatewaySourceSampleState(source)]);
}

function gatewaySourceSummaryText(source) {
  const connection = t(cockpitBridge.perception.statusText?.[
    cockpitBridge.perception.statusOf?.(source?.status) || source?.status
  ] || source?.status || "Down");
  return `${connection} · ${gatewaySourceSampleStateText(source)}`;
}

const GNSS_STATUS_MAX_AGE_MS = 5000;

function gatewayParseGnssSample(sample, receiverStatus = null) {
  const root = sample?.fields && typeof sample.fields === "object" ? sample.fields : sample || {};
  const number = (value) => typeof value === "number" ? value : NaN;
  const lat = number(root.latitude ?? root.lat);
  const lon = number(root.longitude ?? root.lon ?? root.lng);
  const alt = number(root.altitude ?? root.alt ?? root.height);
  const covarianceType = root.position_covariance_type;
  const east = number(root.position_covariance?.[0] ?? root["position_covariance[0]"]);
  const north = number(root.position_covariance?.[4] ?? root["position_covariance[4]"]);
  const statusCode = root["status.status"] ?? root.status?.status ?? root.status;
  const coordinatesValid = Number.isFinite(lat) && Number.isFinite(lon)
    && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  const sec = root["header.stamp.sec"] ?? root.header?.stamp?.sec;
  const nanosec = root["header.stamp.nanosec"] ?? root.header?.stamp?.nanosec;
  if (receiverStatus && sample && (receiverStatus.fix_stamp_valid !== true
      || !Number.isInteger(sec) || !Number.isInteger(nanosec)
      || (receiverStatus["fix_stamp.sec"] ?? receiverStatus.fix_stamp?.sec) !== sec
      || (receiverStatus["fix_stamp.nanosec"] ?? receiverStatus.fix_stamp?.nanosec) !== nanosec)) {
    receiverStatus = null;
  }
  const navSatLabels = { [-1]: "No Fix", 0: "Fix available", 1: "SBAS Fix", 2: "GBAS Fix" };
  const receiverLabels = ["No GNSS measurements", "Stale fix", "No Fix", "Single Fix", "Differential Fix", "PPS Fix",
    "RTK Fix", "RTK Float", "Dead reckoning", "Manual fix", "Simulation fix", "Solution quality unknown"];
  const explicitLabels = ["RTK Fix", "RTK Fixed", "RTK Float", "3D Fix", "2D Fix", "No Fix", "SBAS Fix", "GBAS Fix", "DGPS"];
  const explicit = String(root.fix_type ?? "").trim().toLowerCase();
  const solutionLabel = receiverStatus ? receiverLabels[number(receiverStatus.state)]
    : navSatLabels[number(statusCode)] || explicitLabels.find(label => label.toLowerCase() === explicit);
  const fixLabel = solutionLabel || "Solution quality unknown";
  const noFix = ["No GNSS measurements", "Stale fix", "No Fix"].includes(fixLabel) || statusCode === -1;
  const valid = coordinatesValid && !noFix;
  const hdop = number(receiverStatus ? receiverStatus.hdop : root.hdop);
  const satellites = receiverStatus ? receiverStatus.satellites
    : root.satellites ?? root.num_satellites ?? root.sats ?? root.satellites_used;
  const accuracy = valid && [1, 2, 3].includes(covarianceType) && east >= 0 && north >= 0
    && Number.isFinite(east + north) ? Math.sqrt(east + north) : null;
  return {
    valid,
    lat: valid ? lat : null,
    lon: valid ? lon : null,
    alt: valid && Number.isFinite(alt) ? alt : null,
    sats: Number.isInteger(satellites) && satellites >= 0 && satellites < 65535 ? satellites : null,
    accuracy,
    accuracyApproximate: covarianceType === 1,
    hdop: Number.isFinite(hdop) && hdop >= 0 ? hdop : null,
    fixLabel,
    fixClass: noFix || fixLabel === "Solution quality unknown" ? "none"
      : ["SBAS Fix", "GBAS Fix", "Differential Fix", "RTK Float"].includes(fixLabel) ? "sbas" : "fix",
  };
}

function gatewayGnssStatusSource(source, sources) {
  if (!source?.provider_id) return null;
  return sources.find(item => item.provider_id === source.provider_id
    && item.contract_id === "robonix/primitive/gnss/rtk_status" && !item.render_kind) || null;
}

function gatewayGnssReading(gnss, positionSource) {
  const source = gnss.qualitySource;
  const sampleState = gatewaySourceSampleState(source);
  const status = source && !["expired", "invalid"].includes(sampleState)
    && source.status !== "unavailable" && (source.sample_age_s ?? 0) * 1000 <= GNSS_STATUS_MAX_AGE_MS
    && Date.now() - gnss.qualityReceivedAt <= GNSS_STATUS_MAX_AGE_MS ? gnss.receiverStatus : null;
  const fix = ["expired", "invalid"].includes(gatewaySourceSampleState(positionSource)) ? null : gnss.rawFix;
  return fix || status ? gatewayParseGnssSample(fix, status) : null;
}

function gatewayRefreshGnssStatus(gnss, source, signal, repaint) {
  if (gnss.qualitySource?.id !== source?.id) {
    if (gnss.qualityView) gatewayCloseView(gnss.qualityView);
    gnss.receiverStatus = null;
    gnss.qualityView = source ? gatewayOpenView(source, {
      onSample(sample) {
        gnss.receiverStatus = sample.fields || sample;
        gnss.qualityReceivedAt = Date.now();
        repaint();
      },
    }) : null;
  }
  gnss.qualitySource = source;
  if (gnss.qualityView) gatewayRefreshView(gnss.qualityView, source, signal);
}

function gatewayGnssAccuracyText(data) {
  if (data?.accuracy == null) return "";
  return `${data.accuracyApproximate ? "≈" : ""}${data.accuracy.toFixed(2)} m`;
}

const gatewayById = (id) => document.getElementById(id);

if (typeof globalThis.t !== "function") {
  globalThis.t = (key, params) => (typeof window !== "undefined" && window.RobonixI18N
    ? window.RobonixI18N.t(key, params)
    : String(key || "").replace(/\{(\w+)\}/g, (_, k) => (params && k in params ? String(params[k]) : `{${k}}`)));
}

const workspaceModeKey = "robonix.workspace.mode";

function loadWorkspaceMode() {
  try {
    return localStorage.getItem(workspaceModeKey) === "control" ? "control" : "observe";
  } catch (_) {
    return "observe";
  }
}

function isWorkspacePage() {
  return state.activePage === "cockpit";
}

function isWorkspaceObserve() {
  return isWorkspacePage() && (state.workspaceMode || "observe") === "observe";
}

function isWorkspaceControl() {
  return isWorkspacePage() && state.workspaceMode === "control";
}

/// Returns true when the Cockpit center stage is hosted by Perception views
/// (3D map, Fields, etc.) rather than Control's direct camera/sensor stage.
function isPerceptionStageHost() {
  return typeof gatewayControl === "undefined" || gatewayControl.stageHost === "perception";
}

// Old browser settings had no deployment identity. Adopt them once for the
// first configured Gateway; future deployments start with their own defaults.
let selectionPrefsUrl;
let selectionPrefs;
function workspacePreferences() {
  const url = state.settings.gatewayUrl || "";
  if (selectionPrefsUrl === url) return selectionPrefs;
  selectionPrefsUrl = url;
  const key = "robonix.workspace.selection.v1:" + url;
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem(key));
    if (!saved && url) {
      saved = JSON.parse(localStorage.getItem("robonix.control.prefs.v1")) || {};
      saved.view = localStorage.getItem("robonix.perception.view");
      localStorage.setItem(key, JSON.stringify(saved));
      localStorage.removeItem("robonix.control.prefs.v1");
      localStorage.removeItem("robonix.perception.view");
    }
  } catch (_) { /* Storage may be unavailable. */ }
  const ids = value => Array.isArray(value) ? value.filter(id => typeof id === "string") : [];
  selectionPrefs = {
    hiddenSensors: ids(saved?.hiddenSensors), pinnedViews: ids(saved?.pinnedViews),
    joystickMode: saved?.joystickMode === "dual" ? "dual" : "single",
    speedPreset: ["safe", "medium", "fast", "custom"].includes(saved?.speedPreset) ? saved.speedPreset : "safe",
    customSpeeds: saved?.customSpeeds && typeof saved.customSpeeds === "object"
      && !Array.isArray(saved.customSpeeds) ? saved.customSpeeds : {},
    mainSourceId: typeof saved?.mainSourceId === "string" ? saved.mainSourceId : null,
    controllerId: typeof saved?.controllerId === "string" ? saved.controllerId : null,
    view: typeof saved?.view === "string" ? saved.view : null,
    map: saved?.map && typeof saved.map === "object" ? saved.map : {},
  };
  return selectionPrefs;
}

function saveWorkspacePreferences() {
  const prefs = workspacePreferences();
  if (!selectionPrefsUrl) return;
  try {
    localStorage.setItem("robonix.workspace.selection.v1:" + selectionPrefsUrl, JSON.stringify(prefs));
  } catch (_) { /* The in-memory selection remains usable. */ }
}

const gatewayRenderKey = "robonix.perception.render.v1";
let gatewayInterfaceConfig = null;
let gatewayInterfaceLoading = null;
let gatewayInterfaceWrites = Promise.resolve();

function gatewayLoadInterfaceConfig() {
  if (gatewayInterfaceLoading) return gatewayInterfaceLoading;
  gatewayInterfaceLoading = (async () => {
    const response = await fetch("/api/interface-config");
    if (!response.ok) throw new Error("Interface configuration unavailable");
    const saved = await response.json();
    let legacy = {};
    try { legacy = JSON.parse(localStorage.getItem(gatewayRenderKey) || "{}"); } catch (_) {}
    if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) legacy = {};
    gatewayInterfaceConfig = saved;
    for (const [key, value] of Object.entries(legacy)) {
      if (key in (gatewayInterfaceConfig.perception || {})) continue;
      const write = await fetch("/api/interface-config", { method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ section: "perception", key, value, if_missing: true }) });
      if (!write.ok) throw new Error("Could not migrate interface settings");
      gatewayInterfaceConfig = await write.json();
    }
    try { localStorage.removeItem(gatewayRenderKey); } catch (_) {}
    return gatewayInterfaceConfig;
  })().catch(error => { gatewayInterfaceLoading = null; throw error; });
  return gatewayInterfaceLoading;
}

function gatewayUpdateInterfaceConfig(update) {
  const next = gatewayInterfaceWrites.catch(() => {}).then(async () => {
    await gatewayLoadInterfaceConfig();
    const previous = gatewayInterfaceConfig;
    const copy = structuredClone(previous);
    update(copy);
    for (const section of ["perception"]) {
      const keys = new Set([...Object.keys(previous[section]), ...Object.keys(copy[section])]);
      for (const key of keys) {
        if (JSON.stringify(previous[section][key]) === JSON.stringify(copy[section][key])) continue;
        const response = await fetch("/api/interface-config", { method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ section, key, value: copy[section][key] ?? null }) });
        if (!response.ok) throw new Error("Could not save interface settings");
        gatewayInterfaceConfig = await response.json();
      }
    }
    return gatewayInterfaceConfig;
  });
  gatewayInterfaceWrites = next;
  return next;
}

function applyWorkspaceCatalog(catalog, receivedAt) {
  if (!catalog) return;
  if (receivedAt && isWorkspaceObserve() && catalog.discovery_ok === false && gatewayPerception.catalog?.discovery_ok) {
    perceptionCatalogUnavailable("Atlas discovery unavailable. Retrying…");
    controlApplyOffline(t("Atlas discovery unavailable"), { fromPerception: true });
    return;
  }
  if (receivedAt) {
    gatewayPerception.catalogIssue = "";
    gatewayPerception.catalogReceivedAt = receivedAt;
  }
  const preferences = gatewayRenderPreferences();
  const sources = (catalog.sources || []).map(source =>
    gatewayRenderSource(source, preferences[gatewayRenderIdentity(source)]));
  // Keep the wire catalog for reapplying or removing a render preference.
  // Both pages receive the same projections of the original sources.
  perceptionApplyCatalog(catalog, sources);
  if (!gatewayPerception.catalogIssue) controlApplyCatalog({ ...catalog, sources });
  gatewayConfigureMux(catalog);
}

function workspaceCatalogUnavailable() {
  if (isWorkspaceObserve()) {
    perceptionCatalogUnavailable();
    controlApplyOffline(undefined, { fromPerception: true });
  } else {
    controlApplyOffline();
  }
}

function gatewayRenderIdentity(source) {
  return JSON.stringify([state.settings.gatewayUrl, source.provider_id, source.contract_id, source.contract_version]);
}

function gatewayRenderPreferences() {
  if (gatewayInterfaceConfig) return { ...gatewayInterfaceConfig.perception };
  try {
    const saved = JSON.parse(localStorage.getItem(gatewayRenderKey) || "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
  } catch (_) { return {}; }
}

function gatewayRenderSource(source, preference) {
  if (source.status === "stale" && source.reason === "The last sample has expired") {
    source = { ...source, reason: "" };
  }
  if (!preference) return source;
  if (preference.kind && !source.render_kinds?.includes(preference.kind)) return source;
  const kind = preference.kind || "";
  const fps = Number(preference.fps) > 0 ? Number(preference.fps) : 0;
  const quality = Number(preference.quality) > 0 ? Number(preference.quality) : 0;
  if (!kind && !fps && !quality) return source;
  const params = {};
  if (kind) {
    params.kind = kind;
    params.mapping = preference.mapping || "{}";
  }
  if (fps) params.fps = String(fps);
  if (quality) params.quality = String(quality);
  const query = "?" + new URLSearchParams(params);
  const base = "/api/v1/sources/" + encodeURIComponent(source.id);
  const streamKind = kind || source.kind;
  const structured = ["fields", "pose", "odometry", "imu", "joints"].includes(kind);
  return { ...source, kind: streamKind,
    render_kind: kind || source.render_kind || "",
    render_mapping: kind ? preference.mapping || "{}" : (source.render_mapping || "{}"),
    render_query: query,
    status: source.raw_available ? "ready" : source.status,
    reason: source.raw_available ? "" : source.reason,
    ...(kind && source.raw_available && source.sample_state === "invalid"
      ? { sample_state: "available", decode_error: "" } : {}),
    snapshot_path: base + "/snapshot" + query,
    stream_path: streamKind === "rgb" ? base + "/stream" + query : undefined,
    ws_path: structured ? base + "/ws" + query : undefined,
    binary_url: base.replace("/api/v1/", "/api/gateway/v1/") + "/binary" + query,
    binary_layout: undefined,
  };
}

function gatewayImuAngles(sample) {
  return sample.orientation_covariance?.[0] === -1 ? null : gatewayEuler(sample.orientation);
}

function gatewayEuler(q) {
  if (!q || ![q.x, q.y, q.z, q.w].every(Number.isFinite)) return null;
  const norm = Math.hypot(q.x, q.y, q.z, q.w);
  if (norm < 1e-6) return null;
  const [x, y, z, w] = [q.x, q.y, q.z, q.w].map((value) => value / norm);
  return {
    roll: Math.atan2(2 * (w * x + y * z), 1 - 2 * (x * x + y * y)),
    pitch: Math.asin(Math.max(-1, Math.min(1, 2 * (w * y - z * x)))),
    yaw: Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)),
  };
}

function gatewayEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/// Accept a gateway path only when it really belongs to this source, then
/// point it at the client proxy instead of the gateway origin.
function gatewaySourcePath(path, id, operation) {
  const expected = "/api/v1/sources/" + encodeURIComponent(id) + "/" + operation;
  if (typeof path !== "string" || !path.startsWith(expected)) return "";
  const url = new URL(path, location.origin);
  if (url.origin !== location.origin || url.pathname !== expected) return "";
  if ([...url.searchParams.keys()].some((key) => !["kind", "mapping", "fps", "quality"].includes(key))) return "";
  return url.pathname.replace("/api/v1/", "/api/gateway/v1/") + url.search;
}

/// Point a gateway-relative path (/api/v1/...) at the client proxy.
function gatewayPath(path) {
  return typeof path === "string" ? path.replace("/api/v1/", "/api/gateway/v1/") : "";
}

function gatewayCacheBust(path) {
  return path + (path.includes("?") ? "&" : "?") + "t=" + Date.now();
}

function gatewayStreamUrl(path) {
  return (location.protocol === "https:" ? "wss:" : "ws:") + "//" + location.host + path;
}

// ── Binary decoders ────────────────────────────────────────────────────────

/// PointCloud2 → Float32Array of x,y,z triples (z = 0 when the cloud has no
/// z field). Null when the layout cannot be read.
function gatewayDecodeCloud(layout, buffer) {
  if (!layout || !Array.isArray(layout.fields) || buffer.byteLength > 64 * 1024 * 1024) return null;
  const width = Number(layout.width), height = Number(layout.height ?? 1);
  const step = Number(layout.point_step), rowStep = Number(layout.row_step ?? width * step);
  if (![width, height, step, rowStep].every(Number.isSafeInteger)
      || width < 0 || height < 0 || step <= 0 || rowStep < width * step
      || rowStep * height > buffer.byteLength) return null;
  const fields = ["x", "y", "z"].map(name => layout.fields.find(field => field.name === name));
  if (!fields[0] || !fields[1] || fields.some(field => field && (
      field.datatype !== 7 || !Number.isSafeInteger(field.offset) || field.offset < 0
      || field.offset + 4 > step || Number(field.count ?? 1) !== 1))) return null;
  const count = width * height;
  const stride = Math.max(1, Math.ceil(count / 400000));
  const out = new Float32Array(Math.ceil(count / stride) * 3);
  const data = new DataView(buffer);
  const little = !layout.is_bigendian;
  let written = 0;
  for (let index = 0; index < count; index += stride) {
    const offset = Math.floor(index / width) * rowStep + (index % width) * step;
    const px = data.getFloat32(offset + fields[0].offset, little);
    const py = data.getFloat32(offset + fields[1].offset, little);
    const pz = fields[2] ? data.getFloat32(offset + fields[2].offset, little) : 0;
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;
    if (Math.abs(px) > 60 || Math.abs(py) > 60 || Math.abs(pz) > 60) continue;
    out[written * 3] = px;
    out[written * 3 + 1] = py;
    out[written * 3 + 2] = pz;
    written += 1;
  }
  return out.subarray(0, written * 3);
}

/// LaserScan → ranges with the polar layout needed to place them.
function gatewayDecodeScan(layout, buffer) {
  const count = Number(layout?.ranges_count) || 0;
  if (!Number.isSafeInteger(count) || count < 1 || count > 1000000 || buffer.byteLength < count * 4) return null;
  return {
    ranges: new Float32Array(buffer, 0, count),
    angleMin: Number(layout.angle_min) || 0,
    increment: Number(layout.angle_increment) || 0,
    rangeMin: Number(layout.range_min) || 0,
    rangeMax: Number(layout.range_max) || 0,
    intensities: Number(layout.intensities_count) || 0,
  };
}

/// Valid scan returns as x,y pairs in the sensor frame.
function gatewayScanPoints(scan) {
  const out = new Float32Array(scan.ranges.length * 2);
  let written = 0;
  for (let index = 0; index < scan.ranges.length; index += 1) {
    const range = scan.ranges[index];
    if (!Number.isFinite(range) || range < scan.rangeMin || range > scan.rangeMax || range <= 0) continue;
    const angle = scan.angleMin + index * scan.increment;
    out[written * 2] = Math.cos(angle) * range;
    out[written * 2 + 1] = Math.sin(angle) * range;
    written += 1;
  }
  return out.subarray(0, written * 2);
}

/// OccupancyGrid → cells plus the map placement of cell (0,0).
function gatewayDecodeGrid(layout, buffer) {
  const width = Number(layout?.width) || 0;
  const height = Number(layout?.height) || 0;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
      || width * height > 16 * 1024 * 1024 || buffer.byteLength < width * height) return null;
  const origin = layout.origin || {};
  const position = origin.position || {};
  const { x = 0, y = 0, z = 0, w = 1 } = origin.orientation || {};
  return {
    width,
    height,
    cells: new Int8Array(buffer, 0, width * height),
    resolution: Number(layout.resolution) || 0,
    x: Number(position.x) || 0,
    y: Number(position.y) || 0,
    yaw: Math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z)),
  };
}

function gatewayIsLightTheme() {
  return Boolean(
    (typeof window !== "undefined" && window.RobonixTheme?.isLight?.()) ||
      (typeof document !== "undefined" && document.documentElement?.getAttribute("data-theme") === "light"),
  );
}

/// Shared palette for costmaps: unknown is see-through, free adapts to light/dark
/// theme, cost ramps teal → amber → red, and occupied uses high-contrast ink.
function gatewayGridColor(value, light = gatewayIsLightTheme()) {
  if (value < 0) return [0, 0, 0, 0];
  if (value === 0) return light ? [255, 255, 255, 232] : [16, 26, 38, 215];
  if (value >= 50) return light ? [15, 23, 42, 240] : [232, 238, 245, 240];
  const ratio = value / 50;
  const stops = light
    ? (ratio < 0.5 ? [[14, 165, 233], [217, 119, 6]] : [[217, 119, 6], [225, 29, 72]])
    : (ratio < 0.5 ? [[34, 211, 238], [251, 191, 36]] : [[251, 191, 36], [251, 113, 133]]);
  const [left, right] = stops;
  const mix = ratio < 0.5 ? ratio * 2 : (ratio - 0.5) * 2;
  return [...left.map((channel, index) => Math.round(channel + (right[index] - channel) * mix)), light ? 220 : 205];
}

// ── 2D painters ────────────────────────────────────────────────────────────

/// Size a canvas to its CSS box at device resolution; returns the 2D context
/// drawing in CSS pixels, or null while the canvas has no layout yet.
function gatewayFitCanvas(canvas) {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return null;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = canvas.getContext("2d");
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  return context;
}

function drawGatewayGrid(canvas, grid) {
  const context = gatewayFitCanvas(canvas);
  if (!context) return;
  const { width, height } = grid;
  const offscreen = gatewayGridRaster(grid);
  const viewWidth = canvas.clientWidth;
  const viewHeight = canvas.clientHeight;
  const scale = Math.min((viewWidth - 48) / width, (viewHeight - 48) / height);
  if (scale <= 0) return;
  const drawWidth = width * scale;
  const drawHeight = height * scale;
  const left = (viewWidth - drawWidth) / 2;
  const top = (viewHeight - drawHeight) / 2;
  const cellSize = grid.resolution || 0.05;
  const ox = left - grid.x / cellSize * scale;
  const oy = top + drawHeight + grid.y / cellSize * scale;
  const yaw = Number(grid.yaw) || 0;
  context.save();
  if (Math.abs(yaw) > 1e-4) {
    context.translate(ox, oy);
    context.rotate(-yaw);
    context.translate(-ox, -oy);
  }
  const light = gatewayIsLightTheme();
  context.fillStyle = light ? "#e8eef5" : "#080a0f";
  context.fillRect(left, top, drawWidth, drawHeight);
  context.imageSmoothingEnabled = offscreen.width < width || scale < 1;
  context.drawImage(offscreen, left, top, drawWidth, drawHeight);
  context.strokeStyle = light ? "rgba(15, 23, 42, 0.16)" : "rgba(255, 255, 255, 0.12)";
  context.lineWidth = 1;
  context.strokeRect(left + 0.5, top + 0.5, drawWidth - 1, drawHeight - 1);
  // The grid origin: where the map's own (0,0) sits relative to the image.
  context.strokeStyle = light ? "rgba(124, 58, 237, 0.9)" : "rgba(170, 123, 236, 0.9)";
  context.beginPath();
  context.moveTo(ox - 6, oy);
  context.lineTo(ox + 6, oy);
  context.moveTo(ox, oy - 6);
  context.lineTo(ox, oy + 6);
  context.stroke();
  context.restore();
  canvas.setAttribute("aria-label", t("Occupancy grid · {width}×{height}", { width, height }));
}

function drawGatewayScan(canvas, scan) {
  const context = gatewayFitCanvas(canvas);
  if (!context) return;
  const light = gatewayIsLightTheme();
  const viewWidth = canvas.clientWidth;
  const viewHeight = canvas.clientHeight;
  const maxRange = Math.min(scan.rangeMax || 10, 60) || 10;
  const radius = Math.min(viewWidth, viewHeight) / 2 - 44;
  if (radius <= 4) return;
  const scale = radius / maxRange;
  const centerX = viewWidth / 2;
  const centerY = viewHeight / 2;
  const ringStep = [0.5, 1, 2, 5, 10, 20, 50].find((step) => maxRange / step <= 5) || 50;
  context.lineWidth = 1;
  context.font = "10px 'JetBrains Mono', 'Noto Sans CJK SC', ui-monospace, SFMono-Regular, Menlo, monospace";
  context.textAlign = "left";
  context.textBaseline = "bottom";
  for (let ring = ringStep; ring <= maxRange + 1e-6; ring += ringStep) {
    context.strokeStyle = light ? "rgba(15, 23, 42, 0.12)" : "rgba(255, 255, 255, 0.07)";
    context.beginPath();
    context.arc(centerX, centerY, ring * scale, 0, Math.PI * 2);
    context.stroke();
    context.fillStyle = light ? "rgba(51, 65, 85, 0.85)" : "rgba(156, 163, 175, 0.75)";
    context.fillText(ring + " m", centerX + 4, centerY - ring * scale - 2);
  }
  for (let degrees = 0; degrees < 360; degrees += 30) {
    const angle = degrees * Math.PI / 180;
    context.strokeStyle = degrees % 90 === 0
      ? (light ? "rgba(15, 23, 42, 0.18)" : "rgba(255, 255, 255, 0.12)")
      : (light ? "rgba(15, 23, 42, 0.07)" : "rgba(255, 255, 255, 0.045)");
    context.beginPath();
    context.moveTo(centerX, centerY);
    context.lineTo(centerX + Math.cos(angle) * radius, centerY - Math.sin(angle) * radius);
    context.stroke();
    if (degrees % 90 === 0) {
      context.fillStyle = light ? "rgba(71, 85, 105, 0.9)" : "rgba(107, 114, 128, 0.9)";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(degrees + "°", centerX + Math.cos(angle) * (radius + 16), centerY - Math.sin(angle) * (radius + 16));
    }
  }
  const points = gatewayScanPoints(scan);
  for (let index = 0; index < points.length / 2; index += 1) {
    const px = centerX + points[index * 2] * scale;
    const py = centerY - points[index * 2 + 1] * scale;
    const near = 1 - Math.min(1, Math.hypot(points[index * 2], points[index * 2 + 1]) / maxRange);
    context.fillStyle = light
      ? `rgba(${Math.round(13 + 10 * near)}, ${Math.round(148 - 26 * near)}, ${Math.round(136 + 30 * near)}, ${0.68 + 0.32 * near})`
      : `rgba(${Math.round(94 + 120 * near)}, ${Math.round(234 - 40 * near)}, ${Math.round(212 + 20 * near)}, ${0.55 + 0.45 * near})`;
    context.beginPath();
    context.arc(px, py, 2.2, 0, Math.PI * 2);
    context.fill();
  }
  context.fillStyle = light ? "#7c3aed" : "#aa7bec";
  context.beginPath();
  context.moveTo(centerX + 9, centerY);
  context.lineTo(centerX - 6, centerY - 6);
  context.lineTo(centerX - 3, centerY);
  context.lineTo(centerX - 6, centerY + 6);
  context.closePath();
  context.fill();
  canvas.setAttribute("aria-label", t("Laser scan · {count} points", { count: points.length / 2 }));
}

// ── Multiplexed source WebSocket ───────────────────────────────────────────

const gatewayMux = {
  wsPath: "",
  gatewayUrl: "",
  ws: null,
  connected: false,
  failed: false,
  retryAt: 0,
  failures: 0,
  reconnectTimer: null,
  subs: new Map(),
  decoder: typeof TextDecoder === "function" ? new TextDecoder() : null,
};

function gatewayNormalizeMuxPath(path) {
  return path === "/api/v1/sources/ws" ? gatewayPath(path) : "";
}

function gatewayIsMuxReady() {
  return Boolean(gatewayMux.wsPath && !gatewayMux.failed && typeof WebSocket === "function");
}

function gatewayMuxSend(payload) {
  if (!gatewayMux.ws || gatewayMux.ws.readyState !== 1) return false;
  try {
    gatewayMux.ws.send(JSON.stringify(payload));
    return true;
  } catch (_) {
    return false;
  }
}

function gatewayCloseMuxSocket() {
  if (gatewayMux.reconnectTimer && typeof clearTimeout === "function") {
    clearTimeout(gatewayMux.reconnectTimer);
    gatewayMux.reconnectTimer = null;
  }
  const ws = gatewayMux.ws;
  gatewayMux.ws = null;
  gatewayMux.connected = false;
  if (ws) {
    try { ws.close(); } catch (_) {}
  }
}

function gatewayConfigureMux(catalog) {
  const nextPath = gatewayNormalizeMuxPath(catalog?.sources_ws_path || "");
  const nextUrl = String(state?.settings?.gatewayUrl || "");
  if (gatewayMux.wsPath === nextPath && gatewayMux.gatewayUrl === nextUrl) {
    if (nextPath && gatewayMux.subs.size > 0) gatewayEnsureMuxSocket();
    return;
  }
  gatewayMux.wsPath = nextPath;
  gatewayMux.gatewayUrl = nextUrl;
  gatewayMux.failed = false;
  gatewayMux.retryAt = 0;
  gatewayMux.failures = 0;
  gatewayCloseMuxSocket();
  if (nextPath && gatewayMux.subs.size > 0) gatewayEnsureMuxSocket();
}

function gatewayHandleMuxBinary(data) {
  let buf = null;
  let offset = 0;
  let byteLength = 0;
  if (data instanceof ArrayBuffer || Object.prototype.toString.call(data) === "[object ArrayBuffer]") {
    buf = data;
    byteLength = data.byteLength;
  } else if (ArrayBuffer.isView(data)) {
    buf = data.buffer;
    offset = data.byteOffset;
    byteLength = data.byteLength;
  }
  if (!buf || byteLength < 4 || !gatewayMux.decoder) return;
  const view = new DataView(buf, offset, byteLength);
  const hdrLen = view.getUint32(0, false);
  if (!hdrLen || 4 + hdrLen > byteLength) return;
  let hdr;
  try {
    hdr = JSON.parse(gatewayMux.decoder.decode(new Uint8Array(buf, offset + 4, hdrLen)));
  } catch (_) {
    return;
  }
  if (!hdr?.id) return;
  if (Number.isInteger(hdr.seq)) {
    gatewayMuxSend({ op: "ack", id: hdr.id, seq: hdr.seq });
  }
  const entry = gatewayMux.subs.get(hdr.id);
  if (!entry) return;
  const payloadStart = offset + 4 + hdrLen;
  if (hdr.mime === "image/jpeg") {
    const bytes = new Uint8Array(buf, payloadStart, byteLength - 4 - hdrLen);
    for (const listener of [...entry.listeners]) {
      listener.onFrame?.(bytes, hdr);
    }
    return;
  }
  const aligned = buf.slice(payloadStart, offset + byteLength);
  for (const listener of [...entry.listeners]) {
    listener.onBinary?.(hdr.layout || {}, aligned, hdr);
  }
}

function gatewayEnsureMuxSocket() {
  if (!gatewayMux.wsPath || gatewayMux.ws || typeof WebSocket !== "function") return null;
  if (typeof document !== "undefined" && document.hidden) return null;
  if (Date.now() < gatewayMux.retryAt || gatewayMux.subs.size === 0) return null;
  const url = gatewayStreamUrl(gatewayMux.wsPath);
  let ws;
  try {
    ws = new WebSocket(url);
  } catch (_) {
    gatewayMux.failed = true;
    gatewayMux.failures += 1;
    gatewayMux.retryAt = Date.now() + Math.min(15000, 3000 * gatewayMux.failures);
    return null;
  }
  ws.binaryType = "arraybuffer";
  gatewayMux.ws = ws;
  ws.onopen = () => {
    if (gatewayMux.ws !== ws) return;
    gatewayMux.connected = true;
    gatewayMux.failed = false;
    gatewayMux.failures = 0;
    for (const entry of gatewayMux.subs.values()) {
      gatewayMuxSend({ op: "subscribe", id: entry.id, ...entry.params });
    }
  };
  ws.onmessage = (event) => {
    if (gatewayMux.ws !== ws) return;
    if (typeof event.data === "string") {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch (_) {
        return;
      }
      const entry = msg?.id ? gatewayMux.subs.get(msg.id) : null;
      if (!entry) return;
      if (msg.op === "sample") {
        for (const listener of [...entry.listeners]) listener.onSample?.(msg.data, msg);
      } else if (msg.op === "error") {
        for (const listener of [...entry.listeners]) listener.onError?.(msg);
      }
      return;
    }
    gatewayHandleMuxBinary(event.data);
  };
  const onDrop = () => {
    if (gatewayMux.ws !== ws) return;
    const wasConnected = gatewayMux.connected;
    gatewayMux.ws = null;
    gatewayMux.connected = false;
    gatewayMux.failures += 1;
    if (!wasConnected) {
      gatewayMux.failed = true;
      gatewayMux.retryAt = Date.now() + Math.min(15000, 3000 * gatewayMux.failures);
    } else {
      gatewayMux.retryAt = Date.now() + Math.min(5000, 400 * gatewayMux.failures);
    }
    if (gatewayMux.subs.size > 0 && gatewayMux.wsPath && !(typeof document !== "undefined" && document.hidden)
        && typeof setTimeout === "function") {
      clearTimeout(gatewayMux.reconnectTimer);
      gatewayMux.reconnectTimer = setTimeout(() => {
        gatewayMux.reconnectTimer = null;
        gatewayMux.failed = false;
        gatewayEnsureMuxSocket();
      }, Math.max(200, gatewayMux.retryAt - Date.now()));
    }
  };
  ws.onclose = onDrop;
  ws.onerror = onDrop;
  return ws;
}

function gatewaySourceSubscribeParams(source) {
  const params = {};
  if (source?.render_kind) params.kind = source.render_kind;
  if (source?.render_mapping && source.render_mapping !== "{}") params.mapping = source.render_mapping;
  const query = source?.render_query || "";
  const qsIdx = query.indexOf("?");
  if (qsIdx >= 0 && typeof URLSearchParams === "function") {
    const sp = new URLSearchParams(query.slice(qsIdx + 1));
    if (!params.kind && sp.get("kind")) params.kind = sp.get("kind");
    if (!params.mapping && sp.get("mapping")) params.mapping = sp.get("mapping");
    const fps = Number(sp.get("fps"));
    if (fps > 0) params.fps = fps;
    const quality = Number(sp.get("quality"));
    if (quality > 0) params.quality = quality;
  }
  if (source?.muxFps > 0) params.fps = source.muxFps;
  if (source?.kind === "depth" || source?.kind === "snapshot-depth") params.depth_preview = true;
  return params;
}

function gatewayMuxSubscribe(source, listener) {
  if (!source?.id) return null;
  const params = gatewaySourceSubscribeParams(source);
  const opKey = JSON.stringify(params);
  const sub = { ...listener, id: source.id, params, opKey };
  let entry = gatewayMux.subs.get(source.id);
  if (!entry) {
    entry = { id: source.id, opKey, params, listeners: new Set([sub]) };
    gatewayMux.subs.set(source.id, entry);
    gatewayMuxSend({ op: "subscribe", id: entry.id, ...entry.params });
  } else {
    entry.listeners.add(sub);
    if (entry.opKey !== opKey) {
      entry.opKey = opKey;
      entry.params = params;
      gatewayMuxSend({ op: "subscribe", id: entry.id, ...entry.params });
    }
  }
  gatewayEnsureMuxSocket();
  return () => gatewayMuxUnsubscribe(sub);
}

function gatewayMuxUnsubscribe(sub) {
  if (!sub) return;
  const entry = gatewayMux.subs.get(sub.id);
  if (!entry) return;
  entry.listeners.delete(sub);
  if (entry.listeners.size === 0) {
    gatewayMux.subs.delete(sub.id);
    gatewayMuxSend({ op: "unsubscribe", id: sub.id });
    if (gatewayMux.subs.size === 0) gatewayCloseMuxSocket();
  }
}

// ── Source subscriptions ───────────────────────────────────────────────────

/// One live subscription to a source. The page supplies the sink:
///   onSample(sample)            JSON snapshot; pushed by the WebSocket kinds
///   onBinary(layout, buffer)    pointcloud / scan2d / occupancy_grid payload
///   onError()                   a refresh failed
function gatewayOpenView(source, sink) {
  // The source object is refreshed on every catalog poll; an empty stand-in
  // only has to last until the first refresh.
  source = source || {};
  const view = {
    source, sink, ws: null, wsRetryAt: 0, wsFailures: 0,
    muxUnsub: null, muxOpKey: "",
    generation: 0, busy: false, hasData: false, lastWsAt: 0, openedAt: Date.now(),
    representation: JSON.stringify([state.settings.gatewayUrl, source.id, source.kind, source.render_query]),
    lastEtag: "", lastSequence: "", refreshFailed: false,
  };
  gatewayAttachStream(view, source);
  return view;
}

function gatewayCloseView(view) {
  view.generation += 1;
  if (view.muxUnsub) {
    view.muxUnsub();
    view.muxUnsub = null;
    view.muxOpKey = "";
  }
  if (view.ws) {
    view.ws.close();
    view.ws = null;
  }
}

function gatewayAttachStream(view, source) {
  if (gatewayIsMuxReady() && source?.id && !(source.status === "unavailable" && !source.render_kind)) {
    const nextOpKey = JSON.stringify(gatewaySourceSubscribeParams(source));
    if (view.ws) {
      view.ws.close();
      view.ws = null;
    }
    if (!view.muxUnsub || view.muxOpKey !== nextOpKey) {
      view.muxUnsub?.();
      view.muxOpKey = nextOpKey;
      view.muxUnsub = gatewayMuxSubscribe(source, {
        onSample(sample) {
          view.hasData = true;
          view.lastWsAt = Date.now();
          view.refreshFailed = false;
          view.sink.onSample?.(sample);
        },
        onBinary(layout, buffer) {
          if (!view.sink.onBinary) return;
          const generation = view.generation;
          const apply = () => {
            if (view.generation !== generation) return;
            view.hasData = true;
            view.lastWsAt = Date.now();
            view.refreshFailed = false;
          };
          const fail = () => {
            if (view.generation !== generation) return;
            view.refreshFailed = true;
            view.sink.onError?.();
          };
          try {
            const result = view.sink.onBinary(layout, buffer);
            if (result && typeof result.then === "function") {
              result.then((applied) => {
                if (applied !== false) apply();
              }, fail);
            } else if (result !== false) {
              apply();
            }
          } catch (_) {
            fail();
          }
        },
        onError(err) {
          if (!view.hasData || err?.status !== 503) {
            view.refreshFailed = true;
            view.sink.onError?.();
          }
        },
      });
    }
    return;
  }
  if (view.muxUnsub) {
    view.muxUnsub();
    view.muxUnsub = null;
    view.muxOpKey = "";
  }
  if (!source.ws_path || view.ws || document.hidden || Date.now() < view.wsRetryAt) return;
  const path = gatewaySourcePath(source.ws_path, source.id, "ws");
  if (!path) return;
  const socket = new WebSocket(gatewayStreamUrl(path));
  let received = false;
  socket.onopen = () => {
    if (view.ws === socket) view.wsFailures = 0;
  };
  socket.onmessage = (event) => {
    if (view.ws !== socket) return;
    received = true;
    view.wsFailures = 0;
    try {
      const sample = JSON.parse(event.data);
      view.hasData = true;
      view.lastWsAt = Date.now();
      view.refreshFailed = false;
      view.sink.onSample?.(sample);
    } catch (_) {
      // Ignore malformed frames; the next message replaces them.
    }
  };
  socket.onclose = socket.onerror = () => {
    if (view.ws === socket) {
      view.ws = null;
      if (!received) {
        view.wsFailures += 1;
        view.wsRetryAt = Date.now() + Math.min(15000, 3000 * view.wsFailures);
      }
    }
  };
  view.lastWsAt = 0;
  view.ws = socket;
}

/// Refresh the source, reconnecting its socket and using snapshots when
/// the socket has not delivered a sample or is disconnected.
async function gatewayRefreshView(view, source, signal) {
  if (view.busy || !source) return;
  const representation = JSON.stringify([state.settings.gatewayUrl, source.id, source.kind, source.render_query]);
  if (view.representation !== representation) {
    gatewayCloseView(view);
    view.hasData = false;
    view.lastWsAt = 0;
    view.refreshFailed = false;
    view.representation = representation;
    view.lastEtag = view.lastSequence = "";
  }
  view.source = source;
  gatewayAttachStream(view, source);
  // Sources are lazy: the request itself is what opens an "idle" one, and
  // "waiting" / "stale" ones stay alive by being read. Only a confirmed
  // failure is left to the gateway's own retry loop.
  if (source.status === "unavailable" && !source.render_kind) return;
  if (view.muxUnsub && gatewayMux.connected && (view.lastWsAt > 0 || Date.now() - view.openedAt < 1500)) {
    return;
  }
  const snapshot = gatewaySourcePath(source.snapshot_path, source.id, "snapshot");
  if (!snapshot || (view.ws && view.lastWsAt && !view.sink.onBinary)) return;
  const generation = view.generation;
  const stale = () => signal.aborted || view.generation !== generation;
  view.busy = true;
  try {
    if (view.sink.onBinary) {
      const binary = source.binary_url || gatewaySourcePath(source.binary_path, source.id, "binary");
      if (!binary) return;
      const response = await fetch(binary, { signal,
        headers: view.lastEtag && view.hasData ? { "If-None-Match": view.lastEtag } : {} });
      if (response.status === 304 && view.hasData) {
        if (!stale()) view.refreshFailed = false;
        return;
      }
      if (!response.ok) throw new Error("Binary sample unavailable");
      const etag = response.headers.get("ETag") || "";
      const sequence = response.headers.get("X-Gateway-Sequence") || "";
      if (view.hasData && sequence && sequence === view.lastSequence && (!etag || etag === view.lastEtag)) {
        await response.body?.cancel();
        if (!stale()) view.refreshFailed = false;
        return;
      }
      const header = response.headers.get("X-Gateway-Layout");
      // Older Gateways only publish layout in the catalog or snapshot.
      const layout = header ? JSON.parse(header) : source.binary_layout || await fetch(snapshot, { signal })
        .then((metadata) => {
          if (!metadata.ok) throw new Error("Binary layout is unavailable");
          return metadata.json();
        }).then((sample) => sample.binary_layout);
      if (!layout) throw new Error("Binary layout is missing");
      const buffer = await response.arrayBuffer();
      if (stale()) return;
      const applied = await view.sink.onBinary(layout, buffer);
      // Unaligned Map samples must be retried even when their ETag is unchanged.
      if (stale() || applied === false) return;
      view.hasData = true;
      view.refreshFailed = false;
      view.lastEtag = etag;
      view.lastSequence = sequence;
      return;
    }
    const socketSampleAt = view.lastWsAt;
    const sample = await fetch(snapshot, { signal }).then((response) => {
      if (!response.ok) throw new Error("Sample unavailable");
      return response.json();
    });
    if (stale() || view.lastWsAt !== socketSampleAt) return;
    await view.sink.onSample?.(sample);
    if (stale() || view.lastWsAt !== socketSampleAt) return;
    view.hasData = true;
    view.refreshFailed = false;
  } catch (_) {
    if (!stale()) {
      view.refreshFailed = true;
      view.sink.onError?.();
    }
  } finally {
    view.busy = false;
  }
}

function gatewayScheduleCatalog(page, poll, delay = 2000) {
  if (!page.request || page.request.signal.aborted) return;
  const due = Date.now() + delay;
  if (page.timer && page.nextPollAt <= due) return;
  clearTimeout(page.timer);
  page.nextPollAt = due;
  page.timer = setTimeout(() => {
    page.timer = null;
    page.nextPollAt = 0;
    poll();
  }, delay);
}

async function gatewayPollCatalog(page, apply, offline, poll) {
  const request = page.request;
  if (!request || page.pollRequest === request) return;
  page.pollRequest = request;
  clearTimeout(page.timer);
  page.timer = null;
  try {
    const response = await fetch("/api/gateway/v1/catalog", { signal: request.signal });
    if (!response.ok) throw new Error("Gateway unavailable");
    const catalog = await response.json();
    if (!request.signal.aborted) apply(catalog, Date.now());
  } catch (_) {
    if (!request.signal.aborted) offline();
  } finally {
    if (page.pollRequest === request) page.pollRequest = null;
  }
  if (!request.signal.aborted) gatewayScheduleCatalog(page, poll);
}

const gatewayCameraStates = new WeakMap();

function gatewayRevokeCameraBlob(camera, field) {
  const value = camera?.[field];
  if (value && typeof URL?.revokeObjectURL === "function") {
    try { URL.revokeObjectURL(value); } catch (_) {}
  }
  if (camera) camera[field] = "";
}

function gatewayDetachCamera(img) {
  if (!img) return;
  const camera = gatewayCameraStates.get(img);
  if (!camera) return;
  camera.muxUnsub?.();
  camera.muxUnsub = null;
  camera.muxKey = "";
  gatewayRevokeCameraBlob(camera, "blobUrl");
  gatewayRevokeCameraBlob(camera, "retiredBlobUrl");
}

function gatewayCanMuxCamera(source) {
  return Boolean(
    gatewayIsMuxReady()
    && source?.id
    && source.status === "ready"
    && ["rgb", "depth", "snapshot", "snapshot-depth"].includes(source.kind)
    && typeof Blob === "function"
    && typeof URL?.createObjectURL === "function"
  );
}

function gatewayUpdateCamera(img, source) {
  const key = JSON.stringify([state.settings.gatewayUrl, source?.id, source?.render_query]);
  let camera = gatewayCameraStates.get(img);
  if (!camera || camera.key !== key) {
    gatewayDetachCamera(img);
    camera = {
      key, retryAt: 0, mode: "", failed: false, loading: false, loadingStartedAt: 0,
      frameLoaded: false, muxUnsub: null, muxKey: "", muxStartedAt: 0, blobUrl: "", retiredBlobUrl: "",
    };
    gatewayCameraStates.set(img, camera);
    img.onerror = () => {
      if (gatewayCameraStates.get(img) !== camera) return;
      camera.loading = false;
      if (camera.mode === "stream") camera.retryAt = Date.now() + 3000;
      camera.failed = true;
      camera.frameLoaded = false;
      img.hidden = true;
      img.removeAttribute("src");
    };
    img.onload = () => {
      if (gatewayCameraStates.get(img) !== camera) return;
      camera.loading = false;
      camera.failed = false;
      camera.frameLoaded = Boolean(img.naturalWidth);
      img.hidden = false;
      gatewayRevokeCameraBlob(camera, "retiredBlobUrl");
    };
  }
  if (!source || source.status !== "ready") {
    gatewayDetachCamera(img);
    camera.loading = false;
    camera.frameLoaded = false;
    img.hidden = true;
    img.removeAttribute("src");
    return { ready: false, stream: false, failed: camera.failed };
  }
  if (gatewayCanMuxCamera(source)) {
    const muxKey = JSON.stringify(gatewaySourceSubscribeParams(source));
    if (!camera.muxUnsub || camera.muxKey !== muxKey) {
      camera.muxUnsub?.();
      camera.muxKey = muxKey;
      camera.muxStartedAt = Date.now();
      camera.muxUnsub = gatewayMuxSubscribe(source, {
        onFrame(bytes, hdr) {
          if (gatewayCameraStates.get(img) !== camera || img.isConnected === false) {
            gatewayDetachCamera(img);
            return;
          }
          gatewayRevokeCameraBlob(camera, "retiredBlobUrl");
          camera.retiredBlobUrl = camera.blobUrl;
          camera.blobUrl = URL.createObjectURL(new Blob([bytes], { type: hdr.mime || "image/jpeg" }));
          camera.mode = "ws-mux";
          img.dataset.mode = "ws-mux";
          camera.failed = false;
          camera.loading = false;
          img.alt = source.title;
          img.src = camera.blobUrl;
          img.hidden = false;
        },
        onError(err) {
          if (err?.status !== 503 && !camera.frameLoaded) camera.failed = true;
        },
      });
    }
    if (camera.blobUrl || gatewayMux.connected || Date.now() - camera.muxStartedAt < 1200) {
      img.alt = source.title;
      return {
        ready: Boolean(camera.blobUrl) && !camera.failed,
        stream: true,
        failed: camera.failed,
        frameLoaded: camera.frameLoaded,
      };
    }
  } else if (camera.muxUnsub) {
    camera.muxUnsub();
    camera.muxUnsub = null;
    camera.muxKey = "";
  }
  const stream = gatewaySourcePath(source.stream_path, source.id, "stream");
  const snapshot = gatewaySourcePath(source.snapshot_path, source.id, "snapshot");
  const live = Boolean(stream && Date.now() >= camera.retryAt);
  const url = live ? stream : snapshot ? gatewayCacheBust(snapshot) : "";
  camera.mode = live ? "stream" : "snapshot";
  img.dataset.mode = camera.mode;
  const snapshotInFlight = !live && camera.loading && (Date.now() - camera.loadingStartedAt < 5000);
  if (url && !snapshotInFlight && img.getAttribute("src") !== url) {
    camera.failed = false;
    camera.loading = !live;
    camera.frameLoaded = false;
    camera.loadingStartedAt = Date.now();
    img.src = url;
  }
  img.alt = source.title;
  img.hidden = !url || camera.failed;
  return { ready: Boolean(url) && !camera.failed, stream: live, failed: camera.failed, frameLoaded: camera.frameLoaded };
}

const gatewayGridRastersDark = new WeakMap();
const gatewayGridRastersLight = new WeakMap();

function gatewayGridRaster(grid) {
  const light = gatewayIsLightTheme();
  const cache = light ? gatewayGridRastersLight : gatewayGridRastersDark;
  if (cache.has(grid)) return cache.get(grid);
  const { width, height, cells } = grid;
  // Paint once at cell resolution, then scale: crisp for small maps and cheap
  // for large ones.
  const step = Math.max(1, Math.ceil(Math.sqrt((width * height) / 6e5)));
  const imageWidth = Math.ceil(width / step);
  const imageHeight = Math.ceil(height / step);
  const offscreen = document.createElement("canvas");
  offscreen.width = imageWidth;
  offscreen.height = imageHeight;
  const image = offscreen.getContext("2d").createImageData(imageWidth, imageHeight);
  for (let row = 0; row < imageHeight; row += 1) {
    for (let column = 0; column < imageWidth; column += 1) {
      const value = cells[Math.min(height - 1, row * step) * width + Math.min(width - 1, column * step)];
      const [red, green, blue, alpha] = gatewayGridColor(value, light);
      const offset = ((imageHeight - 1 - row) * imageWidth + column) * 4;
      image.data[offset] = red;
      image.data[offset + 1] = green;
      image.data[offset + 2] = blue;
      image.data[offset + 3] = alpha;
    }
  }
  offscreen.getContext("2d").putImageData(image, 0, 0);
  cache.set(grid, offscreen);
  return offscreen;
}

/// Explicit cross-module contract between Cockpit's Perception and Control engines.
/// Avoids ad-hoc `typeof globalFn === "function"` probes while keeping each file
/// independently runnable under Node vm unit tests.
const cockpitBridge = {
  perception: {
    select: null,
    teardownStage: null,
    updateRows: null,
    applyOffline: null,
    syncViewsToggle: null,
    toggleDrawer: null,
    statusOf: null,
    statusText: null,
    roleLabels: null,
  },
  control: {
    renderSensors: null,
    applyOffline: null,
    togglePinEntry: null,
    isEntryInRail: null,
    stopDrive: null,
    closePopovers: null,
  },
};
