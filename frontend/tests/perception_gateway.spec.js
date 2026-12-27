const { test, expect } = require("@playwright/test");

const source = (id, kind, status = "ready") => ({
  id, kind, status, title: id,
  snapshot_path: "/api/v1/sources/" + id + "/snapshot",
  ...(kind === "rgb" ? { stream_path: "/api/v1/sources/" + id + "/stream" } : {}),
});
const controller = {
  id: "base", status: "ready", command_path: "/api/v1/controllers/base/command",
  limits: { linear_x_max_mps: 0.25, linear_y_max_mps: 0, angular_z_max_rad_s: 0.5 },
};

// Every case talks to a mocked gateway instead of a robot.
const mockGateway = async (page, catalog, handle) => {
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  await page.route("**/api/gateway/v1/catalog", (route) => route.fulfill({
    json: { deployment_id: "fixture-deployment", ...(typeof catalog === "function" ? catalog() : catalog) },
  }));
  await handle?.(page);
};

// Sidebar rows are buttons whose text is the source title.
const pick = async (page, title) => {
  if (page.viewportSize().width <= 1100 && !await page.locator("#perceptionViews").evaluate((el) => el.classList.contains("drawer-open"))) {
    await page.getByRole("button", { name: "Views", exact: true }).click();
  }
  await page.locator(".perception-row", { hasText: title }).first().click();
};

test("snapshot camera polls at a selectable rate and stops in manual mode", async ({ page }) => {
  let requests = 0;
  const img = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  const query = { id: "wrist", kind: "query", status: "ready", title: "wrist snapshot",
    contract_id: "robonix/primitive/camera/snapshot", snapshot_path: "/api/v1/rpc/wrist/snapshot" };
  await mockGateway(page, { sources: [], queries: [query], controllers: [], discovery_ok: true }, async (page) => {
    await page.route("**/api/gateway/v1/rpc/wrist/snapshot", route => {
      requests++;
      return route.fulfill({ contentType: "image/png", body: img });
    });
  });
  await page.goto("/#perception");
  await pick(page, "wrist snapshot");
  const rate = page.locator("#gatewayMain .camera-snapshot-rate");
  await expect(rate).toHaveValue("1");
  await expect.poll(() => requests).toBeGreaterThanOrEqual(2);
  await rate.selectOption("0");
  await page.waitForTimeout(250);
  const stopped = requests;
  await page.waitForTimeout(1200);
  expect(requests).toBe(stopped);
  await page.locator("#gatewayMain .camera-capture-pill").click();
  await expect.poll(() => requests).toBe(stopped + 1);
});

test("Perception sidebar keeps presets above sources and defaults to a ready camera", async ({ page }) => {
  let sources = [source("camera0", "rgb", "unavailable"), source("camera1", "rgb"), source("depth1", "depth"), source("odom", "odometry")];
  const img = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  await mockGateway(page, () => ({ sources, controllers: [controller], discovery_ok: true }), async (page) => {
    await page.route("**/api/gateway/v1/sources/*/stream", (route) => route.fulfill({ contentType: "image/png", body: img }));
    await page.route("**/api/gateway/v1/sources/*/snapshot", (route) => route.fulfill({ contentType: "image/jpeg", body: img }));
    await page.route("**/api/gateway/v1/sources/odom/snapshot", (route) => route.fulfill({
      json: {
        stamp: { sec: 7, nanosec: 10 }, frame_id: "odom", child_frame_id: "base_link",
        position: { x: 1, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 },
        linear_velocity: { x: 0, y: 0, z: 0 }, angular_velocity: { x: 0, y: 0, z: 0 },
      },
    }));
  });

  await page.goto("/#perception");
  // Cameras group lists individual cameras with no All cameras aggregate preset.
  await expect(page.locator(".perception-row[data-view-id='preset:cameras']")).toHaveCount(0);
  await expect(page.locator("#perceptionViewList > .perception-row").first()).toHaveAttribute("data-view-id", "preset:map");
  await expect(page.locator("#perceptionViewCount")).toHaveText("5");
  await expect(page.locator("#gatewayMain [data-source-id=camera1] img")).toHaveAttribute("src", /camera1\/stream/);
  await expect(page.locator(".perception-row[data-view-id='source:camera1']")).toHaveAttribute("aria-current", "true");

  await pick(page, "odom");
  await expect(page.locator("#gatewayMain [data-source-id=odom]")).toContainText("base_link");

  sources = [source("camera1", "rgb"), source("camera2", "rgb"), source("odom", "odometry")];
  await pick(page, "camera2");
  await expect(page.locator("#gatewayMain [data-source-id=camera2] img")).toHaveAttribute("src", /camera2\/stream/);
  sources[1] = { ...source("camera2", "rgb"), sample_age_s: 8 };
  await expect(page.locator("#perceptionStageMeta")).toContainText(/Last data [89]/);
  await expect(page.locator("#perceptionStageMeta")).toBeVisible();
  await expect(page.locator("#gatewayMain [data-source-id=camera2] img")).toHaveAttribute("src", /camera2\/stream/);
  sources[1] = source("camera2", "rgb");
  await expect(page.locator("#gatewayMain [data-source-id=camera2] img")).toHaveAttribute("src", /camera2\/stream/);
  sources.splice(1, 1);
  // A vanished view falls back to the first camera.
  await expect(page.locator("#gatewayMain [data-source-id=camera1] img")).toHaveAttribute("src", /camera1\/stream/);
  await expect(page.locator(".perception-row[data-view-id='source:camera1']")).toHaveAttribute("aria-current", "true");
});

