import { $, t } from "../core/dom.js";
import { state } from "../core/state.js";

let studioDiscoveredServices = [];
let activeStudioService = null;
let studioScanController = null;
let studioPollTimer;
let studioFrameTimer;
let studioFrameFailTimer;
let studioVideoPeer = null;
let studioVideoAbort = null;
let studioVideoSession = null;
let studioDesktopClient = null;

function studioRouteIdentity(service) {
  return JSON.stringify([studioLinkDirectory?.deployment_id || state.settings.gatewayUrl, service.id]);
}

function studioRoutePreference(service) {
  try {
    const saved = JSON.parse(localStorage.getItem("robonix.studio.routes.v1") || "{}");
    const preference = saved[studioRouteIdentity(service)];
    return { mode: preference?.mode === "direct" ? "direct" : "proxy" };
  } catch (_) { return { mode: "proxy" }; }
}

function studioDirectUrl(service) {
  const value = service.direct_url;
  if (!value) return "";
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return "";
    return url.href;
  } catch (_) { return ""; }
}

function studioRouteControls(service) {
  const settings = $("studioRouteSettings");
  const visible = Boolean(service?.panel_url && (!service.kind || service.kind === "http"));
  settings.hidden = !visible;
  if (!visible) return;
  const preference = studioRoutePreference(service);
  const direct = studioDirectUrl(service);
  const address = $("studioDirectAddress");
  address.textContent = direct || t("Gateway did not publish a direct URL.");
  address.hidden = !direct;
  if (direct) address.href = direct;
  else address.removeAttribute("href");
  $("studioRouteMode").querySelector('[value="direct"]').disabled = !direct;
  if (settings.open) return;
  $("studioRouteMode").value = preference.mode;
  $("studioRouteStatus").textContent = "";
}

function studioStopMedia() {
  studioVideoAbort?.abort();
  studioVideoAbort = null;
  const peer = studioVideoPeer;
  studioVideoPeer = null;
  peer?.close();
  const video = $("studioWebRtcVideo");
  video?.srcObject?.getTracks().forEach(track => track.stop());
  if (video) video.srcObject = null;
  if (studioVideoSession) {
    fetch(studioVideoSession, { method: "DELETE", keepalive: true }).catch(() => {});
    studioVideoSession = null;
  }
  const desktop = studioDesktopClient;
  studioDesktopClient = null;
  desktop?.disconnect();
  for (const id of ["studioWebRtcVideo", "studioVideoStatus", "studioVncView"]) $(id)?.remove();
}

function clearStudioFrameLoad() {
  clearTimeout(studioFrameTimer);
  clearTimeout(studioFrameFailTimer);
  $("studioLoadingScrim").hidden = true;
}

function resetStudioFrame() {
  const frame = $("studioFrame");
  delete frame.dataset.studioFrameUrl;
  delete frame.dataset.studioLinkVersion;
  frame.onload = frame.onerror = null;
  clearStudioFrameLoad();
  if (frame.getAttribute("src") !== "about:blank") frame.src = "about:blank";
}

function navigateStudioFrame(url, version, onFail) {
  const frame = $("studioFrame");
  // Keep the requested URL as the navigation key. The browser normalizes src.
  if (frame.dataset.studioFrameUrl === url && frame.dataset.studioLinkVersion === version) return;
  frame.dataset.studioFrameUrl = url;
  frame.dataset.studioLinkVersion = version;
  clearTimeout(studioFrameTimer);
  clearTimeout(studioFrameFailTimer);
  frame.onload = () => {
    clearStudioFrameLoad();
    $("studioLinkNotice").hidden = true;
    syncStudioFrameLang();
  };
  frame.onerror = clearStudioFrameLoad;
  $("studioLoadingScrim").hidden = false;
  studioFrameTimer = setTimeout(() => { $("studioLoadingScrim").hidden = true; }, 1500);
  // Cross-origin error pages also fire load, so this timer only reminds the
  // operator when nothing rendered at all; it never switches routes.
  if (onFail && url !== "about:blank") studioFrameFailTimer = setTimeout(onFail, 8000);
  frame.src = url;
}

function studioTeardownView() {
  studioStopMedia();
  resetStudioFrame();
  $("studioRouteSettings").hidden = true;
  $("studioLinkNotice").hidden = true;
  document.querySelector(".studio-hub-launch-card")?.setAttribute("hidden", "");
}

function stopStudio() {
  clearInterval(studioPollTimer);
  $("studioLinksDialog").close();
  studioScanController?.abort();
  studioScanController = null;
  studioTeardownView();
}

