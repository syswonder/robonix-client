const { test, expect } = require("@playwright/test");

const base = (id, kind, contract) => ({ id, kind, status: "ready", title: id,
  provider_id: id, contract_id: contract, snapshot_path: `/api/v1/sources/${id}/snapshot`,
  binary_path: `/api/v1/sources/${id}/binary` });
const scanLayout = { frame_id: "laser", stamp: { sec: 12, nanosec: 34 }, ranges_count: 1,
  angle_min: 0, angle_increment: 0.1, range_min: .1, range_max: 10 };
const cloudLayout = { frame_id: "map", stamp: { sec: 12, nanosec: 34 }, width: 1, height: 1,
  point_step: 12, row_step: 12, fields: ["x", "y", "z"].map((name, i) => ({ name, offset: i * 4, datatype: 7, count: 1 })) };
const gridLayout = { frame_id: "map", stamp: { sec: 12, nanosec: 34 }, width: 1, height: 1,
  resolution: 1, origin: { position: { x: 0, y: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } } };

async function setup(page, available = true, withScene = false, frames = {}) {
  const requests = [];
  const gridData = { ...gridLayout, frame_id: frames.grid || "map" };
  const cloudData = { ...cloudLayout, frame_id: frames.cloud || "map" };
  const entries = [base("arm", "pose", "robonix/primitive/arm/end_pose"),
    base("pose", "pose", "robonix/service/map/pose"),
    { ...base("scan", "scan2d", "custom/scan"), binary_layout: scanLayout },
    { ...base("scan2", "scan2d", "custom/scan2"), binary_layout: scanLayout },
    { ...base("cloud", "pointcloud", "custom/cloud"), binary_layout: cloudData },
    { ...base("grid", "occupancy_grid", "custom/grid"), binary_layout: gridData }];
  if (frames.preferMapping) {
    entries.push({ ...base("map_grid", "occupancy_grid", "robonix/service/map/occupancy_grid"),
      status: frames.mappingUnavailable ? "unavailable" : "ready", binary_layout: gridData });
  }
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  await page.route("**/api/gateway/v1/catalog", route => route.fulfill({ json: { discovery_ok: true,
    sources_ws_path: frames.multiplex ? "/api/v1/sources/ws" : undefined,
    sources: entries.map(source => source.id === "pose" && frames.poseStatus
      ? { ...source, status: frames.poseStatus, sample_age_s: 8, reason: "The last sample has expired" } : source.id === "scan" && frames.scanAge !== undefined
        ? { ...source, sample_age_s: frames.scanAge } : source), controllers: [], queries: withScene ? [
      { id: "objects", kind: "query", contract_id: "robonix/system/scene/list_objects", invoke_path: "/api/v1/actions/objects/invoke" },
      { id: "regions", kind: "query", contract_id: "robonix/system/scene/list_regions", invoke_path: "/api/v1/actions/regions/invoke" },
    ] : [] } }));
  await page.route("**/api/gateway/v1/transforms?*", route => {
    requests.push(new URL(route.request().url()).searchParams.toString());
    if (!available || frames.transformUnavailable) return route.fulfill({ status: 503, json: { detail: "missing" } });
    return route.fulfill({ json: { translation: { x: 10, y: 20, z: .4 },
      rotation: { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 } } });
  });
  await page.route("**/api/gateway/v1/actions/objects/invoke", route => route.fulfill({ json: { objects: [
    { id: "valid", label: "box", frame_id: "map", x: 1, y: 2, z: 3, yaw: Math.PI / 2, size_x: 1, size_y: 2, size_z: 1 },
    { id: "unknown", label: "bad", frame_id: "odom", x: 1, y: 2, z: 0 },
  ] } }));
  await page.route("**/api/gateway/v1/actions/regions/invoke", route => route.fulfill({ json: {
    regions: [{ name: "unknown-frame", points_xy: [0, 0, 1, 0, 1, 1] }] } }));
  await page.route("**/api/gateway/v1/sources/pose/snapshot", route => route.fulfill({ json: {
    frame_id: frames.pose || "map", stamp: { sec: 12, nanosec: 34 }, position: { x: 6, y: 7, z: 0 },
    orientation: { x: 0, y: 0, z: 0, w: 1 } } }));
  await page.route("**/api/gateway/v1/sources/scan/binary", route => {
    if (frames.scanEtag && route.request().headers()["if-none-match"] === frames.scanEtag) {
      return route.fulfill({ status: 304 });
    }
    const headers = { "X-Gateway-Layout": JSON.stringify(scanLayout) };
    if (frames.scanEtag) headers.ETag = frames.scanEtag;
    return route.fulfill({ body: Buffer.from(new Float32Array([1]).buffer), headers });
  });
  await page.route("**/api/gateway/v1/sources/scan2/binary", route => route.fulfill({
    body: Buffer.from(new Float32Array([2]).buffer), headers: { "X-Gateway-Layout": JSON.stringify(scanLayout) } }));
  await page.route("**/api/gateway/v1/sources/cloud/binary", route => route.fulfill({
    body: Buffer.from(new Float32Array([1, 2, 0]).buffer), headers: { "X-Gateway-Layout": JSON.stringify(cloudData) } }));
  await page.route("**/api/gateway/v1/sources/map_grid/binary", route => route.fulfill({
    body: Buffer.from([0]), headers: { "X-Gateway-Layout": JSON.stringify(gridData) } }));
  await page.route("**/api/gateway/v1/sources/grid/binary", route => route.fulfill({
    body: Buffer.from([0]), headers: { "X-Gateway-Layout": JSON.stringify(gridData) } }));
  await page.goto("/#perception");
  await expect(page.locator("#gatewayMain .map3d-host canvas")).toBeVisible();
  return requests;
}

