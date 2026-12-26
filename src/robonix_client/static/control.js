/// Control page: full-screen main camera with automatic auxiliary sensors
/// (other cameras, LiDAR, GNSS), custom HUD popovers, and a bidirectional
/// virtual joystick synced with keyboard and touch input.

const CONTROL_JOYSTICK_DEADZONE = 0.12;

const gatewayControl = {
  request: null,
  timer: null,
  nextPollAt: 0,
  cameraTimer: null,
  catalog: null,
  controllers: [],
  controller: null,
  speedPreset: "safe",
  drive: null,
  stopping: false,
  pausedByVisibility: false,
  stageHost: "control",
  lidarRange: null,
  openPopover: null,
  panelTab: null,
  mobileRailOpen: false,
  desktopRailOpen: true,
  mobileRailCount: 0,
  sensorViews: new Map(),
  get prefs() { return workspacePreferences(); },
};

function isControlMobileViewport() {
  return typeof window !== "undefined" && window.innerWidth <= 960;
}

function isTouchControlUi() {
  if (typeof window === "undefined") return false;
  return Boolean(window.matchMedia?.("(pointer: coarse)").matches || window.innerWidth <= 960);
}

function controlSyncMobileRailUi() {
  const root = gatewayById("gatewayControl");
  const rail = gatewayById("controlSensorRail");
  const toggle = gatewayById("controlRailToggle");
  const label = gatewayById("controlRailToggleLabel");
  const count = gatewayControl.mobileRailCount || 0;
  const mobile = isControlMobileViewport();
  const hasRail = count > 0;
  const expanded = mobile ? Boolean(gatewayControl.mobileRailOpen) : Boolean(gatewayControl.desktopRailOpen);
  if (root) {
    root.classList.toggle("mobile-rail-open", mobile && hasRail && expanded);
    root.classList.toggle("has-sensor-rail", hasRail && expanded);
  }
  if (rail) rail.hidden = !hasRail || !expanded;
  if (toggle) {
    toggle.hidden = !mobile || !hasRail;
    toggle.setAttribute("aria-expanded", String(expanded));
    toggle.classList.toggle("is-open", expanded);
  }
  if (label) {
    label.textContent = expanded ? t("Hide sensors") : t("Sensors ({count})", { count });
  }
}

const directionKeys = {
  KeyW: "forward", ArrowUp: "forward", KeyS: "back", ArrowDown: "back",
  KeyA: "left", ArrowLeft: "left", KeyD: "right", ArrowRight: "right",
  w: "forward", arrowup: "forward", s: "back", arrowdown: "back",
  a: "left", arrowleft: "left", d: "right", arrowright: "right",
};

// ── Pure helpers (also unit-tested directly) ───────────────────────────────

function controlEffectiveLimits(controller, speedPreset = gatewayControl.speedPreset) {
  const maxLinear = controller?.limits?.linear_x_max_mps ?? 0;
  const maxAngular = controller?.limits?.angular_z_max_rad_s ?? 0;
  const maxLateral = controller?.limits?.linear_y_max_mps ?? 0;
  if (speedPreset === "custom") {
    const speeds = gatewayControl.prefs.customSpeeds;
    const custom = controller?.id && Object.hasOwn(speeds, controller.id) ? speeds[controller.id] : null;
    if (custom && [custom.linear, custom.angular].every(value => Number.isFinite(value) && value >= 0)
        && (custom.lateral === undefined || (Number.isFinite(custom.lateral) && custom.lateral >= 0))) {
      return { linear: Math.min(custom.linear, maxLinear), angular: Math.min(custom.angular, maxAngular),
        lateral: Math.min(custom.lateral ?? 0, maxLateral) };
    }
    speedPreset = "safe";
  }
  const fraction = speedPreset === "fast" ? 1 : speedPreset === "medium" ? 0.65 : 0.3;
  return {
    linear: Math.min(maxLinear * fraction, speedPreset === "safe" ? 0.25 : maxLinear),
    lateral: Math.min(maxLateral * fraction, speedPreset === "safe" ? 0.25 : maxLateral),
    angular: Math.min(maxAngular * fraction, speedPreset === "safe" ? 0.5 : maxAngular),
  };
}

function controlJoystickVectorFromKeys(keys) {
  const directions = keys instanceof Set ? keys : new Set(keys ? keys.values() : []);
  const linear = Number(directions.has("forward")) - Number(directions.has("back"));
  const angular = Number(directions.has("left")) - Number(directions.has("right"));
  let visualX = -angular;
  let visualY = -linear;
  const mag = Math.hypot(visualX, visualY);
  if (mag > 1) {
    visualX /= mag;
    visualY /= mag;
  }
  const activeDirs = [];
  if (linear > 0) activeDirs.push("forward");
  if (linear < 0) activeDirs.push("back");
  if (angular > 0) activeDirs.push("left");
  if (angular < 0) activeDirs.push("right");
  return { linear, angular, visualX, visualY, activeDirs };
}

function controlJoystickVectorFromPointer(dx, dy, maxRadius, deadzone = CONTROL_JOYSTICK_DEADZONE) {
  const radius = Math.max(1, Number(maxRadius) || 1);
  const dist = Math.hypot(dx, dy);
  const normDist = Math.min(1, dist / radius);
  if (dist < 1e-6 || normDist <= deadzone) {
    return {
      linear: 0,
      angular: 0,
      visualX: dist < 1e-6 ? 0 : (dx / radius),
      visualY: dist < 1e-6 ? 0 : (dy / radius),
      activeDirs: [],
    };
  }
  const scaled = (normDist - deadzone) / (1 - deadzone);
  const response = scaled * scaled;
  const ux = dx / dist;
  const uy = dy / dist;
  const linear = Number((-uy * response).toFixed(4));
  const angular = Number((-ux * response).toFixed(4));
  const activeDirs = [];
  if (linear > 0.32) activeDirs.push("forward");
  if (linear < -0.32) activeDirs.push("back");
  if (angular > 0.32) activeDirs.push("left");
  if (angular < -0.32) activeDirs.push("right");
  return {
    linear,
    angular,
    visualX: ux * normDist,
    visualY: uy * normDist,
    activeDirs,
  };
}

function controlJoystickMoveDirection(linear, angular, threshold = 0.45) {
  if (Math.max(Math.abs(linear), Math.abs(angular)) < threshold) return null;
  if (Math.abs(linear) >= Math.abs(angular)) {
    return linear > 0 ? "forward" : "back";
  }
  return angular > 0 ? "left" : "right";
}

// ── Preferences & HUD options ──────────────────────────────────────────────

function controlApplyPrefsToDom() {
  const root = gatewayById("gatewayControl");
  if (!root) return;
  gatewayControl.speedPreset = gatewayControl.prefs.speedPreset;
  root.classList.toggle("dual-joystick", gatewayControl.prefs.joystickMode === "dual");
  const turn = gatewayById("controlTurnJoystick");
  if (turn) turn.hidden = gatewayControl.prefs.joystickMode !== "dual";
  for (const el of root.querySelectorAll("#controlJoystick .control-jdir.left, #controlJoystick .control-jdir.right")) {
    el.textContent = gatewayControl.prefs.joystickMode === "dual" ? (el.dataset.dir === "left" ? "←" : "→") : (el.dataset.dir === "left" ? "A" : "D");
  }
}

// ── Popovers, Custom Dropdown & Drawer ─────────────────────────────────────

function controlSyncPopoverUi() {
  const open = gatewayControl.openPopover;
  const pairs = [
    ["controller", "gatewayControllerTrigger", "gatewayControllerMenu"],
    ["options", "controlOptionsBtn", "controlOptionsPopover"],
  ];
  for (const [name, triggerId, menuId] of pairs) {
    const isOpen = open === name;
    const trigger = gatewayById(triggerId);
    const menu = gatewayById(menuId);
    if (trigger) {
      trigger.setAttribute("aria-expanded", String(isOpen));
      trigger.classList.toggle("is-open", isOpen);
    }
    if (menu) menu.hidden = !isOpen;
  }

}

function controlTogglePopover(name) {
  gatewayControl.openPopover = gatewayControl.openPopover === name ? null : name;
  if (gatewayControl.openPopover === "options") controlRenderOptionsPopover();
  if (gatewayControl.openPopover === "controller") controlRenderControllerMenu();
  controlSyncPopoverUi();
}

function controlClosePopovers(refocusArea = false) {
  const hadOpen = Boolean(gatewayControl.openPopover);
  gatewayControl.openPopover = null;
  controlSyncPopoverUi();
  if (refocusArea && hadOpen && gatewayControl.drive) {
    gatewayById("gatewayControl")?.focus({ preventScroll: true });
  }
  return hadOpen;
}

// ── Virtual Joystick & Drive Control ───────────────────────────────────────

function controlCanStrafe(controller) {
  return controller?.control_mode !== "move" && controller?.limits?.linear_y_max_mps > 0;
}

function controlJoystickTravelRadius(joystick) {
  const thumb = joystick.querySelector(".control-joystick-thumb");
  const diameter = joystick.clientWidth || 132;
  const thumbDiameter = thumb?.clientWidth || 48;
  return Math.max(1, (diameter - thumbDiameter) / 2 - 1);
}

function controlSetJoystickDeadzone(joystick, radius) {
  const deadzone = joystick.querySelector(".control-joystick-deadzone");
  if (!deadzone) return;
  const diameter = `${(radius * 2 * CONTROL_JOYSTICK_DEADZONE).toFixed(1)}px`;
  deadzone.style.width = diameter;
  deadzone.style.height = diameter;
}

function controlSetJoystickPointerOffset(joystick, origin) {
  const rect = joystick.getBoundingClientRect();
  const dx = origin.x - (rect.left + rect.width / 2);
  const dy = origin.y - (rect.top + rect.height / 2);
  joystick.style.transform = `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px)`;
}

function controlHeadingFeedback(controller) {
  if (!controlCanStrafe(controller) || !controller.provider_id) return null;
  const maxFeedbackAgeMs = 2000;
  let feedback = null;
  for (const sub of gatewayControl.sensorViews.values()) {
    if (sub.source.kind !== "odometry" || sub.source.provider_id !== controller.provider_id) continue;
    // Two odometry streams on the same provider need an explicit pairing.
    if (feedback || sub.source.status !== "ready" || !sub.sample?.frame_id ||
        !sub.sample.child_frame_id) return null;
    if (Date.now() - sub.receivedAt >= maxFeedbackAgeMs ||
        sub.source.sample_age_s * 1000 >= maxFeedbackAgeMs) return null;
    const angles = gatewayEuler(sub.sample.orientation);
    if (!angles) return null;
    feedback = { sub, frame: sub.sample.frame_id, child: sub.sample.child_frame_id, yaw: angles.yaw };
  }
  return feedback;
}

function controlTurnCommand(stick, controller) {
  if (!stick.anchor) return stick.vector.angular;
  const current = controlHeadingFeedback(controller);
  const anchor = stick.anchor;
  if (!current || current.sub !== anchor.sub || current.frame !== anchor.frame || current.child !== anchor.child) {
    stick.headingLost = true;
  }
  if (stick.headingLost) return 0;
  const { linear, angular } = stick.vector;
  const strength = Math.min(1, Math.hypot(linear, angular));
  if (!strength) return 0;
  const error = anchor.yaw + Math.atan2(angular, linear) - current.yaw;
  const shortest = Math.atan2(Math.sin(error), Math.cos(error));
  if (Math.abs(shortest) < Math.PI / 90) return 0;
  return strength * Math.max(-1, Math.min(1, shortest / (Math.PI / 2)));
}

function controlCurrentVector(drive) {
  if (!drive) return { linear: 0, angular: 0, visualX: 0, visualY: 0, activeDirs: [] };
  const keyboard = controlJoystickVectorFromKeys(drive.keys);
  if (gatewayControl.prefs.joystickMode !== "dual") return drive.pointerVector || keyboard;
  const left = drive.dualPointers?.move;
  const right = drive.dualPointers?.turn;
  const linear = left ? left.vector.linear : keyboard.linear;
  const lateral = left && controlCanStrafe(drive.controller) ? left.vector.angular : 0;
  const angular = right ? controlTurnCommand(right, drive.controller) : keyboard.angular;
  return { linear, lateral, angular, visualX: -lateral, visualY: -linear,
    activeDirs: [linear > 0 ? "forward" : linear < 0 ? "back" : null,
      angular > 0 ? "left" : angular < 0 ? "right" : null].filter(Boolean) };
}

function controlSyncJoystickVisual() {
  const joystick = gatewayById("controlJoystick");
  const thumb = gatewayById("controlJoystickThumb");
  const vectorEl = gatewayById("controlJoystickVector");
  if (!joystick || !thumb) return;


  const controller = gatewayControl.controller;
  const drive = gatewayControl.drive;
  const armed = Boolean(drive);
  const moveMode = controller?.control_mode === "move";
  const vec = controlCurrentVector(drive);
  const moving = armed && (Math.abs(vec.linear) > 0 || Math.abs(vec.lateral || 0) > 0 || Math.abs(vec.angular) > 0);
  const dragging = Boolean(drive?.pointerId != null || drive?.dualPointers?.move);

  joystick.classList.toggle("longitudinal-only", gatewayControl.prefs.joystickMode === "dual" && !controlCanStrafe(controller));
  joystick.setAttribute("aria-disabled", String(!controller || gatewayControl.stopping));
  joystick.classList.toggle("is-armed", armed);
  joystick.classList.toggle("is-active", moving);
  joystick.classList.toggle("is-dragging", dragging);
  joystick.classList.toggle("is-move-mode", moveMode);

  const ringRadius = controlJoystickTravelRadius(joystick);
  controlSetJoystickDeadzone(joystick, ringRadius);
  const tx = Number((vec.visualX * ringRadius).toFixed(1));
  const ty = Number((vec.visualY * ringRadius).toFixed(1));
  thumb.style.transform = `translate(${tx}px, ${ty}px)`;

  if (vectorEl) {
    const length = Math.hypot(tx, ty);
    if (length > 2) {
      const angle = Math.atan2(ty, tx) * 180 / Math.PI;
      vectorEl.style.width = `${length.toFixed(1)}px`;
      vectorEl.style.transform = `translateY(-50%) rotate(${angle.toFixed(1)}deg)`;
      vectorEl.style.opacity = "1";
    } else {
      vectorEl.style.width = "0px";
      vectorEl.style.opacity = "0";
    }
  }

  const activeSet = new Set(vec.activeDirs);
  for (const dirEl of joystick.querySelectorAll(".control-jdir")) {
    const direction = dirEl.dataset.dir;
    const lateral = gatewayControl.prefs.joystickMode === "dual" && (direction === "left" || direction === "right");
    dirEl.classList.toggle("is-active", armed && (lateral
      ? (direction === "left" ? (vec.lateral || 0) > 0 : (vec.lateral || 0) < 0)
      : activeSet.has(direction)));
  }

  const turn = gatewayById("controlTurnJoystick");
  const turnThumb = gatewayById("controlTurnJoystickThumb");
  const turnVector = gatewayById("controlTurnJoystickVector");
  if (turn && turnThumb) {
    const stick = drive?.dualPointers?.turn;
    const heading = stick ? Boolean(stick.anchor) : Boolean(controlHeadingFeedback(controller));
    turn.classList.toggle("heading-stick", heading);
    const turnLabel = t(heading ? "Point to turn relative to the starting heading" : "Rotation joystick");
    turn.setAttribute("aria-label", turnLabel);
    turn.title = turnLabel;
    const radius = controlJoystickTravelRadius(turn);
    controlSetJoystickDeadzone(turn, radius);
    const tx2 = (stick?.vector.visualX ?? -vec.angular) * radius;
    const ty2 = (stick?.vector.visualY || 0) * radius;
    const length = Math.hypot(tx2, ty2);
    turn.setAttribute("aria-disabled", String(!controller || gatewayControl.stopping));
    turn.classList.toggle("is-armed", armed);
    turn.classList.toggle("is-active", armed && Math.abs(vec.angular) > 0);
    turn.classList.toggle("is-dragging", Boolean(drive?.dualPointers?.turn));
    turn.classList.toggle("is-move-mode", moveMode);
    turnThumb.style.transform = `translate(${tx2.toFixed(1)}px, ${ty2.toFixed(1)}px)`;
    if (turnVector) {
      turnVector.style.width = `${length.toFixed(1)}px`;
      turnVector.style.transform = `translateY(-50%) rotate(${Math.atan2(ty2, tx2) * 180 / Math.PI}deg)`;
      turnVector.style.opacity = length > 2 ? "1" : "0";
    }
    for (const dirEl of turn.querySelectorAll(".control-jdir")) {
      dirEl.classList.toggle("is-active", armed && (stick?.vector.activeDirs || vec.activeDirs).includes(dirEl.dataset.dir));
    }
  }

}

