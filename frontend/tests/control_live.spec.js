const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const origin = new URL(process.env.ROBONIX_CONTROL_CLIENT_URL).origin;
const provider = process.env.ROBONIX_CONTROL_PROVIDER;

test('live robot telemetry, keyboard movement, ownership and automatic stop', async ({ page, request }, info) => {
  const catalog = await (await request.get('/api/gateway/v1/catalog')).json();
  expect(catalog.discovery_ok).toBe(true);
  const controller = catalog.controllers.find(c => c.provider_id === provider && c.control_mode === 'twist');
  const odom = catalog.sources.find(s => s.provider_id === provider && s.kind === 'odometry');
  const camera = catalog.sources.find(s => s.kind === 'rgb');
  expect(controller).toBeTruthy(); expect(odom).toBeTruthy(); expect(camera).toBeTruthy();
  const readOdom = async () => {
    const r = await request.get(`/api/gateway/v1/sources/${odom.id}/snapshot`);
    expect(r.ok()).toBe(true); return r.json();
  };
  const speed = sample => Math.abs(sample.linear_velocity.x) + Math.abs(sample.angular_velocity.z);
  const send = (owner, x) => request.post(controller.command_path.replace('/api/v1/', '/api/gateway/v1/'), {
    headers: { Origin: origin, 'X-Robonix-Control-ID': owner }, data: { linear_x: x, angular_z: 0 },
  });
  const result = { provider, controller, startedAt: Date.now(), requests: [] };
  await page.addInitScript(() => localStorage.setItem('robonix.lang', 'en'));
  await page.goto('/#control');
  await expect.poll(() => page.locator('#controlCamera img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0);
  if (process.env.ROBONIX_CONTROL_PROFILE === '1') { console.log('CONTROL_PROFILE_READY'); await page.waitForTimeout(30000); }
  const before = await readOdom();
  expect(speed(before)).toBeLessThan(.02);
  result.before = before;
  if (process.env.ROBONIX_CONTROL_ALLOW_MOTION === '1') {
    try {
      await page.locator('#controlOptionsBtn').click();
      await page.locator('[data-speed="safe"]').click();
      await page.keyboard.press('Escape');
      await page.locator('#gatewayDrive').click();
      await page.keyboard.down('w');
      await page.waitForTimeout(1000);
    } finally {
      await page.keyboard.up('w');
      await page.keyboard.press('Escape');
    }
    await expect.poll(async () => speed(await readOdom()), { timeout: 10000 }).toBeLessThan(.02);
    const after = await readOdom();
    result.afterKeyboard = after;
    result.distance = Math.hypot(after.position.x-before.position.x, after.position.y-before.position.y);
    expect(result.distance).toBeGreaterThan(.0005);
    expect(result.distance).toBeLessThan(.12);
    // Test a lost command stream with no client-side zero command.
    const started = Date.now();
    const first = await send('acceptance-owner-one', .055);
    result.requests.push({ type: 'nonzero', startedAt: started, endedAt: Date.now(), status: first.status() });
    expect(first.status()).toBe(204);
    expect((await send('acceptance-owner-two', .04)).status()).toBe(409);
    await page.waitForTimeout((controller.command_timeout_s + .25) * 1000);
    const second = await send('acceptance-owner-two', .04);
    result.requests.push({ type: 'afterWatchdog', startedAt: Date.now(), status: second.status() });
    expect(second.status()).toBe(204);
    expect((await send('acceptance-owner-one', 0)).status()).toBe(409);
    expect((await send('acceptance-owner-two', 0)).status()).toBe(204);
    await expect.poll(async () => speed(await readOdom()), { timeout: 10000 }).toBeLessThan(.02);
    result.afterWatchdog = await readOdom();
  }
  await page.screenshot({ path: info.outputPath('live-control.png') });
  await page.locator('.workspace-mode-btn[data-workspace-mode="observe"]').click();
  // Entering through Control can collapse Views even on a wide screen.
  const views = page.locator('#perceptionViewsToggle');
  if (await views.getAttribute('aria-expanded') === 'false') await views.click();
  await page.locator(`.perception-row[data-view-id="source:${camera.id}"] .perception-row-main`).click();
  await page.getByText('Rendering', { exact: true }).click();
  await page.getByLabel('Render kind', { exact: true }).selectOption('fields');
  await page.getByRole('button', { name: 'Apply view', exact: true }).click();
  await expect(page.locator('#gatewayMain .metric-grid')).toContainText('encoding');
  const rendering = page.locator("#perceptionStageActions details[open] summary");
  if (await rendering.isVisible()) await rendering.click();
  await page.locator('.workspace-mode-btn[data-workspace-mode="control"]').click();
  // Observe and Control share the selected main view. It is not a rail card.
  await expect(page.locator('.workspace-mode-btn[data-workspace-mode="control"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#gatewayMain .metric-grid:visible')).toContainText('encoding');
  await page.locator('.nav-rail button[data-page="chat"]').click();
  const path = info.outputPath('live-result.json'); fs.writeFileSync(path, JSON.stringify(result,null,2));
  await info.attach('live-result', { path, contentType: 'application/json' });
});