test("laser uses sample-time transform and map point cloud is not transformed twice", async ({ page }) => {
  const requests = await setup(page);
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.scene3d.scan.userData.count)).toBe(1);
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.scene3d.cloud.userData.count)).toBe(1);
  const data = await page.evaluate(() => {
    const scene = gatewayPerception.stage.scene3d;
    const vertex = layer => Array.from(layer.geometry.attributes.position.array.slice(0, 3));
    return { scan: vertex(scene.scan), cloud: vertex(scene.cloud), pose: gatewayPerception.stage.pose,
      scanPosition: scene.scan.position.toArray() };
  });
  expect(data.scan[0]).toBeCloseTo(10); expect(data.scan[1]).toBeCloseTo(.08); expect(data.scan[2]).toBeCloseTo(-21);
  expect(data.cloud[0]).toBeCloseTo(1); expect(data.cloud[2]).toBeCloseTo(-2);
  expect(data.scanPosition.every(value => Math.abs(value) < 1e-8)).toBeTruthy();
  expect(data.pose.x).toBe(6);
  expect(requests.some(q => q.includes("source_frame=laser") && q.includes("sec=12") && q.includes("nanosec=34"))).toBeTruthy();
  expect(requests.some(q => q.includes("source_frame=map"))).toBeFalsy();
  const poseSelector = page.getByLabel("Source · Robot pose");
  if (!await poseSelector.isVisible()) await page.getByRole("button", { name: "Layers", exact: true }).click();
  await expect(poseSelector).toHaveValue("pose");
});

test("missing transform hides the scan and reports the source", async ({ page }) => {
  await setup(page, false);
  await expect(page.locator(".map3d-alignment")).toContainText("laser → map");
  expect(await page.evaluate(() => gatewayPerception.stage.scene3d.scan.userData.count)).toBe(0);
});


test("Map retries an unchanged scan when its transform becomes available", async ({ page }) => {
  const frames = { scanEtag: '"same-scan"', transformUnavailable: true };
  await setup(page, true, false, frames);
  await expect(page.locator(".map3d-alignment")).toContainText("laser → map");
  expect(await page.evaluate(() => gatewayPerception.stage.scene3d.scan.userData.count)).toBe(0);

  frames.transformUnavailable = false;
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.scene3d.scan.userData.count)).toBe(1);
  await expect(page.locator(".map3d-alignment")).toBeHidden();
});