function getStudioHost() {
  return state.settings.robotHost || window.location.hostname || "127.0.0.1";
}

function studioServiceKey(service) {
  return service.id ?? service.port;
}

function getStudioServiceUrl(key, isExternal = false) {
  const s = studioDiscoveredServices.find((item) => studioServiceKey(item) === key);
  if (state.settings.gatewayUrl && s?.source === "manual" && s.panel_root && !s.panel_url) {
    return "/api/gateway/v1/open-panel/" + s.id.split("/").map(encodeURIComponent).join("/");
  }
  if (state.settings.gatewayUrl && s?.source === "manual" && studioDirectUrl(s)) {
    return studioDirectUrl(s);
  }
  if (state.settings.gatewayUrl && s?.id && !s.panel_url) {
    return isExternal ? studioDirectUrl(s) : "about:blank";
  }
  if (state.settings.gatewayUrl && s?.panel_url) {
    const preference = studioRoutePreference(s);
    const direct = studioDirectUrl(s);
    if (isExternal) {
      return preference.mode === "direct" && direct ? direct : s.panel_url;
    }
    if (preference.mode === "direct") return direct || "about:blank";
    return s.panel_url;
  }
  const host = getStudioHost();
  if (s) {
    if (isExternal && s.port === 4880) return studioDirectUrl(s);
    if (s.url && s.url.startsWith("/")) {
      return s.url;
    }
    const path = isExternal ? (s.external_path || s.path || "/") : (s.path || "/");
    return `http://${host}:${s.port}${path}`;
  }
  return "";
}

function studioServiceIconSvg(service) {
  if (service?.kind === "desktop") {
    return '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>';
  }
  if (service?.kind === "video") {
    return '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>';
  }
  return '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18"/><path d="M9 21V9"/></svg>';
}

// Tabs are built entirely from the discovery scan. There are no shipped
// default tabs: an empty result clears the strip and the empty state carries
// the message, rather than showing a fixed list of services that may not exist.
export function renderStudioTabs() {
  const nav = document.getElementById("studioServicesNav");
  const extBtn = document.getElementById("studioExternalBtn");
  const hasServices = studioDiscoveredServices.length > 0;
  if (extBtn) extBtn.hidden = !hasServices;
  if (!nav) return;

  const signature = JSON.stringify([document.documentElement.lang, studioDiscoveredServices.map(service =>
    [studioServiceKey(service), service.name, service.title, service.port, service.kind, service.status])]);
  if (nav.dataset.signature === signature) return;
  nav.dataset.signature = signature;
  nav.innerHTML = "";
  if (!hasServices) return;

  studioDiscoveredServices.forEach((s) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `studio-service-tab${studioServiceKey(s) === activeStudioService ? " active" : ""}`;
    btn.dataset.studioService = String(studioServiceKey(s));
    // Localized here rather than via data-i18n-title: the label is composed
    // from a discovered name and a port, so there is no fixed dictionary key.
    // handleI18nChange() re-renders these tabs on every language switch.
    btn.title = s.port ? `${t(s.name || s.title || "")} (Port ${s.port})` : t(s.name || s.title || "");
    if (s.status === "unconfirmed") btn.title += " · " + t("Status unconfirmed");
    if (s.status === "unavailable") btn.title += " · " + t("Target unavailable");

    const iconSpan = document.createElement("span");
    iconSpan.className = "tab-icon";
    iconSpan.innerHTML = studioServiceIconSvg(s);

    const titleSpan = document.createElement("span");
    titleSpan.className = "tab-title";
    titleSpan.setAttribute("data-i18n", s.name);
    titleSpan.textContent = t(s.name);

    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", studioServiceKey(s) === activeStudioService ? "true" : "false");
    btn.setAttribute("aria-controls", "studioViewport");
    btn.append(iconSpan, titleSpan);
    if (s.port) {
      const portSpan = document.createElement("span");
      portSpan.className = "tab-port";
      portSpan.textContent = String(s.port);
      btn.append(portSpan);
    }
    nav.appendChild(btn);
  });
}