test("initial view prefers an idle camera then a ready overview, preserving an explicit choice", async ({ page }) => {
  let cameraStatus = "idle";
  await mockGateway(page, () => ({ discovery_ok: true, sources: [
    source("front-camera", "rgb", cameraStatus), source("wrist-joints", "joints"),
  ] }));
  await page.goto("/#perception");
  const camera = page.locator('.perception-row[data-view-id="source:front-camera"]');
  const overview = page.locator('.perception-row[data-view-id="preset:status"]');
  await expect(camera).toHaveAttribute("aria-current", "true");
  cameraStatus = "unavailable";
  await page.reload();
  await expect(overview).toHaveAttribute("aria-current", "true");
  await pick(page, "front-camera");
  await page.reload();
  await expect(camera).toHaveAttribute("aria-current", "true");
});

test("Keyboard control lives on the Control page and safely clears", async ({ page }) => {
  let commands = [];
  let fail = false;
  await mockGateway(page, () => ({
    sources: [source("camera1", "rgb")], controllers: [controller], discovery_ok: true,
  }), async (page) => {
    await page.route("**/api/gateway/v1/sources/*/stream", (route) => route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64") }));
    await page.route("**/api/gateway/v1/controllers/base/command", (route) => {
      commands.push(route.request().postDataJSON());
      return route.fulfill({ status: fail ? 502 : 204 });
    });
  });

  await page.goto("/#control");
  // Teleoperation always has the main camera next to it.
  await expect(page.locator("#controlCamera img")).toHaveAttribute("src", /camera1\/stream/);
  await expect(page.locator("#controlJoystick")).toHaveAttribute("aria-disabled", "false");
  await expect(page.locator("#controlJoystick")).not.toHaveClass(/is-armed/);
  await page.locator("#gatewayDrive").click();
  await expect(page.locator("#controlJoystick")).toHaveClass(/is-armed/);
  await page.keyboard.down("w");
  await page.keyboard.down("ArrowLeft");
  await expect.poll(() => commands.at(-1)).toEqual({ linear_x: 0.075, angular_z: 0.15 });
  await expect(page.locator("#controlJoystick .control-jdir.up")).toHaveClass(/is-active/);
  await expect(page.locator("#controlJoystick .control-jdir.left")).toHaveClass(/is-active/);
  await expect(page.locator("#controlJoystickThumb")).not.toHaveAttribute("style", /translate\(0px, 0px\)/);
  await page.keyboard.down("s");
  await expect.poll(() => commands.at(-1)).toEqual({ linear_x: 0, angular_z: 0.15 });
  await page.keyboard.up("w");
  await expect.poll(() => commands.at(-1)).toEqual({ linear_x: -0.075, angular_z: 0.15 });
  await page.keyboard.up("ArrowLeft");
  await page.keyboard.up("s");
  await expect.poll(() => commands.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "true");

  // Virtual joystick pointer drag outputs proportional commands and stops on release.
  const box = await page.locator("#controlJoystick").boundingBox();
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.locator("#controlJoystick").dispatchEvent("pointerdown", {
    pointerId: 1, button: 0, clientX: cx, clientY: cy,
  });
  await expect.poll(() => commands.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });
  await page.evaluate(({ x, y }) => window.dispatchEvent(new PointerEvent("pointermove", {
    pointerId: 1, button: 0, clientX: x, clientY: y, bubbles: true,
  })), { x: cx + box.width * 0.45, y: cy });
  await expect.poll(() => commands.at(-1)).toEqual({ linear_x: 0, angular_z: -0.15 });
  await page.locator("#controlJoystick").dispatchEvent("pointerup", { pointerId: 1 });
  await expect.poll(() => commands.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });

  await page.keyboard.down("w");
  await expect.poll(() => commands.at(-1)?.linear_x).toBe(0.075);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect.poll(() => commands.at(-1)).toEqual({ linear_x: 0, angular_z: 0 });
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.up("w");

  await page.locator("#gatewayDrive").click();
  fail = true;
  await page.keyboard.press("w");
  await expect(page.locator("#gatewayDriveStatus")).toHaveText("Keyboard control disconnected");
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "false");
});

test("Gateway renders LaserScan, OccupancyGrid and JointState", async ({ page }) => {
  const scan = new Float32Array([1, 2, 3]);
  const grid = new Int8Array([-1, 0, 50, 100]);
  await mockGateway(page, {
    discovery_ok: true, controllers: [],
    sources: [
      { ...source("scan", "scan2d"), binary_path: "/api/v1/sources/scan/binary",
        binary_layout: { angle_min: -1, angle_max: 1, angle_increment: 0.5,
          range_min: 0.1, range_max: 10, ranges_count: 3, intensities_count: 0 } },
      { ...source("grid", "occupancy_grid"), binary_path: "/api/v1/sources/grid/binary",
        binary_layout: { width: 2, height: 2, resolution: 0.5 } },
      { ...source("joints", "joints") },
    ],
  }, async (page) => {
    await page.route("**/api/gateway/v1/sources/scan/binary", (route) =>
      route.fulfill({ contentType: "application/octet-stream", body: Buffer.from(scan.buffer) }));
    await page.route("**/api/gateway/v1/sources/grid/binary", (route) =>
      route.fulfill({ contentType: "application/octet-stream", body: Buffer.from(grid.buffer) }));
    await page.route("**/api/gateway/v1/sources/joints/snapshot", (route) => route.fulfill({
      json: { names: ["a", "b"], positions: [0.1, 0.2], velocities: [0, 0], efforts: [1, 2] },
    }));
  });

  await page.goto("/#perception");
  const main = page.locator("#gatewayMain");
  await pick(page, "scan");
  await expect(main.locator("[data-source-id=scan] canvas")).toHaveAttribute("aria-label", "Laser scan · 3 points");
  await pick(page, "grid");
  await expect(main.locator("[data-source-id=grid] canvas")).toHaveAttribute("aria-label", "Occupancy grid · 2×2");
  await pick(page, "joints");
  await expect(main.locator("[data-source-id=joints]")).toContainText("a");
  await expect(main.locator("[data-source-id=joints]")).toContainText("0.100");
});

