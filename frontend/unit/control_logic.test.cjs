const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

function loadControlContext() {
  const context = vm.createContext({
    state: { activePage: "control", settings: { gatewayUrl: "http://gateway" } },
    t: (k) => k,
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { getElementById: () => null, hidden: false, addEventListener: () => {} },
    window: { addEventListener: () => {} },
    Math,
    Number,
    Set,
    Map,
    Array,
    JSON,
    String,
    Boolean,
  });
  for (const file of ["catalog_selection.js", "gateway.js"]) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, "../../src/robonix_client/static", file), "utf8"), context);
  }
  const code = fs.readFileSync(path.resolve(__dirname, "../../src/robonix_client/static/control.js"), "utf8");
  vm.runInContext(
    code + "\nglobalThis.api = { controlEffectiveLimits, controlJoystickVectorFromKeys, controlJoystickVectorFromPointer, controlJoystickMoveDirection, controlClassifySources, gatewayParseGnssSample, controlCurrentVector, gatewayControl, selectControllers, selectMapLayers, selectStatusSources, controlRefreshAllSubscriptions, armGatewayDrive, stopGatewayDrive, gatewayDrivePress, gatewayDriveRelease };",
    context,
  );
  return context.api;
}

test("joystick pointer math enforces deadzone, circular clamp, and ROS sign convention", () => {
  const api = loadControlContext();
  // Inside 12% deadzone => 0 velocity
  const inside = api.controlJoystickVectorFromPointer(3, -3, 50, 0.12);
  assert.equal(inside.linear, 0);
  assert.equal(inside.angular, 0);

  // Full forward (up: dy = -50)
  const forward = api.controlJoystickVectorFromPointer(0, -50, 50, 0.12);
  assert.equal(forward.linear, 1);
  assert.equal(forward.angular, 0);
  assert.ok(forward.activeDirs.includes("forward"));

  // Full turn right (dx = +50 -> negative angular_z in ROS)
  const right = api.controlJoystickVectorFromPointer(50, 0, 50, 0.12);
  assert.equal(right.linear, 0);
  assert.equal(right.angular, -1);
  assert.ok(right.activeDirs.includes("right"));

  // Dragging far outside ring clamps visual radius to 1
  const clamped = api.controlJoystickVectorFromPointer(0, -150, 50, 0.12);
  assert.equal(clamped.linear, 1);
  assert.equal(clamped.visualY, -1);

  const smallDrag = api.controlJoystickVectorFromPointer(0, -25, 50, 0.12);
  assert.ok(smallDrag.linear > 0);
  assert.ok(smallDrag.linear < 0.25, "small drags should have a softer response");
});

test("joystick keyboard vector keeps full axis commands and clamps thumb inside unit circle", () => {
  const api = loadControlContext();
  const diag = api.controlJoystickVectorFromKeys(new Set(["forward", "left"]));
  assert.equal(diag.linear, 1);
  assert.equal(diag.angular, 1);
  assert.ok(Math.hypot(diag.visualX, diag.visualY) <= 1.0001);
  assert.ok(diag.visualX < 0 && diag.visualY < 0);

  const cancelled = api.controlJoystickVectorFromKeys(new Set(["forward", "back"]));
  assert.equal(cancelled.linear, 0);
  assert.equal(cancelled.angular, 0);
});

test("move-mode joystick direction threshold selects dominant cardinal step", () => {
  const api = loadControlContext();
  assert.equal(api.controlJoystickMoveDirection(0.2, 0.1), null);
  assert.equal(api.controlJoystickMoveDirection(0.7, 0.3), "forward");
  assert.equal(api.controlJoystickMoveDirection(-0.8, 0.2), "back");
  assert.equal(api.controlJoystickMoveDirection(0.2, 0.6), "left");
  assert.equal(api.controlJoystickMoveDirection(-0.2, -0.7), "right");
});