function renderStudioEmptyState(show) {
  const vp = document.getElementById("studioViewport");
  const frame = document.getElementById("studioFrame");
  if (!vp) return;

  let emptyEl = $("studioEmptyState");
  if (show) {
    if (frame) frame.style.display = "none";
    if (!emptyEl) {
      emptyEl = document.createElement("div");
      emptyEl.id = "studioEmptyState";
      emptyEl.className = "studio-empty-state";
      emptyEl.innerHTML = `
        <div class="studio-empty-icon" aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9" />
            <path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5" />
            <circle cx="12" cy="12" r="2" />
            <path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5" />
            <path d="M19.1 4.9C23 8.8 23 15.1 19.1 19" />
          </svg>
        </div>
        <h3></h3>
        <p class="studio-empty-desc"><span data-i18n="Robot Host">${t("Robot Host")}</span>: <code class="studio-empty-host"></code></p>
        <button type="button" class="studio-empty-scan-btn" id="studioEmptyScanBtn">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4.9 19.1C1 15.2 1 8.8 4.9 4.9"/><path d="M7.8 16.2c-2.3-2.3-2.3-6.1 0-8.5"/><circle cx="12" cy="12" r="2"/><path d="M16.2 7.8c2.3 2.3 2.3 6.1 0 8.5"/><path d="M19.1 4.9C23 8.8 23 15.1 19.1 19"/></svg>
          <span></span>
        </button>
      `;
      vp.appendChild(emptyEl);
      $("studioEmptyScanBtn").addEventListener("click", () => {
        if (studioLinkDirectory?.can_manage && !studioDirectoryOffline) openStudioLinkManager();
        else scanStudioServices(true);
      });
    }
    const gateway = Boolean(state.settings.gatewayUrl);
    const title = !gateway ? "No Web services detected on this robot" : studioDirectoryOffline
      ? "Tool directory disconnected" : "No tools available in this Studio";
    const action = !gateway ? "Retry Scan" : studioDirectoryOffline ? "Retry connection"
      : studioLinkDirectory?.can_manage ? "Add tool" : "Refresh directory";
    for (const [element, key] of [[emptyEl.querySelector("h3"), title], [emptyEl.querySelector("button span"), action]]) {
      element.dataset.i18n = key;
      element.textContent = t(key);
    }
    emptyEl.querySelector(".studio-empty-desc").hidden = gateway;
    emptyEl.querySelector(".studio-empty-host").textContent = gateway ? "" : getStudioHost();
  } else {
    emptyEl?.remove();
  }
}

let studioLinkDirectory = null;
let studioDirectoryOffline = false;
let studioLinkEdit = null;
let studioLinkSaving = false;
let studioLinkCreate = null;
let studioLinkListRevision = "";

function studioLinkId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function studioUpdateLinkFields() {
  const proxy = $("studioLinkMode").value === "proxy";
  $("studioLinkUrlField").hidden = proxy;
  $("studioLinkUrl").disabled = proxy;
  $("studioLinkTargetField").hidden = !proxy;
  $("studioLinkTarget").disabled = !proxy;
  $("studioLinkTarget").required = proxy;
}

function studioEditLink(link = null) {
  studioLinkEdit = link;
  studioLinkCreate = null;
  $("studioLinkForm").reset();
  $("studioLinkFormTitle").textContent = t(link ? "Edit link" : "Add link");
  $("studioLinkTitle").value = link?.title || "";
  $("studioLinkMode").value = link?.target_url ? "proxy" : "direct";
  $("studioLinkUrl").value = link?.direct_url || "";
  $("studioLinkTarget").value = link?.target_url || "";
  $("studioLinkCancel").hidden = !link;
  studioUpdateLinkFields();
  if (link) $("studioLinkTitle").focus();
}

function studioRenderLinkManager() {
  $("studioManageLinksBtn").hidden = studioDirectoryOffline || !studioLinkDirectory?.can_manage;
  if (!$("studioLinksDialog").open) return;
  if (studioDirectoryOffline || !studioLinkDirectory?.can_manage) {
    $("studioLinksDialog").close();
    return;
  }
  const revision = JSON.stringify([studioLinkDirectory.deployment_id, studioLinkDirectory.links]);
  if (revision === studioLinkListRevision) return;
  studioLinkListRevision = revision;
  const list = $("studioLinksList");
  list.replaceChildren();
  for (const link of studioLinkDirectory.links) {
    const row = document.createElement("li");
    const description = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = link.title;
    const stateText = document.createElement("small");
    const source = { manual: "Added in Studio", package: "Package", deployment: "Deployment" }[link.source];
    const status = { disabled: "Disabled", unavailable: "Target unavailable", unconfirmed: "Status unconfirmed" }[link.status];
    stateText.textContent = [source, status].filter(Boolean).map(t).join(" · ");
    description.append(name, stateText);
    const actions = document.createElement("div");
    for (const action of link.actions || []) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "studio-action-btn";
      button.textContent = t({ edit: "Edit", delete: "Remove link", disable: "Disable", enable: "Restore" }[action] || action);
      button.addEventListener("click", () => {
        if (action === "edit") studioEditLink(link);
        else if (action !== "delete" || window.confirm(t("Remove this link from every Client?"))) {
          studioWriteLink(action === "delete" ? "DELETE" : "PATCH", link,
            action === "delete" ? undefined : { enabled: action === "enable" });
        }
      });
      actions.append(button);
    }
    row.append(description, actions);
    list.append(row);
  }
}

