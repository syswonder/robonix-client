import { planRecordKey } from "./messages.js";
import { LARGE_OUTPUT_CHARS, attachmentStore, persistCurrentConversation, storedOutputKeys } from "./storage.js";
import { $, clear, maybe, t } from "../core/dom.js";
import { buildAtlasEndpoint, collectSettings } from "../core/settings.js";
import { SIDEBAR_VIEWS, TASK_ACTIVE, pendingRenders, state } from "../core/state.js";

export function taskIsActive(task) {
  return TASK_ACTIVE.includes(String(task?.status || "").trim().toLowerCase());
}

export function snapshotHasActiveTasks(snapshot) {
  return snapshot?.tasks?.length ? snapshot.tasks.some(taskIsActive) : taskIsActive(snapshot);
}


export const loadingOutputs = new WeakSet();
// Kept apart from the leaf so the placeholder text is never persisted over the ref.
export const missingOutputs = new WeakSet();

export function leafResultForDisplay(leaf) {
  if (!leaf || typeof leaf !== "object" || leaf.output !== undefined) return leaf;
  if (leaf.outputOmitted) return { ...leaf, output: t("[output not kept: browser storage was full]") };
  if (!leaf.outputRef) return leaf;
  if (missingOutputs.has(leaf)) return { ...leaf, output: t("[output unavailable]") };
  if (!loadingOutputs.has(leaf)) {
    loadingOutputs.add(leaf);
    attachmentStore.get(leaf.outputRef).then((output) => {
      if (typeof output !== "string") throw new Error("missing");
      leaf.output = output;
      storedOutputKeys.add(leaf.outputRef);
    }).catch(() => {
      missingOutputs.add(leaf);
    }).then(() => {
      const live = detailSelections.live;
      if (live?.nodeState?.leafResult === leaf) renderExecutionDetail(live.node, live.status, live.nodeState);
      const history = detailSelections.history;
      if (history?.nodeState?.leafResult === leaf) renderHistoryExecutionDetail(history.node, history.status, history.nodeState);
      const call = detailSelections.call;
      if (call?.leaf === leaf && maybe("callDetailModal")?.open) showCallDetails(call.context);
    });
  }
  return { ...leaf, output: t("[loading output…]") };
}

/// A camera capability answers with a sensor_msgs/Image as JSON whose `data`
/// is a base64 JPEG/PNG. Shown as text that is tens of thousands of
/// characters nobody can read, so the detail views draw the picture instead
/// and replace `data` with a one-line note. Parsed once per leaf.
export const IMAGE_ENCODINGS = { jpeg: "jpeg", jpg: "jpeg", png: "png", webp: "webp", gif: "gif" };
export const leafImages = new WeakMap();

export function leafOutputImage(leaf) {
  const output = leaf?.output;
  if (typeof output !== "string" || output.length <= LARGE_OUTPUT_CHARS) return null;
  const cached = leafImages.get(leaf);
  if (cached && cached.output === output) return cached.image;
  let image = null;
  try {
    const parsed = JSON.parse(output);
    const format = IMAGE_ENCODINGS[String(parsed?.encoding || parsed?.format || "").toLowerCase()];
    if (format && typeof parsed.data === "string" && /^[A-Za-z0-9+/]+={0,2}$/.test(parsed.data)) {
      image = {
        parsed,
        format,
        src: `data:image/${format};base64,${parsed.data}`,
        width: Number(parsed.width) || 0,
        height: Number(parsed.height) || 0,
        bytes: Math.floor((parsed.data.length * 3) / 4),
      };
    }
  } catch {
    // Not JSON: plain text output, shown as is.
  }
  leafImages.set(leaf, { output, image });
  return image;
}

export function imageNote(image) {
  const size = image.width && image.height ? ` ${image.width}×${image.height}` : "";
  return t("[{format} image{size}, {kb} KB, shown above]", {
    format: image.format.toUpperCase(),
    size,
    kb: (image.bytes / 1024).toFixed(1),
  });
}

/// The leaf as the detail text shows it: an image output becomes the parsed
/// object with `data` swapped for the note.
export function leafForDetailText(leaf, image) {
  if (!image) return leaf;
  return { ...leaf, output: { ...image.parsed, data: imageNote(image) } };
}

/// Draw (or remove) the output picture just above a detail view's text.
export function renderDetailImage(pre, image) {
  let figure = pre.previousElementSibling?.classList.contains("detail-image") ? pre.previousElementSibling : null;
  if (!image) {
    figure?.remove();
    return;
  }
  if (!figure) {
    figure = document.createElement("figure");
    figure.className = "detail-image";
    const img = document.createElement("img");
    img.onerror = () => { figure.hidden = true; };
    const caption = document.createElement("figcaption");
    figure.append(img, caption);
    pre.before(figure);
  }
  const img = figure.querySelector("img");
  if (img.getAttribute("src") !== image.src) {
    figure.hidden = false;
    img.setAttribute("src", image.src);
  }
  img.alt = t("Tool output image");
  const caption = image.width && image.height ? `${image.width}×${image.height} · ` : "";
  figure.querySelector("figcaption").textContent = `${caption}${image.format.toUpperCase()} · ${(image.bytes / 1024).toFixed(1)} KB`;
}

/// Persist the conversation list, shedding load until it fits.
///
/// Only conversations changed since their last save are serialized (see
/// savedConversations); the index records the sidebar order. setItem throwing
/// on quota used to propagate out of persistCurrentConversation and skip the
/// renderHistory() below it -- the sidebar entry vanished and the write never
/// landed, so a reload came back to an older snapshot.
///
/// When the quota is hit, drop inline attachment payloads first (the
/// transcript text is what the user came back for), then the oldest
/// conversations, and only give up once a single conversation still will not
/// fit.

export function setSidebarView(view) {
  const next = SIDEBAR_VIEWS.includes(view) ? view : "rtdl";
  state.sidebarView = next;
  document.querySelectorAll("[data-sidebar-view]").forEach((item) => {
    const active = item.dataset.sidebarView === next;
    item.classList.toggle("active", active);
    item.setAttribute("aria-pressed", active ? "true" : "false");
  });
  document.querySelectorAll("[data-sidebar-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.sidebarPanel !== next;
  });
}


export function openActiveRtdl() {
  const modal = maybe("activeRtdlModal");
  if (!modal) return;
  modal.hidden = false;
  renderSavedPlans();
  refreshActivePlans();
  maybe("closeActiveRtdl")?.focus();
}

export function closeActiveRtdl() {
  const modal = maybe("activeRtdlModal");
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  maybe("openActiveRtdl")?.focus();
}

export function showNodeDetail(node, status, nodeState = null) {
  renderExecutionDetail(node, status, nodeState);
  const modal = maybe("nodeDetailModal");
  if (!modal) return;
  modal.hidden = false;
  maybe("closeNodeDetail")?.focus();
}

export function closeNodeDetail() {
  const modal = maybe("nodeDetailModal");
  if (!modal || modal.hidden) return;
  modal.hidden = true;
}

export function openRtdlHistory() {
  const modal = maybe("rtdlHistoryModal");
  if (!modal) return;
  modal.hidden = false;
  // While hidden the modal only carries labels (see renderPlanHistory); draw
  // the trees now that they have somewhere to be laid out.
  renderPlan();
  maybe("closeRtdlHistory")?.focus();
}

export function closeRtdlHistory() {
  const modal = maybe("rtdlHistoryModal");
  if (!modal || modal.hidden) return;
  modal.hidden = true;
  maybe("openRtdlHistory")?.focus();
}


export function selectedTask() {
  const tasks = state.taskState?.tasks || [];
  const pinned = !state.followLatestTask && tasks.find(task => task.taskId === state.selectedTaskId);
  return pinned || tasks.find(task => task.taskId === state.taskState?.taskId) || tasks.at(-1) || null;
}

/// Plan ids that belong to the current scope. Without task ownership
/// information (legacy sessions, Pilot builds that send only goal/status, or
/// before the first task_state event) every plan this conversation holds a
/// tree for counts as owned, so the tree, Executor card and call context
/// agree; Executor plans from other clients still stay out.
export function taskPlanIds() {
  if (state.taskState?.tasks?.length) return new Set((selectedTask()?.planIds || []).map(String));
  return new Set(normalizedPlanRecords().map(record => String(record.plan.planId)));
}

export function scopedPlanRecords() {
  const ids = taskPlanIds();
  return normalizedPlanRecords().filter(record => ids.has(String(record.plan.planId)));
}

/// The record the execution tree shows; the Executor card follows the same one.
export function displayPlanRecord(records = scopedPlanRecords()) {
  const contextPlanId = currentExecutionContext()?.plan?.planId;
  // Keep the running plan if there is one; otherwise keep the most recent
  // completed plan so the execution tree does not flash and vanish on the
  // next executor poll.
  if (contextPlanId) return records.find(record => String(record.plan.planId) === String(contextPlanId)) || null;
  return records.find(record => recordIsActive(record)) || records[0] || null;
}

export function selectTask(taskId = "") {
  state.followLatestTask = !taskId;
  state.selectedTaskId = taskId;
  closeNodeDetail();
  maybe("callDetailModal")?.close();
  renderHistoryExecutionDetail(null, "PENDING");
  document.querySelectorAll("[data-goal-preview]").forEach(root => { root.scrollTop = 0; });
  renderPlan();
  persistCurrentConversation();
}

export function scopedPlanEmptyText() {
  const task = selectedTask();
  if (!task) return t(normalizedPlanRecords().length ? "Waiting for task ownership information." : "waiting for task");
  if (!Array.isArray(task.planIds)) return t("Waiting for task ownership information.");
  return task.planIds.length
    ? t("Plan ownership is known; tree details have not been received or are no longer saved.")
    : t("This task has not produced an RTDL plan.");
}

export function renderPlan() {
  pendingRenders.delete("plan");
  const roots = document.querySelectorAll("[data-plan-tree]");
  roots.forEach((root) => clear(root));
  treeLiveKeys = new Set();
  const records = scopedPlanRecords();
  const contextPlanId = currentExecutionContext()?.plan?.planId;
  const displayRecord = displayPlanRecord(records);
  const historyRecords = records.filter((record) => record !== displayRecord);

  if (maybe("rtdlHistoryCount")) $("rtdlHistoryCount").textContent = String(historyRecords.length);
  renderGoalPanel();
  if (!displayRecord) {
    roots.forEach((root) => {
      const empty = document.createElement("div");
      empty.className = "plan-empty";
      empty.textContent = contextPlanId
        ? t("Active plan {id}: tree details have not been received.", { id: contextPlanId })
        : scopedPlanEmptyText();
      root.appendChild(empty);
    });
  } else {
    roots.forEach((root) => renderPlanRecord(root, displayRecord, showNodeDetail));
  }
  renderPlanHistory(historyRecords);
  // Only render the saved-plans modal when it is open to avoid rebuilding
  // the entire DOM tree every 2 seconds (triggered by refreshActivePlans).
  if (maybe("activeRtdlModal")?.hidden === false) {
    renderSavedPlans();
  }
  pruneTreeObservers();
  const newest = displayRecord;
  // While the node-detail popup is open, keep showing the node the user clicked
  // instead of letting the executor poll overwrite it every couple of seconds.
  if (!maybe("nodeDetailModal")?.hidden) return;
  if (!newest) return renderExecutionDetail(null, "PENDING");
  const maps = buildResultMaps(newest);
  const runningIndex = pickRunningIndex(newest.plan, maps.byIndex);
  const activeNode = newest.plan.nodes.find((node) => Number(node.index) === Number(runningIndex))
    || newest.plan.nodes.find((node) => node.call) || newest.plan.nodes[0];
  renderExecutionDetail(activeNode, aggregateNodeStatus(activeNode, newest.plan, maps, runningIndex), resultForNode(activeNode, maps));
}

