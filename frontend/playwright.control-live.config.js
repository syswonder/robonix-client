const { defineConfig } = require('@playwright/test');
if (!process.env.ROBONIX_CONTROL_CLIENT_URL || !process.env.ROBONIX_CONTROL_PROVIDER)
  throw new Error('Set ROBONIX_CONTROL_CLIENT_URL and ROBONIX_CONTROL_PROVIDER');
module.exports = defineConfig({
  testDir: './tests', testMatch: 'control_live.spec.js', outputDir: './control-live-results',
  workers: 1, timeout: 90000, reporter: 'line', expect: { timeout: 15000 },
  use: { baseURL: process.env.ROBONIX_CONTROL_CLIENT_URL, viewport: {width: 1440,height: 900},
    launchOptions: {args: ['--use-angle=swiftshader']}, trace: 'retain-on-failure' },
});