async function studioWriteLink(method, link, body) {
  if (studioLinkSaving || studioDirectoryOffline || !studioLinkDirectory?.can_manage) return;
  studioLinkSaving = true;
  const form = $("studioLinkForm");
  const submit = form.querySelector('[type="submit"]');
  submit.disabled = true;
  const status = $("studioLinksFeedback");
  status.textContent = "";
  const headers = { "X-Robonix-Deployment-ID": studioLinkDirectory.deployment_id };
  const path = link ? "/" + link.id.split("/").map(encodeURIComponent).join("/") : "";
  if (link) headers["If-Match"] = '"' + link.version + '"';
  if (body) headers["Content-Type"] = "application/json";
  const json = body ? JSON.stringify(body) : undefined;
  if (method === "POST") {
    if (studioLinkCreate?.json !== json) studioLinkCreate = { json, id: studioLinkId() };
    headers["Idempotency-Key"] = studioLinkCreate.id;
  }
  try {
    const response = await fetch("/api/gateway/v1/links" + path, { method, headers, body: json });
    if (!response.ok) {
      const error = await response.json().catch(() => null);
      const detail = error?.detail;
      const message = Array.isArray(detail)
        ? detail.map(item => item?.msg).filter(msg => typeof msg === "string" && msg.trim()).join(" · ")
        : typeof detail === "string" ? detail : "";
      throw new Error(message || t("Could not save the link."));
    }
    if (method === "POST" || studioLinkEdit?.id === link?.id) studioEditLink();
    await scanStudioServices(true);
  } catch (error) {
    status.textContent = error.message;
    await scanStudioServices(true);
  } finally {
    studioLinkSaving = false;
    submit.disabled = false;
  }
}

function openStudioLinkManager() {
  studioLinkListRevision = "";
  $("studioLinkMode").querySelector('[value="proxy"]').disabled = false;
  $("studioLinksFeedback").textContent = "";
  studioEditLink();
  $("studioLinksDialog").showModal();
  studioRenderLinkManager();
}

function bindStudioLinkManager() {
  const dialog = $("studioLinksDialog");
  $("studioManageLinksBtn").addEventListener("click", openStudioLinkManager);
  $("studioLinksClose").addEventListener("click", () => dialog.close());
  $("studioLinkCancel").addEventListener("click", () => studioEditLink());
  $("studioLinkMode").addEventListener("change", studioUpdateLinkFields);
  $("studioLinkForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const title = $("studioLinkTitle").value.trim();
    const link = $("studioLinkMode").value === "proxy"
      ? { title, target_url: $("studioLinkTarget").value.trim() }
      : { title, url: $("studioLinkUrl").value.trim() };
    if (studioLinkEdit) studioWriteLink("PATCH", studioLinkEdit, { link });
    else studioWriteLink("POST", null, link);
  });
}

async function scanStudioServices(force = false) {
  if (state.activePage !== "studio" || document.hidden || (studioScanController && !force)) return;
  studioScanController?.abort();
  const controller = new AbortController();
  studioScanController = controller;
  const scanTimeout = setTimeout(() => controller.abort(), 8000);

  try {
    const host = getStudioHost();
    const gateway = state.settings.gatewayUrl;
    const res = await fetch(gateway ? "/api/gateway/v1/links" : "/api/studio/services?robot_host=" + encodeURIComponent(host), {
      signal: controller.signal,
    });
    if (res.ok) {
      const data = await res.json();
      if (studioScanController !== controller) return;
      if (studioLinkDirectory?.deployment_id && studioLinkDirectory.deployment_id !== data.deployment_id) {
        $("studioLinksDialog").close();
        studioTeardownView();
        activeStudioService = null;
      }
      studioLinkDirectory = gateway ? data : null;
      studioDirectoryOffline = false;
      studioRenderLinkManager();
      studioDiscoveredServices = gateway
        ? data.links.filter((link) => link.enabled !== false).map((link) => ({ ...link, name: link.title }))
        : Array.isArray(data.services) ? data.services : [];
      $("studioGatewayStatus").textContent = "";
    } else {
      if (gateway) throw new Error("Gateway unavailable");
      console.warn("Studio service scan returned status:", res.status);
    }
  } catch (error) {
    if (studioScanController !== controller) return;
    if (state.settings.gatewayUrl) {
      $("studioGatewayStatus").textContent = t("Gateway unavailable");
      studioDirectoryOffline = true;
      studioRenderLinkManager();
    }
    if (error.name !== "AbortError") console.warn("Studio service scan failed:", error);
  } finally {
    clearTimeout(scanTimeout);
  }
  if (studioScanController !== controller) return;
  studioScanController = null;

  if (!studioDiscoveredServices.length) {
    studioTeardownView();
    activeStudioService = null;
    renderStudioTabs();
    renderStudioEmptyState(true);
    return;
  }

  renderStudioEmptyState(false);

  const selected = studioDiscoveredServices.find((service) => studioServiceKey(service) === activeStudioService);
  renderStudioTabs();
  switchStudioService(studioServiceKey(selected ?? studioDiscoveredServices[0]));
}

