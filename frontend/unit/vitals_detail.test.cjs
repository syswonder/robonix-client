const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

function dictionary(lang) {
  const window = {};
  const document = { documentElement: {}, getElementById: () => null, querySelectorAll: () => [] };
  const source = fs.readFileSync(path.join(__dirname, "../../src/robonix_client/static/i18n.js"), "utf8");
  vm.runInNewContext(source, { window, document, localStorage: { getItem: () => lang } });
  return window.RobonixI18N;
}

test("Soma threshold alarms retain readings, direction, identifiers and severity", async () => {
  const { localizedDetail } = await import("../src/vitals-detail.mjs");
  const zh = dictionary("zh");
  const en = dictionary("en");
  for (const [raw, expected] of [
    ["body/battery soc_percent 7.5 below ERROR threshold 8.0", "body/battery 的电池电量（%）为 7.5，低于错误阈值 8.0"],
    ["wheel driver_temp 75.3 exceeds WARN threshold 75.0", "wheel 的驱动器温度为 75.3，超过警告阈值 75.0"],
    ["wheel motor_temp is stale", "wheel 的电机温度数据已过期"],
    ["motor vendor_error_code=0x17", "motor 厂商错误码 0x17"],
    ["base active fault E2", "base 当前故障 E2"],
    ["motor torque is disabled", "motor 扭矩已关闭"],
    ["arm communication is not OK", "arm 通信异常"],
    ["battery controller offline", "电池控制器离线"],
    ["custom fault <E1>", "custom fault <E1>"],
  ]) {
    assert.equal(localizedDetail(raw, zh), expected);
    assert.equal(localizedDetail(raw, en), raw);
  }
});
