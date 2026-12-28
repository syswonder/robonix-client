const test = require("node:test");
const assert = require("node:assert/strict");
const esbuild = require("esbuild");
const path = require("node:path");

function createStorageMock() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
    _map: map,
  };
}

function loadStorageModule() {
  const entry = path.resolve(__dirname, "../src/client/chat/storage.js");
  const result = esbuild.buildSync({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    target: "node20",
  });
  const code = result.outputFiles[0].text;
  const localStorage = createStorageMock();
  const sessionStorage = createStorageMock();
  const sandboxGlobal = {
    localStorage,
    sessionStorage,
    window: {
      dispatchEvent: () => {},
      requestAnimationFrame: () => 0,
      setTimeout: () => 0,
      clearTimeout: () => {},
    },
    document: {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type;
        this.detail = init?.detail;
      }
    },
    crypto: require("node:crypto").webcrypto,
    console,
  };
  const mod = { exports: {} };
  const fn = new Function(
    "exports",
    "require",
    "module",
    "localStorage",
    "sessionStorage",
    "window",
    "document",
    "CustomEvent",
    "crypto",
    "console",
    code,
  );
  fn(
    mod.exports,
    require,
    mod,
    sandboxGlobal.localStorage,
    sandboxGlobal.sessionStorage,
    sandboxGlobal.window,
    sandboxGlobal.document,
    sandboxGlobal.CustomEvent,
    sandboxGlobal.crypto,
    sandboxGlobal.console,
  );
  return { mod: mod.exports, localStorage, sessionStorage };
}

function sampleChat(id, title, text) {
  return {
    id,
    title,
    customTitle: false,
    updatedAt: Date.now(),
    messages: [{ id: `${id}-m1`, role: "user", text, meta: "" }],
    timeline: [],
    plan: null,
    planRecords: [],
    batches: [],
    nodeStates: {},
  };
}

test("Keystone OFF preserves legacy unscoped storage while Keystone ON strictly isolates users", () => {
  const { mod, localStorage, sessionStorage } = loadStorageModule();
  const stateMod = (() => {
    const entry = path.resolve(__dirname, "../src/client/core/state.js");
    // Re-read keys via exported functions on storage module.
    return mod;
  })();

  const anonAccount = { keystoneEnabled: false, authenticated: false, user: null, atlasEndpoint: "127.0.0.1:50051" };
  const lockedAccount = { keystoneEnabled: true, authenticated: false, user: null, atlasEndpoint: "127.0.0.1:50051" };
  const aliceAccount = {
    keystoneEnabled: true,
    authenticated: true,
    user: { userId: "user_alice", username: "alice" },
    atlasEndpoint: "127.0.0.1:50051",
  };
  const bobAccount = {
    keystoneEnabled: true,
    authenticated: true,
    user: { userId: "user_bob", username: "bob" },
    atlasEndpoint: "127.0.0.1:50051",
  };

  assert.equal(stateMod.storageScopeForAccount(anonAccount), "");
  assert.equal(stateMod.storageScopeForAccount(lockedAccount), null);
  assert.match(stateMod.storageScopeForAccount(aliceAccount), /^u:/);
  assert.notEqual(
    stateMod.storageScopeForAccount(aliceAccount),
    stateMod.storageScopeForAccount(bobAccount),
  );

  // Write an unscoped (Keystone OFF) conversation directly via keys
  const anonKeys = stateMod.conversationStorageKeys(anonAccount);
  localStorage.setItem(anonKeys.itemPrefix + "c-anon", JSON.stringify(sampleChat("c-anon", "Anon chat", "hello anon")));
  localStorage.setItem(anonKeys.indexKey, JSON.stringify(["c-anon"]));

  // Write Alice's conversation
  const aliceKeys = stateMod.conversationStorageKeys(aliceAccount);
  localStorage.setItem(aliceKeys.itemPrefix + "c-alice", JSON.stringify(sampleChat("c-alice", "Alice chat", "alice secret")));
  localStorage.setItem(aliceKeys.indexKey, JSON.stringify(["c-alice"]));

  // Write Bob's conversation
  const bobKeys = stateMod.conversationStorageKeys(bobAccount);
  localStorage.setItem(bobKeys.itemPrefix + "c-bob", JSON.stringify(sampleChat("c-bob", "Bob chat", "bob secret")));
  localStorage.setItem(bobKeys.indexKey, JSON.stringify(["c-bob"]));

  // Locked (logged out with Keystone ON) sees NOTHING
  assert.deepEqual(stateMod.loadConversations(lockedAccount), []);

  // Alice sees ONLY Alice's chat (never Bob's or anon's)
  const aliceLoaded = stateMod.loadConversations(aliceAccount);
  assert.equal(aliceLoaded.length, 1);
  assert.equal(aliceLoaded[0].id, "c-alice");
  assert.equal(aliceLoaded[0].messages[0].text, "alice secret");

  // Bob sees ONLY Bob's chat (never Alice's or anon's)
  const bobLoaded = stateMod.loadConversations(bobAccount);
  assert.equal(bobLoaded.length, 1);
  assert.equal(bobLoaded[0].id, "c-bob");
  assert.equal(bobLoaded[0].messages[0].text, "bob secret");

  // Keystone OFF sees ONLY anon chat (never Alice's or Bob's)
  const anonLoaded = stateMod.loadConversations(anonAccount);
  assert.equal(anonLoaded.length, 1);
  assert.equal(anonLoaded[0].id, "c-anon");

  // Last session IDs are independently tracked per user
  localStorage.setItem(aliceKeys.lastSessionKey, "legacy-alice");
  localStorage.setItem(bobKeys.lastSessionKey, "legacy-bob");
  stateMod.rememberLastSession("c-alice", aliceAccount);
  stateMod.rememberLastSession("c-bob", bobAccount);
  stateMod.rememberLastSession("c-locked", lockedAccount);
  assert.equal(sessionStorage.getItem(aliceKeys.lastSessionKey), "c-alice");
  assert.equal(sessionStorage.getItem(bobKeys.lastSessionKey), "c-bob");
  assert.equal(localStorage.getItem(aliceKeys.lastSessionKey), null);
  assert.equal(localStorage.getItem(bobKeys.lastSessionKey), null);
});
