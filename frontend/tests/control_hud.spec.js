const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("@playwright/test");

const SHOT_DIR = path.resolve(__dirname, "../test-results/control-screenshots");

function makeCameraSvg(label, accent, horizonOffset = 0) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#0f172a"/>
        <stop offset="100%" stop-color="#1e293b"/>
      </linearGradient>
      <linearGradient id="floor" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#111827"/>
        <stop offset="100%" stop-color="#06090f"/>
      </linearGradient>
    </defs>
    <rect width="960" height="${260 + horizonOffset}" fill="url(#sky)"/>
    <rect y="${260 + horizonOffset}" width="960" height="${280 - horizonOffset}" fill="url(#floor)"/>
    <g stroke="${accent}" stroke-opacity="0.28" stroke-width="1.5" fill="none">
      <line x1="480" y1="${260 + horizonOffset}" x2="40" y2="540"/>
      <line x1="480" y1="${260 + horizonOffset}" x2="260" y2="540"/>
      <line x1="480" y1="${260 + horizonOffset}" x2="700" y2="540"/>
      <line x1="480" y1="${260 + horizonOffset}" x2="920" y2="540"/>
      <line x1="180" y1="${340 + horizonOffset * 0.5}" x2="780" y2="${340 + horizonOffset * 0.5}"/>
      <line x1="80" y1="${430 + horizonOffset * 0.3}" x2="880" y2="${430 + horizonOffset * 0.3}"/>
    </g>
    <rect x="410" y="${210 + horizonOffset}" width="140" height="110" rx="8" fill="#1e293b" stroke="${accent}" stroke-width="2.5"/>
    <text x="480" y="${270 + horizonOffset}" fill="#e2e8f0" font-family="monospace" font-size="22" text-anchor="middle">${label}</text>
  </svg>`;
}

const frontSvg = makeCameraSvg("FRONT CAM", "#38bdf8", 0);
const rearSvg = makeCameraSvg("REAR CAM", "#f59e0b", 12);
const depthSvg = makeCameraSvg("DEPTH MAP", "#a78bfa", -8);

function buildCatalog() {
  return {
    deployment_id: "fixture-deployment",
    discovery_ok: true,
    controllers: [
      {
        id: "chassis_twist",
        title: "Chassis Twist",
        status: "ready",
        control_mode: "twist",
        command_path: "/api/v1/controllers/chassis_twist/command",
        limits: { linear_x_max_mps: 0.8, linear_y_max_mps: 0.8, angular_z_max_rad_s: 1.6 },
      },
      {
        id: "chassis_step",
        title: "Chassis Step",
        status: "ready",
        control_mode: "move",
        command_path: "/api/v1/controllers/chassis_step/move",
        steps: { forward_m: 0.15, rotate_deg: 20 },
      },
    ],
    sources: [
      {
        id: "cam_front",
        kind: "rgb",
        status: "ready",
        title: "Front RGB",
        snapshot_path: "/api/v1/sources/cam_front/snapshot",
        stream_path: "/api/v1/sources/cam_front/stream",
      },
      {
        id: "cam_rear",
        kind: "rgb",
        status: "ready",
        title: "Rear RGB",
        snapshot_path: "/api/v1/sources/cam_rear/snapshot",
        stream_path: "/api/v1/sources/cam_rear/stream",
      },
      {
        id: "cam_depth",
        kind: "depth",
        status: "ready",
        title: "Front Depth",
        snapshot_path: "/api/v1/sources/cam_depth/snapshot",
      },
      {
        id: "lidar_2d",
        kind: "scan2d",
        status: "ready",
        title: "2D LiDAR",
        snapshot_path: "/api/v1/sources/lidar_2d/snapshot",
        binary_path: "/api/v1/sources/lidar_2d/binary",
        binary_layout: {
          angle_min: -Math.PI,
          angle_max: Math.PI,
          angle_increment: Math.PI / 18,
          range_min: 0.15,
          range_max: 8.0,
          ranges_count: 36,
          intensities_count: 0,
        },
      },
      {
        id: "gnss_fix",
        kind: "fields",
        status: "ready",
        title: "GNSS NavSat",
        contract_id: "robonix/primitive/gnss/fix",
        snapshot_path: "/api/v1/sources/gnss_fix/snapshot",
        message_fields: [
          { name: "latitude", type: "float64" },
          { name: "longitude", type: "float64" },
          { name: "altitude", type: "float64" },
        ],
      },
    ],
    inputs: [
      {
        id: "nav_goal",
        status: "ready",
        title: "Navigate Goal",
        provider_id: "nav2",
        contract_id: "robonix/primitive/nav/goal",
        publish_path: "/api/v1/inputs/nav_goal/publish",
        request_fields: [
          { name: "x", type: "float64", primitive: true },
          { name: "y", type: "float64", primitive: true },
          { name: "heading", type: "string", primitive: true },
        ],
      },
    ],
  };
}

async function setupControlMock(page, state) {
  await page.addInitScript(() => {
    localStorage.setItem("robonix.lang", "en");
    localStorage.removeItem("robonix.control.prefs.v1");
  });
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  await page.route("**/api/gateway/v1/catalog", (route) => route.fulfill({ json: buildCatalog() }));

  await page.route("**/api/gateway/v1/sources/cam_front/**", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: frontSvg }));
  await page.route("**/api/gateway/v1/sources/cam_rear/**", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: rearSvg }));
  await page.route("**/api/gateway/v1/sources/cam_depth/**", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: depthSvg }));

  const scanRanges = new Float32Array(36);
  for (let i = 0; i < 36; i++) {
    const angle = -Math.PI + i * (Math.PI / 18);
    // Front obstacle close (~0.65m), sides ~2.8m, rear ~1.5m
    if (Math.abs(angle) < 0.45) scanRanges[i] = 0.65;
    else if (Math.abs(angle) > 2.4) scanRanges[i] = 1.45;
    else scanRanges[i] = 2.8 + 0.6 * Math.sin(angle * 3);
  }
  await page.route("**/api/gateway/v1/sources/lidar_2d/binary", (route) =>
    route.fulfill({
      contentType: "application/octet-stream",
      body: Buffer.from(scanRanges.buffer),
      headers: {
        "X-Gateway-Layout": JSON.stringify(buildCatalog().sources[3].binary_layout),
        "X-Gateway-Sequence": "1",
      },
    }));

  let gnssTick = 0;
  await page.route("**/api/gateway/v1/sources/gnss_fix/snapshot", (route) => {
    gnssTick += 1;
    return route.fulfill({
      json: {
        fields: {
          latitude: 31.23041 + gnssTick * 0.00003,
          longitude: 121.47371 + gnssTick * 0.00004,
          altitude: 14.6,
          satellites: 18,
          hdop: 0.72,
          fix_type: "RTK Fix",
        },
      },
    });
  });

  await page.route("**/api/gateway/v1/controllers/chassis_twist/command", (route) => {
    state.twistCmds.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await page.route("**/api/gateway/v1/controllers/chassis_step/move", (route) => {
    state.stepCmds.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await page.route("**/api/gateway/v1/inputs/nav_goal/publish", (route) => {
    state.inputsPublished.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
}

async function ensureSensorRailVisible(page) {
  const toggle = page.locator("#controlRailToggle");
  if (await toggle.isVisible() && await toggle.getAttribute("aria-expanded") !== "true") {
    await toggle.click();
  }
}

test("Control HUD full-screen stage, all buttons/popovers/dropdowns, sensors & joystick", async ({ page }, testInfo) => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const viewportTag = testInfo.project.name; // desktop | mobile
  const state = { twistCmds: [], stepCmds: [], inputsPublished: [] };
  await setupControlMock(page, state);

  await page.goto("/#control");

  // 1. Main camera fills stage; auxiliary sensors (other cameras, LiDAR, GNSS) auto-appear (or expand via toggle on mobile).
  await expect(page.locator("#controlCamera img")).toHaveAttribute("src", /cam_front/);
  if (viewportTag === "mobile") {
    await expect(page.locator("#controlRailToggle")).toBeVisible();
    await expect(page.locator("#controlSensorRail")).toBeHidden();
    await ensureSensorRailVisible(page);
  }
  await expect(page.locator('#controlSensorRail [data-sensor-id="cam_rear"]')).toBeVisible();
  await expect(page.locator('#controlSensorRail [data-sensor-id="cam_depth"]')).toBeVisible();
  await expect(page.locator('#controlSensorRail [data-sensor-id="lidar_2d"]')).toBeVisible();
  await expect(page.locator('#controlSensorRail [data-sensor-id="gnss_fix"]')).toBeVisible();
  await expect(page.locator('#controlSensorRail [data-sensor-id="lidar_2d"]')).toContainText("Nearest 0.65 m");
  await expect(page.locator('#controlSensorRail [data-sensor-id="gnss_fix"]')).toContainText("RTK Fix");
  await expect(page.locator('#controlSensorRail [data-sensor-id="gnss_fix"]')).toContainText("18 sat");

  // Verify main camera fills unobstructed stage (full viewport on desktop, safe band on mobile portrait).
  const stageBox = await page.locator("#controlStage").boundingBox();
  const rootBox = await page.locator("#gatewayControl").boundingBox();
  expect(stageBox.width).toBeCloseTo(rootBox.width, 0);
  if (viewportTag === "desktop") {
    expect(stageBox.height).toBeCloseTo(rootBox.height, 0);
  } else {
    const hudTopBox = await page.locator(".control-hud-top").boundingBox();
    const railBox = await page.locator("#controlSensorRail").boundingBox();
    expect(stageBox.y).toBeGreaterThanOrEqual(hudTopBox.y + hudTopBox.height - 1);
    expect(railBox.y).toBeGreaterThanOrEqual(stageBox.y + stageBox.height - 2);
  }

  // Verify joystick does not overlap bottom dock or sensor rail.
  const joyBox = await page.locator("#controlJoystick").boundingBox();
  const dockBox = await page.locator(".control-bottom-dock").boundingBox();
  expect(joyBox.x + joyBox.width).toBeLessThanOrEqual(dockBox.x + 2);
  if (viewportTag === "mobile") {
    const railBox = await page.locator("#controlSensorRail").boundingBox();
    const camBox = await page.locator("#controlCamera img").boundingBox();
    expect(railBox.y + railBox.height).toBeLessThanOrEqual(joyBox.y + 2);
    expect(camBox.y).toBeGreaterThanOrEqual(stageBox.y - 1);
    expect(camBox.y + camBox.height).toBeLessThanOrEqual(stageBox.y + stageBox.height + 1);

    // Verify landscape mobile docks a readable side rail without blocking center stage.
    await page.setViewportSize({ width: 844, height: 390 });
    const lRailBox = await page.locator("#controlSensorRail").boundingBox();
    const lRootBox = await page.locator("#gatewayControl").boundingBox();
    const lDockBox = await page.locator(".control-bottom-dock").boundingBox();
    expect(lRailBox.width).toBeGreaterThanOrEqual(190);
    expect(lRailBox.width).toBeLessThanOrEqual(240);
    expect(lRailBox.x).toBeGreaterThanOrEqual(lRootBox.x + lRootBox.width - 250);
    expect(lRailBox.y + lRailBox.height).toBeLessThanOrEqual(lDockBox.y + 2);
    await page.setViewportSize({ width: 390, height: 844 });
  }

  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-01-default.png`) });

  // 2. Switch controller via custom dropdown on desktop, or via Control Options popover on mobile.
  if (viewportTag === "mobile") {
    await page.locator("#controlOptionsBtn").click();
    await expect(page.locator("#controlOptionsPopover")).toBeVisible();
    await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-02-controller-menu.png`) });
    await page.locator("#controlOptionsPopover .control-options-controllers button", { hasText: "Chassis Step" }).click();
    await expect(page.locator("#gatewayControllerSelect")).toHaveValue("chassis_step");
    await page.locator("#controlOptionsPopover .control-options-controllers button", { hasText: "Chassis Twist" }).click();
    await expect(page.locator("#gatewayControllerSelect")).toHaveValue("chassis_twist");
    await page.keyboard.press("Escape");
  } else {
    await page.locator("#gatewayControllerTrigger").click();
    await expect(page.locator("#gatewayControllerMenu")).toBeVisible();
    await expect(page.locator("#gatewayControllerMenu .control-dropdown-item")).toHaveCount(2);
    await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-02-controller-menu.png`) });
    await page.locator("#gatewayControllerMenu .control-dropdown-item", { hasText: "Chassis Step" }).click();
    await expect(page.locator("#gatewayControllerMenu")).toBeHidden();
    await expect(page.locator("#gatewayControllerSelect")).toHaveValue("chassis_step");

    // Switch back to Twist controller via custom dropdown.
    await page.locator("#gatewayControllerTrigger").click();
    await page.locator("#gatewayControllerMenu .control-dropdown-item", { hasText: "Chassis Twist" }).click();
    await expect(page.locator("#gatewayControllerSelect")).toHaveValue("chassis_twist");
  }

  // 3. Speed presets live in control settings.
  await page.locator("#controlOptionsBtn").click();
  await page.locator("#gatewaySpeedGroup button[data-speed='medium']").click();
  await expect(page.locator("#gatewaySpeedGroup button[data-speed='medium']")).toHaveAttribute("aria-pressed", "true");
  await page.locator("#gatewaySpeedGroup button[data-speed='safe']").click();
  await page.keyboard.press("Escape");

  // 4. Open right Views drawer -> inspect pin-to-right buttons, unpin & re-pin Front Depth, then close.
  await page.locator("#perceptionViewsToggle").click();
  await expect(page.locator("#perceptionViews")).toBeVisible();
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-03-sensors-popover.png`) });
  await page.locator(".perception-row[data-view-id='source:cam_depth'] .perception-pin-btn").click();
  await expect(page.locator('#controlSensorRail [data-sensor-id="cam_depth"]')).toBeHidden();
  await page.locator(".perception-row[data-view-id='source:cam_depth'] .perception-pin-btn").click();
  await expect(page.locator('#controlSensorRail [data-sensor-id="cam_depth"]')).toBeVisible();
  if (page.viewportSize().width <= 1100) {
    await page.locator("#perceptionViewsClose").click();
  } else {
    await page.locator("#perceptionViewsToggle").click();
  }

  // 5. Switch between single and dual joystick modes.
  await page.locator("#controlOptionsBtn").click();
  await expect(page.locator("#controlOptionsPopover")).toBeVisible();
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-04-options-popover.png`) });
  await page.getByRole("button", { name: "Dual joysticks" }).click();
  await expect(page.locator("#controlTurnJoystick")).toBeVisible();
  await page.getByRole("button", { name: "Single joystick" }).click();
  await expect(page.locator("#controlTurnJoystick")).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(page.locator("#controlOptionsPopover")).toBeHidden();

  // Generic write controls are not offered in the chassis HUD.
  await expect(page.locator("#controlInputsBtn")).toHaveCount(0);

  // 7. Click auxiliary sensor cards to swap into Main stage (Rear cam -> LiDAR -> GNSS -> Back to Main cam).
  await ensureSensorRailVisible(page);
  await page.locator('#controlSensorRail [data-sensor-id="cam_rear"] .control-sensor-card-body').click();
  await expect(page.locator("#controlCamera img")).toHaveAttribute("src", /cam_rear/);
  await expect(page.locator("#controlResetMainBtn")).toBeVisible();
  await ensureSensorRailVisible(page);
  await expect(page.locator('#controlSensorRail [data-sensor-id="cam_front"]')).toBeVisible();

  await page.locator('#controlSensorRail [data-sensor-id="lidar_2d"] .control-sensor-card-body').click();
  await expect(page.locator("#controlMainSensor")).toBeVisible();
  await expect(page.locator("#controlMainSensor canvas")).toBeVisible();
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-06-lidar-main.png`) });

  await ensureSensorRailVisible(page);
  await page.locator('#controlSensorRail [data-sensor-id="gnss_fix"] .control-sensor-card-body').click();
  await expect(page.locator("#controlMainSensor .control-main-gnss-panel")).toBeVisible();
  await expect(page.locator("#controlMainSensor")).toContainText("31.23");
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-07-gnss-main.png`) });

  await page.locator("#controlResetMainBtn").click();
  await expect(page.locator("#controlCamera img")).toHaveAttribute("src", /cam_front/);
  await expect(page.locator("#controlResetMainBtn")).toBeHidden();

  // 8. Virtual joystick: keyboard arm + movement syncs joystick + touch drag auto-arms & sends proportional twist.
  await page.locator("#gatewayDrive").click();
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.down("w");
  await page.keyboard.down("d");
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0.24, angular_z: -0.48 });
  await expect(page.locator("#controlJoystick")).toHaveClass(/is-active/);
  await expect(page.locator("#controlVelocityReadout")).toHaveCount(0);
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-08-joystick-active.png`) });
  await page.keyboard.up("w");
  await page.keyboard.up("d");
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });
  await page.keyboard.press("Escape");
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "false");

  await expect(page.locator("#gatewayDrive")).toBeEnabled();

  // Direct touch/pointer drag on joystick auto-arms without pressing #gatewayDrive first.
  const jBox = await page.locator("#controlJoystick").boundingBox();
  const jcx = jBox.x + jBox.width / 2;
  const jcy = jBox.y + jBox.height / 2;
  await page.locator("#controlJoystick").dispatchEvent("pointerdown", {
    pointerId: 7, button: 0, clientX: jcx, clientY: jcy,
  });
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });
  await page.evaluate(({ x, y }) => {
    const event = new PointerEvent("pointermove", { pointerId: 7, button: 0, clientX: x, clientY: y, bubbles: true });
    window.dispatchEvent(event);
  }, { x: jcx, y: jcy - jBox.height * 0.25 });
  await expect.poll(() => (state.twistCmds.at(-1)?.linear_x ?? 0)).toBeGreaterThan(0.05);
  await expect.poll(() => (state.twistCmds.at(-1)?.linear_x ?? 1)).toBeLessThan(0.25);
  await page.locator("#gatewayStop").click();
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });
  await page.locator("#controlJoystick").dispatchEvent("pointerup", { pointerId: 7 });

  // 9. Fullscreen button toggles cleanly on desktop; hidden on compact mobile HUD.
  if (viewportTag === "desktop") {
    await page.locator("#controlFullscreenBtn").click();
  } else {
    await expect(page.locator("#controlFullscreenBtn")).toBeHidden();
  }
});

test("Redesigned Fields matrix grouping, Generic JSON inspector, Snapshot pill & LiDAR zoom", async ({ page }, testInfo) => {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const viewportTag = testInfo.project.name;

  const catalog = {
    discovery_ok: true,
    controllers: buildCatalog().controllers,
    sources: [
      buildCatalog().sources[0],
      buildCatalog().sources[3], // lidar_2d
      buildCatalog().sources[4], // gnss_fix
      {
        id: "odom_data",
        kind: "odometry",
        status: "ready",
        title: "Chassis Odom",
        snapshot_path: "/api/v1/sources/odom_data/snapshot",
      },
      {
        id: "cam_intrinsics",
        kind: "fields",
        status: "ready",
        title: "Camera Intrinsics",
        snapshot_path: "/api/v1/sources/cam_intrinsics/snapshot",
      },
      {
        id: "raw_telemetry",
        kind: "unknown_custom",
        status: "ready",
        title: "Raw Telemetry",
        snapshot_path: "/api/v1/sources/raw_telemetry/snapshot",
      },
    ],
    queries: [
      {
        id: "snap_q",
        kind: "query",
        status: "ready",
        title: "High-Res Snapshot",
        contract_id: "robonix/primitive/camera/snapshot",
        snapshot_path: "/api/v1/rpc/snap_q/snapshot",
      },
    ],
  };

  await page.addInitScript(() => {
    localStorage.setItem("robonix.lang", "en");
    localStorage.removeItem("robonix.control.prefs.v1");
  });
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  await page.route("**/api/gateway/v1/catalog", (route) => route.fulfill({ json: catalog }));
  await page.route("**/api/gateway/v1/sources/cam_front/**", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: frontSvg }));
  await page.route("**/api/gateway/v1/rpc/snap_q/snapshot", (route) =>
    route.fulfill({ contentType: "image/svg+xml", body: rearSvg }));

  const scanRanges = new Float32Array(36);
  for (let i = 0; i < 36; i++) {
    const angle = -Math.PI + i * (Math.PI / 18);
    scanRanges[i] = Math.abs(angle) < 0.45 ? 0.65 : 2.6;
  }
  await page.route("**/api/gateway/v1/sources/lidar_2d/binary", (route) =>
    route.fulfill({
      contentType: "application/octet-stream",
      body: Buffer.from(scanRanges.buffer),
      headers: { "X-Gateway-Layout": JSON.stringify(buildCatalog().sources[3].binary_layout), "X-Gateway-Sequence": "1" },
    }));
  await page.route("**/api/gateway/v1/sources/gnss_fix/snapshot", (route) => route.fulfill({
    json: { fields: { latitude: 31.2304, longitude: 121.4737, altitude: 14.6, satellites: 18, hdop: 0.7, fix_type: "RTK Fix" } },
  }));
  await page.route("**/api/gateway/v1/sources/odom_data/snapshot", (route) => route.fulfill({
    json: { position: { x: 1.25, y: -0.4 }, orientation: { w: 1 }, linear_velocity: { x: 0.32 }, angular_velocity: { z: -0.15 } },
  }));
  await page.route("**/api/gateway/v1/sources/cam_intrinsics/snapshot", (route) => route.fulfill({
    json: {
      fields: {
        width: 1280,
        height: 720,
        calibrated: true,
        distortion_model: "plumb_bob",
        "k[0]": 612.4, "k[1]": 0, "k[2]": 640,
        "k[3]": 0, "k[4]": 612.8, "k[5]": 360,
        "k[6]": 0, "k[7]": 0, "k[8]": 1,
      },
    },
  }));
  await page.route("**/api/gateway/v1/sources/raw_telemetry/snapshot", (route) => route.fulfill({
    json: { mode: "autonomous", battery: 88.5, active: true, diagnostics: { temp_c: 41.2, link: "ok" } },
  }));

  // 1. Perception: Fields view groups k[0..8] into a 3x3 matrix card & renders boolean pill + search filter
  await page.goto("/#perception");
  if (page.viewportSize().width <= 1100) await page.getByRole("button", { name: "Views", exact: true }).click();
  await page.locator(".perception-row", { hasText: "Camera Intrinsics" }).click();
  await expect(page.locator("#gatewayMain .metric-group-card")).toHaveCount(1);
  await expect(page.locator("#gatewayMain .metric-group-badge")).toHaveText("3×3");
  await expect(page.locator("#gatewayMain .metric-bool.is-true")).toBeVisible();
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-09-fields-redesigned.png`) });
  await page.locator("#gatewayMain .fields-search").fill("width");
  await expect(page.locator("#gatewayMain .metric-group-card")).toBeHidden();
  await page.locator("#gatewayMain .fields-search").fill("");

  // 2. Perception: Generic JSON inspector with syntax tokens + Compact/Pretty toggle
  if (page.viewportSize().width <= 1100) await page.getByRole("button", { name: "Views", exact: true }).click();
  await page.locator(".perception-row", { hasText: "Raw Telemetry" }).click();
  await expect(page.locator("#gatewayMain .generic-inspector")).toBeVisible();
  await expect(page.locator("#gatewayMain .json-key").first()).toBeVisible();
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-10-generic-redesigned.png`) });
  await page.getByRole("button", { name: "Compact" }).click();
  await expect(page.getByRole("button", { name: "Pretty" })).toBeVisible();

  const actions = page.locator("#gatewayMain .generic-actions");
  await actions.getByText("Pretty", { exact: true }).click();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  const copy = actions.locator("button").last();
  await copy.click();
  const sample = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
  expect(sample.diagnostics.temp_c).toBe(41.2);
  await page.evaluate(() => { window.copyText = () => Promise.reject(new Error("denied")); });
  await copy.click();
  await expect(copy).toHaveText("Copy failed");

  // 3. Perception: Snapshot camera floating bottom-center Capture pill
  if (page.viewportSize().width <= 1100) await page.getByRole("button", { name: "Views", exact: true }).click();
  await page.locator(".perception-row", { hasText: "High-Res Snapshot" }).click();
  await expect(page.locator("#gatewayMain .camera-capture-pill")).toBeVisible();
  await page.getByRole("button", { name: "Capture", exact: true }).click();
  await expect(page.locator("#gatewayMain .camera-res")).toContainText("×");
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-11-snapshot-redesigned.png`) });

  // 4. Control: Mini cards (structured odom KV, adaptive LiDAR footer, GNSS labeled coords) & LiDAR range zoom
  await page.goto("/#control");
  await ensureSensorRailVisible(page);
  await expect(page.locator('#controlSensorRail [data-sensor-id="odom_data"] .control-mini-kv')).toHaveCount(4);
  await expect(page.locator('#controlSensorRail [data-sensor-id="lidar_2d"] .control-sensor-card-foot')).toContainText("36 · 3m");
  await expect(page.locator('#controlSensorRail [data-sensor-id="gnss_fix"]')).toContainText("LAT");
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-12-control-mini-redesigned.png`) });

  await page.locator('#controlSensorRail [data-sensor-id="lidar_2d"] .control-sensor-card-body').click();
  await expect(page.locator("#controlMainSensor .control-main-lidar-bar")).toBeVisible();
  await page.locator("#controlMainSensor .control-main-lidar-bar button", { hasText: "4m" }).click();
  if (viewportTag === "desktop") {
    await expect(page.locator("#controlMainSensor .control-main-lidar-hud")).toContainText("4 m");
    await expect(page.locator("#controlMainSensor .control-main-lidar-hud")).toContainText("Front");
  }
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-13-control-lidar-expanded.png`) });
});

