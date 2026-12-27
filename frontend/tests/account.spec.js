const { test, expect } = require('@playwright/test');

test('cancelling the initial password change returns to a fresh login', async ({ page }) => {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    const responses = {
      '/api/defaults': {},
      '/api/settings': { ok: true, settings: {} },
      '/api/account/status': { ok: true, keystoneEnabled: true, authenticated: false },
      '/api/account/login': {
        ok: true, sessionToken: 'initial-only', expiresAtMs: Date.now() + 60000,
        user: { username: 'example', passwordChangeRequired: true },
      },
    };
    return route.fulfill({ json: responses[path] || { available: false } });
  });
  await page.goto('/#dashboard');
  await page.locator('#accountLoginUsername').fill('example');
  await page.locator('#accountLoginPassword').fill('initial-password');
  await page.locator('#accountLoginSubmit').click();
  await expect(page.locator('#accountPasswordForm')).toBeVisible();
  await expect(page.locator('#accountCurrentPassword')).toBeHidden();
  await page.locator('#accountPasswordCancelBtn').click();
  await page.locator('#accountGateSignInBtn').click();
  await expect(page.locator('#accountLoginForm')).toBeVisible();
  await expect(page.locator('#accountLoginPassword')).toHaveValue('');
  expect(await page.evaluate(() => state.account.sessionToken)).toBe('');
});