test("leaving Map with a pending WebSocket scan transform does not raise a page error", async ({ page }) => {
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  let scanSocket;
  await page.routeWebSocket("**/sources/ws", socket => socket.onMessage(message => {
    const { op, id } = JSON.parse(message);
    if (op === "subscribe" && id === "scan") scanSocket = socket;
  }));
  await setup(page, true, false, { multiplex: true });
  await expect.poll(() => Boolean(scanSocket)).toBe(true);

  const wsStamp = { sec: 72, nanosec: 34 };
  let pending = false;
  let resolveTransform;
  const held = new Promise(resolve => { resolveTransform = resolve; });
  await page.route("**/api/gateway/v1/transforms?*sec=72*", async route => {
    pending = true;
    await held;
    await route.fulfill({ json: { translation: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0, w: 1 } } }).catch(() => {});
  });
  const header = Buffer.from(JSON.stringify({ id: "scan", seq: 1, kind: "scan2d",
    mime: "application/octet-stream", layout: { ...scanLayout, stamp: wsStamp } }));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  scanSocket.send(Buffer.concat([length, header, Buffer.from(new Float32Array([1]).buffer)]));

  try {
    await expect.poll(() => pending).toBe(true);
    await page.evaluate(() => { location.hash = "#studio"; });
    await expect(page.locator("#gatewayMain .map3d-host canvas")).toHaveCount(0);
    await expect(page.locator("#studioViewport")).toBeVisible();
  } finally {
    resolveTransform();
  }
  expect(errors).toEqual([]);
});


test("map source selection opens the chosen sensor", async ({ page }) => {
  await setup(page);
  const scanSelector = page.getByLabel("Source · Laser scan");
  if (!await scanSelector.isVisible()) await page.getByRole("button", { name: "Layers", exact: true }).click();
  await scanSelector.selectOption("scan2");
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.views.map(view => view.source.id))).toContain("scan2");
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.scene3d.scan.userData.count)).toBe(1);
  expect(await page.evaluate(() => gatewayPerception.stage.views.map(view => view.source.id))).not.toContain("scan");
});

test("hidden map layers release their subscription and reopen the chosen source", async ({ page }) => {
  const operations = [];
  await page.addInitScript(() => localStorage.setItem("robonix.workspace.selection.v1:http://127.0.0.1:7870",
    JSON.stringify({ hiddenSensors: ["scan", "cloud"] })));
  await page.routeWebSocket("**/sources/ws", socket => socket.onMessage(message => {
    const { op, id } = JSON.parse(message);
    operations.push([op, id]);
  }));
  await setup(page, true, false, { multiplex: true });
  await expect.poll(() => operations).toContainEqual(["subscribe", "cloud"]);
  await page.getByRole("button", { name: "Layers", exact: true }).click();
  const cloud = page.getByRole("checkbox", { name: "Point cloud", exact: true });
  const scan = page.getByRole("checkbox", { name: "Laser scan", exact: true });
  await cloud.uncheck();
  await expect.poll(() => operations).toContainEqual(["unsubscribe", "cloud"]);
  expect(operations).not.toContainEqual(["unsubscribe", "scan"]);
  expect(operations).not.toContainEqual(["unsubscribe", "pose"]);
  await scan.uncheck();
  await expect.poll(() => operations).toContainEqual(["unsubscribe", "scan"]);
  await page.getByLabel("Source · Laser scan").selectOption("scan2");
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.views.map(view => view.source.id))).not.toContain("scan2");
  await scan.check();
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.views.map(view => view.source.id))).toContain("scan2");
  await scan.uncheck();
  expect(operations.filter(([op, id]) => op === "subscribe" && id === "scan2")).toHaveLength(1);
  expect(operations).not.toContainEqual(["unsubscribe", "scan2"]);
});

