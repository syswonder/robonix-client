const fs = require("node:fs");
const path = require("node:path");
const { test, expect } = require("@playwright/test");

const SHOT_DIR = process.env.SAVE_THEME_SHOTS_DIR || "";

async function maybeShot(page, name) {
  if (!SHOT_DIR) return;
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SHOT_DIR, name), animations: "disabled" });
}

function makeCameraSvg(label, accent) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540">
    <defs>
      <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stop-color="#0f172a"/>
        <stop offset="100%" stop-color="#1e293b"/>
      </linearGradient>
    </defs>
    <rect width="960" height="270" fill="url(#sky)"/>
    <rect y="270" width="960" height="270" fill="#111827"/>
    <rect x="405" y="205" width="150" height="110" rx="8" fill="#1e293b" stroke="${accent}" stroke-width="2.5"/>
    <text x="480" y="268" fill="#e2e8f0" font-family="monospace" font-size="22" text-anchor="middle">${label}</text>
  </svg>`;
}

const VITALS_DESCRIPTION = {
  id: "tiago_webots",
  displayName: "Webots TIAGo Lite",
  family: "mobile_robot",
  rootPart: "base",
  dimensions: { lengthM: 0.544, widthM: 0.544, heightM: 1.1 },
  render: { mode: "procedural", modelUrl: "", urdfRootLink: "base_link", urdfModelName: "tiago_webots" },
  urdfXml: "",
  components: [
    { id: "body", localId: "body", parentId: "", label: "Webots TIAGo Lite", type: "robot", providers: [] },
    { id: "body/base", localId: "base", parentId: "body", label: "Base", type: "mobile_base", providers: ["chassis"] },
    { id: "body/head_camera", localId: "head_camera", parentId: "body", label: "Head Camera", type: "rgbd_camera", providers: ["cam"] },
    { id: "body/hokuyo_lidar", localId: "hokuyo_lidar", parentId: "body", label: "Hokuyo Lidar", type: "lidar_2d", providers: ["lidar"] },
  ],
};

const VITALS_HARDWARE = {
  timestampNs: 1700000000000000000,
  updatedAtMs: Date.now(),
  power: { socPercent: 88.5, voltage: 24.7, charging: false, remainingSeconds: 8400 },
  summary: { overall: "ok", total: 4, ok: 4, warn: 0, error: 0, stale: 0, unknown: 0 },
  componentHealth: VITALS_DESCRIPTION.components.map((c) => ({
    componentId: c.id,
    health: "ok",
    directHealth: "ok",
    signalCount: 1,
    detail: "nominal",
    sourceComponentId: c.id,
    signalKeys: [`${c.id}/ok`],
  })),
  signals: [{ key: "body/ok", health: "ok", detail: "nominal", observedValue: 1, referenceValue: 1 }],
  bodies: [],
};

const VITALS_PROVIDERS = {
  updatedAtMs: Date.now(),
  summary: { overall: "ok", total: 3, ok: 3, warn: 0, error: 0, stale: 0, unknown: 0 },
  providers: ["soma", "vitals", "pilot"].map((id) => ({
    id,
    health: "ok",
    state: "ACTIVE",
    namespace: "robonix/system",
    stateDetail: `${id} serving`,
    capabilities: [{ contractId: `robonix/system/${id}`, transport: "grpc" }],
  })),
};

async function installCommonMocks(page) {
  await page.route("**/api/**", async (route) => {
    const reqUrl = new URL(route.request().url());
    const pathname = reqUrl.pathname;
    if (pathname === "/api/defaults") {
      return route.fulfill({
        json: {
          robotHost: "127.0.0.1",
          atlasPort: 50051,
          atlasEndpoint: "127.0.0.1:50051",
          gatewayUrl: "http://127.0.0.1:7870",
          launchOverrides: [],
        },
      });
    }
    if (pathname === "/api/settings") {
      return route.fulfill({ json: { ok: true, settings: {} } });
    }
    if (pathname === "/api/pilot/runtime") {
      return route.fulfill({
        json: {
          supported: true,
          meta: {
            model: { id: "gpt-4o", model: "gpt-4o", provider: "openai" },
            available_models: [
              { id: "gpt-4o", model: "gpt-4o", provider: "openai", available: true, is_default: true, context_window_tokens: 128000 },
              { id: "claude-3.7", model: "claude-3.7-sonnet", provider: "claude", available: true, context_window_tokens: 200000 },
              { id: "deepseek-v3", model: "deepseek-chat", provider: "deepseek", available: true, context_window_tokens: 64000 },
            ],
          },
        },
      });
    }
    if (pathname === "/api/system") {
      return route.fulfill({
        json: {
          ok: true,
          models: [
            { id: "gpt-4o", model: "gpt-4o", provider: "openai", name: "GPT-4o" },
            { id: "claude-3-7", model: "claude-3.7-sonnet", provider: "anthropic", name: "Claude 3.7" },
            { id: "deepseek-chat", model: "deepseek-chat", provider: "deepseek", name: "DeepSeek" },
          ],
          defaultModel: "gpt-4o",
        },
      });
    }
    if (pathname === "/api/vitals/alerts") {
      return route.fulfill({ json: { alerts: [], summary: { open: 0, active: 0, recovered: 0 } } });
    }
    if (pathname === "/api/gateway/v1/catalog") {
      return route.fulfill({
        json: {
          deployment_id: "theme-fixture",
          discovery_ok: true,
          controllers: [
            {
              id: "chassis_twist",
              title: "Chassis Twist",
              status: "ready",
              control_mode: "twist",
              command_path: "/api/v1/controllers/chassis_twist/command",
              limits: { linear_x_max_mps: 0.8, linear_y_max_mps: 0.5, angular_z_max_rad_s: 1.5 },
            },
          ],
          sources: [
            {
              id: "cam_front",
              kind: "rgb",
              status: "ready",
              title: "Front RGB",
              snapshot_path: "/api/v1/sources/cam_front/snapshot",
            },
            {
              id: "lidar_2d",
              kind: "scan2d",
              status: "ready",
              title: "2D LiDAR",
              snapshot_path: "/api/v1/sources/lidar_2d/snapshot",
              binary_path: "/api/v1/sources/lidar_2d/binary",
              binary_layout: {
                angle_min: -Math.PI,
                angle_max: Math.PI,
                angle_increment: Math.PI / 18,
                range_min: 0.15,
                range_max: 8.0,
                ranges_count: 36,
                intensities_count: 0,
              },
            },
            {
              id: "gnss_fix",
              kind: "fields",
              status: "ready",
              title: "GNSS NavSat",
              contract_id: "robonix/primitive/gnss/fix",
              snapshot_path: "/api/v1/sources/gnss_fix/snapshot",
            },
          ],
        },
      });
    }
    if (pathname === "/api/gateway/v1/sources/cam_front/snapshot") {
      return route.fulfill({ contentType: "image/svg+xml", body: makeCameraSvg("FRONT RGB", "#38bdf8") });
    }
    if (pathname === "/api/gateway/v1/sources/lidar_2d/binary") {
      const scanRanges = new Float32Array(36);
      for (let i = 0; i < 36; i++) {
        scanRanges[i] = 1.6 + 0.8 * Math.sin(i * 0.4);
      }
      return route.fulfill({
        contentType: "application/octet-stream",
        body: Buffer.from(scanRanges.buffer),
        headers: {
          "X-Gateway-Layout": JSON.stringify({
            angle_min: -Math.PI,
            angle_max: Math.PI,
            angle_increment: Math.PI / 18,
            range_min: 0.15,
            range_max: 8.0,
            ranges_count: 36,
            intensities_count: 0,
          }),
          "X-Gateway-Sequence": "1",
        },
      });
    }
    if (pathname === "/api/gateway/v1/sources/gnss_fix/snapshot") {
      return route.fulfill({
        json: { fields: { latitude: 31.23041, longitude: 121.4737, altitude: 12.4, status: 1 } },
      });
    }
    if (pathname === "/api/audio-route/providers") {
      return route.fulfill({ json: { micProviders: [], speakerProviders: [] } });
    }
    return route.fulfill({ json: {} });
  });
}

async function openSettingsPopover(page) {
  const toggle = page.locator("#mobileNavToggle");
  if (await toggle.isVisible()) await toggle.click();
  await page.locator("#settingsTriggerBtn").click();
  await expect(page.locator("#settingsMenuPopover")).toBeVisible();
}

test("theme switch toggles data-theme, icon, event, cross-tab storage, and persists across reload", async ({ page }) => {
  await installCommonMocks(page);
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("__theme_test_init")) {
      sessionStorage.setItem("__theme_test_init", "1");
      localStorage.setItem("robonix.lang", "en");
      localStorage.removeItem("robonix.theme");
    }
    window.__themeEvents = [];
    window.addEventListener("robonix:theme", (event) => {
      window.__themeEvents.push(event.detail?.theme);
    });
  });

  await page.goto("/#chat", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.RobonixTheme));

  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await openSettingsPopover(page);
  await expect(page.locator(".theme-icon-moon")).toBeVisible();
  await expect(page.locator(".theme-icon-sun")).toBeHidden();

  await page.locator('#themeSwitch [data-theme-opt="light"]').click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await expect(page.locator("#themeSwitch")).toHaveAttribute("data-active", "light");
  await expect(page.locator(".theme-icon-sun")).toBeVisible();
  await expect(page.locator(".theme-icon-moon")).toBeHidden();

  const themeState = await page.evaluate(() => ({
    saved: localStorage.getItem("robonix.theme"),
    scheme: document.documentElement.style.colorScheme,
    bg: getComputedStyle(document.body).backgroundColor,
    events: window.__themeEvents,
  }));
  expect(themeState.saved).toBe("light");
  expect(themeState.scheme).toBe("light");
  expect(themeState.bg).toBe("rgb(244, 246, 250)");
  expect(themeState.events).toEqual(["light"]);

  const isMobile = await page.evaluate(() => window.innerWidth <= 960);
  await maybeShot(page, isMobile ? "08-mobile-settings-light.png" : "02-chat-settings-popover-light.png");

  // Reloading preserves light mode immediately without FOUC.
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.RobonixTheme));
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");

  // Brand icon color adapts for dark ink in light mode.
  await page.locator("#pilotModelTrigger").click();
  await expect(page.locator("#pilotModelPopover .model-option-row").first()).toBeVisible();
  const openaiColors = await page.evaluate(() => ({
    trigger: getComputedStyle(document.querySelector("#pilotModelBrandIcon")).color,
    row: getComputedStyle(document.querySelector("#pilotModelPopover .model-option-row .model-brand-badge")).color,
  }));
  expect(openaiColors.trigger).toBe("rgb(15, 23, 42)");
  expect(openaiColors.row).toBe("rgb(15, 23, 42)");
  if (!isMobile) {
    await maybeShot(page, "03-chat-model-popover-light.png");
  }
  await page.keyboard.press("Escape");

  // Cross-tab storage event updates theme without reloading.
  await page.evaluate(() => {
    window.dispatchEvent(new StorageEvent("storage", { key: "robonix.theme", newValue: "dark" }));
  });
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

  // URL ?theme= override takes precedence.
  await page.goto("/?theme=light#chat", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.RobonixTheme));
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
});

test("theme switch labels fit cleanly in Chinese and English", async ({ page }) => {
  await installCommonMocks(page);
  await page.addInitScript(() => localStorage.setItem("robonix.theme", "light"));
  await page.goto("/#chat", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.RobonixTheme && window.RobonixI18N));

  await openSettingsPopover(page);
  for (const lang of ["zh", "en"]) {
    await page.evaluate((next) => window.RobonixI18N.setLang(next), lang);
    const overflow = await page.evaluate(() => {
      return [...document.querySelectorAll("#themeSwitch .lang-option")].map((btn) => ({
        text: btn.textContent,
        scrollW: btn.scrollWidth,
        clientW: btn.clientWidth,
      }));
    });
    for (const item of overflow) {
      expect(item.scrollW, `${lang}:${item.text}`).toBeLessThanOrEqual(item.clientW + 1);
    }
  }
});

test("light mode history rows are transparent until active or hovered", async ({ page }) => {
  await installCommonMocks(page);
  await page.addInitScript(() => localStorage.setItem("robonix.theme", "light"));
  await page.goto("/#chat", { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof renderHistory === "function");

  await page.evaluate(() => {
    state.history = [
      { id: "hist-1", title: "Saved task", updatedAt: Date.now(), messages: [{ id: "m1", role: "user", text: "hi" }] },
    ];
    renderHistory();
  });

  const bg = await page.locator(".history-item").first().evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(bg).toBe("rgba(0, 0, 0, 0)");
});

test("chat markdown, cockpit canvases, vitals 3D viewport, and settings render cleanly in light mode", async ({ page }) => {
  await installCommonMocks(page);
  await page.addInitScript(({ description, hardware, providers }) => {
    localStorage.setItem("robonix.lang", "en");
    localStorage.setItem("robonix.theme", "light");
    const conv = {
      id: "theme_demo",
      title: "Light mode verification",
      createdAt: Date.now() - 60000,
      updatedAt: Date.now(),
      messages: [
        {
          id: "m1",
          role: "user",
          text: "Show navigation diagnostics and a Python snippet.",
        },
        {
          id: "m2",
          role: "assistant",
          text: [
            "Navigation stack **nominal**. See telemetry below:",
            "",
            "| Subsystem | Frequency | State |",
            "| --- | --- | --- |",
            "| Odometry | 50 Hz | Healthy |",
            "| Costmap | 10 Hz | Healthy |",
            "",
            "```python",
            "def check_clearance(scan_ranges, threshold=0.65):",
            "    nearest = min(scan_ranges)",
            "    return nearest >= threshold  # True when clear",
            "```",
          ].join("\n"),
        },
      ],
    };
    localStorage.setItem("robonix.conversations.index", JSON.stringify([conv.id]));
    localStorage.setItem(`robonix.conversation.${conv.id}`, JSON.stringify(conv));
    sessionStorage.setItem("robonix.lastSessionId", conv.id);

    const NativeWebSocket = window.WebSocket;
    class VitalsSocketStub extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      constructor(url, protocols) {
        super();
        if (!String(url).includes("/ws/vitals")) return new NativeWebSocket(url, protocols);
        this.readyState = 0;
        setTimeout(() => {
          this.readyState = 1;
          const ev = new Event("open");
          this.onopen?.(ev);
          this.dispatchEvent(ev);
        }, 15);
      }
      send() {
        const events = [
          { type: "accepted", atlasEndpoint: "127.0.0.1:50051" },
          { type: "alerts", data: { alerts: [], summary: { open: 0, active: 0, recovered: 0 }, notifyAlertIds: [] } },
          { type: "description", data: description },
          { type: "hardware", data: hardware },
          { type: "providers", data: providers },
        ];
        setTimeout(() => {
          for (const data of events) {
            const ev = new MessageEvent("message", { data: JSON.stringify(data) });
            this.onmessage?.(ev);
            this.dispatchEvent(ev);
          }
        }, 25);
      }
      close() { this.readyState = 3; }
    }
    window.WebSocket = VitalsSocketStub;
  }, { description: VITALS_DESCRIPTION, hardware: VITALS_HARDWARE, providers: VITALS_PROVIDERS });

  const isMobile = (page.viewportSize()?.width ?? 1440) <= 960;

  // 1. Chat page with markdown table + highlighted code block
  await page.goto("/?theme=light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.waitForFunction(() => typeof renderMessages === "function" && typeof state === "object");
  await page.evaluate(() => {
    state.messages = [
      {
        id: "m1",
        role: "user",
        text: "Show navigation diagnostics and a Python snippet.",
      },
      {
        id: "m2",
        role: "agent",
        text: [
          "Navigation stack **nominal**. See telemetry below:",
          "",
          "| Subsystem | Frequency | State |",
          "| --- | --- | --- |",
          "| Odometry | 50 Hz | Healthy |",
          "| Costmap | 10 Hz | Healthy |",
          "",
          "```python",
          "def check_clearance(scan_ranges, threshold=0.65):",
          "    nearest = min(scan_ranges)",
          "    return nearest >= threshold  # True when clear",
          "```",
        ].join("\n"),
      },
    ];
    state.history = [{ id: state.sessionId || "theme_demo", title: "Light mode verification", updatedAt: Date.now(), messages: state.messages }];
    renderMessages();
    renderHistory();
  });
  await expect(page.locator(".message.agent table")).toBeVisible();
  const codeBlockBg = await page.evaluate(() => {
    const pre = document.querySelector(".code-snippet");
    return pre ? getComputedStyle(pre).backgroundColor : "";
  });
  expect(codeBlockBg).toBe("rgb(248, 250, 252)");
  await maybeShot(page, isMobile ? "09-mobile-chat-light.png" : "01-chat-light.png");

  if (isMobile) return;

  // 2. Cockpit (Control + Observe)
  await page.goto("/?theme=light#control");
  await expect(page.locator("#gatewayControl")).toBeVisible();
  await expect(page.locator(".control-sensor-card")).toHaveCount(1, { timeout: 6000 });
  await page.waitForTimeout(300);
  await maybeShot(page, "04-cockpit-control-light.png");

  // 3. Vitals (3D RobotViewport background should sample cool light studio color)
  await page.goto("/?theme=light#vitals");
  await expect(page.locator("#vitalsRoot")).toBeVisible();
  await expect(page.locator("#vitalsCanvas canvas")).toBeVisible();
  await page.waitForTimeout(450);
  const vitalsPixel = await page.evaluate(() => {
    const canvas = document.querySelector("#vitalsCanvas canvas");
    if (!canvas) return null;
    const gl = canvas.getContext("webgl2") || canvas.getContext("webgl");
    if (!gl) return null;
    const px = new Uint8Array(4);
    gl.readPixels(4, 4, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return Array.from(px);
  });
  expect(vitalsPixel).not.toBeNull();
  expect(vitalsPixel[0]).toBeGreaterThan(220);
  expect(vitalsPixel[1]).toBeGreaterThan(225);
  expect(vitalsPixel[2]).toBeGreaterThan(230);
  await maybeShot(page, "05-vitals-light.png");

  // 4. Settings, Studio & Audio pages
  await page.goto("/?theme=light#settings");
  await expect(page.locator('[data-page-panel="settings"]')).toBeVisible();
  await maybeShot(page, "06-settings-light.png");

  await page.goto("/?theme=light#studio");
  await expect(page.locator('[data-page-panel="studio"]')).toBeVisible();
  await maybeShot(page, "07-studio-light.png");

  await page.goto("/?theme=light#audio");
  await expect(page.locator('[data-page-panel="audio"]')).toBeVisible();
  await maybeShot(page, "08-audio-light.png");
});
