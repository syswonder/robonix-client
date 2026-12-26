const path = require("node:path");
const { defineConfig, devices } = require("@playwright/test");
const clientPort = Number(process.env.ROBONIX_CLIENT_TEST_PORT || 17861);
const clientBaseUrl = process.env.ROBONIX_CLIENT_BASE_URL || `http://127.0.0.1:${clientPort}`;
const gatewayUrl = process.env.ROBONIX_CLIENT_GATEWAY_URL || process.env.ROBONIX_LIVE_MEDIA_GATEWAY || "";

module.exports = defineConfig({
  testDir: "./tests",
  testIgnore: ["control_live.spec.js", "atlas_channels.spec.js", "gateway_e2e.spec.js", "webots_acceptance.spec.js"],
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  reporter: "line",
  use: {
    baseURL: clientBaseUrl,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
    launchOptions: {
      args: ["--use-angle=swiftshader"],
    },
  },
  projects: [
    {
      name: "desktop",
      use: { viewport: { width: 1440, height: 900 } },
    },
    {
      name: "mobile",
      // Only run specs that exercise touch, drawer, or narrow-viewport layouts.
      testMatch: [
        "control_hud.spec.js",
        "chat_errors.spec.js",
        "theme.spec.js",
        "vitals.spec.js",
      ],
      use: {
        ...devices["iPhone 13"],
        browserName: "chromium",
        viewport: { width: 390, height: 844 },
      },
    },
  ],
  webServer: {
    env: { ROBONIX_CLIENT_SETTINGS: path.resolve(__dirname, "test-results", `settings-${clientPort}.yaml`) },
    command: `env PYTHONPATH=src ROBONIX_CLIENT_REVERSE_AUDIO=0 ROBONIX_CLIENT_TEST_PORT=${clientPort} ROBONIX_CLIENT_GATEWAY_URL=${JSON.stringify(gatewayUrl)} "${process.env.ROBONIX_CLIENT_PYTHON || path.resolve(__dirname, "..", ".venv", "bin", "python")}" -m uvicorn robonix_client.app:app --host 127.0.0.1 --port ${clientPort}`,
    cwd: path.resolve(__dirname, ".."),
    url: `${clientBaseUrl}/api/defaults`,
    reuseExistingServer: true,
    timeout: 30_000,
  },
});