test("Unified Perception & Control cockpit switches seamlessly between Observe and Control modes", async ({ page }) => {
  const viewportTag = page.viewportSize().width <= 600 ? "mobile" : "desktop";
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  await page.route("**/api/gateway/v1/catalog", (route) => route.fulfill({
    json: {
      discovery_ok: true,
      sources: [
        { id: "cam_front", kind: "rgb", status: "ready", title: "Front RGB",
          snapshot_path: "/api/v1/sources/cam_front/snapshot", stream_path: "/api/v1/sources/cam_front/stream" },
        { id: "mid360_lidar", kind: "pointcloud", status: "ready", title: "mid360_lidar · PointCloud2",
          snapshot_path: "/api/v1/sources/mid360_lidar/snapshot", binary_path: "/api/v1/sources/mid360_lidar/binary" },
        { id: "lidar_2d", kind: "scan2d", status: "ready", title: "2D LiDAR",
          snapshot_path: "/api/v1/sources/lidar_2d/snapshot", binary_path: "/api/v1/sources/lidar_2d/binary" },
        { id: "odom_data", kind: "odometry", status: "ready", title: "Chassis Odom",
          snapshot_path: "/api/v1/sources/odom_data/snapshot" },
      ],
      controllers: [{
        id: "base", title: "Chassis Twist", control_mode: "twist", status: "ready",
        command_path: "/api/v1/controllers/base/command",
        limits: { linear_x_max_mps: 0.8, linear_y_max_mps: 0, angular_z_max_rad_s: 1.6 },
      }],
    },
  }));
  await page.route("**/api/gateway/v1/sources/*/stream", (route) => route.fulfill({ contentType: "image/svg+xml", body: frontSvg }));
  await page.route("**/api/gateway/v1/sources/*/snapshot", (route) => route.fulfill({ json: { ok: true } }));
  const cloudPts = [];
  // Build an indoor 3.2m x 2.6m room pointcloud with walls and furniture height tiers
  for (let i = 0; i < 40; i++) {
    const t = -1.6 + (i / 39) * 3.2;
    for (const z of [0.05, 0.55, 1.15, 1.8]) {
      cloudPts.push(1.8, t, z, -1.2, t, z);
    }
  }
  for (let i = 0; i < 30; i++) {
    const x = -1.2 + (i / 29) * 3.0;
    for (const z of [0.05, 0.6, 1.3, 1.9]) {
      cloudPts.push(x, 1.6, z, x, -1.6, z);
    }
  }
  const cloudBuf = Buffer.alloc(cloudPts.length / 3 * 16);
  for (let i = 0; i < cloudPts.length / 3; i++) {
    cloudBuf.writeFloatLE(cloudPts[i * 3], i * 16);
    cloudBuf.writeFloatLE(cloudPts[i * 3 + 1], i * 16 + 4);
    cloudBuf.writeFloatLE(cloudPts[i * 3 + 2], i * 16 + 8);
  }
  const cloudLayout = { width: cloudPts.length / 3, height: 1, point_step: 16, row_step: (cloudPts.length / 3) * 16,
    is_bigendian: false, fields: [
      { name: "x", offset: 0, datatype: 7, count: 1 },
      { name: "y", offset: 4, datatype: 7, count: 1 },
      { name: "z", offset: 8, datatype: 7, count: 1 },
    ] };
  await page.route("**/api/gateway/v1/sources/mid360_lidar/snapshot", (route) => route.fulfill({
    json: { binary_layout: cloudLayout },
  }));
  await page.route("**/api/gateway/v1/sources/mid360_lidar/binary", (route) => route.fulfill({
    contentType: "application/octet-stream", body: cloudBuf,
  }));
  const scanPts = new Float32Array([1.2, 1.4, 1.6, 1.8]);
  await page.route("**/api/gateway/v1/sources/lidar_2d/snapshot", (route) => route.fulfill({
    json: { binary_layout: { angle_min: -1.5, angle_max: 1.5, angle_increment: 1.0, range_min: 0.1, range_max: 10, ranges_count: 4, intensities_count: 0 } },
  }));
  await page.route("**/api/gateway/v1/sources/lidar_2d/binary", (route) => route.fulfill({
    contentType: "application/octet-stream", body: Buffer.from(scanPts.buffer),
  }));
  await page.route("**/api/gateway/v1/sources/odom_data/snapshot", (route) => route.fulfill({
    json: { frame_id: "odom", child_frame_id: "base_link", position: { x: 1, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 }, linear_velocity: { x: 0.2, y: 0, z: 0 }, angular_velocity: { x: 0, y: 0, z: 0 } },
  }));
  await page.route("**/api/gateway/v1/controllers/*/command", (route) => route.fulfill({ status: 204 }));

  // 1. Single merged nav item & unified single screen (Observe mode hides only driving controls)
  await page.goto("/#perception");
  await expect(page.locator('.nav-rail [data-page="perception"]')).toHaveCount(0);
  await expect(page.locator('.nav-rail [data-page="control"]')).toHaveCount(0);
  await expect(page.locator('.nav-rail [data-page="cockpit"]')).toHaveCount(1);
  await expect(page.locator("#gatewayControl")).toBeVisible();
  await expect(page.locator("#gatewayControl")).toHaveAttribute("data-workspace-mode", "observe");
  await expect(page.locator("#gatewayMain [data-source-id=cam_front] img")).toBeVisible();
  await ensureSensorRailVisible(page);
  await expect(page.locator("#controlSensorRail")).toBeVisible();
  await expect(page.locator("#gatewayDrive")).toBeHidden();
  await expect(page.locator("#controlJoystick")).toBeHidden();
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-14-unified-observe-bar.png`) });

  // 2. Toggle Observe -> Control on the SAME canvas: main feed stays live + translucent joystick/buttons appear
  await page.locator('.workspace-mode-btn[data-workspace-mode="control"]').click();
  await expect(page.locator("#gatewayControl")).toHaveAttribute("data-workspace-mode", "control");
  await expect(page.locator("#gatewayMain [data-source-id=cam_front] img")).toBeVisible();
  await expect(page.locator("#gatewayDrive")).toBeVisible();
  await expect(page.locator("#gatewayDrive")).toBeEnabled();
  await expect(page.locator("#controlJoystick")).toBeVisible();
  await expect(page.locator('#controlSensorRail [data-sensor-id="mid360_lidar"] .control-sensor-type-tag')).toHaveText("CLOUD");
  await expect(page.locator('#controlSensorRail [data-sensor-id="mid360_lidar"] .control-sensor-card-foot')).toContainText("Z ");
  await expect(page.locator('#controlSensorRail [data-sensor-id="lidar_2d"] .control-sensor-type-tag')).toHaveText("LIDAR");
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-15-unified-control-bar.png`) });

  // 3. Arm drive, swap 2D LiDAR to main, then click Observe -> disarms drive and keeps 2D LiDAR live on screen
  await page.locator("#gatewayDrive").click();
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "true");
  await page.locator('#controlSensorRail [data-sensor-id="lidar_2d"] .control-sensor-card-body').click();
  await expect(page.locator("#controlMainSensor")).toBeVisible();
  await page.locator('.workspace-mode-btn[data-workspace-mode="observe"]').click();
  await expect(page.locator("#gatewayControl")).toHaveAttribute("data-workspace-mode", "observe");
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "false");
  await expect(page.locator("#gatewayDrive")).toBeHidden();
  await expect(page.locator("#controlMainSensor")).toBeVisible();
  await expect(page.locator("#perceptionStageTitle")).toHaveText("2D LiDAR");

  // 4. Open Views drawer, switch main stage to Map, verify top-right Map tools (Follow + 2D/3D) are unobstructed, and pin Front RGB alongside it
  if (page.viewportSize().width <= 1100 && !await page.locator("#perceptionViews").evaluate((el) => el.classList.contains("drawer-open"))) {
    await page.locator("#perceptionViewsToggle").click();
  }
  await expect(page.locator("#perceptionViews")).toBeVisible();
  await page.locator('.perception-row[data-view-id="preset:map"] .perception-row-main').click();
  await expect(page.locator("#perceptionStageTitle")).toHaveText("Map");
  await expect(page.locator("#gatewayMain .map3d-tools")).toBeVisible();
  await expect(page.locator("#gatewayMain .map3d-tools button", { hasText: "Reset view" })).toHaveCount(0);
  await expect(page.locator("#gatewayMain .map-mode-btn[data-map-mode='2d']")).toBeVisible();
  await page.locator("#gatewayMain .map-mode-btn[data-map-mode='2d']").click();
  await expect(page.locator("#gatewayMain .map-mode-btn[data-map-mode='2d']")).toHaveAttribute("aria-pressed", "true");
  await page.locator("#gatewayMain .map-mode-btn[data-map-mode='3d']").click();
  await expect(page.locator("#gatewayMain .map-mode-btn[data-map-mode='3d']")).toHaveAttribute("aria-pressed", "true");
  const hudBox = await page.locator(".control-hud-top").boundingBox();
  const toolsBox = await page.locator("#gatewayMain .map3d-tools").boundingBox();
  expect(toolsBox.y).toBeGreaterThanOrEqual(hudBox.y + hudBox.height - 2);
  if (viewportTag === "desktop" && await page.locator("#controlSensorRail").isVisible()) {
    const railBox = await page.locator("#controlSensorRail").boundingBox();
    expect(toolsBox.x + toolsBox.width).toBeLessThanOrEqual(railBox.x + 2);
  }
  if (page.viewportSize().width <= 1100 && !await page.locator("#perceptionViews").evaluate((el) => el.classList.contains("drawer-open"))) {
    await page.locator("#perceptionViewsToggle").click();
  }
  await page.locator('.perception-row[data-view-id="source:cam_front"] .perception-pin-btn').click();
  if (page.viewportSize().width <= 1100) {
    await page.locator("#perceptionViewsClose").click();
  }
  await ensureSensorRailVisible(page);
  await expect(page.locator('#controlSensorRail [data-sensor-id="cam_front"]')).toBeVisible();
  await page.locator('.workspace-mode-btn[data-workspace-mode="control"]').click();
  await expect(page.locator("#gatewayControl")).toHaveAttribute("data-workspace-mode", "control");
  await page.screenshot({ path: path.join(SHOT_DIR, `${viewportTag}-16-multi-view-pinned.png`) });
});


