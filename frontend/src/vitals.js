import { localizedDetail } from "./vitals-detail.mjs";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import URDFLoader from "urdf-loader";
import "./compute-node.js";
import {
  AlertTriangle,
  AudioLines,
  Battery,
  Bell,
  Bot,
  Box,
  Camera,
  CheckCircle2,
  CircleGauge,
  Cpu,
  Disc3,
  Maximize2,
  Radio,
  RefreshCw,
  ScanLine,
  X,
  createElement as createIconElement,
} from "lucide";

const HEALTH_SEVERITY = { unknown: 0, ok: 1, idle: 2, stale: 3, warn: 4, error: 5 };
const HEALTH_COLORS = {
  unknown: new THREE.Color(0x000000),
  ok: new THREE.Color(0x2f8a55),
  idle: new THREE.Color(0xe0b449),
  stale: new THREE.Color(0x657177),
  warn: new THREE.Color(0xd89b31),
  error: new THREE.Color(0xd94b42),
};
// Redraw rate of the selection pulse; see RobotViewport.setActive.
const PULSE_FPS = 15;
const MODEL_SLOW_NOTICE_MS = 15000;
const MODEL_RETRY_DELAY_MS = 1000;

function isLightTheme() {
  return Boolean(
    window.RobonixTheme?.isLight?.() ||
      document.documentElement?.getAttribute("data-theme") === "light",
  );
}
const SOURCE_LABELS = {
  soma: "Soma",
  hardware: "Hardware",
  modules: "Modules",
  atlas: "Atlas",
  client: "Client",
};

/// Translate a UI string via the shared i18n.js table. Keys are the English
/// source text; falls back to the raw key (placeholders interpolated) when
/// i18n.js has not loaded.
const t = (key, params) => (window.RobonixI18N
  ? window.RobonixI18N.t(key, params)
  : String(key ?? "").replace(/\{([a-zA-Z0-9_]+)\}/g, (whole, name) => (
    params && params[name] !== undefined && params[name] !== null ? String(params[name]) : whole
  )));

const byId = (id) => document.getElementById(id);

function reportText(raw) {
  return localizedDetail(raw, window.RobonixI18N);
}

function renderAlertDetail(node, raw, fallback) {
  const text = reportText(raw);
  const translated = raw && text !== raw;
  const foreign = !translated && window.RobonixI18N?.lang() === "zh" && /[a-z]/i.test(raw || "");
  node.textContent = !raw ? t(fallback) : foreign ? `${t("Reported message")}：${raw}` : text;
  if (!translated) return;
  const original = document.createElement("details");
  original.className = "vitals-original";
  const summary = document.createElement("summary");
  summary.textContent = t("Original report");
  original.append(summary, document.createTextNode(raw));
  node.appendChild(original);
}

function confirmAlertClear(message) {
  const dialog = byId("vitalsClearDialog");
  if (!dialog || dialog.open) return false;
  byId("vitalsClearMessage").textContent = message;
  dialog.returnValue = "";
  return new Promise(resolve => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "clear"), { once: true });
    dialog.showModal();
  });
}

function clear(node) {
  if (node) node.replaceChildren();
}

// Provider details card. The native `title` tooltip renders as an unstylable
// white box, so the row carries an explicit info button that opens a dark card
// anchored to it. One card is shared by the whole list.
let providerCard = null;
let providerCardAnchor = null;

function closeProviderCard() {
  if (!providerCard) return;
  providerCard.hidden = true;
  if (providerCardAnchor) providerCardAnchor.setAttribute("aria-expanded", "false");
  providerCardAnchor = null;
}

function ensureProviderCard() {
  if (providerCard) return providerCard;
  providerCard = document.createElement("div");
  providerCard.className = "vitals-provider-card";
  providerCard.hidden = true;
  providerCard.setAttribute("role", "dialog");
  providerCard.setAttribute("aria-label", t("Provider details"));
  document.body.appendChild(providerCard);
  document.addEventListener("pointerdown", (event) => {
    if (providerCard.hidden) return;
    if (providerCard.contains(event.target)) return;
    if (providerCardAnchor?.contains(event.target)) return;
    closeProviderCard();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeProviderCard();
  });
  window.addEventListener("resize", closeProviderCard);
  return providerCard;
}

function capabilityBinding(params) {
  if (!params) return "";
  if (params.serviceName || params.method) {
    return [
      [params.serviceName, params.method].filter(Boolean).join("/"),
      params.protoFile,
    ].filter(Boolean).join(" · ");
  }
  if (params.qosProfile) return `QoS · ${params.qosProfile}`;
  if (params.inputSchema) return `schema · ${params.inputSchema}`;
  return "";
}

function providerCardValue(label, value, className = "") {
  const row = document.createElement("div");
  row.className = "vitals-provider-card-field";
  const key = document.createElement("span");
  key.className = "vitals-provider-card-field-label";
  key.textContent = label;
  const val = document.createElement("span");
  val.className = className
    ? `vitals-provider-card-field-value ${className}`
    : "vitals-provider-card-field-value";
  val.textContent = value;
  row.append(key, val);
  return row;
}

// CAPABILITY.md is full markdown; dumping it verbatim makes the card a wall of
// syntax, so strip the common markers and keep the prose.
function capabilityMdSummary(md) {
  return md
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/^#{1,6}\s*/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "· ")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]\n]+)\]\([^)\n]*\)/g, "$1")
    .replace(/[ \t]+/g, " ")
    .replace(/\n+/g, " ")
    .trim();
}

function appendClampedText(parent, text, className, maxChars) {
  const body = document.createElement("p");
  body.className = `${className} vitals-card-clamp`;
  body.textContent = text;
  parent.appendChild(body);
  if (text.length <= maxChars) return;
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "vitals-provider-card-more";
  toggle.textContent = t("Show more");
  toggle.addEventListener("click", () => {
    const clamped = body.classList.toggle("vitals-card-clamp");
    toggle.textContent = clamped ? t("Show more") : t("Show less");
  });
  parent.appendChild(toggle);
}

function providerCapabilityItem(cap) {
  const li = document.createElement("li");
  if (cap.namespaceMismatch) li.classList.add("is-mismatch");
  const head = document.createElement("div");
  head.className = "vitals-provider-card-cap-head";
  const code = document.createElement("code");
  code.textContent = cap.contractId;
  const tag = document.createElement("span");
  tag.className = "vitals-provider-card-tag";
  tag.textContent = cap.transport;
  head.append(code, tag);
  li.appendChild(head);
  const flags = [
    cap.llmCallable ? t("LLM callable") : "",
    cap.crossNamespace ? t("cross-namespace") : "",
    cap.namespaceMismatch ? t("namespace mismatch") : "",
  ].filter(Boolean);
  if (flags.length) {
    const meta = document.createElement("div");
    meta.className = "vitals-provider-card-cap-flags";
    meta.textContent = flags.join(" · ");
    li.appendChild(meta);
  }
  if (cap.description) {
    appendClampedText(li, cap.description, "vitals-provider-card-cap-desc", 90);
  }
  const binding = capabilityBinding(cap.params);
  if (binding) {
    appendClampedText(li, binding, "vitals-provider-card-cap-bind", 80);
  }
  return li;
}

function toggleProviderCard(anchor, item) {
  if (providerCard && !providerCard.hidden && providerCardAnchor === anchor) {
    closeProviderCard();
    return;
  }
  closeProviderCard();
  const card = ensureProviderCard();
  card.replaceChildren();

  const head = document.createElement("div");
  head.className = "vitals-provider-card-head";
  const titleWrap = document.createElement("div");
  titleWrap.className = "vitals-provider-card-title";
  const title = document.createElement("strong");
  title.textContent = item.id;
  const kind = document.createElement("span");
  kind.className = "vitals-provider-card-kind";
  kind.textContent = t(item.kind) || "";
  titleWrap.append(title, kind);
  const close = document.createElement("button");
  close.type = "button";
  close.className = "vitals-provider-card-close";
  close.textContent = "×";
  close.setAttribute("aria-label", t("Close"));
  close.addEventListener("click", closeProviderCard);
  head.append(titleWrap, close);
  card.appendChild(head);

  const body = document.createElement("div");
  body.className = "vitals-provider-card-body";
  card.appendChild(body);

  const meta = document.createElement("div");
  meta.className = "vitals-provider-card-meta";
  const namespace = document.createElement("span");
  namespace.textContent = item.namespace || "--";
  const state = document.createElement("span");
  state.textContent = t(item.state || "unknown");
  meta.append(namespace, state);
  body.appendChild(meta);

  if (item.registrationId) {
    body.appendChild(providerCardValue(t("Registration ID"), item.registrationId, "vitals-provider-card-code"));
  }

  const description = document.createElement("section");
  description.className = "vitals-provider-card-section";
  const descriptionTitle = document.createElement("div");
  descriptionTitle.className = "vitals-provider-card-section-title";
  descriptionTitle.textContent = t("Contract description");
  description.appendChild(descriptionTitle);
  const summary = capabilityMdSummary(item.capabilityMd || "");
  if (summary) {
    appendClampedText(description, summary, "vitals-provider-card-md", 200);
  } else {
    const empty = document.createElement("p");
    empty.className = "vitals-provider-card-empty";
    empty.textContent = t("No description");
    description.appendChild(empty);
  }
  body.appendChild(description);

  const caps = item.capabilities || [];
  if (caps.length) {
    const section = document.createElement("section");
    section.className = "vitals-provider-card-section";
    const heading = document.createElement("div");
    heading.className = "vitals-provider-card-section-title";
    heading.textContent = `${t("Capabilities")} · ${caps.length}`;
    const list = document.createElement("ul");
    list.className = "vitals-provider-card-caps";
    caps.forEach((cap) => list.appendChild(providerCapabilityItem(cap)));
    section.append(heading, list);
    body.appendChild(section);
  }

  // Show it before measuring, otherwise the card has zero size.
  card.hidden = false;
  providerCardAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  const rect = anchor.getBoundingClientRect();
  const cardRect = card.getBoundingClientRect();
  const margin = 10;
  const left = Math.min(
    Math.max(margin, rect.left),
    Math.max(margin, window.innerWidth - margin - cardRect.width),
  );
  let top = rect.bottom + 8;
  if (top + cardRect.height > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - cardRect.height - 8);
  }
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}

function safeHealth(value) {
  return Object.hasOwn(HEALTH_SEVERITY, value) ? value : "unknown";
}

function highestHealth(values) {
  return values.reduce(
    (highest, value) => HEALTH_SEVERITY[safeHealth(value)] > HEALTH_SEVERITY[highest] ? safeHealth(value) : highest,
    "unknown",
  );
}

function setHealthLabel(node, health) {
  if (!node) return;
  const normalized = safeHealth(health);
  node.className = `health-label ${normalized}`;
  node.textContent = t(normalized);
}

function icon(iconNode, size = 16) {
  return createIconElement(iconNode, {
    width: String(size),
    height: String(size),
    "stroke-width": "1.8",
    "aria-hidden": "true",
  });
}