export function normalizedPlanRecords() {
  if (state.planRecords.length) return state.planRecords;
  if (!state.plan) return [];
  return [{ key: planRecordKey(state.plan), plan: state.plan, nodeStates: state.nodeStates || {}, batches: state.batches || [] }];
}

export function planRecordStatus(record, maps = buildResultMaps(record)) {
  const rootNode = record.plan.nodes.find(node => Number(node.index) === Number(record.plan.rootIndex ?? 0));
  const rootState = String(resultForNode(rootNode, maps)?.state || "").toLowerCase();
  const results = [...maps.byIndex.values()];
  const canceled = value => ["canceled", "cancelled", "aborted"].includes(String(value || "").toLowerCase());
  return record.batches?.length
    ? canceled(rootState) ? "canceled"
      : record.batches.some(batch => batch.anyFailed) ? "failed"
      : results.some(result => canceled(result.state)) ? "canceled"
      : results.some(result => statusKey(result.state) === "failed") ? "failed" : "completed"
    : recordIsActive(record) ? "running" : "Live status unconfirmed";
}

export function renderPlanRecord(root, record, onSelect = renderExecutionDetail) {
  const wrapper = document.createElement("section");
  wrapper.className = "plan-record";
  const maps = buildResultMaps(record);
  wrapper.appendChild(planRecordLabel(record, maps));
  const runningIndex = recordIsActive(record)
    ? pickRunningIndex(record.plan, maps.byIndex)
    : null;
  renderBehaviorTree(wrapper, record.plan, maps, runningIndex, onSelect);
  root.appendChild(wrapper);
}

export function planRecordLabel(record, maps = buildResultMaps(record)) {
  const label = document.createElement("div");
  label.className = "plan-record-label";
  const planStatus = planRecordStatus(record, maps);
  label.textContent = t("Plan {id} · round {round} · {calls} call(s)", { id: record.plan.planId || "-", round: record.plan.round, calls: planCalls(record.plan).length }) + " · " + t(planStatus);
  return label;
}

/// The history modal is hidden almost all the time, and a tree drawn into a
/// hidden container never gets a size: its fit-to-view kept rescheduling
/// itself every frame and pinned each discarded SVG in memory, so a long
/// node_state burst ran the renderer out of memory. Hidden, it gets labels
/// only; openRtdlHistory() re-renders with full trees.
export function renderPlanHistory(records) {
  const root = maybe("rtdlHistoryTrees");
  if (!root) return;
  clear(root);
  const visible = maybe("rtdlHistoryModal")?.hidden === false;
  records.forEach((record) => {
    if (visible) {
      renderPlanRecord(root, record, renderHistoryExecutionDetail);
      return;
    }
    const wrapper = document.createElement("section");
    wrapper.className = "plan-record";
    wrapper.appendChild(planRecordLabel(record));
    root.appendChild(wrapper);
  });
  if (!records.length) {
    const empty = document.createElement("div");
    empty.className = "plan-empty";
    empty.textContent = t("No other plans for this task.");
    root.appendChild(empty);
  }
}

export const treeViewStates = new Map();
export const treeResizeObservers = new Map();

// planRecords is capped at 80, so a plan that scrolls off the cap leaves its
// observer watching a detached viewport forever. Every render rebuilds the
// trees, so anything not re-registered in this pass is dead weight.
export let treeLiveKeys = new Set();

export function pruneTreeObservers() {
  treeResizeObservers.forEach((entry, key) => {
    if (!entry.viewport.isConnected) {
      entry.observer.disconnect();
      treeResizeObservers.delete(key);
    }
  });
  // The view state is only a few numbers, but the map is unbounded: a long
  // session used to keep one entry per plan it ever drew.
  const records = normalizedPlanRecords();
  treeViewStates.forEach((_, key) => {
    const retained = records.some(record => key.startsWith(`plan:${record.plan.planId}:`));
    if (!treeLiveKeys.has(key) && !retained) treeViewStates.delete(key);
  });
}

/// Pending fit-to-view callbacks, at most one per tree. A tree in a hidden
/// panel never measures, so it is never marked fitted and used to queue a
/// fresh requestAnimationFrame on every render; each queued closure kept its
/// already-replaced SVG alive. The newest render's callback replaces the old
/// one and a single frame runs them all; replaced viewports are skipped.
export const pendingTreeFits = new Map();
export let treeFitFrame = 0;

export function scheduleTreeFit(key, viewport, fit) {
  pendingTreeFits.set(key, { viewport, fit });
  if (treeFitFrame) return;
  treeFitFrame = requestAnimationFrame(() => {
    treeFitFrame = 0;
    const fits = [...pendingTreeFits.values()];
    pendingTreeFits.clear();
    fits.forEach((entry) => {
      if (entry.viewport.isConnected) entry.fit();
    });
  });
}

// Map-style interaction for the RTDL tree: drag to pan, wheel to zoom (around
// the cursor), double click to reset. The view is stored by planId so the
// periodic re-render of the tree keeps the user's zoom and position.
export function enableTreePanZoom(planId, viewport, svg) {
  if (!svg) return;
  treeLiveKeys.add(planId);

  const canvas = svg.querySelector(".bt-canvas") || svg;
  const viewBox = svg.getAttribute("viewBox");
  const [, , vbWidth, vbHeight] = viewBox ? viewBox.split(/\s+/).map(Number) : [0, 0, 1, 1];
  const svgWidth = parseFloat(svg.dataset?.contentWidth) || vbWidth || 1;
  const svgHeight = parseFloat(svg.dataset?.contentHeight) || vbHeight || 1;
  let view = treeViewStates.get(planId);
  let dragging = false;
  let dragDistance = 0;
  let lastX = 0;
  let lastY = 0;

  // A re-render replaces the viewport, so the previous observer is stale.
  const stale = treeResizeObservers.get(planId);
  if (stale) {
    stale.observer.disconnect();
    treeResizeObservers.delete(planId);
  }

  // The transform starts at the padding box, so the tree may only use the area
  // inside the padding. Measuring clientWidth instead offsets the tree by the
  // padding and clips it on the opposite side. The styles are read lazily
  // because the viewport is still detached when this runs.
  let pad = null;
  const boxSize = () => {
    // A detached element has no computed style, so wait until it is inserted.
    if (!pad && viewport.isConnected) {
      const style = getComputedStyle(viewport);
      pad = {
        left: parseFloat(style.paddingLeft) || 0,
        top: parseFloat(style.paddingTop) || 0,
        x: (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0),
        y: (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0),
      };
    }
    return {
      width: viewport.clientWidth - (pad ? pad.x : 0),
      height: viewport.clientHeight - (pad ? pad.y : 0),
    };
  };

  const clampView = () => {
    const { width: boxWidth, height: boxHeight } = boxSize();
    if (!boxWidth || !boxHeight) return;
    const contentWidth = svgWidth * view.scale;
    const contentHeight = svgHeight * view.scale;
    // Only clamp when content is larger than viewport
    if (contentWidth > boxWidth) {
      view.x = Math.min(0, Math.max(boxWidth - contentWidth, view.x));
    }
    if (contentHeight > boxHeight) {
      view.y = Math.min(0, Math.max(boxHeight - contentHeight, view.y));
    }
  };

  const apply = () => {
    clampView();
    if (canvas && canvas !== svg) {
      canvas.setAttribute("transform", `translate(${view.x.toFixed(2)}, ${view.y.toFixed(2)}) scale(${view.scale.toFixed(4)})`);
      svg.style.transform = "";
    } else {
      svg.style.transform = `translate(${Math.round(view.x)}px, ${Math.round(view.y)}px) scale(${view.scale})`;
    }
  };

  const fitView = () => {
    const { width: boxWidth, height: boxHeight } = boxSize();
    // The tree can render while its panel is hidden (another page or the event
    // log tab), where the viewport has no measurable size. Centering against a
    // zero-sized box would push the tree off-screen, so wait for layout.
    if (!boxWidth || !boxHeight) return;
    const fit = Math.min(1, (boxWidth - 20) / svgWidth, (boxHeight - 20) / svgHeight);
    view.scale = Math.max(0.4, fit);
    // Center the content
    view.x = (boxWidth - svgWidth * view.scale) / 2;
    view.y = (boxHeight - svgHeight * view.scale) / 2;
    view.fitted = true;
    view.touched = false;
    apply();
  };

  if (view) {
    apply();
    if (!view.fitted) scheduleTreeFit(planId, viewport, fitView);
  } else {
    view = { scale: 1, x: 0, y: 0, fitted: false, touched: false };
    treeViewStates.set(planId, view);
    apply();
    // First render only: measure once the viewport is in the document.
    scheduleTreeFit(planId, viewport, fitView);
  }

  // The panel is still settling on the first frame (and changes size when it is
  // revealed or the window is resized), so keep the tree centered until the
  // user pans or zooms. Afterwards the stored view wins.
  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(() => {
      if (view.touched) apply();
      else fitView();
    });
    // The viewport is kept alongside the observer so a later pass can tell a
    // live tree from one whose element has been replaced.
    treeResizeObservers.set(planId, { observer, viewport });
    observer.observe(viewport);
  }

  viewport.addEventListener("wheel", (event) => {
    if (!event.deltaY) return;
    event.preventDefault();
    const box = viewport.getBoundingClientRect();
    // The stored offset is relative to the content box, so drop the padding.
    const px = event.clientX - box.left - (pad ? pad.left : 0);
    const py = event.clientY - box.top - (pad ? pad.top : 0);
    const next = Math.min(4, Math.max(0.4, view.scale * (event.deltaY < 0 ? 1.12 : 1 / 1.12)));
    const ratio = next / view.scale;
    view.x = px - (px - view.x) * ratio;
    view.y = py - (py - view.y) * ratio;
    view.scale = next;
    view.touched = true;
    apply();
  }, { passive: false });

  // Mobile multi-touch gestures: pinch-to-zoom and two-finger panning
  let touchStartDist = 0;
  let touchStartScale = 1;
  let lastTouchMidX = 0;
  let lastTouchMidY = 0;
  let isPinching = false;
  // A tap is one short, unmoved, single-finger touch. Pinches and pans must
  // not count, or a tap right after zooming would reset the zoom.
  let lastTapTime = 0;
  let touchIsTap = false;
  let touchStartTime = 0;
  let touchStartX = 0;
  let touchStartY = 0;

  viewport.addEventListener("touchstart", (event) => {
    if (event.touches.length === 1) {
      touchIsTap = true;
      touchStartTime = Date.now();
      touchStartX = event.touches[0].clientX;
      touchStartY = event.touches[0].clientY;
    } else {
      touchIsTap = false;
    }
    if (event.touches.length === 2) {
      isPinching = true;
      dragging = false;
      viewport.classList.remove("panning");
      const t1 = event.touches[0];
      const t2 = event.touches[1];
      touchStartDist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      touchStartScale = view.scale;
      lastTouchMidX = (t1.clientX + t2.clientX) / 2;
      lastTouchMidY = (t1.clientY + t2.clientY) / 2;
      event.preventDefault();
    }
  }, { passive: false });

  viewport.addEventListener("touchmove", (event) => {
    const touch = event.touches[0];
    if (touchIsTap && touch && Math.hypot(touch.clientX - touchStartX, touch.clientY - touchStartY) > 8) {
      touchIsTap = false;
    }
    if (event.touches.length === 2 && isPinching) {
      event.preventDefault();
      const t1 = event.touches[0];
      const t2 = event.touches[1];
      const dist = Math.hypot(t2.clientX - t1.clientX, t2.clientY - t1.clientY);
      if (!touchStartDist || dist < 5) return;

      const midX = (t1.clientX + t2.clientX) / 2;
      const midY = (t1.clientY + t2.clientY) / 2;
      const dx = midX - lastTouchMidX;
      const dy = midY - lastTouchMidY;
      lastTouchMidX = midX;
      lastTouchMidY = midY;

      const box = viewport.getBoundingClientRect();
      const px = midX - box.left - (pad ? pad.left : 0);
      const py = midY - box.top - (pad ? pad.top : 0);

      const targetScale = touchStartScale * (dist / touchStartDist);
      const next = Math.min(4, Math.max(0.3, targetScale));
      const ratio = next / view.scale;

      view.x = px - (px - view.x) * ratio + dx;
      view.y = py - (py - view.y) * ratio + dy;
      view.scale = next;
      view.touched = true;
      apply();
    }
  }, { passive: false });

  const endTouch = (event) => {
    if (event.touches.length < 2) {
      isPinching = false;
      touchStartDist = 0;
    }
    if (event.touches.length === 0) {
      const now = Date.now();
      const tapped = event.type === "touchend" && touchIsTap && now - touchStartTime < 300;
      touchIsTap = false;
      if (!tapped) {
        lastTapTime = 0;
        return;
      }
      if (now - lastTapTime < 300) {
        lastTapTime = 0;
        fitView();
        return;
      }
      lastTapTime = now;
    }
  };
  viewport.addEventListener("touchend", endTouch);
  viewport.addEventListener("touchcancel", endTouch);

  viewport.addEventListener("pointerdown", (event) => {
    if (isPinching) return;
    if (event.button !== 0) return;
    dragging = true;
    dragDistance = 0;
    lastX = event.clientX;
    lastY = event.clientY;
  });

  viewport.addEventListener("pointermove", (event) => {
    if (isPinching || !dragging) return;
    // The pointer was released outside the viewport before capture started.
    // iOS Safari sometimes reports event.buttons === 0 during touch moves, so exclude touch.
    if (event.buttons === 0 && event.pointerType !== "touch") {
      endDrag(event);
      return;
    }
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    dragDistance += Math.abs(dx) + Math.abs(dy);
    if (dragDistance > 4) {
      // Capture only once it is a real drag, so a plain click still reaches the
      // node underneath and opens its detail popup.
      viewport.classList.add("panning");
      viewport.setPointerCapture?.(event.pointerId);
    }
    if (dragDistance <= 4) return;
    view.x += dx;
    view.y += dy;
    view.touched = true;
    apply();
  });

  const endDrag = (event) => {
    if (!dragging) return;
    dragging = false;
    viewport.classList.remove("panning");
    viewport.releasePointerCapture?.(event.pointerId);
  };
  viewport.addEventListener("pointerup", endDrag);
  viewport.addEventListener("pointercancel", endDrag);

  viewport.addEventListener("click", (event) => {
    if (dragDistance <= 4) {
      dragDistance = 0;
      return;
    }
    // The drag ended on a node: swallow the click so it does not open the popup.
    dragDistance = 0;
    event.stopPropagation();
    event.preventDefault();
  }, true);

  viewport.addEventListener("dblclick", () => {
    fitView();
  });
}