function updateGatewayDriveButton() {
  const button = gatewayById("gatewayDrive");
  const armed = Boolean(gatewayControl.drive);
  button.disabled = gatewayControl.stopping || (!gatewayControl.controller && !armed);
  const locked = gatewayControl.lockedControllers?.[0];
  button.title = !gatewayControl.controller && locked ? t(controllerLockReason(locked)) : "";
  if (!armed && !gatewayControl.stopping) {
    const controller = gatewayControl.controller || locked;
    const pending = controller && getPendingMove(controller);
    if (pending) gatewayById("gatewayDriveStatus").textContent = t(pendingMoveMessage(pending));
  }
  const label = button.querySelector(".control-arm-label");
  const touchUi = isTouchControlUi();
  const text = touchUi
    ? t(armed ? "Exit teleop" : "Touch teleop")
    : t(armed ? "Exit keyboard teleoperation" : "Keyboard teleoperation");
  if (label) label.textContent = text;
  else button.textContent = text;
  button.setAttribute("aria-pressed", String(armed));
  gatewayById("gatewayDriveHelp").hidden = !armed || touchUi;

  const stopBtn = gatewayById("gatewayStop");
  if (stopBtn) {
    stopBtn.disabled = !armed || gatewayControl.drive.mode === "move";
    stopBtn.title = gatewayControl.controller?.control_mode === "move" ? t("Bounded steps do not support cancellation") : t("Stop");
  }

  const speedGroup = gatewayById("gatewaySpeedGroup");
  const speedDisabled = !gatewayControl.controller || gatewayControl.controller.control_mode === "move";
  if (speedGroup) {
    for (const btn of speedGroup.querySelectorAll(".control-speed-btn")) {
      btn.disabled = speedDisabled;
      const active = btn.dataset.speed === gatewayControl.speedPreset;
      btn.classList.toggle("on", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  }
  const customSpeed = gatewayById("gatewayCustomSpeedRow");
  if (customSpeed) customSpeed.hidden = speedDisabled || gatewayControl.speedPreset !== "custom";
  const select = gatewayById("gatewayControllerSelect");
  if (select) select.disabled = armed;
  const trigger = gatewayById("gatewayControllerTrigger");
  if (trigger) trigger.disabled = armed;

  controlSyncJoystickVisual();
}

function controlCloseDriveWs(drive) {
  clearTimeout(drive.wsConnectTimer);
  drive.wsConnectTimer = null;
  const socket = drive.ws;
  if (!socket) return;
  drive.ws = null;
  drive.wsReady = false;
  try {
    socket.close(1000);
  } catch (_) {
    // Ignore already-closed sockets.
  }
}

function controlOpenDriveWs(drive) {
  const wsPath = drive.mode !== "move" && drive.controller?.command_ws_path
    ? gatewayPath(drive.controller.command_ws_path)
    : "";
  if (!wsPath || typeof WebSocket === "undefined") return;
  let socket;
  try {
    socket = new WebSocket(gatewayStreamUrl(wsPath));
  } catch (_) {
    drive.wsFailed = true;
    return;
  }
  drive.ws = socket;
  drive.wsReady = false;
  drive.wsFailed = false;
  drive.wsLastError = "";
  drive.wsConnectTimer = setTimeout(() => {
    if (drive.ws === socket && !drive.wsReady) {
      drive.wsFailed = true;
      controlCloseDriveWs(drive);
      if (gatewayControl.drive === drive) pumpGatewayDrive(drive);
    }
  }, 400);
  socket.onopen = () => {
    clearTimeout(drive.wsConnectTimer);
    drive.wsConnectTimer = null;
    if (drive.ws !== socket || gatewayControl.drive !== drive) {
      try { socket.close(1000); } catch (_) {}
      return;
    }
    try {
      socket.send(JSON.stringify({
        type: "arm",
        control_id: drive.controlId || getSessionId(),
        ...(drive.controller?.control_target ? { control_target: drive.controller.control_target } : {}),
      }));
      drive.wsReady = true;
      pumpGatewayDrive(drive);
    } catch (_) {
      drive.wsFailed = true;
      controlCloseDriveWs(drive);
      pumpGatewayDrive(drive);
    }
  };
  socket.onmessage = (event) => {
    if (drive.ws !== socket) return;
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch (_) {
      return;
    }
    if (payload?.type === "error") {
      drive.wsLastError = payload.detail || "";
      if ([400, 403, 404, 409, 422, 503].includes(Number(payload.status)) && gatewayControl.drive === drive) {
        const msg = drive.wsLastError;
        stopGatewayDrive(true);
        if (msg) gatewayById("gatewayDriveStatus").textContent = msg;
      }
    }
  };
  socket.onclose = socket.onerror = () => {
    if (drive.ws !== socket) return;
    clearTimeout(drive.wsConnectTimer);
    drive.wsConnectTimer = null;
    const wasReady = drive.wsReady;
    drive.ws = null;
    drive.wsReady = false;
    if (gatewayControl.drive !== drive) return;
    if (wasReady && drive.wsLastError) {
      const msg = drive.wsLastError;
      stopGatewayDrive(true);
      gatewayById("gatewayDriveStatus").textContent = msg;
      return;
    }
    drive.wsFailed = true;
    pumpGatewayDrive(drive);
  };
}

function driveCommand(drive, linear, angular, lateral = 0) {
  return fetch(drive.path, {
    method: "POST",
    headers: drive.headers,
    body: JSON.stringify({ linear_x: linear, angular_z: angular, ...(lateral ? { linear_y: lateral } : {}) }),
    keepalive: true,
  }).then(async (response) => {
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      throw new Error(body.detail || "");
    }
  });
}

function pumpGatewayDrive(drive) {
  if (drive.mode === "move") return;
  const active = gatewayControl.drive === drive;
  const vec = controlCurrentVector(drive);
  const moving = active && (Math.abs(vec.linear) > 0 || Math.abs(vec.lateral || 0) > 0 || Math.abs(vec.angular) > 0);
  if (drive.ws && drive.wsReady && drive.ws.readyState === WebSocket.OPEN) {
    if (!moving && !drive.sentMotion && !drive.stopRequested) {
      if (!active) {
        controlCloseDriveWs(drive);
        if (!drive.pending) {
          gatewayControl.stopping = false;
          updateGatewayDriveButton();
        }
      }
      return;
    }
    drive.sentMotion = moving;
    drive.stopRequested = false;
    const limits = controlEffectiveLimits(drive.controller);
    const payload = {
      linear_x: moving ? Number((vec.linear * limits.linear).toFixed(4)) : 0,
      angular_z: moving ? Number((vec.angular * limits.angular).toFixed(4)) : 0,
      ...(moving && (vec.lateral || 0) ? { linear_y: Number((vec.lateral * limits.lateral).toFixed(4)) } : {}),
    };
    try {
      drive.ws.send(JSON.stringify(payload));
      if (!active) {
        controlCloseDriveWs(drive);
        if (!drive.pending) {
          gatewayControl.stopping = false;
          updateGatewayDriveButton();
        }
      }
      return;
    } catch (_) {
      drive.wsFailed = true;
      controlCloseDriveWs(drive);
    }
  }
  if (drive.ws && !drive.wsReady && !drive.wsFailed) {
    if (!active) {
      controlCloseDriveWs(drive);
      if (!drive.pending) {
        gatewayControl.stopping = false;
        updateGatewayDriveButton();
      }
    }
    return;
  }
  if (drive.pending) return;
  if (!moving && !drive.sentMotion && !drive.stopRequested) return;
  drive.sentMotion = moving;
  drive.stopRequested = false;
  const limits = controlEffectiveLimits(drive.controller);
  drive.pending = driveCommand(
    drive,
    moving ? Number((vec.linear * limits.linear).toFixed(4)) : 0,
    moving ? Number((vec.angular * limits.angular).toFixed(4)) : 0,
    moving ? Number(((vec.lateral || 0) * limits.lateral).toFixed(4)) : 0,
  ).catch((error) => {
    if (gatewayControl.drive === drive) {
      stopGatewayDrive(true);
      if (error && error.message) gatewayById("gatewayDriveStatus").textContent = error.message;
    }
  }).finally(() => {
    drive.pending = null;
    const latest = controlCurrentVector(drive);
    const hasInput = Math.abs(latest.linear) > 0 || Math.abs(latest.lateral || 0) > 0 || Math.abs(latest.angular) > 0;
    if (drive.stopRequested || !hasInput) pumpGatewayDrive(drive);
    if (gatewayControl.drive !== drive && !drive.pending) {
      gatewayControl.stopping = false;
      updateGatewayDriveButton();
    }
  });
}

const pendingMoves = new Map();

function pendingMoveKey(controller) {
  return JSON.stringify(["robonix.pendingMove", state.settings.gatewayUrl, controller.provider_id || controller.id]);
}

function getPendingMove(controller) {
  const key = pendingMoveKey(controller);
  if (pendingMoves.has(key)) return pendingMoves.get(key);
  try { return JSON.parse(sessionStorage.getItem(key)); }
  catch (_) { return null; }
}

function savePendingMove(key, request) {
  pendingMoves.set(key, request);
  try {
    if (request) sessionStorage.setItem(key, JSON.stringify(request));
    else sessionStorage.removeItem(key);
  } catch (_) {}
}

function pendingMoveMessage(request) {
  const deployment = gatewayControl.catalog?.deployment_id;
  return deployment && deployment !== request.deployment_id
    ? "Gateway restarted. Verify the previous move before driving."
    : "Move result is unconfirmed. Verify the robot before driving.";
}

function gatewayDriveStep(drive, direction) {
  if (drive.mode !== "move" || drive.pending) return;
  const step = drive.controller.steps;
  if (!step || !drive.deploymentId) return;
  const command = direction === "forward" ? { forward_m: step.forward_m, rotate_deg: 0 }
    : direction === "back" ? { forward_m: -step.forward_m, rotate_deg: 0 }
      : direction === "left" ? { forward_m: 0, rotate_deg: step.rotate_deg }
        : { forward_m: 0, rotate_deg: -step.rotate_deg };
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), value => value.toString(16).padStart(2, "0")).join("");
  const request = { ...command, request_id: `${Date.now()}-${nonce}`, deployment_id: drive.deploymentId };
  const key = pendingMoveKey(drive.controller);
  savePendingMove(key, request);
  gatewayById("gatewayDriveStatus").textContent = t("Executing bounded step; cancellation is unavailable");
  drive.pending = fetch(drive.path, {
    method: "POST",
    headers: drive.headers,
    body: JSON.stringify(request),
  }).then(async (response) => {
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      if ([403, 404, 413, 422, 429].includes(response.status) || body.detail?.startsWith?.("Move was not submitted:")) {
        savePendingMove(key, null);
      }
      throw new Error(body.detail || t("Move rejected"));
    }
    savePendingMove(key, null);
    gatewayById("gatewayDriveStatus").textContent = t("Move completed");
  }).catch((error) => {
    if (gatewayControl.drive === drive) stopGatewayDrive(true);
    gatewayById("gatewayDriveStatus").textContent = error.message;
  }).finally(() => {
    drive.pending = null;
    if (!gatewayControl.drive) gatewayControl.stopping = false;
    updateGatewayDriveButton();
  });
}

function gatewayDrivePress(drive, key, direction) {
  if (drive.keys.has(key)) return;
  if (drive.mode === "move" && drive.pending) return;
  drive.keys.set(key, direction);
  controlSyncJoystickVisual();
  if (drive.mode !== "move") {
    pumpGatewayDrive(drive);
    return;
  }
  gatewayDriveStep(drive, direction);
}

function gatewayDriveRelease(drive, key) {
  if (!drive.keys.delete(key)) return;
  controlSyncJoystickVisual();
  if (drive.mode !== "move") pumpGatewayDrive(drive);
}

function armGatewayDrive() {
  if (gatewayControl.drive) return gatewayControl.drive;
  const controller = gatewayControl.controller;
  if (!controller || gatewayControl.stopping || document.hidden) return null;
  const pending = getPendingMove(controller);
  if (pending) {
    const message = t(pendingMoveMessage(pending)) + "\n\n" + t("Have you verified the previous move on the robot?");
    if (!window.confirm(message)) return null;
    savePendingMove(pendingMoveKey(controller), null);
  }
  const controlId = getSessionId();
  const drive = {
    controller,
    deploymentId: gatewayControl.catalog?.deployment_id,
    controlId,
    headers: { "Content-Type": "application/json", "X-Robonix-Control-ID": controlId,
      ...(controller.control_target ? { "X-Robonix-Control-Target": controller.control_target } : {}) },
    mode: controller.control_mode || "twist",
    keys: new Map(),
    pointerId: null,
    pointerOrigin: null,
    pointerVector: null,
    pointerMovedStep: null,
    dualPointers: { move: null, turn: null },
    sentMotion: false,
    stopRequested: false,
    pending: null,
    ws: null,
    wsReady: false,
    wsFailed: false,
    wsConnectTimer: null,
    wsLastError: "",
    path: gatewayPath(controller.command_path),
  };
  gatewayControl.drive = drive;
  gatewayById("gatewayDriveStatus").textContent = "";
  if (drive.mode !== "move") {
    controlOpenDriveWs(drive);
    drive.timer = setInterval(() => pumpGatewayDrive(drive), 100);
  }
  gatewayById("gatewayControl").focus({ preventScroll: true });
  updateGatewayDriveButton();
  return drive;
}

function stopGatewayDrive(failed = false) {
  const drive = gatewayControl.drive;
  if (!drive) return;
  gatewayControl.drive = null;
  drive.keys.clear();
  drive.pointerId = null;
  drive.pointerOrigin = null;
  drive.pointerVector = null;
  for (const id of ["controlJoystick", "controlTurnJoystick"]) {
    const joystick = gatewayById(id);
    if (joystick) joystick.style.transform = "";
  }
  drive.pointerMovedStep = null;
  drive.dualPointers = { move: null, turn: null };
  clearInterval(drive.timer);
  if (drive.mode !== "move") {
    drive.stopRequested = true;
    gatewayControl.stopping = true;
    pumpGatewayDrive(drive);
  } else {
    gatewayControl.stopping = Boolean(drive.pending);
  }
  gatewayById("gatewayDriveStatus").textContent = drive.mode === "move" && drive.pending
    ? t("Step is still executing; cancellation is unavailable")
    : failed ? t("Keyboard control disconnected") : "";
  updateGatewayDriveButton();
}

/// Dead-man stop for continuous control: zero velocity now, stay armed.
function haltGatewayDrive() {
  const drive = gatewayControl.drive;
  if (!drive || drive.mode === "move") return;
  drive.keys.clear();
  drive.pointerId = null;
  drive.pointerOrigin = null;
  drive.pointerVector = null;
  drive.pointerMovedStep = null;
  drive.dualPointers = { move: null, turn: null };
  for (const id of ["controlJoystick", "controlTurnJoystick"]) {
    const joystick = gatewayById(id);
    if (joystick) joystick.style.transform = "";
  }
  drive.stopRequested = true;
  controlSyncJoystickVisual();
  pumpGatewayDrive(drive);
}

// ── LiDAR 2D Radar & GNSS Trajectory Painters ──────────────────────────────

function controlLidarDirectionLabel(rx, ry) {
  if (Math.abs(rx) >= Math.abs(ry)) return rx >= 0 ? "Front" : "Rear";
  return ry >= 0 ? "Left" : "Right";
}

function controlAdaptiveLidarRange(pts, fallback = 8) {
  const count = pts.length / 2;
  if (!count) return fallback;
  const dists = [];
  const step = Math.max(1, Math.floor(count / 240));
  for (let i = 0; i < count; i += step) {
    const d = Math.hypot(pts[i * 2], pts[i * 2 + 1]);
    if (d > 0.05 && d <= (fallback || 12)) dists.push(d);
  }
  if (!dists.length) return fallback;
  dists.sort((a, b) => a - b);
  const p95 = dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.95))];
  const target = Math.max(1.6, p95 * 1.15);
  return [2, 3, 4, 6, 8, 12].find((r) => r >= target) || fallback || 12;
}

