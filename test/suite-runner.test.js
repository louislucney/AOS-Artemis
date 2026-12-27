import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import { taskDescForTarget } from "../dist/figma/case-runner.js";
import { buildRunReport } from "../dist/figma/run-report.js";
import { countSoftFailures, runGeneratedTests, summarizeBlockedMetrics } from "../dist/figma/suite-runner.js";
import { baseConfig, loadTestRuntime, makeTempProject, SuiteProxy } from "./helpers.js";

function caseEntry(index, overrides = {}) {
  return {
    id: `case-${index}`,
    name: `Case ${index}`,
    screens: ["Home", "Next"],
    steps: ["点击「Go」，验证进入「Next」（页面应出现「Done」）"],
    preconditions: ["应用已安装且可正常启动", "开始前应用停留在「Home」页"],
    taskDesc: `run case ${index}`,
    ...overrides
  };
}

async function setup({
  cases = [caseEntry(1)],
  statuses = {},
  runError = null,
  reset,
  store = new MemoryStore(),
  baseEnv
} = {}) {
  const dir = makeTempProject({ config: baseConfig() });
  const proxy = new SuiteProxy({ statuses, runError });
  const crashCollector = { collect: async () => ({ status: "skipped", reason: "disabled" }) };
  const { runtime } = await loadTestRuntime(dir, { proxy, store, crashCollector, baseEnv });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(path.join(designDir, "tests.json"), JSON.stringify({ flows: cases }));

  const resetCalls = [];
  const resetOptions = [];
  const resetFn = async (request, options) => {
    resetCalls.push(request);
    resetOptions.push(options);
    return reset
      ? reset(request)
      : {
          ok: true,
          serial: request.serial ?? null,
          adb: { path: "/opt/adb", source: "env" },
          commands: []
        };
  };
  const run = (overrides = {}) =>
    runGeneratedTests(runtime, {
      reset: resetFn,
      sleep: async () => {},
      pollIntervalMs: 0,
      ...overrides
    });
  return { dir, runtime, store, proxy, resetCalls, resetOptions, run };
}

function nativeDevice(serial) {
  let nodes = [
    {
      id: "login_button",
      label: "登录",
      value: "",
      type: "Button",
      rect: { x: 20, y: 200, width: 120, height: 44 }
    }
  ];
  return {
    serial,
    platform: "ios",
    capabilities: { back: "none" },
    async size() {
      return { width: 402, height: 874 };
    },
    async nodes() {
      return nodes;
    },
    async tap() {
      nodes = [
        {
          id: "home_title",
          label: "首页",
          value: "",
          type: "Text",
          rect: { x: 20, y: 40, width: 120, height: 44 }
        }
      ];
    },
    async inputText() {},
    async swipe() {},
    async launch() {},
    async terminate() {
      return true;
    },
    async openUrl() {},
    async screenshot() {
      return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    },
    async handleAlerts() {
      return { handled: 0, tapped: [] };
    }
  };
}

function nativeCase(overrides = {}) {
  return caseEntry(1, {
    screens: ["Home"],
    steps: ["点击「登录」"],
    preconditions: [],
    engine: "native",
    engineReason: null,
    exploreSteps: [],
    hintScreens: [],
    scriptProvenance: { asserts: 1, explores: 0 },
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "login_button" },
        expect: { screen: "首页", hints: ["首页"] }
      }
    ],
    ...overrides
  });
}

test("suite runner: countSoftFailures 区分 soft 与缺失/非法计数", () => {
  assert.deepEqual(
    countSoftFailures([
      { quarantined: false, assertionFailures: { hard: 0, soft: 2 } },
      { quarantined: true, assertionFailures: { hard: 0, soft: 9 } },
      { quarantined: false, assertionFailures: { hard: 0, soft: 0 } }
    ]),
    { soft: 2, unknown: 0 }
  );
  assert.deepEqual(
    countSoftFailures([
      {},
      { assertionFailures: { hard: 0 } },
      { assertionFailures: { hard: 0, soft: -1 } },
      { assertionFailures: { hard: 0, soft: 1.5 } },
      { assertionFailures: "2" },
      { quarantined: true }
    ]),
    { soft: 0, unknown: 5 }
  );
});

test("suite runner: summarizeBlockedMetrics 无阻塞证据返回 null，不伪造 0 命中", () => {
  assert.equal(
    summarizeBlockedMetrics([
      { status: "passed", blockedPages: [], blockedPageRecoveries: [] },
      { status: "failed" }
    ]),
    null
  );
});

test("suite runner: summarizeBlockedMetrics 旧点击记录仅计未验证，保留命中/阻塞失败口径", () => {
  const metrics = summarizeBlockedMetrics([
    {
      status: "failed",
      blockedPages: [{ ruleId: "android-permission" }],
      blockedPageRecoveries: [
        { ruleId: "android-permission", ok: true },
        { ruleId: "android-permission", ok: false }
      ]
    },
    { status: "passed", stalled: { kind: "screen-unchanged", probes: 3 } },
    { status: "failed", blockedPageRecoveries: [{ ruleId: "interstitial-ad", ok: true }] },
    { status: "passed" }
  ]);
  assert.deepEqual(metrics, {
    executed: 4,
    blockedCases: 3,
    failed: 2,
    blockedFailures: 2,
    recoveryAttempts: 3,
    recoverySucceeded: 2,
    recoveryConfirmed: 0,
    recoveryBlocked: 0,
    recoveryUnverified: 2
  });
});