test("scene objects use their declared frame and unknown regions are not misaligned", async ({ page }) => {
  await setup(page, true, true);
  await expect(page.locator(".map3d-alignment")).toContainText("Some scene data has no usable coordinate transform");
  const objects = await page.evaluate(() => gatewayPerception.stage.scene3d.layers.scene.children
    .filter(item => item.type === "Group").map(item => ({ position: item.position.toArray(), yaw: item.rotation.y })));
  expect(objects).toHaveLength(1);
  expect(objects[0].position).toEqual([1, 3, -2]);
  expect(objects[0].yaw).toBeCloseTo(Math.PI / 2);
  const toggle = page.locator(".map3d-layer", { hasText: "Scene objects and regions" }).locator("input");
  if (!await toggle.isVisible()) await page.getByRole("button", { name: "Layers", exact: true }).click();
  await toggle.uncheck();
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.scene3d.layers.scene.visible)).toBe(false);
  await toggle.check();
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.scene3d.layers.scene.visible)).toBe(true);
});


test("non-map grid, pose and trajectory use the source timestamp transform", async ({ page }) => {
  const requests = await setup(page, true, false, { grid: "odom", pose: "odom" });
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.pose?.x ?? null)).toBeCloseTo(3);
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.scene3d.gridMesh?.position.x ?? null)).toBeCloseTo(10);
  const result = await page.evaluate(() => {
    const scene = gatewayPerception.stage.scene3d;
    return { grid: scene.gridMesh.position.toArray(), gridYaw: scene.gridMesh.rotation.y,
      robot: scene.robot.position.toArray(), robotYaw: scene.robot.rotation.y,
      trail: Array.from(scene.trail.geometry.attributes.position.array.slice(0, 3)) };
  });
  expect(result.grid[0]).toBeCloseTo(10); expect(result.grid[2]).toBeCloseTo(-20);
  expect(result.gridYaw).toBeCloseTo(Math.PI / 2);
  expect(result.robot[0]).toBeCloseTo(3); expect(result.robot[2]).toBeCloseTo(-26);
  expect(result.robotYaw).toBeCloseTo(Math.PI / 2);
  expect(result.trail[0]).toBeCloseTo(3); expect(result.trail[2]).toBeCloseTo(-26);
  expect(requests.some(q => q.includes("source_frame=odom") && q.includes("sec=12"))).toBeTruthy();
});


test("point cloud in a sensor frame is transformed to map", async ({ page }) => {
  await setup(page, true, false, { cloud: "laser" });
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.scene3d.cloud.userData.count)).toBe(1);
  const vertex = await page.evaluate(() => Array.from(gatewayPerception.stage.scene3d.cloud.geometry.attributes.position.array.slice(0, 3)));
  expect(vertex[0]).toBeCloseTo(8); expect(vertex[1]).toBeCloseTo(.4); expect(vertex[2]).toBeCloseTo(-21);
});


test("mapping occupancy grid is preferred over an earlier costmap", async ({ page }) => {
  await setup(page, true, false, { preferMapping: true });
  const selector = page.getByLabel("Source · Occupancy grid");
  if (!await selector.isVisible()) await page.getByRole("button", { name: "Layers", exact: true }).click();
  await expect(selector).toHaveValue("map_grid");
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.views.map(view => view.source.id))).toContain("map_grid");
});

