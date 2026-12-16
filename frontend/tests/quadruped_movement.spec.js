const { test, expect } = require("@playwright/test");

test("quadruped continuous and bounded movement remain selectable", async ({ page }, testInfo) => {
  const continuous = { id: "quad_twist", provider_id: "quad", contract_id: "robonix/primitive/quadruped/twist_in",
    title: "Quad continuous", status: "ready", control_mode: "twist",
    command_path: "/api/v1/controllers/quad_twist/command",
    limits: { linear_x_max_mps: 0.25, linear_y_max_mps: 0, angular_z_max_rad_s: 0.5 } };
  const step = { id: "quad_move", provider_id: "quad", contract_id: "robonix/primitive/quadruped/move",
    title: "Quad step", status: "ready", control_mode: "move",
    command_path: "/api/v1/controllers/quad_move/move", steps: { forward_m: 0.1, rotate_deg: 15 } };
  let velocities = [], moves = [];
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  await page.route("**/api/gateway/v1/catalog", route => route.fulfill({
    json: { deployment_id: "fixture-deployment", discovery_ok: true, sources: [], controllers: [continuous, step] },
  }));
  await page.route("**/api/gateway/v1/controllers/quad_twist/command", route => {
    velocities.push(route.request().postDataJSON()); return route.fulfill({ status: 204 });
  });
  await page.route("**/api/gateway/v1/controllers/quad_move/move", route => {
    moves.push(route.request().postDataJSON()); return route.fulfill({ status: 204 });
  });
  await page.goto("/#control");
  await expect(page.locator("#gatewayDrive")).toBeEnabled();
  await page.locator("#gatewayDrive").click();
  await page.keyboard.down("w");
  await expect.poll(() => velocities.some(v => v.linear_x === 0.075)).toBeTruthy();
  await page.keyboard.up("w");
  await expect.poll(() => velocities.at(-1)?.linear_x).toBe(0);
  await page.locator("#gatewayDrive").click();
  if (testInfo.project.name !== "mobile") {
    await page.locator("#gatewayControllerTrigger").click();
    await page.locator("#gatewayControllerMenu .control-dropdown-item", { hasText: "Quad step" }).click();
  } else {
    await page.locator("#controlOptionsBtn").click();
    await page.locator("#controlOptionsPopover .control-options-controllers button", { hasText: "Quad step" }).click();
    await page.keyboard.press("Escape");
  }
  await page.locator("#gatewayDrive").click();
  await page.keyboard.press("w");
  await expect.poll(() => moves).toEqual([{
    forward_m: 0.1, rotate_deg: 0, deployment_id: "fixture-deployment",
    request_id: expect.stringMatching(/^\d{13}-[0-9a-f]{32}$/),
  }]);
});
