import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { executeCase } from "../dist/figma/case-runner.js";
import { makeTempDir } from "./helpers.js";

const SIM = "11111111-1111-1111-1111-111111111111";

function node(id, label, value, x, y) {
  return { id, label, value, type: "Button", rect: { x, y, width: 120, height: 44 } };
}

function fakeDevice(initial, onTap = () => initial) {
  let nodes = initial;
  const calls = [];
  return {
    calls,
    serial: SIM,
    platform: "ios",
    capabilities: { back: "none" },
    async size() {
      return { width: 402, height: 874 };
    },
    async nodes() {
      return nodes;
    },
    async tap(x, y) {
      calls.push({ action: "tap", x, y });
      nodes = onTap(x, y, nodes);
    },
    async inputText(text) {
      calls.push({ action: "type", text });
    },
    async swipe() {},
    async launch() {},
    async terminate() {
      return true;
    },
    async openUrl() {},
    async screenshot() {
      return Buffer.from("");
    },
    async handleAlerts() {
      return { handled: 0, tapped: [] };
    }
  };
}

function nativeCase(overrides = {}) {
  return {
    id: "TC_NATIVE",
    name: "iOS native case",
    semanticId: "sem-native",
    displayId: "TC_NATIVE",
    preconditions: [],
    taskDesc: "不应提交给 mobile_run_task",
    screens: ["登录", "首页"],
    feature: null,
    exploreSteps: [],
    hintScreens: [],
    scriptProvenance: { asserts: 1, explores: 0 },
    engine: "native",
    engineReason: null,
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "login_button" },
        expect: { screen: "首页", hints: ["首页"] }
      }
    ],
    ...overrides
  };
}

function runtimeStub(device) {
  const root = makeTempDir("aos-ios-native-case-");
  const calls = [];
  const submissions = [];
  const results = [];
  return {
    root,
    calls,
    submissions,
    results,
    runtime: {
      configDirAbs: root,
      project: { rootDir: root, dotenvValues: {} },
      store: {},
      proxy: {
        isRunning: () => false,
        callTool: async (name) => {
          calls.push(name);
          throw new Error(`不应调用 proxy: ${name}`);
        }
      },
      traceDir: (traceId) => path.join(root, ".artemis", "traces", traceId),
      iosDevice: async () => device,
      recordTaskSubmission: async (entry) => submissions.push(entry),
      recordTaskResult: async (entry) => results.push(entry),
      syncTaskStatuses: async () => {},
      flushCrashScans: async () => {}
    }
  };
}

function contextStub(runtime, overrides = {}) {
  let tick = 1_000;
  return {
    runtime,
    model: null,
    deviceSerial: SIM,
    lockedAppPackage: null,
    appPath: null,
    regressionTaskId: null,
    quarantined: false,
    failOnApiErrors: false,
    apiCatalog: null,
    resetFn: async () => ({
      ok: true,
      serial: SIM,
      adb: { path: null, source: "missing" },
      commands: []
    }),
    iosDeviceWda: null,
    sleep: async () => {},
    now: () => (tick += 100),
    pollIntervalMs: 1,
    pollTimeoutMs: 2_000,
    collectLogcat: async () => ({ status: "unsupported", reason: "test" }),
    collectIosLogs: async () => ({ status: "unsupported", reason: "test" }),
    ...overrides
  };
}

