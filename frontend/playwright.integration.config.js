const path = require("node:path");
const { defineConfig } = require("@playwright/test");
const core = process.env.ROBONIX_CORE_ROOT || path.resolve(__dirname, "../../robonix");
const clientPython = process.env.ROBONIX_CLIENT_PYTHON || path.resolve(__dirname, "../.venv/bin/python");
const gatewayPython = process.env.ROBONIX_GATEWAY_TEST_PYTHON || path.join(core, "services/client_gateway/rbnx-build/venv/bin/python");
module.exports = defineConfig({
  outputDir: "./integration-results",
  testDir: "./tests", testMatch: "gateway_e2e.spec.js", workers: 1, timeout: 45000,
  expect: { timeout: 10000 }, reporter: "line",
  use: { baseURL: "http://127.0.0.1:18860", viewport: { width: 1440, height: 900 },
    launchOptions: { args: ["--use-angle=swiftshader"] }, trace: "retain-on-failure" },
  webServer: [
    { command: `"${gatewayPython}" fixtures/gateway_server.py`, env: { ROBONIX_CORE_ROOT: core },
      url: "http://127.0.0.1:18870/api/v1/catalog", reuseExistingServer: false },
    { command: `"${clientPython}" -m uvicorn robonix_client.app:app --host 127.0.0.1 --port 18860`,
      cwd: path.resolve(__dirname, ".."), url: "http://127.0.0.1:18860/api/defaults", reuseExistingServer: false,
      env: { PYTHONPATH: "src", ROBONIX_CLIENT_REVERSE_AUDIO: "0", ROBONIX_CLIENT_GATEWAY_URL: "http://127.0.0.1:18870",
        ROBONIX_CLIENT_SETTINGS: path.resolve(__dirname, "test-results/e2e-settings.yaml") } },
  ],
});