test("suite runner: summarizeBlockedMetrics 混合验证结果只统计成功点击，三项守恒", () => {
  const metrics = summarizeBlockedMetrics([
    {
      status: "failed",
      blockedPageRecoveries: [
        { ok: true, verification: "confirmed" },
        { ok: true, verification: "blocked" },
        { ok: true, verification: "unverified" },
        { ok: false, verification: "confirmed" }
      ]
    },
    {
      status: "passed",
      blockedPageRecoveries: [
        { ok: true },
        { ok: true, verification: "unknown" },
        { ok: false, verification: "blocked" },
        { ok: false, verification: "unverified" },
        { ok: false }
      ]
    },
    { status: "passed" }
  ]);
  assert.deepEqual(metrics, {
    executed: 3,
    blockedCases: 2,
    failed: 1,
    blockedFailures: 1,
    recoveryAttempts: 9,
    recoverySucceeded: 5,
    recoveryConfirmed: 1,
    recoveryBlocked: 1,
    recoveryUnverified: 3
  });
  assert.equal(
    metrics.recoveryConfirmed + metrics.recoveryBlocked + metrics.recoveryUnverified,
    metrics.recoverySucceeded
  );
});

test("suite runner: summarizeBlockedMetrics 失败点击不伪造任何验证结果", () => {
  const metrics = summarizeBlockedMetrics([{
    status: "failed",
    blockedPageRecoveries: [
      { ok: false },
      { ok: false, verification: "confirmed" },
      { ok: false, verification: "blocked" },
      { ok: false, verification: "unverified" },
      { ok: "true", verification: "confirmed" }
    ]
  }]);
  assert.deepEqual(metrics, {
    executed: 1,
    blockedCases: 1,
    failed: 1,
    blockedFailures: 1,
    recoveryAttempts: 5,
    recoverySucceeded: 0,
    recoveryConfirmed: 0,
    recoveryBlocked: 0,
    recoveryUnverified: 0
  });
});

test("suite runner: onStepEvent 抛错只记观察降级，批次仍 ok", async () => {
  const { runtime, run } = await setup({ cases: [nativeCase()] });
  const device = nativeDevice("11111111-1111-1111-1111-111111111111");
  runtime.iosDevice = async () => device;
  const report = await run({
    deviceSerial: device.serial,
    onStepEvent: () => {
      throw new Error("event-sink-down");
    }
  });
  assert.equal(report.ok, true);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
  assert.equal(report.warned, 0);
  assert.equal(report.unknownAssertionCounters, 0);
  const traceId = report.cases[0].traceId;
  const native = JSON.parse(
    fs.readFileSync(path.join(runtime.traceDir(traceId), "native-ios.json"), "utf8")
  );
  assert.ok(native.observationErrors.some((entry) => entry.includes("event-sink-down")));
});