export function renderBehaviorTree(root, plan, resultMaps, runningIndex, onSelect = renderExecutionDetail) {
  const nodes = plan?.nodes || [];
  const nodeStateByIndex = resultMaps.byIndex;
  const byIndex = new Map(nodes.map((node) => [Number(node.index), node]));
  const childSet = new Set();
  nodes.forEach((node) => (node.children || []).forEach((child) => childSet.add(Number(child))));
  const treeRoots = [];
  if (plan.rootIndex !== undefined && byIndex.has(Number(plan.rootIndex))) {
    treeRoots.push(byIndex.get(Number(plan.rootIndex)));
  }
  nodes.forEach((node) => {
    if (!childSet.has(Number(node.index)) && !treeRoots.includes(node)) treeRoots.push(node);
  });
  if (!treeRoots.length && nodes.length) treeRoots.push(nodes[0]);

  const planId = String(plan.planId || "");
  treeRoots.forEach((treeRoot, treeIndex) => {
    const status = aggregateNodeStatus(treeRoot, plan, resultMaps, runningIndex);
    const card = document.createElement("div");
    card.className = "bt-tree-card";
    const header = document.createElement("div");
    header.className = "bt-tree-header";
    const title = document.createElement("strong");
    title.textContent = treeRoots.length > 1
      ? t("Tree {n}: {label}", { n: treeIndex + 1, label: nodeLabel(treeRoot) })
      : nodeLabel(treeRoot);
    const pill = document.createElement("span");
    pill.className = `status ${statusKey(status)}`;
    pill.textContent = displayStatus(status);
    header.append(title, pill);
    const viewport = document.createElement("div");
    viewport.className = "bt-tree-viewport";
    const svg = makeBehaviorTreeSvg(treeRoot, plan, resultMaps, runningIndex, onSelect);
    viewport.appendChild(svg);
    // Both branches need a prefix the other cannot produce: a plan literally
    // id'd "tree" used to collide with the planless key at the same index and
    // the two trees then shared one pan/zoom state.
    const viewKey = planId ? `plan:${planId}:${treeIndex}` : `tree:${treeIndex}`;
    enableTreePanZoom(viewKey, viewport, svg);
    card.append(header, viewport);
    root.appendChild(card);
  });
}

export function nodeKindMeta(node) {
  const isLeaf = Boolean(node?.call?.name);
  if (isLeaf) return { kind: "leaf", tag: "ACT", icon: "⚡" };
  const rawKind = String(node?.kind || (node?.children?.length ? "sequence" : "leaf")).toLowerCase();
  if (rawKind === "parallel") return { kind: "parallel", tag: "PAR", icon: "⇉" };
  if (rawKind === "if") return { kind: "if", tag: "IF", icon: "◇" };
  if (rawKind === "repeat") return { kind: "repeat", tag: "↺ LOOP", icon: "↺" };
  if (rawKind === "while") return { kind: "while", tag: "↻ WHILE", icon: "↻" };
  if (rawKind === "do") return { kind: "do", tag: "DO", icon: "▶" };
  return { kind: "sequence", tag: "SEQ", icon: "→" };
}

export function findSkippedNodeIndices(plan, resultMaps, runningIndex) {
  const skipped = new Set();
  const byIndex = new Map((plan?.nodes || []).map((n) => [Number(n.index), n]));
  (plan?.nodes || []).forEach((node) => {
    const k = String(node?.kind || "").toLowerCase();
    if (k === "if") {
      const children = (node.children || []).map((idx) => byIndex.get(Number(idx))).filter(Boolean);
      if (children.length >= 2) {
        const s0 = statusKey(aggregateNodeStatus(children[0], plan, resultMaps, runningIndex));
        const s1 = statusKey(aggregateNodeStatus(children[1], plan, resultMaps, runningIndex));
        if ((s0 === "success" || s0 === "running") && s1 === "pending") {
          markSubtreeSkipped(children[1]);
        } else if ((s1 === "success" || s1 === "running") && s0 === "pending") {
          markSubtreeSkipped(children[0]);
        }
      }
    } else if (k === "repeat" || k === "while") {
      const parentStatus = statusKey(aggregateNodeStatus(node, plan, resultMaps, runningIndex));
      if (parentStatus === "success") {
        (node.children || []).forEach((cIdx) => {
          const child = byIndex.get(Number(cIdx));
          if (child && statusKey(aggregateNodeStatus(child, plan, resultMaps, runningIndex)) === "pending") {
            markSubtreeSkipped(child);
          }
        });
      }
    }
  });

  function markSubtreeSkipped(subRoot) {
    if (!subRoot || skipped.has(Number(subRoot.index))) return;
    skipped.add(Number(subRoot.index));
    (subRoot.children || []).forEach((cIdx) => markSubtreeSkipped(byIndex.get(Number(cIdx))));
  }

  return skipped;
}

export function nodeCardLabels(node, status, kindMeta) {
  const isLeaf = kindMeta.kind === "leaf";
  let title = "";
  let meta = "";
  if (isLeaf) {
    title = node.call?.name || node.opId || t("action");
    meta = node.call ? compactProvider(node.call) : (node.description || displayStatus(status));
  } else if (kindMeta.kind === "sequence") {
    title = node.description || t("Sequence");
    const count = (node.children || []).length;
    meta = count ? t("{count} steps", { count }) : t("Sequence");
  } else if (kindMeta.kind === "parallel") {
    title = node.description || t("Parallel");
    const count = (node.children || []).length;
    meta = count ? t("{count} concurrent", { count }) : t("Parallel");
  } else if (kindMeta.kind === "if") {
    title = t("If Branch");
    meta = nodeControlMeta(node) || node.description || t("Condition");
  } else if (kindMeta.kind === "repeat") {
    title = node.repeatCount ? t("Repeat ×{count}", { count: node.repeatCount }) : t("Repeat");
    meta = node.description || (node.repeatCount ? t("{count} iterations", { count: node.repeatCount }) : t("Loop"));
  } else if (kindMeta.kind === "while") {
    title = node.maxIterations ? t("While ≤{count}", { count: node.maxIterations }) : t("While");
    meta = nodeControlMeta(node) || node.description || t("Condition loop");
  } else {
    title = nodeLabel(node);
    meta = nodeControlMeta(node) || displayStatus(status);
  }
  return { title, meta };
}

export function fitTextToWidth(text, maxPx, fontPx = 9) {
  const str = String(text || "");
  if (!str) return "";
  let curWidth = 0;
  const ellipsisWidth = fontPx * 0.9;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = ch.charCodeAt(0);
    const charW = (code >= 0x4e00 && code <= 0x9fff || code >= 0x3000 && code <= 0x303f || code >= 0xff00 && code <= 0xffef)
      ? fontPx * 1.05
      : (/[A-Z]/.test(ch) ? fontPx * 0.72 : (/[0-9_a-z]/.test(ch) ? fontPx * 0.58 : fontPx * 0.45));
    curWidth += charW;
  }
  if (curWidth <= maxPx) return str;

  curWidth = 0;
  let result = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    const code = ch.charCodeAt(0);
    const charW = (code >= 0x4e00 && code <= 0x9fff || code >= 0x3000 && code <= 0x303f || code >= 0xff00 && code <= 0xffef)
      ? fontPx * 1.05
      : (/[A-Z]/.test(ch) ? fontPx * 0.72 : (/[0-9_a-z]/.test(ch) ? fontPx * 0.58 : fontPx * 0.45));
    if (curWidth + charW + ellipsisWidth > maxPx) {
      return result ? `${result}…` : "…";
    }
    curWidth += charW;
    result += ch;
  }
  return result ? `${result}…` : str;
}