function componentIcon(type) {
  const value = String(type || "").toLowerCase();
  if (value.includes("battery") || value.includes("power")) return Battery;
  if (value.includes("camera") || value.includes("vision")) return Camera;
  if (value.includes("lidar") || value.includes("laser")) return ScanLine;
  if (value.includes("audio") || value.includes("speaker") || value.includes("mic")) return AudioLines;
  if (value.includes("wheel") || value.includes("drive")) return Disc3;
  if (value.includes("base") || value.includes("chassis")) return CircleGauge;
  if (value.includes("sensor") || value.includes("radio")) return Radio;
  if (value.includes("robot") || value.includes("body")) return Bot;
  if (value.includes("compute") || value.includes("controller")) return Cpu;
  return Box;
}

function formatAge(timestampMs) {
  if (!timestampMs) return "--";
  const seconds = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (seconds < 2) return t("now");
  if (seconds < 60) return t("{seconds}s ago", { seconds });
  const minutes = Math.floor(seconds / 60);
  return t("{minutes}m ago", { minutes });
}

function formatDateTime(timestampMs) {
  if (!timestampMs) return "--";
  return new Intl.DateTimeFormat(document.documentElement.lang || undefined, {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(new Date(timestampMs));
}

function healthSummary(summary, noun) {
  const total = Number(summary?.total || 0);
  if (!total) return t(`0 ${noun}`);
  const attention = Number(summary.error || 0) + Number(summary.warn || 0) + Number(summary.stale || 0);
  if (attention) return t("{count} attention / {total}", { count: attention, total });
  const unknown = Number(summary.unknown || 0);
  return unknown
    ? t("{count} unknown / {total}", { count: unknown, total })
    : t("{count} healthy", { count: total });
}

function createMaterial(color, metalness = 0.28, roughness = 0.5) {
  return new THREE.MeshStandardMaterial({ color, metalness, roughness });
}

function clampDimension(value, fallback, minimum, maximum) {
  const number = Number(value);
  return Math.min(maximum, Math.max(minimum, Number.isFinite(number) ? number : fallback));
}

class RobotViewport {
  constructor(container, onSelect, onSlowLoad) {
    this.container = container;
    this.onSelect = onSelect;
    this.onSlowLoad = onSlowLoad;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0c0d14);
    this.scene.fog = new THREE.Fog(0x0c0d14, 5.5, 12);
    this.camera = new THREE.PerspectiveCamera(38, 1, 0.02, 100);
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
      preserveDrawingBuffer: true,
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    // The light is fixed and only the model casts, so the shadow map is
    // rebuilt when the model changes (invalidateShadows), not every frame.
    this.renderer.shadowMap.autoUpdate = false;
    this.renderer.domElement.tabIndex = 0;
    this.container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.08;
    this.controls.enablePan = false;
    this.controls.minDistance = 0.7;
    this.controls.maxDistance = 10;
    this.controls.maxPolarAngle = Math.PI * 0.49;
    this.controls.addEventListener("change", () => this.requestRender());

    this.hemiLight = new THREE.HemisphereLight(0xe4e2f0, 0x232437, 2.2);
    this.scene.add(this.hemiLight);
    const keyLight = new THREE.DirectionalLight(0xffffff, 3.3);
    keyLight.position.set(3.5, 5.5, 4.5);
    keyLight.castShadow = true;
    keyLight.shadow.mapSize.set(1024, 1024);
    keyLight.shadow.camera.near = 0.1;
    keyLight.shadow.camera.far = 16;
    this.scene.add(keyLight);
    this.rimLight = new THREE.DirectionalLight(0xb39aff, 1.8);
    this.rimLight.position.set(-4, 2.4, -3);
    this.scene.add(this.rimLight);

    this.floor = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 8),
      new THREE.MeshStandardMaterial({ color: 0x141521, roughness: 0.9, metalness: 0.05 }),
    );
    this.floor.rotation.x = -Math.PI / 2;
    this.floor.receiveShadow = true;
    this.scene.add(this.floor);
    this.grid = null;

    this.robotRoot = new THREE.Group();
    this.scene.add(this.robotRoot);
    this.componentObjects = new Map();
    this.componentHealth = new Map();
    this.selectedComponentId = "body";
    this.selectionHelper = null;
    this.modelLoad = null;
    this.modelKey = null;
    this.failedModelKey = null;
    this.modelMode = "procedural";
    this.modelStats = this.emptyModelStats();
    this.active = false;
    this.frame = 0;
    this.pulseTimer = 0;
    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.renderer.domElement.addEventListener("pointerup", (event) => this.pick(event));

    this.applyTheme();
    this.onThemeChange = () => this.applyTheme();
    window.addEventListener("robonix:theme", this.onThemeChange);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(this.container);
    this.resize();
  }

  applyTheme() {
    const light = isLightTheme();
    const theme = getComputedStyle(this.container);
    const token = (name) => new THREE.Color(theme.getPropertyValue(name).trim()).getHex();
    this.selectionColor = token("--accent");
    const bgHex = token("--surface-stage");
    const floorHex = token("--bg-2");
    const gridCenterHex = token("--dim");
    const gridCellHex = token("--panel-3");
    const gridOpacity = light ? 0.56 : 0.36;

    this.scene.background = new THREE.Color(bgHex);
    this.scene.fog = new THREE.Fog(bgHex, light ? 6.0 : 5.5, light ? 13.5 : 12);
    if (this.floor?.material) {
      this.floor.material.color.setHex(floorHex);
    }
    if (this.hemiLight) {
      this.hemiLight.color.setHex(light ? 0xffffff : 0xe4e2f0);
      this.hemiLight.groundColor.setHex(light ? 0xafaeca : 0x232437);
      this.hemiLight.intensity = light ? 2.1 : 2.2;
    }
    if (this.rimLight) {
      this.rimLight.color.setHex(light ? 0x8667cd : 0xb39aff);
      this.rimLight.intensity = light ? 1.35 : 1.8;
    }
    if (this.grid) {
      this.scene.remove(this.grid);
      this.grid.geometry?.dispose?.();
      if (Array.isArray(this.grid.material)) this.grid.material.forEach((material) => material.dispose());
      else this.grid.material?.dispose?.();
    }
    this.grid = new THREE.GridHelper(8, 32, gridCenterHex, gridCellHex);
    this.grid.position.y = 0.003;
    this.grid.material.transparent = true;
    this.grid.material.opacity = gridOpacity;
    this.scene.add(this.grid);
    if (this.selectionHelper) {
      this.updateHealth(this.componentHealth);
    }
    this.renderOnce();
    this.requestRender();
  }

  /// The scene only changes on orbit, resize, model/health/selection updates
  /// and the selection pulse, so frames are drawn on demand instead of a
  /// permanent 60fps loop (which kept the page busy even with nothing moving).
  /// Orbit damping keeps requesting frames until controls.update() settles;
  /// the pulse is redrawn at PULSE_FPS, which is smooth for a 1.6s sine.
  setActive(active) {
    this.active = Boolean(active);
    if (!this.active) {
      if (this.frame) cancelAnimationFrame(this.frame);
      clearTimeout(this.pulseTimer);
      this.frame = 0;
      this.pulseTimer = 0;
      return;
    }
    this.resize();
    this.schedulePulse();
  }

  requestRender() {
    if (!this.active || this.frame) return;
    this.frame = requestAnimationFrame(() => this.tick());
  }

  tick() {
    this.frame = 0;
    if (!this.active) return;
    // update() fires "change" while damping; that only re-arms requestRender.
    const moving = this.controls.update();
    this.drawPulse();
    this.renderOnce();
    if (moving) this.requestRender();
  }

  schedulePulse() {
    if (this.pulseTimer || !this.active || !this.selectionHelper) return;
    this.pulseTimer = setTimeout(() => {
      this.pulseTimer = 0;
      this.requestRender();
      this.schedulePulse();
    }, 1000 / PULSE_FPS);
  }

  drawPulse() {
    if (!this.selectionHelper) return;
    this.updateSelectionHelper();
    const pulse = (Math.sin(performance.now() / 260) + 1) / 2;
    this.selectionHelper.userData.fill.material.opacity = 0.06 + pulse * 0.07;
    this.selectionHelper.userData.edges.material.opacity = 0.72 + pulse * 0.28;
  }

  renderOnce() {
    if (!this.container.clientWidth || !this.container.clientHeight) return;
    this.renderer.render(this.scene, this.camera);
  }

  invalidateShadows() {
    this.renderer.shadowMap.needsUpdate = true;
  }

  resize() {
    const width = Math.max(1, this.container.clientWidth);
    const height = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderOnce();
  }

  disposeModel(model) {
    model.traverse((object) => {
      object.geometry?.dispose?.();
      if (Array.isArray(object.material)) object.material.forEach((material) => material.dispose());
      else object.material?.dispose?.();
    });
  }

  clearRobot() {
    this.disposeSelectionHelper();
    while (this.robotRoot.children.length) {
      const child = this.robotRoot.children.at(-1);
      this.robotRoot.remove(child);
      this.disposeModel(child);
    }
    this.componentObjects.clear();
    this.invalidateShadows();
  }

  emptyModelStats() {
    return { source: "", meshCount: 0, linkCount: 0, jointCount: 0, mappedComponents: 0, fallbackReason: "" };
  }

  cancelModelLoad() {
    this.modelLoad?.controller.abort();
    this.modelLoad = null;
  }

  resetModel() {
    this.cancelModelLoad();
    this.modelKey = null;
    this.failedModelKey = null;
    this.modelMode = "procedural";
    this.proceduralKind = "";
    this.modelStats = this.emptyModelStats();
    this.clearRobot();
    this.renderOnce();
  }

  registerComponent(componentId, object) {
    if (!componentId || !object) return;
    const objects = this.componentObjects.get(componentId) || [];
    if (!objects.includes(object)) objects.push(object);
    this.componentObjects.set(componentId, objects);
    object.traverse((child) => {
      if (!child.isMesh) return;
      const existingId = String(child.userData.componentId || "");
      const existingDepth = existingId ? existingId.split("/").length : 0;
      const nextDepth = componentId.split("/").length;
      if (nextDepth >= existingDepth) child.userData.componentId = componentId;
    });
  }

  prepareMaterials(object) {
    object.traverse((child) => {
      if (!child.isMesh) return;
      child.castShadow = true;
      child.receiveShadow = true;
      if (Array.isArray(child.material)) child.material = child.material.map((material) => material.clone());
      else if (child.material) child.material = child.material.clone();
      const materials = Array.isArray(child.material) ? child.material : [child.material];
      materials.filter(Boolean).forEach((material) => {
        material.userData.vitalsBaseColor = material.color?.clone?.() || new THREE.Color(0xffffff);
        material.userData.vitalsBaseEmissive = material.emissive?.clone?.() || new THREE.Color(0x000000);
        material.userData.vitalsBaseIntensity = Number(material.emissiveIntensity || 0);
      });
    });
  }


  async loadUrdfXml(description, manager) {
    const failedAssets = new Set();
    const assetsReady = new Promise((resolve) => { manager.onLoad = resolve; });
    manager.onError = (url) => failedAssets.add(url);
    const loader = new URDFLoader(manager);
    // Keep the manager open until parsing has registered every asset. Track
    // mesh callbacks too: Three can share the underlying file request.
    manager.itemStart("urdf");
    loader.loadMeshCb = (path, meshManager, material, done) => {
      if (!/\.(stl|dae)$/i.test(path)) {
        failedAssets.add(path);
        return;
      }
      meshManager.itemStart(path);
      loader.defaultMeshLoader(path, meshManager, material, (mesh, error) => {
        if (error) failedAssets.add(path);
        done(mesh, error);
        meshManager.itemEnd(path);
      });
    };
    let robot;
    try {
      robot = loader.parse(description.urdfXml, description.urdfAssetBaseUrl || "");
    } finally {
      manager.itemEnd("urdf");
    }
    await assetsReady;
    if (failedAssets.size || !robot.getObjectByProperty("isMesh", true)) {
      this.disposeModel(robot);
      throw new Error(failedAssets.size
        ? `failed to load ${failedAssets.size} URDF asset(s)`
        : "URDF contains no renderable visual geometry");
    }
    robot.rotation.x = -Math.PI / 2;
    return robot;
  }

  async loadModelWithRetry(load, signal) {
    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) throw signal.reason;
      const manager = new THREE.LoadingManager();
      let onAbort;
      let abandoned = false;
      try {
        const cancelled = new Promise((_resolve, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        const pending = load(manager).then((model) => {
          if (abandoned) this.disposeModel(model);
          return model;
        });
        return await Promise.race([pending, cancelled]);
      } catch (error) {
        abandoned = true;
        manager.abort();
        if (signal.aborted || attempt === 1) throw error;
      } finally {
        signal.removeEventListener("abort", onAbort);
      }
      await new Promise((resolve) => setTimeout(resolve, MODEL_RETRY_DELAY_MS));
    }
  }

  loadDescription(description, retry = false) {
    // A reconnect can deliver a text-only description while Soma retries
    // its mesh download. Keep displaying the complete model for this robot.
    if (description.urdfWarning && this.modelMode !== "procedural") {
      return Promise.resolve(this.modelMode);
    }
    const key = JSON.stringify([
      description.id, description.family, description.dimensions,
      description.components, description.render, description.urdfXml,
      description.urdfAssetBaseUrl, description.urdfWarning,
    ]);
    if (this.modelLoad?.key === key) return this.modelLoad.promise;
    this.cancelModelLoad();
    if (key === this.modelKey && !(retry && key === this.failedModelKey)) {
      if (key !== this.failedModelKey) this.modelStats.fallbackReason = "";
      return Promise.resolve(this.modelMode);
    }
    if (!retry && key === this.failedModelKey) return Promise.resolve(this.modelMode);

    const controller = new AbortController();
    const notice = setTimeout(() => {
      if (this.modelLoad?.controller !== controller) return;
      this.modelLoad.slow = true;
      this.onSlowLoad();
    }, MODEL_SLOW_NOTICE_MS);
    const promise = this.replaceModel(description, key, controller.signal).finally(() => {
      clearTimeout(notice);
      if (this.modelLoad?.controller === controller) this.modelLoad = null;
    });
    this.modelLoad = { key, controller, promise, slow: false };
    return promise;
  }

  async replaceModel(description, key, signal) {
    let model = null;
    let mode = "procedural";
    let source = "procedural";
    const render = description.render || {};
    const candidates = [];
    if (render.modelUrl) {
      candidates.push(["asset", `asset:${render.modelUrl}`, async (manager) => (
        await new GLTFLoader(manager).loadAsync(render.modelUrl)
      ).scene]);
    }
    if (description.urdfXml && (render.mode === "urdf" || render.mode === "asset")) {
      candidates.push(["urdf", "soma:urdf", (manager) => this.loadUrdfXml(description, manager)]);
    }
    const failures = [];
    for (const [candidateMode, candidateSource, load] of candidates) {
      try {
        model = await this.loadModelWithRetry(load, signal);
        mode = candidateMode;
        source = candidateSource;
        break;
      } catch (error) {
        if (signal.aborted) return "superseded";
        failures.push(`${candidateSource}: ${error.message || error}`);
      }
    }
    if (signal.aborted) {
      if (model) this.disposeModel(model);
      return "superseded";
    }

    const fallbackReason = failures.join("; ");
    this.failedModelKey = failures.length ? key : null;
    if (fallbackReason) console.warn(`Vitals model load failed: ${fallbackReason}`);
    if (!model && failures.length && this.modelMode !== "procedural") {
      this.modelStats.fallbackReason = fallbackReason;
      return this.modelMode;
    }

    // Commit geometry and component mappings together, only after loading.
    this.clearRobot();
    this.proceduralKind = "";
    let mappedComponents = 0;
    if (model) {
      this.registerComponent("body", model);
      mappedComponents = 1;
      if (mode === "urdf") {
        mappedComponents = 0;
        for (const component of description.components || []) {
          const target = model.links?.[component.urdfLink] || model.joints?.[component.urdfJoint];
          if (target) {
            this.registerComponent(component.id, target);
            mappedComponents += 1;
          }
        }
      }
    } else {
      model = this.buildProcedural(description);
      mappedComponents = this.componentObjects.size;
    }
    this.modelMode = mode;
    this.modelKey = key;
    this.modelStats = {
      source,
      meshCount: model.getObjectsByProperty("isMesh", true).length,
      linkCount: Object.keys(model.links || {}).length,
      jointCount: Object.keys(model.joints || {}).length,
      mappedComponents,
      fallbackReason,
    };
    this.prepareMaterials(model);
    this.robotRoot.add(model);
    this.placeOnFloor(model);
    this.fitCamera(model);
    this.setComponentHealth(this.componentHealth);
    this.selectComponent(this.selectedComponentId);
    this.invalidateShadows();
    this.renderOnce();
    return mode;
  }

  placeOnFloor(model) {
    model.updateMatrixWorld(true);
    const bounds = new THREE.Box3().setFromObject(model);
    if (!bounds.isEmpty()) model.position.y -= bounds.min.y;
    model.updateMatrixWorld(true);
  }

  fitCamera(model) {
    const bounds = new THREE.Box3().setFromObject(model);
    if (bounds.isEmpty()) return;
    const size = bounds.getSize(new THREE.Vector3());
    const center = bounds.getCenter(new THREE.Vector3());
    const radius = Math.max(size.x, size.y, size.z, 0.6);
    this.camera.position.set(
      center.x + radius * 1.55,
      center.y + radius * 0.85,
      center.z + radius * 1.85,
    );
    this.camera.near = Math.max(0.01, radius / 100);
    this.camera.far = Math.max(30, radius * 30);
    this.camera.updateProjectionMatrix();
    this.controls.target.set(center.x, center.y + size.y * 0.04, center.z);
    this.controls.minDistance = radius * 0.65;
    this.controls.maxDistance = radius * 8;
    this.controls.update();
  }

  buildProcedural(description) {
    const components = description.components || [];
    const types = components.map((component) => String(component.type || "").toLowerCase());
    const family = String(description.family || "").toLowerCase();
    const hasArm = family.includes("arm") || family.includes("manipulator") || types.some((type) => type.includes("gripper") || type.includes("arm"));
    const hasMobileBase = family.includes("mobile") || types.some((type) => type.includes("wheel") || type.includes("mobile_base"));
    if (family.includes("humanoid")) {
      this.proceduralKind = "humanoid";
      return this.buildHumanoid(description);
    }
    if (hasArm && hasMobileBase) {
      this.proceduralKind = "mobile_manipulator";
      return this.buildMobileManipulator(description);
    }
    if (hasArm) {
      this.proceduralKind = "arm";
      return this.buildArm(description);
    }
    if (hasMobileBase) {
      this.proceduralKind = "mobile_robot";
      return this.buildMobileRobot(description);
    }
    this.proceduralKind = "generic";
    return this.buildGenericRobot(description);
  }

  component(description, predicate, fallback = "body") {
    return (description.components || []).find(predicate)?.id || fallback;
  }

  makeMesh(geometry, material, componentId) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    if (componentId) this.registerComponent(componentId, mesh);
    return mesh;
  }

  buildMobileRobot(description) {
    const dimensions = description.dimensions || {};
    const width = clampDimension(dimensions.widthM, 0.58, 0.35, 2.2);
    const length = clampDimension(dimensions.lengthM, 0.68, 0.35, 2.8);
    const height = clampDimension(dimensions.heightM, 1.0, 0.45, 3.2);
    const body = new THREE.Group();
    const base = new THREE.Group();
    const rootId = "body";
    const baseId = this.component(description, (component) => String(component.type).includes("base"));
    const leftWheelId = this.component(description, (component) => String(component.localId).includes("left_wheel"), baseId);
    const rightWheelId = this.component(description, (component) => String(component.localId).includes("right_wheel"), baseId);
    const batteryId = this.component(description, (component) => String(component.type).includes("battery"), baseId);
    const cameraId = this.component(description, (component) => String(component.type).includes("camera"), rootId);
    const lidarId = this.component(description, (component) => String(component.type).includes("lidar"), rootId);
    const audioId = this.component(description, (component) => String(component.type).includes("audio"), rootId);
    const silver = createMaterial(0xb8c3c5, 0.62, 0.3);
    const graphite = createMaterial(0x263238, 0.42, 0.44);
    const dark = createMaterial(0x121a1e, 0.25, 0.58);
    const accent = createMaterial(0x8667cd, 0.34, 0.38);

    const chassis = this.makeMesh(
      new THREE.CylinderGeometry(Math.max(width, length) * 0.46, Math.max(width, length) * 0.5, height * 0.23, 48),
      silver,
      baseId,
    );
    chassis.position.y = height * 0.19;
    base.add(chassis);
    const bumper = this.makeMesh(
      new THREE.TorusGeometry(Math.max(width, length) * 0.47, Math.max(width, length) * 0.025, 12, 48),
      graphite,
      baseId,
    );
    bumper.rotation.x = Math.PI / 2;
    bumper.position.y = height * 0.13;
    base.add(bumper);

    const wheelRadius = Math.max(0.09, Math.min(height * 0.14, length * 0.21));
    const wheelWidth = Math.max(0.055, width * 0.12);
    const leftWheel = this.makeMesh(new THREE.CylinderGeometry(wheelRadius, wheelRadius, wheelWidth, 28), dark.clone(), leftWheelId);
    leftWheel.rotation.z = Math.PI / 2;
    leftWheel.position.set(-width * 0.49, wheelRadius, 0);
    base.add(leftWheel);
    const rightWheel = this.makeMesh(new THREE.CylinderGeometry(wheelRadius, wheelRadius, wheelWidth, 28), dark.clone(), rightWheelId);
    rightWheel.rotation.z = Math.PI / 2;
    rightWheel.position.set(width * 0.49, wheelRadius, 0);
    base.add(rightWheel);

    const battery = this.makeMesh(
      new THREE.BoxGeometry(width * 0.42, height * 0.07, length * 0.3),
      createMaterial(0x686386, 0.18, 0.55),
      batteryId,
    );
    battery.position.set(0, height * 0.31, -length * 0.12);
    base.add(battery);
    body.add(base);

    const mastHeight = Math.max(height * 0.46, 0.24);
    const mast = this.makeMesh(new THREE.CylinderGeometry(width * 0.11, width * 0.15, mastHeight, 32), graphite.clone(), baseId);
    mast.position.y = height * 0.34 + mastHeight / 2;
    body.add(mast);
    const shoulder = this.makeMesh(new THREE.SphereGeometry(width * 0.18, 30, 20), silver.clone(), rootId);
    shoulder.scale.y = 0.7;
    shoulder.position.y = height * 0.34 + mastHeight;
    body.add(shoulder);

    const head = new THREE.Group();
    const headShell = this.makeMesh(new THREE.BoxGeometry(width * 0.42, height * 0.17, length * 0.26), silver.clone(), cameraId);
    headShell.geometry.translate(0, 0, 0);
    head.add(headShell);
    const lens = this.makeMesh(new THREE.CylinderGeometry(width * 0.055, width * 0.055, length * 0.03, 24), accent.clone(), cameraId);
    lens.rotation.x = Math.PI / 2;
    lens.position.set(0, 0, length * 0.145);
    head.add(lens);
    head.position.y = height * 0.88;
    body.add(head);

    const lidar = this.makeMesh(new THREE.CylinderGeometry(width * 0.13, width * 0.13, height * 0.055, 32), dark.clone(), lidarId);
    lidar.position.y = height * 0.985;
    body.add(lidar);
    const lidarBand = this.makeMesh(new THREE.CylinderGeometry(width * 0.135, width * 0.135, height * 0.018, 32), accent.clone(), lidarId);
    lidarBand.position.y = height * 0.99;
    body.add(lidarBand);

    [-1, 1].forEach((side) => {
      const speaker = this.makeMesh(new THREE.CylinderGeometry(width * 0.045, width * 0.045, width * 0.018, 20), dark.clone(), audioId);
      speaker.rotation.z = Math.PI / 2;
      speaker.position.set(side * width * 0.23, height * 0.8, 0);
      body.add(speaker);
    });

    this.registerComponent(rootId, body);
    this.registerComponent(baseId, base);
    return body;
  }

  buildMobileManipulator(description) {
    const dimensions = description.dimensions || {};
    const width = clampDimension(dimensions.widthM, 0.68, 0.35, 2.2);
    const length = clampDimension(dimensions.lengthM, 0.68, 0.35, 2.8);
    const height = clampDimension(dimensions.heightM, 1.1, 0.6, 3.2);
    const body = this.buildMobileRobot(description);
    const components = description.components || [];
    const armComponent = components.find((component) => String(component.type || "").toLowerCase() === "arm");
    const armId = armComponent?.id || "body";
    const jointIds = components
      .filter((component) => component.parentId === armId && String(component.type || "").toLowerCase() === "joint")
      .map((component) => component.id);
    const gripperId = this.component(description, (component) => String(component.type || "").toLowerCase().includes("gripper"), armId);
    const silver = createMaterial(0xbcc7c8, 0.58, 0.32);
    const graphite = createMaterial(0x273238, 0.42, 0.43);
    const accent = createMaterial(0x8667cd, 0.32, 0.4);
    const arm = new THREE.Group();
    arm.position.set(-width * 0.3, height * 0.7, length * 0.01);

    const mount = this.makeMesh(new THREE.BoxGeometry(width * 0.18, height * 0.12, length * 0.17), graphite, armId);
    arm.add(mount);
    const segmentLengths = [height * 0.19, height * 0.18, height * 0.13];
    const segmentRotations = [0.18, -0.5, 0.62];
    let parent = arm;
    segmentLengths.forEach((segmentLength, index) => {
      const joint = new THREE.Group();
      const bearingId = jointIds[index * 2] || armId;
      const linkId = jointIds[index * 2 + 1] || bearingId;
      const bearing = this.makeMesh(new THREE.SphereGeometry(width * 0.075, 24, 16), accent.clone(), bearingId);
      joint.add(bearing);
      const link = this.makeMesh(new THREE.CapsuleGeometry(width * 0.055, segmentLength, 8, 16), silver.clone(), linkId);
      link.position.y = -segmentLength * 0.55;
      joint.add(link);
      joint.position.y = index === 0 ? -height * 0.07 : -segmentLengths[index - 1];
      joint.rotation.z = segmentRotations[index];
      parent.add(joint);
      parent = joint;
    });

    const wristId = jointIds[6] || jointIds.at(-1) || armId;
    const wrist = this.makeMesh(new THREE.CylinderGeometry(width * 0.06, width * 0.06, width * 0.16, 24), graphite.clone(), wristId);
    wrist.rotation.z = Math.PI / 2;
    wrist.position.y = -segmentLengths.at(-1);
    parent.add(wrist);
    const palm = this.makeMesh(new THREE.BoxGeometry(width * 0.2, height * 0.055, length * 0.12), silver.clone(), gripperId);
    palm.position.y = -segmentLengths.at(-1) - height * 0.07;
    parent.add(palm);
    [-1, 1].forEach((side) => {
      const finger = this.makeMesh(new THREE.BoxGeometry(width * 0.035, height * 0.13, length * 0.05), graphite.clone(), gripperId);
      finger.position.set(side * width * 0.07, -segmentLengths.at(-1) - height * 0.15, length * 0.015);
      parent.add(finger);
    });
    this.registerComponent(armId, arm);
    body.add(arm);
    return body;
  }

  buildArm(description) {
    const dimensions = description.dimensions || {};
    const width = clampDimension(dimensions.widthM, 0.5, 0.25, 1.8);
    const height = clampDimension(dimensions.heightM, 1.1, 0.6, 3.2);
    const body = new THREE.Group();
    const components = (description.components || []).filter((component) => component.id !== "body");
    const silver = createMaterial(0xbcc7c8, 0.58, 0.32);
    const graphite = createMaterial(0x273238, 0.42, 0.43);
    const accent = createMaterial(0x8667cd, 0.32, 0.4);
    const baseId = components[0]?.id || "body";
    const base = this.makeMesh(new THREE.CylinderGeometry(width * 0.42, width * 0.48, height * 0.18, 40), graphite, baseId);
    base.position.y = height * 0.09;
    body.add(base);

    const jointIds = components.slice(1).map((component) => component.id);
    const segmentLengths = [height * 0.29, height * 0.27, height * 0.2];
    let parent = body;
    let y = height * 0.18;
    segmentLengths.forEach((length, index) => {
      const componentId = jointIds[index] || baseId;
      const joint = new THREE.Group();
      const bearing = this.makeMesh(new THREE.SphereGeometry(width * 0.13, 28, 18), accent.clone(), componentId);
      joint.add(bearing);
      const link = this.makeMesh(new THREE.BoxGeometry(width * 0.18, length, width * 0.18), silver.clone(), componentId);
      link.position.y = length / 2;
      joint.add(link);
      joint.position.set(index === 1 ? width * 0.12 : 0, y, index === 2 ? width * 0.08 : 0);
      joint.rotation.z = index === 1 ? -0.42 : index === 2 ? 0.58 : 0.1;
      parent.add(joint);
      parent = joint;
      y = length;
    });
    const gripperId = this.component(description, (component) => String(component.type).includes("gripper"), jointIds.at(-1) || baseId);
    const wrist = this.makeMesh(new THREE.CylinderGeometry(width * 0.09, width * 0.09, width * 0.2, 24), graphite.clone(), gripperId);
    wrist.rotation.z = Math.PI / 2;
    wrist.position.y = segmentLengths.at(-1);
    parent.add(wrist);
    [-1, 1].forEach((side) => {
      const finger = this.makeMesh(new THREE.BoxGeometry(width * 0.045, width * 0.2, width * 0.06), silver.clone(), gripperId);
      finger.position.set(side * width * 0.09, segmentLengths.at(-1) + width * 0.13, 0);
      parent.add(finger);
    });
    this.registerComponent("body", body);
    return body;
  }

  buildHumanoid(description) {
    const height = clampDimension(description.dimensions?.heightM, 1.6, 0.8, 3.2);
    const body = new THREE.Group();
    const torsoId = this.component(description, (component) => String(component.type).includes("torso"));
    const headId = this.component(description, (component) => String(component.type).includes("head") || String(component.type).includes("camera"));
    const shell = createMaterial(0xbcc7c8, 0.52, 0.34);
    const graphite = createMaterial(0x263238, 0.4, 0.46);
    const accent = createMaterial(0x8667cd, 0.3, 0.4);
    const torso = this.makeMesh(new THREE.BoxGeometry(height * 0.28, height * 0.34, height * 0.16), shell, torsoId);
    torso.position.y = height * 0.58;
    body.add(torso);
    const head = this.makeMesh(new THREE.SphereGeometry(height * 0.12, 32, 22), shell.clone(), headId);
    head.scale.z = 0.82;
    head.position.y = height * 0.84;
    body.add(head);
    const visor = this.makeMesh(new THREE.BoxGeometry(height * 0.14, height * 0.035, height * 0.025), accent, headId);
    visor.position.set(0, height * 0.85, height * 0.095);
    body.add(visor);
    [[-1, "left"], [1, "right"]].forEach(([side, name]) => {
      const armId = this.component(description, (component) => String(component.localId).includes(`${name}_arm`), torsoId);
      const arm = this.makeMesh(new THREE.CapsuleGeometry(height * 0.045, height * 0.3, 8, 16), graphite.clone(), armId);
      arm.position.set(side * height * 0.2, height * 0.54, 0);
      arm.rotation.z = side * -0.12;
      body.add(arm);
      const legId = this.component(description, (component) => String(component.localId).includes(`${name}_leg`), torsoId);
      const leg = this.makeMesh(new THREE.CapsuleGeometry(height * 0.055, height * 0.38, 8, 16), graphite.clone(), legId);
      leg.position.set(side * height * 0.085, height * 0.23, 0);
      body.add(leg);
    });
    this.registerComponent("body", body);
    return body;
  }

  buildGenericRobot(description) {
    const dimensions = description.dimensions || {};
    const width = clampDimension(dimensions.widthM, 0.6, 0.3, 2.4);
    const length = clampDimension(dimensions.lengthM, 0.7, 0.3, 2.8);
    const height = clampDimension(dimensions.heightM, 1.0, 0.4, 3.2);
    const body = new THREE.Group();
    const shell = this.makeMesh(
      new THREE.BoxGeometry(width * 0.72, height * 0.66, length * 0.62),
      createMaterial(0xb8c4c5, 0.56, 0.34),
      "body",
    );
    shell.position.y = height * 0.38;
    body.add(shell);
    const components = (description.components || []).filter((component) => component.id !== "body");
    const radius = Math.max(width, length) * 0.46;
    components.slice(0, 10).forEach((component, index) => {
      const angle = (index / Math.max(components.length, 1)) * Math.PI * 2;
      const pod = this.makeMesh(
        new THREE.CylinderGeometry(width * 0.07, width * 0.07, height * 0.09, 20),
        createMaterial(index % 2 ? 0x2b373c : 0x8667cd, 0.35, 0.44),
        component.id,
      );
      pod.position.set(Math.cos(angle) * radius, height * (0.25 + (index % 3) * 0.17), Math.sin(angle) * radius);
      body.add(pod);
    });
    this.registerComponent("body", body);
    return body;
  }

  setComponentHealth(healthMap) {
    this.componentHealth = healthMap instanceof Map ? healthMap : new Map(Object.entries(healthMap || {}));
    const entries = [...this.componentHealth.entries()].sort(([left], [right]) => left.split("/").length - right.split("/").length);
    entries.forEach(([componentId, health]) => {
      const normalized = safeHealth(health);
      const objects = this.componentObjects.get(componentId) || [];
      objects.forEach((object) => object.traverse((child) => {
        if (!child.isMesh) return;
        const materials = Array.isArray(child.material) ? child.material : [child.material];
        materials.filter(Boolean).forEach((material) => {
          if (!material.emissive) return;
          material.color?.copy?.(material.userData.vitalsBaseColor || new THREE.Color(0xffffff));
          material.emissive.copy(material.userData.vitalsBaseEmissive || new THREE.Color(0x000000));
          material.emissiveIntensity = material.userData.vitalsBaseIntensity || 0;
          if (["idle", "warn", "error", "stale"].includes(normalized)) {
            const colorMix = normalized === "error" ? 0.72 : normalized === "warn" ? 0.46 : normalized === "idle" ? 0.44 : 0.32;
            material.color?.lerp?.(HEALTH_COLORS[normalized], colorMix);
            material.emissive.lerp(HEALTH_COLORS[normalized], normalized === "error" ? 0.94 : normalized === "idle" ? 0.68 : 0.76);
            material.emissiveIntensity = normalized === "error" ? 0.9 : normalized === "warn" ? 0.58 : normalized === "idle" ? 0.46 : 0.34;
          }
        });
      }));
    });
    if (this.selectionHelper) {
      const selectedHealth = safeHealth(this.componentHealth.get(this.selectedComponentId));
      const baseSelect = this.selectionColor;
      const color = selectedHealth === "unknown" || selectedHealth === "ok"
        ? new THREE.Color(baseSelect)
        : HEALTH_COLORS[selectedHealth];
      this.selectionHelper.userData.fill.material.color.copy(color);
      this.selectionHelper.userData.edges.material.color.copy(color);
    }
    this.renderOnce();
  }

  disposeSelectionHelper() {
    if (!this.selectionHelper) return;
    this.scene.remove(this.selectionHelper);
    const { fill, edges } = this.selectionHelper.userData;
    fill.geometry.dispose();
    fill.material.dispose();
    edges.geometry.dispose();
    edges.material.dispose();
    this.selectionHelper = null;
  }

  updateSelectionHelper() {
    if (!this.selectionHelper) return;
    const object = (this.componentObjects.get(this.selectedComponentId) || []).at(-1);
    if (!object) return;
    const bounds = new THREE.Box3().setFromObject(object);
    if (bounds.isEmpty()) return;
    const size = bounds.getSize(new THREE.Vector3());
    const center = bounds.getCenter(new THREE.Vector3());
    const padding = Math.max(size.x, size.y, size.z, 0.1) * 0.055;
    const paddedSize = size.addScalar(padding * 2);
    this.selectionHelper.position.copy(center);
    this.selectionHelper.userData.fill.scale.copy(paddedSize);
    this.selectionHelper.userData.edges.scale.copy(paddedSize).multiplyScalar(1.012);
  }

  selectComponent(componentId) {
    this.selectedComponentId = componentId || "body";
    this.disposeSelectionHelper();
    const object = (this.componentObjects.get(this.selectedComponentId) || []).at(-1);
    if (!object) return;
    const health = safeHealth(this.componentHealth.get(this.selectedComponentId));
    const baseSelect = this.selectionColor;
    const color = health === "unknown" || health === "ok" ? baseSelect : HEALTH_COLORS[health];
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const fill = new THREE.Mesh(
      geometry,
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.1,
        depthWrite: false,
        side: THREE.BackSide,
      }),
    );
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(geometry),
      new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: 0.9,
        depthTest: false,
      }),
    );
    fill.renderOrder = 18;
    edges.renderOrder = 19;
    this.selectionHelper = new THREE.Group();
    this.selectionHelper.userData.fill = fill;
    this.selectionHelper.userData.edges = edges;
    this.selectionHelper.add(fill, edges);
    this.scene.add(this.selectionHelper);
    this.updateSelectionHelper();
    this.renderOnce();
    this.schedulePulse();
  }

  pick(event) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    this.pointer.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
    this.pointer.y = -((event.clientY - rect.top) / rect.height) * 2 + 1;
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObject(this.robotRoot, true).find((item) => item.object.userData.componentId);
    if (hit) this.onSelect(hit.object.userData.componentId);
  }

  canvasStats() {
    this.resize();
    this.renderer.render(this.scene, this.camera);
    const gl = this.renderer.getContext();
    const width = this.renderer.domElement.width;
    const height = this.renderer.domElement.height;
    const pixel = new Uint8Array(4);
    const colors = new Set();
    let foregroundSamples = 0;
    let samples = 0;
    for (let row = 1; row <= 12; row += 1) {
      for (let column = 1; column <= 12; column += 1) {
        const x = Math.min(width - 1, Math.floor((column / 13) * width));
        const y = Math.min(height - 1, Math.floor((row / 13) * height));
        gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
        const color = `${pixel[0]}:${pixel[1]}:${pixel[2]}:${pixel[3]}`;
        colors.add(color);
        if (Math.abs(pixel[0] - 8) + Math.abs(pixel[1] - 17) + Math.abs(pixel[2] - 21) > 24) foregroundSamples += 1;
        samples += 1;
      }
    }
    return { width, height, samples, foregroundSamples, distinctColors: colors.size };
  }

  componentVisualStats(componentId) {
    const materials = [];
    (this.componentObjects.get(componentId) || []).forEach((object) => object.traverse((child) => {
      if (!child.isMesh) return;
      const childMaterials = Array.isArray(child.material) ? child.material : [child.material];
      materials.push(...childMaterials.filter(Boolean));
    }));
    return {
      materialCount: materials.length,
      maxRedDominance: materials.reduce(
        (value, material) => Math.max(
          value,
          Number(material.color?.r || 0) - Math.max(Number(material.color?.g || 0), Number(material.color?.b || 0)),
        ),
        0,
      ),
      maxYellowDominance: materials.reduce(
        (value, material) => Math.max(
          value,
          Math.min(Number(material.color?.r || 0), Number(material.color?.g || 0)) - Number(material.color?.b || 0),
        ),
        0,
      ),
      maxEmissiveIntensity: materials.reduce(
        (value, material) => Math.max(value, Number(material.emissiveIntensity || 0)),
        0,
      ),
    };
  }

  selectionStats() {
    const fill = this.selectionHelper?.userData?.fill;
    return {
      componentId: this.selectedComponentId,
      visible: Boolean(this.selectionHelper && fill),
      opacity: Number(fill?.material?.opacity || 0),
      volume: fill ? fill.scale.x * fill.scale.y * fill.scale.z : 0,
    };
  }

  dispose() {
    this.cancelModelLoad();
    if (this.onThemeChange) window.removeEventListener("robonix:theme", this.onThemeChange);
    this.resizeObserver?.disconnect?.();
    this.disposeSelectionHelper();
    this.controls?.dispose?.();
    this.renderer?.dispose?.();
  }
}

