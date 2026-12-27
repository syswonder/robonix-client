const { test, expect } = require("@playwright/test");
const liveMediaGateway = process.env.ROBONIX_LIVE_MEDIA_GATEWAY;

test("Studio tracks Gateway links and loads frames using Gateway paths", async ({ page }) => {
  const gateway = "http://127.0.0.1:18770";
  const panel = gateway + "/panels/sample/metrics/";
  const network = [];
  let links = [];
  let offline = false;
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: gateway } });
  });
  await page.route("**/api/gateway/v1/links", (route) => route.fulfill(offline ? { status: 502 } : { json: { links } }));
  await page.route("**/api/studio/services?**", (route) => route.fulfill({ json: { services: [] } }));
  await page.route(panel + "**", (route) => {
    const url = route.request().url();
    network.push(url);
    if (url === panel) return route.fulfill({
      contentType: "text/html",
      body: '<link rel="stylesheet" href="panel.css"><main></main><script src="panel.js"></script>',
    });
    if (url.endsWith("panel.js")) return route.fulfill({
      contentType: "text/javascript",
      body: 'fetch("api/status?sample=1").then(r => r.text()).then(s => document.querySelector("main").textContent=s)',
    });
    if (url.endsWith("panel.css")) return route.fulfill({ contentType: "text/css", body: "main { color: green }" });
    return route.fulfill({ body: "Through Gateway" });
  });
  await page.goto("/#studio");
  links = [{ id: "sample/metrics", title: "Metrics", panel_url: panel }];
  await expect(page.getByRole("tab", { name: /Metrics/ })).toHaveAttribute("data-studio-service", "sample/metrics");
  await expect(page.frameLocator("#studioFrame").locator("main")).toHaveText("Through Gateway");
  expect(network).toEqual(expect.arrayContaining([panel, panel + "panel.css", panel + "panel.js", panel + "api/status?sample=1"]));
  const tab = page.getByRole("tab", { name: /Metrics/ });
  await tab.focus();
  for (let poll = 0; poll < 3; poll++) {
    await page.waitForResponse("**/api/gateway/v1/links");
    await expect(tab).toBeFocused();
  }
  await expect(page.frameLocator("#studioFrame").locator("main")).toHaveText("Through Gateway");
  expect(network.filter((url) => url === panel)).toHaveLength(1);
  offline = true;
  await expect(page.locator("#studioGatewayStatus")).toHaveText("Gateway unavailable");
  await expect(page.frameLocator("#studioFrame").locator("main")).toHaveText("Through Gateway");
  await expect(tab).toBeFocused();
  expect(network.filter((url) => url === panel)).toHaveLength(1);
  offline = false;
  links = [];
  await expect(page.getByRole("tab", { name: /Metrics/ })).toHaveCount(0);
  await expect(page.locator("#studioFrame")).toHaveAttribute("src", "about:blank");
});


test("Studio keeps Gateway empty state when Gateway has no links", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  await page.route("**/api/gateway/v1/links", (route) => route.fulfill({ json: { links: [] } }));
  await page.route("**/api/studio/services?**", (route) => route.fulfill({
    json: { services: [{ id: "service_4880", port: 4880, name: "Robonix Console" }] },
  }));
  await page.goto("/#studio");
  await expect(page.getByRole("tab", { name: /Robonix Console/ })).toHaveCount(0);
  await expect(page.locator(".studio-hub-launch-card")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Refresh directory" })).toBeVisible();
});

test("Studio reports Gateway failure without scanning local ports", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  let localScans = 0;
  await page.route("**/api/gateway/v1/links", (route) => route.fulfill({ status: 502 }));
  await page.route("**/api/studio/services?**", (route) => {
    localScans += 1;
    return route.fulfill({ json: { services: [{ id: "service_4880", port: 4880, name: "Robonix Console" }] } });
  });
  await page.goto("/#studio");
  await expect(page.locator("#studioGatewayStatus")).toHaveText("Gateway unavailable");
  await expect(page.getByRole("button", { name: "Retry connection" })).toBeVisible();
  expect(localScans).toBe(0);
  await expect(page.getByRole("tab", { name: /Robonix Console/ })).toHaveCount(0);
});