export function makeBehaviorTreeSvg(treeRoot, plan, resultMaps, runningIndex, onSelect = renderExecutionDetail) {
  const nodes = plan?.nodes || [];
  const byIndex = new Map(nodes.map((node) => [Number(node.index), node]));
  const skippedIndices = findSkippedNodeIndices(plan, resultMaps, runningIndex);
  const nodeW = 126;
  const nodeH = 42;
  const gapY = 32;
  const gapX = 32;
  const topPad = 18;
  const sidePad = 36;
  const railMargin = 28;
  const loopRailWidth = 60;

  const laidNodes = [];
  const laidEdges = [];
  const visited = new Set();

  function layoutSubtree(node) {
    if (!node || visited.has(Number(node.index))) {
      return { w: nodeW, h: nodeH, entryX: nodeW / 2, exitX: nodeW / 2, exitY: nodeH, render: () => {} };
    }
    visited.add(Number(node.index));

    const kind = String(node.kind || (node.children?.length ? "sequence" : "leaf")).toLowerCase();
    const children = (node.children || []).map((idx) => byIndex.get(Number(idx))).filter(Boolean);

    if (!children.length) {
      return {
        w: nodeW,
        h: nodeH,
        entryX: nodeW / 2,
        exitX: nodeW / 2,
        exitY: nodeH,
        render: (ox, oy) => {
          laidNodes.push({ node, kind: "leaf", x: ox, y: oy, w: nodeW, h: nodeH });
        },
      };
    }

    if (kind === "parallel") {
      const childLayouts = children.map((c) => layoutSubtree(c));
      const totalChildrenW = childLayouts.reduce((sum, c) => sum + c.w, 0) + (children.length - 1) * gapX;
      const maxChildH = Math.max(...childLayouts.map((c) => c.h));
      const w = Math.max(nodeW, totalChildrenW);
      const parentX = (w - nodeW) / 2;
      const forkY = nodeH + 14;
      const childrenY = forkY + 16;
      const joinY = childrenY + maxChildH + 14;
      const totalH = joinY + 16;

      return {
        w,
        h: totalH,
        entryX: w / 2,
        exitX: w / 2,
        exitY: totalH,
        render: (ox, oy) => {
          const px = ox + parentX;
          const py = oy;
          laidNodes.push({ node, kind: "parallel", x: px, y: py, w: nodeW, h: nodeH });

          let curX = ox + (w - totalChildrenW) / 2;
          const childEntries = [];
          const childExits = [];

          childLayouts.forEach((cl) => {
            const cx = curX;
            const cy = oy + childrenY;
            cl.render(cx, cy);
            childEntries.push({ x: cx + cl.entryX, y: cy });
            childExits.push({ x: cx + cl.exitX, y: cy + cl.exitY });
            curX += cl.w + gapX;
          });

          laidEdges.push({
            type: "parallel-fork",
            parentPoint: { x: ox + w / 2, y: oy + nodeH },
            forkY: oy + forkY,
            minX: childEntries[0].x,
            maxX: childEntries[childEntries.length - 1].x,
            children: childEntries,
          });

          laidEdges.push({
            type: "parallel-join",
            joinY: oy + joinY,
            minX: childExits[0].x,
            maxX: childExits[childExits.length - 1].x,
            children: childExits,
            exitPoint: { x: ox + w / 2, y: oy + totalH },
          });
        },
      };
    }

    if (kind === "if") {
      const childLayouts = children.map((c) => layoutSubtree(c));
      const totalChildrenW = childLayouts.reduce((sum, c) => sum + c.w, 0) + (children.length - 1) * gapX;
      const maxChildH = Math.max(...childLayouts.map((c) => c.h));
      const w = Math.max(nodeW, totalChildrenW);
      const parentX = (w - nodeW) / 2;
      const branchGap = 32;
      const joinY = nodeH + branchGap + maxChildH + 14;
      const totalH = joinY + 14;

      return {
        w,
        h: totalH,
        entryX: w / 2,
        exitX: w / 2,
        exitY: totalH,
        render: (ox, oy) => {
          const px = ox + parentX;
          const py = oy;
          laidNodes.push({ node, kind: "if", x: px, y: py, w: nodeW, h: nodeH });

          let curX = ox + (w - totalChildrenW) / 2;
          const childExits = [];
          childLayouts.forEach((cl, i) => {
            const cx = curX;
            const cy = oy + nodeH + branchGap;
            cl.render(cx, cy);
            const isSkipped = children[i] && skippedIndices.has(Number(children[i].index));
            laidEdges.push({
              type: i === 0 ? "if-true" : "if-false",
              from: { x: ox + w / 2, y: oy + nodeH },
              to: { x: cx + cl.entryX, y: cy },
              label: i === 0 ? t("✓ True") : t("✗ False"),
              isSkipped,
            });
            childExits.push({ x: cx + cl.exitX, y: cy + cl.exitY });
            curX += cl.w + gapX;
          });

          const minExitX = Math.min(...childExits.map((c) => c.x));
          const maxExitX = Math.max(...childExits.map((c) => c.x));
          laidEdges.push({
            type: "if-join",
            joinY: oy + joinY,
            minX: minExitX,
            maxX: maxExitX,
            children: childExits,
            exitPoint: { x: ox + w / 2, y: oy + totalH },
            skippedChildren: children.map((c) => c && skippedIndices.has(Number(c.index))),
          });
        },
      };
    }

    if (kind === "repeat" || kind === "while") {
      const childLayouts = children.map((c) => layoutSubtree(c));
      const leftW = Math.max(nodeW / 2, ...childLayouts.map((c) => c.entryX));
      const rightW = Math.max(nodeW / 2, ...childLayouts.map((c) => c.w - c.entryX));
      const axisX = leftW;
      const w = leftW + rightW + loopRailWidth;
      const parentX = axisX - nodeW / 2;
      const childTotalH = childLayouts.reduce((sum, c) => sum + c.h, 0) + (children.length - 1) * gapY;
      const loopMarginBottom = 16;
      const totalH = nodeH + gapY + childTotalH + loopMarginBottom;

      return {
        w,
        h: totalH,
        entryX: axisX,
        exitX: axisX,
        exitY: totalH,
        render: (ox, oy) => {
          const px = ox + parentX;
          const py = oy;
          laidNodes.push({ node, kind, x: px, y: py, w: nodeW, h: nodeH });

          let curY = oy + nodeH + gapY;
          let lastExit = { x: ox + axisX, y: py + nodeH };
          const loopBadgeText = node.repeatCount
            ? `×${node.repeatCount}`
            : (node.maxIterations ? `≤${node.maxIterations}` : "↺");

          childLayouts.forEach((cl, i) => {
            const cx = ox + axisX - cl.entryX;
            const cy = curY;
            cl.render(cx, cy);
            laidEdges.push({
              type: i === 0 ? "loop-entry" : "sequence-step",
              from: lastExit,
              to: { x: ox + axisX, y: cy },
            });
            lastExit = { x: cx + cl.exitX, y: cy + cl.exitY };
            curY += cl.h + gapY;
          });

          // Loopback from exit of loop body back up to Repeat/While card
          const railX = ox + axisX + rightW + railMargin;
          laidEdges.push({
            type: "loopback",
            kind,
            nodeIndex: node.index,
            from: lastExit,
            to: { x: px + nodeW, y: py + nodeH / 2 },
            railX,
            badge: loopBadgeText,
          });
        },
      };
    }

    // Default: Sequence (Cascade Vertically)
    const childLayouts = children.map((c) => layoutSubtree(c));
    const leftW = Math.max(nodeW / 2, ...childLayouts.map((c) => c.entryX));
    const rightW = Math.max(nodeW / 2, ...childLayouts.map((c) => c.w - c.entryX));
    const axisX = leftW;
    const w = leftW + rightW;
    const parentX = axisX - nodeW / 2;
    const childTotalH = childLayouts.reduce((sum, c) => sum + c.h, 0) + (children.length - 1) * gapY;
    const totalH = nodeH + gapY + childTotalH;

    return {
      w,
      h: totalH,
      entryX: axisX,
      exitX: axisX,
      exitY: totalH,
      render: (ox, oy) => {
        const px = ox + parentX;
        const py = oy;
        laidNodes.push({ node, kind: "sequence", x: px, y: py, w: nodeW, h: nodeH });

        let curY = oy + nodeH + gapY;
        let lastExit = { x: ox + axisX, y: py + nodeH };

        childLayouts.forEach((cl) => {
          const cx = ox + axisX - cl.entryX;
          const cy = curY;
          cl.render(cx, cy);
          laidEdges.push({
            type: "sequence-step",
            from: lastExit,
            to: { x: ox + axisX, y: cy },
          });
          lastExit = { x: cx + cl.exitX, y: cy + cl.exitY };
          curY += cl.h + gapY;
        });
      },
    };
  }

  const rootLayout = layoutSubtree(treeRoot);
  rootLayout.render(sidePad, topPad);

  const width = Math.max(220, rootLayout.w + sidePad * 2);
  const height = Math.max(88, rootLayout.h + topPad * 2);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "bt-svg");
  svg.dataset.contentWidth = String(width);
  svg.dataset.contentHeight = String(height);
  svg.setAttribute("width", "100%");
  svg.setAttribute("height", "100%");

  const canvas = document.createElementNS(ns, "g");
  canvas.setAttribute("class", "bt-canvas");
  canvas.setAttribute("transform", "translate(0, 0) scale(1)");
  svg.appendChild(canvas);

  function createSvgPath(d, className) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("class", className);
    p.setAttribute("d", d);
    return p;
  }

  function createSvgRect(x, y, w, h, rx, className) {
    const r = document.createElementNS(ns, "rect");
    r.setAttribute("class", className);
    r.setAttribute("x", String(x));
    r.setAttribute("y", String(y));
    r.setAttribute("width", String(w));
    r.setAttribute("height", String(h));
    r.setAttribute("rx", String(rx));
    return r;
  }

  function createSvgText(x, y, text, className) {
    const t = document.createElementNS(ns, "text");
    t.setAttribute("class", className);
    t.setAttribute("x", String(x));
    t.setAttribute("y", String(y));
    t.setAttribute("text-anchor", "middle");
    t.textContent = text;
    return t;
  }

  function createSvgArrow(x, y, dir = "down") {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("class", "bt-arrow");
    if (dir === "left") {
      p.setAttribute("d", `M ${x + 4.5} ${y - 3} L ${x} ${y} L ${x + 4.5} ${y + 3} Z`);
    } else {
      p.setAttribute("d", `M ${x - 3} ${y - 4.5} L ${x} ${y} L ${x + 3} ${y - 4.5} Z`);
    }
    return p;
  }

  // Draw Edges first (rendered underneath cards)
  laidEdges.forEach((e) => {
    if (e.type === "parallel-fork") {
      canvas.appendChild(createSvgPath(`M ${e.parentPoint.x} ${e.parentPoint.y} V ${e.forkY}`, "bt-edge"));
      canvas.appendChild(createSvgPath(`M ${e.minX} ${e.forkY} H ${e.maxX}`, "bt-edge-bus"));
      const badgeW = 50;
      const badgeH = 13;
      canvas.appendChild(createSvgRect(e.parentPoint.x - badgeW / 2, e.forkY - badgeH / 2, badgeW, badgeH, 6.5, "bt-bus-badge"));
      canvas.appendChild(createSvgText(e.parentPoint.x, e.forkY + 3.2, t("PARALLEL"), "bt-bus-text"));
      e.children.forEach((ch) => {
        canvas.appendChild(createSvgPath(`M ${ch.x} ${e.forkY} V ${ch.y}`, "bt-edge"));
        canvas.appendChild(createSvgArrow(ch.x, ch.y, "down"));
      });
    } else if (e.type === "parallel-join") {
      e.children.forEach((ch) => {
        canvas.appendChild(createSvgPath(`M ${ch.x} ${ch.y} V ${e.joinY}`, "bt-edge"));
      });
      canvas.appendChild(createSvgPath(`M ${e.minX} ${e.joinY} H ${e.maxX}`, "bt-edge-bus"));
      const badgeW = 36;
      const badgeH = 13;
      canvas.appendChild(createSvgRect(e.exitPoint.x - badgeW / 2, e.joinY - badgeH / 2, badgeW, badgeH, 6.5, "bt-bus-badge"));
      canvas.appendChild(createSvgText(e.exitPoint.x, e.joinY + 3.2, t("JOIN"), "bt-bus-text"));
      canvas.appendChild(createSvgPath(`M ${e.exitPoint.x} ${e.joinY} V ${e.exitPoint.y}`, "bt-edge"));
    } else if (e.type === "if-join") {
      e.children.forEach((ch, idx) => {
        const isSkipped = Boolean(e.skippedChildren && e.skippedChildren[idx]);
        canvas.appendChild(createSvgPath(`M ${ch.x} ${ch.y} V ${e.joinY}`, `bt-edge ${isSkipped ? "bt-edge-skipped" : ""}`));
      });
      if (Math.abs(e.minX - e.maxX) > 1) {
        canvas.appendChild(createSvgPath(`M ${e.minX} ${e.joinY} H ${e.maxX}`, "bt-edge bt-edge-if-bus"));
      }
      canvas.appendChild(createSvgPath(`M ${e.exitPoint.x} ${e.joinY} V ${e.exitPoint.y}`, "bt-edge"));
    } else if (e.type === "sequence-step") {
      const midY = (e.from.y + e.to.y) / 2;
      const d = Math.abs(e.from.x - e.to.x) < 2
        ? `M ${e.from.x} ${e.from.y} V ${e.to.y}`
        : `M ${e.from.x} ${e.from.y} V ${midY} H ${e.to.x} V ${e.to.y}`;
      canvas.appendChild(createSvgPath(d, "bt-edge"));
      canvas.appendChild(createSvgArrow(e.to.x, e.to.y, "down"));
    } else if (e.type === "if-true" || e.type === "if-false") {
      const midY = (e.from.y + e.to.y) / 2;
      const midX = (e.from.x + e.to.x) / 2;
      const d = `M ${e.from.x} ${e.from.y} V ${midY} H ${e.to.x} V ${e.to.y}`;
      const isTrue = e.type === "if-true";
      canvas.appendChild(createSvgPath(d, `bt-edge ${e.isSkipped ? "bt-edge-skipped" : ""}`));
      canvas.appendChild(createSvgArrow(e.to.x, e.to.y, "down"));
      const badgeW = isTrue ? 40 : 42;
      const badgeH = 13;
      canvas.appendChild(createSvgRect(midX - badgeW / 2, midY - badgeH / 2, badgeW, badgeH, 3.5, `bt-branch-badge branch-${isTrue ? "true" : "false"}`));
      canvas.appendChild(createSvgText(midX, midY + 3.2, e.label, `bt-branch-text branch-${isTrue ? "true" : "false"}-text`));
    } else if (e.type === "loop-entry") {
      const midY = (e.from.y + e.to.y) / 2;
      const d = Math.abs(e.from.x - e.to.x) < 2
        ? `M ${e.from.x} ${e.from.y} V ${e.to.y}`
        : `M ${e.from.x} ${e.from.y} V ${midY} H ${e.to.x} V ${e.to.y}`;
      canvas.appendChild(createSvgPath(d, "bt-edge bt-edge-loop-entry"));
      canvas.appendChild(createSvgArrow(e.to.x, e.to.y, "down"));
    } else if (e.type === "loopback") {
      const centerX = e.from.x;
      const exitY = e.from.y;
      const splitY = exitY + 10;
      const targetX = e.to.x;
      const targetY = e.to.y;
      const railX = e.railX;

      const d = `M ${centerX} ${exitY} V ${splitY} C ${centerX} ${splitY + 8}, ${centerX + 6} ${splitY + 12}, ${centerX + 14} ${splitY + 12} H ${railX - 14} C ${railX - 6} ${splitY + 12}, ${railX} ${splitY + 8}, ${railX} ${splitY} V ${targetY + 12} C ${railX} ${targetY + 4}, ${railX - 6} ${targetY}, ${railX - 14} ${targetY} H ${targetX + 5}`;

      canvas.appendChild(createSvgPath(d, "bt-edge bt-edge-loop"));

      const arrow = document.createElementNS(ns, "polygon");
      arrow.setAttribute("class", "bt-loop-arrow");
      arrow.setAttribute("points", `${targetX + 6},${targetY - 3.5} ${targetX},${targetY} ${targetX + 6},${targetY + 3.5}`);
      canvas.appendChild(arrow);

      if (e.badge) {
        const midY = (splitY + targetY) / 2;
        const icon = e.kind === "while" ? "↻" : "↺";
        const textStr = `${icon} ${e.badge}`;
        const badgeW = Math.max(34, textStr.length * 6.5 + 12);
        const badgeH = 14;
        canvas.appendChild(createSvgRect(railX - badgeW / 2, midY - badgeH / 2, badgeW, badgeH, 7, "bt-loop-badge"));
        canvas.appendChild(createSvgText(railX, midY + 3.2, textStr, "bt-loop-text"));
      }
    }
  });

  // Entry marker at the top of root
  const rootNodeItem = laidNodes.find((item) => Number(item.node.index) === Number(treeRoot?.index));
  if (rootNodeItem) {
    const rx = rootNodeItem.x + rootNodeItem.w / 2;
    const ry = rootNodeItem.y;
    const entry = document.createElementNS(ns, "circle");
    entry.setAttribute("class", "bt-entry");
    entry.setAttribute("cx", String(rx));
    entry.setAttribute("cy", String(Math.max(4, ry - 8)));
    entry.setAttribute("r", "3");
    canvas.appendChild(entry);
    if (ry > 10) {
      canvas.appendChild(createSvgPath(`M ${rx} ${Math.max(6, ry - 6)} L ${rx} ${ry}`, "bt-edge"));
    }
  }

  // Draw Nodes on top of Edges
  laidNodes.forEach(({ node, x, y, w, h }) => {
    const status = aggregateNodeStatus(node, plan, resultMaps, runningIndex);
    const key = statusKey(status);
    const isRunning = isRunningNode(node, runningIndex);
    const isSkipped = skippedIndices.has(Number(node.index));
    const kindMeta = nodeKindMeta(node);
    const { title: titleText, meta: metaText } = nodeCardLabels(node, status, kindMeta);

    const g = document.createElementNS(ns, "g");
    g.setAttribute("class", `bt-node status-${key} kind-${kindMeta.kind}${isRunning ? " active" : ""}${isSkipped ? " status-skipped" : ""}`);
    g.setAttribute("transform", `translate(${x}, ${y})`);
    g.setAttribute("role", "button");
    g.style.cursor = "pointer";

    const title = document.createElementNS(ns, "title");
    title.textContent = `${nodeLabel(node)} · ${capabilityLabel(node)} · ${displayStatus(status)}`;

    const rect = document.createElementNS(ns, "rect");
    rect.setAttribute("class", "bt-node-box");
    rect.setAttribute("width", String(w));
    rect.setAttribute("height", String(h));
    rect.setAttribute("rx", "6");

    const accent = document.createElementNS(ns, "rect");
    accent.setAttribute("class", "bt-node-accent");
    accent.setAttribute("x", "0");
    accent.setAttribute("y", "4");
    accent.setAttribute("width", "2.5");
    accent.setAttribute("height", String(h - 8));
    accent.setAttribute("rx", "1.25");

    const badgeW = kindMeta.tag.length >= 6 ? 36 : kindMeta.tag.length >= 4 ? 26 : 22;
    const kindBadge = document.createElementNS(ns, "rect");
    kindBadge.setAttribute("class", "bt-node-kind-badge");
    kindBadge.setAttribute("x", "6");
    kindBadge.setAttribute("y", "5.5");
    kindBadge.setAttribute("width", String(badgeW));
    kindBadge.setAttribute("height", "11.5");
    kindBadge.setAttribute("rx", "2.5");

    const kindText = document.createElementNS(ns, "text");
    kindText.setAttribute("class", "bt-node-kind-text");
    kindText.setAttribute("x", String(6 + badgeW / 2));
    kindText.setAttribute("y", "13.8");
    kindText.setAttribute("text-anchor", "middle");
    kindText.textContent = kindMeta.tag;

    const titleX = 6 + badgeW + 5;
    const maxTitlePx = Math.max(20, w - titleX - 8);
    const nodeTitle = document.createElementNS(ns, "text");
    nodeTitle.setAttribute("class", "bt-node-title");
    nodeTitle.setAttribute("x", String(titleX));
    nodeTitle.setAttribute("y", "14.5");
    nodeTitle.setAttribute("text-anchor", "start");
    nodeTitle.textContent = fitTextToWidth(titleText, maxTitlePx, 9);

    const maxMetaPx = Math.max(20, w - 8 - 8);
    const nodeMeta = document.createElementNS(ns, "text");
    nodeMeta.setAttribute("class", "bt-node-meta");
    nodeMeta.setAttribute("x", "8");
    nodeMeta.setAttribute("y", "31");
    nodeMeta.setAttribute("text-anchor", "start");
    nodeMeta.textContent = fitTextToWidth(metaText, maxMetaPx, 7.5);

    g.append(title, rect, accent, kindBadge, kindText, nodeTitle, nodeMeta);
    g.addEventListener("click", () => onSelect(node, status, resultForNode(node, resultMaps)));
    canvas.appendChild(g);
  });

  return svg;
}

