const { test, expect } = require("@playwright/test");
const { randomUUID } = require("node:crypto");
const gateway = "http://127.0.0.1:18870";
let catalog;
const item = (contract, group = "sources") => catalog[group].find(s => s.contract_id === contract);
test.beforeEach(async ({ page, request }) => {
  const reset = await request.put("/api/interface-config", {
    headers: { origin: "http://127.0.0.1:18860" },
    data: { version: 1, perception: {}, controls: {} },
  });
  expect(reset.ok()).toBeTruthy();
  const registration = randomUUID();
  await request.post(gateway + "/fixture/state", { data: {
    paused: false, move_error: false, move_delay_s: 0, imu_orientation: true, max_streams: 2,
    registration,
  } });
  await expect.poll(async () => {
    catalog = await (await request.get("/api/gateway/v1/catalog")).json();
    return catalog.controllers.length > 0
      && catalog.controllers.every(controller => controller.registration_id === registration && !controller.control_busy);
  }).toBe(true);
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
});

test("camera, Capture, manual kind and Gateway-only joint limits traverse both servers", async ({ page, request }) => {
  await request.post(gateway + "/fixture/state", { data: { max_streams: 8 } });
  const rgb = item("fixture/rgb"), depth = item("fixture/depth");
  await page.goto("/#perception");
  await page.locator(`.perception-row[data-view-id="source:${rgb.id}"]`).click();
  await expect.poll(() => page.locator("#gatewayMain .camera-feed").evaluate(img => img.naturalWidth)).toBe(8);
  await page.getByText("Rendering", { exact: true }).click();
  await page.getByLabel("Render kind", { exact: true }).selectOption("fields");
  await page.getByRole("button", { name: "Apply view", exact: true }).click();
  await expect(page.locator("#gatewayMain .metric-grid")).toContainText("encoding");
  await page.reload();
  await expect(page.locator("#gatewayMain .metric-grid")).toContainText("encoding");
  await page.getByText("Rendering", { exact: true }).click();
  await page.getByLabel("Render kind", { exact: true }).selectOption("");
  await page.getByRole("button", { name: "Apply view", exact: true }).click();
  await expect.poll(() => page.locator("#gatewayMain .camera-feed").evaluate(img => img.naturalWidth)).toBe(8);
  await page.locator(`.perception-row[data-view-id="source:${depth.id}"]`).click();
  await expect.poll(() => page.locator("#gatewayMain .camera-feed").evaluate(img => img.naturalWidth)).toBe(8);
  const query = item("robonix/primitive/camera/snapshot", "queries");
  await page.locator(`.perception-row[data-view-id="query:${query.id}"]`).click();
  await expect.poll(() => page.locator("#gatewayMain .camera-feed").evaluate(img => img.naturalWidth)).toBe(8);
  await page.getByRole("button", { name: "Capture", exact: true }).click();
  await expect.poll(async () => (await (await request.get(gateway + "/fixture/state")).json()).received
    .filter(x => x.contract === query.contract_id).length).toBeGreaterThan(1);
  const metadata = await request.get("/api/gateway/v1/joint-limits");
  expect(await metadata.json()).toEqual({ limits: { shoulder: [-2, 2] } });
});

test("timestamped transforms traverse Client and Gateway", async ({ request }) => {
  const response = await request.get("/api/gateway/v1/transforms", { params: {
    source_frame: "laser", target_frame: "map", sec: 12, nanosec: 34,
  } });
  expect(response.status()).toBe(200);
  expect(await response.json()).toEqual({ source_frame: "laser", target_frame: "map",
    stamp: { sec: 12, nanosec: 34 }, translation: { x: .18, y: 0, z: .425 },
    rotation: { x: 0, y: 0, z: 0, w: 1 } });
  const invalid = await request.get("/api/gateway/v1/transforms", { params: {
    source_frame: "laser", target_frame: "map", sec: 0, nanosec: 0,
  } });
  expect(invalid.status()).toBe(422);
});

test("GNSS position and receiver status traverse both servers", async ({ page, request }) => {
  const fix = item("robonix/primitive/gnss/fix");
  await request.post(gateway + "/fixture/state", { data: { gnss_fixed: false } });
  await page.goto("/#perception");
  await page.locator(`.perception-row[data-view-id="source:${fix.id}"]`).click();
  const main = page.locator("#gatewayMain");
  await expect(main.getByText("Sample received", { exact: true })).toBeVisible();
  await expect(main.getByText("No Fix", { exact: true })).toBeVisible();
  await request.post(gateway + "/fixture/state", { data: { gnss_fixed: true } });
  await expect(main.getByText("RTK Fix", { exact: true })).toBeVisible();
  await expect(main.getByText("31.250000")).toBeVisible();
  await expect(main.getByText("0.82", { exact: true })).toBeVisible();
});