test("dual joysticks combine two pointers and release each axis independently", async ({ page }) => {
  const state = { twistCmds: [], stepCmds: [], inputsPublished: [] };
  await setupControlMock(page, state);
  await page.goto("/#control");
  await page.locator("#controlOptionsBtn").click();
  await page.getByRole("button", { name: "Dual joysticks" }).click();
  await page.keyboard.press("Escape");
  const left = page.locator("#controlJoystick");
  const right = page.locator("#controlTurnJoystick");
  await expect(right).toBeVisible();
  const a = await left.boundingBox();
  const b = await right.boundingBox();
  const pointer = (id, x, y) => ({ pointerId: id, pointerType: "touch", button: 0,
    clientX: x, clientY: y, bubbles: true });
  const ax = a.x + a.width / 2, ay = a.y + a.height / 2;
  const bx = b.x + b.width / 2, by = b.y + b.height / 2;
  await left.dispatchEvent("pointerdown", pointer(11, ax, ay));
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "true");
  expect(state.twistCmds).toHaveLength(0);
  await left.dispatchEvent("pointermove", pointer(11, ax + 50, ay));
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0, angular_z: 0, linear_y: -0.24 });
  await right.dispatchEvent("pointerdown", pointer(12, bx, by));
  await right.dispatchEvent("pointermove", pointer(12, bx + 50, by));
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0, angular_z: -0.48, linear_y: -0.24 });
  await left.dispatchEvent("pointerup", pointer(11, ax + 50, ay));
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0, angular_z: -0.48 });
  await right.dispatchEvent("pointerup", pointer(12, bx + 50, by));
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });
  await page.locator("#gatewayControl").focus();
  await page.keyboard.down("w");
  await page.keyboard.down("d");
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0.24, angular_z: -0.48 });
  await page.keyboard.up("w");
  await page.keyboard.up("d");
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });
  await left.dispatchEvent("pointerdown", pointer(13, ax, ay));
  await left.dispatchEvent("pointermove", pointer(13, ax, ay - 50));
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0.24, angular_z: 0 });
  await page.locator("#controlOptionsBtn").click();
  await page.getByRole("button", { name: "Single joystick" }).click();
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "false");

  // Safety: clicking outside #gatewayControl or pressing Escape when focus moved away still disarms teleop.
  await page.locator("#gatewayDrive").click();
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => document.getElementById("gatewayControl").blur());
  await page.keyboard.press("Escape");
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "false");

  await page.locator("#gatewayDrive").click();
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "true");
  await page.locator(".command-bar").dispatchEvent("pointerdown", { bubbles: true, button: 0 });
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "false");
});

