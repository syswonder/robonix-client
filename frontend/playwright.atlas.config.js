const { defineConfig } = require('@playwright/test');
if (!process.env.ROBONIX_ATLAS_CLIENT_URL) throw new Error('Set ROBONIX_ATLAS_CLIENT_URL to an isolated running Client');
module.exports = defineConfig({
  testDir: './tests', testMatch: 'atlas_channels.spec.js', workers: 1, timeout: 300000,
  outputDir: './atlas-results', reporter: 'line', expect: { timeout: 20000 },
  use: { baseURL: process.env.ROBONIX_ATLAS_CLIENT_URL, viewport: { width: 1440, height: 900 },
    launchOptions: { args: ['--use-angle=swiftshader'] }, trace: 'retain-on-failure' },
});