function controlCanvasPalette() {
  const light = typeof gatewayIsLightTheme === "function"
    ? gatewayIsLightTheme()
    : document.documentElement?.getAttribute("data-theme") === "light";
  return light ? {
    light: true,
    ringMajor: "rgba(15, 23, 42, 0.16)",
    ringMiniOuter: "rgba(15, 23, 42, 0.22)",
    ringMiniInner: "rgba(15, 23, 42, 0.1)",
    spokeMajor: "rgba(15, 23, 42, 0.16)",
    spokeMinor: "rgba(15, 23, 42, 0.06)",
    label: "rgba(51, 65, 85, 0.88)",
    wedgeStart: "rgba(124, 58, 237, 0.14)",
    wedgeEnd: "rgba(124, 58, 237, 0.02)",
    fwdLabel: "rgba(109, 40, 217, 0.95)",
    robotFill: "#7c3aed",
    dotNear: "rgba(225, 29, 72, 0.96)",
    dotMid: "rgba(217, 119, 6, 0.94)",
    dotFar: "rgba(8, 145, 178, 0.9)",
    vecNear: "rgba(225, 29, 72, 0.72)",
    vecMid: "rgba(217, 119, 6, 0.62)",
    haloNear: "rgba(225, 29, 72, 0.55)",
    cloudAxis: "rgba(124, 58, 237, 0.28)",
    cloudGrid: "rgba(15, 23, 42, 0.08)",
    cloudFwd: "rgba(124, 58, 237, 0.55)",
    cloudStops: [
      "rgba(37, 99, 235, 0.62)",
      "rgba(8, 145, 178, 0.9)",
      "rgba(22, 163, 74, 0.92)",
      "rgba(217, 119, 6, 0.95)",
      "rgba(225, 29, 72, 0.96)",
    ],
    mapCloud: "#059669",
    gnssEmptyRing: "rgba(15, 23, 42, 0.14)",
    gnssAxis: "rgba(15, 23, 42, 0.1)",
    gnssTrail: "#0284c7",
    gnssAccFill: "rgba(124, 58, 237, 0.14)",
    gnssAccStroke: "rgba(124, 58, 237, 0.55)",
    gnssValid: "#059669",
    gnssInvalid: "#64748b",
  } : {
    light: false,
    ringMajor: "rgba(255, 255, 255, 0.09)",
    ringMiniOuter: "rgba(255, 255, 255, 0.12)",
    ringMiniInner: "rgba(255, 255, 255, 0.06)",
    spokeMajor: "rgba(255, 255, 255, 0.1)",
    spokeMinor: "rgba(255, 255, 255, 0.04)",
    label: "rgba(156, 163, 175, 0.8)",
    wedgeStart: "rgba(170, 123, 236, 0.16)",
    wedgeEnd: "rgba(170, 123, 236, 0.02)",
    fwdLabel: "rgba(170, 123, 236, 0.95)",
    robotFill: "#aa7bec",
    dotNear: "rgba(251, 113, 133, 0.95)",
    dotMid: "rgba(251, 191, 36, 0.92)",
    dotFar: "rgba(34, 211, 238, 0.84)",
    vecNear: "rgba(251, 113, 133, 0.6)",
    vecMid: "rgba(251, 191, 36, 0.5)",
    haloNear: "rgba(251, 113, 133, 0.45)",
    cloudAxis: "rgba(170, 123, 236, 0.22)",
    cloudGrid: "rgba(255, 255, 255, 0.055)",
    cloudFwd: "rgba(170, 123, 236, 0.45)",
    cloudStops: [
      "rgba(96, 165, 250, 0.48)",
      "rgba(34, 211, 238, 0.88)",
      "rgba(163, 230, 53, 0.92)",
      "rgba(251, 191, 36, 0.94)",
      "rgba(251, 113, 133, 0.94)",
    ],
    mapCloud: "#34d399",
    gnssEmptyRing: "rgba(255, 255, 255, 0.08)",
    gnssAxis: "rgba(255, 255, 255, 0.06)",
    gnssTrail: "#38bdf8",
    gnssAccFill: "rgba(170, 123, 236, 0.16)",
    gnssAccStroke: "rgba(170, 123, 236, 0.5)",
    gnssValid: "#34d399",
    gnssInvalid: "#9ca3af",
  };
}

function drawControlLidarRadar(canvas, frame, isMain = false) {
  const context = gatewayFitCanvas(canvas);
  if (!context || !frame) return { minDist: null, minDir: null, count: 0, maxRange: 8 };
  const pal = controlCanvasPalette();
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const pad = isMain ? 40 : 10;
  const radius = Math.min(width, height) / 2 - pad;
  if (radius <= 6) return { minDist: null, minDir: null, count: 0, maxRange: 8 };

  const rawMax = frame.maxRange || 8;
  const maxRange = (isMain && gatewayControl.lidarRange)
    ? gatewayControl.lidarRange
    : controlAdaptiveLidarRange(frame.xy, rawMax);
  const scale = radius / maxRange;
  const cx = width / 2;
  const cy = height / 2;

  // Forward field-of-view wedge
  context.save();
  context.beginPath();
  context.moveTo(cx, cy);
  context.arc(cx, cy, radius, -Math.PI / 2 - 0.55, -Math.PI / 2 + 0.55);
  context.closePath();
  const wedge = context.createRadialGradient(cx, cy, 2, cx, cy, radius);
  wedge.addColorStop(0, pal.wedgeStart);
  wedge.addColorStop(1, pal.wedgeEnd);
  context.fillStyle = wedge;
  context.fill();
  context.restore();

  context.lineWidth = 1;
  if (isMain) {
    const step = maxRange <= 4 ? 1 : maxRange <= 8 ? 2 : 3;
    context.font = "10.5px 'JetBrains Mono', 'Noto Sans CJK SC', ui-monospace, SFMono-Regular, Menlo, monospace";
    for (let r = step; r <= maxRange + 0.05; r += step) {
      context.strokeStyle = pal.ringMajor;
      context.beginPath();
      context.arc(cx, cy, r * scale, 0, Math.PI * 2);
      context.stroke();
      context.fillStyle = pal.label;
      context.textAlign = "left";
      context.textBaseline = "bottom";
      context.fillText(`${r}m`, cx + 6, cy - r * scale + 11);
    }
  } else {
    // Mini radar: clean uncluttered concentric rings (no overlapping text labels).
    for (const frac of [0.34, 0.67, 1]) {
      context.strokeStyle = frac === 1 ? pal.ringMiniOuter : pal.ringMiniInner;
      context.beginPath();
      context.arc(cx, cy, radius * frac, 0, Math.PI * 2);
      context.stroke();
    }
  }

  for (let deg = 0; deg < 360; deg += 45) {
    const rad = deg * Math.PI / 180;
    context.strokeStyle = deg % 90 === 0 ? pal.spokeMajor : pal.spokeMinor;
    context.beginPath();
    context.moveTo(cx, cy);
    context.lineTo(cx + Math.cos(rad) * radius, cy + Math.sin(rad) * radius);
    context.stroke();
  }

  if (isMain) {
    context.fillStyle = pal.fwdLabel;
    context.font = "600 10.5px 'JetBrains Mono', 'Noto Sans CJK SC', ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "center";
    context.textBaseline = "bottom";
    context.fillText("FWD", cx, cy - radius - 8);
  } else {
    // Minimal FWD pip at top rim
    context.fillStyle = pal.fwdLabel;
    context.beginPath();
    context.arc(cx, cy - radius, 2.2, 0, Math.PI * 2);
    context.fill();
  }

  // ROS REP-103: +X forward (canvas up: -Y), +Y left (canvas left: -X).
  const pts = frame.xy;
  const count = pts.length / 2;
  let minDist = Infinity;
  let minRx = 0;
  let minRy = 0;
  const dotRadius = isMain ? 2.6 : 1.9;
  for (let i = 0; i < count; i += 1) {
    const rx = pts[i * 2];
    const ry = pts[i * 2 + 1];
    const dist = Math.hypot(rx, ry);
    if (dist < minDist) {
      minDist = dist;
      minRx = rx;
      minRy = ry;
    }
    if (dist > maxRange) continue;
    const px = cx - ry * scale;
    const py = cy - rx * scale;
    if (dist < 0.8) context.fillStyle = pal.dotNear;
    else if (dist < 1.8) context.fillStyle = pal.dotMid;
    else context.fillStyle = pal.dotFar;
    context.beginPath();
    context.arc(px, py, dotRadius, 0, Math.PI * 2);
    context.fill();
  }

  // Nearest obstacle vector highlight in expanded view (or proximity halo in mini)
  if (Number.isFinite(minDist) && minDist <= maxRange) {
    const nx = cx - minRy * scale;
    const ny = cy - minRx * scale;
    if (isMain && minDist < 3) {
      context.save();
      context.setLineDash([4, 4]);
      context.strokeStyle = minDist < 0.8 ? pal.vecNear : pal.vecMid;
      context.lineWidth = 1.2;
      context.beginPath();
      context.moveTo(cx, cy);
      context.lineTo(nx, ny);
      context.stroke();
      context.restore();
    } else if (!isMain && minDist < 0.8) {
      context.strokeStyle = pal.haloNear;
      context.lineWidth = 1.5;
      context.beginPath();
      context.arc(cx, cy, Math.max(10, minDist * scale), 0, Math.PI * 2);
      context.stroke();
    }
  }

  // Ego robot marker pointing UP.
  context.fillStyle = pal.robotFill;
  context.beginPath();
  context.moveTo(cx, cy - (isMain ? 9 : 6.5));
  context.lineTo(cx - (isMain ? 6 : 4.5), cy + (isMain ? 6 : 4.5));
  context.lineTo(cx, cy + (isMain ? 3 : 2));
  context.lineTo(cx + (isMain ? 6 : 4.5), cy + (isMain ? 6 : 4.5));
  context.closePath();
  context.fill();

  return {
    minDist: Number.isFinite(minDist) ? minDist : null,
    minDir: Number.isFinite(minDist) ? controlLidarDirectionLabel(minRx, minRy) : null,
    count,
    maxRange,
  };
}

function controlBuildCloudFrame(xyz) {
  const total = xyz.length / 3;
  const stride = Math.max(1, Math.ceil(total / 6000));
  const packed = [];
  const dists = [];
  const zs = [];
  let minDist = Infinity;
  let minRx = 0;
  let minRy = 0;
  for (let i = 0; i < total; i += stride) {
    const x = xyz[i * 3];
    const y = xyz[i * 3 + 1];
    const z = xyz[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    const d = Math.hypot(x, y);
    if (d > 0.12 && d < minDist) {
      minDist = d;
      minRx = x;
      minRy = y;
    }
    packed.push(x, y, z);
    dists.push(d);
    zs.push(z);
  }
  dists.sort((a, b) => a - b);
  zs.sort((a, b) => a - b);
  const n = zs.length;
  const p95R = n ? dists[Math.min(n - 1, Math.floor(n * 0.95))] : 4;
  const zLow = n ? zs[Math.floor(n * 0.05)] : -0.5;
  const zHigh = n ? zs[Math.min(n - 1, Math.floor(n * 0.96))] : 1.5;
  return {
    xyz: new Float32Array(packed),
    count: packed.length / 3,
    span: Math.max(1.8, Math.min(18, Math.ceil((p95R || 4) * 1.15 * 2) / 2)),
    zLow,
    zHigh: Math.max(zLow + 0.6, zHigh),
    minDist: Number.isFinite(minDist) ? minDist : null,
    minDir: Number.isFinite(minDist) ? controlLidarDirectionLabel(minRx, minRy) : null,
  };
}

function controlCloudHeightColor(ratio, stops) {
  const paletteStops = stops || controlCanvasPalette().cloudStops;
  const tNorm = Math.max(0, Math.min(1, ratio));
  if (tNorm < 0.16) return paletteStops[0];
  if (tNorm < 0.45) return paletteStops[1];
  if (tNorm < 0.72) return paletteStops[2];
  if (tNorm < 0.9) return paletteStops[3];
  return paletteStops[4];
}

function drawControlPointCloud(canvas, frame, isMain = false) {
  const context = gatewayFitCanvas(canvas);
  if (!context || !frame) return { count: 0, span: 4, zLow: 0, zHigh: 1, minDist: null, minDir: null };
  const pal = controlCanvasPalette();
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const span = (isMain && gatewayControl.lidarRange) ? gatewayControl.lidarRange : (frame.span || 4);
  const cx = width / 2;
  const cy = height * 0.57;
  // Oblique 3D camera: look down at ~34deg, yaw ~ -28deg so +X goes forward-up-right cleanly.
  const cosY = Math.cos(-0.46);
  const sinY = Math.sin(-0.46);
  const tilt = 0.56;
  const lift = 0.84;
  const scale = Math.min(width / (span * 2.15), height / (span * 1.48));
  const project = (rx, ry, rz) => {
    // ROS: +X fwd, +Y left, +Z up -> screen-space iso before yaw: sx = -ry, sy = rx.
    const wx = -ry;
    const wy = rx;
    const rotX = wx * cosY - wy * sinY;
    const rotY = wx * sinY + wy * cosY;
    return [cx + rotX * scale, cy - (rotY * tilt + rz * lift) * scale];
  };

  // Subtle rectangular 3D perspective floor grid (no circular radar!).
  const zFloor = frame.zLow;
  const step = span <= 3 ? 1 : span <= 6 ? 1.5 : 3;
  context.lineWidth = 1;
  for (let v = -span; v <= span + 0.01; v += step) {
    const isAxis = Math.abs(v) < 0.01;
    context.strokeStyle = isAxis ? pal.cloudAxis : pal.cloudGrid;
    const [a0, b0] = project(-span, v, zFloor);
    const [a1, b1] = project(span, v, zFloor);
    const [c0, d0] = project(v, -span, zFloor);
    const [c1, d1] = project(v, span, zFloor);
    context.beginPath();
    context.moveTo(a0, b0);
    context.lineTo(a1, b1);
    context.moveTo(c0, d0);
    context.lineTo(c1, d1);
    context.stroke();
  }

  // Forward direction tick on floor
  const [fx0, fy0] = project(0, 0, zFloor);
  const [fx1, fy1] = project(span * 0.7, 0, zFloor);
  context.strokeStyle = pal.cloudFwd;
  context.beginPath();
  context.moveTo(fx0, fy0);
  context.lineTo(fx1, fy1);
  context.stroke();

  // Height-colored 3D points (capped for crisp 60fps card repaints)
  const xyz = frame.xyz;
  const zSpan = Math.max(0.4, frame.zHigh - frame.zLow);
  const ptSize = isMain ? 1.7 : 1.25;
  const stride = Math.max(1, Math.ceil(frame.count / (isMain ? 5500 : 2800)));
  for (let i = 0; i < frame.count; i += stride) {
    const rx = xyz[i * 3];
    const ry = xyz[i * 3 + 1];
    const rz = xyz[i * 3 + 2];
    if (Math.abs(rx) > span * 1.15 || Math.abs(ry) > span * 1.15) continue;
    const [px, py] = project(rx, ry, rz);
    if (px < -4 || px > width + 4 || py < -4 || py > height + 4) continue;
    context.fillStyle = controlCloudHeightColor((rz - frame.zLow) / zSpan, pal.cloudStops);
    context.fillRect(px - ptSize * 0.5, py - ptSize * 0.5, ptSize, ptSize);
  }

  // Robot marker on floor origin
  const [rx0, ry0] = project(0, 0, 0);
  context.fillStyle = pal.robotFill;
  context.beginPath();
  context.arc(rx0, ry0, isMain ? 4.5 : 3.2, 0, Math.PI * 2);
  context.fill();

  return {
    count: frame.count,
    span,
    zLow: frame.zLow,
    zHigh: frame.zHigh,
    minDist: frame.minDist,
    minDir: frame.minDir,
  };
}

function drawControlMiniMap(canvas, { grid, pose, clouds = [] }) {
  const ctx = gatewayFitCanvas(canvas);
  if (!ctx) return false;
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (width <= 16 || height <= 16) return false;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  function include(x, y) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  if (grid) {
    const w = grid.width * grid.resolution, h = grid.height * grid.resolution;
    const cos = Math.cos(grid.yaw), sin = Math.sin(grid.yaw);
    for (const x of [0, w]) for (const y of [0, h]) {
      include(grid.x + cos * x - sin * y, grid.y + sin * x + cos * y);
    }
  } else {
    if (pose) include(pose.x, pose.y);
    for (const points of clouds) {
      for (let i = 0; i < points.length; i += 3) include(points[i], points[i + 1]);
    }
  }
  if (!Number.isFinite(minX)) return false;
  const scale = Math.min((width - 16) / Math.max(0.1, maxX - minX),
    (height - 16) / Math.max(0.1, maxY - minY));
  const px = x => width / 2 + (x - (minX + maxX) / 2) * scale;
  const py = y => height / 2 - (y - (minY + maxY) / 2) * scale;
  if (grid) {
    ctx.save();
    ctx.translate(px(grid.x), py(grid.y));
    ctx.rotate(-grid.yaw);
    const w = grid.width * grid.resolution * scale, h = grid.height * grid.resolution * scale;
    ctx.drawImage(gatewayGridRaster(grid), 0, -h, w, h);
    ctx.restore();
  }
  const pal = controlCanvasPalette();
  ctx.fillStyle = pal.mapCloud;
  for (const points of clouds) {
    for (let i = 0; i < points.length; i += 3) ctx.fillRect(px(points[i]), py(points[i + 1]), 1.5, 1.5);
  }
  if (pose) {
    ctx.save();
    ctx.translate(px(pose.x), py(pose.y));
    ctx.rotate(-pose.yaw);
    ctx.fillStyle = pal.robotFill;
    ctx.beginPath();
    ctx.moveTo(6, 0);
    ctx.lineTo(-4, -3.8);
    ctx.lineTo(-2.2, 0);
    ctx.lineTo(-4, 3.8);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }
  return true;
}

function drawControlGnssPlot(canvas, trail, data, isMain = false) {
  const context = gatewayFitCanvas(canvas);
  if (!context) return;
  const pal = controlCanvasPalette();
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!trail.length) {
    if (isMain) {
      context.fillStyle = pal.label;
      context.font = "10.5px 'JetBrains Mono', 'Noto Sans CJK SC', ui-monospace, SFMono-Regular, Menlo, monospace";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(t(data ? "No position to plot" : "Waiting for data"), width / 2, height / 2);
    } else {
      context.strokeStyle = pal.gnssEmptyRing;
      context.beginPath();
      context.arc(width / 2, height / 2, Math.min(width, height) * 0.3, 0, Math.PI * 2);
      context.stroke();
    }
    return;
  }

  let minX = 0;
  let maxX = 0;
  let minY = 0;
  let maxY = 0;
  for (const [x, y] of trail) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const half = Math.max(3, (maxX - minX) / 2 * 1.3, (maxY - minY) / 2 * 1.3);
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;
  const pad = isMain ? 24 : 6;
  const scale = Math.min((width - pad * 2) / (half * 2), (height - pad * 2) / (half * 2));
  const toPx = (x, y) => [width / 2 + (x - midX) * scale, height / 2 - (y - midY) * scale];

  context.strokeStyle = pal.gnssAxis;
  context.lineWidth = 1;
  const [ox, oy] = toPx(0, 0);
  context.beginPath();
  context.moveTo(ox, 0);
  context.lineTo(ox, height);
  context.moveTo(0, oy);
  context.lineTo(width, oy);
  context.stroke();

  if (isMain) {
    context.fillStyle = pal.label;
    context.font = "9.5px 'JetBrains Mono', 'Noto Sans CJK SC', ui-monospace, SFMono-Regular, Menlo, monospace";
    context.textAlign = "right";
    context.textBaseline = "top";
    context.fillText(`±${Math.ceil(half)} m`, width - 8, 6);
  }

  if (trail.length > 1) {
    context.strokeStyle = pal.gnssTrail;
    context.lineWidth = isMain ? 2.2 : 1.5;
    context.lineJoin = "round";
    context.beginPath();
    trail.forEach(([x, y], index) => {
      const [px, py] = toPx(x, y);
      if (index === 0) context.moveTo(px, py);
      else context.lineTo(px, py);
    });
    context.stroke();
  }

  const [cx, cy] = toPx(trail[trail.length - 1][0], trail[trail.length - 1][1]);
  if (data?.valid && data.accuracy > 0) {
    const accR = Math.min(Math.max(4, data.accuracy * scale), Math.min(width, height) * 0.4);
    context.fillStyle = pal.gnssAccFill;
    context.strokeStyle = pal.gnssAccStroke;
    context.beginPath();
    context.arc(cx, cy, accR, 0, Math.PI * 2);
    context.fill();
    context.stroke();
  }

  context.fillStyle = data?.valid ? pal.gnssValid : pal.gnssInvalid;
  context.beginPath();
  context.arc(cx, cy, isMain ? 5 : 3, 0, Math.PI * 2);
  context.fill();
}