test("suite runner: onTracePoll 抛错只记日志，批次仍 ok", async () => {
  const { run } = await setup({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const report = await run({
    deviceSerial: "emulator-5554",
    onTracePoll: () => {
      throw new Error("poll-sink-down");
    }
  });
  assert.equal(report.ok, true);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 0);
});

test("suite runner: Android 提交前剔除 iOS 脚本断言块，iOS 保留", async () => {
  const taskDesc =
    'run case\n脚本断言（供 iOS 执行器自动核对，执行时无需处理）：【AOS-EXPECT】{"steps":[]}';
  const statuses = { "trace-1": { status: "completed" } };

  const android = await setup({ cases: [caseEntry(1, { taskDesc })], statuses });
  await android.run({ deviceSerial: "emulator-5554" });
  const androidCall = android.proxy.calls.find((call) => call.name === "mobile_run_task");
  assert.ok(androidCall);
  assert.ok(!String(androidCall.args.task_desc).includes("【AOS-EXPECT】"), "Android 无 iOS 断言块");
  assert.ok(!String(androidCall.args.task_desc).includes("iOS 执行器"), "Android 无 iOS 专属提示");
  assert.match(String(androidCall.args.task_desc), /run case/);

  assert.ok(
    taskDescForTarget(taskDesc, "12345678-1234-1234-1234-123456789012").includes("【AOS-EXPECT】"),
    "iOS 模拟器保留脚本断言"
  );
  assert.ok(
    taskDescForTarget(taskDesc, "00008110-001A2C3E0E91801E").includes("【AOS-EXPECT】"),
    "iOS 真机保留脚本断言"
  );
  assert.ok(!taskDescForTarget(taskDesc, null).includes("【AOS-EXPECT】"), "无设备缺省按 Android 剔除");
});

test("suite runner: onTracePoll 只读轮询快照（Session 增量观察）", async () => {
  const { run } = await setup({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const events = [];
  const report = await run({
    deviceSerial: "emulator-5554",
    onTracePoll: (event) => {
      events.push(event);
    }
  });
  assert.equal(report.ok, true);
  assert.equal(report.warned, 0);
  assert.ok(events.length > 0);
  assert.equal(events[0].traceId, "trace-1");
  assert.ok(events.some((event) => event.status === "completed"));
});

test("suite runner: Android app_path 只在套件开始安装一次，用例不再携带 app_path", async () => {
  const installs = [];
  const { proxy, run } = await setup({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" }
    }
  });

  const report = await run({
    deviceSerial: "emulator-5554",
    appPath: "/tmp/app-under-test.apk",
    installAndroidApp: async (env, serial, apkPath) => {
      installs.push({ serial, apkPath });
      return { ok: true, output: "Success" };
    }
  });

  assert.equal(report.ok, true);
  assert.equal(report.passed, 2);
  assert.deepEqual(installs, [{ serial: "emulator-5554", apkPath: "/tmp/app-under-test.apk" }]);
  const submissions = proxy.calls.filter((call) => call.name === "mobile_run_task");
  assert.equal(submissions.length, 2);
  assert.ok(
    submissions.every((call) => !("app_path" in call.args)),
    "用例内绝不能再把 app_path 交给 Artemis（其安装冲突会卸载清数据）"
  );
});

test("suite runner: Android 安装失败立即中止，绝不卸载/清数据", async () => {
  const { proxy, run } = await setup({ cases: [caseEntry(1)] });

  const report = await run({
    deviceSerial: "emulator-5554",
    appPath: "/tmp/app-under-test.apk",
    installAndroidApp: async () => ({
      ok: false,
      error: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]"
    })
  });

  assert.equal(report.ok, false);
  assert.match(report.error, /不会卸载\/清空应用数据/);
  assert.equal(report.executed, 0);
  assert.equal(proxy.calls.filter((call) => call.name === "mobile_run_task").length, 0);
});

test("suite runner: secret 占位符提交前替换，台账保留模板", async () => {
  const { runtime, store, proxy, run } = await setup({
    cases: [caseEntry(1, { taskDesc: "注册邮箱 <secret:reg_email>，密码 <secret:reg_password>" })],
    statuses: { "trace-1": { status: "completed" } }
  });

  const report = await run({
    secrets: [
      { alias: "reg_email", value: "qa@example.com", kind: "account" },
      { alias: "reg_password", value: "Secret@123", kind: "password" }
    ]
  });

  assert.equal(report.ok, true);
  const submission = proxy.calls.find((call) => call.name === "mobile_run_task");
  assert.equal(submission.args.task_desc, "注册邮箱 qa@example.com，密码 Secret@123");
  const tasks = await store.listTasks(runtime.project.rootDir, 10);
  assert.match(tasks[0].taskDesc, /<secret:reg_email>/, "台账保留模板，不落明文");
  assert.doesNotMatch(tasks[0].taskDesc, /qa@example\.com/);
});

test("suite runner: 缺少 secret 字段直接失败（data-environment），不提交 Artemis", async () => {
  const { proxy, run } = await setup({
    cases: [caseEntry(1, { taskDesc: "手机号 <secret:reg_phone>" })],
    statuses: { "trace-1": { status: "completed" } }
  });

  const report = await run({ secrets: [] });
  assert.equal(report.executed, 1);
  assert.equal(report.failed, 1);
  assert.match(report.cases[0].error, /测试资料缺少字段：reg_phone/);
  assert.equal(report.cases[0].failure.domain, "data-environment");
  assert.equal(proxy.calls.filter((call) => call.name === "mobile_run_task").length, 0);
});

test("suite runner: repeated chat retries fail fast with a proxy hint", async () => {
  const { runtime, run } = await setup({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "running" } }
  });
  const traceDir = runtime.traceDir("trace-1");
  fs.mkdirSync(traceDir, { recursive: true });
  fs.writeFileSync(
    path.join(traceDir, "stderr.log"),
    Array.from({ length: 4 }, () =>
      "INFO:openai._base_client:Retrying request to /chat/completions in 0.4 seconds"
    ).join("\n"),
    "utf-8"
  );
  const report = await run({ pollTimeoutMs: 500 });
  assert.match(report.cases[0].error ?? "", /NO_PROXY|持续重试/);
  assert.equal(report.cases[0].status, "failed");
});

test("suite runner: uploads failure evidence when the store supports it", async () => {
  const store = new MemoryStore();
  const uploads = [];
  const { runtime, run } = await setup({
    store,
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "failed", error: "assert mismatch" } }
  });
  runtime.store.uploadTaskEvidence = async (input) => {
    uploads.push(input);
    return { saved: [] };
  };
  const traceDir = runtime.traceDir("trace-1");
  fs.mkdirSync(traceDir, { recursive: true });
  fs.writeFileSync(path.join(traceDir, "stderr.log"), "assert mismatch", "utf-8");
  await run({ regressionTaskId: "task-1", pollTimeoutMs: 200 });
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].taskId, "task-1");
  assert.equal(uploads[0].caseId, "case-1");
  assert.deepEqual(uploads[0].files.map((file) => file.name).sort(), [
    "execution-evidence.json",
    "stderr.log"
  ]);
});