test("provider replacement changes the ETag and quiet sources keep their last sample", async ({ request }) => {
  const grid = item("fixture/grid");
  const url = `/api/gateway/v1/sources/${grid.id}/binary`;
  let first;
  await expect.poll(async () => { first = await request.get(url); return first.status(); }).toBe(200);
  expect((await first.body()).length).toBe(12);
  const etag = first.headers().etag;
  const same = await request.get(url, { headers: { "If-None-Match": etag } });
  expect(same.status()).toBe(304);
  expect((await same.body()).length).toBe(0);
  await request.post(gateway + "/fixture/state", { data: { registration: "two" } });
  await expect.poll(async () => (await request.get(url, { headers: { "If-None-Match": etag } })).status()).toBe(200);
  await request.post(gateway + "/fixture/state", { data: { paused: true } });
  await expect.poll(async () => {
    const current = await (await request.get("/api/gateway/v1/catalog")).json();
    return current.sources.find(source => source.id === grid.id).sample_age_s;
  }, { timeout: 10000 }).toBeGreaterThan(3);
  const retained = await request.get(url);
  expect(retained.status()).toBe(200);
  expect(await retained.body()).toEqual(await first.body());
  const unchanged = await request.get(url, { headers: { "If-None-Match": retained.headers().etag } });
  expect(unchanged.status()).toBe(304);
});

test("a camera stream resumes after a pause without reconnecting", async ({ page, request }) => {
  const camera = item("fixture/rgb");
  await page.goto("/#dashboard");
  await page.evaluate(async path => {
    const stop = new AbortController();
    const response = await fetch(path, { signal: stop.signal });
    const reader = response.body.getReader();
    const first = await reader.read();
    if (!response.ok || first.done) throw new Error("Expected a camera frame");
    const stream = window.fixtureCamera = { stop, chunks: 1, ended: false };
    const drain = async () => {
      while (!(await reader.read()).done) stream.chunks += 1;
    };
    drain().catch(() => {}).finally(() => { stream.ended = true; });
  }, "/api/gateway/v1/sources/" + camera.id + "/stream");

  try {
    await request.post(gateway + "/fixture/state", { data: { paused: true } });
    await expect.poll(async () => {
      const current = await (await request.get("/api/gateway/v1/catalog")).json();
      return current.sources.find(source => source.id === camera.id).sample_age_s;
    }, { timeout: 12000 }).toBeGreaterThan(5.5);
    const before = await page.evaluate(() => ({
      chunks: window.fixtureCamera.chunks, ended: window.fixtureCamera.ended,
    }));
    expect(before.ended).toBe(false);
    await request.post(gateway + "/fixture/state", { data: { paused: false } });
    await expect.poll(() => page.evaluate(() => window.fixtureCamera.chunks)).toBeGreaterThan(before.chunks);
  } finally {
    await page.evaluate(() => window.fixtureCamera.stop.abort());
  }
});

test("bounded move succeeds and reports driver failure", async ({ page, request }) => {
  const move = item("robonix/primitive/chassis/move", "controllers");
  await page.goto("/#control");
  await expect(page.locator("#gatewayDrive")).toBeEnabled();
  await page.locator("#gatewayControllerTrigger").click();
  await page.locator("#gatewayControllerMenu .control-dropdown-item", { hasText: "Step" }).click();
  await expect(page.locator("#gatewayControllerSelect")).toHaveValue(move.id);
  await page.locator("#gatewayDrive").click();
  await page.keyboard.press("w");
  await expect(page.locator("#gatewayDriveStatus")).toHaveText("Move completed");
  await request.post(gateway + "/fixture/state", { data: { move_error: true } });
  await page.keyboard.press("s");
  await expect(page.locator("#gatewayDriveStatus")).toContainText("Move result is unconfirmed");
  await page.keyboard.press("Escape");
});