class VitalsDashboard {
  constructor(root) {
    this.root = root;
    this.description = null;
    this.hardware = null;
    this.modules = null;
    this.providers = null;
    this.alerts = [];
    this.alertHistory = [];
    this.alertSummary = { open: 0, active: 0, recovered: 0 };
    this.alertMode = "open";
    this.alertsInitialized = false;
    this.notifiedAlertIds = new Set();
    this.alertQueue = [];
    this.currentAlert = null;
    this.sources = new Map([
      ["soma", { state: "connecting", error: "" }],
      ["hardware", { state: "connecting", error: "" }],
      ["modules", { state: "connecting", error: "" }],
      ["atlas", { state: "connecting", error: "" }],
    ]);
    this.selectedComponentId = "body";
    this.softwareMode = "modules";
    this.socket = null;
    this.atlasEndpoint = null;
    this.descriptionProvisional = true;
    this.retryModelOnDescription = false;
    this.reconnectTimer = 0;
    this.active = false;
    this.everActivated = false;
    this.renderMode = "procedural";
    this.viewport = null;

    const refreshIcon = byId("vitalsReconnectIcon");
    if (refreshIcon) refreshIcon.appendChild(icon(RefreshCw, 17));
    byId("vitalsAlertsIcon")?.appendChild(icon(Bell, 15));
    byId("vitalsAlertsCloseIcon")?.appendChild(icon(X, 17));
    byId("vitalsWarningIcon")?.appendChild(icon(AlertTriangle, 24));

    byId("vitalsReconnect")?.addEventListener("click", () => this.connect(true));
    byId("vitalsAlertsOpen")?.addEventListener("click", () => this.openAlertPanel());
    byId("vitalsAlertsClose")?.addEventListener("click", () => this.closeAlertPanel());
    byId("vitalsAlertPanelScrim")?.addEventListener("click", () => this.closeAlertPanel());
    byId("vitalsOpenAlertsTab")?.addEventListener("click", () => this.setAlertMode("open"));
    byId("vitalsAlertHistoryTab")?.addEventListener("click", () => this.setAlertMode("history"));
    byId("vitalsClearAlertHistory")?.addEventListener("click", () => this.clearAlertHistory());
    byId("vitalsWarningDismiss")?.addEventListener("click", () => this.closeWarning());
    byId("vitalsWarningDismissAll")?.addEventListener("click", () => this.closeWarning(true));
    byId("vitalsWarningInspect")?.addEventListener("click", () => this.inspectCurrentAlert());
    byId("vitalsModulesTab")?.addEventListener("click", () => this.setSoftwareMode("modules"));
    byId("vitalsProvidersTab")?.addEventListener("click", () => this.setSoftwareMode("providers"));
    window.addEventListener("robonix:page", (event) => this.setActive(event.detail?.name === "vitals"));
    window.addEventListener("robonix:i18n", () => {
      closeProviderCard();
      providerCard?.setAttribute("aria-label", t("Provider details"));
      this.renderAll();
      if (this.currentAlert) this.renderWarning(this.currentAlert);
    });
    window.addEventListener("robonix:settings", () => {
      if (this.everActivated) this.connect();
    });
    document.addEventListener("visibilitychange", () => {
      this.viewport?.setActive(this.active && !document.hidden);
    });
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || byId("vitalsClearDialog")?.open) return;
      if (!byId("vitalsWarningLayer")?.hidden) this.closeWarning();
      else if (!byId("vitalsAlertPanelLayer")?.hidden) this.closeAlertPanel();
    });
    window.addEventListener("beforeunload", () => this.disconnect());
    this.ageTimer = window.setInterval(() => this.renderUpdatedAt(), 250);
    this.renderAll();
    this.setActive(document.querySelector("[data-page-panel='vitals']")?.classList.contains("active"));
  }

  settings() {
    if (typeof window.collectSettings === "function") return window.collectSettings();
    const host = byId("robotHost")?.value?.trim() || "";
    const atlasPort = Number.parseInt(byId("atlasPort")?.value || "50051", 10) || 50051;
    return { robotHost: host, atlasPort, atlasEndpoint: host ? `${host}:${atlasPort}` : "" };
  }

  createViewport() {
    try {
      this.viewport = new RobotViewport(
        byId("vitalsCanvas"), (componentId) => this.selectComponent(componentId), () => this.renderStage(),
      );
    } catch (error) {
      const fallback = document.createElement("div");
      fallback.className = "vitals-empty vitals-canvas-fallback";
      fallback.textContent = t("3D renderer unavailable: {error}", { error });
      byId("vitalsCanvas")?.appendChild(fallback);
      this.sources.set("client", { state: "error", error: String(error) });
    }

  }

  setActive(active) {
    this.active = Boolean(active);
    if (this.active && !this.viewport) this.createViewport();
    this.viewport?.setActive(this.active && !document.hidden);
    if (!this.active) return;
    this.everActivated = true;
    if (!this.socket || this.socket.readyState > WebSocket.OPEN) this.connect();
  }

  disconnect() {
    this.viewport?.cancelModelLoad();
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = 0;
    const socket = this.socket;
    this.socket = null;
    socket?.close(1000, "Vitals page closed");
  }

  connect(refreshModel = false) {
    if (!this.everActivated) return;
    if (this.reconnectTimer) window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = 0;
    const oldSocket = this.socket;
    this.socket = null;
    oldSocket?.close(1000, "Vitals reconnect");
    if (refreshModel) this.viewport?.cancelModelLoad();
    this.sources.delete("client");
    this.sources.forEach((_value, key) => this.sources.set(key, { state: "connecting", error: "" }));
    byId("vitalsReconnect")?.classList.add("busy");
    this.renderSources();
    this.renderStage();

    this.retryModelOnDescription = refreshModel;
    const socket = new WebSocket(this.websocketUrl("/ws/vitals"));
    this.socket = socket;
    socket.onopen = () => {
      if (this.socket === socket) socket.send(JSON.stringify({ settings: this.settings(), refreshModel }));
    };
    socket.onmessage = (message) => {
      if (this.socket !== socket) return;
      try {
        this.handleEvent(JSON.parse(message.data));
      } catch (error) {
        this.sources.set("client", { state: "error", error: String(error) });
        this.renderSources();
      }
    };
    socket.onerror = () => {
      if (this.socket !== socket) return;
      this.sources.set("client", { state: "error", error: t("Vitals WebSocket failed") });
      this.renderSources();
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      byId("vitalsReconnect")?.classList.remove("busy");
      if (!this.active) return;
      this.sources.set("client", { state: "error", error: t("Vitals WebSocket failed") });
      this.renderSources();
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = 0;
        this.connect();
      }, 1800);
    };
  }

  websocketUrl(path) {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${location.host}${path}`;
  }

  resetRobot() {
    this.hardware = null;
    this.selectedComponentId = "body";
    this.renderMode = "procedural";
    this.viewport?.resetModel();
    this.viewport?.setComponentHealth(new Map());
  }

  handleEvent(event) {
    if (!event || typeof event !== "object") return;
    if (event.type === "accepted") {
      const endpoint = event.atlasEndpoint;
      if (endpoint && this.atlasEndpoint !== null && this.atlasEndpoint !== endpoint) {
        this.resetRobot();
        this.modules = null;
        this.providers = null;
        this.renderSoftware();
        this.description = null;
        this.descriptionProvisional = true;
        this.renderDescription();
      }
      if (endpoint) this.atlasEndpoint = endpoint;
      byId("vitalsReconnect")?.classList.remove("busy");
      return;
    }
    if (event.type === "description") {
      const description = event.data;
      if (!description || (event.provisional && this.description)) return;
      if (!this.descriptionProvisional && description.id !== this.description?.id) {
        this.resetRobot();
      }
      this.description = description;
      this.descriptionProvisional = Boolean(event.provisional);
      if (!this.selectedComponent()) this.selectedComponentId = "body";
      // YAML is authoritative for health. Keep the current scene across
      // reconnects and reserve any explicit retry for the geometry response.
      if (event.modelPending && (this.viewport?.modelMode !== "procedural" ||
          this.viewport?.modelLoad || this.viewport?.failedModelKey)) {
        this.renderDescription();
        return;
      }
      const retry = !event.provisional && !event.modelPending && this.retryModelOnDescription;
      if (retry) this.retryModelOnDescription = false;
      this.viewport?.loadDescription(description, retry).then((mode) => {
        if (mode === "superseded" || this.description !== description) return;
        this.renderMode = mode;
        this.renderStage();
        this.viewport.setComponentHealth(this.componentVisualHealthMap());
        this.viewport.selectComponent(this.selectedComponentId);
      }).catch((error) => console.warn("Vitals model update failed", error));
      this.renderDescription();
      return;
    }
    if (event.type === "hardware") {
      this.hardware = event.data;
      this.viewport?.setComponentHealth(this.componentVisualHealthMap());
      this.renderHardware();
      return;
    }
    if (event.type === "modules") {
      this.modules = event.data;
      this.renderOverview();
      this.renderSoftware();
      return;
    }
    if (event.type === "providers") {
      this.providers = event.data;
      this.renderOverview();
      this.renderSoftware();
      return;
    }
    if (event.type === "alerts") {
      this.handleAlerts(event.data || {});
      return;
    }
    if (event.type === "source") {
      this.sources.set(event.source, { state: event.state, error: event.error || "" });
      if (event.source === "soma") this.renderStage();
      this.renderSources();
      return;
    }
    if (event.type === "error") {
      this.sources.set("client", { state: "error", error: event.error || t("Vitals stream error") });
      this.renderSources();
    }
  }

  componentHealthMap() {
    return new Map((this.hardware?.componentHealth || []).map((row) => [
      row.componentId,
      safeHealth(row.visualState || row.health),
    ]));
  }

  componentVisualHealthMap() {
    return new Map((this.hardware?.componentHealth || []).map((row) => [
      row.componentId,
      safeHealth(row.visualState || row.directVisualState || row.directHealth || row.health),
    ]));
  }

  selectedComponent() {
    return (this.description?.components || []).find((component) => component.id === this.selectedComponentId) || null;
  }

  selectedHealth() {
    return (this.hardware?.componentHealth || []).find((row) => row.componentId === this.selectedComponentId) || null;
  }

  selectComponent(componentId) {
    if (!(this.description?.components || []).some((component) => component.id === componentId)) return;
    this.selectedComponentId = componentId;
    this.viewport?.selectComponent(componentId);
    if (byId("vitalsStageSelection")) {
      byId("vitalsStageSelection").textContent = t(this.selectedComponent()?.label) || componentId;
    }
    this.renderComponents();
    this.renderInspector();
  }

  handleAlerts(data) {
    this.alerts = Array.isArray(data.alerts) ? data.alerts : [];
    this.alertSummary = data.summary || {
      open: this.alerts.length,
      active: this.alerts.filter((alert) => alert.conditionActive).length,
      recovered: this.alerts.filter((alert) => !alert.conditionActive).length,
    };
    const notifyIds = Array.isArray(data.notifyAlertIds) ? data.notifyAlertIds : [];
    const candidates = this.alertsInitialized
      ? notifyIds
      : [];
    if (!this.alertsInitialized) {
      this.alerts.forEach((alert) => {
        if (alert?.id) this.notifiedAlertIds.add(Number(alert.id));
      });
    }
    this.alertsInitialized = true;
    candidates.forEach((alertId) => {
      const id = Number(alertId);
      if (!id || this.notifiedAlertIds.has(id)) return;
      this.notifiedAlertIds.add(id);
      this.alertQueue.push(id);
    });
    this.renderAlerts();
    if (this.alertQueue.length) {
      this.showNextWarning();
    }
  }

  openAlertPanel() {
    const layer = byId("vitalsAlertPanelLayer");
    if (layer) layer.hidden = false;
    this.renderAlerts();
  }

  closeAlertPanel() {
    const layer = byId("vitalsAlertPanelLayer");
    if (layer) layer.hidden = true;
  }

  async setAlertMode(mode) {
    this.alertMode = mode === "history" ? "history" : "open";
    const openTab = byId("vitalsOpenAlertsTab");
    const historyTab = byId("vitalsAlertHistoryTab");
    const clearButton = byId("vitalsClearAlertHistory");
    openTab?.classList.toggle("active", this.alertMode === "open");
    historyTab?.classList.toggle("active", this.alertMode === "history");
    openTab?.setAttribute("aria-selected", String(this.alertMode === "open"));
    historyTab?.setAttribute("aria-selected", String(this.alertMode === "history"));
    if (clearButton) clearButton.hidden = this.alertMode !== "history";
    if (this.alertMode === "history") {
      try {
        const response = await fetch("/api/vitals/alerts?include_resolved=true");
        if (!response.ok) throw new Error(t("Alert history request failed ({status})", { status: response.status }));
        const data = await response.json();
        this.alertHistory = (data.alerts || []).filter((alert) => alert.status === "resolved");
      } catch (error) {
        if (byId("vitalsAlertSummary")) byId("vitalsAlertSummary").textContent = String(error);
      }
    }
    this.renderAlerts();
  }

  renderAlerts() {
    const count = Number(this.alertSummary.open || this.alerts.length || 0);
    if (byId("vitalsAlertCount")) byId("vitalsAlertCount").textContent = String(count);
    byId("vitalsAlertsOpen")?.classList.toggle("has-alerts", count > 0);
    const rows = this.alertMode === "history" ? this.alertHistory : this.alerts;
    const clearButton = byId("vitalsClearAlertHistory");
    if (clearButton) {
      clearButton.hidden = this.alertMode !== "history";
      clearButton.disabled = this.alertMode === "history" && rows.length === 0;
    }
    if (byId("vitalsAlertSummary")) {
      byId("vitalsAlertSummary").textContent = this.alertMode === "history"
        ? t("{count} resolved incidents", { count: rows.length })
        : count
          ? t("{active} active · {recovered} awaiting confirmation", { active: this.alertSummary.active || 0, recovered: this.alertSummary.recovered || 0 })
          : t("No open alerts");
    }
    const root = byId("vitalsAlertList");
    clear(root);
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "vitals-empty vitals-alert-empty";
      empty.textContent = this.alertMode === "history" ? t("No resolved incidents") : t("No open incidents");
      root?.appendChild(empty);
      return;
    }
    rows.forEach((alert) => root?.appendChild(this.alertRow(alert)));
  }

  alertRow(alert) {
    const row = document.createElement("article");
    row.className = `vitals-alert-row ${safeHealth(alert.severity)}`;
    row.dataset.alertId = String(alert.id);
    const marker = document.createElement("span");
    marker.className = "vitals-alert-marker";
    const copy = document.createElement("div");
    copy.className = "vitals-alert-copy";
    const heading = document.createElement("header");
    const title = document.createElement("strong");
    title.textContent = t(alert.label) || alert.sourceId || t("Health alert");
    const source = document.createElement("span");
    source.textContent = `${t(alert.sourceType || "source")} · ${!alert.status || alert.status === "active" ? t("Ongoing") : t(alert.status)}`;
    heading.append(title, source);
    const detail = document.createElement("div");
    detail.className = "vitals-alert-detail";
    renderAlertDetail(detail, alert.detail, "Health anomaly reported");
    const meta = document.createElement("div");
    meta.className = "vitals-alert-meta";
    const firstSeen = document.createElement("span");
    firstSeen.textContent = t("Opened {time}", { time: formatDateTime(alert.firstSeenAtMs) });
    const lastSeen = document.createElement("span");
    lastSeen.textContent = alert.conditionActive
      ? t("Last seen {age}", { age: formatAge(alert.lastSeenAtMs) })
      : t("Recovered {time}", { time: formatDateTime(alert.recoveredAtMs) });
    meta.append(firstSeen, lastSeen);
    copy.append(heading, detail, meta);

    let action;
    if (alert.status === "resolved") {
      action = document.createElement("span");
      action.className = "health-label ok vitals-alert-action";
      action.textContent = t("Resolved");
    } else {
      action = document.createElement("button");
      action.type = "button";
      action.className = "secondary-button vitals-alert-action";
      action.disabled = Boolean(alert.conditionActive);
      action.appendChild(icon(alert.conditionActive ? AlertTriangle : CheckCircle2, 14));
      const label = document.createElement("span");
      label.textContent = alert.conditionActive ? t("Still active") : t("Confirm resolved");
      action.appendChild(label);
      action.addEventListener("click", (event) => {
        event.stopPropagation();
        this.resolveAlert(alert.id, action);
      });
    }
    if (alert.sourceType === "component") {
      row.classList.add("selectable");
      row.addEventListener("click", () => {
        this.selectComponent(alert.sourceId);
        this.closeAlertPanel();
      });
    }
    row.append(marker, copy, action);
    return row;
  }

  async resolveAlert(alertId, button) {
    button.disabled = true;
    try {
      const settings = this.settings();
      const response = await fetch(`/api/vitals/alerts/${alertId}/resolve`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operator: settings.userId || "operator" }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || t("Resolve failed ({status})", { status: response.status }));
      this.handleAlerts({ ...data, notifyAlertIds: [] });
      if (this.alertMode === "history") await this.setAlertMode("history");
    } catch (error) {
      button.disabled = false;
      if (byId("vitalsAlertSummary")) byId("vitalsAlertSummary").textContent = String(error);
    }
  }

  async clearAlertHistory() {
    if (this.alertMode !== "history") return;
    const count = this.alertHistory.length;
    if (!count) return;
    const confirmed = await confirmAlertClear(
      t(count === 1
        ? "Delete {count} resolved incident from local history? Open alerts are kept."
        : "Delete {count} resolved incidents from local history? Open alerts are kept.", { count })
    );
    if (!confirmed || this.alertMode !== "history") return;
    const button = byId("vitalsClearAlertHistory");
    if (button) button.disabled = true;
    try {
      const settings = this.settings();
      const response = await fetch("/api/vitals/alerts/history/clear", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ operator: settings.userId || "operator" }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || t("Clear history failed ({status})", { status: response.status }));
      this.handleAlerts({ ...data, notifyAlertIds: [] });
      await this.setAlertMode("history");
    } catch (error) {
      if (button) button.disabled = false;
      if (byId("vitalsAlertSummary")) byId("vitalsAlertSummary").textContent = String(error);
    }
  }

  renderWarning(alert) {
    const dialog = byId("vitalsWarningLayer").querySelector(".vitals-warning-dialog");
    dialog?.setAttribute("data-severity", safeHealth(alert.severity));
    if (byId("vitalsWarningSeverity")) byId("vitalsWarningSeverity").textContent = t(safeHealth(alert.severity).toUpperCase());
    if (byId("vitalsWarningTitle")) byId("vitalsWarningTitle").textContent = t(alert.label) || t("Robot alert");
    if (byId("vitalsWarningDetail")) renderAlertDetail(byId("vitalsWarningDetail"), alert.detail, "A health anomaly requires attention.");
    if (byId("vitalsWarningSource")) byId("vitalsWarningSource").textContent = `${t(alert.sourceType)}: ${alert.sourceId}`;
    if (byId("vitalsWarningTime")) byId("vitalsWarningTime").textContent = formatDateTime(alert.firstSeenAtMs);
    if (byId("vitalsWarningInspect")) {
      byId("vitalsWarningInspect").textContent = alert.sourceType === "component" ? t("Inspect component") : t("Open alert center");
    }
  }

  showNextWarning() {
    const layer = byId("vitalsWarningLayer");
    if (!layer?.hidden || this.currentAlert) return;
    while (this.alertQueue.length) {
      const alertId = this.alertQueue.shift();
      const alert = this.alerts.find((candidate) => Number(candidate.id) === Number(alertId));
      if (!alert?.conditionActive) continue;
      this.currentAlert = alert;
      this.renderWarning(alert);
      layer.hidden = false;
      byId("vitalsWarningDismiss")?.focus();
      return;
    }
  }

  closeWarning(dismissAll = false) {
    const layer = byId("vitalsWarningLayer");
    if (layer) layer.hidden = true;
    this.currentAlert = null;
    if (dismissAll) {
      this.alertQueue = [];
      return;
    }
    if (this.alertQueue.length) {
      window.setTimeout(() => this.showNextWarning(), 120);
    }
  }

  inspectCurrentAlert() {
    const alert = this.currentAlert;
    if (alert?.sourceType === "component") this.selectComponent(alert.sourceId);
    else this.openAlertPanel();
    this.closeWarning();
  }

  setSoftwareMode(mode) {
    this.softwareMode = mode === "providers" ? "providers" : "modules";
    const modulesTab = byId("vitalsModulesTab");
    const providersTab = byId("vitalsProvidersTab");
    modulesTab?.classList.toggle("active", this.softwareMode === "modules");
    providersTab?.classList.toggle("active", this.softwareMode === "providers");
    modulesTab?.setAttribute("aria-selected", String(this.softwareMode === "modules"));
    providersTab?.setAttribute("aria-selected", String(this.softwareMode === "providers"));
    this.renderSoftware();
  }

  renderAll() {
    this.renderDescription();
    this.renderHardware();
    this.renderSoftware();
    this.renderSources();
    this.renderAlerts();
  }

  renderDescription() {
    const description = this.description;
    if (byId("vitalsRobotName")) byId("vitalsRobotName").textContent = description?.displayName || t("Robot");
    if (byId("vitalsRobotMeta")) {
      byId("vitalsRobotMeta").textContent = description
        ? t("{id} · {family}", { id: description.id, family: t(description.family) || t("generic") })
        : t("Waiting for Soma");
    }
    if (byId("vitalsStageName")) byId("vitalsStageName").textContent = description?.displayName || t("Robot");
    if (byId("vitalsStageSelection")) {
      byId("vitalsStageSelection").textContent = t(this.selectedComponent()?.label) || description?.displayName || t("Robot");
    }
    const dimensions = description?.dimensions;
    if (byId("vitalsStageDimensions")) {
      byId("vitalsStageDimensions").textContent = dimensions
        ? `${Number(dimensions.lengthM).toFixed(2)} × ${Number(dimensions.widthM).toFixed(2)} × ${Number(dimensions.heightM).toFixed(2)} m`
        : "--";
    }
    const count = description?.components?.length || 0;
    if (byId("vitalsComponentCount")) byId("vitalsComponentCount").textContent = t("{count} components", { count });
    this.renderComponents();
    this.renderInspector();
    this.renderStage();
    this.renderOverview();
  }

  renderHardware() {
    this.renderComponents();
    this.renderInspector();
    this.renderOverview();
  }

  renderOverview() {
    const hardwareHealth = safeHealth(this.hardware?.summary?.overall);
    const hardwareVisualState = safeHealth(
      (this.hardware?.componentHealth || []).find((row) => row.componentId === "body")?.visualState
      || hardwareHealth,
    );
    const moduleHealth = safeHealth(this.modules?.summary?.overall);
    const providerHealth = safeHealth(this.providers?.summary?.overall);
    // A healthy Atlas directory cannot certify missing robot telemetry.
    const reports = [hardwareVisualState, moduleHealth, providerHealth];
    const worst = highestHealth(reports);
    const complete = !reports.includes("unknown")
      && ["hardware", "modules", "atlas"].every((key) => this.sources.get(key)?.state === "ready")
      && !this.sources.has("client");
    const overall = worst === "ok" && !complete ? "unknown" : worst;
    setHealthLabel(byId("vitalsOverallHealth"), overall);
    setHealthLabel(
      byId("vitalsInspectorHealth"),
      this.selectedHealth()?.visualState || this.selectedHealth()?.health || "unknown",
    );
    if (byId("vitalsHardwareSummary")) byId("vitalsHardwareSummary").textContent = healthSummary(this.hardware?.summary, "components");
    if (byId("vitalsSoftwareSummary")) byId("vitalsSoftwareSummary").textContent = healthSummary(this.modules?.summary, "modules");
    const power = this.hardware?.power;
    if (byId("vitalsBatterySummary")) {
      const parts = [];
      const socPercent = Number(power?.socPercent);
      const voltage = Number(power?.voltage);
      if (Number.isFinite(socPercent) && socPercent >= 0) parts.push(`${Math.round(socPercent)}%`);
      if (Number.isFinite(voltage) && voltage >= 0) parts.push(`${voltage.toFixed(1)} V`);
      if (parts.length && power?.charging) parts.push(t("charging"));
      byId("vitalsBatterySummary").textContent = parts.join(" · ") || "--";
    }
    this.renderUpdatedAt();
  }

  renderUpdatedAt() {
    const latest = Math.max(
      Number(this.hardware?.updatedAtMs || 0),
      Number(this.modules?.updatedAtMs || 0),
      Number(this.providers?.updatedAtMs || 0),
    );
    const node = byId("vitalsUpdatedAt");
    if (!node) return;
    if (!latest) {
      node.textContent = "--";
      return;
    }
    // Sub-second precision below 10s: the readout visibly ticks, so it is
    // obvious at a glance whether telemetry is still arriving or frozen.
    const seconds = Math.max(0, (Date.now() - latest) / 1000);
    node.textContent = seconds < 10 ? t("{seconds}s", { seconds: seconds.toFixed(1) }) : formatAge(latest);
  }

  renderSources() {
    this.renderOverview();
    const root = byId("vitalsSourceStrip");
    clear(root);
    this.sources.forEach((source, key) => {
      const node = document.createElement("span");
      node.className = `vitals-source ${source.state || "connecting"}`;
      node.textContent = t(SOURCE_LABELS[key] || key);
      if (source.error) node.title = source.error;
      root?.appendChild(node);
    });
  }

  renderStage() {
    const status = byId("vitalsRenderMode");
    if (!status) return;
    if (this.sources.get("soma")?.state === "loading" || this.viewport?.modelLoad?.slow) {
      status.textContent = t("Still loading model…");
      return;
    }
    const parts = [t("{mode} model", { mode: t(this.renderMode) })];
    const warning = this.description?.urdfWarning;
    if (warning === "assets_missing") parts.push(t("URDF assets missing"));
    else if (warning === "unavailable") parts.push(t("URDF unavailable"));
    status.textContent = parts.join(" · ");
  }

  renderComponents() {
    const root = byId("vitalsComponentList");
    clear(root);
    const healthMap = this.componentHealthMap();
    const components = this.description?.components || [];
    if (!components.length) {
      const empty = document.createElement("div");
      empty.className = "vitals-empty";
      empty.textContent = t("Waiting for robot description");
      root?.appendChild(empty);
      return;
    }
    components.forEach((component) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "vitals-component-row";
      row.classList.toggle("active", component.id === this.selectedComponentId);
      row.style.setProperty("--component-depth", String(Math.max(0, component.id.split("/").length - 1)));
      // The compute node opens its telemetry modal instead of the inspector.
      const isComputeNode = component.localId === "compute_node" || component.type === "computer";
      if (isComputeNode) row.classList.add("vitals-component-row-action");
      row.title = isComputeNode ? t("Compute node telemetry from Vitals") : component.id;
      if (isComputeNode) row.setAttribute("aria-haspopup", "dialog");
      const iconRoot = document.createElement("span");
      iconRoot.className = "vitals-component-icon";
      iconRoot.appendChild(icon(componentIcon(component.type), 15));
      const copy = document.createElement("span");
      copy.className = "vitals-component-copy";
      const label = document.createElement("strong");
      const labelText = document.createElement("span");
      labelText.className = "vitals-component-label";
      labelText.textContent = t(component.label) || component.localId || component.id;
      label.appendChild(labelText);
      if (isComputeNode) {
        // The row opens a telemetry modal instead of the inspector: say so.
        const badge = document.createElement("span");
        badge.className = "vitals-component-badge";
        badge.textContent = t("Telemetry");
        label.appendChild(badge);
      }
      const type = document.createElement("span");
      type.textContent = t(component.type) || t("component");
      copy.append(label, type);
      const status = document.createElement("span");
      status.className = `vitals-status-dot ${safeHealth(healthMap.get(component.id))}`;
      status.title = t(safeHealth(healthMap.get(component.id)));
      const trailing = document.createElement("span");
      trailing.className = "vitals-component-trailing";
      if (isComputeNode) {
        // Expand icon marks the row as "opens a window". It sits left of the
        // status dot so the dot stays last and lines up with every other row.
        const expand = document.createElement("span");
        expand.className = "vitals-component-expand";
        expand.appendChild(icon(Maximize2, 13));
        trailing.appendChild(expand);
      }
      trailing.appendChild(status);
      row.append(iconRoot, copy, trailing);
      row.addEventListener("click", () => {
        if (isComputeNode && window.__robonixComputeNode) {
          window.__robonixComputeNode.open();
          return;
        }
        this.selectComponent(component.id);
      });
      root?.appendChild(row);
    });
  }

  detailRow(label, value) {
    const row = document.createElement("div");
    row.className = "vitals-detail-row";
    const key = document.createElement("span");
    key.textContent = label;
    const result = document.createElement("strong");
    result.textContent = value || "--";
    row.append(key, result);
    return row;
  }

  inspectorSection(title) {
    const section = document.createElement("section");
    section.className = "vitals-inspector-section";
    const heading = document.createElement("h4");
    heading.textContent = title;
    section.appendChild(heading);
    return section;
  }

  renderInspector() {
    const component = this.selectedComponent();
    const health = this.selectedHealth();
    const root = byId("vitalsInspectorBody");
    clear(root);
    if (byId("vitalsInspectorTitle")) byId("vitalsInspectorTitle").textContent = t(component?.label) || t("Robot");
    if (byId("vitalsInspectorPath")) byId("vitalsInspectorPath").textContent = component?.id || "body";
    setHealthLabel(byId("vitalsInspectorHealth"), health?.visualState || health?.health || "unknown");
    if (!component) {
      const empty = document.createElement("div");
      empty.className = "vitals-empty";
      empty.textContent = t("Waiting for component data");
      root?.appendChild(empty);
      return;
    }

    const identity = this.inspectorSection(t("Identity"));
    identity.append(
      this.detailRow(t("Type"), t(component.type)),
      this.detailRow(t("Parent"), component.parentId || t("root")),
      this.detailRow(t("Providers"), (component.providers || []).join(", ")),
      this.detailRow(t("URDF link"), component.urdfLink),
      this.detailRow(t("URDF joint"), component.urdfJoint),
    );
    root?.appendChild(identity);

    const status = this.inspectorSection(t("Status"));
    status.append(
      this.detailRow(t("Aggregate health"), t(health?.health || "unknown")),
      this.detailRow(t("Direct health"), t(health?.directHealth || "unknown")),
      this.detailRow(t("Readiness"), health?.visualState === "idle" ? t("idle") : health?.health === "ok" ? t("ready") : t("attention")),
      this.detailRow(t("Signals"), String(health?.signalCount || 0)),
      this.detailRow(t("Source"), health?.sourceComponentId || component.id),
    );
    if (health?.detail) status.appendChild(this.detailRow(t("Detail"), reportText(health.detail)));
    root?.appendChild(status);

    const signalSection = this.inspectorSection(t("Signals"));
    const signalKeys = new Set(health?.signalKeys || []);
    const signals = (this.hardware?.signals || []).filter((signal) => signalKeys.has(signal.key));
    if (!signals.length) {
      const empty = document.createElement("div");
      empty.className = "vitals-empty";
      empty.textContent = t("No direct health signals");
      signalSection.appendChild(empty);
    } else {
      signals.forEach((signal) => {
        const row = document.createElement("div");
        row.className = "vitals-signal-row";
        const dot = document.createElement("span");
        dot.className = `vitals-status-dot ${safeHealth(signal.visualState || signal.health)}`;
        const copy = document.createElement("span");
        copy.className = "vitals-signal-copy";
        const key = document.createElement("strong");
        key.textContent = signal.key;
        const detail = document.createElement("span");
        detail.textContent = reportText(signal.detail) || `${signal.observedValue} / ${signal.referenceValue}`;
        copy.append(key, detail);
        row.append(dot, copy);
        signalSection.appendChild(row);
      });
    }
    root?.appendChild(signalSection);
  }

  renderSoftware() {
    const root = byId("vitalsSoftwareList");
    clear(root);
    const modules = this.modules?.modules || [];
    const providers = this.providers?.providers || [];
    const isModules = this.softwareMode === "modules";
    const rows = isModules ? modules : providers;
    const summary = isModules ? this.modules?.summary : this.providers?.summary;
    if (byId("vitalsSoftwareDetail")) {
      byId("vitalsSoftwareDetail").textContent = healthSummary(summary, isModules ? "modules" : "providers");
    }
    const headings = isModules
      ? [t("Module"), t("Health"), t("State / reason"), t("Source"), "TTL"]
      : [t("Provider"), t("Health"), t("State"), t("Namespace"), t("Capabilities")];
    const head = document.createElement("div");
    head.className = "vitals-software-head";
    headings.forEach((heading) => {
      const cell = document.createElement("span");
      cell.textContent = heading;
      head.appendChild(cell);
    });
    root?.appendChild(head);

    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "vitals-empty";
      empty.style.padding = "14px 12px";
      empty.textContent = isModules ? t("No module health reports") : t("No Atlas providers");
      root?.appendChild(empty);
      return;
    }
    rows.forEach((item) => {
      const row = document.createElement("div");
      row.className = "vitals-software-row";
      const nameCell = document.createElement("span");
      nameCell.className = "vitals-software-name";
      const name = document.createElement("strong");
      name.textContent = isModules ? item.moduleId || item.moduleKey : item.id;
      nameCell.appendChild(name);
      if (!isModules) {
        const info = document.createElement("button");
        info.type = "button";
        info.className = "vitals-info-button";
        info.textContent = "i";
        info.setAttribute("aria-label", t("Provider details"));
        info.setAttribute("aria-expanded", "false");
        info.addEventListener("click", (event) => {
          event.stopPropagation();
          toggleProviderCard(info, item);
        });
        nameCell.appendChild(info);
      }
      const health = document.createElement("span");
      health.className = "vitals-software-state";
      const dot = document.createElement("span");
      dot.className = `vitals-status-dot ${safeHealth(item.health)}`;
      const healthText = document.createElement("span");
      healthText.textContent = t(safeHealth(item.health));
      health.append(dot, healthText);
      const caps = item.capabilities || [];
      const namespaceMismatch = caps.some((cap) => cap.namespaceMismatch);
      const state = document.createElement("span");
      state.textContent = isModules
        ? [t(item.state), t(item.reasonCode)].filter(Boolean).join(" · ")
        : [t(item.state || "unknown"), namespaceMismatch ? t("namespace mismatch") : ""]
            .filter(Boolean)
            .join(" · ");
      state.title = isModules ? item.detail || state.textContent : item.stateDetail || state.textContent;
      const source = document.createElement("span");
      source.textContent = isModules ? t(item.source) || item.providerId || "--" : item.namespace || "--";
      source.title = source.textContent;
      const llmCaps = caps.filter((cap) => cap.llmCallable).length;
      const tail = document.createElement("span");
      tail.textContent = isModules
        ? `${item.ttlMs || 0} ms`
        : `${caps.length}${llmCaps ? ` (${llmCaps} ${t("LLM")})` : ""}`;
      row.append(nameCell, health, state, source, tail);
      root?.appendChild(row);
    });
  }
}

const root = byId("vitalsRoot");
if (root) {
  const dashboard = new VitalsDashboard(root);
  window.__robonixVitalsDebug = {
    canvasStats: () => dashboard.viewport?.canvasStats() || null,
    componentVisualStats: (componentId) => dashboard.viewport?.componentVisualStats(componentId) || null,
    selectionStats: () => dashboard.viewport?.selectionStats() || null,
    state: () => ({
      active: dashboard.active,
      robotId: dashboard.description?.id || "",
      components: dashboard.description?.components?.length || 0,
      hardwareSignals: dashboard.hardware?.signals?.length || 0,
      modules: dashboard.modules?.modules?.length || 0,
      providers: dashboard.providers?.providers?.length || 0,
      alerts: dashboard.alerts?.length || 0,
      selectedComponentId: dashboard.selectedComponentId,
      renderMode: dashboard.renderMode,
      proceduralKind: dashboard.viewport?.proceduralKind || "",
      modelStats: { ...(dashboard.viewport?.modelStats || {}) },
    }),
  };
}