test("Studio negotiates WebRTC video through the Gateway media path", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("robonix.lang", "en");
    window.__peerEvents = [];
    window.RTCPeerConnection = class {
      constructor() { window.__peerEvents.push("created"); this.iceGatheringState = "complete"; }
      addTransceiver() {}
      async createOffer() { return { type: "offer", sdp: "v=0\\r\\noffer" }; }
      async setLocalDescription(value) { this.localDescription = value; }
      async setRemoteDescription(value) { window.__peerEvents.push("answer:" + value.sdp); }
      addEventListener() {}
      removeEventListener() {}
      close() { window.__peerEvents.push("closed"); }
    };
  });
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  let links = [{ id: "camera/front", title: "Front camera", kind: "video",
    media_url: "/api/gateway/v1/media/camera/front/whep" }];
  const offers = [];
  await page.route("**/api/gateway/v1/links", (route) => route.fulfill({ json: { links } }));
  await page.route("**/api/gateway/v1/media/**/whep", async (route) => {
    offers.push(route.request().postData());
    expect(route.request().headers()["content-type"]).toContain("application/sdp");
    return route.fulfill({ status: 201, contentType: "application/sdp", body: "v=0\\r\\nanswer" });
  });
  await page.goto("/#studio");
  const video = page.locator("#studioWebRtcVideo");
  await expect(video).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__peerEvents)).toContain("answer:v=0\\r\\nanswer");
  expect(offers).toEqual(["v=0\\r\\noffer"]);
  links = [{ id: "panel/one", title: "Panel", panel_url: "http://gateway/panels/panel/one/" }];
  await page.route("http://gateway/panels/panel/one/**", (route) => route.fulfill({ contentType: "text/html", body: "panel" }));
  await expect(page.getByRole("tab", { name: /Panel/ })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__peerEvents)).toContain("closed");
  await expect(page.locator("#studioWebRtcVideo")).toHaveCount(0);
});

test("Studio connects a desktop Link through the Gateway WebSocket bridge", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem("robonix.lang", "en");
    window.__rfbEvents = [];
    window.RobonixRFB = class {
      constructor(target, url, options) {
        this.state = { target: target.className, url, options };
        window.__rfbEvents.push(this.state);
        this.events = {};
        window.__rfb = this;
      }
      set scaleViewport(value) { this.state.scaleViewport = value; }
      set resizeSession(value) { this.state.resizeSession = value; }
      addEventListener(name, callback) { this.events[name] = callback; }
      sendCredentials(credentials) {
        this.state.authenticated = credentials.password === "fixture-password";
        this.events[this.state.authenticated ? "connect" : "securityfailure"]();
      }
      disconnect() {
        this.state.disconnected = true;
        this.events.disconnect();
      }
    };
  });
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:7870" } });
  });
  let links = [{ id: "desktop/office", title: "Office", kind: "desktop", panel_url: "http://127.0.0.1:7870/panels/desktop/office/",
    desktop_url: "ws://127.0.0.1:7870/api/v1/desktop/desktop/office/ws" }];
  await page.route("**/api/gateway/v1/links", (route) => route.fulfill({ json: { links } }));
  await page.goto("/#studio");
  await expect(page.getByRole("tab", { name: /Office/ })).toBeVisible();
  await expect(page.locator("#studioVncView")).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.__rfbEvents.length)).toBeGreaterThan(0);
  const rfb = await page.evaluate(() => window.__rfbEvents.at(-1));
  expect(rfb.url).toBe(
    "ws://127.0.0.1:7870/api/v1/desktop/desktop/office/ws",
  );
  expect(rfb.scaleViewport).toBe(true);
  const view = page.locator("#studioVncView");
  const password = view.getByLabel("VNC password");
  await expect(password).toBeHidden();
  await page.evaluate(() => window.__rfb.events.credentialsrequired());
  await expect(password).toBeFocused();
  await password.fill("wrong");
  await view.getByRole("button", { name: "Connect", exact: true }).click();
  await expect(view.getByRole("status")).toHaveText("VNC authentication failed");
  await page.evaluate(() => window.__rfb.events.credentialsrequired());
  await expect(password).toHaveValue("");
  await password.fill("fixture-password");
  await password.press("Enter");
  await expect.poll(() => page.evaluate(() => window.__rfbEvents.at(-1).authenticated)).toBe(true);
  await expect(password).toBeHidden();
  await expect(view.getByRole("status")).toBeEmpty();
  await page.evaluate(() => window.__rfb.disconnect());
  await expect(view.getByRole("status")).toHaveText("Desktop connection closed");
});