test("An idle source is opened by the first request instead of waiting forever", async ({ page }) => {
  // The gateway opens a source lazily: "idle" until somebody asks for a sample.
  let opened = false;
  const scan = new Float32Array([1, 2, 3]);
  const layout = { angle_min: -1, angle_max: 1, angle_increment: 0.5,
    range_min: 0.1, range_max: 10, ranges_count: 3, intensities_count: 0 };
  await mockGateway(page, () => ({
    discovery_ok: true, controllers: [],
    sources: [{ ...source("scan", "scan2d", opened ? "ready" : "idle"),
      binary_path: "/api/v1/sources/scan/binary" }],
  }), async (page) => {
    await page.route("**/api/gateway/v1/sources/scan/snapshot", (route) => {
      opened = true;
      return route.fulfill({ json: { binary_layout: layout } });
    });
    await page.route("**/api/gateway/v1/sources/scan/binary", (route) =>
      route.fulfill({ contentType: "application/octet-stream", body: Buffer.from(scan.buffer) }));
  });

  await page.goto("/#perception");
  await pick(page, "scan");
  await expect(page.locator("#gatewayMain [data-source-id=scan] canvas"))
    .toHaveAttribute("aria-label", "Laser scan · 3 points");
});

test("Gateway renders a custom field view with optional contract labels and units", async ({ page }) => {
  let status = "ready";
  let sampleAge = 0;
  let reason;
  let temperature = 42.5;
  await mockGateway(page, () => ({
    discovery_ok: true, controllers: [],
    sources: [
      source("camera1", "rgb", "waiting"),
      { ...source("motor", "fields", status), reason, sample_age_s: sampleAge,
        field_display: { "motor.temperature": { label: "Motor temperature", unit: "°C", chart: "line" } } },
    ],
  }), async (page) => {
    await page.route("**/api/gateway/v1/sources/motor/snapshot", (route) => route.fulfill({
      json: { fields: { "motor.temperature": temperature, load: 0.6, "history[0]": 24 }, truncated: true },
    }));
  });

  await page.goto("/#perception");
  const main = page.locator("#gatewayMain");
  await pick(page, "motor");
  await expect(main.getByText("42.5 °C")).toBeVisible();
  await expect(main.getByText("Motor temperature", { exact: true })).toBeVisible();
  await expect(main.getByText("load", { exact: true })).toBeVisible();
  await expect(main.getByText("history[0]", { exact: true })).toBeVisible();
  await expect(main.getByText("Showing a sample of fields")).toBeVisible();
  temperature = 44;
  await expect(main.getByText("44 °C")).toBeVisible();
  await expect(main.getByRole("article").filter({ hasText: "Motor temperature" }).locator("canvas")).toBeVisible();

  sampleAge = 8;
  await expect(page.locator("#perceptionStageMeta")).toContainText(/Last data [89]/);
  await expect(main.locator(".stage-banner")).toBeHidden();
  status = "unavailable";
  reason = "ROS 2 message type is unavailable";
  await expect(main.locator(".stage-banner")).toContainText("Unavailable · ROS 2 message type is unavailable");

  await pick(page, "camera1");
  await expect(main.locator(".perception-view-state")).toContainText("Waiting for data");
});

test("GNSS separates position delivery, receiver solution, and HDOP", async ({ page }, testInfo) => {
  let state = "never_received";
  let solution = 2;
  let receiverAge = 0;
  let position = { latitude: null, longitude: null, "status.status": -1 };
  const fix = { ...source("antenna-fix", "fields"), provider_id: "antenna",
    contract_id: "robonix/primitive/gnss/fix", message_type: "sensor_msgs/msg/NavSatFix" };
  const quality = { ...source("antenna-status", "fields"), provider_id: "antenna",
    contract_id: "robonix/primitive/gnss/rtk_status" };
  await mockGateway(page, () => ({ discovery_ok: true, controllers: [], sources: [
    { ...fix, status: state === "available" ? "ready" : "waiting", sample_state: state,
      last_sample_age_s: state === "never_received" ? null : 0 },
    { ...quality, sample_state: "available", sample_age_s: receiverAge },
  ] }), async () => {
    await page.route("**/api/gateway/v1/sources/antenna-fix/snapshot", route => state === "available"
      ? route.fulfill({ json: { fields: position } }) : route.fulfill({ status: 503, json: {} }));
    await page.route("**/api/gateway/v1/sources/antenna-status/snapshot", route =>
      route.fulfill({ json: { fields: { state: solution, satellites: 12, hdop: 0.82,
        fix_stamp_valid: solution === 7, "fix_stamp.sec": 30, "fix_stamp.nanosec": 50 } } }));
  });
  await page.goto("/#perception");
  await pick(page, "antenna-fix");
  const main = page.locator("#gatewayMain");
  const readout = label => main.locator(".readout").filter({ has: page.getByText(label, { exact: true }) });
  await expect(readout("Position samples")).toContainText("No sample received");
  await expect(readout("Position solution")).toContainText("No Fix");
  state = "available";
  await expect(readout("Position samples")).toContainText("Sample received");
  await expect(readout("Position solution")).toContainText("No Fix");
  position = { latitude: 31.25, longitude: 121.5, "status.status": 2,
    "header.stamp.sec": 30, "header.stamp.nanosec": 50 };
  solution = 7;
  await expect(readout("Position solution")).toContainText("RTK Float");
  await expect(readout("Latitude")).toContainText("31.250000");
  await expect(readout("HDOP")).toContainText("0.82");
  await expect(readout("Horizontal uncertainty")).toContainText("—");
  await main.screenshot({ path: testInfo.outputPath("gnss-rtk-float.png") });
  receiverAge = 10;
  await expect(readout("Position solution")).toContainText("GBAS Fix");
  state = "expired";
  await expect(readout("Position samples")).toContainText("Last sample expired");
  await expect(readout("Latitude")).toContainText("—");
});