// Repeat count, while cap, do-node binding, or a one-line condition. Empty for
// plain sequence/parallel nodes so their meta line stays as it was.
export function nodeControlMeta(node) {
  if (!node) return "";
  if (node.repeatCount) return `×${node.repeatCount}`;
  if (node.maxIterations) return `≤${node.maxIterations}`;
  if (node.bind) return `→ ${node.bind}`;
  const condition = node.condition ?? node.conditionJson;
  if (condition === undefined || condition === "") return "";
  return typeof condition === "string" ? condition : JSON.stringify(condition);
}

export function nodeLabel(node) {
  if (node.call?.name) return node.call.name;
  if (node.opId) return node.opId;
  if (node.description) return node.description;
  const kind = String(node.kind || (node.children?.length ? "sequence" : "leaf"));
  return kind.charAt(0).toUpperCase() + kind.slice(1);
}

export function capabilityLabel(node) {
  const call = node?.call || {};
  return call.providerId || call.contractId || call.name || "pilot";
}

export function compactProvider(call) {
  const provider = String(call?.providerId || "");
  const contract = String(call?.contractId || "");
  const tail = contract ? contract.split("/").pop() : "";
  if (provider && tail) return `${provider}.${tail}`;
  return provider || tail || "call";
}

export function formatArgs(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value || {}, null, 2);
}

/// Per-render memo for aggregateNodeStatus, keyed by the result maps object
/// (buildResultMaps() returns a fresh one per render). The tree draws every
/// node and each one recursed through its whole subtree with a linear child
/// lookup, so a big plan cost O(n^2) or worse per frame.
export const nodeStatusMemo = new WeakMap();

export function nodeStatusCache(plan, resultMaps, runningIndex) {
  if (!resultMaps || typeof resultMaps !== "object") return null;
  let cache = nodeStatusMemo.get(resultMaps);
  if (!cache || cache.plan !== plan || cache.runningIndex !== runningIndex) {
    const byIndex = new Map();
    (plan?.nodes || []).forEach((item) => {
      const key = Number(item.index);
      // NaN never matched the Number(...) === Number(...) lookup; keep it that way.
      if (!Number.isNaN(key) && !byIndex.has(key)) byIndex.set(key, item);
    });
    cache = { plan, runningIndex, byIndex, status: new Map() };
    nodeStatusMemo.set(resultMaps, cache);
  }
  return cache;
}