test("grid cells retain ROS map orientation in the rendered 3D view", async ({ page }) => {
  await setup(page);
  const pixels = await page.evaluate(() => {
    const scene = gatewayPerception.stage.scene3d;
    for (const name of ["points", "pose", "scene"]) scene.setLayer(name, false);
    scene.setFollow(false);
    scene.setGrid({ width: 2, height: 2, cells: new Int8Array([0, 100, 25, 0]), resolution: 1, x: 0, y: 0, yaw: 0 });
    scene.home.set(1, 0, -1);
    scene.setViewMode("2d");
    scene.resetView();
    scene.renderer.render(scene.scene, scene.camera);
    const canvas = document.createElement("canvas");
    canvas.width = scene.renderer.domElement.width;
    canvas.height = scene.renderer.domElement.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(scene.renderer.domElement, 0, 0);
    const pixel = (x, y) => {
      const point = scene.scan.position.clone().set(x, 0, -y).project(scene.camera);
      const px = Math.floor((point.x + 1) * canvas.width / 2), py = Math.floor((1 - point.y) * canvas.height / 2);
      return [...ctx.getImageData(px, py, 1, 1).data];
    };
    return [pixel(.5, .5), pixel(1.5, .5), pixel(.5, 1.5), pixel(1.5, 1.5)];
  });
  expect(pixels[0][0]).toBeLessThan(80);
  expect(pixels[1][0]).toBeGreaterThan(180);
  expect(pixels[2][0]).toBeGreaterThan(140);
  expect(pixels[3][0]).toBeLessThan(80);
});


test("an unavailable mapping grid falls back to another grid", async ({ page }) => {
  await setup(page, true, false, { preferMapping: true, mappingUnavailable: true });
  const selector = page.getByLabel("Source · Occupancy grid");
  if (!await selector.isVisible()) await page.getByRole("button", { name: "Layers", exact: true }).click();
  await expect(selector).toHaveValue("grid");
});

test("an explicitly selected grid overrides the automatic preference", async ({ page }) => {
  await setup(page, true, false, { preferMapping: true });
  const selector = page.getByLabel("Source · Occupancy grid");
  if (!await selector.isVisible()) await page.getByRole("button", { name: "Layers", exact: true }).click();
  await selector.selectOption("grid");
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.views.map(view => view.source.id))).toContain("grid");
  expect(await page.evaluate(() => gatewayPerception.stage.views.map(view => view.source.id))).not.toContain("map_grid");
});

test("map layer swap preserves WebGL scene and trail, fixed frame falls back, and 2D resetView stays overhead", async ({ page }) => {
  await setup(page);
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.scene3d.trailPoints.length)).toBeGreaterThan(0);
  await page.evaluate(() => { window.__prevScene3d = gatewayPerception.stage.scene3d; });
  const scanSelector = page.getByLabel("Source · Laser scan");
  if (!await scanSelector.isVisible()) await page.getByRole("button", { name: "Layers", exact: true }).click();
  await scanSelector.selectOption("scan2");
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.views.map(v => v.source.id))).toContain("scan2");
  expect(await page.evaluate(() => gatewayPerception.stage.scene3d === window.__prevScene3d)).toBe(true);
  expect(await page.evaluate(() => gatewayPerception.stage.scene3d.trailPoints.length)).toBeGreaterThan(0);

  await page.locator("#gatewayMain .map-mode-btn[data-map-mode='2d']").click();
  const overhead = await page.evaluate(() => {
    const scene = gatewayPerception.stage.scene3d;
    scene.resetView();
    return {
      dx: Math.abs(scene.camera.position.x - scene.controls.target.x),
      dz: Math.abs(scene.camera.position.z - scene.controls.target.z),
      dy: scene.camera.position.y - scene.controls.target.y,
    };
  });
  expect(overhead.dx).toBeLessThan(0.05);
  expect(overhead.dz).toBeLessThan(0.05);
  expect(overhead.dy).toBeGreaterThan(5);

  const frameSelect = page.getByLabel("Fixed frame");
  await frameSelect.selectOption("odom");
  await expect(frameSelect).toHaveValue("odom");
});

async function openMapPreview(page) {
  await page.evaluate(() => {
    perceptionSelect("source:cloud");
    controlTogglePinEntry({ id: "preset:map" });
  });
  const toggle = page.locator("#controlRailToggle");
  if (await toggle.isVisible() && await toggle.getAttribute("aria-expanded") !== "true") {
    await toggle.click();
  }
  return page.locator('.control-sensor-card[data-preset-id="preset:map"]');
}

