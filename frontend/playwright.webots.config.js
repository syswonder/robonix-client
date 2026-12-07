const { defineConfig } = require("@playwright/test");
if (!process.env.ROBONIX_WEBOTS_CLIENT_URL) throw new Error("Set ROBONIX_WEBOTS_CLIENT_URL to the running acceptance Client");
module.exports = defineConfig({
  outputDir: "./webots-results",
  testDir: "./tests", testMatch: "webots_acceptance.spec.js", workers: 1, timeout: 240000,
  reporter: "line", expect: { timeout: 15000 },
  use: { baseURL: process.env.ROBONIX_WEBOTS_CLIENT_URL, viewport: { width: 1440, height: 900 },
    launchOptions: { args: ["--use-angle=swiftshader"] }, trace: "retain-on-failure" },
});