test("suite runner: task reset policy overrides project env", async () => {
  const { resetOptions, run } = await setup({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  await run({ lockedAppPackage: "com.example.app", resetPolicy: "none" });
  assert.equal(resetOptions.length, 1);
  assert.equal(resetOptions[0].env.AOS_RESET_POLICY, "none");
});

test("suite runner: data lease uses the sequenced secret value", async () => {
  const leaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-lease-seq-"));
  const leaseFile = path.join(leaseDir, "leases.json");
  try {
    const { run } = await setup({
      baseEnv: { ...process.env, AOS_DATA_LEASE_FILE: leaseFile },
      cases: [caseEntry(1, { taskDesc: "email <secret:reg_email>" })],
      statuses: { "trace-1": { status: "completed" } }
    });
    const report = await run({
      secrets: [
        { alias: "reg_email", value: "qa+202@example.com", kind: "account" },
        { alias: "reg_email_confirm", value: "qa+202@example.com", kind: "account" }
      ]
    });
    assert.equal(report.passed, 1);
    const state = JSON.parse(fs.readFileSync(leaseFile, "utf8"));
    assert.equal(state.leases.length, 1, "same value must be leased once");
    assert.ok(
      state.leases.some((lease) => lease.value === "qa+203@example.com"),
      "lease must use the sequenced value"
    );
    assert.equal(
      state.leases.some((lease) => lease.value === "qa+202@example.com"),
      false,
      "lease must not use the pre-sequence value"
    );
  } finally {
    fs.rmSync(leaseDir, { recursive: true, force: true });
  }
});

test("suite runner: uploads execution evidence for passed cases", async () => {
  const store = new MemoryStore();
  const uploads = [];
  const { runtime, run } = await setup({
    store,
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  runtime.store.uploadTaskEvidence = async (input) => {
    uploads.push(input);
    return { saved: [] };
  };
  await run({ regressionTaskId: "task-1", pollTimeoutMs: 200 });
  assert.equal(uploads.length, 1);
  assert.deepEqual(uploads[0].files.map((file) => file.name), ["execution-evidence.json"]);
});

test("suite runner: center data lease is used before the local file", async () => {
  const store = new MemoryStore();
  const allocated = [];
  const released = [];
  const { runtime, run } = await setup({
    store,
    cases: [caseEntry(1, { taskDesc: "email <secret:reg_email>" })],
    statuses: { "trace-1": { status: "completed" } }
  });
  runtime.store.allocateDataLease = async (input) => {
    allocated.push(input);
    return {
      id: "center-lease-1",
      resource: input.resource,
      value: input.value,
      taskId: input.taskId,
      provider: "center",
      riskLevel: "low",
      cooldownMs: 0,
      leasedAt: "2026-11-16T00:00:00.000Z",
      releasedAt: null,
      cooldownUntil: null
    };
  };
  runtime.store.releaseDataLease = async (input) => {
    released.push(input);
    return {
      id: input.leaseId,
      resource: "email",
      value: "qa+203@example.com",
      taskId: input.taskId,
      provider: "center",
      riskLevel: "low",
      cooldownMs: 0,
      leasedAt: "2026-11-16T00:00:00.000Z",
      releasedAt: "2026-11-16T00:00:01.000Z",
      cooldownUntil: null
    };
  };
  const report = await run({
    regressionTaskId: "task-1",
    secrets: [
      { alias: "reg_email", value: "qa+202@example.com", kind: "account" },
      { alias: "reg_email_confirm", value: "qa+202@example.com", kind: "account" }
    ]
  });
  assert.equal(report.passed, 1);
  assert.equal(allocated.length, 1);
  assert.equal(allocated[0].value, "qa+203@example.com");
  assert.equal(released.length, 1);
  assert.equal(released[0].leaseId, "center-lease-1");
});

test("suite runner: evidence upload failure writes an audit event", async () => {
  const store = new MemoryStore();
  const { runtime, run } = await setup({
    store,
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  runtime.store.uploadTaskEvidence = async () => {
    throw new Error("upload boom");
  };
  const report = await run({ regressionTaskId: "task-1", pollTimeoutMs: 200 });
  assert.equal(report.passed, 1);
  const audit = await store.listAudit(runtime.project.rootDir, { domain: "evidence" });
  assert.ok(
    audit.some(
      (event) => event.action === "upload-failed" && event.result === "failed"
    )
  );
});

test("suite runner: awaits evidence upload before the run completes", async () => {
  const store = new MemoryStore();
  let uploadStarted = false;
  let releaseUpload;
  const gate = new Promise((resolve) => {
    releaseUpload = resolve;
  });
  const { runtime, run } = await setup({
    store,
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  runtime.store.uploadTaskEvidence = async () => {
    uploadStarted = true;
    await gate;
    return { saved: [] };
  };
  let runResolved = false;
  const runPromise = run({ regressionTaskId: "task-1", pollTimeoutMs: 200 }).then((report) => {
    runResolved = true;
    return report;
  });
  const deadline = Date.now() + 2000;
  while (!uploadStarted && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(uploadStarted, true, "upload was not called");
  assert.equal(runResolved, false, "run finished before upload settled");
  releaseUpload();
  const report = await runPromise;
  assert.equal(report.passed, 1);
});

test("suite runner: CRITICAL ERROR in stderr fails fast instead of waiting for timeout", async () => {
  const { runtime, run } = await setup({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "running" } }
  });
  const traceDir = runtime.traceDir("trace-1");
  fs.mkdirSync(traceDir, { recursive: true });
  fs.writeFileSync(
    path.join(traceDir, "stderr.log"),
    "INFO:openai._base_client:Retrying request\n" +
      "CRITICAL ERROR during task execution: LLMExhaustedError: Connection error.\n",
    "utf-8"
  );
  const report = await run({ pollTimeoutMs: 200 });
  assert.equal(report.failed, 1);
  assert.match(report.cases[0].error ?? "", /Connection error/);
  assert.equal(report.cases[0].status, "failed");
});

test("suite runner: runs all cases, resets per case and writes the ledger", async () => {
  const { dir, store, resetCalls, run } = await setup({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": { status: "completed", notes_dir: "/notes/1", stderr_log: "/err/1" },
      "trace-2": { status: "completed" }
    }
  });

  const report = await run({ lockedAppPackage: "com.example.app" });
  assert.equal(report.ok, true);
  assert.equal(report.total, 2);
  assert.equal(report.executed, 2);
  assert.equal(report.passed, 2);
  assert.equal(report.failed, 0);
  assert.equal(report.skipped, 0);
  assert.equal(report.cases[0].evidence.notesDir, "/notes/1");
  assert.equal(report.cases[0].evidence.stderrLog, "/err/1");
  assert.equal(report.cases[0].failure, null);
  assert.equal(resetCalls.length, 2);
  assert.equal(resetCalls[0].packageName, "com.example.app");

  const tasks = await store.listTasks(dir, 10);
  assert.equal(tasks.length, 2);
  assert.deepEqual(
    tasks.map((task) => task.caseId).sort(),
    ["case-1", "case-2"]
  );
  assert.ok(tasks.every((task) => task.status === "completed"));
  assert.ok(tasks.every((task) => task.finishedAt));
});

test("suite runner: keeps going after a failing case and keeps failure evidence", async () => {
  const { run } = await setup({
    cases: [caseEntry(1), caseEntry(2), caseEntry(3)],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": {
        status: "failed",
        error: "assert mismatch",
        test_summary: {
          task_status: "failed",
          failed_items: [{ item_text: "checkout", kind: "assert", evidence: "text mismatch" }]
        }
      },
      "trace-3": { status: "completed" }
    }
  });

  const report = await run();
  assert.equal(report.executed, 3);
  assert.equal(report.passed, 2);
  assert.equal(report.failed, 1);
  assert.equal(report.cases[1].status, "failed");
  assert.equal(report.cases[1].error, "assert mismatch");
  assert.equal(report.cases[1].testSummary.failedItems.length, 1);
  assert.equal(report.cases[1].failure.domain, "behavior-or-design");
  assert.equal(report.cases[1].failure.confidence, "high");
  assert.equal(report.cases[2].status, "passed");
  assert.equal(report.cases[2].failure, null);
});

test("suite runner: exploration-only failures classify as design-inference with script provenance", async () => {
  const exploreCase = caseEntry(1, {
    preconditions: [],
    expectations: [
      { screen: "门市", hints: [], provenance: "inferred", confidence: "low", kind: "explore" }
    ]
  });
  const { run } = await setup({
    cases: [exploreCase],
    statuses: {
      "trace-1": {
        status: "failed",
        error: "assert mismatch",
        test_summary: {
          task_status: "failed",
          failed_items: [{ item_text: "未到达门市", kind: "assert", evidence: "no target screen" }]
        }
      }
    }
  });

  const report = await run();
  assert.equal(report.cases[0].status, "failed");
  assert.equal(report.cases[0].failure.domain, "design-inference");
  assert.equal(report.cases[0].failure.confidence, "high");
  assert.deepEqual(report.cases[0].scriptProvenance, { asserts: 0, explores: 1 });
});

test("suite runner: stopOnFailure breaks the run and reports skipped", async () => {
  const { run } = await setup({
    cases: [caseEntry(1), caseEntry(2), caseEntry(3)],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "failed", error: "boom" }
    }
  });

  const report = await run({ stopOnFailure: true });
  assert.equal(report.executed, 2);
  assert.equal(report.skipped, 1);
  assert.equal(report.cases.length, 2);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 1);
});

test("suite runner: no device surfaces an explicit error and records failed rows", async () => {
  const { dir, store, run } = await setup({
    cases: [caseEntry(1), caseEntry(2)],
    runError: "device not found"
  });

  const report = await run();
  assert.equal(report.ok, false);
  assert.match(report.error, /device not found/);
  assert.equal(report.executed, 2);
  assert.ok(report.cases.every((entry) => entry.status === "submit-error"));
  assert.ok(report.cases.every((entry) => entry.failure.domain === "environment"));
  assert.ok(report.cases.every((entry) => entry.failure.confidence === "high"));

  const tasks = await store.listTasks(dir, 10);
  assert.equal(tasks.length, 2);
  assert.ok(tasks.every((task) => task.status === "failed"));
  assert.ok(tasks.every((task) => task.caseId));
});

test("suite runner: degraded reset does not block and stays visible", async () => {
  const { run } = await setup({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } },
    reset: (request) => ({
      ok: false,
      reason: "device-offline",
      message: "device offline",
      serial: request.serial ?? null,
      adb: { path: "adb", source: "path" },
      commands: []
    })
  });

  const report = await run({ lockedAppPackage: "com.example.app" });
  assert.equal(report.passed, 1);
  assert.equal(report.cases[0].reset.reason, "device-offline");
});