test("Gateway renders PointCloud2 in a rotatable 3D view", async ({ page }) => {
  const layout = { width: 2, height: 1, point_step: 16, row_step: 32, frame_id: "map",
    is_bigendian: false, fields: [
      { name: "x", offset: 0, datatype: 7, count: 1 },
      { name: "y", offset: 4, datatype: 7, count: 1 },
    ] };
  const pointcloud = {
    id: "cloud", kind: "pointcloud", status: "ready", title: "mapper · pointcloud",
    snapshot_path: "/api/v1/sources/cloud/snapshot",
    binary_path: "/api/v1/sources/cloud/binary",
  };
  await mockGateway(page, { discovery_ok: true, controllers: [], sources: [pointcloud] }, async (page) => {
    await page.route("**/api/gateway/v1/sources/cloud/binary", (route) => {
      const data = Buffer.alloc(32);
      data.writeFloatLE(1, 0); data.writeFloatLE(2, 4);
      data.writeFloatLE(3, 16); data.writeFloatLE(-1, 20);
      return route.fulfill({ contentType: "application/octet-stream", body: data });
    });
    await page.route("**/api/gateway/v1/sources/cloud/snapshot", (route) => route.fulfill({
      json: { data_size: 32, binary_layout: layout },
    }));
  });
  await page.goto("/#perception");
  const main = page.locator("#gatewayMain");
  // The map preset is the default for a robot that only has a point cloud.
  await expect(main.locator(".map3d-host canvas")).toBeVisible();
  await expect(main.locator(".stage-legend-value").first()).toHaveText("2");
  const placements = await page.evaluate(() => {
    const scene = gatewayPerception.stage.scene3d;
    return [Math.PI / 2, -Math.PI / 2].map(yaw => {
      scene.setScanPose(10, 20, yaw);
      scene.scan.updateMatrixWorld(true);
      const scan = scene.scan.localToWorld(scene.scan.position.clone().set(1, 0, 0)).toArray();
      scene.setGrid({ width: 1, height: 1, resolution: 1, cells: new Int8Array([0]), x: 10, y: 20, yaw });
      scene.gridMesh.updateMatrixWorld(true);
      const grid = scene.gridMesh.children[0].getWorldPosition(scene.scan.position.clone()).toArray();
      return { scan, grid };
    });
  });
  expect(placements[0].scan[0]).toBeCloseTo(10);
  expect(placements[0].scan[2]).toBeCloseTo(-21);
  expect(placements[1].scan[0]).toBeCloseTo(10);
  expect(placements[1].scan[2]).toBeCloseTo(-19);
  expect(placements[0].grid[0]).toBeCloseTo(9.5);
  expect(placements[0].grid[2]).toBeCloseTo(-20.5);
  expect(placements[1].grid[0]).toBeCloseTo(10.5);
  expect(placements[1].grid[2]).toBeCloseTo(-19.5);
  await pick(page, "mapper · pointcloud");
  await expect(main.locator("[data-source-id=cloud] canvas")).toBeVisible();
  await expect(main.locator("[data-source-id=cloud] .stage-legend-value").first()).toHaveText("2");
});

for (const scenario of [
  { name: "map localization over arm pose and odometry", map: true, odom: true, expected: "map_pose" },
  { name: "chassis odometry when map localization is missing", map: false, odom: true, expected: "chassis_odom" },
  { name: "no robot pose when only an arm pose exists", map: false, odom: false, expected: null },
]) {
  test(`Map uses ${scenario.name}`, async ({ page }) => {
    const grid = { ...source("grid", "occupancy_grid"), contract_id: "robonix/service/map/occupancy_grid",
      binary_path: "/api/v1/sources/grid/binary",
      binary_layout: { width: 1, height: 1, resolution: 1, origin: {}, frame_id: "map" } };
    const arm = { ...source("arm_pose", "pose"), contract_id: "robonix/primitive/arm/end_pose" };
    const map = { ...source("map_pose", "pose"), contract_id: "robonix/service/map/pose" };
    const odom = { ...source("chassis_odom", "odometry"), contract_id: "robonix/primitive/chassis/odom" };
    const sources = [arm, grid, ...(scenario.odom ? [odom] : []), ...(scenario.map ? [map] : [])];
    const requests = [];
    await mockGateway(page, { discovery_ok: true, controllers: [], sources }, async page => {
      await page.route("**/api/gateway/v1/sources/grid/binary", route => route.fulfill({
        contentType: "application/octet-stream", body: Buffer.from([0]),
      }));
      await page.route("**/api/gateway/v1/transforms?*", route => route.fulfill({ json: {
        translation: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } } }));
      await page.route("**/api/gateway/v1/sources/*/snapshot", route => {
        const id = route.request().url().split("/").at(-2);
        requests.push(id);
        return route.fulfill({ json: { frame_id: id === "map_pose" ? "map" : "odom", stamp: { sec: 1, nanosec: 1 },
          position: { x: id === "map_pose" ? 4 : 2, y: 3, z: 0 },
          orientation: { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 } } });
      });
    });
    await page.goto("/#perception");
    await expect(page.locator("#gatewayMain .map3d-host canvas")).toBeVisible();
    if (scenario.expected) {
      await expect.poll(() => page.evaluate(() => gatewayPerception.stage?.pose?.yaw ?? null)).toBeCloseTo(Math.PI / 2);
      expect(await page.evaluate(() => gatewayPerception.stage.views.map(view => view.source.id))).toContain(scenario.expected);
      expect(requests).toContain(scenario.expected);
    } else {
      await expect.poll(() => page.evaluate(() => gatewayPerception.stage?.views?.map(view => view.source.id) || [])).toContain("grid");
      expect(await page.evaluate(() => gatewayPerception.stage.pose ?? null)).toBeNull();
    }
    expect(requests).not.toContain("arm_pose");
  });
}