// ── Main Stage & Auxiliary Sensor Rail ─────────────────────────────────────

function controlSyncCameraImage(img, source, totalCameras) {
  if (!source || source.status !== "ready") {
    if (typeof gatewayDetachCamera === "function") gatewayDetachCamera(img);
    img.hidden = true;
    img.removeAttribute("src");
    if (source?.status === "idle") perceptionWake(source);
    return { ready: false, stream: false, failed: false };
  }
  // When >3 cameras are visible concurrently, keep secondary cameras on snapshot
  // polling (or low-fps WS mux) so connection pool & bandwidth stay free for main view & teleop.
  const preferSnapshot = totalCameras > 3;
  if (preferSnapshot && source.snapshot_path) {
    return gatewayUpdateCamera(img, { ...source, stream_path: undefined, muxFps: 2 });
  }
  return gatewayUpdateCamera(img, source);
}

function controlRailCategory(source) {
  if (!source) return null;
  if (source.kind === "pointcloud") return "cloud";
  if (source.kind === "occupancy_grid") return "map";
  const base = controlSensorCategory(source);
  if (base) return base;
  if (source.kind === "snapshot" || source.kind === "snapshot-depth") return "camera";
  return "data";
}

function controlCloseSensorSubscription(state) {
  if (state.view) gatewayCloseView(state.view);
  if (state.gnss?.qualityView) gatewayCloseView(state.gnss.qualityView);
}

function controlEnsureSensorSubscription(source) {
  let state = gatewayControl.sensorViews.get(source.id);
  const category = controlRailCategory(source);
  const representation = JSON.stringify([source.kind, source.render_query]);
  if (state && state.category === category && state.representation === representation) {
    state.source = source;
    return state;
  }
  if (state) controlCloseSensorSubscription(state);

  state = {
    id: source.id,
    category,
    representation,
    source,
    view: null,
    lidarFrame: null,
    cloudFrame: null,
    sample: null,
    receivedAt: 0,
    gnss: { originLat: null, originLon: null, trail: [], rawFix: null },
  };

  if (category === "lidar" || category === "cloud") {
    state.view = gatewayOpenView(source, {
      onBinary(layout, buffer) {
        if (state.source.kind === "scan2d") {
          const scan = gatewayDecodeScan(layout, buffer);
          if (!scan) return;
          state.lidarFrame = {
            xy: gatewayScanPoints(scan),
            maxRange: Math.min(scan.rangeMax || 10, 12) || 8,
          };
        } else {
          const xyz = gatewayDecodeCloud(layout, buffer);
          if (!xyz) return;
          state.cloudFrame = controlBuildCloudFrame(xyz);
        }
        state.layout = layout;
        controlRepaintSensor(state.id);
      },
      onError() {
        state.cloudFrame = state.lidarFrame = null;
        controlRepaintSensor(state.id);
      },
    });
  } else if (category === "gnss") {
    state.view = gatewayOpenView(source, {
      onSample(sample) {
        state.gnss.rawFix = sample;
        const parsed = gatewayParseGnssSample(sample);
        if (parsed.valid) {
          if (state.gnss.originLat === null) {
            state.gnss.originLat = parsed.lat;
            state.gnss.originLon = parsed.lon;
          }
          const dLat = (parsed.lat - state.gnss.originLat) * Math.PI / 180;
          const dLon = (parsed.lon - state.gnss.originLon) * Math.PI / 180;
          const east = dLon * 6378137 * Math.cos(state.gnss.originLat * Math.PI / 180);
          const north = dLat * 6378137;
          const trail = state.gnss.trail;
          const prev = trail[trail.length - 1];
          if (!prev || Math.hypot(east - prev[0], north - prev[1]) > 0.05) {
            trail.push([east, north]);
            if (trail.length > 120) trail.shift();
          }
        }
        controlRepaintSensor(state.id);
      },
    });
  }

  if (category === "map" || category === "data") {
    state.view = gatewayOpenView(source, {
      onSample(sample) {
        const previous = state.sample?.stamp;
        if (source.kind !== "odometry" || !previous || !sample.stamp ||
            previous.sec !== sample.stamp.sec || previous.nanosec !== sample.stamp.nanosec) {
          state.receivedAt = Date.now();
        }
        state.sample = sample;
        controlRepaintSensor(state.id);
        if (gatewayControl.prefs.mainSourceId === state.id) controlRenderSensors();
      },
      ...(source.kind === "occupancy_grid" ? {
        onBinary(layout, buffer) {
          state.layout = layout;
          state.sample = gatewayDecodeGrid(layout, buffer);
          state.receivedAt = Date.now();
          controlRepaintSensor(state.id);
        },
      } : {}),
      onError() {
        state.sample = null;
        state.receivedAt = 0;
        controlRepaintSensor(state.id);
      },
    });
  }

  gatewayControl.sensorViews.set(source.id, state);
  return state;
}

function controlCleanupRemovedSensors(validIds) {
  for (const [id, state] of gatewayControl.sensorViews.entries()) {
    if (!validIds.has(id)) {
      controlCloseSensorSubscription(state);
      gatewayControl.sensorViews.delete(id);
    }
  }
}

function controlStageSources(sources) {
  const preferred = gatewayControl.stageHost === "control" ? workspacePreferences().mainSourceId : null;
  return controlClassifySources(sources, preferred);
}

function controlRefreshAllSubscriptions() {
  if (!gatewayControl.request || !gatewayControl.catalog) return;
  const sources = gatewayControl.catalog.sources || [];
  const classified = controlStageSources(sources);
  const railEntries = controlResolveRailEntries(classified, sources);
  const railSourceIds = new Set();
  for (const item of railEntries) {
    if (item.source) railSourceIds.add(item.source.id);
    if (item.subSources) item.subSources.forEach((s) => railSourceIds.add(s.id));
  }
  const needed = new Set();
  for (const source of sources) {
    const isMain = gatewayControl.stageHost !== "perception" && classified.mainSource?.id === source.id;
    const isVisible = isMain || (railSourceIds.has(source.id));
    const measured = source.kind === "odometry" && source.provider_id === gatewayControl.controller?.provider_id;
    if (!isVisible && !measured) continue;
    needed.add(source.id);
    const cat = controlRailCategory(source);
    if (cat === "cloud" || cat === "lidar" || cat === "gnss" || cat === "map" || cat === "data") {
      const sub = controlEnsureSensorSubscription(source);
      if (sub.view) gatewayRefreshView(sub.view, source, gatewayControl.request.signal);
      if (cat === "gnss") {
        gatewayRefreshGnssStatus(sub.gnss, gatewayGnssStatusSource(source, sources),
          gatewayControl.request.signal, () => controlRepaintSensor(source.id));
        controlRepaintSensor(source.id);
      }
    }
  }
  controlCleanupRemovedSensors(needed);
}

function controlSetMainSource(sourceId) {
  const sources = gatewayControl.catalog?.sources || [];
  const classified = controlClassifySources(sources, sourceId);
  if (isWorkspaceObserve()) {
    const target = sourceId
      ? "source:" + sourceId
      : (classified.defaultCamera ? "source:" + classified.defaultCamera.id : null);
    if (target) {
      cockpitBridge.perception.select?.(target);
      return;
    }
  }
  gatewayControl.stageHost = "control";
  gatewayControl.prefs.mainSourceId = sourceId;
  if (isControlMobileViewport()) gatewayControl.mobileRailOpen = false;
  saveWorkspacePreferences();
  cockpitBridge.perception.teardownStage?.();
  const main = gatewayById("gatewayMain");
  if (main) main.hidden = true;
  if (typeof gatewayPerception !== "undefined") {
    const resolvedId = sourceId || classified.defaultCamera?.id || null;
    gatewayPerception.selected = resolvedId ? "source:" + resolvedId : null;
  }
  controlRenderSensors();
  controlRefreshAllSubscriptions();
  cockpitBridge.perception.updateRows?.();
}

function controlToggleSensorVisibility(sourceId) {
  const hidden = new Set(gatewayControl.prefs.hiddenSensors);
  const pinned = new Set(gatewayControl.prefs.pinnedViews || []);
  if (hidden.has(sourceId)) {
    hidden.delete(sourceId);
  } else {
    hidden.add(sourceId);
    pinned.delete("source:" + sourceId);
  }
  gatewayControl.prefs.hiddenSensors = [...hidden];
  gatewayControl.prefs.pinnedViews = [...pinned];
  saveWorkspacePreferences();
  controlRenderSensors();
  controlRefreshAllSubscriptions();
  cockpitBridge.perception.updateRows?.();
}

function controlTogglePinEntry(entry) {
  if (!entry) return;
  const pinned = new Set(gatewayControl.prefs.pinnedViews || []);
  const hidden = new Set(gatewayControl.prefs.hiddenSensors || []);
  const inRail = controlIsEntryInRail(entry);
  if (entry.id === "preset:map" || entry.id === "preset:status") {
    if (inRail) pinned.delete(entry.id);
    else pinned.add(entry.id);
  } else if (entry.sourceId) {
    const sources = gatewayControl.catalog?.sources || [];
    const classified = controlStageSources(sources);
    const isAutoAux = classified.auxiliary.some((s) => s.id === entry.sourceId);
    if (inRail) {
      pinned.delete(entry.id);
      if (isAutoAux) hidden.add(entry.sourceId);
    } else {
      hidden.delete(entry.sourceId);
      if (!isAutoAux) pinned.add(entry.id);
    }
  }
  gatewayControl.prefs.pinnedViews = [...pinned];
  gatewayControl.prefs.hiddenSensors = [...hidden];
  saveWorkspacePreferences();
  controlApplyPrefsToDom();
  controlRenderSensors();
  controlRefreshAllSubscriptions();
  cockpitBridge.perception.updateRows?.();
}

function controlRepaintSensor(sourceId) {
  const state = gatewayControl.sensorViews.get(sourceId);
  if (!state) return;
  const mainSensor = gatewayById("controlMainSensor");
  if (mainSensor && !mainSensor.hidden && mainSensor.dataset.sourceId === sourceId) {
    controlPaintMainSensor(state);
  }
  const rail = gatewayById("controlSensorRail");
  if (!rail) return;
  const card = rail.querySelector(`[data-sensor-id="${CSS.escape(sourceId)}"]`);
  if (card) controlPaintSensorCard(card, state);
  for (const presetCard of rail.querySelectorAll(".control-sensor-card[data-preset-id]")) {
    controlPaintPresetRailCard(presetCard);
  }
}

