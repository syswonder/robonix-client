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

test.describe('narrow account toolbar', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test('signed-in operators can open their profile and sign out', async ({ page }) => {
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      const responses = {
        '/api/defaults': {},
        '/api/settings': { ok: true, settings: {} },
        '/api/account/status': {
          ok: true, keystoneEnabled: true, authenticated: true,
          user: { username: 'mobile-operator', userId: 'example', roles: ['user'] },
        },
        '/api/account/logout': { ok: true },
      };
      return route.fulfill({ json: responses[path] || { available: false } });
    });
    await page.goto('/#dashboard');
    const badge = page.locator('#userBadge');
    await expect(badge).toHaveAccessibleName('mobile-operator');
    await badge.tap();
    await expect(page.locator('#accountProfileUsername')).toHaveText('mobile-operator');
    await page.locator('#accountSignOutBtn').tap();
    await expect(page.locator('#accountLoginForm')).toBeVisible();
  });
});

for (const signupEnabled of [false, null]) {
  test(`anonymous signup policy: ${signupEnabled === null ? 'unknown' : 'closed'}`, async ({ page }) => {
    await page.route('**/api/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/account/register') {
        return route.fulfill({
          status: 400,
          json: { ok: false, code: 'FAILED_PRECONDITION', error: 'public signup is disabled' },
        });
      }
      const responses = {
        '/api/defaults': {},
        '/api/settings': { ok: true, settings: {} },
        '/api/account/status': { ok: true, keystoneEnabled: true, signupEnabled, authenticated: false },
      };
      return route.fulfill({ json: responses[path] || { available: false } });
    });
    await page.goto('/#dashboard');
    await expect(page.locator('#accountLoginForm')).toBeVisible();
    const tab = page.locator('#accountTabRegister');
    if (signupEnabled === false) {
      await expect(tab).toBeHidden();
      return;
    }
    await tab.click();
    await expect(page.locator('#accountModalSubtitle')).toContainText('Registration status is unknown');
    await page.locator('#accountRegisterUsername').fill('example');
    await page.locator('#accountRegisterPassword').fill('example-password');
    await page.locator('#accountRegisterSubmit').click();
    await expect(page.locator('#accountModalError')).toContainText('Public registration is closed');
    await page.locator('#accountTabLogin').click();
    await expect(page.locator('#accountLoginForm')).toBeVisible();
  });
}