test("source classifier picks primary camera and separates other cameras, lidar, and gnss", () => {
  const api = loadControlContext();
  const sources = [
    { id: "depth1", kind: "depth", status: "ready", title: "Depth" },
    { id: "front", kind: "rgb", status: "ready", title: "Front Cam" },
    { id: "rear", kind: "rgb", status: "ready", title: "Rear Cam" },
    { id: "lidar", kind: "scan2d", status: "ready", title: "2D LiDAR" },
    { id: "cloud", kind: "pointcloud", status: "ready", title: "3D LiDAR" },
    { id: "gps", kind: "fields", status: "ready", title: "NavSat Fix", contract_id: "robonix/primitive/gnss/fix", message_fields: [{ name: "latitude" }, { name: "longitude" }] },
    { id: "imu", kind: "imu", status: "ready", title: "IMU" },
  ];

  const def = api.controlClassifySources(sources, null);
  assert.equal(def.mainSource.id, "front");
  assert.deepEqual(Array.from(def.auxiliary.map((s) => s.id)), ["depth1", "rear", "lidar", "cloud", "gps", "imu"]);

  const swapped = api.controlClassifySources(sources, "lidar");
  assert.equal(swapped.mainSource.id, "lidar");
  assert.ok(swapped.auxiliary.some((s) => s.id === "front"));
  assert.ok(!swapped.auxiliary.some((s) => s.id === "lidar"));
});

test("GNSS sample parser handles NavSatFix covariance and fields wrapper", () => {
  const api = loadControlContext();
  const navsat = api.gatewayParseGnssSample({
    latitude: 31.2304,
    longitude: 121.4737,
    altitude: 15.2,
    status: { status: 2 },
    position_covariance_type: 2,
    position_covariance: [0.0004, 0, 0, 0, 0.0004, 0, 0, 0, 0.001],
  });
  assert.equal(navsat.valid, true);
  assert.equal(navsat.fixLabel, "GBAS Fix");
  assert.ok(Math.abs(navsat.accuracy - Math.sqrt(0.0008)) < 1e-6);

  const fields = api.gatewayParseGnssSample({
    fields: { lat: 30.1, lon: 120.2, satellites: 14, hdop: 0.9, fix_type: "3D Fix" },
  });
  assert.equal(fields.valid, true);
  assert.equal(fields.sats, 14);
  assert.equal(fields.fixLabel, "3D Fix");
  assert.equal(fields.hdop, 0.9);
  assert.equal(fields.accuracy, null);

  const flat = { fields: { latitude: 0, longitude: 0, "status.status": 2,
    "header.stamp.sec": 20, "header.stamp.nanosec": 30,
    position_covariance_type: 1, "position_covariance[0]": 0.25, "position_covariance[4]": 0.75 } };
  const status = { state: 7, satellites: 65535, hdop: 0.8, fix_stamp_valid: true,
    "fix_stamp.sec": 20, "fix_stamp.nanosec": 30 };
  const receiver = api.gatewayParseGnssSample(flat, status);
  assert.equal(receiver.valid, true);
  assert.equal(receiver.fixLabel, "RTK Float");
  assert.equal(receiver.accuracy, 1);
  assert.equal(receiver.accuracyApproximate, true);
  assert.equal(receiver.sats, null);
  assert.equal(receiver.hdop, 0.8);
  assert.equal(api.gatewayParseGnssSample(flat, { ...status, "fix_stamp.nanosec": 31 }).fixLabel, "GBAS Fix");
  assert.equal(api.gatewayParseGnssSample({ fields: { latitude: null, longitude: null, "status.status": -1,
    "header.stamp.sec": 21, "header.stamp.nanosec": 0 } }, status).fixLabel, "No Fix");
  assert.equal(api.gatewayParseGnssSample(null, status).fixLabel, "RTK Float");
  const noFix = api.gatewayParseGnssSample({ fields: { latitude: 0, longitude: 0, "status.status": -1 } });
  assert.equal(noFix.valid, false);
  assert.equal(noFix.lat, null);
  assert.equal(noFix.fixLabel, "No Fix");
  assert.equal(api.gatewayParseGnssSample({ latitude: 0, longitude: 0 }).fixLabel, "Solution quality unknown");
});

test("speed presets remain ordered at Go2, TIAGo and low controller ceilings", () => {
  const api = loadControlContext();
  for (const max of [.01, .25, .8, 10]) {
    const controller = { limits: { linear_x_max_mps: max, linear_y_max_mps: 0, angular_z_max_rad_s: max*2 } };
    const presets = ["safe", "medium", "fast"].map(p => api.controlEffectiveLimits(controller,p));
    assert.ok(presets[0].linear < presets[1].linear);
    assert.ok(presets[1].linear < presets[2].linear);
    assert.equal(presets[2].linear, max);
    assert.equal(presets[0].angular, Math.min(.5, max*2*.3));
    assert.equal(api.controlEffectiveLimits(controller, "custom").linear, presets[0].linear);
  }
  api.gatewayControl.prefs.customSpeeds.base = { linear: .4, lateral: 0, angular: .7 };
  const custom = api.controlEffectiveLimits({
    id: "base", limits: { linear_x_max_mps: .25, linear_y_max_mps: 0, angular_z_max_rad_s: .5 },
  }, "custom");
  assert.equal(custom.linear, .25);
  assert.equal(custom.angular, .5);
});