test("suite runner: poll timeout marks the case as timeout", async () => {
  const { run, proxy } = await setup({ cases: [caseEntry(1)], statuses: {} });
  let clock = 0;
  const report = await run({
    pollTimeoutMs: 100,
    pollIntervalMs: 10,
    now: () => (clock += 50)
  });

  assert.equal(report.cases[0].status, "timeout");
  assert.match(report.cases[0].error, /超时/);
  assert.equal(report.cases[0].failure.domain, "case-defect");
  assert.equal(report.cases[0].failure.confidence, "medium");
  assert.ok(
    proxy.calls.some(
      (call) => call.name === "mobile_manage_task" && call.args.action === "stop"
    ),
    "超时后应停止 Artemis 子任务，避免孤儿进程占用设备"
  );
  assert.equal(report.passed, 0);
  assert.equal(report.failed, 1);
  assert.equal(report.ok, true);
});

test("suite runner: linked crash records classify the failure as app defect", async () => {
  const { runtime, run } = await setup({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "failed", error: "process crashed" } }
  });
  const record = {
    id: "crash-deadbeef",
    kind: "java",
    package: "com.example.app",
    attribution: "process-line",
    exceptionClass: "java.lang.IllegalStateException",
    message: "boom",
    rootCauseClass: "java.lang.IllegalStateException",
    topFrame: "com.example.app.Main.onCreate(Main.java:1)",
    signatureBasis: "sig",
    source: "crash-buffer",
    deviceSerial: null,
    occurredAt: null,
    capturedAt: "2026-10-02T00:00:00.000Z",
    occurrences: 1,
    outcomeCounts: { failed: 1 },
    firstSeenAt: "2026-10-02T00:00:00.000Z",
    lastSeenAt: "2026-10-02T00:00:00.000Z",
    traceIds: ["trace-1"]
  };
  fs.mkdirSync(runtime.crashStore.dirPath, { recursive: true });
  fs.writeFileSync(
    path.join(runtime.crashStore.dirPath, "index.json"),
    JSON.stringify({ version: 1, records: [record] })
  );

  const report = await run();
  assert.equal(report.cases[0].failure.domain, "app-defect");
  assert.equal(report.cases[0].failure.confidence, "high");
  assert.deepEqual(report.cases[0].failure.evidence, ["crash-deadbeef"]);
});