test("Studio receives and decodes live H264 frames through Gateway WHEP", async ({ page }) => {
  test.skip(!liveMediaGateway, "set ROBONIX_LIVE_MEDIA_GATEWAY for live WebRTC acceptance");
  await page.addInitScript(() => {
    localStorage.setItem("robonix.lang", "en");
    window.__webrtcOffer = "";
    const original = RTCPeerConnection.prototype.setLocalDescription;
    RTCPeerConnection.prototype.setLocalDescription = async function (description) {
      window.__webrtcOffer = description.sdp;
      return original.call(this, description);
    };
  });
  await page.goto("/#studio");
  const video = page.locator("#studioWebRtcVideo");
  await expect(video).toBeVisible();
  await expect.poll(() => video.evaluate((element) => ({
    width: element.videoWidth,
    height: element.videoHeight,
    time: element.currentTime,
    state: element.readyState,
  })), { timeout: 60_000, message: async () => `offer SDP: ${await page.evaluate(() => window.__webrtcOffer)}` })
    .toMatchObject({ width: 320, height: 240, state: 4 });
  await expect.poll(() => video.evaluate((element) => element.currentTime), { timeout: 15_000 })
    .toBeGreaterThan(1);
  const pixels = await video.evaluate((element) => {
    const canvas = document.createElement("canvas");
    canvas.width = element.videoWidth;
    canvas.height = element.videoHeight;
    const context = canvas.getContext("2d");
    context.drawImage(element, 0, 0);
    return Array.from(context.getImageData(0, 0, canvas.width, canvas.height).data.slice(0, 64));
  });
  expect(new Set(pixels).size).toBeGreaterThan(2);
  const deleted = page.waitForResponse(response => response.request().method() === "DELETE"
    && response.url().includes("/api/gateway/v1/media/"));
  if (page.viewportSize().width <= 1100) await page.locator("#mobileNavToggle").click();
  await page.locator("#navChatBtn").click();
  const cleanup = await deleted;
  expect([200, 204]).toContain(cleanup.status());
  await expect(video).toHaveCount(0);
});


test("Studio route preference switches between proxy and direct", async ({ page }) => {
  const proxy = "http://127.0.0.1:18770/panels/demo/web/";
  const direct = "http://127.0.0.1:18771/";
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://127.0.0.1:18770" } });
  });
  await page.route("**/api/gateway/v1/links", (route) => route.fulfill({ json: { links: [{
    id: "demo/web", title: "Demo", kind: "http", panel_url: proxy, direct_url: direct,
  }] } }));
  await page.route(direct, (route) => route.fulfill({ contentType: "text/html", body: "<main>Direct page</main>" }));
  await page.route(proxy, (route) => route.fulfill({ contentType: "text/html", body: "<main>Proxy page</main>" }));
  await page.goto("/#studio");
  await expect(page.locator("#studioFrame")).toHaveAttribute("src", proxy);
  await page.locator("#studioRouteSettings summary").click();
  await page.setViewportSize({ width: 390, height: 844 });
  const form = page.locator("#studioRouteForm");
  await expect(form).toHaveCSS("position", "fixed");
  await expect(form.getByRole("button")).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('#studioRouteMode option[value="auto"]')).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Direct URL", exact: true })).toHaveAttribute("href", direct);
  await expect(page.locator('#studioRouteForm input[type="url"]')).toHaveCount(0);
  await page.getByLabel("Connection route", { exact: true }).selectOption("direct");
  await page.locator("#studioRouteForm").getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.locator("#studioFrame")).toHaveAttribute("src", direct);
  await page.reload();
  await expect(page.locator("#studioFrame")).toHaveAttribute("src", direct);
  await page.locator("#studioRouteSettings summary").click();
  await page.getByLabel("Connection route", { exact: true }).selectOption("proxy");
  await page.locator("#studioRouteForm").getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.locator("#studioFrame")).toHaveAttribute("src", proxy);
});