test("dual joystick translation and heading are independent and lateral motion requires capability", () => {
  const api = loadControlContext();
  api.gatewayControl.prefs.joystickMode = "dual";
  const drive = { keys: new Map(), controller: { control_mode: "twist", limits: { linear_y_max_mps: .2 } },
    dualPointers: { move: { vector: { linear: .6, angular: -.4 } }, turn: null } };
  let vec = api.controlCurrentVector(drive);
  assert.equal(vec.linear, .6);
  assert.equal(vec.lateral, -.4);
  assert.equal(vec.angular, 0);
  drive.dualPointers.turn = { vector: { angular: .8 } };
  vec = api.controlCurrentVector(drive);
  assert.equal(vec.lateral, -.4);
  assert.equal(vec.angular, .8);
  drive.controller.limits.linear_y_max_mps = 0;
  vec = api.controlCurrentVector(drive);
  assert.equal(vec.lateral, 0);
  assert.equal(vec.angular, .8);
});

test("stored camera wins after rediscovery even while idle", () => {
  const api = loadControlContext();
  const front = {id: "front", kind: "rgb", status: "idle"};
  const wrist = {id: "wrist", kind: "rgb", status: "ready"};
  for (const sources of [[front, wrist], [wrist, front]]) {
    assert.equal(api.controlClassifySources(sources, "front").mainSource.id, "front");
  }
  assert.equal(api.controlClassifySources([wrist], "front").mainSource.id, "wrist");
});

test("map preference overrides automatic grid selection and survives an unavailable source", () => {
  const { selectMapLayers } = loadControlContext();
  const map = {id: "map", kind: "occupancy_grid", contract_id: "robonix/service/map/occupancy_grid"};
  const cost = {id: "cost", kind: "occupancy_grid", contract_id: "robonix/service/navigation/costmap"};
  const prefs = {occupancy_grid: "cost"};
  assert.equal(selectMapLayers([cost, map]).chosen.occupancy_grid.id, "map");
  assert.equal(selectMapLayers([map, {...cost, status: "unavailable"}], prefs).chosen.occupancy_grid.id, "map");
  assert.equal(selectMapLayers([map, cost], prefs).chosen.occupancy_grid.id, "cost");
});

test("an armed selection is lost when the same controller registers again", () => {
  const { selectControllers } = loadControlContext();
  const old = {id: "base", registration_id: "old", command_path: "/api/v1/controllers/base/command", status: "ready",
    limits: { linear_x_max_mps: 0.3, linear_y_max_mps: 0, angular_z_max_rad_s: 0.6 }};
  const current = {...old, registration_id: "new"};
  const selection = selectControllers({ discovery_ok: true, controllers: [current] }, "base", old);
  assert.equal(selection.controller, current);
  assert.equal(selection.lostArmed, true);
});

test("controller selection keeps incomplete limits locked", () => {
  const { selectControllers } = loadControlContext();
  const twist = { id: "base", status: "ready", command_path: "/api/v1/controllers/base/command",
    limits: { linear_x_max_mps: 0.3, angular_z_max_rad_s: 0.6 } };
  const move = { id: "step", status: "ready", control_mode: "move", command_path: "/api/v1/controllers/step/move",
    steps: { forward_m: 0.1 } };
  const selection = selectControllers({
    discovery_ok: true, deployment_id: "fixture-deployment", controllers: [twist, move],
  });
  assert.equal(selection.controller, null);
  assert.equal(selection.locked.length, 2);
});

test("hiding a subscribed IMU closes its socket while it remains in the catalog", () => {
  const {gatewayControl, controlRefreshAllSubscriptions} = loadControlContext();
  let closed = false;
  gatewayControl.request = {};
  gatewayControl.catalog = {sources: [{id: "imu", kind: "imu"}]};
  gatewayControl.prefs.hiddenSensors = ["imu"];
  gatewayControl.sensorViews.set("imu", {view: {generation: 0, ws: {close() { closed = true; }}}});
  controlRefreshAllSubscriptions();
  assert.equal(closed, true);
  assert.equal(gatewayControl.sensorViews.size, 0);
});