function writeErrorCodes(runtime, codes) {
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(path.join(designDir, "error-codes.json"), JSON.stringify({ version: 1, codes }));
}

test("suite runner: unhandled API errors classify as api-error and persist an artifact", async () => {
  const { runtime, run } = await setup({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": {
        status: "completed",
        device_serial: "emulator-5554",
        start_time: 1700000000,
        end_time: 1700000010
      },
      "trace-2": {
        status: "failed",
        error: "assert mismatch",
        device_serial: "emulator-5554",
        start_time: 1700000020,
        end_time: 1700000032,
        test_summary: {
          task_status: "failed",
          failed_items: [{ item_text: "校验金额", evidence: "expected 42 got 41" }]
        }
      }
    }
  });
  writeErrorCodes(runtime, {
    AUTH_401: { match: "HTTP\\s*401", handler: "relogin", expect: "跳转登录页", handledPattern: "AuthInterceptor" }
  });
  const collected = [];
  const report = await run({
    logcatCollector: async (request) => {
      collected.push(request);
      return {
        status: "ok",
        serial: "emulator-5554",
        clockWarning: false,
        text:
          request.windowStartMs === 1700000020 * 1000
            ? "10-02 04:11:42.319  1000  1000 E Api: HTTP 401 Unauthorized"
            : "10-02 04:11:40.000  1000  1000 I OkHttp: 200 OK"
      };
    }
  });

  assert.equal(collected.length, 2, "each terminal case collects its own window");
  const failed = report.cases[1];
  assert.equal(failed.failure.domain, "api-error");
  assert.deepEqual(failed.apiErrors.map((entry) => [entry.code, entry.verdict]), [["AUTH_401", "unhandled"]]);
  assert.equal(failed.apiErrorsDegraded, null);
  assert.equal(report.cases[0].status, "passed");
  assert.deepEqual(report.cases[0].apiErrors, []);
  assert.equal(report.apiErrorCatalog.rules, 1);

  const artifact = JSON.parse(
    fs.readFileSync(path.join(runtime.traceDir("trace-2"), "api-errors.json"), "utf-8")
  );
  assert.equal(artifact.errors[0].code, "AUTH_401");
  assert.equal(artifact.degraded, null);
});