export function aggregateNodeStatus(node, plan, resultMaps, runningIndex) {
  const cache = nodeStatusCache(plan, resultMaps, runningIndex);
  if (cache && node && cache.status.has(node)) return cache.status.get(node);
  const status = computeAggregateNodeStatus(node, plan, resultMaps, runningIndex, cache);
  if (cache && node) cache.status.set(node, status);
  return status;
}

export function computeAggregateNodeStatus(node, plan, resultMaps, runningIndex, cache) {
  const own = resultForNode(node, resultMaps);
  if (own?.state) {
    if (String(own.state).toUpperCase() === "RUNNING" && runningIndex === null) return "ENDED";
    return own.state;
  }
  if (isRunningNode(node, runningIndex)) return "RUNNING";
  const children = (node?.children || [])
    .map((idx) => (cache
      ? cache.byIndex.get(Number(idx))
      : (plan?.nodes || []).find((item) => Number(item.index) === Number(idx))))
    .filter(Boolean);
  if (!children.length) return "PENDING";
  const childStatuses = children.map((child) => statusKey(aggregateNodeStatus(child, plan, resultMaps, runningIndex)));
  if (childStatuses.includes("failed")) return "FAILED";
  if (childStatuses.includes("running")) return "RUNNING";
  if (childStatuses.length && childStatuses.every((s) => s === "success")) return "SUCCEEDED";
  return "PENDING";
}

export function pickRunningIndex(plan, nodeStateByIndex) {
  const callable = plan.nodes.filter((node) => node.call);
  const explicitRunningCall = callable.find((node) => nodeStateByIndex.get(node.index)?.state === "RUNNING");
  if (explicitRunningCall) return explicitRunningCall.index;
  const explicitRunningOperator = plan.nodes.find((node) => !node.call && nodeStateByIndex.get(node.index)?.state === "RUNNING");
  if (explicitRunningOperator) {
    const byIndex = new Map(plan.nodes.map((node) => [Number(node.index), node]));
    const activeLeaf = (node) => {
      if (node.call) return nodeStateByIndex.has(node.index) ? null : node;
      const children = (node.children || []).map((index) => byIndex.get(Number(index))).filter(Boolean);
      const runningChild = children.find((child) => nodeStateByIndex.get(child.index)?.state === "RUNNING");
      if (runningChild) return activeLeaf(runningChild);
      for (const child of children) {
        const pending = activeLeaf(child);
        if (pending) return pending;
      }
      return null;
    };
    return activeLeaf(explicitRunningOperator)?.index ?? explicitRunningOperator.index;
  }
  const firstPending = callable.find((node) => !nodeStateByIndex.has(node.index));
  return firstPending?.index ?? callable.at(-1)?.index ?? plan.rootIndex ?? 0;
}

export function isRunningNode(node, runningIndex) {
  return runningIndex !== null
    && runningIndex !== undefined
    && Number(node?.index) === Number(runningIndex);
}

export function durationForNode(node, status) {
  const result = nodeResult(node);
  const value = result?.durationMs ?? result?.duration_ms ?? result?.elapsedMs ?? result?.elapsed_ms;
  if (Number.isFinite(Number(value))) return `${(Number(value) / 1000).toFixed(2)}s`;
  const key = statusKey(status);
  if (key === "pending") return "-";
  if (key === "running") return t("running");
  return t("done");
}

export function startedForNode(node, status) {
  const result = nodeResult(node);
  const value = result?.startedAt || result?.started_at || result?.startTime || result?.start_time;
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function statusKey(status) {
  const raw = String(status || "pending").toLowerCase();
  if (raw === "succeeded" || raw === "success" || raw === "done" || raw === "completed") return "success";
  if (["failed", "failure", "error", "canceled", "cancelled", "timeout", "aborted"].includes(raw)) return "failed";
  if (["running", "in_progress", "active", "verifying", "paused"].includes(raw)) return "running";
  if (raw === "ended" || raw === "inactive") return "ended";
  return "pending";
}

export function recordHasTerminalBatch(record) {
  return Array.isArray(record?.batches) && record.batches.length > 0;
}

export function recordIsActive(record) {
  if (!record?.plan || recordHasTerminalBatch(record)) return false;
  if (!state.executorPlansReady) {
    if (state.taskStateStale) return false;
    return Object.values(record.nodeStates || {}).some(result => statusKey(result.state) === "running");
  }
  const planId = String(record.plan.planId || "");
  if (state.executorPlanIds.has(planId)) return true;
  return Number(state.executorMissingPolls.get(planId) || 0) < 2;
}

export async function refreshActivePlans() {
  const atlas = buildAtlasEndpoint(maybe("robotHost")?.value, maybe("atlasPort")?.value);
  if (!atlas) {
    state.executorPlansReady = false;
    state.executorPlans = [];
    state.executorPlanIds = new Set();
    renderActivePlans(t("Set Robot Host first."));
    return;
  }
  // A failed query can take longer than the 2 s poll interval (gRPC retries a
  // refused connection until its deadline), so never stack requests.
  if (state.activePlansInFlight) return;
  state.activePlansInFlight = true;
  const settings = { ...collectSettings(), atlasEndpoint: atlas };
  const result = await fetch("/api/executor/active-plans", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ settings }),
  }).then((response) => response.json()).catch((error) => ({
    available: false,
    count: 0,
    plans: [],
    reason: "client_unreachable",
    error: String(error),
  })).finally(() => {
    state.activePlansInFlight = false;
  });
  if (!result.available) {
    state.executorPlansReady = false;
    lastActivePlansSignature = "";
    renderGoalPanel();
    renderActivePlans({
      reason: result.reason || "unknown",
      endpoint: result.endpoint || atlas,
      detail: result.error || t("Executor query unavailable."),
    });
    return;
  }
  state.executorPlansReady = true;
  state.executorPlans = Array.isArray(result.plans) ? result.plans : [];
  state.executorPlanIds = new Set(state.executorPlans.map((plan) => String(plan.planId || "")));
  normalizedPlanRecords().forEach((record) => {
    const planId = String(record.plan?.planId || "");
    if (!planId || state.executorPlanIds.has(planId) || recordHasTerminalBatch(record)) {
      state.executorMissingPolls.set(planId, 0);
      return;
    }
    state.executorMissingPolls.set(planId, Number(state.executorMissingPolls.get(planId) || 0) + 1);
  });
  if (state.activePage !== "chat") {
    lastActivePlansSignature = "";
    return;
  }
  // The 2 s poll used to rebuild every tree even when nothing moved. Skip
  // the render when the executor snapshot and everything the poll feeds into
  // recordIsActive() (missing-poll counts saturate at 2) are unchanged;
  // events and user actions render on their own.
  const signature = JSON.stringify([
    state.executorPlans,
    normalizedPlanRecords().map((record) => {
      const planId = String(record.plan?.planId || "");
      return [planId, Math.min(2, Number(state.executorMissingPolls.get(planId) || 0))];
    }),
    state.selectedTaskId,
    state.followLatestTask,
  ]);
  if (signature === lastActivePlansSignature) return;
  lastActivePlansSignature = signature;
  renderActivePlans();
  renderPlan();
}

export let lastActivePlansSignature = "";

export function savedPlanStatusPill(status) {
  const pill = document.createElement("span");
  pill.className = `saved-plan-status status ${status === "Live status unconfirmed" ? "pending" : statusKey(status)}`;
  pill.textContent = t(status);
  return pill;
}

export function savedPlanRecord(record, groupKey, opened) {
  const details = document.createElement("details");
  details.className = "saved-plan-record";
  details.dataset.recordKey = `${groupKey}/${record.key || planRecordKey(record.plan)}`;
  details.open = opened.has(details.dataset.recordKey);
  const maps = buildResultMaps(record);
  const summary = document.createElement("summary");
  const label = document.createElement("span");
  label.className = "saved-plan-label";
  label.textContent = t("Plan {id} · round {round} · {calls} call(s)", {id:record.plan.planId, round:record.plan.round, calls:planCalls(record.plan).length});
  summary.append(label, savedPlanStatusPill(planRecordStatus(record, maps)));
  details.appendChild(summary);
  const nodes = document.createElement("div");
  nodes.className = "saved-plan-nodes";
  for (const node of record.plan.nodes) {
    const row = document.createElement("div");
    row.className = "saved-plan-node";
    const text = document.createElement("span");
    text.className = "saved-plan-node-name";
    text.textContent = node.description || node.call?.name || node.opId || node.kind;
    text.title = text.textContent;
    const nodeState = resultForNode(node, maps)?.state;
    row.append(text, savedPlanStatusPill(nodeState ? String(nodeState).toLowerCase() : "Live status unconfirmed"));
    if (node.call) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "call-detail-trigger";
      button.setAttribute("aria-haspopup", "dialog");
      button.textContent = t("View call details");
      // The row can outlive a re-render that found nothing changed, so read
      // the current record when clicked instead of the one captured here.
      const recordKey = record.key || planRecordKey(record.plan);
      button.onclick = () => {
        const current = normalizedPlanRecords().find(item => (item.key || planRecordKey(item.plan)) === recordKey) || record;
        const currentNode = current.plan.nodes.find(item => Number(item.index) === Number(node.index)) || node;
        showCallDetails({plan:current.plan, node:currentNode, op:null, record:current, source:"Saved execution record"});
      };
      row.appendChild(button);
    }
    nodes.appendChild(row);
  }
  details.appendChild(nodes);
  return details;
}

export function savedPlanGroup(title, records, groupKey, opened, emptyText) {
  const group = document.createElement("section");
  group.className = "saved-plan-task";
  const heading = document.createElement("h4");
  heading.textContent = title;
  heading.title = title;
  group.appendChild(heading);
  if (!records.length) {
    const empty = document.createElement("p");
    empty.className = "saved-plan-empty";
    empty.textContent = emptyText;
    group.appendChild(empty);
  }
  records.forEach(record => group.appendChild(savedPlanRecord(record, groupKey, opened)));
  return group;
}

export function renderSavedPlans() {
  const root = maybe("savedRtdlList");
  if (!root) return;
  const opened = new Set([...root.querySelectorAll("details[open]")].map(el => el.dataset.recordKey));
  const children = [];
  const records = normalizedPlanRecords();
  const tasks = [...(state.taskState?.tasks || [])].reverse();
  for (const task of tasks) {
    const ids = new Set((task.planIds || []).map(String));
    const owned = records.filter(record => ids.has(String(record.plan.planId)));
    children.push(savedPlanGroup(
      task.goal || task.taskId,
      owned,
      task.taskId,
      opened,
      t(ids.size ? "Plan ownership is known; tree details have not been received or are no longer saved." : "This task has not produced an RTDL plan."),
    ));
  }
  // Sessions saved before task ownership existed (or Pilot builds that do not
  // send it) still have plan records; list them instead of hiding them.
  if (!tasks.length && records.length) {
    children.push(savedPlanGroup(t("Plans without task information"), records, "untasked", opened, ""));
  }
  if (!children.length) {
    const empty = document.createElement("div");
    empty.className = "active-rtdl-empty";
    empty.textContent = t("No saved task plans in this conversation.");
    children.push(empty);
  }
  // The Executor poll re-renders every 2 s while the overview is open.
  const body = root.closest(".active-rtdl-modal-body");
  const scrollTop = body?.scrollTop || 0;
  if (replaceChildrenIfChanged(root, children) && body) body.scrollTop = scrollTop;
}