function controlExtractDataMetrics(source, sample) {
  if (!sample) return [];
  if (source.kind === "odometry") {
    const lin = Number(sample.linear_velocity?.x || 0);
    const ang = Number(sample.angular_velocity?.z || 0);
    const posX = Number(sample.position?.x || 0);
    const posY = Number(sample.position?.y || 0);
    return [
      { label: t("Linear velocity"), value: `${(Math.abs(lin) < 0.005 ? 0 : lin).toFixed(2)} m/s` },
      { label: t("Angular velocity"), value: `${(Math.abs(ang) < 0.005 ? 0 : ang).toFixed(2)} rad/s` },
      { label: "X", value: `${posX.toFixed(2)} m` },
      { label: "Y", value: `${posY.toFixed(2)} m` },
    ];
  }
  if (source.kind === "pose") {
    const pos = sample.position || sample;
    return [
      { label: "X", value: `${Number(pos.x || 0).toFixed(2)} m` },
      { label: "Y", value: `${Number(pos.y || 0).toFixed(2)} m` },
      { label: "Z", value: `${Number(pos.z || 0).toFixed(2)} m` },
    ];
  }
  if (source.kind === "joints" || source.kind === "hand") {
    const names = Array.isArray(sample.names) ? sample.names : [];
    const positions = Array.isArray(sample.positions) ? sample.positions : [];
    return names.slice(0, 4).map((name, i) => ({
      label: name,
      value: Number.isFinite(Number(positions[i])) ? Number(positions[i]).toFixed(2) : "—",
    }));
  }
  if (source.kind === "imu") {
    const angles = gatewayImuAngles(sample);
    if (!angles) {
      const metrics = [];
      for (const [field, label, unit, digits] of [
        ["angular_velocity", "Angular speed", "rad/s", 3],
        ["linear_acceleration", "Acceleration magnitude", "m/s²", 2],
      ]) {
        const vector = sample[field];
        if (sample[field + "_covariance"]?.[0] === -1 || !vector) continue;
        const axes = [vector.x, vector.y, vector.z];
        if (axes.every(Number.isFinite)) {
          metrics.push({ label: t(label), value: Math.hypot(...axes).toFixed(digits) + " " + unit });
        }
      }
      return metrics;
    }
    return [
      { label: t("Roll"), value: `${(angles.roll * 180 / Math.PI).toFixed(1)}°` },
      { label: t("Pitch"), value: `${(angles.pitch * 180 / Math.PI).toFixed(1)}°` },
      { label: t("Yaw"), value: `${(angles.yaw * 180 / Math.PI).toFixed(1)}°` },
    ];
  }
  const fields = sample.fields && typeof sample.fields === "object" ? sample.fields : sample;
  return Object.entries(fields || {})
    .filter(([, val]) => val === null || typeof val !== "object")
    .slice(0, 6)
    .map(([key, val]) => ({
      label: key,
      value: typeof val === "number" ? (Number.isInteger(val) ? String(val) : val.toFixed(3))
        : typeof val === "boolean" ? t(val ? "Yes" : "No")
          : String(val),
    }));
}

function controlRenderKvGrid(container, items, emptyText) {
  if (!container) return;
  container.replaceChildren();
  if (!items.length) {
    container.append(gatewayEl("span", "control-sensor-card-empty", emptyText));
    return;
  }
  for (const item of items) {
    const cell = gatewayEl("div", "control-mini-kv");
    cell.append(
      gatewayEl("span", "control-mini-kv-label", item.label),
      gatewayEl("strong", "control-mini-kv-val", item.value),
    );
    container.append(cell);
  }
}

function controlPaintMainSensor(state) {
  const host = gatewayById("controlMainSensor");
  if (!host) return;
  if (state.category === "lidar" || state.category === "cloud") {
    const canvas = host.querySelector(".control-main-sensor-canvas");
    const stats = state.category === "cloud"
      ? (canvas && state.cloudFrame ? drawControlPointCloud(canvas, state.cloudFrame, true) : null)
      : (canvas && state.lidarFrame ? drawControlLidarRadar(canvas, state.lidarFrame, true) : null);
    if (stats) {
      const setStat = (key, val, cls = "") => {
        const el = host.querySelector(`[data-lidar-main="${key}"]`);
        if (!el) return;
        el.textContent = val;
        if (cls) el.className = "control-main-lidar-val " + cls;
      };
      setStat(
        "nearest",
        stats.minDist !== null ? `${stats.minDist.toFixed(2)} m` : "—",
        stats.minDist !== null && stats.minDist < 0.8 ? "danger"
          : stats.minDist !== null && stats.minDist < 1.8 ? "warn" : "",
      );
      setStat("dir", stats.minDir ? t(stats.minDir) : "—");
      setStat("pts", stats.count ? String(stats.count) : "—");
      setStat("range", stats.maxRange ? `${stats.maxRange} m` : `±${stats.span} m`);
    }
  } else if (state.category === "map") {
    const canvas = host.querySelector(".control-main-sensor-canvas");
    if (canvas && state.sample) drawGatewayGrid(canvas, state.sample);
  } else if (state.category === "gnss") {
    const data = gatewayGnssReading(state.gnss, state.source);
    const canvas = host.querySelector(".control-main-gnss-canvas");
    if (canvas) drawControlGnssPlot(canvas, state.gnss.trail, data, true);
    const fixBadge = host.querySelector(".control-gnss-fix");
    if (fixBadge) {
      fixBadge.className = "control-gnss-fix " + (data ? data.fixClass : "");
      fixBadge.textContent = data ? t(data.fixLabel) : "—";
    }
    const setVal = (key, val) => {
      const node = host.querySelector(`[data-gnss-stat="${key}"]`);
      if (node) node.textContent = val;
    };
    setVal("lat", data?.lat !== null && data?.lat !== undefined ? data.lat.toFixed(6) + "°" : "—");
    setVal("lon", data?.lon !== null && data?.lon !== undefined ? data.lon.toFixed(6) + "°" : "—");
    setVal("alt", data?.alt !== null && data?.alt !== undefined ? data.alt.toFixed(1) + " m" : "—");
    setVal("acc", gatewayGnssAccuracyText(data) || "—");
    setVal("hdop", data?.hdop?.toFixed(2) ?? "—");
    setVal("data", gatewaySourceSampleStateText(state.source));
    setVal("sats", data?.sats !== null && data?.sats !== undefined ? String(data.sats) : "—");
    setVal("pts", String(state.gnss.trail.length));
  } else if (state.category === "data") {
    const kv = host.querySelector(".control-main-data-grid");
    if (kv) {
      controlRenderKvGrid(kv, controlExtractDataMetrics(state.source, state.sample),
        t(state.source.reason || "Waiting for data"));
    }
  }
}

function controlSampleText(source, sample) {
  if (source.kind === "odometry") {
    return `${t("Measured")} ${Number(sample.linear_velocity?.x || 0).toFixed(3)} m/s · ${Number(sample.angular_velocity?.z || 0).toFixed(3)} rad/s`;
  }
  if (source.kind === "imu") {
    return controlExtractDataMetrics(source, sample).slice(0, 2)
      .map(item => item.label + " " + item.value).join(" · ") || t("No valid IMU measurements");
  }
  return JSON.stringify(sample.fields || sample, null, 2).slice(0, 3000);
}

function controlPaintSensorCard(card, state) {
  const source = state.source;
  controlPaintSensorStatus(card, source);

  if (state.category === "data") {
    const kv = card.querySelector(".control-mini-kv-grid");
    if (kv) {
      if (source.kind === "imu" && ["stale", "unavailable", "down"].includes(source.status)) {
        controlRenderKvGrid(kv, [], source.status === "stale"
          ? perceptionSampleAgeText(0, source) || t("Waiting for data") : t("Unavailable"));
        kv.title = source.reason || "";
        return;
      }
      kv.title = "";
      const items = controlExtractDataMetrics(source, state.sample).slice(0, 4);
      const empty = source.kind === "imu" && state.sample ? "No valid IMU measurements" : "Waiting for data";
      controlRenderKvGrid(kv, items, t(source.reason || empty));
    }
  } else if (state.category === "map") {
    const canvas = card.querySelector(".control-sensor-card-canvas");
    const empty = card.querySelector(".control-sensor-card-empty");
    const ptsPill = card.querySelector("[data-lidar-pts]");
    const drawn = canvas && state.sample ? drawControlMiniMap(canvas, { grid: state.sample }) : false;
    if (drawn) {
      if (empty) empty.hidden = true;
      if (ptsPill) {
        ptsPill.textContent = `${state.sample.width}×${state.sample.height}`;
        ptsPill.hidden = false;
      }
    } else if (empty) {
      empty.hidden = false;
      empty.textContent = source.reason || (source.status === "stale" && perceptionSampleAgeText(0, source))
        || t(source.status === "ready" ? "Waiting for data" : gatewayStatus[source.status] || "Waiting for data");
    }
  } else if (state.category === "cloud") {
    const canvas = card.querySelector(".control-sensor-card-canvas");
    const empty = card.querySelector(".control-sensor-card-empty");
    const minPill = card.querySelector("[data-lidar-min]");
    const ptsPill = card.querySelector("[data-lidar-pts]");
    if (canvas && state.cloudFrame) {
      if (empty) empty.hidden = true;
      const stats = drawControlPointCloud(canvas, state.cloudFrame, false);
      card.classList.toggle("is-alert", stats.minDist !== null && stats.minDist < 0.7);
      if (minPill) {
        minPill.textContent = `Z ${stats.zLow.toFixed(1)}..${stats.zHigh.toFixed(1)}m`;
        minPill.className = "control-sensor-metric-pill";
        minPill.hidden = false;
      }
      if (ptsPill) {
        const kCount = stats.count >= 1000 ? `${(stats.count / 1000).toFixed(1)}k` : String(stats.count);
        ptsPill.textContent = stats.count ? `${kCount} · ±${stats.span}m` : "";
        ptsPill.hidden = !stats.count;
      }
    } else if (empty) {
      empty.hidden = false;
      empty.textContent = source.reason || (source.status === "stale" && perceptionSampleAgeText(0, source))
        || t(source.status === "ready" ? "Waiting for data" : gatewayStatus[source.status] || "Waiting for data");
      empty.title = source.decode_error || source.reason || "";
    }
  } else if (state.category === "lidar") {
    const canvas = card.querySelector(".control-sensor-card-canvas");
    const empty = card.querySelector(".control-sensor-card-empty");
    const minPill = card.querySelector("[data-lidar-min]");
    const ptsPill = card.querySelector("[data-lidar-pts]");
    if (canvas && state.lidarFrame) {
      if (empty) empty.hidden = true;
      const stats = drawControlLidarRadar(canvas, state.lidarFrame, false);
      card.classList.toggle("is-alert", stats.minDist !== null && stats.minDist < 0.8);
      if (minPill) {
        if (stats.minDist !== null) {
          minPill.textContent = `${t("Nearest")} ${stats.minDist.toFixed(2)} m`;
          minPill.className = "control-sensor-metric-pill" + (stats.minDist < 0.8 ? " danger" : stats.minDist < 1.8 ? " warn" : "");
          minPill.hidden = false;
        } else {
          minPill.hidden = true;
        }
      }
      if (ptsPill) {
        ptsPill.textContent = stats.count ? `${stats.count} · ${stats.maxRange}m` : "";
        ptsPill.hidden = !stats.count;
      }
    } else if (empty) {
      empty.hidden = false;
      empty.textContent = source.reason || (source.status === "stale" && perceptionSampleAgeText(0, source))
        || t(source.status === "ready" ? "Waiting for data" : gatewayStatus[source.status] || "Waiting for data");
      empty.title = source.decode_error || source.reason || "";
    }
  } else if (state.category === "gnss") {
    const data = gatewayGnssReading(state.gnss, state.source);
    const fix = card.querySelector(".control-gnss-fix");
    const sats = card.querySelector(".control-gnss-sats");
    const accChip = card.querySelector(".control-gnss-acc");
    const latEl = card.querySelector("[data-gnss-lat]");
    const lonEl = card.querySelector("[data-gnss-lon]");
    const altEl = card.querySelector("[data-gnss-alt]");
    const canvas = card.querySelector(".control-gnss-mini-canvas");
    if (fix) {
      fix.className = "control-gnss-fix " + (data ? data.fixClass : "");
      fix.textContent = data ? t(data.fixLabel) : "—";
    }
    if (sats) {
      sats.textContent = data?.sats !== null && data?.sats !== undefined ? `${data.sats} sat` : "";
    }
    if (accChip) {
      accChip.textContent = gatewayGnssAccuracyText(data) || (data?.hdop != null ? `HDOP ${data.hdop.toFixed(1)}` : "");
    }
    if (latEl) latEl.textContent = data?.lat !== null && data?.lat !== undefined ? data.lat.toFixed(5) + "°" : "—";
    if (lonEl) lonEl.textContent = data?.lon !== null && data?.lon !== undefined ? data.lon.toFixed(5) + "°" : "—";
    if (altEl) altEl.textContent = data?.alt !== null && data?.alt !== undefined ? `${data.alt.toFixed(1)} m` : "—";
    if (canvas) drawControlGnssPlot(canvas, state.gnss.trail, data);
  }
}

function controlPaintSensorStatus(card, source) {
  const dot = card.querySelector(".control-sensor-dot");
  dot.className = "control-sensor-dot " + (source.status || "down");
  dot.title = gatewaySourceSummaryText(source);
  const note = card.querySelector(".control-sensor-sample-state");
  const sampleState = gatewaySourceSampleState(source);
  note.hidden = !source.sample_state || sampleState === "available";
  note.textContent = note.hidden ? "" : gatewaySourceSampleStateText(source);
  note.title = source.decode_error || source.reason || "";
}

function controlActiveMainViewId(classified) {
  if (gatewayControl.stageHost === "perception") {
    return typeof gatewayPerception !== "undefined" ? gatewayPerception.selected : null;
  }
  return classified.mainSource ? "source:" + classified.mainSource.id : null;
}

function controlPresetRailSources(presetId, sources) {
  if (presetId === "preset:map") {
    const { chosen } = selectMapLayers(sources, workspacePreferences().map);
    return Object.values(chosen).filter(Boolean);
  }
  if (presetId === "preset:status") {
    const { chassis, limbs, gripper, imu } = selectStatusSources(sources);
    return [chassis, imu, ...limbs, gripper].filter(Boolean);
  }
  return [];
}

function controlResolveRailEntries(classified, sources) {
  const activeMainId = controlActiveMainViewId(classified);
  const hiddenSet = new Set(gatewayControl.prefs.hiddenSensors || []);
  const pinnedList = gatewayControl.prefs.pinnedViews || [];
  const list = [];
  const seenSourceIds = new Set();

  for (const source of classified.auxiliary) {
    if ("source:" + source.id === activeMainId || hiddenSet.has(source.id)) continue;
    seenSourceIds.add(source.id);
    list.push({ kind: "source", id: "source:" + source.id, source, cat: controlRailCategory(source) });
  }

  for (const viewId of pinnedList) {
    if (viewId === activeMainId) continue;
    if (viewId.startsWith("source:")) {
      const sid = viewId.slice(7);
      if (seenSourceIds.has(sid) || hiddenSet.has(sid)) continue;
      const source = sources.find((s) => s.id === sid);
      if (!source) continue;
      seenSourceIds.add(sid);
      list.push({ kind: "source", id: viewId, source, cat: controlRailCategory(source) });
    } else if (viewId === "preset:map" || viewId === "preset:status") {
      const subSources = controlPresetRailSources(viewId, sources);
      if (!subSources.length) continue;
      list.push({ kind: "preset", id: viewId, cat: viewId === "preset:map" ? "map" : "status", subSources });
    }
  }
  return list;
}

function controlIsEntryInRail(entry) {
  if (!entry) return false;
  const sources = gatewayControl.catalog?.sources || [];
  const classified = controlStageSources(sources);
  if (controlActiveMainViewId(classified) === entry.id) return false;
  const pinnedSet = new Set(gatewayControl.prefs.pinnedViews || []);
  if (entry.id === "preset:map" || entry.id === "preset:status") {
    return pinnedSet.has(entry.id);
  }
  if (!entry.sourceId) return false;
  const hiddenSet = new Set(gatewayControl.prefs.hiddenSensors || []);
  if (hiddenSet.has(entry.sourceId)) return false;
  if (pinnedSet.has(entry.id)) return true;
  return classified.auxiliary.some((s) => s.id === entry.sourceId);
}

function controlSyncTopMetaFromSource(source) {
  const titleEl = gatewayById("perceptionStageTitle");
  const metaEl = gatewayById("perceptionStageMeta");
  const stateEl = gatewayById("perceptionStageState");
  const actionsEl = gatewayById("perceptionStageActions");
  if (actionsEl && actionsEl.children.length) actionsEl.replaceChildren();
  if (!source) {
    if (titleEl) titleEl.textContent = t("Control");
    if (metaEl) metaEl.textContent = "";
    if (stateEl) { stateEl.textContent = t("Empty"); stateEl.dataset.state = "empty"; }
    return;
  }
  if (titleEl) titleEl.textContent = source.title || source.id;
  if (metaEl) metaEl.textContent = cockpitBridge.perception.roleLabels
    ? t(cockpitBridge.perception.roleLabels[source.kind] || source.kind) : String(source.kind || "");
  if (stateEl) {
    const st = cockpitBridge.perception.statusOf ? cockpitBridge.perception.statusOf(source.status) : (source.status || "down");
    stateEl.textContent = t(cockpitBridge.perception.statusText?.[st] || st);
    stateEl.title = gatewaySourceSampleStateText(source);
    stateEl.dataset.state = st;
  }
}

