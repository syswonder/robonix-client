const { test, expect } = require('@playwright/test');
const { execFileSync } = require('node:child_process');

const clientPid = process.env.ROBONIX_ATLAS_CLIENT_PID;
const atlas = process.env.ROBONIX_ATLAS_ENDPOINT || '127.0.0.1:50051';
if (!clientPid) throw new Error('Set ROBONIX_ATLAS_CLIENT_PID to the acceptance Client PID');
const channels = () => Object.values(JSON.parse(execFileSync(
  process.env.ROBONIX_RBNX || `${process.env.HOME}/.cargo/bin/rbnx`,
  ['inspect', '--server', atlas], { encoding: 'utf8', timeout: 5000, maxBuffer: 32 * 1024 * 1024 }
)).channels).filter(c => c.consumer_id.startsWith(`robonix-client/gui/${clientPid}-`));

test('real Vitals navigation keeps channels bounded and browser close releases streams', async ({ page, request }, testInfo) => {
  const samples = [];
  const events = new Set();
  page.on('websocket', ws => {
    if (ws.url().includes('/ws/vitals')) ws.on('framereceived', ({ payload }) => {
      try { events.add(JSON.parse(payload.toString()).type); } catch {}
    });
  });
  await page.addInitScript(() => localStorage.setItem('robonix.lang', 'en'));
  await page.goto('/');
  let backgroundStreams = 0;
  for (let cycle = 0; cycle < 12; cycle++) {
    await page.locator('button[data-page="vitals"]').click();
    await expect(page.locator('#vitalsRobotName')).not.toHaveText('Robot');
    await expect(page.locator('#vitalsComponentList .vitals-component-row').first()).toBeVisible();
    await expect.poll(() => events.has('hardware')).toBe(true);
    const limits = await request.get('/api/vitals/joint-limits');
    expect(limits.ok()).toBe(true);
    expect(Object.keys((await limits.json()).limits).length).toBeGreaterThan(0);
    const status = await request.post('/api/handsfree/status', { data: { settings: { atlasEndpoint: atlas } } });
    expect((await status.json()).available).toBe(true);
    // Observe the running stream, description refresh and unary pollers together.
    await page.waitForTimeout(10000);
    samples.push({ cycle, active: channels().length });
    expect(samples.at(-1).active).toBeLessThanOrEqual(8);
    await page.locator('#navChatBtn').click();
    // Vitals continues monitoring alerts after leaving its page.
    await expect.poll(() => channels().length, { timeout: 15000 }).toBeLessThanOrEqual(2);
    if (!cycle) backgroundStreams = channels().length;
    samples.at(-1).afterExit = channels().length;
  }
  expect(events.has('description')).toBe(true);
  expect(events.has('modules')).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('chat-after-navigation.png') });
  await page.close();
  await expect.poll(() => channels().length, { timeout: 15000 }).toBe(0);
  const resultPath = testInfo.outputPath('channel-counts.json');
  require('node:fs').writeFileSync(resultPath, JSON.stringify({ backgroundStreams, events: [...events], samples, afterBrowserClose: channels().length }, null, 2));
  await testInfo.attach('channel-counts', { path: resultPath, contentType: 'application/json' });
});