/// Rebuild `root` only when its markup would change, so a poll that brings
/// nothing new keeps the existing nodes, and a click landing between polls
/// still reaches its button.
export function replaceChildrenIfChanged(root, children) {
  const next = document.createElement(root.tagName);
  next.append(...children);
  if (next.innerHTML === root.innerHTML) return false;
  root.replaceChildren(...next.childNodes);
  return true;
}

export function renderActivePlans(error = "") {
  state.activePlansError = error;
  if (state.activePage !== "chat") return;
  const root = maybe("activeRtdlList");
  const count = maybe("activeRtdlCount");
  const modalSummary = maybe("activeRtdlModalSummary");
  if (!root || !count) return;
  clear(root);
  const button = maybe("openActiveRtdl");
  if (error) {
    // The count badge is a few characters wide; the reason goes in the
    // tooltip and the modal instead of a truncated word.
    count.textContent = "—";
    button?.setAttribute("title", `${t("Plan overview")}: ${t("Live Executor query failed")}`);
    if (modalSummary) modalSummary.textContent = t("Live Executor query failed");
    root.appendChild(executorErrorNotice(error));
    return;
  }
  const planCount = state.executorPlans.length;
  count.textContent = String(planCount);
  button?.setAttribute("title", t("Plan overview"));
  if (modalSummary) modalSummary.textContent = t(
    planCount === 1 ? "{count} live plan reported by Executor" : "{count} live plans reported by Executor",
    { count: planCount },
  );
  if (!state.executorPlans.length) {
    const row = document.createElement("div");
    row.className = "active-rtdl-empty";
    row.textContent = t("Executor reports no active RTDL plans.");
    root.appendChild(row);
    return;
  }
  state.executorPlans.forEach((plan) => {
    const card = document.createElement("article");
    card.className = `active-rtdl-card${plan.cancelled ? " canceling" : ""}`;
    const header = document.createElement("header");
    header.className = "active-rtdl-card-header";
    const body = document.createElement("div");
    const title = document.createElement("strong");
    title.textContent = plan.description || t("Plan {id}", { id: plan.planId });
    const meta = document.createElement("span");
    const runningOps = (plan.ops || []).filter((op) => op.state === "running").length;
    meta.textContent = t("plan {id} · {running}/{total} running", { id: plan.planId, running: runningOps, total: plan.opCount });
    body.append(title, meta);
    const statePill = document.createElement("span");
    statePill.className = `status ${plan.cancelled ? "ended" : "running"}`;
    statePill.textContent = plan.cancelled ? t("CANCELING") : t("RUNNING");
    header.append(body, statePill);
    card.appendChild(header);

    const ops = document.createElement("div");
    ops.className = "active-rtdl-ops";
    const planOps = Array.isArray(plan.ops) ? plan.ops : [];
    if (!planOps.length) {
      const empty = document.createElement("span");
      empty.className = "active-rtdl-empty";
      empty.textContent = t("No operation details reported.");
      ops.appendChild(empty);
    } else {
      planOps.forEach((op) => {
        const opRow = document.createElement("div");
        opRow.className = "active-rtdl-op";
        const opMain = document.createElement("div");
        opMain.className = "active-rtdl-op-main";
        const opTitle = document.createElement("strong");
        opTitle.textContent = op.description || t("Operation {id}", { id: op.op_id || "-" });
        const opMeta = document.createElement("span");
        opMeta.textContent = t("op {id} · {kind}", { id: op.op_id || "-", kind: op.kind || "do" });
        opMain.append(opTitle, opMeta);
        const target = document.createElement("div");
        target.className = "active-rtdl-op-target";
        target.textContent = op.provider_id || op.contract_id
          ? `${op.provider_id || "?"} · ${op.contract_id || t("operator")}`
          : t("operator node");
        const opState = document.createElement("span");
        const stateName = String(op.state || "pending").toLowerCase();
        opState.className = `status ${stateName}`;
        opState.textContent = t(stateName.toUpperCase());
        opRow.append(opMain, target, opState);
        ops.appendChild(opRow);
      });
    }
    card.appendChild(ops);
    root.appendChild(card);
  });
}

export const EXECUTOR_ERROR_TEXT = {
  atlas_unreachable: ["Cannot reach Atlas at {endpoint}.", "Check that Robonix is running on the robot (rbnx boot) and that Robot Host and the Atlas port are correct."],
  executor_not_registered: ["Atlas at {endpoint} has no Executor registered.", "Robonix is up but Executor has not started or has not registered its active-plan query yet."],
  executor_unreachable: ["Executor at {endpoint} is not responding.", "Executor is registered in Atlas but did not answer; it may be stopped or overloaded."],
  executor_error: ["Executor at {endpoint} rejected the query.", ""],
  client_unreachable: ["The local Robonix client server is not responding.", "Restart robonix-client and reload this page."],
};

// Explain which hop of the Executor query failed; the raw gRPC text stays
// available in a collapsed block for bug reports.
export function executorErrorNotice(error) {
  const info = typeof error === "string" ? { reason: "", detail: error } : error;
  const [headline, hint] = EXECUTOR_ERROR_TEXT[info.reason] || [];
  const box = document.createElement("div");
  box.className = "active-rtdl-empty error";
  box.setAttribute("role", "status");
  const title = document.createElement("strong");
  title.textContent = headline ? t(headline, { endpoint: info.endpoint || "-" }) : info.detail;
  box.appendChild(title);
  if (hint) {
    const help = document.createElement("p");
    help.textContent = t(hint);
    box.appendChild(help);
  }
  if (headline && info.detail) {
    const details = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = t("Technical details");
    const raw = document.createElement("code");
    raw.textContent = info.detail;
    details.append(summary, raw);
    box.appendChild(details);
  }
  const note = document.createElement("p");
  note.className = "active-rtdl-error-note";
  note.textContent = t("Saved plans below are local records and are still available.");
  box.appendChild(note);
  return box;
}

export function displayStatus(status) {
  return t(statusKey(status).toUpperCase());
}

// Last node shown in each detail pane. The args payload embeds translated
// status text, so an open popup has to be re-rendered after a language switch;
// renderPlan() intentionally leaves the live popup untouched in the meantime.
export const detailSelections = { live: null, history: null, call: null };

export function renderExecutionDetail(node, status, nodeState = null) {
  if (!maybe("activeProvider")) return;
  detailSelections.live = node ? { node, status, nodeState } : null;
  if (!node) {
    $("activeProvider").textContent = "-";
    $("activeStarted").textContent = "-";
    $("activeDuration").textContent = "-";
    renderDetailImage($("activeArgs"), null);
    $("activeArgs").textContent = t("Select an RTDL node to inspect its arguments and result.");
    return;
  }
  $("activeProvider").textContent = detailProvider(node);
  $("activeStarted").textContent = node ? startedForNode(node, status) : "-";
  $("activeDuration").textContent = node ? durationForNode(node, status) : "-";
  renderDetailArgs($("activeArgs"), node, status, nodeState);
}

export function renderDetailArgs(pre, node, status, nodeState) {
  const leaf = node?.call ? leafResultForDisplay(nodeState?.leafResult) : null;
  const image = leafOutputImage(leaf);
  renderDetailImage(pre, image);
  pre.textContent = formatArgs(detailPayload(node, status, nodeState, leafForDetailText(leaf, image)));
}

export function renderHistoryExecutionDetail(node, status, nodeState = null) {
  if (!maybe("historyActiveProvider")) return;
  detailSelections.history = node ? { node, status, nodeState } : null;
  if (maybe("historyExecutionDetailTitle")) {
    $("historyExecutionDetailTitle").textContent = node ? nodeLabel(node) : t("Node detail");
  }
  if (!node) {
    $("historyActiveProvider").textContent = "-";
    $("historyActiveStarted").textContent = "-";
    $("historyActiveDuration").textContent = "-";
    renderDetailImage($("historyActiveArgs"), null);
    $("historyActiveArgs").textContent = t("Select an RTDL node to inspect its arguments and result.");
    return;
  }
  $("historyActiveProvider").textContent = detailProvider(node);
  $("historyActiveStarted").textContent = startedForNode(node, status);
  $("historyActiveDuration").textContent = durationForNode(node, status);
  renderDetailArgs($("historyActiveArgs"), node, status, nodeState);
}

export function buildResultMaps(record = null) {
  const byIndex = new Map();
  const byCallId = new Map();
  const add = (result) => {
    if (!result) return;
    const idx = Number(result.nodeIndex);
    if (Number.isFinite(idx)) byIndex.set(idx, result);
    const callId = result.leafResult?.callId || result.callId;
    if (callId) byCallId.set(String(callId), result);
  };
  Object.values(record?.nodeStates || state.nodeStates || {}).forEach(add);
  (record?.batches || state.batches).forEach((batch) => (batch.results || []).forEach(add));
  return { byIndex, byCallId };
}

export function resultForNode(node, maps = buildResultMaps()) {
  if (!node) return null;
  const callId = node.call?.callId ? String(node.call.callId) : "";
  if (callId && maps.byCallId?.has(callId)) return maps.byCallId.get(callId);
  const indexed = maps.byIndex?.get(Number(node.index)) || null;
  if (!indexed) return null;
  if (!node.call) return indexed.leafResult ? { ...indexed, leafResult: null } : indexed;
  const resultCallId = indexed.leafResult?.callId || indexed.callId || "";
  return !resultCallId || String(resultCallId) === callId ? indexed : null;
}

export function nodeResult(node) {
  return resultForNode(node);
}

export function detailProvider(node) {
  if (!node) return "-";
  if (!node.call) return `${node.kind || "op"}${node.opId ? ` / ${node.opId}` : ""}`;
  return node.call.providerId || node.call.contractId || node.call.name || "call";
}

export function detailPayload(node, status, nodeState, leaf = leafResultForDisplay(nodeState?.leafResult)) {
  if (!node) return {};
  if (!node.call) {
    const payload = {
      kind: node.kind || "op",
      opId: node.opId || "",
      description: node.description || "",
      status: displayStatus(status),
      children: childRoles(node),
    };
    if (node.condition !== undefined) payload.condition = node.condition;
    else if (node.conditionJson) payload.condition = node.conditionJson;
    if (node.repeatCount) payload.repeatCount = node.repeatCount;
    if (node.maxIterations) payload.maxIterations = node.maxIterations;
    if (node.bind) payload.bind = node.bind;
    return payload;
  }
  return {
    call: {
      callId: node.call.callId || "",
      providerId: node.call.providerId || "",
      contractId: node.call.contractId || "",
      name: node.call.name || "",
      args: node.call.args || {},
    },
    result: leaf || null,
    state: nodeState?.state || displayStatus(status),
  };
}

// if: [then, optional else]; repeat/while: [body]. Other kinds have no roles,
// so their children stay a plain index list.
export function childRoles(node) {
  const children = node.children || [];
  if (node.kind === "if") {
    return children.map((index, i) => ({ role: i === 0 ? "then" : "else", index }));
  }
  if ((node.kind === "repeat" || node.kind === "while") && children.length) {
    return [{ role: "body", index: children[0] }];
  }
  return children;
}

export function planCalls(plan) {
  return (plan?.nodes || []).filter((node) => node.call);
}

export function executorNodeForOp(record, op) {
  const id = String(op?.op_id || op?.opId || "");
  return id ? record?.plan?.nodes.find(node => String(node.opId) === id) || null : null;
}

