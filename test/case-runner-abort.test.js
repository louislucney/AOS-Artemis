import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { executeCase } from "../dist/figma/case-runner.js";

const IOS_UDID = "00008101-0000000000000000";

function proxyCase() {
  return {
    id: "TC_ABORT",
    name: "abort trace",
    semanticId: null,
    displayId: "TC_ABORT",
    preconditions: [],
    taskDesc: "run abort case",
    screens: ["Home"],
    feature: null,
    exploreSteps: [],
    hintScreens: [],
    scriptProvenance: { asserts: 1, explores: 0 }
  };
}

test("Android proxy: 轮询中的阻塞页证据进入结果并降级失败归因", async () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-blocked-trace-"));
  const traceId = "android-blocked-1";
  let clock = 1_000;
  let polls = 0;
  const probeCalls = [];
  const runtime = {
    configDirAbs: traceDir,
    project: { rootDir: traceDir },
    store: {},
    proxy: {
      async callTool(name) {
        if (name === "mobile_run_task") {
          return { content: [{ type: "text", text: JSON.stringify({ trace_id: traceId }) }] };
        }
        return { content: [] };
      }
    },
    traceDir() {
      return traceDir;
    },
    async traceStatus() {
      polls += 1;
      const terminal = polls >= 3;
      return {
        traceId,
        status: terminal ? "failed" : "running",
        deviceSerial: "emulator-5554",
        error: terminal ? "断言失败" : null,
        message: null,
        notesDir: null,
        stderrLog: null,
        stdoutLog: null,
        startTimeMs: 1000,
        endTimeMs: terminal ? 2000 : null,
        testSummary: terminal
          ? {
              taskStatus: "failed",
              passed: 0,
              failed: 1,
              inconclusive: null,
              unchecked: null,
              failedItems: [{ itemText: "结算页应出现", kind: "assert", evidence: "text mismatch" }]
            }
          : null
      };
    },
    async recordTaskSubmission() {},
    async recordTaskResult() {},
    async syncTaskStatuses() {},
    async flushCrashScans() {}
  };
  const context = {
    runtime,
    model: null,
    deviceSerial: "emulator-5554",
    lockedAppPackage: "com.example.app",
    quarantined: false,
    failOnApiErrors: false,
    apiCatalog: null,
    resetFn: async () => ({ ok: true, serial: "emulator-5554", adb: { path: "adb", source: "path" }, commands: [] }),
    iosDeviceWda: null,
    sleep: async () => {},
    now: () => {
      clock += 25_000;
      return clock;
    },
    pollIntervalMs: 1,
    pollTimeoutMs: 600_000,
    blockedPageProbe: async ({ serial, nowMs }) => {
      probeCalls.push({ serial, nowMs });
      return {
        status: "observed",
        observation: {
          ruleId: "android-permission",
          kind: "permission",
          summary: "允许获取位置信息",
          package: "com.google.android.permissioncontroller",
          matchedText: "允许获取位置信息",
          firstSeenMs: nowMs,
          lastSeenMs: nowMs,
          count: 1
        }
      };
    },
    collectLogcat: async () => ({ status: "unsupported", reason: "test" }),
    collectIosLogs: async () => ({ status: "unsupported", reason: "test" })
  };
  try {
    const outcome = await executeCase(proxyCase(), context);
    assert.equal(outcome.result.status, "failed");
    assert.ok(probeCalls.length >= 2, "轮询期间应多次调用阻塞页探针");
    assert.equal(outcome.result.blockedPages.length, 1);
    assert.equal(outcome.result.blockedPages[0].ruleId, "android-permission");
    assert.ok(outcome.result.blockedPages[0].count >= 2, "同一规则命中应聚合计数");
    assert.equal(outcome.result.failure.domain, "environment");
    assert.equal(outcome.result.failure.confidence, "medium");
    assert.match(outcome.result.failure.reason, /阻塞页/);
    const artifact = JSON.parse(
      fs.readFileSync(path.join(traceDir, "blocked-pages.json"), "utf8")
    );
    assert.equal(artifact.observations[0].ruleId, "android-permission");
    const evidence = JSON.parse(
      fs.readFileSync(path.join(traceDir, "execution-evidence.json"), "utf8")
    );
    assert.equal(evidence.blockedPages[0].kind, "permission");
    assert.equal(evidence.failure.domain, "environment");
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("Android proxy: 屏幕结构连续无变化触发熔断并停止任务", async () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-fuse-trace-"));
  const traceId = "android-fuse-1";
  let clock = 1_000;
  let polls = 0;
  const probeCalls = [];
  const calls = [];
  const runtime = {
    configDirAbs: traceDir,
    project: { rootDir: traceDir },
    store: {},
    proxy: {
      async callTool(name, args) {
        calls.push({ name, args });
        if (name === "mobile_run_task") {
          return { content: [{ type: "text", text: JSON.stringify({ trace_id: traceId }) }] };
        }
        return { content: [] };
      }
    },
    iosEnvironment() {
      return {
        AOS_BLOCKED_PAGE_STALL_PROBES: "2",
        AOS_BLOCKED_PAGE_FOREGROUND_STALL_PROBES: "0"
      };
    },
    traceDir() {
      return traceDir;
    },
    async traceStatus() {
      polls += 1;
      return {
        traceId,
        status: "running",
        deviceSerial: "emulator-5554",
        error: null,
        message: "running",
        notesDir: null,
        stderrLog: null,
        stdoutLog: null,
        startTimeMs: 1000,
        endTimeMs: null,
        testSummary: null
      };
    },
    async recordTaskSubmission() {},
    async recordTaskResult() {},
    async syncTaskStatuses() {},
    async flushCrashScans() {}
  };
  const context = {
    runtime,
    model: null,
    deviceSerial: "emulator-5554",
    lockedAppPackage: "com.example.app",
    quarantined: false,
    failOnApiErrors: false,
    apiCatalog: null,
    resetFn: async () => ({ ok: true, serial: "emulator-5554", adb: { path: "adb", source: "path" }, commands: [] }),
    iosDeviceWda: null,
    sleep: async () => {},
    now: () => {
      clock += 25_000;
      return clock;
    },
    pollIntervalMs: 1,
    pollTimeoutMs: 10_000_000,
    blockedPageProbe: async ({ serial, nowMs }) => {
      probeCalls.push({ serial, nowMs });
      return { status: "observed", observation: null, signature: "sig-static" };
    },
    collectLogcat: async () => ({ status: "unsupported", reason: "test" }),
    collectIosLogs: async () => ({ status: "unsupported", reason: "test" })
  };
  try {
    const outcome = await executeCase(proxyCase(), context);
    assert.equal(outcome.submitted, true);
    assert.ok(probeCalls.length >= 2, "达到阈值前应多次探测");
    assert.equal(
      calls.some((call) => call.name === "mobile_manage_task" && call.args.action === "stop"),
      true,
      "熔断时必须向 Artemis 发送 stop"
    );
    assert.equal(outcome.result.status, "failed");
    assert.match(outcome.result.error, /熔断/);
    assert.equal(outcome.result.failure.domain, "environment");
    assert.equal(outcome.result.failure.confidence, "medium");
    assert.deepEqual(outcome.result.stalled, { kind: "screen-unchanged", probes: 2 });
    const artifact = JSON.parse(
      fs.readFileSync(path.join(traceDir, "blocked-pages.json"), "utf8")
    );
    assert.equal(artifact.fused, true);
    assert.equal(artifact.stall.kind, "screen-unchanged");
    assert.equal(artifact.stall.probes, 2);
    assert.deepEqual(artifact.observations, []);
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("Android proxy: 有限自动恢复记录证据并豁免本轮停滞熔断", async () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-recover-trace-"));
  const traceId = "android-recover-1";
  let clock = 1_000;
  let polls = 0;
  const probeCalls = [];
  const calls = [];
  const runtime = {
    configDirAbs: traceDir,
    project: { rootDir: traceDir },
    store: {},
    proxy: {
      async callTool(name, args) {
        calls.push({ name, args });
        if (name === "mobile_run_task") {
          return { content: [{ type: "text", text: JSON.stringify({ trace_id: traceId }) }] };
        }
        return { content: [] };
      }
    },
    iosEnvironment() {
      return {
        AOS_BLOCKED_PAGE_AUTO_RECOVER: "1",
        AOS_BLOCKED_PAGE_STALL_PROBES: "2",
        AOS_BLOCKED_PAGE_FOREGROUND_STALL_PROBES: "0"
      };
    },
    traceDir() {
      return traceDir;
    },
    async traceStatus() {
      polls += 1;
      const terminal = polls >= 3;
      return {
        traceId,
        status: terminal ? "failed" : "running",
        deviceSerial: "emulator-5554",
        error: terminal ? "断言失败" : null,
        message: null,
        notesDir: null,
        stderrLog: null,
        stdoutLog: null,
        startTimeMs: 1000,
        endTimeMs: terminal ? 2000 : null,
        testSummary: null
      };
    },
    async recordTaskSubmission() {},
    async recordTaskResult() {},
    async syncTaskStatuses() {},
    async flushCrashScans() {}
  };
  const context = {
    runtime,
    model: null,
    deviceSerial: "emulator-5554",
    lockedAppPackage: "com.example.app",
    quarantined: false,
    failOnApiErrors: false,
    apiCatalog: null,
    resetFn: async () => ({ ok: true, serial: "emulator-5554", adb: { path: "adb", source: "path" }, commands: [] }),
    iosDeviceWda: null,
    sleep: async () => {},
    now: () => {
      clock += 25_000;
      return clock;
    },
    pollIntervalMs: 1,
    pollTimeoutMs: 10_000_000,
    blockedPageProbe: async ({ serial, nowMs, autoRecover }) => {
      probeCalls.push({ serial, nowMs, autoRecover });
      return {
        status: "observed",
        observation: {
          ruleId: "android-permission",
          kind: "permission",
          summary: "允许获取位置信息",
          package: "com.google.android.permissioncontroller",
          matchedText: "允许获取位置信息",
          firstSeenMs: nowMs,
          lastSeenMs: nowMs,
          count: 1
        },
        signature: "sig-static",
        ...(autoRecover === true
          ? {
              recovery: {
                ruleId: "android-permission",
                action: "tap",
                targetText: "允许",
                bounds: "[700,1200][840,1300]",
                x: 770,
                y: 1250,
                ok: true,
                error: null
              }
            }
          : {})
      };
    },
    collectLogcat: async () => ({ status: "unsupported", reason: "test" }),
    collectIosLogs: async () => ({ status: "unsupported", reason: "test" })
  };
  try {
    const outcome = await executeCase(proxyCase(), context);
    assert.equal(outcome.result.status, "failed");
    assert.equal(
      probeCalls.filter((call) => call.autoRecover === true).length,
      3,
      "默认最多自动恢复 3 次"
    );
    assert.equal(outcome.result.blockedPageRecoveries.length, 3);
    assert.equal(outcome.result.blockedPageRecoveries[0].targetText, "允许");
    assert.equal(outcome.result.blockedPageRecoveries[0].ok, true);
    assert.equal(outcome.result.stalled, undefined, "恢复轮不应计入停滞熔断");
    assert.doesNotMatch(outcome.result.error ?? "", /熔断/);
    const artifact = JSON.parse(
      fs.readFileSync(path.join(traceDir, "blocked-pages.json"), "utf8")
    );
    assert.equal(artifact.recoveries.length, 3);
    assert.equal(artifact.fused, false);
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("Android proxy: 自动恢复次数达到上限后不再请求", async () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-recover-cap-"));
  const traceId = "android-recover-cap-1";
  let clock = 1_000;
  let polls = 0;
  const probeCalls = [];
  const runtime = {
    configDirAbs: traceDir,
    project: { rootDir: traceDir },
    store: {},
    proxy: {
      async callTool(name) {
        if (name === "mobile_run_task") {
          return { content: [{ type: "text", text: JSON.stringify({ trace_id: traceId }) }] };
        }
        return { content: [] };
      }
    },
    iosEnvironment() {
      return {
        AOS_BLOCKED_PAGE_AUTO_RECOVER: "1",
        AOS_BLOCKED_PAGE_AUTO_RECOVER_MAX: "2",
        AOS_BLOCKED_PAGE_STALL_PROBES: "0",
        AOS_BLOCKED_PAGE_FOREGROUND_STALL_PROBES: "0"
      };
    },
    traceDir() {
      return traceDir;
    },
    async traceStatus() {
      polls += 1;
      const terminal = polls >= 5;
      return {
        traceId,
        status: terminal ? "failed" : "running",
        deviceSerial: "emulator-5554",
        error: terminal ? "断言失败" : null,
        message: null,
        notesDir: null,
        stderrLog: null,
        stdoutLog: null,
        startTimeMs: 1000,
        endTimeMs: terminal ? 2000 : null,
        testSummary: null
      };
    },
    async recordTaskSubmission() {},
    async recordTaskResult() {},
    async syncTaskStatuses() {},
    async flushCrashScans() {}
  };
  const context = {
    runtime,
    model: null,
    deviceSerial: "emulator-5554",
    lockedAppPackage: "com.example.app",
    quarantined: false,
    failOnApiErrors: false,
    apiCatalog: null,
    resetFn: async () => ({ ok: true, serial: "emulator-5554", adb: { path: "adb", source: "path" }, commands: [] }),
    iosDeviceWda: null,
    sleep: async () => {},
    now: () => {
      clock += 25_000;
      return clock;
    },
    pollIntervalMs: 1,
    pollTimeoutMs: 10_000_000,
    blockedPageProbe: async ({ nowMs, autoRecover }) => {
      probeCalls.push({ nowMs, autoRecover });
      return {
        status: "observed",
        observation: {
          ruleId: "android-permission",
          kind: "permission",
          summary: "允许获取位置信息",
          package: "com.google.android.permissioncontroller",
          matchedText: "允许获取位置信息",
          firstSeenMs: nowMs,
          lastSeenMs: nowMs,
          count: 1
        },
        signature: "sig-static",
        ...(autoRecover === true
          ? {
              recovery: {
                ruleId: "android-permission",
                action: "tap",
                targetText: "允许",
                bounds: "[700,1200][840,1300]",
                x: 770,
                y: 1250,
                ok: true,
                error: null
              }
            }
          : {})
      };
    },
    collectLogcat: async () => ({ status: "unsupported", reason: "test" }),
    collectIosLogs: async () => ({ status: "unsupported", reason: "test" })
  };
  try {
    const outcome = await executeCase(proxyCase(), context);
    const flags = probeCalls.map((call) => call.autoRecover);
    assert.deepEqual(flags.slice(0, 2), [true, true]);
    assert.equal(flags.filter((flag) => flag === true).length, 2, "达到上限后必须停止请求自动恢复");
    assert.equal(flags.at(-1), false);
    assert.equal(outcome.result.blockedPageRecoveries.length, 2);
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});

test("iOS proxy: 取消后把仍为 running 的 trace 落成 cancelled", async () => {
  const traceDir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-abort-trace-"));
  const traceId = "ios-abort-1";
  const calls = [];
  const runtime = {
    configDirAbs: traceDir,
    project: { rootDir: traceDir },
    store: {},
    proxy: {
      async callTool(name, args) {
        calls.push({ name, args });
        if (name === "mobile_run_task") {
          return { content: [{ type: "text", text: JSON.stringify({ trace_id: traceId }) }] };
        }
        return { content: [] };
      }
    },
    traceDir() {
      return traceDir;
    },
    async traceStatus() {
      return {
        traceId,
        status: "running",
        deviceSerial: IOS_UDID,
        error: null,
        message: "running",
        testSummary: null,
        notesDir: null,
        stderrLog: null,
        stdoutLog: null,
        startTimeMs: 1000,
        endTimeMs: null
      };
    },
    async recordTaskSubmission() {},
    async recordTaskResult() {},
    async syncTaskStatuses() {},
    async flushCrashScans() {}
  };
  const context = {
    runtime,
    model: null,
    deviceSerial: IOS_UDID,
    lockedAppPackage: "com.exxonmobil.mobil.gusp.beta",
    quarantined: false,
    failOnApiErrors: false,
    apiCatalog: null,
    resetFn: async () => ({
      ok: true,
      serial: IOS_UDID,
      adb: { path: null, source: "missing" },
      commands: []
    }),
    iosDeviceWda: null,
    sleep: async () => {},
    now: () => 1_000,
    pollIntervalMs: 1,
    pollTimeoutMs: 2_000,
    shouldAbort: () => true,
    collectLogcat: async () => ({ status: "unsupported", reason: "test" }),
    collectIosLogs: async () => ({ status: "unsupported", reason: "test" })
  };
  fs.writeFileSync(
    path.join(traceDir, "status.json"),
    JSON.stringify({
      trace_id: traceId,
      platform: "ios",
      device_serial: IOS_UDID,
      status: "running",
      start_time: 1,
      end_time: null
    })
  );
  fs.writeFileSync(
    path.join(traceDir, "run.json"),
    JSON.stringify({
      schema_version: 1,
      trace_id: traceId,
      platform: "ios",
      status: "running",
      steps: [
        { step: 1, action: "tap", outcome: "ok" },
        { step: 2, action: "text", outcome: "参数错误" }
      ]
    })
  );
  try {
    const outcome = await executeCase(proxyCase(), context);
    assert.equal(outcome.submitted, true);
    assert.equal(outcome.result.status, "failed");
    assert.equal(outcome.result.traceId, traceId);
    assert.equal(
      calls.some((call) => call.name === "mobile_manage_task" && call.args.action === "stop"),
      true,
      "取消时必须向 Artemis 发送 stop"
    );
    const status = JSON.parse(fs.readFileSync(path.join(traceDir, "status.json"), "utf8"));
    assert.equal(status.status, "cancelled");
    assert.match(status.error, /任务已取消/);
    assert.equal(typeof status.end_time, "number");
    const evidence = JSON.parse(
      fs.readFileSync(path.join(traceDir, "execution-evidence.json"), "utf8")
    );
    assert.equal(evidence.stepsAvailable, true);
    assert.deepEqual(evidence.steps, [
      { index: 1, action: "tap", status: "passed" },
      { index: 2, action: "text", status: "failed" }
    ]);
  } finally {
    fs.rmSync(traceDir, { recursive: true, force: true });
  }
});