function switchStudioService(key) {
  if (activeStudioService !== key) {
    studioTeardownView();
    $("studioRouteSettings").open = false;
  }
  activeStudioService = key;

  // Update tabs active state
  document.querySelectorAll(".studio-service-tab").forEach((tab) => {
    const selected = tab.dataset.studioService === String(key);
    tab.classList.toggle("active", selected);
    tab.setAttribute("aria-selected", String(selected));
  });

  const vp = document.getElementById("studioViewport");
  const frame = document.getElementById("studioFrame");
  const currentService = studioDiscoveredServices.find((item) => studioServiceKey(item) === key);
  if (!currentService) return;
  studioRouteControls(currentService);
  const notice = $("studioLinkNotice");
  // Repeated directory polls should not dismiss a pending recovery prompt.
  if (!notice.hidden && currentService.status !== "unavailable"
      && frame.dataset.studioFrameUrl === studioDirectUrl(currentService)
      && frame.dataset.studioLinkVersion === String(currentService.version ?? "")
      && studioRoutePreference(currentService).mode === "direct") return;
  notice.hidden = true;
  $("studioLinkSwitchProxy")?.setAttribute("hidden", "");
  const consoleCard = vp.querySelector(".studio-hub-launch-card");
  if (consoleCard) consoleCard.hidden = true;
  const directUrl = currentService.source === "manual" ? studioDirectUrl(currentService) : "";
  const sameStudioPage = directUrl && new URL(directUrl).origin === window.location.origin
    && new URL(directUrl).pathname === window.location.pathname
    && new URL(directUrl).hash === "#studio";
  if (sameStudioPage || currentService.status === "unavailable") {
    const direct = currentService.status === "unavailable" || sameStudioPage ? "" : directUrl;
    studioTeardownView();
    if (frame) frame.style.display = "none";
    $("studioLinkNoticeText").textContent = sameStudioPage
      ? t("This link points back to the current Studio page.")
      : direct ? currentService.title : t("Target unavailable");
    const open = $("studioLinkNoticeOpen");
    open.hidden = !direct;
    if (direct) open.href = direct;
    else open.removeAttribute("href");
    $("studioLinkSwitchProxy")?.setAttribute("hidden", "");
    notice.hidden = false;
    return;
  }
  const serviceUrl = currentService?.kind === "video" ? currentService.media_url
    : currentService?.kind === "desktop" ? currentService.desktop_url : null;
  const liveView = document.getElementById(currentService?.kind === "desktop" ? "studioVncView" : "studioWebRtcVideo");
  const liveConnection = currentService?.kind === "desktop" ? studioDesktopClient : studioVideoPeer;
  // The Studio rescan returns the same service every few seconds. Keep its
  // live connection; only another service or address reconnects.
  if (serviceUrl && liveConnection && liveView?.dataset.url === serviceUrl) {
    if (frame) frame.style.display = "none";
    return;
  }

  studioStopMedia();
  if (serviceUrl && frame.dataset.studioFrameUrl) {
    resetStudioFrame();
  }

  if (currentService?.kind === "video" && currentService.media_url) {
    if (frame) frame.style.display = "none";
    const videoEl = document.createElement("video");
    videoEl.id = "studioWebRtcVideo";
    videoEl.className = "studio-webrtc-video";
    videoEl.autoplay = true;
    videoEl.playsInline = true;
    videoEl.controls = true;
    videoEl.setAttribute("aria-label", currentService.title || currentService.name || "Live video");
    videoEl.dataset.url = currentService.media_url;
    const status = document.createElement("p");
    status.id = "studioVideoStatus";
    status.className = "studio-video-status";
    status.setAttribute("role", "status");
    status.textContent = t("Connecting to video");
    const viewport = document.getElementById("studioViewport");
    viewport?.append(videoEl, status);
    startStudioWhep(videoEl, status, currentService.media_url);
    return;
  }

  if (currentService?.kind === "desktop" && currentService.desktop_url) {
    if (frame) frame.style.display = "none";
    const viewport = document.getElementById("studioViewport");
    const host = document.createElement("div");
    host.id = "studioVncView";
    host.className = "studio-vnc-view";
    host.dataset.url = currentService.desktop_url;
    const canvas = document.createElement("div");
    canvas.className = "studio-vnc-canvas";
    const status = document.createElement("p");
    status.id = "studioVncStatus";
    status.className = "studio-video-status";
    status.setAttribute("role", "status");
    status.textContent = t("Connecting to desktop");
    host.append(canvas, status);
    viewport?.appendChild(host);
    import("/static/novnc.bundle.js").then(() => {
      if (!host.isConnected || state.activePage !== "studio") return;
      if (!window.RobonixRFB) throw new Error("Desktop viewer unavailable");
      studioDesktopClient = new window.RobonixRFB(canvas, currentService.desktop_url, {
        credentials: {}, shared: true,
      });
      const client = studioDesktopClient;
      client.scaleViewport = true;
      client.resizeSession = true;
      let authenticationFailed = false;
      const form = document.createElement("form");
      form.className = "studio-vnc-auth";
      form.autocomplete = "off";
      form.hidden = true;
      const password = document.createElement("input");
      password.type = "password";
      password.required = true;
      password.setAttribute("aria-label", t("VNC password"));
      const connect = document.createElement("button");
      connect.type = "submit";
      connect.className = "studio-action-btn";
      connect.textContent = t("Connect");
      form.append(password, connect);
      host.append(form);
      form.addEventListener("submit", event => {
        event.preventDefault();
        if (studioDesktopClient !== client) return;
        const credentials = { password: password.value };
        password.value = "";
        form.hidden = true;
        status.textContent = t("Connecting to desktop");
        client.sendCredentials(credentials);
      });
      client.addEventListener("connect", () => {
        authenticationFailed = false;
        form.hidden = true;
        status.textContent = "";
      });
      client.addEventListener("securityfailure", () => {
        authenticationFailed = true;
        status.textContent = t("VNC authentication failed");
      });
      client.addEventListener("disconnect", () => {
        form.remove();
        if (!authenticationFailed) status.textContent = t("Desktop connection closed");
        // A kept view is never rebuilt, so drop the reference to reconnect.
        if (studioDesktopClient === client) studioDesktopClient = null;
      });
      client.addEventListener("credentialsrequired", () => {
        if (studioDesktopClient !== client) return;
        status.textContent = t("VNC password required");
        form.hidden = false;
        password.focus();
      });
    }).catch((error) => {
      status.textContent = t("Desktop connection unavailable");
      console.warn("Studio VNC connection failed:", error);
    });
    return;
  }

  // The standalone Console sends X-Frame-Options: DENY.
  if (currentService?.port === 4880) {
    resetStudioFrame();
    frame.style.display = "none";
    const card = consoleCard ?? createConsoleCard(vp);
    card.hidden = false;
    return;
  }

  frame.style.display = "";
  renderStudioPanel(currentService, frame);
}