function controlRenderMainStage(classified) {
  const cameraBox = gatewayById("controlCamera");
  const mainSensorBox = gatewayById("controlMainSensor");
  const gatewayMain = gatewayById("gatewayMain");
  const resetBtn = gatewayById("controlResetMainBtn");

  if (gatewayControl.stageHost === "perception") {
    for (const img of cameraBox.querySelectorAll("img")) img.removeAttribute("src");
    cameraBox.hidden = true;
    if (mainSensorBox) {
      mainSensorBox.hidden = true;
      mainSensorBox.replaceChildren();
      delete mainSensorBox.dataset.sourceId;
    }
    if (gatewayMain) gatewayMain.hidden = false;
    const selectedId = typeof gatewayPerception !== "undefined" ? gatewayPerception.selected : null;
    if (resetBtn) {
      resetBtn.hidden = !classified.defaultCamera || selectedId === "source:" + classified.defaultCamera.id;
    }
    return;
  }

  if (gatewayMain) gatewayMain.hidden = true;
  const mainSource = classified.mainSource;
  const isDefault = !mainSource || (classified.defaultCamera && mainSource.id === classified.defaultCamera.id);
  if (resetBtn) {
    resetBtn.hidden = !classified.defaultCamera || isDefault;
  }
  controlSyncTopMetaFromSource(mainSource);

  const mainCat = controlRailCategory(mainSource);
  if (mainCat === "data") {
    for (const img of cameraBox.querySelectorAll("img")) img.removeAttribute("src");
    cameraBox.hidden = true;
    mainSensorBox.hidden = false;
    const sub = controlEnsureSensorSubscription(mainSource);
    if (mainSensorBox.dataset.sourceId !== mainSource.id || mainSensorBox.dataset.category !== mainCat) {
      const panel = gatewayEl("div", "control-main-data-panel");
      const head = gatewayEl("div", "control-main-gnss-head");
      head.append(
        gatewayEl("strong", "", mainSource.title || mainSource.id),
        gatewayEl("span", "control-sensor-type-tag data", String(mainSource.kind || "data").toUpperCase()),
      );
      const grid = gatewayEl("div", "control-main-data-grid control-mini-kv-grid");
      panel.append(head, grid);
      mainSensorBox.replaceChildren(panel);
    }
    controlPaintMainSensor(sub);
    mainSensorBox.dataset.sourceId = mainSource.id;
    mainSensorBox.dataset.category = mainCat;
    return;
  }
  if (!mainSource || mainCat === "camera") {
    if (mainSensorBox) {
      mainSensorBox.hidden = true;
      mainSensorBox.replaceChildren();
      delete mainSensorBox.dataset.sourceId;
    }
    cameraBox.hidden = false;
    if (!cameraBox.querySelector("img")) {
      cameraBox.replaceChildren(
        gatewayEl("img", "control-camera-feed"),
        gatewayEl("span", "control-camera-empty"),
        gatewayEl("span", "camera-tag"),
      );
    }
    const img = cameraBox.querySelector("img");
    const message = cameraBox.querySelector(".control-camera-empty");
    const tag = cameraBox.querySelector(".camera-tag");
    const camera = gatewayUpdateCamera(img, mainSource);
    if (mainSource?.status === "idle") {
      perceptionWake(mainSource);
      controlSchedulePoll(350);
    }
    message.hidden = camera.ready;
    message.textContent = !mainSource ? t("No camera available")
      : camera.failed ? t("Source unavailable") : t("Waiting for camera");
    // Top HUD #cockpitViewMeta already displays the view name and live state.
    tag.hidden = true;
    tag.textContent = "";
    return;
  }

  // Main view is LiDAR or GNSS
  for (const img of cameraBox.querySelectorAll("img")) {
    if (typeof gatewayDetachCamera === "function") gatewayDetachCamera(img);
    img.removeAttribute("src");
  }
  cameraBox.hidden = true;
  mainSensorBox.hidden = false;
  if (mainSensorBox.dataset.sourceId !== mainSource.id || mainSensorBox.dataset.category !== mainCat) {
    mainSensorBox.dataset.sourceId = mainSource.id;
    mainSensorBox.dataset.category = mainCat;
    mainSensorBox.replaceChildren();
    if (mainCat === "lidar" || mainCat === "cloud") {
      const toolbar = gatewayEl("div", "control-main-lidar-bar");
      const rangeSeg = gatewayEl("div", "control-segmented-mini");
      for (const [val, label] of [[null, "Auto"], [4, "4m"], [8, "8m"], [12, "12m"]]) {
        const btn = gatewayEl("button", gatewayControl.lidarRange === val ? "on" : "", val === null ? t(label) : label);
        btn.type = "button";
        btn.addEventListener("click", () => {
          gatewayControl.lidarRange = val;
          for (const b of rangeSeg.querySelectorAll("button")) b.classList.remove("on");
          btn.classList.add("on");
          controlPaintMainSensor(controlEnsureSensorSubscription(mainSource));
        });
        rangeSeg.append(btn);
      }
      toolbar.append(rangeSeg);

      const canvas = gatewayEl("canvas", "control-main-sensor-canvas");

      const hud = gatewayEl("div", "control-main-lidar-hud");
      for (const [key, label] of [["nearest", "Nearest"], ["dir", "Direction"], ["pts", "Points"], ["range", "Range"]]) {
        const cell = gatewayEl("div", "control-main-lidar-stat");
        const valEl = gatewayEl("strong", "control-main-lidar-val", "—");
        valEl.dataset.lidarMain = key;
        cell.append(gatewayEl("span", "", t(label)), valEl);
        hud.append(cell);
      }
      mainSensorBox.append(toolbar, canvas, hud);
    } else if (mainCat === "gnss") {
      const panel = gatewayEl("div", "control-main-gnss-panel");
      const head = gatewayEl("div", "control-main-gnss-head");
      head.append(gatewayEl("strong", "", mainSource.title || mainSource.id), gatewayEl("span", "control-gnss-fix", t("Waiting")));
      const canvas = gatewayEl("canvas", "control-main-gnss-canvas");
      const grid = gatewayEl("div", "control-main-gnss-grid");
      const stats = [
        ["lat", "Latitude"],
        ["lon", "Longitude"],
        ["alt", "Ellipsoid height"],
        ["acc", "Horizontal uncertainty"],
        ["hdop", "HDOP"],
        ["data", "Position samples"],
        ["sats", "Satellites"],
        ["pts", "Points"],
      ];
      for (const [key, label] of stats) {
        const cell = gatewayEl("div", "control-main-gnss-stat");
        const val = gatewayEl("strong", "", "—");
        val.dataset.gnssStat = key;
        cell.append(gatewayEl("span", "", t(label)), val);
        grid.append(cell);
      }
      panel.append(head, canvas, grid);
      mainSensorBox.append(panel);
    }
  }
  const sub = controlEnsureSensorSubscription(mainSource);
  controlPaintMainSensor(sub);
}

function controlBuildSensorCard(source) {
  const cat = controlRailCategory(source);
  const card = gatewayEl("article", `control-sensor-card kind-${cat}`);
  card.dataset.sensorId = source.id;
  card.dataset.category = cat;

  const head = gatewayEl("header", "control-sensor-card-head");
  const titleWrap = gatewayEl("div", "control-sensor-card-title-wrap");
  const dot = gatewayEl("span", "control-sensor-dot " + (source.status || "down"));
  const badgeText = cat === "camera" ? "CAM" : cat === "cloud" ? "CLOUD" : cat === "lidar" ? "LIDAR" : cat === "map" ? "MAP" : cat === "gnss" ? "GNSS" : String(source.kind || "DATA").toUpperCase();
  const badge = gatewayEl("span", `control-sensor-type-tag ${cat}`, badgeText);
  const title = gatewayEl("span", "control-sensor-card-title", source.title || source.id);
  titleWrap.append(dot, badge, title);

  const actions = gatewayEl("div", "control-sensor-card-actions");
  const swapBtn = gatewayEl("button", "control-sensor-card-btn");
  swapBtn.type = "button";
  swapBtn.dataset.action = "swap";
  swapBtn.title = t("Swap to main");
  swapBtn.setAttribute("aria-label", t("Swap to main"));
  swapBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>';
  swapBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    if (controlSensorCategory(source)) controlSetMainSource(source.id);
    else cockpitBridge.perception.select?.("source:" + source.id);
  });

  const hideBtn = gatewayEl("button", "control-sensor-card-btn");
  hideBtn.type = "button";
  hideBtn.dataset.action = "hide";
  hideBtn.title = t("Hide sensor");
  hideBtn.setAttribute("aria-label", t("Hide sensor"));
  hideBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  hideBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    controlToggleSensorVisibility(source.id);
  });
  actions.append(swapBtn, hideBtn);
  head.append(titleWrap, actions);

  const body = gatewayEl("div", "control-sensor-card-body");
  body.title = t("Swap to main");
  body.addEventListener("click", () => {
    if (controlSensorCategory(source)) controlSetMainSource(source.id);
    else cockpitBridge.perception.select?.("source:" + source.id);
  });

  if (cat === "camera") {
    const img = gatewayEl("img", "control-sensor-card-img");
    const empty = gatewayEl("span", "control-sensor-card-empty");
    body.append(img, empty);
  } else if (cat === "lidar" || cat === "cloud" || cat === "map") {
    const canvasWrap = gatewayEl("div", "control-sensor-canvas-wrap");
    const canvas = gatewayEl("canvas", "control-sensor-card-canvas");
    const empty = gatewayEl("span", "control-sensor-card-empty");
    canvasWrap.append(canvas, empty);
    const foot = gatewayEl("div", "control-sensor-card-foot");
    const minPill = gatewayEl("span", "control-sensor-metric-pill");
    minPill.dataset.lidarMin = "1";
    minPill.hidden = true;
    const ptsPill = gatewayEl("span", "control-sensor-metric-pts");
    ptsPill.dataset.lidarPts = "1";
    ptsPill.hidden = true;
    foot.append(minPill, ptsPill);
    body.append(canvasWrap, foot);
  } else if (cat === "gnss") {
    const gnssHead = gatewayEl("div", "control-gnss-head");
    const metaRight = gatewayEl("div", "control-gnss-head-meta");
    metaRight.append(gatewayEl("span", "control-gnss-acc"), gatewayEl("span", "control-gnss-sats"));
    gnssHead.append(gatewayEl("span", "control-gnss-fix", t("Waiting")), metaRight);
    const row = gatewayEl("div", "control-gnss-row");
    const canvas = gatewayEl("canvas", "control-gnss-mini-canvas");
    const coords = gatewayEl("div", "control-gnss-coords");
    const makeCoordLine = (tag, attr) => {
      const line = gatewayEl("div", "control-gnss-line");
      const val = gatewayEl("span", "control-gnss-val", "—");
      val.dataset[attr] = "1";
      line.append(gatewayEl("small", "control-gnss-key", tag), val);
      return line;
    };
    coords.append(
      makeCoordLine("LAT", "gnssLat"),
      makeCoordLine("LON", "gnssLon"),
      makeCoordLine("ALT", "gnssAlt"),
    );
    row.append(canvas, coords);
    body.append(gnssHead, row);
  } else if (cat === "data") {
    const kv = gatewayEl("div", "control-mini-kv-grid");
    kv.append(gatewayEl("span", "control-sensor-card-empty", t(source.reason || "Waiting for data")));
    body.append(kv);
  }

  const sampleState = gatewayEl("small", "control-sensor-sample-state");
  sampleState.hidden = true;
  card.append(head, body, sampleState);
  return card;
}

function controlBuildPresetRailCard(presetItem) {
  const isMap = presetItem.id === "preset:map";
  const card = gatewayEl("article", `control-sensor-card kind-${isMap ? "map" : "data"}`);
  card.dataset.presetId = presetItem.id;
  card.dataset.category = presetItem.cat;

  const head = gatewayEl("header", "control-sensor-card-head");
  const titleWrap = gatewayEl("div", "control-sensor-card-title-wrap");
  titleWrap.append(
    gatewayEl("span", "control-sensor-dot waiting"),
    gatewayEl("span", `control-sensor-type-tag ${isMap ? "map" : "data"}`, isMap ? "MAP" : "STATUS"),
    gatewayEl("span", "control-sensor-card-title", t(isMap ? "Map" : "Status")),
  );
  const actions = gatewayEl("div", "control-sensor-card-actions");
  const swapBtn = gatewayEl("button", "control-sensor-card-btn");
  swapBtn.type = "button";
  swapBtn.title = t("Swap to main");
  swapBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6"/><path d="M9 21H3v-6"/><path d="M21 3l-7 7"/><path d="M3 21l7-7"/></svg>';
  swapBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    cockpitBridge.perception.select?.(presetItem.id);
  });
  const unpinBtn = gatewayEl("button", "control-sensor-card-btn");
  unpinBtn.type = "button";
  unpinBtn.title = t("Remove from right of main view");
  unpinBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18"/><path d="m6 6 12 12"/></svg>';
  unpinBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    controlTogglePinEntry({ id: presetItem.id });
  });
  actions.append(swapBtn, unpinBtn);
  head.append(titleWrap, actions);

  const body = gatewayEl("div", "control-sensor-card-body");
  body.addEventListener("click", () => {
    cockpitBridge.perception.select?.(presetItem.id);
  });
  if (isMap) {
    const canvasWrap = gatewayEl("div", "control-sensor-canvas-wrap");
    canvasWrap.append(gatewayEl("canvas", "control-sensor-card-canvas"), gatewayEl("span", "control-sensor-card-empty"));
    const foot = gatewayEl("div", "control-sensor-card-foot");
    const posePill = gatewayEl("span", "control-sensor-metric-pts");
    posePill.dataset.mapPose = "1";
    posePill.hidden = true;
    foot.append(posePill);
    body.append(canvasWrap, foot);
  } else {
    body.append(gatewayEl("div", "control-mini-kv-grid"));
  }
  card.append(head, body);
  return card;
}

// Resolve each selected layer once per sample and fixed frame. A slow lookup
// processes the newest queued sample on completion instead of flooding the relay.
function controlMiniMapLayer(sub, target) {
  const input = sub.cloudFrame || sub.lidarFrame || sub.sample;
  if (!input || sub.source.status !== "ready") {
    sub.mapAlignment = null;
    return null;
  }
  let layer = sub.mapAlignment;
  if (!layer || layer.target !== target) {
    layer = sub.mapAlignment = { target, value: null };
  }
  if (layer.pending || (layer.input === input && (!layer.retryAt || Date.now() < layer.retryAt))) return layer;
  layer.input = input;
  layer.pending = true;
  const signal = gatewayControl.request?.signal;
  const meta = sub.layout || input;
  perceptionMapTransform(meta.frame_id, meta.stamp, signal, target).then(transform => {
    if (sub.category === "cloud" || sub.category === "lidar") {
      const cloud = sub.category === "cloud";
      const count = cloud ? input.count : input.xy.length / 2;
      const stride = Math.max(1, Math.ceil(count / 1500));
      const points = [];
      for (let i = 0; i < count; i += stride) {
        if (cloud) points.push(input.xyz[3*i], input.xyz[3*i+1], input.xyz[3*i+2]);
        else points.push(input.xy[2*i], input.xy[2*i+1], 0);
      }
      layer.value = perceptionTransformPoints(transform, points);
    } else {
      const planar = sub.category === "map" ? input : perceptionSamplePose(input);
      layer.value = perceptionAlignPlanar(planar, transform);
    }
    layer.error = "";
    layer.retryAt = 0;
  }).catch(error => {
    layer.value = null;
    layer.error = error.message;
    layer.retryAt = Date.now() + 2000;
  }).finally(() => {
    layer.pending = false;
    if (!signal?.aborted && sub.mapAlignment === layer && gatewayControl.sensorViews.get(sub.id) === sub) {
      controlRepaintSensor(sub.id);
    }
  });
  return layer;
}