test("Gateway move controller sends one bounded action for each key press", async ({ page }) => {
  const moveController = { ...controller, id: "movebase", control_mode: "move",
    command_path: "/api/v1/controllers/movebase/move", steps: { forward_m: 0.1, rotate_deg: 15 } };
  let commands = [];
  await mockGateway(page, { discovery_ok: true, sources: [], controllers: [moveController] }, async (page) => {
    await page.route("**/api/gateway/v1/controllers/movebase/move", (route) => {
      commands.push(route.request().postDataJSON());
      return route.fulfill({ status: 204 });
    });
  });
  await page.goto("/#control");
  await page.locator("#gatewayDrive").click();
  await page.keyboard.down("w");
  await expect.poll(() => commands.length).toBe(1);
  await page.keyboard.down("w");
  await page.waitForTimeout(350);
  expect(commands).toEqual([{
    forward_m: 0.1, rotate_deg: 0, deployment_id: "fixture-deployment",
    request_id: expect.stringMatching(/^\d{13}-[0-9a-f]{32}$/),
  }]);
  await page.keyboard.up("w");
  await page.keyboard.down("w");
  await expect.poll(() => commands.length).toBe(2);
  expect(commands[1]).toEqual({ ...commands[0], request_id: expect.stringMatching(/^\d{13}-[0-9a-f]{32}$/) });
  expect(commands[1].request_id).not.toBe(commands[0].request_id);
  await page.keyboard.up("w");
  // Bounded steps need no dead-man stop.
  await expect(page.locator("#gatewayStop")).toBeDisabled();
  await page.locator("#gatewayDrive").click();
});

test("Control shows disabled controllers and explains missing limits", async ({ page }, testInfo) => {
  const locked = { ...controller, id: "locked", title: "Locked chassis",
    command_path: "/api/v1/controllers/locked/command", status: "unavailable",
    reason: "Controller limits are not configured", limits: undefined };
  await mockGateway(page, { discovery_ok: true, sources: [], controllers: [controller, locked] });
  await page.goto("/#control");
  await expect(page.locator("#gatewayDrive")).toBeEnabled();
  if (testInfo.project.name === "mobile") {
    await page.locator("#controlOptionsBtn").click();
    await expect(page.getByRole("button", { name: /Locked chassis.*Controller limits are not configured/ })).toBeDisabled();
  } else {
    await page.locator("#gatewayControllerTrigger").click();
    await expect(page.getByRole("option", { name: /Locked chassis.*Controller limits are not configured/ })).toBeDisabled();
  }
});

test("Gateway keeps an unconfirmed bounded move after a restart and page reload", async ({ page }) => {
  const move = { id: "step", provider_id: "base", status: "ready", control_mode: "move",
    command_path: "/api/v1/controllers/step/move", steps: { forward_m: 0.1, rotate_deg: 15 } };
  let deployment = "before-restart";
  let moveCalls = 0;
  await mockGateway(page, () => ({ deployment_id: deployment, discovery_ok: true, sources: [], controllers: [move] }),
    async (page) => page.route("**/api/gateway/v1/controllers/step/move", (route) => {
      moveCalls++;
      return route.abort("connectionreset");
    }));
  await page.goto("/#control");
  const drive = page.locator("#gatewayDrive");
  const status = page.locator("#gatewayDriveStatus");
  await drive.click();
  await page.keyboard.press("w");
  await expect(status).toContainText("Move result is unconfirmed");
  deployment = "after-restart";
  await expect(status).toContainText("Gateway restarted");
  await page.reload();
  await expect(status).toContainText("Gateway restarted");
  const verification = page.waitForEvent("dialog").then(async (dialog) => {
    const message = dialog.message();
    await dialog.dismiss();
    return message;
  });
  await drive.click();
  expect(await verification).toContain("Have you verified the previous move on the robot?");
  await expect(drive).toHaveAttribute("aria-pressed", "false");
  expect(moveCalls).toBe(1);
});

test("Gateway shows a state panel instead of a blank stage before a sample arrives", async ({ page }) => {
  await mockGateway(page, {
    discovery_ok: true, controllers: [],
    sources: [{
      id: "cloud", kind: "pointcloud", status: "waiting", title: "mapping · pointcloud",
      snapshot_path: "/api/v1/sources/cloud/snapshot",
      binary_path: "/api/v1/sources/cloud/binary",
    }],
  });
  await page.goto("/#perception");
  await pick(page, "mapping · pointcloud");
  const state = page.locator("#gatewayMain .perception-view-state");
  await expect(state).toBeVisible();
  await expect(state).toContainText("Waiting for data");
  await expect(state).toContainText("has not received a sample");
  await expect(state).toContainText("mapping · pointcloud");
});