function createConsoleCard(vp) {
  const hubCard = document.createElement("div");
  hubCard.className = "studio-hub-launch-card studio-empty-state";
  hubCard.innerHTML = `
    <div class="studio-empty-icon" aria-hidden="true">
      <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="9" />
        <path d="M3.6 9h16.8" />
        <path d="M3.6 15h16.8" />
        <path d="M12 3a14 14 0 0 0 0 18" />
        <path d="M12 3a14 14 0 0 1 0 18" />
      </svg>
    </div>
    <h3>Robonix Console</h3>
    <p class="studio-empty-desc" data-i18n="Robonix Console runs with strict origin isolation. Click below to launch in a dedicated tab.">${t("Robonix Console runs with strict origin isolation. Click below to launch in a dedicated tab.")}</p>
    <p class="studio-empty-desc" data-i18n="If the Console binds to the robot's loopback address, it is only reachable from the robot itself.">${t("If the Console binds to the robot's loopback address, it is only reachable from the robot itself.")}</p>
    <button type="button" class="studio-empty-scan-btn" id="studioOpenHubDirect">
      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>
      <span data-i18n="Open in External Tab">${t("Open in External Tab")}</span>
    </button>
  `;
  vp.appendChild(hubCard);
  hubCard.querySelector("#studioOpenHubDirect")?.addEventListener("click", () => {
    const url = getStudioServiceUrl(activeStudioService, true);
    if (url) window.open(url, "_blank", "noopener");
  });
  return hubCard;
}