test("IMU preview distinguishes raw measurements, orientation and expired data", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.goto("/");
  const states = await page.evaluate(() => {
    const source = { kind: "imu", id: "raw-imu", status: "ready" };
    const card = controlBuildSensorCard(source);
    const sample = {
      orientation: { x: 0, y: 0, z: 0, w: 1 }, orientation_covariance: [-1],
      angular_velocity: { x: 0, y: 0, z: 0 }, linear_acceleration: { x: 3, y: 4, z: 0 },
    };
    function paint() {
      controlPaintSensorCard(card, { source, category: "data", sample });
      return card.querySelector(".control-mini-kv-grid").textContent;
    }
    const raw = paint();
    sample.angular_velocity_covariance = [-1];
    const accelOnly = paint();
    sample.orientation_covariance = [0];
    const angles = paint();
    source.status = "stale";
    source.sample_age_s = 8;
    const stale = paint();
    source.status = "unavailable";
    return { raw, accelOnly, angles, stale, offline: paint() };
  });
  expect(states.raw).toContain("0.000 rad/s");
  expect(states.raw).toContain("5.00 m/s²");
  expect(states.accelOnly).not.toContain("rad/s");
  expect(states.angles).toContain("Pitch0.0°");
  expect(states.stale).toContain("Last data 8");
  expect(states.offline).toBe("Unavailable");
});