test("selectStatusSources retains all grippers and IMUs", () => {
  const { selectStatusSources } = loadControlContext();
  const sources = [
    { id: "grip_l", kind: "fields", contract_id: "robonix/primitive/gripper/state", status: "ready" },
    { id: "grip_r", kind: "fields", contract_id: "robonix/primitive/gripper/state", status: "ready" },
    { id: "imu_chassis", kind: "imu", status: "ready" },
    { id: "imu_lidar", kind: "imu", status: "ready" },
  ];
  const res = selectStatusSources(sources);
  assert.deepEqual(Array.from(res.grippers, (s) => s.id), ["grip_l", "grip_r"]);
  assert.deepEqual(Array.from(res.imus, (s) => s.id), ["imu_chassis", "imu_lidar"]);
});

test("heading stick turns to a relative bearing and loses rotation if feedback expires", () => {
  const api = loadControlContext();
  api.gatewayControl.prefs.joystickMode = "dual";
  const sub = {source:{kind:"odometry",provider_id:"base",status:"ready"}, receivedAt:Date.now(),
    sample:{frame_id:"odom", child_frame_id:"base_link",orientation:{x:0,y:0,z:0,w:1}}};
  api.gatewayControl.sensorViews.set("odom",sub);
  const turn = {anchor:{sub,frame:"odom",child:"base_link",yaw:0},vector:{linear:0,angular:-1}};
  const drive = {controller:{provider_id:"base",control_mode:"twist",limits:{linear_y_max_mps:.2}},
    keys:new Map(),dualPointers:{turn,move:{vector:{linear:.5,angular:.3}}}};
  assert.equal(api.controlCurrentVector(drive).angular,-1);
  sub.sample.orientation = {x:0,y:0,z:-Math.SQRT1_2,w:Math.SQRT1_2};
  assert.equal(api.controlCurrentVector(drive).angular,0);
  turn.vector = {linear:-1,angular:0};
  assert.ok(api.controlCurrentVector(drive).angular < -.99);
  sub.receivedAt = 0;
  const v = api.controlCurrentVector(drive);
  assert.equal(v.angular,0);
  assert.equal(v.linear,.5);
  assert.equal(v.lateral,.3);
  sub.receivedAt=Date.now();
  assert.equal(api.controlCurrentVector(drive).angular,0);
  const freshTurn = { ...turn, headingLost: false };
  drive.dualPointers.turn = freshTurn;
  sub.source.sample_age_s = 8;
  assert.equal(api.controlCurrentVector(drive).angular, 0);
  assert.equal(freshTurn.headingLost, true);
});

test("drive teleoperation uses command_ws_path WebSocket and falls back to HTTP when handshake fails", async () => {
  const nodes = new Map();
  for (const id of ["gatewayDrive", "gatewayDriveHelp", "gatewayDriveStatus", "gatewayStop", "gatewayControl", "controlJoystick", "controlJoystickThumb", "controlTurnJoystick", "controlTurnJoystickThumb"]) {
    nodes.set(id, {
      id,
      hidden: false,
      disabled: false,
      textContent: "",
      dataset: {},
      style: {},
      classList: { toggle() {} },
      setAttribute() {},
      addEventListener() {},
      querySelector() { return null; },
      querySelectorAll() { return []; },
      focus() {},
    });
  }
  const sockets = [];
  const fetches = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(msg) { this.sent.push(JSON.parse(msg)); }
    close() { this.closed = true; this.readyState = 3; }
  }
  FakeWS.OPEN = 1;

  const context = vm.createContext({
    state: { activePage: "cockpit", workspaceMode: "control", settings: { gatewayUrl: "http://gateway" } },
    t: (k) => k,
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { getElementById: (id) => nodes.get(id) || null, hidden: false, addEventListener: () => {} },
    window: { addEventListener: () => {}, innerWidth: 1280 },
    location: { protocol: "http:", host: "client:7860" },
    getSessionId: () => "sess-1",
    WebSocket: FakeWS,
    fetch: (url, init) => {
      fetches.push({ url, body: JSON.parse(init.body) });
      return Promise.resolve({ ok: true, json: async () => ({}) });
    },
    setInterval,
    clearInterval,
    setTimeout,
    clearTimeout,
    Math, Number, Set, Map, Array, JSON, String, Boolean,
  });
  for (const file of ["catalog_selection.js", "gateway.js"]) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, "../../src/robonix_client/static", file), "utf8"), context);
  }
  vm.runInContext(
    fs.readFileSync(path.resolve(__dirname, "../../src/robonix_client/static/control.js"), "utf8") +
      "\nglobalThis.api = { gatewayControl, armGatewayDrive, stopGatewayDrive, gatewayDrivePress };",
    context,
  );
  const api = context.api;
  api.gatewayControl.controller = {
    id: "base",
    control_mode: "twist",
    command_path: "/api/v1/controllers/base/command",
    command_ws_path: "/api/v1/controllers/base/ws",
    control_target: "tok-1",
    limits: { linear_x_max_mps: 0.5, linear_y_max_mps: 0, angular_z_max_rad_s: 1.0 },
  };
  const drive = api.armGatewayDrive();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, "ws://client:7860/api/gateway/v1/controllers/base/ws");

  sockets[0].readyState = 1;
  sockets[0].onopen();
  assert.deepEqual(sockets[0].sent[0], { type: "arm", control_id: "sess-1", control_target: "tok-1" });

  api.gatewayDrivePress(drive, "KeyW", "forward");
  assert.equal(fetches.length, 0);
  assert.deepEqual(sockets[0].sent[1], { linear_x: 0.15, angular_z: 0 });

  // Mid-drive WebSocket drop falls back seamlessly to HTTP POST without stopping.
  sockets[0].onclose();
  assert.ok(api.gatewayControl.drive);
  assert.equal(fetches.length, 1);
  assert.deepEqual(fetches[0].body, { linear_x: 0.15, angular_z: 0 });

  api.stopGatewayDrive();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(fetches[fetches.length - 1].body, { linear_x: 0, angular_z: 0 });
});