function renderStudioPanel(service, frame) {
  const preference = studioRoutePreference(service);
  const direct = studioDirectUrl(service);
  if (service.panel_url && preference.mode === "direct" && !direct) {
    $("studioRouteStatus").textContent = t("Gateway did not publish a direct URL.");
  }
  const directMode = Boolean(service.panel_url) && preference.mode === "direct" && Boolean(direct);
  navigateStudioFrame(getStudioServiceUrl(studioServiceKey(service)), String(service.version ?? ""),
    directMode ? () => showStudioDirectFailure(service) : null);
}

function showStudioDirectFailure(service) {
  const notice = $("studioLinkNotice");
  $("studioLinkNoticeText").textContent = t("Direct connection failed to load. Switch to proxy?");
  const open = $("studioLinkNoticeOpen");
  const direct = studioDirectUrl(service);
  open.hidden = !direct;
  if (direct) open.href = direct;
  else open.removeAttribute("href");
  let swap = $("studioLinkSwitchProxy");
  if (!swap) {
    swap = document.createElement("button");
    swap.type = "button";
    swap.id = "studioLinkSwitchProxy";
    swap.className = "studio-action-btn";
    notice.appendChild(swap);
  }
  swap.onclick = () => {
    try {
      const saved = JSON.parse(localStorage.getItem("robonix.studio.routes.v1") || "{}");
      saved[studioRouteIdentity(service)] = { mode: "proxy" };
      localStorage.setItem("robonix.studio.routes.v1",
        JSON.stringify(Object.fromEntries(Object.entries(saved).slice(-100))));
    } catch (_) {}
    switchStudioService(studioServiceKey(service));
  };
  swap.textContent = t("Switch to proxy");
  swap.hidden = false;
  notice.hidden = false;
}

