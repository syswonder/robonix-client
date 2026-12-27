const test = require("node:test");
const assert = require("node:assert/strict");

const local = {
  mode: "git", version: "1.0", branch: "main", upstream: "origin/main",
  currentSha: "first", status: "idle", canApply: false, officialMain: true,
};
const preview = {
  ...local, status: "update_available", canApply: true, targetSha: "second",
  behindCount: 1, restartRequired: true, depsChanged: true,
};

async function openPage(t, storage, replies) {
  const elements = {};
  const requests = [];
  const timers = [];
  global.window = { location: { search: "", hash: "" } };
  global.document = {
    getElementById(id) {
      return elements[id] ??= {
        dataset: {}, replaceChildren() {},
        addEventListener(event, listener) { this[event] = listener; },
      };
    },
  };
  global.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  global.fetch = async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => replies.shift() };
  };
  const { bindUpdateControls } = await import("../src/client/core/update.js?" + t.name);
  t.mock.method(global, "setTimeout", fn => timers.push(fn));
  bindUpdateControls();
  await new Promise(setImmediate);
  timers.shift()();
  await new Promise(setImmediate);
  return { elements, requests };
}

test("apply uses the preview and rechecking shows new commits without losing restart advice", async t => {
  const { elements, requests } = await openPage(t, new Map(), [
    local, preview,
    { updated: true, after: "second", restartRequired: true, depsChanged: true, commandHint: "install" },
    { ...preview, currentSha: "second", targetSha: "third", behindCount: 2, depsChanged: false, restartRequired: false },
  ]);
  assert.match(elements.updateStatusText.textContent, /Reinstall dependencies/);
  await elements.updateApplyBtn.click();
  assert.equal(requests[2].url, "/api/update/apply");
  assert.deepEqual(JSON.parse(requests[2].options.body), { expectedHead: "first", targetSha: "second" });
  assert.equal(elements.updateApplyBtn.hidden, true);
  assert.equal(elements.brandUpdateBadge.hidden, true);
  await elements.updateCheckBtn.click();
  assert.match(elements.updateStatusText.textContent, /2 new commit/);
  assert.match(elements.updateStatusText.textContent, /previous update/);
  assert.equal(elements.updateCommandCode.textContent, "install");
  assert.equal(elements.updateApplyBtn.hidden, false);
  assert.equal(elements.brandUpdateBadge.hidden, false);
});

test("a recent check retains the badge but only a fresh check enables apply", async t => {
  const storage = new Map([["robonix.client.updateCheck", JSON.stringify({
    identity: JSON.stringify(["git", "1.0", "first", "main", "origin/main"]),
    time: Date.now(), available: true,
  })]]);
  const { elements, requests } = await openPage(t, storage, [{ ...local }, preview]);
  assert.equal(requests.length, 1);
  assert.equal(elements.brandUpdateBadge.hidden, false);
  assert.equal(elements.updateApplyBtn.hidden, true);
  await elements.updateCheckBtn.click();
  assert.equal(requests[1].url, "/api/update/status?check=1");
  assert.equal(elements.updateApplyBtn.hidden, false);
});