function controlPaintPresetRailCard(card) {
  const presetId = card.dataset.presetId;
  const sources = gatewayControl.catalog?.sources || [];
  const subSources = controlPresetRailSources(presetId, sources);
  const subs = subSources.map((s) => controlEnsureSensorSubscription(s));
  const dot = card.querySelector(".control-sensor-dot");
  const isMap = presetId === "preset:map";
  const target = workspacePreferences().map.fixedFrame || "map";
  const layers = isMap ? subs.map(sub => controlMiniMapLayer(sub, target)) : [];
  const reasons = subs.map((sub, index) => {
    if (sub.source.status !== "ready") {
      return sub.source.reason || (sub.source.status === "stale" && perceptionSampleAgeText(0, sub.source))
        || t(gatewayStatus[sub.source.status] || "Waiting for data");
    }
    if (isMap && layers[index]?.error) return layers[index].error;
    return (isMap ? layers[index]?.value : sub.sample) ? "" : t("Waiting for data");
  });
  const ready = reasons.filter(reason => !reason).length;
  const summary = ready + "/" + subs.length;
  if (dot) {
    dot.className = "control-sensor-dot " + (ready && ready === subs.length ? "ready" : "waiting");
  }
  const tag = card.querySelector(".control-sensor-type-tag");
  tag.textContent = (isMap ? "MAP " : "STATUS ") + summary;
  card.title = subs.map((sub, i) => (sub.source.title || sub.id) + ": " + (reasons[i] || t("Live"))).join("\n");

  if (isMap) {
    const canvas = card.querySelector(".control-sensor-card-canvas");
    const empty = card.querySelector(".control-sensor-card-empty");
    const posePill = card.querySelector("[data-map-pose]");
    const gridIndex = subs.findIndex(sub => sub.category === "map");
    const alignedGrid = layers[gridIndex]?.value;
    const grid = alignedGrid || (subs[gridIndex]?.source.status === "ready" && subs[gridIndex].sample);
    // An unaligned raster is still useful by itself, in its native frame.
    const overlay = !grid || Boolean(alignedGrid);
    const pose = overlay && layers[subs.findIndex(sub => ["odometry", "pose"].includes(sub.source.kind))]?.value;
    const clouds = overlay ? layers.filter((layer, i) => ["lidar", "cloud"].includes(subs[i].category) && layer?.value)
      .map(layer => layer.value) : [];
    const drawn = canvas && drawControlMiniMap(canvas, { grid, pose, clouds });
    if (posePill) posePill.hidden = true;
    if (drawn) {
      if (empty) empty.hidden = true;
      if (posePill) {
        if (pose) {
          posePill.textContent = `X ${pose.x.toFixed(1)}m · Y ${pose.y.toFixed(1)}m`;
          posePill.hidden = false;
        } else if (grid) {
          posePill.textContent = `${grid.width}×${grid.height}`;
          posePill.hidden = false;
        } else {
          posePill.hidden = true;
        }
      }
    } else if (empty) {
      empty.hidden = false;
      empty.textContent = t("Waiting for data");
    }
    return;
  }

  const kv = card.querySelector(".control-mini-kv-grid");
  if (kv) {
    const metrics = [];
    for (const sub of subs) {
      if (!sub?.sample || sub.source.status !== "ready") continue;
      metrics.push(...controlExtractDataMetrics(sub.source, sub.sample).slice(0, 2));
    }
    controlRenderKvGrid(kv, metrics.slice(0, 4), t("Waiting for data"));
  }
}

function controlRenderSensorRail(classified) {
  const rail = gatewayById("controlSensorRail");
  if (!rail) return;

  const sources = gatewayControl.catalog?.sources || [];
  const railEntries = controlResolveRailEntries(classified, sources);
  const hiddenSet = new Set(gatewayControl.prefs.hiddenSensors || []);

  gatewayControl.mobileRailCount = railEntries.length;
  controlSyncMobileRailUi();

  const keyFor = (el) => el.dataset.presetId || ("source:" + el.dataset.sensorId);
  const existingCards = new Map([...rail.querySelectorAll(".control-sensor-card")].map((el) => [keyFor(el), el]));
  const totalVisibleCameras = classified.cameras.filter((entry) =>
    entry.id === classified.mainSource?.id || !hiddenSet.has(entry.id)).length;

  const nextItems = [];
  for (const item of railEntries) {
    let card = existingCards.get(item.id);
    if (item.kind === "source") {
      if (!card || card.dataset.category !== item.cat) {
        card = controlBuildSensorCard(item.source);
      } else {
        const titleEl = card.querySelector(".control-sensor-card-title");
        if (titleEl) titleEl.textContent = item.source.title || item.source.id;
      }
      nextItems.push({ item, card });
    } else {
      if (!card || card.dataset.category !== item.cat) {
        card = controlBuildPresetRailCard(item);
      }
      nextItems.push({ item, card });
    }
  }

  // Reorder/clean up DOM first so canvases have layout dimensions before painting.
  const validKeys = new Set(railEntries.map((item) => item.id));
  for (const [key, oldCard] of existingCards.entries()) {
    if (!validKeys.has(key)) {
      for (const img of oldCard.querySelectorAll("img")) {
        if (typeof gatewayDetachCamera === "function") gatewayDetachCamera(img);
        img.removeAttribute("src");
      }
      oldCard.remove();
    }
  }
  nextItems.forEach(({ card }, index) => {
    if (rail.children[index] !== card) rail.insertBefore(card, rail.children[index] || null);
  });

  for (const { item, card } of nextItems) {
    if (item.kind === "preset") {
      for (const s of item.subSources) controlEnsureSensorSubscription(s);
      controlPaintPresetRailCard(card);
    } else if (item.cat === "camera") {
      const source = item.source;
      const img = card.querySelector(".control-sensor-card-img");
      const empty = card.querySelector(".control-sensor-card-empty");
      controlPaintSensorStatus(card, source);
      const cam = controlSyncCameraImage(img, source, totalVisibleCameras);
      if (empty) {
        empty.hidden = cam.ready;
        empty.textContent = cam.failed ? t("Source unavailable") : t("Waiting for camera");
      }
    } else {
      const sub = controlEnsureSensorSubscription(item.source);
      controlPaintSensorCard(card, sub);
    }
  }
}

function controlRenderSensors() {
  const sources = gatewayControl.catalog?.sources || [];
  const classified = controlStageSources(sources);
  controlCleanupRemovedSensors(new Set(sources.map(source => source.id)));
  controlRenderMainStage(classified);
  controlRenderSensorRail(classified);
}

// ── Popover Renderers ──────────────────────────────────────────────────────

function controllerLockReason(entry) {
  return entry.reason || (!controllerHasLimits(entry) ? "Controller limits are not configured" : "Unavailable");
}

function controlRenderControllerMenu() {
  const menu = gatewayById("gatewayControllerMenu");
  if (!menu) return;
  menu.replaceChildren();
  const locked = gatewayControl.lockedControllers || [];
  const list = [...(gatewayControl.controllers || []), ...locked];
  if (!list.length) {
    menu.append(gatewayEl("div", "control-popover-empty", t("No chassis controller is ready")));
    return;
  }
  for (const entry of list) {
    const item = gatewayEl("button", "control-dropdown-item");
    item.type = "button";
    item.disabled = locked.includes(entry);
    item.setAttribute("role", "option");
    const selected = gatewayControl.controller?.id === entry.id;
    item.setAttribute("aria-selected", String(selected));
    const main = gatewayEl("div", "control-dropdown-item-main");
    main.append(gatewayEl("span", "control-dropdown-item-title", entry.title || entry.id));
    const subText = item.disabled ? t(controllerLockReason(entry)) : entry.control_mode === "move"
      ? `${entry.steps.forward_m} m · ${entry.steps.rotate_deg}°`
      : `${entry.limits.linear_x_max_mps} m/s · ${entry.limits.angular_z_max_rad_s} rad/s`;
    main.append(gatewayEl("span", "control-dropdown-item-sub", subText));
    const tag = gatewayEl("span", "control-dropdown-item-tag", t(entry.control_mode === "move" ? "Step" : "Continuous"));
    item.append(main, tag);
    item.addEventListener("click", () => {
      if (gatewayControl.drive) return;
      gatewayControl.prefs.controllerId = entry.id;
      saveWorkspacePreferences();
      controlClosePopovers(true);
      if (gatewayPerception.catalog) applyWorkspaceCatalog(gatewayPerception.catalog);
    });
    menu.append(item);
  }
}

function controlRenderOptionsPopover() {
  const popover = gatewayById("controlOptionsPopover");
  if (!popover) return;
  popover.replaceChildren();

  const head = gatewayEl("div", "control-popover-head");
  head.append(gatewayEl("span", "control-popover-title", t("Control options")));
  popover.append(head);
  const speedRow = gatewayEl("div", "control-options-row");
  speedRow.append(gatewayEl("span", "control-options-row-label", t("Speed")));
  const speeds = gatewayEl("div", "control-segmented-mini");
  speeds.id = "gatewaySpeedGroup";
  speeds.setAttribute("role", "group");
  speeds.setAttribute("aria-label", t("Speed preset"));
  for (const [value, label] of [["safe", "Low speed"], ["medium", "Medium"], ["fast", "Fast"], ["custom", "Custom speed"]]) {
    const btn = gatewayEl("button", "control-speed-btn" + (gatewayControl.speedPreset === value ? " on" : ""), t(label));
    btn.type = "button";
    btn.dataset.speed = value;
    btn.setAttribute("aria-pressed", String(gatewayControl.speedPreset === value));
    btn.disabled = !gatewayControl.controller || gatewayControl.controller.control_mode === "move";
    btn.addEventListener("click", () => {
      gatewayControl.speedPreset = value;
      gatewayControl.prefs.speedPreset = value;
      saveWorkspacePreferences();
      updateGatewayDriveButton();
    });
    speeds.append(btn);
  }
  speedRow.append(speeds);
  const customForm = gatewayEl("form", "control-custom-speed");
  customForm.id = "gatewayCustomSpeedRow";
  const controller = gatewayControl.controller;
  customForm.hidden = !controller || controller.control_mode === "move" || gatewayControl.speedPreset !== "custom";
  const values = controlEffectiveLimits(controller, "custom");
  const maxima = controlEffectiveLimits(controller, "fast");
  const fields = [["linear", "Forward and reverse (m/s)"], ["angular", "Turning (rad/s)"]];
  if (controlCanStrafe(controller)) fields.push(["lateral", "Sideways (m/s)"]);
  const inputs = new Map();
  for (const [axis, labelText] of fields) {
    const label = gatewayEl("label", "control-options-row", t(labelText));
    const input = gatewayEl("input");
    input.type = "number";
    input.min = "0";
    input.max = String(maxima[axis]);
    input.step = "any";
    input.required = true;
    input.value = values[axis];
    label.append(input);
    customForm.append(label);
    inputs.set(axis, input);
  }
  const apply = gatewayEl("button", "control-mini-btn", t("Apply"));
  apply.type = "submit";
  customForm.append(apply);
  customForm.addEventListener("submit", event => {
    event.preventDefault();
    if (!controller || gatewayControl.controller?.id !== controller.id) return;
    const speeds = Object.fromEntries([...inputs].map(([axis, input]) => [axis, input.valueAsNumber]));
    if (!Object.entries(speeds).every(([axis, value]) => Number.isFinite(value) && value >= 0 && value <= maxima[axis])) return;
    gatewayControl.prefs.customSpeeds = { ...gatewayControl.prefs.customSpeeds, [controller.id]: { lateral: 0, ...speeds } };
    saveWorkspacePreferences();
    controlClosePopovers(true);
  });
  popover.append(speedRow, customForm);
  const modeRow = gatewayEl("div", "control-options-row");
  modeRow.append(gatewayEl("span", "control-options-row-label", t("Joystick mode")));
  const modes = gatewayEl("div", "control-segmented-mini");
  for (const [mode, label] of [["single", "Single joystick"], ["dual", "Dual joysticks"]]) {
    const btn = gatewayEl("button", gatewayControl.prefs.joystickMode === mode ? "on" : "", t(label));
    btn.type = "button";
    btn.setAttribute("aria-pressed", String(gatewayControl.prefs.joystickMode === mode));
    btn.addEventListener("click", () => {
      if (gatewayControl.prefs.joystickMode === mode) return;
      if (gatewayControl.drive) stopGatewayDrive();
      gatewayControl.prefs.joystickMode = mode;
      saveWorkspacePreferences();
      controlApplyPrefsToDom();
      controlSyncJoystickVisual();
      controlRenderOptionsPopover();
    });
    modes.append(btn);
  }
  modeRow.append(modes);
  popover.append(modeRow);

  if (!isControlMobileViewport() && (gatewayControl.mobileRailCount || 0) > 0) {
    const railRow = gatewayEl("div", "control-options-row");
    railRow.append(gatewayEl("span", "control-options-row-label", t("Auxiliary views")));
    const railModes = gatewayEl("div", "control-segmented-mini");
    for (const [openVal, label] of [[true, "Show"], [false, "Hide"]]) {
      const btn = gatewayEl("button", gatewayControl.desktopRailOpen === openVal ? "on" : "", t(label));
      btn.type = "button";
      btn.setAttribute("aria-pressed", String(gatewayControl.desktopRailOpen === openVal));
      btn.addEventListener("click", () => {
        if (gatewayControl.desktopRailOpen === openVal) return;
        gatewayControl.desktopRailOpen = openVal;
        controlSyncMobileRailUi();
        controlRenderOptionsPopover();
      });
      railModes.append(btn);
    }
    railRow.append(railModes);
    popover.append(railRow);
  }

  const locked = gatewayControl.lockedControllers || [];
  const controllers = [...(gatewayControl.controllers || []), ...locked];
  if (controllers.length > 0 && isControlMobileViewport()) {
    const ctrlRow = gatewayEl("div", "control-options-row");
    ctrlRow.append(gatewayEl("span", "control-options-row-label", t("Controller")));
    const ctrlGroup = gatewayEl("div", "control-segmented-mini control-options-controllers");
    for (const entry of controllers) {
      const selected = gatewayControl.controller?.id === entry.id;
      const btn = gatewayEl("button", selected ? "on" : "", entry.title || entry.id);
      btn.type = "button";
      btn.disabled = Boolean(gatewayControl.drive) || locked.includes(entry);
      btn.setAttribute("aria-pressed", String(selected));
      if (locked.includes(entry)) btn.append(gatewayEl("span", "control-dropdown-item-sub", t(controllerLockReason(entry))));
      btn.addEventListener("click", () => {
        if (gatewayControl.drive) return;
        gatewayControl.prefs.controllerId = entry.id;
        saveWorkspacePreferences();
        if (gatewayPerception.catalog) applyWorkspaceCatalog(gatewayPerception.catalog);
        controlRenderOptionsPopover();
      });
      ctrlGroup.append(btn);
    }
    ctrlRow.append(ctrlGroup);
    popover.append(ctrlRow);
  }
}

// ── Page lifecycle & Catalog Sync ──────────────────────────────────────────

function controlEventKey(event) {
  if (event.code && directionKeys[event.code]) return event.code;
  const lower = event.key?.toLowerCase();
  return lower && directionKeys[lower] ? lower : null;
}

function controlSyncControllerSelect(enabled) {
  const select = gatewayById("gatewayControllerSelect");
  const wrap = gatewayById("gatewayControllerWrap");
  const label = gatewayById("gatewayControllerLabel");
  if (select) {
    const signature = enabled.map((entry) => entry.id + ":" + (entry.title || entry.id)).join("|");
    if (select.dataset.signature !== signature) {
      select.dataset.signature = signature;
      select.replaceChildren();
      for (const entry of enabled) {
        const option = document.createElement("option");
        option.value = entry.id;
        option.textContent = entry.title || entry.id;
        select.append(option);
      }
    }
    select.hidden = enabled.length <= 1;
    select.value = gatewayControl.controller?.id || "";
  }
  const controller = gatewayControl.controller || gatewayControl.lockedControllers?.[0];
  if (wrap) wrap.hidden = !controller;
  if (label) label.textContent = controller?.title || controller?.id || "";
  if (gatewayControl.openPopover === "controller") controlRenderControllerMenu();
}

