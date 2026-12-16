const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

test("joint limits exclude malformed, nonfinite and reversed ranges without inventing zeroes", async () => {
  const context = vm.createContext({
    window: { matchMedia: () => ({ addEventListener() {} }), addEventListener() {} },
    document: { addEventListener() {} },
    gatewayById: () => ({ addEventListener() {} }),
    fetch: async () => ({ ok: true, json: async () => ({
      limits: { valid: [-1, 2], zero: [0, 0], missing: [null, 2], strings: ["0", "1"],
        short: [1], reversed: [2, 1], nonfinite: [0, Infinity] },
    }) }),
  });
  const code = fs.readFileSync(path.resolve(__dirname, "../../src/robonix_client/static/perception.js"), "utf8");
  vm.runInContext(code + "\nglobalThis.readLimits = perceptionJointLimits;", context);
  const result = await context.readLimits();
  assert.deepEqual(Array.from(result.keys()), ["valid", "zero"]);
  assert.deepEqual(Array.from(result.get("valid")), [-1, 2]);
});