test("silent source and RPC sockets release channels after browser disconnect", async ({ page, request }) => {
  const source = item("fixture/silent"), stream = item("fixture/stream", "streams");
  await page.goto("/");
  await page.evaluate(async ({ source, stream }) => {
    const open = (path) => new Promise(resolve => {
      const ws = new WebSocket("ws://" + location.host + path);
      ws.onopen = () => resolve(ws);
    });
    window.fixtureSockets = [await open(`/api/gateway/v1/sources/${source.id}/ws`),
      await open(`/api/gateway/v1/rpc/${stream.id}/stream`)];
    window.fixtureSockets[1].send("{}");
  }, { source, stream });
  await expect.poll(async () => (await (await request.get(gateway + "/fixture/state")).json()).channels
    .filter(x => ["fixture/silent", "fixture/stream"].includes(x.contract) && !x.closed).length).toBe(2);
  await page.evaluate(() => window.fixtureSockets.forEach(ws => ws.close()));
  await expect.poll(async () => (await (await request.get(gateway + "/fixture/state")).json()).channels
    .filter(x => ["fixture/silent", "fixture/stream"].includes(x.contract) && !x.closed).length).toBe(0);
});


test("concurrent camera readers respect capacity and release their slots", async ({ page, request }) => {
  const camera = item("fixture/rgb");
  const path = `/api/gateway/v1/sources/${camera.id}/stream`;
  await page.goto("/");
  await page.evaluate(path => {
    window.cameraReaders = Array.from({ length: 2 }, (_, index) => {
      const img = document.createElement("img");
      img.src = path + "?reader=" + index;
      document.body.append(img);
      return img;
    });
  }, path);
  await expect.poll(() => page.evaluate(() => window.cameraReaders.filter(img => img.naturalWidth === 8).length)).toBe(2);
  const extra = await request.get(path, { timeout: 3000 });
  expect(extra.status()).toBe(503);
  await page.evaluate(() => window.cameraReaders.forEach(img => { img.removeAttribute("src"); img.remove(); }));
  await expect.poll(() => page.evaluate(async path => {
    const controller = new AbortController();
    try {
      const response = await fetch(path, { signal: controller.signal });
      return response.status;
    } finally { controller.abort(); }
  }, path)).toBe(200);
});


test("Go2 keyboard input, measured telemetry, owner conflicts and watchdog traverse both servers", async ({ page, request }, testInfo) => {
  await request.post(gateway + "/fixture/state", { data: { max_streams: 8 } });
  const twist = item("robonix/primitive/chassis/twist_in", "controllers");
  const path = twist.command_path.replace("/api/v1/", "/api/gateway/v1/");
  const commands = async () => (await (await request.get(gateway + "/fixture/state")).json()).received
    .filter(x => x.contract === twist.contract_id);
  await page.addInitScript(() => Object.defineProperty(crypto, 'randomUUID', { value: undefined }));
  await page.goto("/#control");
  await expect(page.locator(".control-mini-kv-grid", { hasText: "Roll" }).first()).toBeVisible();
  const drive = page.locator("#gatewayDrive");
  const options = page.locator("#controlOptionsBtn");
  const controlArea = page.locator("#gatewayControl");
  await drive.click();
  await expect(drive).toHaveAttribute("aria-pressed", "true");
  for (const [preset, expected] of [["safe", .075], ["medium", .1625], ["fast", .25]]) {
    await options.click();
    await page.locator(`[data-speed="${preset}"]`).click();
    await expect(options).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(options).toHaveAttribute("aria-expanded", "false");
    await expect(drive).toHaveAttribute("aria-pressed", "true");
    await expect(controlArea).toBeFocused();
    await page.keyboard.down("w");
    await expect.poll(async () => (await commands()).at(-1)?.request.linear.x).toBe(expected);
    await page.keyboard.up("w");
    await expect.poll(async () => (await commands()).at(-1)?.request.linear.x).toBe(0);
  }
  await page.keyboard.down("w");
  await expect.poll(async () => (await commands()).at(-1)?.request.linear.x).toBe(.25);
  await page.keyboard.press("Escape");
  await expect(drive).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await commands()).at(-1)?.request.linear.x).toBe(0);
  await page.keyboard.up("w");
  const send = (owner, x) => request.post(path, { headers: { Origin: "http://127.0.0.1:18860", "X-Robonix-Control-ID": owner },
    data: { linear_x: x, angular_z: 0 } });
  expect((await send("owner-one", .04)).status()).toBe(204);
  expect((await send("owner-two", .04)).status()).toBe(409);
  await expect.poll(async () => (await commands()).at(-1)?.request.linear.x).toBe(0);
  expect((await send("owner-two", .04)).status()).toBe(204);
  expect((await send("owner-one", 0)).status()).toBe(409);
  expect((await send("owner-two", 0)).status()).toBe(204);
  await page.screenshot({ path: testInfo.outputPath("control-telemetry.png") });
});

