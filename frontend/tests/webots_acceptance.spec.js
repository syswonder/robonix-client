const { test, expect } = require("@playwright/test");
test("real capture, cold depth, bounded translation/rotation and stopping", async ({ page, request }, testInfo) => {
  const catalog = await (await request.get("/api/gateway/v1/catalog")).json();
  expect(catalog.discovery_ok).toBe(true);
  const provider = process.env.ROBONIX_WEBOTS_MOVE_PROVIDER || "tiago_chassis";
  const move = catalog.controllers.find(c => c.kind === "move" && c.provider_id === provider);
  const odom = catalog.sources.find(c => c.kind === "odometry" && c.provider_id === "tiago_chassis");
  const depth = catalog.sources.find(c => c.kind === "depth");
  const query = catalog.queries.find(c => c.contract_id === "robonix/primitive/camera/snapshot");
  expect(move).toBeTruthy(); expect(odom).toBeTruthy(); expect(depth).toBeTruthy(); expect(query).toBeTruthy();
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.goto("/#perception");
  await page.locator(`.perception-row[data-view-id="source:${depth.id}"]`).click();
  await expect.poll(() => page.locator("#gatewayMain .camera-feed").evaluate(img => img.naturalWidth), { timeout: 30000 }).toBeGreaterThan(0);
  await page.locator(`.perception-row[data-view-id="query:${query.id}"]`).click();
  await expect.poll(() => page.locator("#gatewayMain .camera-feed").evaluate(img => img.naturalWidth), { timeout: 30000 }).toBeGreaterThan(0);
  const captured = page.waitForResponse(r => r.url().endsWith(query.snapshot_path.replace("/api/v1/", "/api/gateway/v1/")) && r.status() === 200);
  await page.getByRole("button", { name: "Capture", exact: true }).click();
  await captured;
  const readOdom = async () => {
    const response = await request.get(`/api/gateway/v1/sources/${odom.id}/snapshot`);
    expect(response.ok()).toBe(true);
    return response.json();
  };
  await readOdom();
  await page.goto("/#control");
  await page.locator("#gatewayControllerSelect").selectOption(move.id);
  const results = {};
  const yaw = sample => 2 * Math.atan2(sample.orientation.z, sample.orientation.w);
  for (const [key, name] of [["s", "translation"], ["d", "rotation"]]) {
    const before = await readOdom();
    const started = Date.now();
    await page.locator("#gatewayDrive").click();
    await page.keyboard.press(key);
    await expect(page.locator("#gatewayDriveStatus")).toHaveText("Move completed", { timeout: (move.invoke_timeout_s || 30) * 1000 + 5000 });
    await page.keyboard.press("Escape");
    // A cached zero-velocity sample can predate the move.
    const stamp = sample => sample.stamp.sec + sample.stamp.nanosec / 1e9;
    let after;
    await expect.poll(async () => {
      after = await readOdom();
      return stamp(after) > stamp(before) &&
        Math.abs(after.linear_velocity.x) + Math.abs(after.angular_velocity.z) < .02;
    }, { timeout: 12000, message: name + ": waiting for fresh stopped odometry" }).toBe(true);
    const delta = yaw(after) - yaw(before);
    results[name] = { before, after, distance: Math.hypot(after.position.x-before.position.x, after.position.y-before.position.y),
      angle: Math.abs(Math.atan2(Math.sin(delta), Math.cos(delta))) * 180 / Math.PI };
    results[name].wallSeconds = (Date.now() - started) / 1000;
    results[name].simulationSeconds = stamp(after) - stamp(before);
    console.log("WEBOTS_STEP", name, JSON.stringify(results[name]));
    if (name === "translation") {
      expect(results[name].distance).toBeGreaterThan(.085);
      expect(results[name].distance).toBeLessThan(.12);
    } else {
      expect(results[name].angle).toBeGreaterThan(13);
      expect(results[name].angle).toBeLessThan(18);
    }
  }
  console.log("WEBOTS_RESULTS " + JSON.stringify(results));
  const resultPath = testInfo.outputPath("motion-results.json");
  require("node:fs").writeFileSync(resultPath, JSON.stringify(results, null, 2));
  await testInfo.attach("motion-results", { path: resultPath, contentType: "application/json" });
  await page.locator("#navChatBtn").click();
});