test("case-runner: iOS engine=native 直接走 structured runner，不提交 mobile_run_task", async () => {
  const login = [node("login_button", "登录", "", 20, 200)];
  const home = [node("home_title", "首页", "首页", 20, 40)];
  const device = fakeDevice(login, () => home);
  const { runtime, calls, submissions, results, root } = runtimeStub(device);
  try {
    const outcome = await executeCase(nativeCase(), contextStub(runtime));
    assert.equal(outcome.submitted, true);
    assert.equal(outcome.result.status, "passed");
    assert.equal(outcome.result.engine, "native-ios");
    assert.equal(outcome.result.failure, null);
    assert.ok(outcome.result.traceId);
    assert.deepEqual(calls, [], "不得调用 Artemis proxy");
    assert.equal(submissions.length, 1);
    assert.equal(results.length, 1);
    assert.equal(device.calls[0].action, "tap");
    const traceDir = runtime.traceDir(outcome.result.traceId);
    const status = JSON.parse(fs.readFileSync(path.join(traceDir, "status.json"), "utf8"));
    assert.equal(status.status, "completed");
    assert.equal(status.message, "engine=native-ios");
    const native = JSON.parse(fs.readFileSync(path.join(traceDir, "native-ios.json"), "utf8"));
    assert.equal(native.engine, "native-ios");
    assert.equal(native.status, "passed");
    const evidence = JSON.parse(
      fs.readFileSync(path.join(traceDir, "execution-evidence.json"), "utf8")
    );
    assert.equal(evidence.schemaVersion, 1);
    assert.equal(evidence.platform, "ios");
    assert.equal(evidence.engine, "native-ios");
    assert.equal(evidence.status, "passed");
    assert.equal(evidence.plan.platform, "ios");
    assert.equal(evidence.plan.engine, "native-ios");
    assert.equal(evidence.plan.reset.mode, "reuse");
    assert.equal(evidence.stepsAvailable, true);
    assert.equal(evidence.stepCount, native.steps.length);
    assert.deepEqual(
      evidence.steps.map((step) => [step.index, step.action, step.status]),
      native.steps.map((step) => [step.index, step.action, step.status])
    );
    assert.equal(JSON.stringify(evidence).includes("taskDesc"), false, "跨端证据不写任务描述");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("case-runner: iOS native 断言失败不回退 Artemis", async () => {
  const device = fakeDevice([node("login_button", "登录", "", 20, 200)], () => [
    node("home_title", "错误页", "", 20, 40)
  ]);
  const { runtime, calls, root } = runtimeStub(device);
  try {
    const outcome = await executeCase(nativeCase(), contextStub(runtime));
    assert.equal(outcome.submitted, true);
    assert.equal(outcome.result.status, "failed");
    assert.equal(outcome.result.executionVerdict, "failed");
    assert.deepEqual(outcome.result.assertionFailures, { hard: 1, soft: 0 });
    assert.equal(outcome.result.failure.domain, "behavior-or-design");
    assert.deepEqual(calls, [], "失败也不得重跑 Artemis");
    const statusPath = path.join(runtime.traceDir(outcome.result.traceId), "status.json");
    assert.equal(JSON.parse(fs.readFileSync(statusPath, "utf8")).status, "failed");
    const ax = JSON.parse(
      fs.readFileSync(path.join(runtime.traceDir(outcome.result.traceId), "ax-final.json"), "utf8")
    );
    assert.equal(ax.platform, "ios");
    assert.ok(ax.nodes.some((node) => node.label === "错误页"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("case-runner: iOS native 设备错误归 environment", async () => {
  const device = fakeDevice([]);
  device.nodes = async () => {
    throw new Error("idb connection failed");
  };
  const { runtime, root } = runtimeStub(device);
  try {
    const outcome = await executeCase(nativeCase(), contextStub(runtime));
    assert.equal(outcome.result.status, "failed");
    assert.equal(outcome.result.executionVerdict, "unverified");
    assert.deepEqual(outcome.result.assertionFailures, { hard: 0, soft: 0 });
    assert.equal(outcome.result.failure.domain, "environment");
    const native = JSON.parse(
      fs.readFileSync(path.join(runtime.traceDir(outcome.result.traceId), "native-ios.json"), "utf8")
    );
    assert.ok(Array.isArray(native.observationErrors));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("case-runner: iOS native 执行错误带显式 executionError，供 Session 映射 error", async () => {
  for (const [name, actions, device] of [
    [
      "unsupported",
      [{ stepIndex: 0, action: "back" }],
      fakeDevice([node("login_button", "登录", "", 20, 200)], () => [])
    ],
    [
      "secret",
      [
        {
          stepIndex: 0,
          action: "type",
          target: { kind: "resource-id", value: "password" },
          input: { kind: "secretRef", ref: "missing-secret" }
        }
      ],
      fakeDevice([node("password", "密码", "", 20, 200)], () => [])
    ],
    [
      "device",
      [
        {
          stepIndex: 0,
          action: "tap",
          target: { kind: "resource-id", value: "login_button" }
        }
      ],
      (() => {
        const value = fakeDevice([], () => []);
        value.nodes = async () => {
          throw new Error("idb connection failed");
        };
        return value;
      })()
    ]
  ]) {
    const { runtime, root } = runtimeStub(device);
    try {
      const outcome = await executeCase(
        nativeCase({ actions }),
        contextStub(runtime, { secrets: [] })
      );
      assert.equal(outcome.result.status, "failed", name);
      assert.equal(outcome.result.executionVerdict, "unverified", name);
      assert.deepEqual(
        outcome.result.executionError,
        { signal: "native-execution-error" },
        name
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("case-runner: iOS native 软失败保持 passed，计数/汇总/证据不把 warning 当 passed", async () => {
  const login = [node("login_button", "登录", "", 20, 200)];
  const wrong = [node("home_title", "错误页", "", 20, 40)];
  const device = fakeDevice(login, () => wrong);
  const { runtime, root } = runtimeStub(device);
  try {
    const outcome = await executeCase(
      nativeCase({
        actions: [
          {
            stepIndex: 0,
            action: "tap",
            target: { kind: "resource-id", value: "login_button" },
            expect: { screen: "首页", hints: ["首页"], severity: "soft" }
          },
          {
            stepIndex: 1,
            action: "wait",
            expect: { screen: "首页", severity: "soft" }
          }
        ],
        dependencies: [{ stepIndex: 1, dependsOn: [0] }]
      }),
      contextStub(runtime)
    );
    assert.equal(outcome.result.status, "passed");
    assert.equal(outcome.result.executionVerdict, "passed-with-warnings");
    assert.deepEqual(outcome.result.assertionFailures, { hard: 0, soft: 1 });
    const traceDir = runtime.traceDir(outcome.result.traceId);
    const status = JSON.parse(fs.readFileSync(path.join(traceDir, "status.json"), "utf8"));
    assert.equal(status.status, "completed");
    assert.equal(status.test_summary.passed, 0);
    assert.equal(status.test_summary.failed, 0);
    assert.equal(status.test_summary.inconclusive, 2);
    assert.deepEqual(status.test_summary.failed_items, []);
    const native = JSON.parse(fs.readFileSync(path.join(traceDir, "native-ios.json"), "utf8"));
    assert.deepEqual(
      native.steps.map((step) => [step.index, step.status]),
      [
        [0, "warning"],
        [1, "skipped"]
      ]
    );
    assert.equal(native.softFailures, 1);
    assert.equal(native.hardFailures, 0);
    const evidence = JSON.parse(fs.readFileSync(path.join(traceDir, "execution-evidence.json"), "utf8"));
    assert.equal(evidence.status, "passed");
    assert.equal(evidence.executionVerdict, "passed-with-warnings");
    assert.deepEqual(evidence.assertionFailures, { hard: 0, soft: 1 });
    assert.equal(evidence.steps[0].severity, "soft");
    assert.equal(evidence.steps[0].status, "warning");
    assert.equal(evidence.steps[1].status, "skipped");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("case-runner: session native finish 截图/AX 证据安全，截图失败只降级", async () => {
  const login = [node("login_button", "登录", "", 20, 200)];
  const spacedSecret = "Pwd12345".split("").join("\u2006");
  const home = [node("home_title", "首页", `${spacedSecret} abc`, 20, 40)];
  const device = fakeDevice(login, () => home);
  device.screenshot = async () => Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const { runtime, root } = runtimeStub(device);
  let degradedRoot = null;
  const events = [];
  const session = {
    sessionId: "sess-1",
    attemptId: "attempt-1",
    planId: "plan-1",
    planRevision: 2,
    planStepIdByIndex: { 0: "step-login" }
  };
  try {
    const outcome = await executeCase(
      nativeCase(),
      contextStub(runtime, {
        session,
        secrets: [
          { alias: "pwd", label: "密码", value: "Pwd12345", kind: "password" },
          { alias: "short", label: "短密钥", value: "abc", kind: "other" }
        ],
        onStepEvent: (event) => {
          events.push(event);
        }
      })
    );
    assert.equal(outcome.result.status, "passed");
    const finish = events.find((event) => event.phase === "finish");
    assert.ok(finish);
    assert.equal(finish.caseId, "TC_NATIVE");
    assert.equal(finish.traceId, outcome.result.traceId);
    assert.equal(finish.status, "passed");
    assert.equal(finish.screenshotPath, "session-steps/step-0.png");
    assert.equal(finish.axPath, "session-steps/step-0-ax.json");
    assert.ok(finish.axSummary.includes("首页"));
    assert.equal(finish.axSummary.includes("Pwd12345"), false, "事件不落 secret");
    assert.equal(finish.axSummary.includes(spacedSecret), false, "事件不落逐字分隔 secret");
    assert.equal(finish.axSummary.includes("abc"), false, "短 secret 也不落事件");
    assert.equal("input" in finish, false);
    assert.equal("target" in finish, false);
    const traceDir = runtime.traceDir(outcome.result.traceId);
    assert.ok(fs.existsSync(path.join(traceDir, finish.screenshotPath)));
    const evidence = JSON.parse(fs.readFileSync(path.join(traceDir, "execution-evidence.json"), "utf8"));
    assert.deepEqual(evidence.session, {
      sessionId: "sess-1",
      attemptId: "attempt-1",
      planId: "plan-1"
    });
    assert.equal(evidence.steps[0].stepId, "step-login");
    assert.equal(evidence.steps[0].planRevision, 2);
    assert.equal(evidence.steps[0].screenshot, "session-steps/step-0.png");
    assert.equal(evidence.steps[0].axPath, finish.axPath);
    const evidenceJson = JSON.stringify(evidence);
    const axJson = fs.readFileSync(path.join(traceDir, finish.axPath), "utf8");
    for (const secret of ["Pwd12345", spacedSecret, "abc"]) {
      assert.equal(evidenceJson.includes(secret), false, `证据不落 secret: ${secret}`);
      assert.equal(axJson.includes(secret), false, `AX 不落 secret: ${secret}`);
    }

    const degradedDevice = fakeDevice(login, () => home);
    degradedDevice.screenshot = async () => {
      throw new Error("screenshot down");
    };
    const degradedRuntime = runtimeStub(degradedDevice);
    degradedRoot = degradedRuntime.root;
    const degraded = await executeCase(
      nativeCase(),
      contextStub(degradedRuntime.runtime, { session, onStepEvent: () => {} })
    );
    assert.equal(degraded.result.status, "passed", JSON.stringify(degraded.result));
    assert.equal(degraded.result.executionVerdict, "passed");
    const degradedDir = degradedRuntime.runtime.traceDir(degraded.result.traceId);
    const native = JSON.parse(fs.readFileSync(path.join(degradedDir, "native-ios.json"), "utf8"));
    assert.ok(native.observationErrors.some((entry) => entry.includes("screenshot")));
    const degradedEvidence = JSON.parse(
      fs.readFileSync(path.join(degradedDir, "execution-evidence.json"), "utf8")
    );
    assert.ok(
      degradedEvidence.observationErrors.some((entry) => entry.includes("screenshot"))
    );
    assert.equal(degradedEvidence.steps[0].screenshot, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    if (degradedRoot !== null) fs.rmSync(degradedRoot, { recursive: true, force: true });
  }
});

test("case-runner: 无 expect 步骤最低断言命中加载态/前台丢失 → environment 阻塞域", async () => {
  const spinnerNode = {
    id: "spinner",
    label: "",
    value: "",
    type: "ActivityIndicator",
    rect: { x: 10, y: 10, width: 32, height: 32 }
  };
  const loadingDevice = fakeDevice([node("go", "去首页", "", 20, 200), spinnerNode]);
  const loadingStub = runtimeStub(loadingDevice);
  try {
    const outcome = await executeCase(
      nativeCase({
        actions: [{ stepIndex: 0, action: "tap", target: { kind: "resource-id", value: "go" } }]
      }),
      contextStub(loadingStub.runtime, { pollTimeoutMs: 40 })
    );
    assert.equal(outcome.result.status, "failed", JSON.stringify(outcome.result));
    assert.match(outcome.result.error, /loading-state:still-loading/);
    assert.equal(outcome.result.failure.domain, "environment");
    assert.equal(outcome.result.failure.confidence, "medium");
    assert.deepEqual(outcome.result.assertionFailures, { hard: 1, soft: 0 });
  } finally {
    fs.rmSync(loadingStub.root, { recursive: true, force: true });
  }

  const staticDevice = fakeDevice([node("go", "去首页", "", 20, 200)]);
  staticDevice.foregroundApp = async () => "com.other.app";
  const { runtime, root } = runtimeStub(staticDevice);
  try {
    const outcome = await executeCase(
      nativeCase({
        actions: [{ stepIndex: 0, action: "tap", target: { kind: "resource-id", value: "go" } }]
      }),
      contextStub(runtime, { lockedAppPackage: "com.demo.app" })
    );
    assert.equal(outcome.result.status, "failed", JSON.stringify(outcome.result));
    assert.match(outcome.result.error, /foreground-lost:com\.other\.app/);
    assert.equal(outcome.result.failure.domain, "environment");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("case-runner: 最低校验未验证贯穿状态、计数与落盘证据，不冒充应用缺陷", async () => {
  const device = fakeDevice([node("go", "去首页", "", 20, 200)]);
  device.foregroundApp = async () => { throw new Error("wda unavailable"); };
  const { runtime, root, submissions } = runtimeStub(device);
  try {
    const outcome = await executeCase(
      nativeCase({
        actions: [
          { stepIndex: 0, action: "wait", timeoutMs: 1, expect: { hints: ["去首页"] } },
          { stepIndex: 1, action: "wait", timeoutMs: 1 },
          { stepIndex: 2, action: "tap", target: { kind: "resource-id", value: "go" } }
        ]
      }),
      contextStub(runtime, { lockedAppPackage: "com.demo.app" })
    );
    assert.equal(outcome.result.status, "failed");
    assert.equal(outcome.result.executionVerdict, "unverified");
    assert.equal(outcome.result.executionError, undefined);
    assert.deepEqual(outcome.result.assertionFailures, { hard: 0, soft: 0 });
    assert.equal(outcome.result.failure.domain, "environment");
    assert.match(outcome.result.failure.reason, /未验证/);
    assert.equal(outcome.result.testSummary.passed, 1);
    assert.equal(outcome.result.testSummary.failed, 0);
    assert.equal(outcome.result.testSummary.unchecked, 2);
    assert.deepEqual(device.calls, []);
    assert.equal(submissions[0].status, "failed");
    const traceDir = runtime.traceDir(outcome.result.traceId);
    const native = JSON.parse(fs.readFileSync(path.join(traceDir, "native-ios.json"), "utf8"));
    assert.equal(native.status, "unverified");
    assert.equal(native.steps[1].error, "foreground-unavailable");
    const evidence = JSON.parse(fs.readFileSync(path.join(traceDir, "execution-evidence.json"), "utf8"));
    assert.equal(evidence.executionVerdict, "unverified");
    assert.equal(evidence.steps[1].status, "unverified");
    const status = JSON.parse(fs.readFileSync(path.join(traceDir, "status.json"), "utf8"));
    assert.equal(status.test_summary.unchecked, 2);
    assert.equal(status.test_summary.failed, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("case-runner: AOS_STRUCTURED_MIN_CHECK=0 关闭无 expect 最低断言", async () => {
  const spinnerNode = {
    id: "spinner",
    label: "",
    value: "",
    type: "ActivityIndicator",
    rect: { x: 10, y: 10, width: 32, height: 32 }
  };
  const device = fakeDevice([node("go", "去首页", "", 20, 200), spinnerNode]);
  const { runtime, root } = runtimeStub(device);
  const previous = process.env.AOS_STRUCTURED_MIN_CHECK;
  process.env.AOS_STRUCTURED_MIN_CHECK = "0";
  try {
    const outcome = await executeCase(
      nativeCase({
        actions: [{ stepIndex: 0, action: "tap", target: { kind: "resource-id", value: "go" } }]
      }),
      contextStub(runtime, { pollTimeoutMs: 40 })
    );
    assert.equal(outcome.result.status, "passed", JSON.stringify(outcome.result));
  } finally {
    if (previous === undefined) delete process.env.AOS_STRUCTURED_MIN_CHECK;
    else process.env.AOS_STRUCTURED_MIN_CHECK = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