test("map preview uses the same transformed pose as the main map", async ({ page }) => {
  await setup(page, true, false, { pose: "odom" });
  await expect.poll(() => page.evaluate(() => gatewayPerception.stage.pose?.x)).toBeCloseTo(3);
  const preview = await openMapPreview(page);
  await expect(preview.locator("[data-map-pose]")).toHaveText("X 3.0m · Y 26.0m");
  await expect(preview.locator(".control-sensor-type-tag")).toHaveText("MAP 4/4");
});

test("map preview keeps its grid when pose and scan cannot be aligned", async ({ page }) => {
  await setup(page, false, false, { pose: "odom" });
  const preview = await openMapPreview(page);
  await expect(preview.locator(".control-sensor-type-tag")).toHaveText("MAP 2/4");
  await expect(preview.locator("[data-map-pose]")).toHaveText("1×1");
  await expect(preview).toHaveAttribute("title", /pose: .*odom → map/);
  await expect(preview.locator(".control-sensor-dot")).toHaveClass(/waiting/);
});

test("map preview removes the cached position when localization expires", async ({ page }) => {
  const frames = { pose: "odom", poseStatus: "ready" };
  await setup(page, true, false, frames);
  const preview = await openMapPreview(page);
  await expect(preview.locator("[data-map-pose]")).toHaveText("X 3.0m · Y 26.0m");
  frames.poseStatus = "stale";
  await expect(preview.locator(".control-sensor-type-tag")).toHaveText("MAP 3/4");
  await expect(preview.locator("[data-map-pose]")).toHaveText("1×1");
  await expect(preview).toHaveAttribute("title", /pose: Last data [89]/);
});

test("point buffers grow for dense samples and reuse capacity for smaller samples", async ({ page }) => {
  await setup(page);
  const counts = await page.evaluate(() => {
    const scene = gatewayPerception.stage.scene3d;
    scene.setPoints(new Float32Array(8193 * 3));
    const geometry = scene.cloud.geometry;
    const capacity = geometry.attributes.position.count;
    const drawn = geometry.drawRange.count;
    scene.setPoints(new Float32Array([1, 2, 3]));
    return { capacity, drawn, reused: scene.cloud.geometry === geometry, remaining: geometry.drawRange.count };
  });
  expect(counts.capacity).toBeGreaterThanOrEqual(8193);
  expect(counts.capacity).toBeLessThan(8193 * 2);
  expect(counts.drawn).toBe(8193);
  expect(counts.reused).toBe(true);
  expect(counts.remaining).toBe(1);
});


test("Map retains the last aligned scan until a valid update or fixed-frame change", async ({ page }) => {
  const frame = {};
  await setup(page, true, false, frame);
  const scanCount = () => page.evaluate(() => gatewayPerception.stage.scene3d.scan.userData.count);
  const ages = page.locator("#gatewayMain .map3d-sample-ages");
  await expect.poll(scanCount).toBe(1);
  await expect(ages).toContainText("Laser scan · Last data");

  frame.scanAge = 8;
  frame.transformUnavailable = true;
  await expect(page.locator(".map3d-alignment")).toContainText("laser → map");
  await expect(ages).toContainText(/Laser scan · Last data [89]/);
  expect(await scanCount()).toBe(1);
  expect(await page.evaluate(() => gatewayPerception.stage.scene3d.cloud.userData.count)).toBe(1);

  frame.scanAge = 0;
  frame.transformUnavailable = false;
  await expect(page.locator(".map3d-alignment")).toBeHidden();
  expect(await scanCount()).toBe(1);

  frame.transformUnavailable = true;
  await page.getByRole("button", { name: "Layers", exact: true }).click();
  await page.getByLabel("Fixed frame").selectOption("odom");
  await expect.poll(scanCount).toBe(0);
  await expect(page.locator(".map3d-alignment")).toContainText("laser → odom");
});
