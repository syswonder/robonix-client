const { test, expect } = require("@playwright/test");

test("query controls are absent even when the gateway advertises queries", async ({ page }) => {
  const query = { id: "query", provider_id: "sensor", contract_id: "custom/lookup", contract_version: "1",
    title: "Lookup", status: "ready", read_only: true, invoke_path: "/api/v1/actions/query/invoke",
    request_fields: [{ name: "index", type: "int32", primitive: true }] };
  const catalog = { discovery_ok: true, sources: [], controllers: [], queries: [query,
    { ...query, id: "unverified", title: "Unverified", read_only: false }], streams: [{ id: "stream", title: "Stream", stream_path: "/api/v1/rpc/stream/stream" }],
    actions: [{ ...query, id: "write", title: "Write" }], inputs: [{ ...query, id: "input" }] };
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  await page.route("**/api/gateway/v1/catalog", route => route.fulfill({ json: catalog }));
  await page.goto("/#control");
  await expect(page.locator("#gatewayControl")).toBeVisible();
  await expect(page.locator("#controlInputsBtn")).toHaveCount(0);
  await expect(page.locator("#controlInputsDrawer")).toHaveCount(0);
  await expect(page.locator('[data-op-id="query"]')).toHaveCount(0);
  await expect(page.locator('[data-op-id="stream"]')).toHaveCount(0);
});


test("perception rendering retains configuration import and export", async ({ page }) => {
  const sensor = { id: "sensor", kind: "fields", status: "ready", title: "Sensor",
    provider_id: "device", contract_id: "custom/state", contract_version: "1",
    snapshot_path: "/api/v1/sources/sensor/snapshot", render_kinds: ["fields", "pose"] };
  const catalog = { discovery_ok: true, sources: [sensor], controllers: [], queries: [], streams: [] };
  const config = { version: 1, perception: {}, controls: {} };
  let imported = null;
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  await page.route("**/api/interface-config", route => route.fulfill({ json: config }));
  await page.route("**/api/interface-config/import", route => {
    imported = route.request().postDataJSON();
    return route.fulfill({ json: imported });
  });
  await page.route("**/api/gateway/v1/catalog", route => route.fulfill({ json: catalog }));
  await page.route("**/api/gateway/v1/sources/sensor/snapshot", route => route.fulfill({ json: { value: 1 } }));
  await page.goto("/#perception");
  await page.getByText("Rendering", { exact: true }).click();
  const downloadPromise = page.waitForEvent("download");
  await page.getByRole("button", { name: "Export configuration" }).click();
  expect((await downloadPromise).suggestedFilename()).toBe("robonix-interface-config.json");
  await page.getByLabel("Import configuration file").setInputFiles({ name: "config.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(config)) });
  await expect.poll(() => imported).toEqual(config);
});
