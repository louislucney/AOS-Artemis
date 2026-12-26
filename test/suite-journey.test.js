import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import { runGeneratedTests } from "../dist/figma/suite-runner.js";
import { baseConfig, loadTestRuntime, makeTempProject, SuiteProxy } from "./helpers.js";

function caseEntry(index) {
  return {
    id: `case-${index}`,
    name: `Case ${index}`,
    screens: ["Home"],
    steps: ["click"],
    preconditions: [],
    taskDesc: `run ${index}`
  };
}

function resultFor(caseId, overrides = {}) {
  return {
    caseId,
    name: caseId,
    status: "passed",
    traceId: `trace-${caseId}`,
    error: null,
    testSummary: null,
    failure: null,
    scriptProvenance: null,
    apiErrors: [],
    apiErrorsDegraded: null,
    evidence: { notesDir: null, stderrLog: null, stdoutLog: null },
    reset: null,
    assertionFailures: { hard: 0, soft: 0 },
    ...overrides
  };
}

function outcomeFor(result) {
  return { result, submitted: true, submitError: null, terminal: true };
}

async function setup(count = 2) {
  const dir = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  const { runtime } = await loadTestRuntime(dir, {
    proxy: new SuiteProxy({ statuses: {} }),
    store,
    crashCollector: { collect: async () => ({ status: "skipped", reason: "disabled" }) }
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(
    path.join(designDir, "tests.json"),
    JSON.stringify({ flows: Array.from({ length: count }, (_, i) => caseEntry(i + 1)) })
  );
  return { runtime, dir };
}

function makePlan(count, transitions, { engines = {}, id = "j1" } = {}) {
  return {
    schemaVersion: 2,
    id,
    feature: "Order",
    structureFingerprint: "s",
    visualFingerprint: "v",
    entryScreenId: "s-home",
    cases: Array.from({ length: count }, (_, i) => ({
      index: i,
      caseRef: `case-${i + 1}`,
      displayId: `case-${i + 1}`,
      name: `Case ${i + 1}`,
      startScreenId: "s-home",
      targetScreenIds: ["s-home"],
      relatedCases: [],
      engine: engines[`case-${i + 1}`] ?? "native",
      requiresResetBefore: null
    })),
    transitions,
    warnings: []
  };
}

const resetT = {
  fromScreenId: null,
  toScreenId: "s-home",
  kind: "reset",
  steps: [],
  reason: "initial-launch"
};
const stayT = {
  fromScreenId: "s-home",
  toScreenId: "s-home",
  kind: "stay",
  steps: [],
  reason: "already-on-start-screen"
};
const walkT = {
  fromScreenId: "s-home",
  toScreenId: "s-home",
  kind: "walk",
  steps: [{ action: "tap", targetText: "Go", toScreenId: "s-home" }],
  reason: "flow-walk"
};
const deepLinkT = {
  fromScreenId: "s-home",
  toScreenId: "s-home",
  kind: "deep-link",
  steps: [{ action: "openUrl", url: "demo://home" }],
  reason: "deep-link"
};

function makeRun(runtime, calls) {
  return (overrides = {}) =>
    runGeneratedTests(runtime, {
      sleep: async () => {},
      pollIntervalMs: 0,
      executeCaseImpl: async (testCase, context) => {
        calls.push({ caseId: testCase.id, skipReset: context.skipReset === true });
        return outcomeFor({ ...resultFor(testCase.id), traceId: `trace-${testCase.id}-${calls.filter((c) => c.caseId === testCase.id).length}` });
      },
      ...overrides
    });
}

test("journey: stay 衔接不重复复位", async () => {
  const { runtime } = await setup(2);
  const calls = [];
  const run = makeRun(runtime, calls);
  const res = await run({
    journey: makePlan(2, [resetT, stayT]),
    observeJourneyScreen: async () => "s-home"
  });
  assert.equal(res.cases.length, 2);
  assert.equal(calls.filter((entry) => !entry.skipReset).length, 1);
  assert.equal(res.cases[0].journey.enteredFrom, "start");
  assert.equal(res.cases[1].journey.enteredFrom, "stay");
  assert.equal(calls[1].skipReset, true);
});

test("journey: deep-link 成功与失败回退 + 后续降级", async () => {
  const { runtime } = await setup(3);
  const calls = [];
  const run = makeRun(runtime, calls);
  const urls = [];
  const ok = await run({
    journey: makePlan(3, [resetT, deepLinkT, stayT]),
    observeJourneyScreen: async () => "s-home",
    openJourneyUrl: async (url) => {
      urls.push(url);
      return { ok: true };
    }
  });
  assert.deepEqual(urls, ["demo://home"]);
  assert.equal(calls.filter((entry) => !entry.skipReset).length, 1);
  assert.equal(ok.cases[1].journey.enteredFrom, "deep-link");

  const calls2 = [];
  const run2 = makeRun(runtime, calls2);
  const failed = await run2({
    journey: makePlan(3, [resetT, deepLinkT, stayT]),
    observeJourneyScreen: async () => "s-home",
    openJourneyUrl: async () => ({ ok: false, error: "no-app" })
  });
  assert.equal(calls2.filter((entry) => !entry.skipReset).length, 3);
  assert.equal(failed.cases[1].journey.enteredFrom, "reset");
  assert.equal(failed.cases[1].journey.resetReason, "deep-link-failed");
  assert.equal(failed.cases[1].journey.fallbackReason, "no-app");
  assert.equal(failed.cases[2].journey.enteredFrom, "reset");
  assert.equal(failed.cases[2].journey.resetReason, "degraded-after-unplanned-reset");
});

test("journey: proxy 行不走 walk", async () => {
  const { runtime } = await setup(2);
  const calls = [];
  const run = makeRun(runtime, calls);
  let walkCalls = 0;
  const res = await run({
    journey: makePlan(2, [resetT, walkT], { engines: { "case-2": "proxy" } }),
    observeJourneyScreen: async () => "s-home",
    executeJourneyWalk: async () => {
      walkCalls += 1;
      return { ok: true };
    }
  });
  assert.equal(walkCalls, 0);
  assert.equal(res.cases[1].journey.enteredFrom, "reset");
  assert.equal(res.cases[1].journey.resetReason, "walk-unsupported");
});

test("journey: native walk 成功", async () => {
  const { runtime } = await setup(2);
  const calls = [];
  const run = makeRun(runtime, calls);
  const res = await run({
    journey: makePlan(2, [resetT, walkT]),
    observeJourneyScreen: async () => "s-home",
    executeJourneyWalk: async () => ({ ok: true })
  });
  assert.equal(calls.filter((entry) => !entry.skipReset).length, 1);
  assert.equal(res.cases[1].journey.enteredFrom, "walk");
});

test("journey: 续跑失败自动复位独立复跑并以独立结果为准", async () => {
  const { runtime } = await setup(2);
  const calls = [];
  const run = (impl) =>
    runGeneratedTests(runtime, {
      sleep: async () => {},
      pollIntervalMs: 0,
      journey: makePlan(2, [resetT, stayT]),
      observeJourneyScreen: async () => "s-home",
      executeCaseImpl: impl
    });

  let case2Calls = 0;
  const res = await run(async (testCase, context) => {
    calls.push({ caseId: testCase.id, skipReset: context.skipReset === true });
    if (testCase.id === "case-2") {
      case2Calls += 1;
      if (case2Calls === 1) {
        return outcomeFor(resultFor(testCase.id, { status: "failed", traceId: "trace-cont" }));
      }
      return outcomeFor(resultFor(testCase.id, { status: "passed", traceId: "trace-independent" }));
    }
    return outcomeFor(resultFor(testCase.id));
  });
  assert.equal(res.cases[1].status, "passed");
  assert.equal(res.cases[1].traceId, "trace-independent");
  assert.equal(res.cases[1].journey.suspectedStateDependency, true);
  assert.deepEqual(res.cases[1].journey.independentRerun, {
    status: "passed",
    traceId: "trace-independent"
  });
  assert.equal(case2Calls, 2);

  let case2CallsFail = 0;
  const failed = await run(async (testCase) => {
    if (testCase.id === "case-2") {
      case2CallsFail += 1;
      return outcomeFor(
        resultFor(testCase.id, {
          status: "failed",
          traceId: `trace-fail-${case2CallsFail}`
        })
      );
    }
    return outcomeFor(resultFor(testCase.id));
  });
  assert.equal(failed.cases[1].status, "failed");
  assert.ok(!failed.cases[1].journey.suspectedStateDependency);
  assert.equal(failed.cases[1].journey.independentRerun.status, "failed");
  assert.equal(case2CallsFail, 2);
});

test("journey: walk 失败回退 reset 后后续用例降级逐条复位", async () => {
  const { runtime } = await setup(3);
  const calls = [];
  const run = makeRun(runtime, calls);
  const res = await run({
    journey: makePlan(3, [resetT, walkT, stayT]),
    observeJourneyScreen: async () => "s-home",
    executeJourneyWalk: async () => ({ ok: false, error: "tap-miss" })
  });
  assert.equal(res.cases[1].journey.enteredFrom, "reset");
  assert.equal(res.cases[1].journey.resetReason, "walk-failed");
  assert.equal(res.cases[1].journey.fallbackReason, "tap-miss");
  assert.equal(res.cases[2].journey.enteredFrom, "reset");
  assert.equal(res.cases[2].journey.resetReason, "degraded-after-unplanned-reset");
  assert.equal(calls.filter((entry) => !entry.skipReset).length, 3);
});

test("journey: crash 归属到用例与衔接窗口", async () => {
  const { runtime } = await setup(2);
  const now = 1_700_000_000_000;
  const crashRecords = [
    {
      id: "crash-case",
      kind: "java",
      package: "com.app",
      exceptionClass: "Boom",
      deviceSerial: "S1",
      occurredAt: new Date(now - 60_000).toISOString(),
      capturedAt: new Date(now - 60_000).toISOString(),
      traceIds: ["trace-case-1-1"]
    },
    {
      id: "crash-trans",
      kind: "process-killed",
      package: "com.app",
      exceptionClass: "LMK",
      deviceSerial: "S1",
      occurredAt: new Date(now).toISOString(),
      capturedAt: new Date(now).toISOString(),
      traceIds: []
    }
  ];
  runtime.crashStore.list = () => ({ records: crashRecords });
  const calls = [];
  const run = makeRun(runtime, calls);
  const res = await run({
    journey: makePlan(2, [resetT, stayT]),
    deviceSerial: "S1",
    now: () => now,
    observeJourneyScreen: async () => "s-home"
  });
  assert.ok(res.cases[0].journey.caseCrashes.some((entry) => entry.id === "crash-case"));
  assert.equal(res.cases[0].journey.processLoss, "app-crash");
  assert.ok(res.cases[1].journey.transitionCrashes.some((entry) => entry.id === "crash-trans"));
});

test("journey: 连续 3 次启动崩溃熔断，余下用例 blocked 不记 failed", async () => {
  const { runtime } = await setup(4);
  const records = [1, 2, 3, 4].map((n) => ({
    id: `boot-${n}`,
    kind: "java",
    package: "com.app",
    exceptionClass: "BootCrash",
    deviceSerial: null,
    occurredAt: null,
    capturedAt: null,
    traceIds: [`trace-case-${n}-1`]
  }));
  runtime.crashStore.list = () => ({ records });
  for (const n of [1, 2, 3]) {
    const dir = runtime.traceDir(`trace-case-${n}-1`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify({ steps: [] }));
  }
  const calls = [];
  const run = makeRun(runtime, calls);
  const res = await run({
    journey: makePlan(4, [resetT, { ...resetT, reason: "unreachable" }, { ...resetT, reason: "unreachable" }, { ...resetT, reason: "unreachable" }]),
    executeCaseImpl: async (testCase, context) => {
      calls.push({ caseId: testCase.id, skipReset: context.skipReset === true });
      return outcomeFor(
        resultFor(testCase.id, {
          status: "failed",
          traceId: `trace-${testCase.id}-1`,
          assertionFailures: { hard: 0, soft: 0 }
        })
      );
    }
  });
  assert.equal(calls.length, 3);
  assert.equal(res.cases.length, 3);
  assert.deepEqual(res.journey.blockedByBootCrashLoop, ["case-4"]);
  assert.equal(res.skipped, 1);
  assert.equal(res.failed, 3);
});

test("journey: 无 journey 保持逐条复位旧行为", async () => {
  const { runtime } = await setup(2);
  const calls = [];
  const run = makeRun(runtime, calls);
  const res = await run({});
  assert.equal(calls.filter((entry) => !entry.skipReset).length, 2);
  assert.equal(res.cases[0].journey, undefined);
  assert.equal(res.journey, undefined);
});

test("journey: 按 displayId 匹配导入用例，并按计划顺序执行（Related TC 排序生效）", async () => {
  const { runtime } = await setup(2);
  fs.writeFileSync(
    path.join(runtime.configDirAbs, "design", "tests.json"),
    JSON.stringify({
      flows: [
        { ...caseEntry(1), id: "imp-1", displayId: "TC-01" },
        { ...caseEntry(2), id: "imp-2", displayId: "TC-02" }
      ]
    })
  );
  const basePlan = makePlan(2, [resetT, stayT]);
  basePlan.cases = [
    { ...basePlan.cases[0], caseRef: "TC-02", displayId: "TC-02" },
    { ...basePlan.cases[1], caseRef: "TC-01", displayId: "TC-01" }
  ];
  const calls = [];
  const run = makeRun(runtime, calls);
  const res = await run({
    journey: basePlan,
    observeJourneyScreen: async () => "s-home"
  });
  assert.deepEqual(
    res.cases.map((entry) => entry.caseId),
    ["imp-2", "imp-1"]
  );
  assert.equal(calls.filter((entry) => !entry.skipReset).length, 1);
  assert.equal(res.cases[0].journey.enteredFrom, "start");
  assert.equal(res.cases[1].journey.enteredFrom, "stay");
});

test("journey: 续跑用例失败并触发独立复跑后，后续用例降级逐条复位", async () => {
  const { runtime } = await setup(3);
  const calls = [];
  const run = (impl) =>
    runGeneratedTests(runtime, {
      sleep: async () => {},
      pollIntervalMs: 0,
      journey: makePlan(3, [resetT, stayT, stayT]),
      observeJourneyScreen: async () => "s-home",
      executeCaseImpl: impl
    });
  let case2Calls = 0;
  const res = await run(async (testCase, context) => {
    calls.push({ caseId: testCase.id, skipReset: context.skipReset === true });
    if (testCase.id === "case-2") {
      case2Calls += 1;
      if (case2Calls === 1) {
        return outcomeFor(resultFor(testCase.id, { status: "failed", traceId: "trace-cont" }));
      }
      return outcomeFor(resultFor(testCase.id, { status: "passed", traceId: "trace-ind" }));
    }
    return outcomeFor(resultFor(testCase.id));
  });
  assert.equal(res.cases[1].status, "passed");
  assert.equal(res.cases[2].journey.enteredFrom, "reset");
  assert.equal(res.cases[2].journey.resetReason, "degraded-after-unplanned-reset");
  assert.equal(case2Calls, 2);
});

test("journey: 默认 deep-link 与 walk 执行器走 structuredDevice", async () => {
  const { runtime } = await setup(3);
  const opened = [];
  const taps = [];
  const device = {
    serial: "S",
    platform: "ios",
    capabilities: { back: "none" },
    async size() {
      return null;
    },
    async nodes() {
      return [
        {
          id: "n1",
          label: "Go",
          value: "",
          type: "Button",
          rect: { x: 10, y: 20, width: 40, height: 20 }
        }
      ];
    },
    async tap(x, y) {
      taps.push({ x, y });
    },
    async inputText() {
      return { ok: true };
    },
    async swipe() {},
    async launch() {},
    async terminate() {
      return true;
    },
    async openUrl(url) {
      opened.push(url);
    },
    async screenshot() {
      return Buffer.from([]);
    },
    async handleAlerts() {
      return { handled: 0, tapped: [] };
    }
  };
  const calls = [];
  const run = makeRun(runtime, calls);
  const plan = makePlan(3, [resetT, deepLinkT, walkT]);
  const res = await run({
    journey: plan,
    deviceSerial: "S",
    structuredDevice: device,
    observeJourneyScreen: async () => "s-home"
  });
  assert.deepEqual(opened, ["demo://home"]);
  assert.deepEqual(taps, [{ x: 30, y: 30 }]);
  assert.equal(res.cases[1].journey.enteredFrom, "deep-link");
  assert.equal(res.cases[2].journey.enteredFrom, "walk");
});