test("gatewayMux multiplexes camera blobs, binary aligned buffers, JSON samples, and falls back to HTTP", async () => {
  const sockets = [];
  const fetches = [];
  const createdUrls = [];
  const revokedUrls = [];

  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.binaryType = "";
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(msg) { this.sent.push(JSON.parse(msg)); }
    close() { this.closed = true; this.readyState = 3; }
  }
  FakeWS.OPEN = 1;

  class FakeURL extends URL {
    static createObjectURL(blob) {
      const id = `blob:test/${createdUrls.length + 1}`;
      createdUrls.push({ id, blob });
      return id;
    }
    static revokeObjectURL(url) {
      revokedUrls.push(url);
    }
  }

  class FakeBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts?.type || "";
    }
  }

  const context = vm.createContext({
    state: { activePage: "cockpit", workspaceMode: "control", settings: { gatewayUrl: "http://gateway" } },
    t: (k) => k,
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { getElementById: () => null, hidden: false, addEventListener: () => {} },
    window: { addEventListener: () => {} },
    location: { protocol: "http:", host: "client:7860", origin: "http://client:7860" },
    WebSocket: FakeWS,
    URL: FakeURL,
    URLSearchParams,
    Blob: FakeBlob,
    TextDecoder,
    DataView,
    Uint8Array,
    Float32Array,
    fetch: (url) => {
      fetches.push(url);
      return Promise.resolve({
        ok: true, status: 200, headers: { get: () => "" },
        json: async () => ({ pose: true }),
      });
    },
    setTimeout,
    clearTimeout,
    Math, Number, Set, Map, Array, JSON, String, Boolean,
  });

  for (const file of ["catalog_selection.js", "gateway.js"]) {
    vm.runInContext(fs.readFileSync(path.resolve(__dirname, "../../src/robonix_client/static", file), "utf8"), context);
  }
  vm.runInContext(
    "globalThis.api = { gatewayConfigureMux, gatewayOpenView, gatewayRefreshView, gatewayCloseView, gatewayUpdateCamera, gatewayDetachCamera, gatewayDecodeScan, gatewayMux };",
    context,
  );
  const api = context.api;

  api.gatewayConfigureMux({ sources_ws_path: "/api/v1/sources/ws" });

  // Subscribe camera + scan2d + odometry through the single multiplexed WebSocket.
  const img = {
    isConnected: true, hidden: true, naturalWidth: 640, dataset: {}, attrs: new Map(),
    set src(v) { this.attrs.set("src", v); },
    get src() { return this.attrs.get("src") || ""; },
    getAttribute(k) { return this.attrs.get(k) ?? null; },
    removeAttribute(k) { this.attrs.delete(k); },
  };
  const camSource = {
    id: "cam", kind: "rgb", status: "ready", title: "RGB",
    render_query: "?fps=15&quality=80",
    stream_path: "/api/v1/sources/cam/stream?fps=15&quality=80",
    snapshot_path: "/api/v1/sources/cam/snapshot?fps=15&quality=80",
  };
  const camRes = api.gatewayUpdateCamera(img, camSource);
  assert.equal(camRes.stream, true);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].url, "ws://client:7860/api/gateway/v1/sources/ws");
  assert.equal(sockets[0].binaryType, "arraybuffer");

  const scanEvents = [];
  const odomEvents = [];
  const scanView = api.gatewayOpenView(
    { id: "scan", kind: "scan2d", status: "ready", binary_path: "/api/v1/sources/scan/binary", snapshot_path: "/api/v1/sources/scan/snapshot" },
    { onBinary(layout, buffer) { scanEvents.push({ layout, decoded: api.gatewayDecodeScan(layout, buffer) }); } },
  );
  const odomView = api.gatewayOpenView(
    { id: "odom", kind: "odometry", status: "ready", ws_path: "/api/v1/sources/odom/ws", snapshot_path: "/api/v1/sources/odom/snapshot" },
    { onSample(sample) { odomEvents.push(sample); } },
  );
  assert.equal(sockets.length, 1);

  sockets[0].readyState = 1;
  sockets[0].onopen();
  assert.equal(sockets[0].sent.filter((m) => m.op === "subscribe").length, 3);

  // Helper to pack [4B len][JSON hdr][payload].
  const packFrame = (hdrObj, payloadBytes) => {
    const hdrBytes = new TextEncoder().encode(JSON.stringify(hdrObj));
    const buf = new ArrayBuffer(4 + hdrBytes.length + payloadBytes.length);
    new DataView(buf).setUint32(0, hdrBytes.length, false);
    new Uint8Array(buf, 4, hdrBytes.length).set(hdrBytes);
    new Uint8Array(buf, 4 + hdrBytes.length).set(payloadBytes);
    return buf;
  };

  // Deliver JPEG frame -> renders blob URL + sends ACK + revokes prior blob URL on next onload.
  sockets[0].onmessage({ data: packFrame({ id: "cam", seq: 1, kind: "rgb", mime: "image/jpeg" }, new Uint8Array([0xff, 0xd8])) });
  assert.equal(img.src, "blob:test/1");
  assert.equal(img.dataset.mode, "ws-mux");
  assert.equal(img.hidden, false);
  img.onload();
  assert.deepEqual(sockets[0].sent.filter((m) => m.op === "ack"), [{ op: "ack", id: "cam", seq: 1 }]);

  sockets[0].onmessage({ data: packFrame({ id: "cam", seq: 2, kind: "rgb", mime: "image/jpeg" }, new Uint8Array([0xff, 0xd8, 0xff])) });
  assert.equal(img.src, "blob:test/2");
  img.onload();
  assert.deepEqual(revokedUrls, ["blob:test/1"]);

  // Deliver binary LaserScan (odd JSON header length to test 4-byte alignment slice).
  const ranges = new Float32Array([1.5, 2.5]);
  sockets[0].onmessage({
    data: packFrame(
      { id: "scan", seq: 7, kind: "scan2d", mime: "application/octet-stream", layout: { ranges_count: 2, has_intensities: false, angle_min: 0, angle_increment: 0.5, range_min: 0.1, range_max: 10 } },
      new Uint8Array(ranges.buffer),
    ),
  });
  assert.equal(scanEvents.length, 1);
  assert.deepEqual(Array.from(scanEvents[0].decoded.ranges), [1.5, 2.5]);

  // Deliver JSON odometry sample.
  sockets[0].onmessage({ data: JSON.stringify({ op: "sample", id: "odom", seq: 3, kind: "odometry", data: { position: { x: 2 } } }) });
  assert.deepEqual(odomEvents, [{ position: { x: 2 } }]);

  // Refresh views while mux is connected skips HTTP polling.
  await api.gatewayRefreshView(scanView, scanView.source, { aborted: false });
  await api.gatewayRefreshView(odomView, odomView.source, { aborted: false });
  assert.equal(fetches.length, 0);

  // Handshake failure when closed without opening falls back immediately to HTTP.
  api.gatewayDetachCamera(img);
  assert.ok(revokedUrls.includes("blob:test/2"));
  api.gatewayCloseView(scanView);
  sockets[0].readyState = 3;
  api.gatewayMux.connected = false;
  sockets[0].onclose();
  assert.equal(api.gatewayMux.failed, true);

  // Stop reconnect timer & check HTTP fallback works.
  await api.gatewayRefreshView(odomView, odomView.source, { aborted: false });
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0], "/api/gateway/v1/sources/odom/snapshot");
  api.gatewayCloseView(odomView);
});