test("dual touch targets remain reachable in portrait, landscape and tablet layouts", async ({ page }) => {
  await setupControlMock(page, { twistCmds: [], stepCmds: [], inputsPublished: [] });
  await page.goto("/#control");
  await page.locator("#controlOptionsBtn").click();
  await page.getByRole("button", { name: "Dual joysticks" }).click();
  await page.keyboard.press("Escape");
  for (const [width, height] of [[320,568], [390,844], [667,375], [844,390], [768,1024], [1024,768]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.evaluate(() => {
      return ["controlJoystick", "controlTurnJoystick", "gatewayStop"].filter(id => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        return r.left < 0 || r.right > innerWidth || r.bottom > innerHeight || r.top < 0 ||
          !el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
      });
    }), {message: width + "x" + height}).toEqual([]);
  }
});

test("two touchscreen sticks independently translate and turn to the selected heading", async ({ page, hasTouch }) => {
  test.skip(!hasTouch, "Requires touch input");
  const state = { twistCmds: [], stepCmds: [], inputsPublished: [] };
  await setupControlMock(page, state);
  let yaw = 0;
  await page.route("**/api/gateway/v1/catalog", route => {
    const catalog = buildCatalog();
    catalog.controllers[0].provider_id = "base";
    catalog.sources.push({id:"base-odom", provider_id:"base", kind:"odometry", status:"ready",
      snapshot_path:"/api/v1/sources/base-odom/snapshot"});
    return route.fulfill({json: catalog});
  });
  await page.route("**/api/gateway/v1/sources/base-odom/snapshot", route => route.fulfill({json:{
    stamp:{sec:1,nanosec:(Date.now()%1000)*1000000}, frame_id:"odom", child_frame_id:"base_link",
    orientation:{x:0,y:0,z:Math.sin(yaw/2),w:Math.cos(yaw/2)}
  }}));
  await page.goto("/#control");
  await page.locator("#controlOptionsBtn").click();
  await page.getByRole("button",{name:"Dual joysticks"}).click();
  await page.keyboard.press("Escape");
  const left = await page.locator("#controlJoystick").boundingBox();
  const right = page.locator("#controlTurnJoystick");
  await expect(right).toHaveClass(/heading-stick/);
  const box = await right.boundingBox();
  const a = {id:1,x:left.x+left.width*.5,y:left.y+left.height*.5};
  const b = {id:2,x:box.x+box.width*.5,y:box.y+box.height*.5};
  const touch = await page.context().newCDPSession(page);
  await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[a]});
  await touch.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[a,b]});
  expect(state.twistCmds).toHaveLength(0);
  await touch.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[
    {...a,x:a.x+left.width*.35,y:a.y-left.height*.35},
    {...b,y:b.y+box.height*.35},
  ]});
  await expect.poll(() => {
    const c = state.twistCmds.at(-1);
    return c?.linear_x>0 && c.linear_y<0 && Math.abs(c.angular_z)>0;
  }).toBe(true);
  yaw=Math.PI;
  await expect.poll(() => state.twistCmds.at(-1)?.angular_z).toBe(0);
  expect(state.twistCmds.at(-1).linear_x).toBeGreaterThan(0);
  await touch.send("Input.dispatchTouchEvent",{type:"touchCancel",touchPoints:[]});
  await expect.poll(() => state.twistCmds.at(-1)).toEqual({linear_x:0,angular_z:0});
});