test("a Perception render preference is honored on Control and missing data reports its cause", async ({ page, request }) => {
  await request.post(gateway + "/fixture/state", { data: { max_streams: 8 } });
  const rgb = item("fixture/rgb");
  await page.goto("/#perception");
  await page.locator(`.perception-row[data-view-id="source:${rgb.id}"]`).click();
  await page.getByText("Rendering", { exact: true }).click();
  await page.getByLabel("Render kind", { exact: true }).selectOption("fields");
  await page.getByRole("button", { name: "Apply view", exact: true }).click();
  await expect(page.locator("#gatewayMain .metric-grid")).toContainText("encoding");
  await page.locator('.workspace-mode-btn[data-workspace-mode="control"]').click();
  // The selected view remains active in the control workspace.
  await expect(page.locator("#gatewayMain .metric-grid")).toContainText("encoding");
  const silent = item("fixture/silent");
  const response = await request.get(`/api/gateway/v1/sources/${silent.id}/snapshot`);
  expect(response.status()).toBe(503);
  expect((await response.json()).detail).toContain("No sample");
});


test("structured telemetry falls back to snapshots when sockets fail; unknown orientation keeps gyro data", async ({ page, request }) => {
  await request.post(gateway + "/fixture/state", { data: { max_streams: 8, imu_orientation: false } });
  await page.routeWebSocket('**/api/gateway/v1/sources/*/ws', ws => ws.close({ code: 1011 }));
  await page.goto('/#control');
  const imu = item('robonix/primitive/imu/imu');
  const preview = page.locator(`.control-sensor-card[data-sensor-id="${imu.id}"] .control-mini-kv-grid`);
  await expect(preview).toContainText('rad/s');
  await expect(preview).toContainText('9.80 m/s²');
  await page.locator('#perceptionViewsToggle').click();
  await page.locator(`.perception-row[data-view-id="source:${imu.id}"]`).click();
  await expect(page.locator('#gatewayMain .chart-block', { hasText: 'Angular velocity' })).toContainText('0.12');
  await expect(page.locator('#gatewayMain .chart-block', { hasText: 'Linear acceleration' })).toContainText('9.80');
});

test("leaving an executing step reports the uncancellable operation until completion", async ({ page, request }) => {
  await request.post(gateway + '/fixture/state', { data: { max_streams: 8, move_delay_s: 1 } });
  const move = item('robonix/primitive/chassis/move', 'controllers');
  await page.goto('/#control');
  await page.locator('#gatewayControllerTrigger').click();
  await page.locator('#gatewayControllerMenu .control-dropdown-item', { hasText: 'Step' }).click();
  await page.locator('#gatewayDrive').click();
  await page.keyboard.press('w');
  await expect(page.locator('#gatewayDriveStatus')).toContainText('cancellation is unavailable');
  await page.keyboard.press('Escape');
  await expect(page.locator('#gatewayDriveStatus')).toContainText('still executing');
  await expect(page.locator('#gatewayDrive')).toBeDisabled();
  await expect(page.locator('#gatewayDriveStatus')).toHaveText('Move completed');
  await expect(page.locator('#gatewayDrive')).toBeEnabled();
});