test("suite runner: failOnApiErrors turns handled-only passes red, default does not", async () => {
  const build = async () =>
    setup({
      cases: [caseEntry(1)],
      statuses: {
        "trace-1": {
          status: "completed",
          device_serial: "emulator-5554",
          start_time: 1700000000,
          end_time: 1700000010
        }
      }
    });
  const collector = async () => ({
    status: "ok",
    serial: "emulator-5554",
    clockWarning: false,
    text: "10-02 04:11:42.319  1000  1000 E Api: HTTP 401 Unauthorized"
  });

  const first = await build();
  writeErrorCodes(first.runtime, {
    AUTH_401: { match: "HTTP\\s*401", handler: "relogin", handledPattern: "AuthInterceptor" }
  });
  const evidenceOnly = await first.run({ logcatCollector: collector });
  assert.equal(evidenceOnly.passed, 1, "unhandled API errors are evidence by default");
  assert.equal(evidenceOnly.cases[0].apiErrors[0].verdict, "unhandled");

  const second = await build();
  writeErrorCodes(second.runtime, {
    AUTH_401: { match: "HTTP\\s*401", handler: "relogin", handledPattern: "AuthInterceptor" }
  });
  const blocked = await second.run({ logcatCollector: collector, failOnApiErrors: true });
  assert.equal(blocked.passed, 0);
  assert.equal(blocked.cases[0].status, "failed");
  assert.match(blocked.cases[0].error, /未处理的 API 错误/);
  assert.equal(blocked.cases[0].failure.domain, "api-error");
});

test("suite runner: handled API errors stay evidence; missing registry degrades without collecting", async () => {
  const handled = await setup({
    cases: [caseEntry(1)],
    statuses: {
      "trace-1": {
        status: "completed",
        device_serial: "emulator-5554",
        start_time: 1700000000,
        end_time: 1700000010
      }
    }
  });
  writeErrorCodes(handled.runtime, {
    AUTH_401: { match: "HTTP\\s*401", handler: "relogin", handledPattern: "AuthInterceptor" }
  });
  const report = await handled.run({
    logcatCollector: async () => ({
      status: "ok",
      serial: "emulator-5554",
      clockWarning: false,
      text: "10-02 04:11:42.319  1000  1000 E Api: HTTP 401 Unauthorized\n10-02 04:11:42.320  1000  1000 I AuthInterceptor: redirect to login"
    })
  });
  assert.equal(report.cases[0].status, "passed");
  assert.equal(report.cases[0].apiErrors[0].verdict, "handled");

  const noRegistry = await setup({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed", start_time: 1700000000, end_time: 1700000010 } }
  });
  let calls = 0;
  const degraded = await noRegistry.run({
    logcatCollector: async () => {
      calls += 1;
      return { status: "ok", serial: null, text: "", clockWarning: false };
    }
  });
  assert.equal(calls, 0);
  assert.equal(degraded.cases[0].apiErrorsDegraded, "registry-missing");
  assert.equal(degraded.apiErrorCatalog.rules, 0);
});

test("suite runner -> report: logcat API errors reach the exported report", async () => {
  const { runtime, run } = await setup({
    cases: [caseEntry(1)],
    statuses: {
      "trace-1": {
        status: "failed",
        error: "assert mismatch",
        device_serial: "emulator-5554",
        start_time: 1700000000,
        end_time: 1700000010,
        test_summary: {
          task_status: "failed",
          failed_items: [{ item_text: "登录", evidence: "请先登录后重试" }]
        }
      }
    }
  });
  writeErrorCodes(runtime, {
    AUTH_401: { match: "HTTP\\s*401", handler: "relogin", handledPattern: "AuthInterceptor" }
  });
  const report = await run({
    logcatCollector: async () => ({
      status: "ok",
      serial: "emulator-5554",
      clockWarning: false,
      text: "10-02 04:11:42.319  1000  1000 E Api: HTTP 401 Unauthorized"
    })
  });
  assert.equal(report.cases[0].failure.domain, "api-error");

  const exported = await buildRunReport(runtime, { save: true, stamp: "e2e" });
  const exportedCase = exported.cases[0];
  assert.equal(exportedCase.failure.domain, "api-error");
  assert.equal(exportedCase.apiErrors[0].code, "AUTH_401");
  assert.match(fs.readFileSync(exported.saved.junit, "utf-8"), /api_error: AUTH_401/);
});