test("Studio follows registered direct addresses and ignores an old browser URL override", async ({ page }) => {
  const gateway = "http://127.0.0.1:18770";
  let direct = "http://127.0.0.1:18771/map/";
  await page.addInitScript(({ gateway }) => {
    localStorage.setItem("robonix.lang", "en");
    const key = JSON.stringify([gateway, "demo/web"]);
    localStorage.setItem("robonix.studio.routes.v1", JSON.stringify({ [key]: { mode: "direct", url: "http://obsolete.invalid/" } }));
  }, { gateway });
  await page.route("**/api/defaults", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: gateway } });
  });
  await page.route("**/api/gateway/v1/links", route => route.fulfill({ json: { links: [{
    id: "demo/web", title: "Demo", kind: "http", panel_url: gateway + "/panels/demo/web/", direct_url: direct,
  }] } }));
  await page.route("http://127.0.0.1:18771/map/", route => route.fulfill({ contentType: "text/html", body: "<main>First address</main>" }));
  await page.route("http://127.0.0.1:18772/updated/", route => route.fulfill({ contentType: "text/html", body: "<main>Updated address</main>" }));
  await page.goto("/#studio");
  await expect(page.frameLocator("#studioFrame").locator("main")).toHaveText("First address");
  await page.locator("#studioRouteSettings summary").click();
  await page.getByLabel("Connection route", { exact: true }).selectOption("proxy");
  direct = "http://127.0.0.1:18772/updated/";
  await expect(page.frameLocator("#studioFrame").locator("main")).toHaveText("Updated address");
  await expect(page.getByLabel("Connection route", { exact: true })).toHaveValue("proxy");
  await expect(page.getByRole("link", { name: "Direct URL", exact: true })).toHaveAttribute("href", direct);
});


test("Studio stops Gateway polling when leaving and discovers standalone Console after clearing Gateway", async ({ page }) => {
  const gatewayUrl = "http://gateway.example:7870";
  const directUrl = "http://robot.example:4880/";
  let polls = 0;
  let localScans = 0;
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl, gatewayOverride: false } });
  });
  await page.route("**/api/settings", (route) => route.fulfill({
    json: { ok: true, path: "test.yaml", settings: route.request().method() === "PUT" ? { gatewayUrl: "" } : {} },
  }));
  await page.route("**/api/gateway/v1/links", (route) => {
    polls += 1;
    return route.fulfill({ json: { links: [{ id: "demo/stats", title: "Stats", panel_url: "/test-studio-panel/" }] } });
  });
  await page.route("**/test-studio-panel/", (route) => route.fulfill({ body: "Stats" }));
  await page.route("**/api/studio/services?**", (route) => {
    localScans += 1;
    return route.fulfill({ json: { services: [{
      id: "service_4880", port: 4880, name: "Robonix Console", direct_url: directUrl,
      url: "/api/studio/proxy/robot.example/4880/",
    }] } });
  });

  await page.goto("/#studio");
  await expect(page.frameLocator("#studioFrame").locator("body")).toHaveText("Stats");
  await page.evaluate(() => { location.hash = "settings"; });
  await expect(page.locator("#studioFrame")).toHaveAttribute("src", "about:blank");
  const lastPoll = polls;
  await page.locator("#gatewayUrlSettings").fill("");
  await page.locator("#saveClientSettings").click();
  await expect(page.locator("#settingsStatus")).toHaveText("Saved to test.yaml.");
  await page.evaluate(() => { location.hash = "studio"; });
  await expect(page.getByRole("tab", { name: /Robonix Console/ })).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#studioFrame")).toBeHidden();
  await expect(page.locator("#studioFrame")).toHaveAttribute("src", "about:blank");
  await page.evaluate(() => { window.open = (url) => { window.consolePanelUrl = url; }; });
  await page.locator("#studioOpenHubDirect").click();
  expect(await page.evaluate(() => window.consolePanelUrl)).toBe(directUrl);
  expect(localScans).toBe(1);
  expect(polls).toBe(lastPoll);
});