test("dual joysticks carry lateral motion and rotation through Gateway", async ({ page, request }) => {
  const twist = item("robonix/primitive/chassis/twist_in", "controllers");
  const commands = async () => (await (await request.get(gateway + "/fixture/state")).json()).received
    .filter(x => x.contract === twist.contract_id);
  await page.goto("/#control");
  await expect(page.locator("#gatewayDrive")).toBeEnabled();
  await page.locator("#controlOptionsBtn").click();
  await page.getByRole("button", { name: "Dual joysticks" }).click();
  await page.keyboard.press("Escape");
  const left = page.locator("#controlJoystick"), right = page.locator("#controlTurnJoystick");
  const a = await left.boundingBox(), b = await right.boundingBox();
  const point = (id, x, y) => ({ pointerId: id, pointerType: "touch", button: 0, clientX: x, clientY: y, bubbles: true });
  const ax = a.x + a.width / 2, ay = a.y + a.height / 2;
  const bx = b.x + b.width / 2, by = b.y + b.height / 2;
  await left.dispatchEvent("pointerdown", point(11, ax, ay));
  await left.dispatchEvent("pointermove", point(11, ax + 60, ay));
  await expect.poll(async () => (await commands()).at(-1)?.request.linear.y).toBe(-0.075);
  expect((await commands()).at(-1).request.angular.z).toBe(0);
  await right.dispatchEvent("pointerdown", point(12, bx, by));
  await right.dispatchEvent("pointermove", point(12, bx + 60, by));
  await expect.poll(async () => (await commands()).at(-1)?.request.angular.z).toBe(-0.15);
  expect((await commands()).at(-1).request.linear.y).toBe(-0.075);
  await left.dispatchEvent("pointerup", point(11, ax + 60, ay));
  await expect.poll(async () => (await commands()).at(-1)?.request.linear.y).toBe(0);
  expect((await commands()).at(-1).request.angular.z).toBe(-0.15);
  await right.dispatchEvent("pointerup", point(12, bx + 60, by));
  await expect.poll(async () => (await commands()).at(-1)?.request.angular.z).toBe(0);
});

test("Studio shares added, edited, removed and disabled links across Clients", async ({ page, browser }) => {
  const second = await browser.newContext({ baseURL: "http://127.0.0.1:18860" });
  try {
    await second.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
    const other = await second.newPage();
    await Promise.all([page.goto("/#studio"), other.goto("/#studio")]);
    await expect(other.getByRole("tab", { name: "Fixture Map" })).toBeVisible();
    await page.getByRole("button", { name: "Manage links" }).click();
    const manager = page.getByRole("dialog", { name: "Manage links" });
    await manager.getByLabel("Title", { exact: true }).fill("Shared notes");
    await manager.getByLabel("Direct URL").fill("https://example.test/notes");
    await manager.getByRole("button", { name: "Save", exact: true }).click();
    await expect(other.getByRole("tab", { name: "Shared notes" })).toBeVisible();
    const manual = manager.getByRole("listitem").filter({ hasText: "Shared notes" });
    await manual.getByRole("button", { name: "Edit", exact: true }).click();
    await manager.getByLabel("Title", { exact: true }).fill("Team notes");
    await manager.getByRole("button", { name: "Save", exact: true }).click();
    await expect(other.getByRole("tab", { name: "Team notes" })).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await manager.getByRole("listitem").filter({ hasText: "Team notes" })
      .getByRole("button", { name: "Remove link" }).click();
    await expect(other.getByRole("tab", { name: "Team notes" })).toHaveCount(0);
    const managed = manager.getByRole("listitem").filter({ hasText: "Fixture Map" });
    await managed.getByRole("button", { name: "Disable" }).click();
    await expect(other.getByRole("tab", { name: "Fixture Map" })).toHaveCount(0);
    await managed.getByRole("button", { name: "Restore" }).click();
    await expect(other.getByRole("tab", { name: "Fixture Map" })).toBeVisible();
  } finally {
    await second.close();
  }
});


test("Studio opens a shared proxy on its dedicated origin", async ({ page }) => {
  await page.goto("/#studio");
  await page.getByRole("button", { name: "Manage links" }).click();
  const manager = page.getByRole("dialog", { name: "Manage links" });
  await manager.getByLabel("Title", { exact: true }).fill("Map editor");
  const route = manager.getByLabel("Connection route");
  await expect(route.locator('option[value="proxy"]')).toBeEnabled();
  await route.selectOption("proxy");
  await manager.getByLabel("Upstream URL").fill(gateway + "/fixture/panel/");
  await manager.getByRole("button", { name: "Save", exact: true }).click();
  await expect(manager.getByRole("listitem").filter({ hasText: "Map editor" })).toBeVisible();
  await manager.getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("tab", { name: "Map editor" }).click();
  const frame = page.frameLocator("#studioFrame");
  await expect(frame.getByRole("heading", { name: "Proxied map editor" })).toBeVisible();
  await expect(frame.getByText("Proxy routes root resources")).toBeVisible();
  const panelOrigin = await frame.locator("body").evaluate(body => body.ownerDocument.location.origin);
  expect(panelOrigin).toMatch(/^http:\/\/127\.0\.0\.1:[0-9]+$/);
  expect(panelOrigin).not.toBe(new URL(page.url()).origin);
  expect(panelOrigin).not.toBe(gateway);
});