async function startStudioWhep(video, status, mediaUrl) {
  const peer = new RTCPeerConnection({ iceServers: [] });
  studioVideoPeer = peer;
  const controller = studioVideoAbort = new AbortController();
  peer.addTransceiver("video", { direction: "recvonly" });
  peer.ontrack = (event) => {
    if (studioVideoPeer !== peer) return;
    video.srcObject = event.streams[0] || new MediaStream([event.track]);
    status.textContent = "";
  };
  // A kept connection is never rebuilt, so a dead one drops its reference
  // and the next rescan reconnects.
  peer.addEventListener("connectionstatechange", () => {
    if (["disconnected", "failed"].includes(peer.connectionState)) {
      peer.close();
      if (studioVideoPeer === peer) studioVideoPeer = null;
    }
  });
  try {
    await peer.setLocalDescription(await peer.createOffer());
    await new Promise((resolve, reject) => {
      const finish = (error) => {
        clearTimeout(timer);
        peer.removeEventListener("icegatheringstatechange", check);
        controller.signal.removeEventListener("abort", abort);
        error ? reject(error) : resolve();
      };
      const check = () => { if (peer.iceGatheringState === "complete") finish(); };
      const abort = () => finish(new DOMException("Aborted", "AbortError"));
      const timer = setTimeout(() => finish(new Error("ICE gathering timed out")), 5000);
      peer.addEventListener("icegatheringstatechange", check);
      controller.signal.addEventListener("abort", abort, { once: true });
      if (controller.signal.aborted) abort();
      else check();
    });
    const response = await fetch(mediaUrl, {
      method: "POST",
      headers: { "content-type": "application/sdp", accept: "application/sdp" },
      body: peer.localDescription.sdp,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error("Video gateway unavailable");
    const location = response.headers.get("location");
    if (location) {
      const session = new URL(location, new URL(mediaUrl, window.location.href));
      if (session.origin === new URL(mediaUrl, window.location.href).origin) {
        if (studioVideoPeer === peer) studioVideoSession = session.href;
        else fetch(session.href, { method: "DELETE", keepalive: true }).catch(() => {});
      }
    }
    const answer = await response.text();
    if (studioVideoPeer !== peer) return;
    await peer.setRemoteDescription({ type: "answer", sdp: answer });
  } catch (error) {
    if (studioVideoPeer !== peer) return;
    peer.close();
    studioVideoPeer = null;
    status.textContent = t("Video playback unavailable");
    console.warn("Studio video connection failed:", error);
  }
}

export function syncStudioFrameLang() {
  const frame = document.getElementById("studioFrame");
  if (!frame || !frame.contentWindow) return;
  try {
    const curLang = (localStorage.getItem("robonix.lang") || "zh").startsWith("zh") ? "zh" : "en";
    const curTheme = window.RobonixTheme?.theme?.() || document.documentElement.getAttribute("data-theme") || "dark";
    frame.contentWindow.postMessage({ sceneLang: curLang, sceneTheme: curTheme }, "*");
  } catch (_) {}
}

export function bindStudioControls() {
  bindStudioLinkManager();
  window.addEventListener("robonix:page", syncStudioActivity);
  window.addEventListener("robonix:theme", syncStudioFrameLang);
  document.addEventListener("visibilitychange", () => {
    if (state.activePage === "studio") syncStudioActivity();
  });
  const nav = document.getElementById("studioServicesNav");
  if (nav && !nav.dataset.bound) {
    nav.dataset.bound = "1";
    nav.addEventListener("click", (e) => {
      const tab = e.target.closest(".studio-service-tab");
      if (tab?.dataset.studioService) {
        const key = tab.dataset.studioService;
        switchStudioService(/^\d+$/.test(key) ? Number(key) : key);
      }
    });
  }

  $("studioRouteForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const service = studioDiscoveredServices.find((item) => studioServiceKey(item) === activeStudioService);
    if (!service) return;
    const preference = { mode: $("studioRouteMode").value };
    if (preference.mode === "direct" && !studioDirectUrl(service)) {
      $("studioRouteStatus").textContent = t("Gateway did not publish a direct URL.");
      return;
    }
    try {
      const saved = JSON.parse(localStorage.getItem("robonix.studio.routes.v1") || "{}");
      saved[studioRouteIdentity(service)] = preference;
      localStorage.setItem("robonix.studio.routes.v1", JSON.stringify(Object.fromEntries(Object.entries(saved).slice(-100))));
      $("studioRouteSettings").open = false;
      switchStudioService(activeStudioService);
    } catch (error) { $("studioRouteStatus").textContent = error.message; }
  });

  const extBtn = document.getElementById("studioExternalBtn");
  if (extBtn && !extBtn.dataset.bound) {
    extBtn.dataset.bound = "1";
    extBtn.addEventListener("click", () => {
      if (!activeStudioService) return;
      const extUrl = getStudioServiceUrl(activeStudioService, true);
      if (extUrl) {
        window.open(extUrl, "_blank", "noopener");
      }
    });
  }

  const fsBtn = document.getElementById("studioFullscreenBtn");
  if (fsBtn && !fsBtn.dataset.bound) {
    fsBtn.dataset.bound = "1";
    fsBtn.addEventListener("click", () => {
      // The shell, not the viewport: the header holds the button that was just
      // clicked plus the service tabs, and going fullscreen on the viewport
      // alone hid them with no way back except Esc.
      const shell = document.querySelector(".studio-shell");
      if (!shell) return;
      if (!document.fullscreenElement) {
        shell.requestFullscreen().catch(() => {});
      } else {
        document.exitFullscreen().catch(() => {});
      }
    });
    document.addEventListener("fullscreenchange", () => {
      const isFs = !!document.fullscreenElement;
      const enterIcon = fsBtn.querySelector(".fs-enter-icon");
      const exitIcon = fsBtn.querySelector(".fs-exit-icon");
      if (enterIcon) enterIcon.style.display = isFs ? "none" : "";
      if (exitIcon) exitIcon.style.display = isFs ? "" : "none";
    });
  }
}

function syncStudioActivity() {
  if (state.activePage !== "studio" || document.hidden) {
    stopStudio();
    return;
  }
  clearInterval(studioPollTimer);
  scanStudioServices(true);
  if (state.settings.gatewayUrl) studioPollTimer = setInterval(scanStudioServices, 2000);
}

export function resetStudioState() {
  stopStudio();
  activeStudioService = null;
  studioDiscoveredServices = [];
  studioLinkDirectory = null;
  studioDirectoryOffline = false;
  $("studioGatewayStatus").textContent = "";
  $("studioRouteSettings").open = false;
  studioRenderLinkManager();
  renderStudioTabs();
  renderStudioEmptyState(false);
  syncStudioActivity();
}
