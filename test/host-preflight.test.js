import assert from "node:assert/strict";
import test from "node:test";

import { checkHostDisk } from "../dist/figma/host-preflight.js";

function statfsOf(bsize, blocks, bavail) {
  return async () => ({ bsize, blocks, bavail, bfree: bavail, files: 0, ffree: 0 });
}

test("host preflight: 磁盘低于 10% 阻断", async () => {
  const result = await checkHostDisk({
    rootPath: "/tmp",
    env: {},
    statfsFn: statfsOf(4096, 1000, 50)
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "insufficient-disk");
  assert.equal(result.freePercent, 5);
  assert.match(result.message, /AOS_RUNNER_MIN_FREE_DISK_PCT=10%/);
});

test("host preflight: 磁盘充足放行，阈值可配", async () => {
  const result = await checkHostDisk({
    rootPath: "/tmp",
    env: { AOS_RUNNER_MIN_FREE_DISK_PCT: "20" },
    statfsFn: statfsOf(4096, 1000, 300)
  });
  assert.equal(result.ok, true);
  assert.equal(result.freePercent, 30);
  assert.equal(result.reason, null);
});

test("host preflight: 阈值 0 关闭磁盘门禁", async () => {
  const result = await checkHostDisk({
    rootPath: "/tmp",
    env: { AOS_RUNNER_MIN_FREE_DISK_PCT: "0" },
    statfsFn: statfsOf(4096, 1000, 0)
  });
  assert.equal(result.ok, true);
  assert.equal(result.freePercent, 0);
});

test("host preflight: statfs 不可用不阻断", async () => {
  const result = await checkHostDisk({
    rootPath: "/tmp",
    env: {},
    statfsFn: async () => {
      throw new Error("statfs unavailable");
    }
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "unavailable");
  assert.match(result.message, /不阻断/);
});

import { checkAndroidDeviceStorage } from "../dist/figma/host-preflight.js";

function dfExec(stdout) {
  return async () => ({ code: 0, stdout, stderr: "" });
}

test("host preflight: Android /data 低于阈值阻断", async () => {
  const result = await checkAndroidDeviceStorage({
    serial: "emulator-5554",
    env: { AOS_ADB_PATH: "/bin/echo" },
    exec: dfExec("Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block 1000 950 50 95% /data\n")
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "insufficient-device-disk");
  assert.equal(result.freePercent, 5);
  assert.match(result.message, /AOS_RUNNER_MIN_FREE_DEVICE_PCT=10%/);
});

test("host preflight: Android /data 充足放行，阈值可配", async () => {
  const result = await checkAndroidDeviceStorage({
    serial: "emulator-5554",
    env: { AOS_ADB_PATH: "/bin/echo", AOS_RUNNER_MIN_FREE_DEVICE_PCT: "20" },
    exec: dfExec("Filesystem 1K-blocks Used Available Use% Mounted on\n/dev/block 1000 700 300 70% /data\n")
  });
  assert.equal(result.ok, true);
  assert.equal(result.freePercent, 30);
});

test("host preflight: Android df 不可解析不阻断", async () => {
  const result = await checkAndroidDeviceStorage({
    serial: "emulator-5554",
    env: { AOS_ADB_PATH: "/bin/echo" },
    exec: dfExec("garbage")
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "unavailable");
});

import { checkIosDeviceStorage } from "../dist/figma/host-preflight.js";

test("host preflight: iOS 真机 disk_usage 低于阈值阻断", async () => {
  const result = await checkIosDeviceStorage({
    serial: "00008101-0000000000000000",
    env: { AOS_IDEVICEINFO_PATH: "/bin/echo" },
    exec: dfExec("TotalDataAvailable: 50\nTotalDataCapacity: 1000\n")
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "insufficient-device-disk");
  assert.equal(result.freePercent, 5);
  assert.match(result.message, /AOS_RUNNER_MIN_FREE_DEVICE_PCT=10%/);
});

test("host preflight: iOS disk_usage 不可解析不阻断", async () => {
  const result = await checkIosDeviceStorage({
    serial: "00008101-0000000000000000",
    env: { AOS_IDEVICEINFO_PATH: "/bin/echo" },
    exec: dfExec("unexpected")
  });
  assert.equal(result.ok, true);
  assert.equal(result.reason, "unavailable");
});

import { checkAndroidBootState, guidedHostGate } from "../dist/figma/host-preflight.js";

test("host preflight: Android 未完成启动阻断", async () => {
  const result = await checkAndroidBootState({
    serial: "emulator-5554",
    env: { AOS_ADB_PATH: "/bin/echo" },
    exec: async () => ({ code: 0, stdout: "0\n", stderr: "" })
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "device-not-booted");
});

test("host preflight: Android 启动完成放行，读取失败不阻断", async () => {
  const done = await checkAndroidBootState({
    serial: "emulator-5554",
    env: { AOS_ADB_PATH: "/bin/echo" },
    exec: async () => ({ code: 0, stdout: "1\n", stderr: "" })
  });
  assert.equal(done.ok, true);
  const unknown = await checkAndroidBootState({
    serial: "emulator-5554",
    env: { AOS_ADB_PATH: "/bin/echo" },
    exec: async () => ({ code: 1, stdout: "", stderr: "offline" })
  });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.reason, "unavailable");
});

import { checkIosSystemDialog, iosSystemDialogCheckEnabled } from "../dist/figma/host-preflight.js";

const REAL_IOS = "00008101-0000000000000000";
const SIM_IOS = "11111111-1111-1111-1111-111111111111";

function dialogNodes() {
  return [
    { type: "Alert", label: "允许“Demo”发送通知吗？", value: "", id: "alert", rect: { x: 20, y: 300, width: 340, height: 160 } },
    { type: "Button", label: "允许", value: "", id: "", rect: { x: 20, y: 420, width: 160, height: 44 } },
    { type: "Button", label: "不允许", value: "", id: "", rect: { x: 200, y: 420, width: 160, height: 44 } }
  ];
}

function plainNodes() {
  return [{ type: "Button", label: "登录", value: "", id: "login", rect: { x: 20, y: 200, width: 120, height: 44 } }];
}

test("host preflight: iOS 系统弹窗预检启用条件（条件式，与 suite 预检一致）", () => {
  assert.equal(iosSystemDialogCheckEnabled({}, "device"), false);
  assert.equal(iosSystemDialogCheckEnabled({ AOS_APPIUM_URL: "http://127.0.0.1:4723" }, "device"), true);
  assert.equal(iosSystemDialogCheckEnabled({ AOS_IDB_PATH: "/opt/idb" }, "simulator"), true);
  assert.equal(iosSystemDialogCheckEnabled({ AOS_IDB_PATH: "/opt/idb" }, "device"), false);
  assert.equal(iosSystemDialogCheckEnabled({ AOS_APPIUM_URL: "http://x" }, "simulator"), false);
  assert.equal(iosSystemDialogCheckEnabled({}, null), false);
  assert.equal(iosSystemDialogCheckEnabled({ AOS_RUNNER_IOS_SYSTEM_DIALOG_CHECK: "1" }, "simulator"), true);
  assert.equal(
    iosSystemDialogCheckEnabled(
      { AOS_RUNNER_IOS_SYSTEM_DIALOG_CHECK: "0", AOS_APPIUM_URL: "http://x" },
      "device"
    ),
    false
  );
});

test("host preflight: 读到系统弹窗默认阻断，warn 降级为不阻断警告", async () => {
  let resolved = 0;
  const base = {
    serial: REAL_IOS,
    kind: "device",
    resolveDevice: async () => {
      resolved += 1;
      return { nodes: async () => dialogNodes() };
    }
  };
  const blocked = await checkIosSystemDialog({
    ...base,
    env: { AOS_APPIUM_URL: "http://127.0.0.1:4723" }
  });
  assert.ok(blocked);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "system-dialog");
  assert.equal(blocked.serial, REAL_IOS);
  assert.match(blocked.message, /允许“Demo”发送通知吗？/);
  assert.match(blocked.message, /允许 \/ 不允许/);
  assert.match(blocked.message, /关闭该弹窗后重试启动/);
  assert.equal(resolved, 1);

  const warned = await checkIosSystemDialog({
    ...base,
    env: {
      AOS_APPIUM_URL: "http://127.0.0.1:4723",
      AOS_RUNNER_SYSTEM_DIALOG_POLICY: "warn"
    }
  });
  assert.ok(warned);
  assert.equal(warned.ok, true);
  assert.equal(warned.reason, null);
  assert.match(warned.message, /警告（不阻断）/);
});

test("host preflight: 无弹窗/未启用/不可读一律不产生检查项", async () => {
  const clean = await checkIosSystemDialog({
    serial: SIM_IOS,
    kind: "simulator",
    env: { AOS_IDB_PATH: "/opt/idb" },
    resolveDevice: async () => ({ nodes: async () => plainNodes() })
  });
  assert.equal(clean, null);

  let resolved = 0;
  const disabled = await checkIosSystemDialog({
    serial: REAL_IOS,
    kind: "device",
    env: {},
    resolveDevice: async () => {
      resolved += 1;
      return { nodes: async () => dialogNodes() };
    }
  });
  assert.equal(disabled, null);
  assert.equal(resolved, 0, "未启用时不得触碰设备");

  const noDevice = await checkIosSystemDialog({
    serial: REAL_IOS,
    kind: "device",
    env: { AOS_APPIUM_URL: "http://x" },
    resolveDevice: async () => null
  });
  assert.equal(noDevice, null);

  const resolveFailed = await checkIosSystemDialog({
    serial: REAL_IOS,
    kind: "device",
    env: { AOS_APPIUM_URL: "http://x" },
    resolveDevice: async () => {
      throw new Error("appium unreachable");
    }
  });
  assert.equal(resolveFailed, null);

  const readerFailed = await checkIosSystemDialog({
    serial: REAL_IOS,
    kind: "device",
    env: { AOS_APPIUM_URL: "http://x" },
    resolveDevice: async () => ({ nodes: async () => [] }),
    reader: async () => {
      throw new Error("wda busy");
    }
  });
  assert.equal(readerFailed, null);
});

const diskWarning = { ok: false, reason: "insufficient-disk", message: "磁盘不足" };
const unavailableWarning = { ok: true, reason: "unavailable", message: "信息不可用（不阻断）" };
const notBooted = { ok: false, reason: "device-not-booted", message: "设备未启动" };
const deviceDiskWarning = {
  ok: false,
  reason: "insufficient-device-disk",
  message: "设备磁盘不足"
};

test("guided host gate: 可降级警告须逐项显式接受", () => {
  assert.equal(guidedHostGate([diskWarning], []).ok, false);
  assert.equal(guidedHostGate([diskWarning], ["insufficient-disk"]).ok, true);
  assert.equal(guidedHostGate([unavailableWarning], []).ok, false);
  assert.equal(guidedHostGate([unavailableWarning], ["unavailable"]).ok, true);
  assert.equal(guidedHostGate([diskWarning, unavailableWarning], ["insufficient-disk"]).ok, false);
});

test("guided host gate: 接受后产生风险事件", () => {
  const gate = guidedHostGate([diskWarning], ["insufficient-disk"]);
  assert.equal(gate.ok, true);
  assert.deepEqual(gate.blocked, []);
  assert.equal(gate.riskEvents.length, 1);
  assert.equal(gate.riskEvents[0].type, "host-risk-accepted");
  assert.equal(gate.riskEvents[0].code, "insufficient-disk");
  assert.equal(guidedHostGate([unavailableWarning], ["unavailable"]).riskEvents[0].code, "unavailable");
});

test("guided host gate: device-not-booted 与设备磁盘不足永不可绕过", () => {
  const accepted = [
    "unavailable",
    "insufficient-disk",
    "device-not-booted",
    "insufficient-device-disk"
  ];
  assert.equal(guidedHostGate([notBooted], accepted).ok, false);
  assert.equal(guidedHostGate([notBooted], ["unavailable", "insufficient-disk"]).ok, false);
  assert.equal(guidedHostGate([deviceDiskWarning], accepted).ok, false);
  assert.equal(guidedHostGate([diskWarning, notBooted], ["insufficient-disk"]).ok, false);
});

test("guided host gate: 未知接受项不豁免，正常结果放行", () => {
  assert.equal(guidedHostGate([diskWarning], ["device-not-booted"]).ok, false);
  assert.equal(guidedHostGate([{ ok: true, reason: null, message: "正常" }], []).ok, true);
  assert.equal(guidedHostGate([{ ok: false, reason: null, message: "未知失败" }], []).ok, false);
});

test("guided host gate: 缺设备是硬输入，acceptedWarnings 不能豁免", () => {
  const clean = { ok: true, reason: null, message: "正常" };
  assert.equal(guidedHostGate([], [], { devicePresent: false }).ok, false);
  assert.equal(guidedHostGate([clean], [], { devicePresent: false }).ok, false);
  assert.equal(
    guidedHostGate([unavailableWarning], ["unavailable"], { devicePresent: false }).ok,
    false
  );
  const gate = guidedHostGate([diskWarning], ["insufficient-disk"], { devicePresent: false });
  assert.equal(gate.ok, false);
  assert.equal(gate.blocked.some((issue) => issue.code === "device-missing"), true);
  assert.equal(guidedHostGate([clean], [], { devicePresent: true }).ok, true);
  assert.equal(guidedHostGate([clean], [], { devicePresent: null }).ok, true);
  assert.equal(guidedHostGate([clean], []).ok, true);
});

test("guided host gate: system-dialog 阻断且不可风险接受", () => {
  const dialog = { ok: false, reason: "system-dialog", message: "iOS 系统弹窗", serial: "U-1" };
  const gate = guidedHostGate([dialog], []);
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.blocked.map((issue) => issue.code), ["system-dialog"]);
  assert.equal(guidedHostGate([dialog], ["system-dialog", "unavailable"]).ok, false);
});