export function activePlanNode() {
  const record = scopedPlanRecords().find((item) => recordIsActive(item));
  if (!record) return null;
  const maps = buildResultMaps(record);
  const runningIndex = pickRunningIndex(record.plan, maps.byIndex);
  return record.plan.nodes.find((node) => node.index === runningIndex)
    || record.plan.nodes.find((node) => node.call)
    || null;
}

export function currentExecutionContext() {
  if (state.executorPlansReady) {
    const ids = taskPlanIds();
    const plans = state.executorPlans.filter(plan => ids.has(String(plan.planId)));
    const records = scopedPlanRecords();
    plans.sort((a, b) => {
      const running = plan => (plan.ops || []).some(op => String(op.state).toLowerCase() === "running");
      const order = plan => {
        const index = records.findIndex(record => String(record.plan.planId) === String(plan.planId));
        return index < 0 ? Number.MAX_SAFE_INTEGER : index;
      };
      return Number(running(b)) - Number(running(a)) || order(a) - order(b) || String(a.planId).localeCompare(String(b.planId));
    });
    const plan = plans[0];
    if (!plan) return null;
    const runningOp = (plan.ops || []).find((op) => String(op.state || "").toLowerCase() === "running") || null;
    const record = records.find((item) => String(item.plan?.planId || "") === String(plan.planId || ""));
    const node = runningOp && record ? executorNodeForOp(record, runningOp) : null;
    return {
      source: runningOp ? "Executor verified" : "Executor plan verified",
      plan,
      op: runningOp,
      node,
    };
  }
  if (state.taskStateStale) return null;
  const node = activePlanNode();
  return node ? { source: "Pilot stream estimate", plan: scopedPlanRecords().find(record => record.plan.nodes.includes(node))?.plan || null, op: null, node } : null;
}

export function appendGoalField(root, label, value) {
  const row = document.createElement("div");
  const key = document.createElement("span");
  const content = document.createElement("strong");
  content.title = String(value || "-");
  key.textContent = label;
  content.textContent = value || "-";
  row.append(key, content);
  root.appendChild(row);
}

export function renderTaskList() {
  const list = $("taskList");
  if (!list) return;
  const tasks = state.taskState?.tasks || [];
  const selected = selectedTask();
  const controls = maybe("taskScopeControls");
  if (controls) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "task-scope-button";
    button.textContent = t("Follow latest task");
    button.setAttribute("aria-pressed", String(state.followLatestTask));
    button.onclick = () => selectTask("");
    replaceChildrenIfChanged(controls, [button]);
  }
  if (!tasks.length) {
    list.hidden = true;
    clear(list);
    return;
  }
  list.hidden = false;
  const scrollTop = list.scrollTop;
  const focusedTaskId = list.contains(document.activeElement) ? document.activeElement.dataset.taskId : null;
  const rows = [];
  [...tasks].reverse().forEach((task) => {
    const statusKey = String(task.status || "").trim().toLowerCase();
    const row = document.createElement("button");
    row.type = "button";
    row.dataset.taskId = task.taskId;
    row.setAttribute("aria-pressed", String(task.taskId === selected?.taskId));
    row.className = `task-list-row ${statusKey}`;
    row.onclick = () => selectTask(task.taskId);
    const dot = document.createElement("span");
    dot.className = "task-list-dot";
    const goal = document.createElement("span");
    goal.className = "task-list-goal";
    goal.textContent = task.goal || task.taskId || t("task");
    goal.title = task.goal || "";
    const status = document.createElement("span");
    status.className = "task-list-status";
    status.textContent = t(task.status || "");
    row.append(dot, goal, status);
    rows.push(row);
  });
  if (!replaceChildrenIfChanged(list, rows)) {
    if (state.followLatestTask) list.scrollTop = 0;
    return;
  }
  if (focusedTaskId) [...list.children].find(row => row.dataset.taskId === focusedTaskId)?.focus({ preventScroll: true });
  list.scrollTop = state.followLatestTask ? 0 : scrollTop;
}

export function showCallDetails(context) {
  const root = $("callDetailBody");
  clear(root);
  const fields = document.createElement("div");
  fields.className = "goal-call-grid";
  appendGoalField(fields, t("Provider"), context.node?.call?.providerId || context.op?.provider_id || context.op?.providerId);
  appendGoalField(fields, t("Contract"), context.node?.call?.contractId || context.op?.contract_id || context.op?.contractId);
  appendGoalField(fields, t("Plan / node"), `${context.plan?.planId || "-"} / ${context.op?.op_id || context.op?.opId || context.node?.opId || "-"}`);
  const source = document.createElement("p");
  source.textContent = t(context.source);
  const payload = document.createElement("pre");
  payload.className = "args";
  const record = context.record || normalizedPlanRecords().find(item => item.plan.planId === context.plan?.planId);
  const result = context.node && record ? resultForNode(context.node, buildResultMaps(record)) : null;
  detailSelections.call = result?.leafResult ? { context, leaf: result.leafResult } : null;
  const leaf = leafResultForDisplay(result?.leafResult);
  const image = leafOutputImage(leaf);
  payload.textContent = JSON.stringify({
    call: context.node?.call || context.op || null,
    result: result ? { ...result, leafResult: leafForDetailText(leaf, image) ?? result.leafResult } : null,
    plan: context.plan?.planId || null,
  }, null, 2);
  root.append(fields, source, payload);
  renderDetailImage(payload, image);
  const modal = $("callDetailModal");
  if (modal && !modal.open) {
    if (typeof modal.showModal === "function") modal.showModal();
    else modal.setAttribute("open", "");
  }
}

export function executionSummaries() {
  // Without task ownership the conversation's plans share one untasked group.
  const taskKey = selectedTask()?.taskId || "";
  const records = scopedPlanRecords();
  const ids = taskPlanIds();
  const terminal = value => {
    const status = String(value || "").toLowerCase();
    if (["succeeded", "success", "done", "completed"].includes(status)) return "completed";
    return ["failed", "canceled", "cancelled", "aborted", "timeout"].includes(status) ? status : null;
  };
  const key = context => `${context.plan.planId}/${context.node?.opId || context.op?.op_id || context.op?.opId || context.node?.call?.callId}`;
  const active = new Map();
  (state.executorPlansReady ? state.executorPlans : []).filter(plan => ids.has(String(plan.planId))).forEach(plan => {
    (plan.ops || []).forEach(op => active.set(`${plan.planId}/${op.op_id || op.opId}`, { plan, op }));
  });

  // Keep one complete call group for the plan the tree shows (the running one,
  // else the newest owned RTDL). Polling only updates these calls; a newer
  // plan record is what replaces the group.
  const record = displayPlanRecord(records);
  const previous = state.lastExecutionByTask.get(taskKey) || [];
  const maps = record ? buildResultMaps(record) : null;
  const summaries = (record ? planCalls(record.plan) : []).map(node => {
    const activeCall = active.get(`${record.plan.planId}/${node.opId}`);
    const result = resultForNode(node, maps);
    const liveState = String(activeCall?.op?.state || "").toLowerCase();
    const savedState = String(result?.state || "").toLowerCase();
    const retained = previous.find(item => item.context.record?.key === record.key && key(item.context) === `${record.plan.planId}/${node.opId}`);
    const observed = retained && retained.label !== "pending";
    const label = terminal(savedState) || terminal(liveState) || terminal(retained?.label)
      || (["verifying", "paused"].includes(liveState) ? liveState : null)
      || (["verifying", "paused"].includes(savedState) ? savedState : null)
      || (liveState === "running"
        || (!state.executorPlansReady && !state.taskStateStale && savedState === "running") ? "Executing now" : null)
      || (result?.leafResult ? (result.leafResult.success ? "completed" : "failed") : null)
      || liveState || null
      || (savedState === "running" || observed || record.batches?.length ? "Live status unconfirmed" : "pending");
    return {
      context: {
        plan: record.plan,
        node,
        op: activeCall?.op || retained?.context.op || null,
        record,
        source: activeCall ? "Executor verified" : "Saved execution record",
      },
      label,
    };
  });

  // Until a tree arrives, retain concrete Executor calls without guessing children.
  if (!record) {
    for (const { plan, op } of active.values()) {
      if (!ids.has(String(plan.planId)) || op.kind !== "do") continue;
      summaries.push({
        context: { plan, op, node: null, record: null, source: "Executor verified" },
        label: String(op.state || "").toLowerCase() === "running" ? "Executing now" : terminal(op.state) || String(op.state || "pending").toLowerCase(),
      });
    }
  }

  if (!record && !summaries.length) {
    summaries.push(...previous.filter(item => ids.has(String(item.context.plan.planId))).map(item => ({
      ...item, label: terminal(item.label) || "Live status unconfirmed",
    })));
  }

  summaries.sort((left, right) => {
    const leftRunning = left.label === "Executing now" ? 1 : 0;
    const rightRunning = right.label === "Executing now" ? 1 : 0;
    if (leftRunning !== rightRunning) return rightRunning - leftRunning;
    const sequence = item => {
      const result = maps && item.context.node
        ? resultForNode(item.context.node, maps)
        : null;
      return Number(result?.clientResultSequence || 0);
    };
    return sequence(right) - sequence(left);
  });
  state.lastExecutionByTask.set(taskKey, summaries);
  return summaries;
}

export function renderGoalPanel() {
  renderTaskList();
  const summaries = executionSummaries();
  const ids = taskPlanIds();
  const planExecuting = state.executorPlansReady && state.executorPlans.some(plan => ids.has(String(plan.planId)));
  document.querySelectorAll("[data-goal-preview]").forEach(goal => {
    const scrollTop = goal.scrollTop;
    clear(goal);
    (summaries.length ? summaries : [null]).forEach(summary => {
      const context = summary?.context || null;
      const card = document.createElement("div");
      card.className = "goal-card";
      const executionStatus = document.createElement("span");
      executionStatus.className = "execution-summary-status";
      executionStatus.dataset.status = summary?.label || "idle";
      executionStatus.textContent = t(summary?.label || "idle");
      const heading = document.createElement("div");
      heading.className = "execution-heading";
      heading.appendChild(executionStatus);
      card.appendChild(heading);
      const title = document.createElement("strong");
      title.textContent = context?.node?.call?.name || context?.op?.description || context?.plan?.description
        || t(planExecuting ? "Plan executing; waiting for call information." : "No calls yet.");
      title.title = title.textContent;
      const fields = document.createElement("div");
      fields.className = "goal-call-grid";
      if (context) {
        appendGoalField(fields, t("Provider"), context?.op?.provider_id || context?.op?.providerId || context?.node?.call?.providerId || t("Not provided"));
        appendGoalField(fields, t("Contract"), context?.op?.contract_id || context?.op?.contractId || context?.node?.call?.contractId || t("Not provided"));
        appendGoalField(fields, t("Plan / node"), `${context?.plan?.planId || "-"} / ${context?.op?.op_id || context?.op?.opId || context?.node?.opId || "-"}`);
      }
      card.append(title);
      if (context) card.appendChild(fields);
      if (context) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "call-detail-trigger";
        button.setAttribute("aria-label", t("View call details"));
        button.setAttribute("aria-haspopup", "dialog");
        button.setAttribute("aria-controls", "callDetailModal");
        button.textContent = t("View call details");
        button.onclick = () => showCallDetails(context);
        card.appendChild(button);
      }
      goal.appendChild(card);
    });
    goal.scrollTop = scrollTop;
  });
}