test("Studio creates a proxy Link from a typed upstream host and port", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://gateway.test:7870" } });
  });
  let links = [];
  let createBody;
  let reject = true;
  await page.route("**/api/gateway/v1/links", async (route) => {
    if (route.request().method() === "POST") {
      createBody = route.request().postDataJSON();
      if (reject) return route.fulfill({ status: 422, json: {
        detail: [{ msg: "Expected an HTTP(S) URL without credentials" }],
      } });
      links = [{ id: "studio-manual/00000000-0000-4000-8000-000000000001",
        title: "Scene", source: "manual", version: "1", enabled: true, status: "available",
        actions: ["edit", "delete"], target_url: "http://127.0.0.1:50107/",
        panel_url: "/api/gateway/v1/open-panel/studio-manual/00000000-0000-4000-8000-000000000001" }];
      return route.fulfill({ status: 201, json: links[0] });
    }
    return route.fulfill({ json: { can_manage: true, deployment_id: "test", links } });
  });
  await page.route("**/api/gateway/v1/open-panel/**", (route) => route.fulfill({ body: "Proxied Scene" }));
  await page.route("**/api/gateway/v1/links/studio-manual/**", (route) => route.fulfill({ status: 204 }));

  await page.goto("/#studio");
  await page.getByRole("button", { name: "Add tool" }).click();
  await page.getByLabel("Title", { exact: true }).fill("Scene");
  await page.locator("#studioLinkMode").selectOption("proxy");
  await page.locator("#studioLinkTarget").fill("127.0.0.1:50107");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.locator("#studioLinksFeedback")).toHaveText("Expected an HTTP(S) URL without credentials");
  reject = false;
  await page.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => createBody).toEqual({ title: "Scene", target_url: "127.0.0.1:50107" });
  await expect(page.getByRole("tab", { name: /Scene/ })).toBeVisible();
  await expect(page.locator("#studioFrame")).toHaveAttribute("src", /open-panel/);
  await expect(page.frameLocator("#studioFrame").locator("body")).toHaveText("Proxied Scene");
});


test("Studio embeds a manual direct Link in the panel like a registered HTTP Link", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://gateway.test:7870" } });
  });
  let links = [];
  await page.route("**/api/gateway/v1/links", route => {
    const origin = new URL(route.request().url()).origin;
    links = [{ id: "studio-manual/direct-page", title: "Manual direct", source: "manual",
      version: "1", enabled: true, status: "available", actions: ["edit", "delete"],
      direct_url: `${origin}/manual-panel/` }];
    return route.fulfill({ json: { can_manage: true, deployment_id: "manual-direct", links } });
  });
  await page.route("**/manual-panel/", route => route.fulfill({
    status: 200, contentType: "text/html", body: "<main>Manual direct panel</main>",
  }));
  await page.goto("/#studio");
  await expect(page.getByRole("tab", { name: /Manual direct/ })).toBeVisible();
  await page.getByRole("tab", { name: /Manual direct/ }).click();
  await expect(page.locator("#studioFrame")).toHaveAttribute("src", /manual-panel\/$/);
  await expect(page.frameLocator("#studioFrame").locator("main")).toHaveText("Manual direct panel");
});

test("Studio keeps a stalled direct connection recoverable across directory polls", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("robonix.lang", "en"));
  await page.route("**/api/defaults", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), gatewayUrl: "http://gateway.test:7870" } });
  });
  const links = ["alpha", "beta"].map(id => ({
    id, title: id, kind: "http", panel_url: "http://proxy.test/" + id, direct_url: "http://direct.test/" + id,
  }));
  let mode = "offline";
  await page.route("**/api/gateway/v1/links", route => route.fulfill(mode === "offline"
    ? { status: 502 } : { json: { links: mode === "empty" ? [] : links } }));
  await page.route("http://proxy.test/**", route => route.fulfill({ body: "Proxy ready" }));
  await page.context().route("http://direct.test/**", route => route.fulfill({ body: "Direct tab" }));
  await page.route("http://direct.test/**", () => {}); // Leave iframe navigation pending.
  await page.goto("/#studio");
  await expect(page.locator("#studioEmptyScanBtn")).toHaveText("Retry connection");
  mode = "empty";
  await page.locator("#studioEmptyScanBtn").click();
  await expect(page.locator("#studioEmptyScanBtn")).toHaveText("Refresh directory");
  mode = "online";
  await page.locator("#studioEmptyScanBtn").click();
  for (const link of links) {
    await page.getByRole("tab", { name: link.title }).click();
    await page.locator("#studioRouteSettings summary").click();
    await page.locator("#studioRouteMode").selectOption("direct");
    await page.locator("#studioRouteForm button").click();
    await expect(page.locator("#studioLinkSwitchProxy")).toBeVisible({ timeout: 13000 });
    await page.waitForResponse("**/api/gateway/v1/links");
    await expect(page.locator("#studioLinkNoticeOpen")).toHaveAttribute("href", link.direct_url);
    const popup = page.waitForEvent("popup");
    await page.locator("#studioLinkNoticeOpen").click();
    const tab = await popup;
    await expect(tab.locator("body")).toHaveText("Direct tab");
    await tab.close();
    await page.locator("#studioLinkSwitchProxy").click();
    await expect(page.locator("#studioFrame")).toHaveAttribute("src", link.panel_url);
    await expect(page.locator("#studioLinkNotice")).toBeHidden();
  }
});