test("Manual rendering validates mappings, persists the view, and restores automatic", async ({ page }) => {
  const custom = { ...source("custom", "fields"), provider_id: "custom", contract_id: "demo/sample",
    contract_version: "1", render_kinds: ["fields", "pose", "rgb"], raw_available: true,
    message_fields: [{ name: "robot_pose", type: "Pose" }] };
  let reject = false;
  let defaultFailed = false;
  let mappedRequests = 0;
  await mockGateway(page, () => ({ discovery_ok: true, sources: [defaultFailed
    ? { ...custom, status: "unavailable", sample_state: "invalid", reason: "Sample could not be decoded" }
    : custom] }), async (page) => {
    await page.route("**/api/gateway/v1/sources/custom/snapshot**", (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("kind") === "pose") {
        mappedRequests++;
        if (reject) return route.fulfill({ status: 422, json: { detail: "Missing robot_pose" } });
        return route.fulfill({ json: { position: { x: 2, y: 3, z: 0 }, orientation: { w: 1 } } });
      }
      return route.fulfill({ json: { fields: { temperature: 42 } } });
    });
  });
  await page.goto("/#perception");
  await pick(page, "custom");
  await page.getByText("Rendering", { exact: true }).click();
  await page.getByLabel("Render kind", { exact: true }).selectOption("pose");
  await page.getByLabel("Field mapping (JSON)", { exact: true }).fill('{"pose":"robot_pose"}');
  reject = true;
  await page.getByRole("button", { name: "Apply view", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Missing robot_pose" })).toBeVisible();
  await expect(page.locator("#gatewayMain .metric-grid")).toBeVisible();
  reject = false;
  await page.getByRole("button", { name: "Apply view", exact: true }).click();
  await expect(page.locator("#gatewayMain .view-pose")).toBeVisible();
  defaultFailed = true;
  await expect(page.locator("#perceptionStageMeta")).toContainText("Sample received");
  await expect(page.locator("#gatewayMain .stage-banner")).toBeHidden();
  await page.reload();
  await expect(page.locator("#gatewayMain .view-pose")).toBeVisible();
  expect(mappedRequests).toBeGreaterThan(1);
  defaultFailed = false;
  await page.getByText("Rendering", { exact: true }).click();
  await page.getByLabel("Render kind", { exact: true }).selectOption("");
  await page.getByRole("button", { name: "Apply view", exact: true }).click();
  await expect(page.locator("#gatewayMain .metric-grid")).toBeVisible();
});


test("Manual depth retains distance legends in individual and combined camera views", async ({ page }) => {
  const custom = { ...source("nested-depth", "fields"), provider_id: "custom", contract_id: "demo/depth",
    contract_version: "1", render_kinds: ["fields", "depth"], raw_available: true };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  await mockGateway(page, { sources: [custom], discovery_ok: true }, async (page) => {
    await page.route("**/api/gateway/v1/sources/nested-depth/snapshot**", (route) => {
      if (new URL(route.request().url()).searchParams.get("kind") === "depth") {
        return route.fulfill({ contentType: "image/png", body: png,
          headers: { "X-Gateway-Layout": JSON.stringify({ encoding: "16UC1", min: 0.25, max: 4 }) } });
      }
      return route.fulfill({ json: { fields: { width: 1 } } });
    });
  });
  await page.goto("/#perception");
  await pick(page, "nested-depth");
  await page.getByText("Rendering", { exact: true }).click();
  await page.getByLabel("Render kind", { exact: true }).selectOption("depth");
  await page.getByRole("button", { name: "Apply view", exact: true }).click();
  await expect(page.locator("#gatewayMain .depth-legend")).toContainText("0.25 m");
  await expect(page.locator("#gatewayMain .depth-legend")).toContainText("4.00 m");
});


test("An old manual-depth failure cannot stop another camera", async ({ page }) => {
  const a = { ...source("depth-a", "fields"), provider_id: "custom", contract_id: "demo/a", contract_version: "1",
    render_kinds: ["fields", "depth"], raw_available: true };
  const b = { ...source("depth-b", "depth"), binary_layout: { encoding: "16UC1", min: 1, max: 2 } };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  let release;
  let pending = false;
  const hold = new Promise(resolve => { release = resolve; });
  await page.addInitScript(() => {
    const key = JSON.stringify(["http://127.0.0.1:7870", "custom", "demo/a", "1"]);
    localStorage.setItem("robonix.perception.render.v1", JSON.stringify({ [key]: { kind: "depth", mapping: "{}" } }));
  });
  await mockGateway(page, { sources: [a,b], discovery_ok: true }, async page => {
    await page.route("**/api/gateway/v1/sources/*/snapshot**", async route => {
      const url = new URL(route.request().url());
      if (url.pathname.includes("depth-a") && !url.searchParams.has("t")) {
        pending = true;
        await hold;
        await route.fulfill({ status: 503, json: { detail: "Old camera failed" } });
      } else await route.fulfill({ contentType: "image/png", body: png });
    });
  });
  await page.goto("/#perception");
  await expect.poll(() => pending).toBeTruthy();
  await pick(page, "depth-b");
  release();
  await page.waitForTimeout(1500);
  await expect(page.locator("#gatewayMain [data-source-id=depth-b] .perception-view-state")).toBeHidden();
  await expect.poll(() => page.locator("#gatewayMain [data-source-id=depth-b] img").evaluate(img => img.naturalWidth)).toBe(1);
});


test("Binary views use layout carried with the bytes instead of an older catalog", async ({ page }) => {
  const grid = new Int8Array([0,50,100]);
  let snapshots = 0;
  await mockGateway(page, { discovery_ok:true, sources:[{
    ...source("changing-grid","occupancy_grid"), binary_path: "/api/v1/sources/changing-grid/binary",
    binary_layout:{width:2,height:2,resolution:.05},
  }] }, async page => {
    await page.route("**/api/gateway/v1/sources/changing-grid/binary", route => route.fulfill({
      contentType:"application/octet-stream", body:Buffer.from(grid.buffer),
      headers:{"X-Gateway-Layout":JSON.stringify({width:3,height:1,resolution:.05}),"X-Gateway-Sequence":"9"},
    }));
    await page.route("**/api/gateway/v1/sources/changing-grid/snapshot", route => {
      snapshots++; return route.fulfill({status:503});
    });
  });
  await page.goto("/#perception");
  await pick(page,"changing-grid");
  await expect(page.locator('#gatewayMain [data-source-id="changing-grid"] canvas'))
    .toHaveAttribute("aria-label","Occupancy grid · 3×1");
  expect(snapshots).toBe(0);
});


test("Desktop sidebar toggle updates canvas dimensions and help popover dismisses cleanly on Escape", async ({ page }) => {
  const scan = new Float32Array([1.2, 1.8, 2.4]);
  await mockGateway(page, {
    discovery_ok: true,
    sources: [{
      ...source("scan", "scan2d"),
      binary_path: "/api/v1/sources/scan/binary",
      binary_layout: {
        angle_min: -1, angle_max: 1, angle_increment: 0.5,
        range_min: 0.1, range_max: 10, ranges_count: 3, intensities_count: 0,
      },
    }],
  }, async (page) => {
    await page.route("**/api/gateway/v1/sources/scan/binary", (route) =>
      route.fulfill({ contentType: "application/octet-stream", body: Buffer.from(scan.buffer) }));
  });

  await page.goto("/#perception");
  await pick(page, "scan");
  const canvas = page.locator("#gatewayMain [data-source-id='scan'] canvas");
  await expect(canvas).toBeVisible();

  await expect(page.locator("#perceptionStageHelpBtn")).toHaveCount(0);
  await expect(page.locator("#gatewayMain [data-source-id='scan']")).toBeVisible();

  if (page.viewportSize().width > 1100) {
    const beforeWidth = await canvas.evaluate((el) => el.getBoundingClientRect().width);
    await page.getByRole("button", { name: "Views", exact: true }).click();
    await expect(page.locator("#perceptionViews")).toHaveClass(/collapsed/);
    await expect.poll(() => page.locator("#perceptionViews").evaluate((el) => el.inert)).toBe(true);
    await expect.poll(() => canvas.evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThan(beforeWidth);
    await page.getByRole("button", { name: "Views", exact: true }).click();
    await expect.poll(() => canvas.evaluate((el) => el.getBoundingClientRect().width)).toBeLessThanOrEqual(beforeWidth + 2);
  } else {
    await expect.poll(() => page.locator("#perceptionViews").evaluate((el) => el.inert)).toBe(true);
  }
});


test("Speed presets scale twist limits and move mode disarms on Escape", async ({ page }) => {
  let twistCmds = [];
  let moveCalls = 0;
  await mockGateway(page, () => ({
    discovery_ok: true,
    sources: [],
    controllers: [
      { ...controller },
      { id: "step-base", status: "ready", title: "Step Base", control_mode: "move",
        command_path: "/api/v1/controllers/step-base/move", steps: { forward_m: 0.1, rotate_deg: 15 } },
    ],

  }), async (page) => {
    await page.route("**/api/gateway/v1/controllers/base/command", (route) => {
      twistCmds.push(route.request().postDataJSON());
      return route.fulfill({ status: 204 });
    });
    await page.route("**/api/gateway/v1/controllers/step-base/move", (route) => {
      moveCalls++;
      return route.fulfill({ json: { status: "done" } });
    });

  });

  await page.goto("/#control");
  await expect(page.locator("#gatewayDriveMode")).toHaveCount(0);
  await page.locator("#controlOptionsBtn").click();
  const speeds = page.locator("#gatewaySpeedGroup");
  await expect(speeds.getByRole("button")).toHaveText(["Low speed", "Medium", "Fast", "Custom speed"]);
  await speeds.getByRole("button", { name: "Custom speed" }).click();
  const custom = page.locator("#gatewayCustomSpeedRow");
  const linear = custom.getByRole("spinbutton", { name: "Forward and reverse (m/s)" });
  const angular = custom.getByRole("spinbutton", { name: "Turning (rad/s)" });
  await expect(linear).toHaveValue("0.075");
  await expect(angular).toHaveValue("0.15");
  await linear.fill("0.4");
  await angular.fill("0.7");
  expect(await linear.evaluate(input => input.validity.rangeOverflow)).toBe(true);
  expect(await angular.evaluate(input => input.validity.rangeOverflow)).toBe(true);
  await linear.fill("0.2");
  await angular.fill("0.4");
  await custom.getByRole("button", { name: "Apply" }).click();
  await expect(speeds.getByRole("button", { name: "Custom speed", includeHidden: true }))
    .toHaveAttribute("aria-pressed", "true");

  await page.locator("#gatewayDrive").click();
  await page.keyboard.down("w");
  await expect.poll(() => twistCmds.some(cmd => cmd.linear_x === 0.2)).toBe(true);
  await page.keyboard.up("w");
  await page.keyboard.down("ArrowLeft");
  await expect.poll(() => twistCmds.at(-1)?.angular_z).toBe(0.4);
  await page.keyboard.up("ArrowLeft");
  await page.keyboard.press("Escape");
  await page.locator("#controlOptionsBtn").click();
  await page.locator("#gatewaySpeedGroup button[data-speed=fast]").click();
  await page.keyboard.press("Escape");
  await page.locator("#gatewayDrive").click();
  await page.keyboard.down("ArrowLeft");
  await expect.poll(() => twistCmds.at(-1)?.angular_z).toBe(0.5);
  await page.keyboard.up("ArrowLeft");
  await page.keyboard.press("Escape");
  await expect.poll(() => twistCmds.at(-1)).toMatchObject({ linear_x: 0, angular_z: 0 });
  // Keyup and Escape can each send a zero. Wait for disarm to finish
  // before counting commands from the next controller.
  await expect(page.locator("#gatewayDrive")).toBeEnabled();
  twistCmds = [];
  await page.locator("#gatewayControllerSelect").selectOption("step-base");
  await page.locator("#gatewayDrive").click();
  await page.keyboard.press("w");
  await expect.poll(() => moveCalls).toBe(1);
  await page.keyboard.press("Escape");
  await expect(page.locator("#gatewayDrive")).toHaveAttribute("aria-pressed", "false");
  expect(twistCmds).toEqual([]);
});


test("Joints view incorporates URDF joint limits when returned as limit map", async ({ page }) => {
  await mockGateway(page, {
    discovery_ok: true,
    sources: [{ ...source("joints", "joints"), contract_id: "robonix/primitive/arm/joint_states" }],
  }, async (page) => {
    await page.route("**/api/gateway/v1/joint-limits**", (route) => route.fulfill({
      json: { limits: { shoulder: [-2, 2] } },
    }));
    await page.route("**/api/gateway/v1/sources/joints/snapshot", (route) => route.fulfill({
      json: { names: ["shoulder"], positions: [1], velocities: [0], efforts: [0] },
    }));
  });

  await page.goto("/#perception");
  await pick(page, "joints");
  await expect(page.locator("#gatewayMain .status-card")).toContainText("shoulder");
  await expect(page.locator("#gatewayMain .status-card")).toContainText("-114.6°");
  await expect(page.locator("#gatewayMain .status-card")).toContainText("114.6°");
  await expect(page.locator("#gatewayMain .joint-mark")).toHaveAttribute("style", /left:\s*75%/);
});

test("Single status card and sparse fields fill and center cleanly on stage", async ({ page }) => {
  await mockGateway(page, {
    discovery_ok: true,
    sources: [
      { ...source("piper_joints", "joints"), title: "piper_ctl · joint_states", contract_id: "robonix/primitive/arm/joint_states" },
      { ...source("piper_status", "fields"), title: "piper_ctl · arm_status", contract_id: "robonix/primitive/arm/arm_status" },
    ],
  }, async (page) => {
    await page.route("**/api/gateway/v1/sources/piper_joints/snapshot", (route) => route.fulfill({
      json: { names: ["joint1", "joint2"], positions: [0.1, -0.2], velocities: [0, 0], efforts: [0, 0] },
    }));
    await page.route("**/api/gateway/v1/sources/piper_status/snapshot", (route) => route.fulfill({
      json: { fields: { ctrl_mode: 1, arm_status: 0 } },
    }));
  });

  await page.goto("/#perception");
  await pick(page, "piper_ctl · joint_states");
  await expect(page.locator("#gatewayMain .status-card")).toContainText("joint1");
  const stageBox = await page.locator("#gatewayMain").boundingBox();
  const statusBox = await page.locator("#gatewayMain .status-board.single").boundingBox();
  expect(statusBox.width).toBeGreaterThan(stageBox.width * 0.7);
  expect(Math.abs((statusBox.x + statusBox.width / 2) - (stageBox.x + stageBox.width / 2))).toBeLessThan(8);
  expect(statusBox.y).toBeGreaterThan(stageBox.y + 80);

  await pick(page, "piper_ctl · arm_status");
  await expect(page.locator("#gatewayMain .metric-grid")).toContainText("ctrl_mode");
  const fieldsBox = await page.locator("#gatewayMain .fields-board").boundingBox();
  const gridBox = await page.locator("#gatewayMain .metric-grid").boundingBox();
  const metricBoxes = await page.locator("#gatewayMain .metric-grid .metric").evaluateAll((els) =>
    els.map((el) => el.getBoundingClientRect().width));
  expect(fieldsBox.width).toBeGreaterThan(stageBox.width * 0.7);
  expect(Math.abs((fieldsBox.x + fieldsBox.width / 2) - (stageBox.x + stageBox.width / 2))).toBeLessThan(8);
  expect(fieldsBox.y).toBeGreaterThan(stageBox.y + 80);
  expect(metricBoxes.reduce((sum, w) => sum + w, 0)).toBeGreaterThan(gridBox.width * 0.85);
});


test("Depth retains its decoded frame across bad snapshots and catalog loss", async ({ page }) => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  let catalogState = "ready";
  let corruptSnapshot = false;
  let sampleAge = 0;
  const camera = source("depth", "depth");
  await mockGateway(page, {}, async () => {
    await page.route("**/api/gateway/v1/catalog", route => {
      if (catalogState === "offline") return route.fulfill({ status: 502, json: { detail: "Gateway unavailable" } });
      const discoveryOk = catalogState !== "discovery";
      const sources = discoveryOk ? [{ ...camera, status: catalogState, sample_age_s: sampleAge }] : [];
      return route.fulfill({ json: { discovery_ok: discoveryOk, controllers: [], sources } });
    });
    await page.route("**/api/gateway/v1/sources/depth/snapshot", route =>
      route.fulfill({ contentType: "image/png", body: corruptSnapshot ? Buffer.from("invalid image") : png }));
  });

  await page.goto("/#perception");
  const main = page.locator("#gatewayMain");
  const image = main.locator("img.camera-feed");
  const banner = main.locator(".stage-banner");
  const status = page.locator("#perceptionGatewayStatus");
  await expect(image).toBeVisible();

  corruptSnapshot = true;
  await expect(banner).toContainText("Snapshot failed");
  const lastImage = await image.getAttribute("src");
  await expect(image).toBeVisible();
  sampleAge = 6.2;
  await expect(page.locator("#perceptionStageMeta")).toContainText(/Last data [6-9]/);
  await expect(image).toHaveAttribute("src", lastImage);

  for (const [state, message] of [
    ["offline", "Gateway directory update failed"],
    ["discovery", "Atlas discovery unavailable"],
  ]) {
    catalogState = state;
    await expect(status).toContainText(message);
    await expect(page.locator(".perception-row[data-view-id='source:depth']")).toHaveCount(1);
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute("src", lastImage);
  }

  corruptSnapshot = false;
  catalogState = "ready";
  await expect(status).toBeEmpty();
  await expect(banner).toBeHidden();
  await expect(image).toBeVisible();
  await expect(image).not.toHaveAttribute("src", lastImage);
});

test("RGB keeps a decoded frame while the stream is interrupted", async ({ page }) => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
  let status = "ready";
  let failed = false;
  await mockGateway(page, () => ({ discovery_ok: true, controllers: [],
    sources: [{ ...source("rgb", "rgb", status), sample_age_s: status === "stale" ? 5.8 : 0,
      reason: status === "stale" ? "The last sample has expired" : "" }] }),
  async () => {
    await page.route("**/api/gateway/v1/sources/rgb/*", route => failed
      ? route.fulfill({ status: 503, json: { detail: "No fresh sample" } })
      : route.fulfill({ contentType: "image/png", body: png }));
  });

  await page.goto("/#perception");
  const main = page.locator("#gatewayMain");
  const image = main.locator("img.camera-feed");
  const retained = main.locator("canvas.camera-last-frame");
  const age = page.locator("#perceptionStageMeta");
  await expect(image).toBeVisible();
  await expect(retained).toBeHidden();

  failed = true;
  status = "stale";
  await expect(retained).toBeVisible();
  await expect(retained).toHaveJSProperty("width", 1);
  await expect(image).toBeHidden();
  await expect(age).toContainText(/Last data [5-8]/);
  await expect(main).not.toContainText(/Data stale|last sample has expired/i);

  status = "ready";
  await expect(retained).toBeVisible();
  failed = false;
  await expect(image).toBeVisible();
  await expect(retained).toBeHidden();
});