function blockedObservation(overrides = {}) {
  return {
    ruleId: "android-permission",
    kind: "permission",
    summary: "允许获取位置信息",
    package: "com.google.android.permissioncontroller",
    matchedText: "允许获取位置信息",
    firstSeenMs: 1,
    lastSeenMs: 1,
    count: 1,
    ...overrides
  };
}

test("suite runner: 阻塞失败后复位仍阻塞 → 级联隔离跳过剩余用例", async () => {
  const probeCalls = [];
  const { run, resetCalls } = await setup({
    cases: [caseEntry(1), caseEntry(2), caseEntry(3)],
    statuses: { "trace-1": { status: "failed", error: "assert mismatch" } }
  });
  const report = await run({
    deviceSerial: "emulator-5554",
    lockedAppPackage: "com.example.app",
    pollTimeoutMs: 200,
    blockedPageProbe: async ({ serial, nowMs }) => {
      probeCalls.push({ serial, nowMs });
      return { status: "observed", observation: blockedObservation(), signature: "sig-1" };
    }
  });
  assert.equal(report.executed, 1);
  assert.equal(report.passed, 0);
  assert.equal(report.failed, 1);
  assert.equal(report.skipped, 2);
  assert.ok(report.isolation, "设备仍阻塞时必须给出隔离摘要");
  assert.equal(report.isolation.caseId, "case-1");
  assert.equal(report.isolation.ruleId, "android-permission");
  assert.equal(report.isolation.kind, "permission");
  assert.deepEqual(report.isolation.skippedCaseIds, ["case-2", "case-3"]);
  assert.equal(report.cases.length, 1);
  assert.equal(report.cases[0].blockedPages.length, 1);
  assert.equal(report.cases[0].failure.domain, "environment");
  assert.equal(report.cases[0].failure.confidence, "medium");
  assert.deepEqual(report.blockedMetrics, {
    executed: 1,
    blockedCases: 1,
    failed: 1,
    blockedFailures: 1,
    recoveryAttempts: 0,
    recoverySucceeded: 0,
    recoveryConfirmed: 0,
    recoveryBlocked: 0,
    recoveryUnverified: 0
  });
  assert.ok(probeCalls.length >= 2, "用例内探测 + 隔离前复位复测");
  assert.equal(resetCalls.length, 2, "用例开始复位 + 隔离前恢复复位");
  assert.equal(resetCalls[1].packageName, "com.example.app");
});

test("suite runner: 阻塞失败后复位恢复 → 继续执行后续用例", async () => {
  let probes = 0;
  const { run } = await setup({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": { status: "failed", error: "assert mismatch" },
      "trace-2": { status: "completed" }
    }
  });
  const report = await run({
    deviceSerial: "emulator-5554",
    lockedAppPackage: "com.example.app",
    pollTimeoutMs: 200,
    blockedPageProbe: async () => {
      probes += 1;
      return probes === 1
        ? { status: "observed", observation: blockedObservation(), signature: "sig-1" }
        : { status: "observed", observation: null, signature: `sig-${probes}` };
    }
  });
  assert.equal(report.executed, 2);
  assert.equal(report.passed, 1);
  assert.equal(report.failed, 1);
  assert.equal(report.skipped, 0);
  assert.equal(report.isolation, undefined, "恢复后不应隔离");
  assert.equal(report.blockedMetrics.blockedCases, 1);
  assert.equal(report.blockedMetrics.blockedFailures, 1);
  assert.equal(report.blockedMetrics.failed, 1);
});

test("suite runner: AOS_CASCADE_ISOLATION=0 关闭隔离但仍保留阻塞证据", async () => {
  const { run } = await setup({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": { status: "failed", error: "assert mismatch" },
      "trace-2": { status: "completed" }
    },
    baseEnv: { ...process.env, AOS_CASCADE_ISOLATION: "0" }
  });
  const report = await run({
    deviceSerial: "emulator-5554",
    lockedAppPackage: "com.example.app",
    pollTimeoutMs: 200,
    blockedPageProbe: async () => ({
      status: "observed",
      observation: blockedObservation(),
      signature: "sig-1"
    })
  });
  assert.equal(report.executed, 2);
  assert.equal(report.failed, 1);
  assert.equal(report.isolation, undefined);
  assert.equal(report.cases[0].blockedPages.length, 1);
});

test("suite runner: 隔离复测降级（dump 不可用）时不隔离", async () => {
  let probes = 0;
  const { run } = await setup({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": { status: "failed", error: "assert mismatch" },
      "trace-2": { status: "completed" }
    }
  });
  const report = await run({
    deviceSerial: "emulator-5554",
    lockedAppPackage: "com.example.app",
    pollTimeoutMs: 200,
    blockedPageProbe: async () => {
      probes += 1;
      if (probes === 1) {
        return { status: "observed", observation: blockedObservation(), signature: "sig-1" };
      }
      return { status: "unavailable", reason: "device offline" };
    }
  });
  assert.equal(report.executed, 2);
  assert.equal(report.isolation, undefined, "探测降级不得触发隔离");
});