function controlApplyCatalog(catalog) {
  if (typeof gatewayConfigureMux === "function") gatewayConfigureMux(catalog);
  const previous = gatewayControl.controller;
  const previousControllers = gatewayControl.catalog?.controllers;
  gatewayControl.catalog = catalog;
  const selection = selectControllers(catalog, gatewayControl.prefs.controllerId, gatewayControl.drive?.controller);
  const enabled = gatewayControl.controllers = selection.enabled;
  gatewayControl.lockedControllers = selection.locked;
  gatewayControl.controller = selection.controller;
  if (gatewayControl.openPopover === "options" && (previous?.id !== selection.controller?.id
      || JSON.stringify(previous?.limits) !== JSON.stringify(selection.controller?.limits)
      || (isControlMobileViewport() && JSON.stringify(previousControllers) !== JSON.stringify(catalog.controllers)))) {
    controlRenderOptionsPopover();
  }
  if (selection.lostArmed || (gatewayControl.drive && gatewayControl.drive.deploymentId !== catalog.deployment_id)) stopGatewayDrive(true);
  else if (gatewayControl.drive) gatewayControl.drive.controller = selection.controller;
  controlSyncControllerSelect(enabled);
  controlRenderSensors();
  controlRefreshAllSubscriptions();
  updateGatewayDriveButton();
  gatewayById("gatewayControlStatus").textContent = !catalog.discovery_ok ? t("Atlas discovery unavailable")
    : !selection.controller && selection.locked.length ? t(controllerLockReason(selection.locked[0])) : "";
}

function controlApplyOffline(message, { fromPerception = false } = {}) {
  gatewayControl.catalog = null;
  gatewayControl.controllers = [];
  gatewayControl.lockedControllers = [];
  gatewayControl.controller = null;
  stopGatewayDrive(true);
  controlSyncControllerSelect([]);
  if (!fromPerception) {
    cockpitBridge.perception.applyOffline?.(message, { fromControl: true });
  }
  controlRenderSensors();
  updateGatewayDriveButton();
  gatewayById("gatewayControlStatus").textContent = message || t("Gateway unavailable");
}

function controlSchedulePoll(delayMs = 2000) {
  gatewayScheduleCatalog(gatewayControl, controlPollCatalog, delayMs);
}

function controlPollCatalog() {
  return gatewayPollCatalog(gatewayControl, applyWorkspaceCatalog, workspaceCatalogUnavailable, controlPollCatalog);
}

function controlRelabel() {
  const cam = gatewayById("controlCamera");
  if (cam) cam.dataset.signature = "";
  if (gatewayPerception.catalog) applyWorkspaceCatalog(gatewayPerception.catalog);
  else if (gatewayControl.request) controlApplyOffline();
  else if (isWorkspacePage() && !state.settings.gatewayUrl) {
    controlApplyOffline(t("Client Gateway is not configured"));
  }
  updateGatewayDriveButton();
  if (gatewayControl.openPopover === "options") controlRenderOptionsPopover();
  if (gatewayControl.openPopover === "controller") controlRenderControllerMenu();
}

function startGatewayControl() {
  if (!isWorkspacePage()) return;
  gatewayLoadInterfaceConfig().then(() => {
    if (gatewayControl.catalog && gatewayControl.request) {
      applyWorkspaceCatalog(gatewayPerception.catalog);
    }
  }).catch(() => {});
  controlApplyPrefsToDom();
  const root = gatewayById("gatewayControl");
  root.hidden = false;
  root.dataset.workspaceMode = state.workspaceMode || "observe";
  if (document.hidden) {
    gatewayControl.pausedByVisibility = true;
    return;
  }
  gatewayControl.pausedByVisibility = false;
  if (gatewayControl.request) return;
  gatewayControl.request = new AbortController();
  clearInterval(gatewayControl.cameraTimer);
  gatewayControl.cameraTimer = setInterval(() => {
    if (!gatewayControl.catalog || document.hidden) return;
    controlRenderSensors();
    controlRefreshAllSubscriptions();
  }, 1000);
  controlPollCatalog();
}

function stopGatewayControl() {
  stopGatewayDrive();
  controlClosePopovers(false);
  gatewayControl.request?.abort();
  gatewayControl.request = null;
  gatewayControl.pausedByVisibility = false;
  gatewayControl.nextPollAt = 0;
  clearTimeout(gatewayControl.timer);
  gatewayControl.timer = null;
  clearInterval(gatewayControl.cameraTimer);
  gatewayControl.cameraTimer = null;
  gatewayControl.catalog = null;
  gatewayControl.controllers = [];
  gatewayControl.controller = null;

  for (const state of gatewayControl.sensorViews.values()) controlCloseSensorSubscription(state);
  gatewayControl.sensorViews.clear();

  const camera = gatewayById("controlCamera");
  for (const img of camera.querySelectorAll("img")) {
    if (typeof gatewayDetachCamera === "function") gatewayDetachCamera(img);
    img.removeAttribute("src");
  }
  camera.replaceChildren();
  camera.dataset.signature = "";

  const rail = gatewayById("controlSensorRail");
  if (rail) {
    for (const img of rail.querySelectorAll("img")) {
      if (typeof gatewayDetachCamera === "function") gatewayDetachCamera(img);
      img.removeAttribute("src");
    }
    rail.replaceChildren();
    rail.hidden = true;
  }
  const mainSensor = gatewayById("controlMainSensor");
  if (mainSensor) {
    mainSensor.replaceChildren();
    mainSensor.hidden = true;
    delete mainSensor.dataset.sourceId;
  }
  gatewayById("gatewayControl").hidden = true;
}

// ── Event Binding ──────────────────────────────────────────────────────────

function bindGatewayControl() {
  const area = gatewayById("gatewayControl");
  if (!area) return;

  const hudTop = area.querySelector(".control-hud-top");
  const railEl = gatewayById("controlSensorRail");
  const railToggleEl = gatewayById("controlRailToggle");
  if (hudTop && typeof ResizeObserver !== "undefined") {
    const syncHudHeight = () => {
      const areaTop = area.getBoundingClientRect().top;
      const hudBottom = hudTop.getBoundingClientRect().bottom - areaTop;
      const h = Math.max(0, Math.ceil(hudBottom));
      if (h > 0) area.style.setProperty("--hud-top-h", `${h + 6}px`);
      let safeTop = h;
      if (window.innerWidth <= 960) {
        if (railToggleEl && !railToggleEl.hidden) {
          safeTop = Math.max(safeTop, Math.ceil(railToggleEl.getBoundingClientRect().bottom - areaTop));
        }
        if (railEl && !railEl.hidden) {
          const railStyle = getComputedStyle(railEl);
          const railRect = railEl.getBoundingClientRect();
          if (railStyle.position === "absolute" && railStyle.flexDirection === "row"
              && railRect.top < areaTop + area.clientHeight * 0.45) {
            safeTop = Math.max(safeTop, Math.ceil(railRect.bottom - areaTop));
          }
        }
      }
      if (safeTop > 0) area.style.setProperty("--stage-safe-top", `${safeTop + 6}px`);
    };
    const ro = new ResizeObserver(syncHudHeight);
    ro.observe(hudTop);
    if (railEl) ro.observe(railEl);
    if (railToggleEl) ro.observe(railToggleEl);
    window.addEventListener("resize", () => {
      controlSyncMobileRailUi();
      updateGatewayDriveButton();
      syncHudHeight();
    });
    syncHudHeight();
  }

  gatewayById("cockpitViewMeta")?.addEventListener("click", (event) => {
    if (!isControlMobileViewport()) return;
    if (event.target.closest("button, details, summary, form, a, select, input")) return;
    cockpitBridge.perception.toggleDrawer?.(true);
  });

  gatewayById("controlRailToggle")?.addEventListener("click", () => {
    gatewayControl.mobileRailOpen = !gatewayControl.mobileRailOpen;
    controlSyncMobileRailUi();
  });

  const select = gatewayById("gatewayControllerSelect");
  if (select) {
    select.addEventListener("change", () => {
      if (gatewayControl.drive) return;
      gatewayControl.prefs.controllerId = select.value || null;
      saveWorkspacePreferences();
      if (gatewayPerception.catalog) applyWorkspaceCatalog(gatewayPerception.catalog);
    });
  }

  gatewayById("gatewayControllerTrigger")?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (gatewayControl.drive) return;
    controlTogglePopover("controller");
  });

  gatewayById("controlOptionsBtn")?.addEventListener("click", (event) => {
    event.stopPropagation();
    controlTogglePopover("options");
  });

  gatewayById("controlResetMainBtn")?.addEventListener("click", () => {
    controlSetMainSource(null);
  });

  const fsBtn = gatewayById("controlFullscreenBtn");
  if (fsBtn) {
    const syncFsIcon = () => {
      const isFs = document.fullscreenElement === area;
      fsBtn.setAttribute("aria-pressed", String(isFs));
      const enter = fsBtn.querySelector(".control-fs-enter");
      const exit = fsBtn.querySelector(".control-fs-exit");
      if (enter) enter.hidden = isFs;
      if (exit) exit.hidden = !isFs;
    };
    fsBtn.addEventListener("click", async () => {
      try {
        if (document.fullscreenElement === area) await document.exitFullscreen();
        else if (area.requestFullscreen) await area.requestFullscreen();
      } catch (_) {
        // Ignore fullscreen rejection in headless / restricted contexts.
      }
      syncFsIcon();
    });
    document.addEventListener("fullscreenchange", syncFsIcon);
  }

  gatewayById("gatewayDrive").addEventListener("click", () => {
    if (gatewayControl.drive) return stopGatewayDrive();
    armGatewayDrive();
  });

  area.addEventListener("pointerdown", (event) => {
    if (gatewayControl.openPopover && !event.target.closest(".control-popover, .control-dropdown-wrap, .control-popover-wrap")) {
      controlClosePopovers(false);
    }
    if (!gatewayControl.drive) return;
    if (!event.target.closest("input,textarea,select,button,a,[contenteditable]")) {
      area.focus({ preventScroll: true });
    }
  });

  document.addEventListener("pointerdown", (event) => {
    if (gatewayControl.openPopover && !event.target.closest(".control-popover, .control-dropdown-wrap, .control-popover-wrap")) {
      controlClosePopovers(false);
    }
    if (gatewayControl.drive && !area.contains(event.target)) {
      stopGatewayDrive();
    }
  });

  window.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !isWorkspacePage()) return;
    if (gatewayControl.openPopover) {
      event.preventDefault();
      controlClosePopovers(true);
      return;
    }
    if (gatewayControl.drive) {
      event.preventDefault();
      stopGatewayDrive();
    }
  });

  area.addEventListener("keydown", (event) => {
    const drive = gatewayControl.drive;
    if (!drive || document.hidden || !document.hasFocus()) return;
    const key = controlEventKey(event);
    const direction = key ? directionKeys[key] : null;
    if (!direction || event.ctrlKey || event.altKey || event.metaKey
        || event.target.closest("input,textarea,select,[contenteditable]")) return;
    event.preventDefault();
    gatewayDrivePress(drive, key, direction);
  });

  window.addEventListener("keyup", (event) => {
    const drive = gatewayControl.drive;
    if (!drive) return;
    const key = controlEventKey(event);
    if (key) gatewayDriveRelease(drive, key);
    else if (event.key) gatewayDriveRelease(drive, event.key.toLowerCase());
  });

  area.addEventListener("focusout", (event) => {
    if (event.relatedTarget && !area.contains(event.relatedTarget)) {
      stopGatewayDrive();
    }
  });
  window.addEventListener("blur", () => stopGatewayDrive());
  window.addEventListener("offline", () => stopGatewayDrive(true));
  if (window.screen?.orientation?.addEventListener) {
    window.screen.orientation.addEventListener("change", () => stopGatewayDrive());
  } else {
    window.addEventListener("orientationchange", () => stopGatewayDrive());
  }
  window.addEventListener("pagehide", () => stopGatewayDrive());

  // Each joystick owns its pointer, so two fingers can control separate axes.
  const bindJoystick = (joystick, axis) => {
    if (!joystick) return;
    const updateFromPointer = (event) => {
      const drive = gatewayControl.drive;
      if (!drive) return;
      const dual = gatewayControl.prefs.joystickMode === "dual";
      if (!dual && axis !== "move") return;
      const active = dual ? drive.dualPointers[axis] : null;
      if (dual ? active?.id !== event.pointerId : drive.pointerId !== event.pointerId) return;
      // Without pointer capture a missed mouseup outside the window would leave
      // the stick stuck on plain hover moves.
      if (event.pointerType === "mouse" && event.buttons === 0) {
        releasePointer(event);
        return;
      }
      const radius = controlJoystickTravelRadius(joystick);
      const origin = dual ? active.origin : drive.pointerOrigin;
      const dx = event.clientX - origin.x;
      const dy = event.clientY - origin.y;
      const vec = controlJoystickVectorFromPointer(
        dual && axis === "move" && !controlCanStrafe(drive.controller) ? 0 : dx,
        dual && axis === "turn" && !active.anchor ? 0 : dy, radius);
      if (dual) active.vector = vec;
      else drive.pointerVector = vec;
      controlSyncJoystickVisual();
      if (drive.mode === "move") {
        const dir = controlJoystickMoveDirection(vec.linear, dual && axis === "move" ? 0 : vec.angular);
        const previous = dual ? active.step : drive.pointerMovedStep;
        if (!dir) {
          if (dual) active.step = null;
          else drive.pointerMovedStep = null;
        } else if (previous !== dir && !drive.pending) {
          if (dual) active.step = dir;
          else drive.pointerMovedStep = dir;
          gatewayDriveStep(drive, dir);
        }
      } else pumpGatewayDrive(drive);
    };
    const releasePointer = (event) => {
      const drive = gatewayControl.drive;
      if (!drive) return;
      const dual = gatewayControl.prefs.joystickMode === "dual";
      if (!dual && axis !== "move") return;
      if (dual) {
        if (drive.dualPointers[axis]?.id !== event.pointerId) return;
        drive.dualPointers[axis] = null;
        joystick.style.transform = "";
      } else {
        if (drive.pointerId !== event.pointerId) return;
        drive.pointerId = null;
        drive.pointerOrigin = null;
        joystick.style.transform = "";
        drive.pointerVector = null;
        drive.pointerMovedStep = null;
      }
      controlSyncJoystickVisual();
      if (drive.mode !== "move") {
        drive.stopRequested = true;
        pumpGatewayDrive(drive);
      }
    };
    joystick.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      if (!gatewayControl.controller || gatewayControl.stopping || document.hidden) return;
      const dual = gatewayControl.prefs.joystickMode === "dual";
      if (!dual && axis === "turn") return;
      event.preventDefault();
      const drive = gatewayControl.drive || armGatewayDrive();
      if (!drive) return;
      if (dual) {
        if (drive.dualPointers[axis]) return;
        const origin = { x: event.clientX, y: event.clientY };
        controlSetJoystickPointerOffset(joystick, origin);
        drive.dualPointers[axis] = { id: event.pointerId, origin, vector: { linear: 0, angular: 0 }, step: null,
          anchor: axis === "turn" ? controlHeadingFeedback(drive.controller) : null };
      } else {
        if (drive.pointerId != null) return;
        const origin = { x: event.clientX, y: event.clientY };
        controlSetJoystickPointerOffset(joystick, origin);
        drive.pointerId = event.pointerId;
        drive.pointerOrigin = origin;
      }
      updateFromPointer(event);
    });
    // Track on the window, not only on the pad: the finger can leave the
    // element while the gesture is still active.
    window.addEventListener("pointermove", updateFromPointer);
    for (const type of ["pointerup", "pointercancel"]) {
      window.addEventListener(type, releasePointer);
    }
  };
  bindJoystick(gatewayById("controlJoystick"), "move");
  bindJoystick(gatewayById("controlTurnJoystick"), "turn");

  gatewayById("gatewayStop")?.addEventListener("click", haltGatewayDrive);
}

window.addEventListener("robonix:i18n", controlRelabel);
window.addEventListener("robonix:theme", () => {
  if (!gatewayControl.catalog) return;
  controlRenderSensors();
  for (const sourceId of gatewayControl.sensorViews.keys()) {
    controlRepaintSensor(sourceId);
  }
});
bindGatewayControl();

if (typeof cockpitBridge !== "undefined") {
  Object.assign(cockpitBridge.control, {
    renderSensors: controlRenderSensors,
    applyOffline: controlApplyOffline,
    togglePinEntry: controlTogglePinEntry,
    isEntryInRail: controlIsEntryInRail,
    stopDrive: stopGatewayDrive,
    closePopovers: controlClosePopovers,
  });
}
