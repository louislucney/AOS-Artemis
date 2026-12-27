import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { SessionService, getSessionService, readSessionReadiness } from "../dist/figma/session-service.js";
import { manualInstructionHash } from "../dist/figma/session-preconditions.js";
import { executeSuiteBatch } from "../dist/figma/suite-batch.js";
import { loadLatestRunManifest } from "../dist/figma/run-manifest.js";
import { SessionStore } from "../dist/figma/test-session.js";
import { renderSessionWorkbench } from "../dist/console/session-page.js";
import { handleArtifactRequest } from "../dist/panel/artifact-route.js";
import { MemoryStore } from "../dist/db/memory.js";
import { baseConfig, loadTestRuntime, makeTempProject } from "./helpers.js";

function nativePlan(overrides = {}) {
  return {
    id: "plan-native",
    revision: 1,
    source: { intent: "登录", taskDesc: "打开应用并登录" },
    steps: [
      { id: "s1", kind: "launch", app: "com.example.app", reset: "fresh" },
      {
        id: "s2",
        kind: "action",
        action: {
          instruction: "点击登录",
          structured: {
            action: "tap",
            target: { kind: "text", value: "登录" }
          }
        },
        confidence: 1
      },
      {
        id: "s3",
        kind: "assert",
        dependsOn: ["s2"],
        expectation: { hints: ["首页"] },
        severity: "hard"
      }
    ],
    ...overrides
  };
}

function proxyPlan(overrides = {}) {
  return {
    id: "plan-proxy",
    revision: 1,
    source: { intent: "登录", taskDesc: "打开应用并登录" },
    steps: [
      {
        id: "s1",
        kind: "action",
        action: { instruction: "点击登录" },
        confidence: 0.5
      }
    ],
    ...overrides
  };
}

function unstructuredNativePlan() {
  return {
    id: "plan-native-target",
    revision: 1,
    source: { intent: "登录" },
    steps: [
      {
        id: "s1",
        kind: "action",
        action: { instruction: "点击登录" },
        confidence: 0.5
      }
    ]
  };
}

function manualPlan() {
  return {
    id: "plan-manual",
    revision: 1,
    source: { intent: "短信验证" },
    steps: [
      { id: "s1", kind: "manual", instruction: "先完成短信验证" }
    ]
  };
}

function makeReport(overrides = {}, caseOverrides = {}) {
  const caseResult = {
    caseId: "plan-native",
    name: "登录",
    status: "passed",
    traceId: "trace-1",
    error: null,
    testSummary: null,
    failure: null,
    scriptProvenance: { asserts: 1, explores: 0 },
    apiErrors: [],
    apiErrorsDegraded: null,
    evidence: { notesDir: null, stderrLog: null, stdoutLog: null },
    reset: null,
    engine: "native-ios",
    executionVerdict: "passed",
    assertionFailures: { hard: 0, soft: 0 },
    ...caseOverrides
  };
  const passed = caseResult.status === "passed" ? 1 : 0;
  return {
    ok: true,
    testsPath: "/tmp/tests.json",
    total: 1,
    executed: 1,
    skipped: 0,
    passed,
    failed: 1 - passed,
    warned: 0,
    unknownAssertionCounters: 0,
    ui: { passed: 0, failed: 0, unverified: 1, notApplicable: 0 },
    preflight: null,
    apiErrorCatalog: null,
    cases: [caseResult],
    ...overrides
  };
}

function makeServiceAt(t, root, overrides = {}) {
  let tick = 0;
  return new SessionService(root, {
    ownerId: overrides.ownerId ?? "owner-a",
    now: () => new Date(Date.UTC(2026, 11, 7, 0, 0, ++tick)),
    newId: () => "sess-1",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null,
    runTests: async () => makeReport(),
    secrets: [],
    chat: null,
    ...overrides
  });
}

function makeService(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-service-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, service: makeServiceAt(t, root, overrides) };
}

test("SessionStore.beginRun: 同一 commandId 并发只物化一次并复用 receipt", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-begin-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(root, { ownerId: "owner-a" });
  await store.create({
    id: "sess-begin",
    status: "ready",
    intent: { goal: "登录", platforms: ["android"] },
    planId: "plan-begin",
    platform: "android",
    deviceSerial: "emulator-1"
  });
  await store.savePlan({
    sessionId: "sess-begin",
    expectedRevision: 1,
    plan: {
      id: "plan-begin",
      revision: 1,
      source: { intent: "登录" },
      steps: [{ id: "s1", kind: "wait", condition: { timeoutMs: 1000 } }]
    }
  });
  let materializeCalls = 0;
  const begin = () =>
    store.beginRun({
      sessionId: "sess-begin",
      commandId: "same-command",
      kind: "initial",
      materialize: () => {
        materializeCalls += 1;
      }
    });
  const [first, second] = await Promise.all([begin(), begin()]);
  assert.equal(materializeCalls, 1);
  assert.equal(first.receipt.receiptId, second.receipt.receiptId);
  assert.equal(first.duplicate || second.duplicate, true);
  assert.equal((await store.get("sess-begin")).status, "running");
});

test("SessionService: needs-input 不执行；native 编译失败不自动 proxy", async (t) => {
  let runCalls = 0;
  const { service } = makeService(t, {
    runTests: async () => {
      runCalls += 1;
      return makeReport();
    }
  });

  const created = await service.createSession({
    plan: unstructuredNativePlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "native",
    intent: {
      goal: "登录",
      platforms: ["android"],
      dataNeeds: [{ kind: "account", alias: "buyer" }]
    }
  });
  assert.equal(created.status, "needs-input");
  assert.equal(runCalls, 0);
  assert.ok(created.events.some((event) => event.type === "precondition.evaluated"));

  await assert.rejects(
    () => service.start("sess-1", { commandId: "cmd-1" }),
    /native-target-unconfirmed/
  );
  assert.equal(runCalls, 0);
  assert.equal((await service.readSnapshot("sess-1")).status, "needs-input");
});

test("SessionService: goal 会话创建即提示缺少执行产物，不冒充启动就绪", async (t) => {
  let runCalls = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-readiness-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = new SessionService(root, {
    runtime: { configDirAbs: path.join(root, ".artemis"), project: { rootDir: root } },
    ownerId: "owner-readiness",
    newId: () => "sess-readiness",
    secrets: [],
    chat: async () => JSON.stringify({ steps: [{ kind: "action", instruction: "点击登录" }] }),
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    runTests: async () => {
      runCalls += 1;
      return makeReport();
    }
  });
  const created = await service.createSession({
    goal: "登录",
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "auto"
  });
  assert.equal(created.status, "needs-input", "缺少源用例时不能显示已就绪");
  assert.equal(runCalls, 0);
  await assert.rejects(
    () => service.start(created.id, { commandId: "start-without-source" }),
    /artifact-gate.*源 tests\.json/
  );
  assert.equal(runCalls, 0);
});

test("SessionService: Guided Session 不豁免三件套/真实数据门禁", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-gate-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runtime = { configDirAbs: path.join(root, ".artemis", "design"), project: { rootDir: root } };
  const service = new SessionService(root, {
    runtime,
    ownerId: "owner-gate",
    newId: () => "sess-gate",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    runTests: async () => makeReport({}, { caseId: "plan-proxy", engine: "proxy" })
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await assert.rejects(
    () => service.start("sess-gate", { commandId: "start-no-source" }),
    /artifact-gate.*源 tests\.json/
  );

  const designDir = path.join(root, ".artemis", "design");
  fs.mkdirSync(designDir, { recursive: true });
  const testsPath = path.join(designDir, "tests.json");
  fs.writeFileSync(
    testsPath,
    `${JSON.stringify({
      ok: true,
      schemaVersion: 2,
      meta: { source: "imported:excel" },
      flows: [
        {
          id: "TC_GATE",
          name: "登录",
          taskDesc: "打开应用并登录（缺少真实数据标记）",
          steps: ["打开应用", "点击登录", "看到首页"],
          expectations: [{ kind: "assert" }, { kind: "assert" }, { kind: "assert" }],
          actions: [],
          engine: "artemis"
        }
      ]
    })}\n`
  );
  fs.writeFileSync(path.join(designDir, "tests.xlsx"), "xlsx");
  const second = new SessionService(root, {
    runtime,
    ownerId: "owner-gate-2",
    newId: () => "sess-gate-2",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    runTests: async () => makeReport({}, { caseId: "TC_GATE", engine: "proxy" })
  });
  await second.createSession({
    testsPath,
    caseId: "TC_GATE",
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await assert.rejects(
    () => second.start("sess-gate-2", { commandId: "start-no-marker" }),
    /artifact-gate.*真实数据/
  );
});

test("SessionService: 就绪检查复核真实产物，启动不信任缓存", async (t) => {
  let runCalls = 0;
  let hostCalls = 0;
  const { root } = makeService(t);
  const designDir = path.join(root, ".artemis", "design");
  fs.mkdirSync(designDir, { recursive: true });
  const testsPath = path.join(designDir, "tests.json");
  const excelPath = path.join(designDir, "tests.xlsx");
  const document = {
    ok: true, schemaVersion: 2, meta: { source: "imported:excel" },
    flows: [{ id: "TC_READY", name: "登录", taskDesc: "【真实数据】通过真实请求准备数据，点击登录", steps: ["点击登录"], actions: [], engine: "artemis" }]
  };
  fs.writeFileSync(testsPath, JSON.stringify(document));
  fs.writeFileSync(path.join(designDir, "tests.md"), "登录");
  const actual = new SessionService(root, {
    runtime: { configDirAbs: path.join(root, ".artemis"), project: { rootDir: root } },
    secrets: [],
    hostChecks: async () => { hostCalls += 1; return { checks: [], devicePresent: true }; },
    runTests: async () => { runCalls += 1; return makeReport(); }
  });
  const created = await actual.createSession({ testsPath, caseId: "TC_READY", platform: "android", deviceSerial: "emulator-1", engine: "proxy" });
  assert.equal(created.status, "needs-input");
  assert.match(readSessionReadiness(created).issues[0].message, /tests.xlsx/);
  assert.equal(hostCalls, 0);
  fs.writeFileSync(excelPath, "xlsx");
  fs.utimesSync(excelPath, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
  const ready = await actual.preflight(created.id, 1);
  assert.equal(ready.readiness.status, "ready");
  assert.equal((await actual.export(created.id)).preflight.devicePresent, true);
  fs.utimesSync(excelPath, new Date(0), new Date(0));
  await assert.rejects(() => actual.start(created.id, { commandId: "changed-after-check" }), /artifact-gate.*早于/);
  assert.equal((await actual.preflight(created.id)).readiness.status, "blocked");
  fs.utimesSync(excelPath, new Date(Date.now() + 10000), new Date(Date.now() + 10000));
  document.flows[0].taskDesc = "缺少真实数据约束";
  fs.writeFileSync(testsPath, JSON.stringify(document));
  assert.match((await actual.preflight(created.id)).readiness.issues[0].message, /真实数据/);
  assert.equal(runCalls, 0);
  assert.deepEqual((await actual.readSnapshot(created.id)).attempts, []);
  assert.equal(fs.existsSync(path.join(designDir, "session-attempts", created.id)), false);
});

test("SessionService: 编辑、重生成与人工确认不能洗掉产物阻断", async (t) => {
  let generations = 0;
  const { service } = makeService(t, {
    gateCheck: async () => "artifact-gate: 请先准备源 tests.json 与配套产物",
    chat: async () => JSON.stringify(++generations === 1 ? { instruction: "点击登录" } : { steps: [{ kind: "action", instruction: "点击登录" }] })
  });
  const created = await service.createSession({
    plan: proxyPlan(), platform: "android", deviceSerial: "emulator-1", engine: "proxy",
    intent: { goal: "登录", platforms: ["android"], dataNeeds: [{ kind: "manual", instruction: "准备账号" }] }
  });
  const confirmed = await service.resolvePrecondition(created.id, { instruction: "准备账号", actor: "tester", expectedPlanRevision: 1 });
  assert.equal(confirmed.status, "needs-input");
  assert.deepEqual(readSessionReadiness(confirmed).issues.map((issue) => issue.code), ["artifact-gate"]);
  await service.updatePlan(created.id, { expectedRevision: 1, steps: created.plan.steps });
  await service.regenerateStep(created.id, { expectedRevision: 2, stepId: "s1", instruction: "点击登录" });
  const regenerated = await service.regeneratePlan(created.id, { expectedRevision: 3 });
  assert.equal(regenerated.status, "needs-input");
  assert.equal(readSessionReadiness(regenerated).planRevision, 4);
  assert.ok(readSessionReadiness(regenerated).issues.some((issue) => issue.code === "artifact-gate"));
});

test("SessionService: 重新检查刷新账号、捕获异常并脱敏，不接受未知设备", async (t) => {
  const secret = "readiness-private-value";
  let secrets = [];
  let hostMode = "unknown";
  let gateThrows = false;
  const { service } = makeService(t, {
    secrets: async () => secrets,
    gateCheck: async () => { if (gateThrows) throw new Error(`broken ${secret}`); return null; },
    hostChecks: async () => {
      if (hostMode === "error") throw new Error(secret);
      return { checks: [], devicePresent: hostMode === "ready" ? true : null };
    }
  });
  const created = await service.createSession({ plan: proxyPlan(), platform: "android", deviceSerial: "emulator-1", intent: { goal: "登录", platforms: ["android"], dataNeeds: [{ kind: "account", alias: "buyer" }] } });
  assert.equal(created.status, "needs-input");
  secrets = [{ alias: "buyer", kind: "password", value: secret }];
  const unknown = await service.preflight(created.id);
  assert.equal(unknown.readiness.status, "ready");
  assert.ok(unknown.checks.some((check) => !check.ok && check.reason === null));
  await assert.rejects(() => service.start(created.id, { commandId: "unknown-device", acceptedWarnings: ["unavailable"] }), /host-preflight-blocked:unknown-failure/);
  hostMode = "error";
  gateThrows = true;
  const failed = await service.preflight(created.id);
  assert.equal(failed.readiness.status, "blocked");
  assert.equal(failed.devicePresent, null);
  assert.ok(failed.checks.some((check) => !check.ok && check.reason === null));
  assert.equal(JSON.stringify(failed).includes(secret), false);
  hostMode = "ready";
  gateThrows = false;
  assert.equal((await service.preflight(created.id)).readiness.status, "ready");
  assert.deepEqual((await service.readSnapshot(created.id)).attempts, []);
});

test("SessionService: 旧版或损坏就绪记录 fail closed，编辑使宿主检查过期", async (t) => {
  const { service } = makeService(t);
  const created = await service.createSession({ plan: proxyPlan(), platform: "android", deviceSerial: "emulator-1" });
  assert.equal(readSessionReadiness({ ...created, events: [] }), null);
  assert.equal(readSessionReadiness({ ...created, planRevision: 2 }), null);
  assert.equal(readSessionReadiness({ ...created, events: [...created.events, { type: "session.readiness", payload: {} }] }), null);
  await service.preflight(created.id, 1);
  assert.notEqual((await service.export(created.id)).preflight, null);
  await service.updatePlan(created.id, { expectedRevision: 1, steps: created.plan.steps });
  const exported = await service.export(created.id);
  assert.equal(exported.preflight, null);
  assert.equal(exported.readiness.planRevision, 2);
  await assert.rejects(() => service.preflight(created.id, 1), /stale-plan/);
});

test("SessionService: 慢检查不能覆盖新计划或并发启动的状态", async (t) => {
  const { root, service } = makeService(t);
  const created = await service.createSession({ plan: proxyPlan(), platform: "android", deviceSerial: "emulator-1" });
  let entered;
  let release;
  const enteredHost = new Promise((resolve) => { entered = resolve; });
  const hostGate = new Promise((resolve) => { release = resolve; });
  const other = makeServiceAt(t, root, { ownerId: "owner-b", hostChecks: async () => { entered(); await hostGate; return { checks: [], devicePresent: true }; } });
  const checking = other.preflight(created.id, 1);
  await enteredHost;
  await service.updatePlan(created.id, { expectedRevision: 1, steps: unstructuredNativePlan().steps });
  release();
  await assert.rejects(() => checking, /stale-plan/);
  assert.equal(readSessionReadiness(await service.readSnapshot(created.id)).planRevision, 2);
  await assert.rejects(() => other.store.updateSession(created.id, { status: "ready" }, { expectedPlanRevision: 1 }), /stale-plan/);
  let finish;
  const running = new Promise((resolve) => { finish = resolve; });
  const runner = makeServiceAt(t, root, { runTests: async () => { await running; return makeReport(); } });
  await runner.start(created.id, { commandId: "run-now" });
  await assert.rejects(() => other.preflight(created.id), /session-running/);
  finish();
  await runner.wait(created.id);
  await assert.rejects(() => other.preflight(created.id), /session-terminal/);
});

test("SessionService: 迟到检查不能遮住新 revision 的就绪与宿主阻断记录", async (t) => {
  const { root, service } = makeService(t);
  const created = await service.createSession({ plan: proxyPlan(), platform: "android", deviceSerial: "emulator-1" });
  let entered;
  let resume;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const resumePromise = new Promise((resolve) => { resume = resolve; });
  const update = service.store.updateSession.bind(service.store);
  service.store.updateSession = async (...args) => {
    const result = await update(...args);
    entered();
    await resumePromise;
    return result;
  };
  const checking = service.preflight(created.id, 1);
  await enteredPromise;
  const other = makeServiceAt(t, root, {
    ownerId: "owner-b",
    gateCheck: async () => "artifact-gate:新版源产物缺失",
    hostChecks: async () => ({ checks: [], devicePresent: false })
  });
  try {
    await other.updatePlan(created.id, { expectedRevision: 1, steps: created.plan.steps });
    const latest = await other.preflight(created.id, 2);
    assert.equal(latest.readiness.status, "blocked");
  } finally {
    resume();
  }
  await checking;
  const snapshot = await other.readSnapshot(created.id);
  assert.equal(snapshot.status, "needs-input");
  const exported = await other.export(created.id);
  assert.equal(exported.readiness?.planRevision, 2, "旧检查不得迟到追加事件并遮住新版阻断原因");
  assert.match(exported.readiness.issues[0].message, /新版源产物缺失/);
  assert.equal(exported.preflight?.devicePresent, false, "旧宿主记录不得覆盖新版缺设备阻断");
  assert.deepEqual(snapshot.attempts, []);
});

test("SessionService: 慢启动的宿主记录不能遮住已检查的新计划", async (t) => {
  const { root, service } = makeService(t);
  const created = await service.createSession({ plan: proxyPlan(), platform: "android", deviceSerial: "emulator-1" });
  let entered;
  let resume;
  const enteredPromise = new Promise((resolve) => { entered = resolve; });
  const resumePromise = new Promise((resolve) => { resume = resolve; });
  const runner = makeServiceAt(t, root, {
    ownerId: "owner-b",
    hostChecks: async () => {
      entered();
      await resumePromise;
      return { checks: [], devicePresent: true };
    }
  });
  const starting = runner.start(created.id, { commandId: "slow-start" });
  await enteredPromise;
  try {
    await service.updatePlan(created.id, { expectedRevision: 1, steps: created.plan.steps });
    await service.preflight(created.id, 2);
  } finally {
    resume();
  }
  await assert.rejects(() => starting, /stale-plan/);
  const snapshot = await service.readSnapshot(created.id);
  assert.equal(snapshot.events.filter((event) => event.type === "host.preflight").at(-1).payload.planRevision, 2);
  assert.equal((await service.export(created.id)).preflight?.devicePresent, true);
  assert.deepEqual(snapshot.attempts, []);
});

test("SessionService: 检查回写与启动竞争时不改状态也不留下半套检查记录", async (t) => {
  for (const status of ["running", "completed"]) {
    await t.test(status, async (t) => {
      let entered;
      let resume;
      let finish;
      const enteredPromise = new Promise((resolve) => { entered = resolve; });
      const resumePromise = new Promise((resolve) => { resume = resolve; });
      const runPromise = new Promise((resolve) => { finish = resolve; });
      const { root, service } = makeService(t, {
        runTests: async () => { await runPromise; return makeReport(); }
      });
      const created = await service.createSession({ plan: proxyPlan(), platform: "android", deviceSerial: "emulator-1" });
      const checker = makeServiceAt(t, root, {
        ownerId: "owner-checker",
        gateCheck: async () => { entered(); await resumePromise; return null; }
      });
      const checking = checker.preflight(created.id, 1);
      await enteredPromise;
      try {
        await service.start(created.id, { commandId: "competing-start" });
        if (status === "completed") {
          finish();
          await service.wait(created.id);
        }
        const before = await service.readSnapshot(created.id);
        resume();
        await assert.rejects(() => checking, /session-running:concurrent-start|session-terminal-immutable/);
        const after = await service.readSnapshot(created.id);
        assert.equal(after.status, status);
        const isCheck = (event) => ["session.readiness", "precondition.evaluated", "host.preflight"].includes(event.type);
        assert.deepEqual(after.events.filter(isCheck), before.events.filter(isCheck));
      } finally {
        resume();
        finish();
        await service.wait(created.id);
      }
    });
  }
});

test("SessionService: start 后台执行、commandId 幂等", async (t) => {
  let runCalls = 0;
  const { service } = makeService(t, {
    runTests: async () => {
      runCalls += 1;
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  assert.equal((await service.readSnapshot("sess-1")).sourceSnapshot, null);

  const receipt = await service.start("sess-1", { commandId: "start-1" });
  const duplicate = await service.start("sess-1", { commandId: "start-1" });
  assert.equal(duplicate.receiptId, receipt.receiptId);
  const snapshot = await service.wait("sess-1");
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.result.verdict, "passed");
  assert.equal(snapshot.attempts.length, 1);
  assert.equal(runCalls, 1);
  assert.equal(
    snapshot.events.filter((event) => event.type === "command.received").length,
    1
  );
});

test("SessionService: stop/retry 按能力执行，commandId 幂等且首次 gate 不洗绿", async (t) => {
  let runCalls = 0;
  const { service } = makeService(t, {
    runTests: async () => {
      runCalls += 1;
      if (runCalls === 1) {
        return makeReport(
          {},
          {
            caseId: "plan-proxy",
            engine: "proxy",
            executionVerdict: "passed-with-warnings",
            assertionFailures: { hard: 0, soft: 1 }
          }
        );
      }
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy",
    strictSoftAssertions: true
  });

  await service.start("sess-1", { commandId: "start-1" });
  const first = await service.wait("sess-1");
  assert.equal(first.result.verdict, "passed-with-warnings");
  assert.equal(first.result.gate.result, "fail");
  assert.deepEqual(first.result.gate.reasons, ["soft-assertions:1"]);

  const retry = await service.control("sess-1", {
    commandId: "retry-1",
    command: { kind: "retry-case" }
  });
  const duplicate = await service.control("sess-1", {
    commandId: "retry-1",
    command: { kind: "retry-case" }
  });
  assert.equal(duplicate.receiptId, retry.receiptId);

  const after = await service.wait("sess-1");
  assert.equal(after.attempts.length, 2);
  assert.equal(after.result.verdict, "passed");
  assert.equal(after.result.gate.attemptId, after.attempts[0].attemptId);
  assert.equal(after.result.gate.result, "fail");
  assert.deepEqual(after.result.gate.reasons, ["soft-assertions:1"]);
  assert.deepEqual(
    after.attempts.map((attempt) => attempt.planRevision),
    [1, 1]
  );
  assert.equal(runCalls, 2);

  await assert.rejects(
    () =>
      service.control("sess-1", {
        commandId: "pause-1",
        command: { kind: "pause" }
      }),
    /unsupported-control:pause/
  );
});

test("SessionService: native 完成后停止保留真实结果", async (t) => {
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  let releaseResolve;
  const release = new Promise((resolve) => {
    releaseResolve = resolve;
  });
  let abortedAtFinish = null;
  const { service } = makeService(t, {
    runTests: async (request) => {
      startedResolve(request);
      await release;
      abortedAtFinish = request.shouldAbort();
      return makeReport(
        {},
        {
          caseId: "plan-native",
          engine: "native-ios",
          executionVerdict: "passed-with-warnings",
          assertionFailures: { hard: 0, soft: 1 }
        }
      );
    }
  });
  await service.createSession({
    plan: nativePlan(),
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "native"
  });

  const receipt = await service.start("sess-1", { commandId: "start-1" });
  assert.ok(receipt.receiptId);
  const request = await started;
  assert.equal(request.engine, "native");
  assert.equal((await service.readSnapshot("sess-1")).status, "running");

  const stop = await service.control("sess-1", {
    commandId: "stop-1",
    command: { kind: "stop" }
  });
  assert.ok(stop.receiptId);
  releaseResolve();
  const snapshot = await service.wait("sess-1");
  assert.equal(abortedAtFinish, true);
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.stopRequested, true);
  assert.equal(snapshot.result.verdict, "passed-with-warnings");
  assert.equal(snapshot.attempts[0].status, "completed");
});

test("SessionService: proxy 停止当前 case 映射 cancelled/unverified", async (t) => {
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  let releaseResolve;
  const release = new Promise((resolve) => {
    releaseResolve = resolve;
  });
  const { service } = makeService(t, {
    runTests: async (request) => {
      startedResolve(request);
      await release;
      const aborted = request.shouldAbort();
      return makeReport(
        {},
        {
          caseId: "plan-proxy",
          engine: "proxy",
          status: aborted ? "failed" : "passed",
          executionVerdict: aborted ? "failed" : "passed",
          error: aborted ? "任务已取消，停止等待 Artemis 终态" : null
        }
      );
    }
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });

  await service.start("sess-1", { commandId: "start-1" });
  await started;
  await service.control("sess-1", {
    commandId: "stop-1",
    command: { kind: "stop" }
  });
  releaseResolve();
  const snapshot = await service.wait("sess-1");
  assert.equal(snapshot.status, "cancelled");
  assert.equal(snapshot.stopRequested, true);
  assert.equal(snapshot.result.verdict, "unverified");
  assert.equal(snapshot.result.gate.result, "fail");
  assert.equal(snapshot.attempts[0].status, "cancelled");
  assert.equal(snapshot.attempts[0].unverifiedCause, "no-executed");
});

test("SessionService: native 步骤事件顺序、Plan stepId 映射与 secret 不落盘", async (t) => {
  const secretValue = "hunter2-secret-value";
  const { root, service } = makeService(t, {
    secrets: [{ alias: "buyer", value: secretValue, kind: "password" }],
    runTests: async (request) => {
      await request.onCaseEvent({
        phase: "start",
        caseId: "case-1",
        traceId: null,
        status: "running",
        index: 1,
        total: 1
      });
      await request.onStepEvent({
        caseId: "case-1",
        traceId: "trace-1",
        phase: "start",
        stepIndex: 0,
        action: "tap"
      });
      await request.onStepEvent({
        caseId: "case-1",
        traceId: "trace-1",
        phase: "finish",
        stepIndex: 0,
        action: "tap",
        status: "passed",
        screenshotPath: "session-steps/step-0.png",
        axSummary: `页面显示 ${secretValue}`,
        axPath: "session-steps/step-0-ax.json"
      });
      await request.onStepEvent({
        caseId: "case-1",
        traceId: "trace-1",
        phase: "finish",
        stepIndex: 1,
        action: "wait",
        status: "failed"
      });
      await request.onCaseEvent({
        phase: "finish",
        caseId: "case-1",
        traceId: "trace-1",
        status: "failed",
        error: `断言失败：${secretValue}`,
        index: 1,
        total: 1
      });
      return makeReport(
        {},
        {
          caseId: "case-1",
          status: "failed",
          executionVerdict: "failed",
          assertionFailures: { hard: 1, soft: 0 },
          error: `断言失败：${secretValue}`,
          failure: {
            domain: "app-defect",
            confidence: "high",
            reason: `密码 ${secretValue} 错误`,
            evidence: ["crash-1"]
          }
        }
      );
    }
  });
  await service.createSession({
    plan: nativePlan(),
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "native",
    intent: {
      goal: "登录",
      platforms: ["ios"],
      dataNeeds: [{ kind: "account", alias: "buyer" }]
    }
  });

  await service.start("sess-1", { commandId: "start-1" });
  const snapshot = await service.wait("sess-1");
  const attempt = snapshot.attempts[0];
  assert.deepEqual(attempt.steps, [
    { stepId: "s2", index: 0, status: "passed" },
    { stepId: "s3", index: 1, status: "failed", severity: "hard" }
  ]);
  const types = snapshot.events
    .filter(
      (event) =>
        event.attemptId === attempt.attemptId &&
        ["case.start", "step.start", "step.finish", "case.finish"].includes(event.type)
    )
    .map((event) => event.type);
  assert.deepEqual(types, ["case.start", "step.start", "step.finish", "step.finish", "case.finish"]);

  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(full);
    }
  };
  walk(root);
  for (const file of files) {
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes(secretValue), false, `${file} 不应包含 secret 值`);
  }

  const exported = await service.export("sess-1");
  assert.equal(exported.triage.domain, "app-defect");
  assert.ok(exported.triage.evidence.some((entry) => entry.kind === "screenshot"));
  assert.ok(exported.triage.evidence.some((entry) => entry.kind === "ax"));
  assert.ok(exported.triage.nextSteps.some((step) => step.kind === "retry-case"));
  assert.equal(JSON.stringify(exported).includes(secretValue), false);
});

test("SessionService: proxy 无实时步骤；iOS LLM 增量读安全 steps", async (t) => {
  const android = makeService(t, {
    readTraceSteps: () => [
      { index: 1, action: "tap", status: "passed" },
      { index: 2, action: "text", status: "failed" }
    ],
    runTests: async (request) => {
      await request.onCaseEvent({
        phase: "start",
        caseId: "case-1",
        traceId: null,
        status: "running",
        index: 1,
        total: 1
      });
      await request.onTracePoll({ traceId: "trace-p", status: "running" });
      await request.onCaseEvent({
        phase: "finish",
        caseId: "case-1",
        traceId: "trace-p",
        status: "passed",
        index: 1,
        total: 1
      });
      return makeReport(
        {},
        { caseId: "case-1", engine: "proxy", traceId: "trace-p" }
      );
    }
  });
  await android.service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await android.service.start("sess-1", { commandId: "start-1" });
  const proxySnapshot = await android.service.wait("sess-1");
  const proxyAttempt = proxySnapshot.attempts[0];
  const proxyStepEvents = proxySnapshot.events.filter(
    (event) =>
      event.attemptId === proxyAttempt.attemptId &&
      (event.type === "step.start" ||
        event.type === "step.finish" ||
        event.type === "step.observed")
  );
  assert.deepEqual(proxyStepEvents, []);
  assert.deepEqual(
    proxyAttempt.steps.map((step) => [step.index, step.status]),
    [
      [1, "passed"],
      [2, "failed"]
    ]
  );
  const proxyResultEvent = proxySnapshot.events.find(
    (event) => event.type === "attempt.result"
  );
  assert.equal(proxyResultEvent.payload.realtime, false);
  assert.equal(proxyResultEvent.payload.traceSteps.length, 2);

  let pollCount = 0;
  const ios = makeService(t, {
    readTraceSteps: () => {
      pollCount += 1;
      return pollCount === 1
        ? [{ index: 1, action: "tap", status: "passed" }]
        : [
            { index: 1, action: "tap", status: "passed" },
            { index: 2, action: "text", status: "passed" }
          ];
    },
    runTests: async (request) => {
      await request.onTracePoll({ traceId: "trace-i", status: "running" });
      await request.onTracePoll({ traceId: "trace-i", status: "completed" });
      return makeReport(
        {},
        { caseId: "case-1", engine: "ios-llm", traceId: "trace-i" }
      );
    }
  });
  await ios.service.createSession({
    plan: proxyPlan(),
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "proxy"
  });
  await ios.service.start("sess-1", { commandId: "start-1" });
  const iosSnapshot = await ios.service.wait("sess-1");
  const observed = iosSnapshot.events.filter((event) => event.type === "step.observed");
  assert.equal(observed.length, 2);
  assert.ok(observed.every((event) => event.payload.realtime === false));
  assert.deepEqual(
    observed.map((event) => event.payload.stepIndex),
    [1, 2]
  );
});

test("SessionService: 宿主风险只接受显式列名，缺设备硬失败", async (t) => {
  const deviceMissing = makeService(t, {
    hostChecks: async () => ({ checks: [], devicePresent: false })
  });
  await deviceMissing.service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await assert.rejects(
    () =>
      deviceMissing.service.start("sess-1", {
        commandId: "start-1",
        acceptedWarnings: ["insufficient-disk", "unavailable"]
      }),
    /device-missing/
  );

  const warning = {
    ok: false,
    reason: "insufficient-disk",
    message: "执行机磁盘不足"
  };
  let runCalls = 0;
  const accepted = makeService(t, {
    hostChecks: async () => ({ checks: [warning], devicePresent: true }),
    runTests: async () => {
      runCalls += 1;
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });
  await accepted.service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await assert.rejects(
    () => accepted.service.start("sess-1", { commandId: "start-1" }),
    /insufficient-disk/
  );
  await assert.rejects(
    () =>
      accepted.service.start("sess-1", {
        commandId: "start-2",
        acceptedWarnings: ["bogus"]
      }),
    /insufficient-disk/
  );
  assert.equal(runCalls, 0);
  await accepted.service.start("sess-1", {
    commandId: "start-3",
    acceptedWarnings: ["insufficient-disk"]
  });
  const snapshot = await accepted.service.wait("sess-1");
  assert.equal(runCalls, 1);
  const riskIndex = snapshot.events.findIndex(
    (event) => event.type === "host.risk-accepted"
  );
  const startedIndex = snapshot.events.findIndex(
    (event) => event.type === "attempt.started"
  );
  assert.ok(riskIndex >= 0);
  assert.ok(riskIndex < startedIndex);
});

test("SessionService: manual 前置确认前不执行，确认后可启动", async (t) => {
  let runCalls = 0;
  const { service } = makeService(t, {
    runTests: async () => {
      runCalls += 1;
      return makeReport({}, { caseId: "plan-manual", engine: "proxy" });
    }
  });
  const created = await service.createSession({
    plan: manualPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  assert.equal(created.status, "needs-input");
  await assert.rejects(
    () => service.start("sess-1", { commandId: "start-1" }),
    /precondition-unmet/
  );
  assert.equal(runCalls, 0);

  const confirmed = await service.resolvePrecondition("sess-1", {
    instruction: "先完成短信验证",
    actor: "alice"
  });
  assert.equal(confirmed.status, "ready");
  await service.start("sess-1", { commandId: "start-2" });
  const snapshot = await service.wait("sess-1");
  assert.equal(runCalls, 1);
  assert.equal(snapshot.status, "completed");
});

test("SessionService: secret manual 指令以 raw hash 匹配，确认后可启动且不落 secret", async (t) => {
  let runCalls = 0;
  const secret = "s3cr3t-manual-value";
  const instruction = `输入 ${secret} 后确认`;
  const { service } = makeService(t, {
    secrets: [{ alias: "buyer", value: secret, kind: "account" }],
    runTests: async () => {
      runCalls += 1;
      return makeReport({}, { caseId: "plan-secret", engine: "proxy" });
    }
  });
  const created = await service.createSession({
    plan: {
      id: "plan-secret",
      revision: 1,
      source: { intent: "短信验证" },
      steps: [{ id: "s1", kind: "manual", instruction }]
    },
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  assert.equal(created.status, "needs-input");
  assert.ok(!JSON.stringify(created.events).includes(secret), "事件不落 secret");

  const confirmed = await service.resolvePrecondition("sess-1", {
    instruction,
    actor: "alice"
  });
  assert.equal(confirmed.status, "ready");
  const confirmedEvent = confirmed.events.find(
    (event) => event.type === "precondition.confirmed"
  );
  assert.equal(confirmedEvent.payload.instruction, "输入 *** 后确认");
  assert.match(confirmedEvent.payload.instructionHash, /^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(confirmed.events).includes(secret), "事件不落 secret");

  await service.start("sess-1", { commandId: "start-secret" });
  const snapshot = await service.wait("sess-1");
  assert.equal(runCalls, 1);
  assert.equal(snapshot.status, "completed");
});

test("SessionService: 不同 secret 的 manual 指令不能互相代偿", async (t) => {
  let runCalls = 0;
  const first = "输入 alpha-secret 后确认";
  const second = "输入 beta-secret 后确认";
  const { service } = makeService(t, {
    secrets: [
      { alias: "a", value: "alpha-secret", kind: "account" },
      { alias: "b", value: "beta-secret", kind: "account" }
    ],
    runTests: async () => {
      runCalls += 1;
      return makeReport({}, { caseId: "plan-two-manual", engine: "proxy" });
    }
  });
  const created = await service.createSession({
    plan: {
      id: "plan-two-manual",
      revision: 1,
      source: { intent: "两次人工" },
      steps: [
        { id: "s1", kind: "manual", instruction: first },
        { id: "s2", kind: "manual", instruction: second }
      ]
    },
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  assert.equal(created.status, "needs-input");

  const one = await service.resolvePrecondition("sess-1", {
    instruction: first,
    actor: "alice"
  });
  assert.equal(one.status, "needs-input");
  const pending = one.events
    .filter((event) => event.type === "precondition.evaluated")
    .at(-1);
  assert.equal(pending.payload.issues.length, 1);
  assert.equal(pending.payload.issues[0].instructionHash, manualInstructionHash(second));
  await assert.rejects(
    () => service.start("sess-1", { commandId: "start-one" }),
    /precondition-unmet/
  );
  assert.equal(runCalls, 0);

  const both = await service.resolvePrecondition("sess-1", {
    instruction: second,
    actor: "alice"
  });
  assert.equal(both.status, "ready");
  await service.start("sess-1", { commandId: "start-two" });
  const snapshot = await service.wait("sess-1");
  assert.equal(snapshot.status, "completed");
  assert.equal(runCalls, 1);
});

test("SessionService: stale plan、运行中重试与未知命令显式拒绝", async (t) => {
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  let releaseResolve;
  const release = new Promise((resolve) => {
    releaseResolve = resolve;
  });
  const { service } = makeService(t, {
    runTests: async () => {
      startedResolve();
      await release;
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  const updated = await service.updatePlan("sess-1", {
    expectedRevision: 1,
    steps: [
      { id: "s1", kind: "action", action: { instruction: "点击登录并等待" }, confidence: 0.5 }
    ]
  });
  assert.equal(updated.plan.revision, 2);

  await assert.rejects(
    () =>
      service.start("sess-1", {
        commandId: "start-1",
        expectedPlanRevision: 1
      }),
    /stale-plan/
  );
  await service.start("sess-1", {
    commandId: "start-2",
    expectedPlanRevision: 2
  });
  await started;
  await assert.rejects(
    () =>
      service.control("sess-1", {
        commandId: "retry-1",
        expectedPlanRevision: 2,
        command: { kind: "retry-case" }
      }),
    /session-not-terminal/
  );
  await assert.rejects(
    () =>
      service.control("sess-1", {
        commandId: "pause-1",
        expectedPlanRevision: 2,
        command: { kind: "pause" }
      }),
    /unsupported-control:pause/
  );
  await assert.rejects(
    () =>
      service.control("sess-1", {
        commandId: "stop-1",
        expectedPlanRevision: 1,
        command: { kind: "stop" }
      }),
    /stale-plan/
  );
  releaseResolve();
  const completed = await service.wait("sess-1");
  assert.equal(completed.attempts.length, 1);

  await service.control("sess-1", {
    commandId: "retry-2",
    expectedPlanRevision: 2,
    command: { kind: "retry-case" }
  });
  const retried = await service.wait("sess-1");
  assert.equal(retried.attempts.length, 2);
  assert.equal(retried.attempts[1].planRevision, 2);
  assert.equal(retried.status, "completed");
});

test("SessionService: 缺失断言计数 fail closed，store 不再补 0", async (t) => {
  const { root, service } = makeService(t, {
    runTests: async () =>
      makeReport({}, { caseId: "plan-proxy", engine: "proxy", assertionFailures: undefined })
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await service.start("sess-1", { commandId: "start-1" });
  const snapshot = await service.wait("sess-1");
  assert.equal(snapshot.status, "error");
  assert.equal(snapshot.result.verdict, "unverified");
  assert.equal(snapshot.result.gate.result, "fail");
  assert.equal(snapshot.attempts[0].status, "error");

  const store = new SessionStore(root, { ownerId: "owner-store" });
  await store.create({
    id: "plain-session",
    intent: { goal: "登录", platforms: ["android"] },
    planId: "plain-plan",
    platform: "android",
    deviceSerial: "emulator-1"
  });
  await assert.rejects(
    () =>
      store.recordAttempt({
        attemptId: "a1",
        sessionId: "plain-session",
        planId: "plain-plan",
        planRevision: 1,
        kind: "initial",
        status: "completed",
        verdict: "passed",
        startedAt: "2026-12-07T00:00:00.000Z",
        finishedAt: "2026-12-07T00:00:01.000Z",
        steps: []
      }),
    /attempt-invalid/
  );
});

test("SessionService: unknownAssertionCounters 缺失也显式 fail closed", async (t) => {
  const { service } = makeService(t, {
    runTests: async () =>
      makeReport(
        { unknownAssertionCounters: undefined },
        { caseId: "plan-proxy", engine: "proxy" }
      )
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await service.start("sess-1", { commandId: "start-unknown" });
  const snapshot = await service.wait("sess-1");
  assert.equal(snapshot.status, "error");
  assert.equal(snapshot.result.verdict, "unverified");
  assert.equal(snapshot.attempts[0].reason, "assertion-counters-unknown");
});

test("SessionService: 进程恢复把运行中会话置为 error/unverified", async (t) => {
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  const { root, service } = makeService(t, {
    runTests: async () => {
      startedResolve();
      return new Promise(() => {});
    }
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await service.start("sess-1", { commandId: "start-1" });
  await started;

  const other = makeServiceAt(t, root, {
    ownerId: "owner-b",
    runTests: async () => makeReport()
  });
  const recovered = await other.recoverInterrupted();
  assert.equal(recovered.length, 1);
  const snapshot = await other.readSnapshot("sess-1");
  assert.equal(snapshot.status, "error");
  assert.equal(snapshot.result.verdict, "unverified");
  assert.equal(snapshot.result.gate.result, "fail");
  assert.deepEqual(snapshot.result.gate.reasons, ["process-restarted"]);
  assert.equal(snapshot.attempts.length, 1);
  assert.equal(snapshot.attempts[0].unverifiedCause, "process-restarted");
});

test("SessionService: auto 只在编译前按 Plan 选择 proxy，显式 native 失败不回退", async (t) => {
  const engines = [];
  const { service } = makeService(t, {
    chat: async () => JSON.stringify({ steps: [{ kind: "action", instruction: "点击登录" }] }),
    runTests: async (request) => {
      engines.push(request.engine);
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });

  await service.createSession({
    goal: "登录",
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "auto"
  });
  assert.equal((await service.capabilities("sess-1")).observation, "case");
  await service.start("sess-1", { commandId: "start-goal" });
  await service.wait("sess-1");
  assert.deepEqual(engines, ["proxy"]);

  const native = makeService(t, {
    runTests: async (request) => {
      engines.push(request.engine);
      return makeReport({}, { caseId: "plan-native", engine: "native-ios" });
    }
  });
  await native.service.createSession({
    plan: nativePlan(),
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "auto"
  });
  assert.equal((await native.service.capabilities("sess-1")).stop, "case-boundary");
  await native.service.start("sess-1", { commandId: "start-native" });
  await native.service.wait("sess-1");
  assert.deepEqual(engines, ["proxy", "native"]);

  let fallbackCalls = 0;
  const invalid = makeService(t, {
    runTests: async () => {
      fallbackCalls += 1;
      return makeReport({}, { caseId: "plan-native", engine: "native-ios" });
    }
  });
  await invalid.service.createSession({
    plan: {
      id: "plan-invalid-native",
      revision: 1,
      source: { intent: "登录" },
      steps: [
        {
          id: "s1",
          kind: "action",
          action: { instruction: "点击", structured: { action: "tap" } },
          confidence: 1
        }
      ]
    },
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "auto"
  });
  await assert.rejects(
    () => invalid.service.start("sess-1", { commandId: "start-invalid" }),
    /native-invalid-action/
  );
  assert.equal(fallbackCalls, 0);
});

test("SessionService: 局部重生成只支持 action/manual，整体重生成产生新 revision", async (t) => {
  let chatCalls = 0;
  const { root, service } = makeService(t, {
    chat: async () => {
      chatCalls += 1;
      if (chatCalls === 1) return JSON.stringify({ instruction: "点击登录并等待首页" });
      return JSON.stringify({ steps: [{ kind: "action", instruction: "整体重生成步骤" }] });
    }
  });
  await service.createSession({
    plan: {
      id: "plan-edit",
      revision: 1,
      source: { intent: "登录", taskDesc: "打开应用并登录" },
      steps: [
        { id: "s1", kind: "action", action: { instruction: "点击登录" }, confidence: 0.5 },
        { id: "s2", kind: "assert", dependsOn: ["s1"], expectation: { hints: ["首页"] } }
      ]
    },
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });

  await assert.rejects(
    () =>
      service.regenerateStep("sess-1", {
        stepId: "s2",
        instruction: "改写断言",
        expectedRevision: 1
      }),
    /plan-generation-invalid/
  );
  assert.equal(chatCalls, 0);

  const regenerated = await service.regenerateStep("sess-1", {
    stepId: "s1",
    instruction: "改写步骤",
    expectedRevision: 1
  });
  assert.equal(regenerated.plan.revision, 2);
  assert.equal(regenerated.plan.steps[0].id, "s1");
  assert.equal(regenerated.plan.steps[0].action.instruction, "点击登录并等待首页");

  await assert.rejects(
    () =>
      service.regenerateStep("sess-1", {
        stepId: "s1",
        instruction: "陈旧版本",
        expectedRevision: 1
      }),
    /stale-plan/
  );

  const whole = await service.regeneratePlan("sess-1", { expectedRevision: 2 });
  assert.equal(whole.plan.revision, 3);
  assert.notEqual(whole.plan.revision, 1);
  assert.equal(whole.plan.steps[0].action.instruction, "整体重生成步骤");
  assert.ok(
    fs.existsSync(
      path.join(root, ".artemis", "design", "session-plans", "plan-edit", "3.json")
    )
  );

  const replaced = await service.updatePlan("sess-1", {
    expectedRevision: 3,
    plan: {
      id: "plan-edit",
      revision: 3,
      source: { intent: "登录" },
      steps: [{ id: "s9", kind: "wait", condition: { timeoutMs: 1000 } }]
    }
  });
  assert.equal(replaced.plan.revision, 4);
});

test("SessionService: proxy 在真实结果完成后到达的 stop 不追改通过结果", async (t) => {
  const { root, service } = makeService(t);
  let other = null;
  const owner = new SessionService(root, {
    ownerId: "owner-a",
    newId: () => "sess-1",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null,
    runTests: async () => {
      await other.control("sess-1", {
        commandId: "stop-after-pass",
        command: { kind: "stop" }
      });
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });
  other = new SessionService(root, { ownerId: "owner-b" });
  await owner.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await owner.start("sess-1", { commandId: "start-after-pass" });
  const snapshot = await owner.wait("sess-1");
  assert.equal(snapshot.stopRequested, true);
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.result.verdict, "passed");
  const resultEvent = snapshot.events.find(
    (event) => event.type === "attempt.result"
  );
  assert.equal(resultEvent.payload.stopObserved, false);
});

test("SessionService: 两个 service 慢 host check 并发 start 只有一个执行", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let hostCalls = 0;
  let releaseHost;
  const hostGate = new Promise((resolve) => {
    releaseHost = resolve;
  });
  let releaseRun;
  const runGate = new Promise((resolve) => {
    releaseRun = resolve;
  });
  let runCalls = 0;
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  const base = {
    hostChecks: async () => {
      hostCalls += 1;
      if (hostCalls >= 2) releaseHost();
      await hostGate;
      return { checks: [], devicePresent: true };
    },
    gateCheck: async () => null,
    runTests: async () => {
      runCalls += 1;
      startedResolve();
      await runGate;
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  };
  const a = new SessionService(root, {
    ...base,
    ownerId: "owner-a",
    now: () => new Date(),
    newId: () => "sess-1"
  });
  const b = new SessionService(root, {
    ...base,
    ownerId: "owner-b",
    now: () => new Date(),
    newId: () => "sess-1"
  });
  await a.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });

  const first = a.start("sess-1", { commandId: "start-a" });
  const second = b.start("sess-1", { commandId: "start-b" });
  const settled = await Promise.allSettled([first, second]);
  assert.equal(hostCalls, 2);
  assert.equal(settled.filter((entry) => entry.status === "fulfilled").length, 1);
  const winner = settled[0].status === "fulfilled" ? a : b;
  const rejected = settled.find((entry) => entry.status === "rejected");
  assert.ok(rejected);
  assert.match(
    String(rejected.reason),
    /session-running|session-not-ready/
  );
  await Promise.race([
    started,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("并发 start 未进入执行")), 2_000)
    )
  ]);
  assert.equal(runCalls, 1);

  releaseRun();
  const snapshot = await winner.wait("sess-1");
  assert.equal(snapshot.attempts.length, 1);
  assert.equal(snapshot.status, "completed");
});

test("SessionService: source 快照保留 taskDesc，proxy losses 显式接受后才启动", async (t) => {
  const sourceCase = {
    id: "TC_PROXY",
    name: "代理用例",
    semanticId: null,
    displayId: "TC_PROXY",
    preconditions: ["已登录"],
    taskDesc: "原始代理任务描述",
    screens: ["首页"],
    feature: null,
    exploreSteps: [],
    hintScreens: [],
    scriptProvenance: { asserts: 1, explores: 0 },
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "text", value: "登录" },
        expect: { hints: ["首页"] }
      }
    ],
    dependencies: [],
    engine: "artemis",
    engineReason: null
  };
  let capturedTestsPath = null;
  const { root, service } = makeService(t, {
    runTests: async (request) => {
      capturedTestsPath = request.testsPath;
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });
  const created = await service.createSession({
    sourceCase,
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "auto"
  });
  assert.equal(created.status, "ready");
  assert.equal((await service.capabilities("sess-1")).observation, "case");
  assert.ok(created.sourceSnapshot);
  assert.match(created.sourceSnapshot.sha256, /^[a-f0-9]{64}$/);
  assert.equal(created.sourceSnapshot.nativeReady, false);
  assert.match(created.sourceSnapshot.path, /session-sources/);
  const recoveryStore = new SessionStore(root, { ownerId: "owner-b" });
  assert.deepEqual(await recoveryStore.recoverInterrupted("owner-b"), []);

  await assert.rejects(
    () => service.start("sess-1", { commandId: "start-no-loss" }),
    /accepted-loss-required/
  );
  const warned = await service.readSnapshot("sess-1");
  const lossCodes = [
    ...new Set(
      warned.warnings
        .filter((warning) => warning.startsWith("loss:"))
        .map((warning) => warning.slice("loss:".length).split("@")[0])
    )
  ];
  assert.ok(lossCodes.includes("structured-action-flattened"));
  assert.equal(warned.status, "ready");

  await service.start("sess-1", {
    commandId: "start-accepted",
    acceptedLossCodes: lossCodes
  });
  await service.wait("sess-1");
  assert.ok(capturedTestsPath);
  const materialized = JSON.parse(fs.readFileSync(capturedTestsPath, "utf8"));
  assert.equal(materialized.flows[0].taskDesc, "原始代理任务描述");
});

test("SessionService: session.configured 不可读也不绕过文档 sourceSnapshot", async (t) => {
  const sourceCase = {
    id: "TC_CORRUPT_CONFIG",
    name: "配置损坏用例",
    semanticId: null,
    displayId: "TC_CORRUPT_CONFIG",
    preconditions: [],
    taskDesc: "配置损坏仍保留的任务",
    screens: ["首页"],
    feature: null,
    exploreSteps: [],
    hintScreens: [],
    scriptProvenance: { asserts: 1, explores: 0 },
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "text", value: "登录" },
        expect: { hints: ["首页"] }
      }
    ],
    dependencies: [],
    engine: "artemis",
    engineReason: null
  };
  let capturedTestsPath = null;
  const { root, service } = makeService(t, {
    runTests: async (request) => {
      capturedTestsPath = request.testsPath;
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });
  await service.createSession({
    sourceCase,
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "auto"
  });
  await assert.rejects(
    () => service.start("sess-1", { commandId: "probe-loss" }),
    /accepted-loss-required/
  );
  const lossCodes = [
    ...new Set(
      (await service.readSnapshot("sess-1")).warnings
        .filter((warning) => warning.startsWith("loss:"))
        .map((warning) => warning.slice("loss:".length).split("@")[0])
    )
  ];
  const eventsFile = path.join(
    root,
    ".artemis",
    "design",
    "sessions",
    "sess-1.events.jsonl"
  );
  const lines = fs
    .readFileSync(eventsFile, "utf8")
    .split("\n")
    .map((line) =>
      line.includes('"type":"session.configured"') ? "{broken-event" : line
    );
  fs.writeFileSync(eventsFile, lines.join("\n"));

  await service.start("sess-1", {
    commandId: "start-after-configuring-corruption",
    acceptedLossCodes: lossCodes
  });
  await service.wait("sess-1");
  assert.ok(capturedTestsPath);
  const materialized = JSON.parse(fs.readFileSync(capturedTestsPath, "utf8"));
  assert.equal(materialized.flows[0].taskDesc, "配置损坏仍保留的任务");
});

test("SessionService: 源快照损坏或哈希不符时 fail closed", async (t) => {
  const sourceCase = {
    id: "TC_CORRUPT_SNAPSHOT",
    name: "快照损坏用例",
    semanticId: null,
    displayId: "TC_CORRUPT_SNAPSHOT",
    preconditions: [],
    taskDesc: "快照损坏",
    screens: [],
    feature: null,
    exploreSteps: [],
    hintScreens: [],
    scriptProvenance: null,
    actions: [],
    dependencies: [],
    engine: "artemis",
    engineReason: null
  };
  const { root, service } = makeService(t);
  const created = await service.createSession({
    sourceCase,
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "auto"
  });
  assert.ok(created.sourceSnapshot);
  fs.writeFileSync(
    path.join(root, created.sourceSnapshot.path),
    JSON.stringify({ schemaVersion: 1, sourceCase: { id: "tampered" } })
  );
  await assert.rejects(
    () => service.start("sess-1", { commandId: "start-corrupt" }),
    /source-snapshot-invalid/
  );
  assert.equal((await service.readSnapshot("sess-1")).status, "ready");
  fs.rmSync(path.join(root, created.sourceSnapshot.path));
  await assert.rejects(
    () => service.start("sess-1", { commandId: "start-missing" }),
    /source-snapshot-invalid/
  );
});

test("SessionService: 并发失败的前置检查不能把 winner 从 running demote", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-demote-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let releaseB;
  const releaseBLater = new Promise((resolve) => {
    releaseB = resolve;
  });
  let bEnteredResolve;
  const bEntered = new Promise((resolve) => {
    bEnteredResolve = resolve;
  });
  let releaseRun;
  const runGate = new Promise((resolve) => {
    releaseRun = resolve;
  });
  const a = new SessionService(root, {
    ownerId: "owner-a",
    hostChecks: async () => {
      await bEntered;
      return { checks: [], devicePresent: true };
    },
    gateCheck: async () => null,
    secrets: [{ alias: "buyer", value: "secret-value", kind: "account" }],
    runTests: async () => {
      await runGate;
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });
  const b = new SessionService(root, {
    ownerId: "owner-b",
    hostChecks: async () => {
      bEnteredResolve();
      await releaseBLater;
      return { checks: [], devicePresent: true };
    },
    gateCheck: async () => null,
    secrets: []
  });
  await a.createSession({
    id: "sess-demote",
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy",
    intent: {
      goal: "登录",
      platforms: ["android"],
      dataNeeds: [{ kind: "account", alias: "buyer" }]
    }
  });

  const aStart = a.start("sess-demote", { commandId: "start-a" });
  const bStart = b.start("sess-demote", { commandId: "start-b" });
  await bEntered;
  await aStart;
  assert.equal((await a.readSnapshot("sess-demote")).status, "running");

  releaseB();
  await assert.rejects(bStart, /session-running:concurrent-start/);
  assert.equal((await a.readSnapshot("sess-demote")).status, "running");

  releaseRun();
  const snapshot = await a.wait("sess-demote");
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.attempts.length, 1);
});

test("SessionService: testsPath/caseId 也计算 sourceNativeReady，显式 native 拒绝非 native 源", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-source-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(root, "tests.json"),
    JSON.stringify({
      flows: [
        {
          id: "TC_FILE",
          name: "文件代理用例",
          taskDesc: "文件任务",
          screens: ["首页"],
          engine: "artemis",
          actions: [
            {
              stepIndex: 0,
              action: "tap",
              target: { kind: "text", value: "登录" },
              expect: { hints: ["首页"] }
            }
          ],
          expectations: [{ kind: "assert" }],
          dependencies: []
        }
      ]
    })
  );
  const service = makeServiceAt(t, root, {
    runtime: { configDirAbs: root }
  });
  const created = await service.createSession({
    testsPath: path.join(root, "tests.json"),
    caseId: "TC_FILE",
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "auto"
  });
  assert.equal(created.status, "ready");
  assert.equal((await service.capabilities("sess-1")).observation, "case");
  assert.equal(created.sourceSnapshot.nativeReady, false);

  const explicit = makeServiceAt(t, root, {
    newId: () => "sess-native",
    runtime: { configDirAbs: root }
  });
  await explicit.createSession({
    testsPath: path.join(root, "tests.json"),
    caseId: "TC_FILE",
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "native"
  });
  await assert.rejects(
    () => explicit.start("sess-native", { commandId: "start-native" }),
    /native-source-not-ready/
  );
});

test("SessionService: 跨进程 stop 持久化并由 owner 观测后才映射取消", async (t) => {
  const { root, service } = makeService(t, {
    runTests: async (request) => {
      await request.onTracePoll({ traceId: "trace-1", status: "running" });
      const aborted = request.shouldAbort();
      return makeReport(
        {},
        {
          caseId: "plan-proxy",
          engine: "proxy",
          traceId: "trace-1",
          status: aborted ? "failed" : "passed",
          executionVerdict: aborted ? "failed" : "passed",
          error: aborted ? "任务已取消" : null
        }
      );
    }
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  // Recreate with a runTests that blocks until the external stop is issued.
  const owner = new SessionService(root, {
    ownerId: "owner-a",
    newId: () => "sess-1",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null,
    runTests: async (request) => {
      startedResolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
      await request.onTracePoll({ traceId: "trace-1", status: "running" });
      const aborted = request.shouldAbort();
      return makeReport(
        {},
        {
          caseId: "plan-proxy",
          engine: "proxy",
          traceId: "trace-1",
          status: aborted ? "failed" : "passed",
          executionVerdict: aborted ? "failed" : "passed",
          error: aborted ? "任务已取消" : null
        }
      );
    }
  });
  const other = new SessionService(root, {
    ownerId: "owner-b",
    hostChecks: async () => ({ checks: [], devicePresent: true })
  });
  await owner.start("sess-1", { commandId: "start-a" });
  await started;
  await other.control("sess-1", {
    commandId: "stop-b",
    command: { kind: "stop" }
  });
  const snapshot = await owner.wait("sess-1");
  assert.equal(snapshot.stopRequested, true);
  assert.equal(snapshot.status, "cancelled");
  assert.equal(snapshot.result.verdict, "unverified");
  const resultEvent = snapshot.events.find(
    (event) => event.type === "attempt.result"
  );
  assert.equal(resultEvent.payload.stopObserved, true);
});

test("SessionService: stop 在 running 后、activeRuns 前到达仍由 owner 观测", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-stop-window-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let other = null;
  class StopAfterBeginStore extends SessionStore {
    async beginRun(input) {
      const result = await super.beginRun(input);
      if (!result.duplicate && other !== null) {
        await other.control(result.receipt.sessionId, {
          commandId: "stop-window",
          command: { kind: "stop" }
        });
      }
      return result;
    }
  }
  const storeA = new StopAfterBeginStore(root, { ownerId: "owner-a" });
  const service = new SessionService(root, {
    store: storeA,
    ownerId: "owner-a",
    newId: () => "sess-1",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null,
    runTests: async (request) => {
      const aborted = request.shouldAbort();
      return makeReport(
        {},
        {
          caseId: "plan-proxy",
          engine: "proxy",
          status: aborted ? "failed" : "passed",
          executionVerdict: aborted ? "failed" : "passed",
          error: aborted ? "任务已取消" : null
        }
      );
    }
  });
  other = new SessionService(root, { ownerId: "owner-b" });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await service.start("sess-1", { commandId: "start-window" });
  const snapshot = await service.wait("sess-1");
  assert.equal(snapshot.stopRequested, true);
  assert.equal(snapshot.status, "cancelled");
  assert.equal(snapshot.result.verdict, "unverified");
});

test("SessionService: recordAttempt 失败收尾为 error，不留下 running", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-record-fail-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  class FailingAttemptStore extends SessionStore {
    async recordAttempt() {
      throw new Error("disk-full");
    }
  }
  const store = new FailingAttemptStore(root, { ownerId: "owner-a" });
  const service = new SessionService(root, {
    store,
    ownerId: "owner-a",
    newId: () => "sess-1",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null,
    runTests: async () =>
      makeReport({}, { caseId: "plan-proxy", engine: "proxy" })
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await service.start("sess-1", { commandId: "start-record-fail" });
  const snapshot = await service.wait("sess-1");
  assert.equal(snapshot.status, "error");
  assert.equal(snapshot.result.verdict, "unverified");
  assert.equal(snapshot.result.gate.result, "fail");
  assert.equal(snapshot.attempts.length, 1);
  assert.match(snapshot.attempts[0].reason, /disk-full/);
});

test("SessionService: sourceCase 确定性投影与 getSessionService 缓存", async (t) => {
  const { root, service } = makeService(t);
  const created = await service.createSession({
    sourceCase: {
      id: "TC_1",
      name: "登录",
      semanticId: null,
      displayId: "TC_1",
      preconditions: [],
      taskDesc: "打开应用并登录",
      screens: ["首页"],
      feature: null,
      exploreSteps: [],
      hintScreens: [],
      scriptProvenance: { asserts: 1, explores: 0 },
      actions: [
        {
          stepIndex: 0,
          action: "tap",
          target: { kind: "text", value: "登录" },
          expect: { hints: ["首页"] }
        }
      ],
      dependencies: [],
      engine: "native",
      engineReason: null
    },
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "auto"
  });
  assert.equal(created.status, "ready");
  assert.ok(
    created.plan.steps.some(
      (step) => step.kind === "action" && step.action.structured !== undefined
    )
  );
  assert.equal((await service.capabilities("sess-1")).stop, "case-boundary");

  const runtime = { project: { rootDir: root } };
  assert.equal(getSessionService(runtime), getSessionService(runtime));
});

test("SessionService: 未执行会话导出 triage，不伪造结论", async (t) => {
  const { service } = makeService(t);
  await service.createSession({
    plan: manualPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  const exported = await service.export("sess-1");
  assert.equal(exported.session.id, "sess-1");
  assert.equal(exported.result, null);
  assert.equal(exported.triage.verdict, null);
  assert.equal(exported.triage.nextSteps[0].kind, "none");
  assert.deepEqual(exported.capabilities.retryCase, true);
});

test("SessionService: 两个 service 的编辑/启动竞态不会在 running 后改 revision", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-plan-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let hostEnteredResolve;
  const hostEntered = new Promise((resolve) => {
    hostEnteredResolve = resolve;
  });
  let releaseHost;
  const hostGate = new Promise((resolve) => {
    releaseHost = resolve;
  });
  let runCalls = 0;
  const base = {
    ownerId: "owner-a",
    newId: () => "sess-race",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null,
    secrets: [],
    runTests: async () => {
      runCalls += 1;
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  };
  const a = new SessionService(root, base);
  const b = new SessionService(root, {
    ...base,
    ownerId: "owner-b",
    hostChecks: async () => {
      hostEnteredResolve();
      await hostGate;
      return { checks: [], devicePresent: true };
    }
  });
  await a.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });

  const pendingStart = b.start("sess-race", { commandId: "start-race" });
  await hostEntered;
  const edited = await a.updatePlan("sess-race", {
    expectedRevision: 1,
    steps: [
      {
        id: "s1",
        kind: "action",
        action: { instruction: "点击注册" },
        confidence: 0.5
      }
    ]
  });
  assert.equal(edited.plan.revision, 2);
  releaseHost();
  await assert.rejects(() => pendingStart, /stale-plan/);
  assert.equal(runCalls, 0);
  const snapshot = await a.readSnapshot("sess-race");
  assert.equal(snapshot.status, "ready");
  assert.equal(snapshot.planRevision, 2);

  await a.start("sess-race", { commandId: "start-a" });
  await a.wait("sess-race");
  await assert.rejects(
    () =>
      b.updatePlan("sess-race", {
        expectedRevision: 2,
        steps: [
          {
            id: "s1",
            kind: "action",
            action: { instruction: "点击登录" },
            confidence: 0.5
          }
        ]
      }),
    /session-terminal/
  );
  assert.equal((await a.readSnapshot("sess-race")).planRevision, 2);
});

test("SessionService: stop/retry 干预进入 attempt 证据投影", async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  let calls = 0;
  const { service } = makeService(t, {
    runTests: async () => {
      calls += 1;
      if (calls === 1) {
        startedResolve();
        await gate;
      }
      return makeReport({}, { caseId: "plan-proxy", engine: "proxy" });
    }
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await service.start("sess-1", { commandId: "start-intervention" });
  await started;
  await service.control("sess-1", {
    commandId: "stop-intervention",
    command: { kind: "stop" }
  });
  release();
  await service.wait("sess-1");
  await service.control("sess-1", {
    commandId: "retry-intervention",
    command: { kind: "retry-case" }
  });
  await service.wait("sess-1");
  const exported = await service.export("sess-1");
  assert.deepEqual(
    exported.interventions.map((entry) => [entry.attemptId, entry.kind]),
    [
      ["attempt-1", "stop"],
      ["attempt-2", "retry"]
    ]
  );
  assert.deepEqual(exported.attempts[0].interventions.map((entry) => entry.kind), ["stop"]);
  assert.deepEqual(exported.attempts[1].interventions.map((entry) => entry.kind), ["retry"]);
  assert.equal(exported.interventions[0].planRevision, 1);
});

test("SessionService: live trace/evidence 只取活动 attempt 的 trace，重试不沿用上次", async (t) => {
  let firstStartedResolve;
  let secondStartedResolve;
  const firstStarted = new Promise((resolve) => {
    firstStartedResolve = resolve;
  });
  const secondStarted = new Promise((resolve) => {
    secondStartedResolve = resolve;
  });
  let releaseFirst;
  let releaseSecond;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const secondGate = new Promise((resolve) => {
    releaseSecond = resolve;
  });
  let calls = 0;
  const { root, service } = makeService(t, {
    runTests: async (request) => {
      calls += 1;
      const traceId = calls === 1 ? "trace-live-1" : "trace-live-2";
      await request.onStepEvent({
        caseId: "plan-native",
        traceId,
        phase: "start",
        stepIndex: 0,
        action: "tap",
        screenshotPath: "session-steps/step-0.png",
        axPath: "session-steps/step-0-ax.json"
      });
      if (calls === 1) {
        firstStartedResolve();
        await firstGate;
      } else {
        secondStartedResolve();
        await secondGate;
      }
      await request.onStepEvent({
        caseId: "plan-native",
        traceId,
        phase: "finish",
        stepIndex: 0,
        action: "tap",
        status: "passed",
        screenshotPath: "session-steps/step-0.png",
        axPath: "session-steps/step-0-ax.json"
      });
      return makeReport(
        {},
        { caseId: "plan-native", engine: "native-ios", traceId }
      );
    }
  });
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    "base64"
  );
  const traceDir = (traceId) => path.join(root, ".artemis", "traces", traceId);
  for (const traceId of ["trace-live-1", "trace-live-2"]) {
    fs.mkdirSync(path.join(traceDir(traceId), "session-steps"), { recursive: true });
    fs.writeFileSync(path.join(traceDir(traceId), "session-steps", "step-0.png"), png);
    fs.writeFileSync(
      path.join(traceDir(traceId), "session-steps", "step-0-ax.json"),
      JSON.stringify({ schemaVersion: 1, traceId, step: 0, nodes: [] })
    );
  }
  const artifactDeps = {
    store: new MemoryStore(),
    env: {},
    workspaceRoot: path.dirname(root),
    localHostId: null
  };
  const renderLive = (detail) =>
    renderSessionWorkbench({
      detail,
      rootPath: root,
      capabilities: { actions: false, usage: false, mode: "standalone", role: "viewer" }
    });
  const artifactStatus = async (href) => {
    const response = await handleArtifactRequest(
      new URL(`http://x${href}`),
      artifactDeps
    );
    return response.status;
  };

  await service.createSession({
    plan: nativePlan(),
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "native"
  });
  await service.start("sess-1", { commandId: "live-trace-start" });
  await firstStarted;
  const firstLive = await service.export("sess-1");
  assert.equal(firstLive.live.traceId, "trace-live-1");
  assert.equal(firstLive.live.steps[0].screenshotPath, "session-steps/step-0.png");
  const firstHtml = renderLive(firstLive);
  const htmlText = (html) => html.replace(/&amp;/g, "&");
  const firstHref = `/panel/artifact?project=${encodeURIComponent(root)}&path=${encodeURIComponent(
    ".artemis/traces/trace-live-1/session-steps/step-0.png"
  )}`;
  assert.ok(htmlText(firstHtml).includes(firstHref), "live 截图链接使用当前 attempt trace");
  assert.equal(await artifactStatus(firstHref), 200);
  const firstAxHref = `/panel/artifact?project=${encodeURIComponent(root)}&path=${encodeURIComponent(
    ".artemis/traces/trace-live-1/session-steps/step-0-ax.json"
  )}`;
  assert.ok(htmlText(firstHtml).includes(firstAxHref), "live AX 链接使用当前 attempt trace");
  assert.equal(await artifactStatus(firstAxHref), 200);
  releaseFirst();
  const firstDone = await service.wait("sess-1");
  assert.equal(firstDone.attempts[0].traceId, "trace-live-1");

  await service.control("sess-1", {
    commandId: "live-trace-retry",
    command: { kind: "retry-case" }
  });
  await secondStarted;
  const retryLive = await service.export("sess-1");
  assert.equal(retryLive.live.attemptId, "attempt-2");
  assert.equal(retryLive.live.traceId, "trace-live-2");
  assert.notEqual(retryLive.live.traceId, "trace-live-1");
  const retryHtml = renderLive(retryLive);
  const artifactPaths = (html) =>
    [
      ...new Set(
        [...htmlText(html).matchAll(/\/panel\/artifact\?[^"]*?path=([^&"]+)/g)].map(
          (match) => decodeURIComponent(match[1])
        )
      )
    ].sort();
  const expectedRetryPaths = [
    ".artemis/traces/trace-live-1/session-steps/step-0-ax.json",
    ".artemis/traces/trace-live-1/session-steps/step-0.png",
    ".artemis/traces/trace-live-2/session-steps/step-0-ax.json",
    ".artemis/traces/trace-live-2/session-steps/step-0.png"
  ].sort();
  assert.deepEqual(
    artifactPaths(retryHtml),
    expectedRetryPaths,
    "上一 attempt 证据用 trace-A，活动 live 用 trace-B，不混用"
  );
  assert.match(htmlText(retryHtml), /当前重试运行中；最近证据与 Triage 属于已完成 attempt-1/);
  for (const pathValue of expectedRetryPaths) {
    const href = `/panel/artifact?project=${encodeURIComponent(root)}&path=${encodeURIComponent(
      pathValue
    )}`;
    assert.equal(await artifactStatus(href), 200, pathValue);
  }
  releaseSecond();
  const retried = await service.wait("sess-1");
  const terminal = await service.export("sess-1");
  assert.equal(terminal.live, null);
  assert.equal(
    terminal.triage.evidence.find((link) => link.kind === "trace")?.path,
    "trace-live-2",
    "终态 Triage 证据使用最新 attempt trace"
  );
  const terminalHtml = renderLive(terminal);
  assert.deepEqual(
    artifactPaths(terminalHtml),
    [
      ".artemis/traces/trace-live-2/session-steps/step-0-ax.json",
      ".artemis/traces/trace-live-2/session-steps/step-0.png"
    ].sort(),
    "终态证据仍只使用最新 attempt 的 trace"
  );
  assert.deepEqual(
    retried.attempts.map((attempt) => attempt.traceId),
    ["trace-live-1", "trace-live-2"]
  );
});

test("SessionService: native 最低校验不可用贯通步骤、attempt、持久化、门禁和 triage", async (t) => {
  for (const platform of ["ios", "android"]) {
    for (const error of [
      "foreground-unavailable",
      "foreground-unsupported",
      "foreground-app-unspecified",
      "observation-empty"
    ]) {
      await t.test(`${platform}: ${error}`, async (t) => {
        let live;
        const { root, service } = makeService(t, {
          runTests: async (request) => {
            await request.onCaseEvent({
              phase: "start",
              caseId: "plan-native",
              traceId: "trace-minimum",
              status: "running",
              index: 1,
              total: 1
            });
            await request.onStepEvent({
              caseId: "plan-native",
              traceId: "trace-minimum",
              phase: "start",
              stepIndex: 0,
              action: "tap"
            });
            await request.onStepEvent({
              caseId: "plan-native",
              traceId: "trace-minimum",
              phase: "finish",
              stepIndex: 0,
              action: "tap",
              status: "unverified"
            });
            live = (await service.export(request.sessionId)).live;
            await request.onCaseEvent({
              phase: "finish",
              caseId: "plan-native",
              traceId: "trace-minimum",
              status: "failed",
              error: `step 0: ${error}`,
              index: 1,
              total: 1
            });
            return makeReport({}, {
              status: "failed",
              engine: `native-${platform}`,
              traceId: "trace-minimum",
              executionVerdict: "unverified",
              assertionFailures: { hard: 0, soft: 0 },
              error: `step 0: ${error}`,
              testSummary: {
                taskStatus: "unverified",
                passed: 0,
                failed: 0,
                inconclusive: 0,
                unchecked: 1,
                synthesized: true,
                failedItems: []
              },
              failure: {
                domain: "environment",
                confidence: "medium",
                reason: error,
                evidence: [error]
              }
            });
          }
        });
        await service.createSession({
          plan: nativePlan(),
          platform,
          deviceSerial: platform === "ios" ? "SIM-1" : "emulator-1",
          engine: "native"
        });
        await service.start("sess-1", { commandId: "start-minimum" });
        const snapshot = await service.wait("sess-1");
        const attempt = snapshot.attempts[0];
        assert.equal(snapshot.status, "completed");
        assert.equal(attempt.status, "completed");
        assert.equal(attempt.verdict, "unverified");
        assert.equal(attempt.unverifiedCause, "native-minimum-check-unavailable");
        assert.equal(attempt.reason, `step 0: ${error}`);
        assert.deepEqual(attempt.assertionFailures, { hard: 0, soft: 0 });
        assert.deepEqual(attempt.steps, [
          { stepId: "s2", index: 0, status: "unverified" }
        ]);
        assert.equal(live.steps[0].status, "unverified");
        assert.equal(snapshot.result.verdict, "unverified");
        assert.deepEqual(snapshot.result.gate, {
          attemptId: attempt.attemptId,
          result: "fail",
          reasons: ["native-minimum-check-unavailable"]
        });
        const stepEvent = snapshot.events.find((event) => event.type === "step.finish");
        assert.equal(stepEvent.payload.status, "unverified");
        assert.equal(stepEvent.payload.stepId, "s2");
        const resultEvent = snapshot.events.find((event) => event.type === "attempt.result");
        assert.equal(resultEvent.payload.status, "completed");
        assert.equal(resultEvent.payload.verdict, "unverified");
        assert.equal(resultEvent.payload.unverifiedCause, "native-minimum-check-unavailable");
        assert.deepEqual(resultEvent.payload.assertionFailures, { hard: 0, soft: 0 });
        assert.equal(resultEvent.payload.failure.domain, "environment");
        assert.equal(resultEvent.payload.failure.confidence, "medium");
        assert.equal(resultEvent.payload.unresolvedAssertions, 0);

        const reloaded = makeServiceAt(t, root, { ownerId: "owner-reloaded" });
        const exported = await reloaded.export("sess-1");
        assert.deepEqual(exported.attempts, snapshot.attempts);
        assert.deepEqual(exported.events, snapshot.events);
        assert.deepEqual(exported.result, snapshot.result);
        assert.equal(exported.triage.verdict, "unverified");
        assert.equal(exported.triage.domain, null);
        assert.equal(exported.triage.confidence, null);
        assert.equal(exported.triage.gate.result, "fail");
        assert.match(exported.triage.summary, /最低校验不可用/);
        assert.match(exported.triage.summary, /无法确认.*前台.*稳定态/);
        assert.doesNotMatch(JSON.stringify(exported), /native-execution-error|proxy-assertions-unresolved/);
      });
    }
  }
});

test("SessionService: proxy 未核对断言即使 unchecked 非零也保持原有 cause 和门禁", async (t) => {
  const { root, service } = makeService(t, {
    runTests: async () => makeReport({}, {
      engine: "proxy",
      executionVerdict: "unverified",
      testSummary: {
        taskStatus: "completed",
        passed: 0,
        failed: 0,
        inconclusive: 0,
        unchecked: 2,
        synthesized: false,
        failedItems: [],
        adherence: { unresolved: 2, deferredTotal: 0, deferredReached: 0 }
      }
    })
  });
  await service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  await service.start("sess-1", { commandId: "start-proxy-unverified" });
  const snapshot = await service.wait("sess-1");
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.result.verdict, "unverified");
  assert.deepEqual(snapshot.result.assertionFailures, { hard: 0, soft: 0 });
  assert.deepEqual(snapshot.result.gate, {
    attemptId: snapshot.attempts[0].attemptId,
    result: "pass",
    reasons: []
  });
  assert.equal(snapshot.attempts[0].unverifiedCause, "proxy-assertions-unresolved");
  const resultEvent = snapshot.events.find((event) => event.type === "attempt.result");
  assert.equal(resultEvent.payload.unverifiedCause, "proxy-assertions-unresolved");
  assert.equal(resultEvent.payload.unresolvedAssertions, 2);
  const reloaded = makeServiceAt(t, root, { ownerId: "owner-reloaded" });
  const exported = await reloaded.export("sess-1");
  assert.deepEqual(exported.attempts, snapshot.attempts);
  assert.equal(exported.triage.gate.result, "pass");
  assert.equal(exported.triage.domain, null);
  assert.match(exported.triage.summary, /代理执行无法核对已声明断言/);
  assert.doesNotMatch(exported.triage.summary, /最低校验不可用|执行器异常/);
});

test("SessionService: native 未验证仅凭 summary 顶层 unchecked 标记最低校验不可用", async (t) => {
  for (const unchecked of [0, null]) {
    const { service } = makeService(t, {
      runTests: async () => makeReport({}, {
        status: "failed",
        executionVerdict: "unverified",
        testSummary: {
          taskStatus: "unverified",
          passed: 0,
          failed: 0,
          inconclusive: 0,
          unchecked,
          synthesized: true,
          failedItems: [],
          adherence: { unchecked: 1, unresolved: 1, deferredTotal: 0, deferredReached: 0 }
        }
      })
    });
    await service.createSession({
      plan: nativePlan(),
      platform: "ios",
      deviceSerial: "SIM-1",
      engine: "native"
    });
    await service.start("sess-1", { commandId: "start-unknown-unverified" });
    const snapshot = await service.wait("sess-1");
    assert.equal(snapshot.attempts[0].status, "completed");
    assert.equal(snapshot.attempts[0].verdict, "unverified");
    assert.equal(snapshot.attempts[0].unverifiedCause, undefined);
    assert.equal(snapshot.result.gate.result, "fail");
    assert.deepEqual(snapshot.result.gate.reasons, ["unverified-cause-missing"]);
  }
});

test("SessionService: native 执行器错误映射 error/unverified 并保留原因", async (t) => {
  for (const [status, error, signal] of [
    ["failed", "step 0: unsupported-action", { signal: "native-execution-error" }],
    ["submit-error", "native-ios 设备不可用：SIM-1", { signal: "native-execution-error" }],
    ["failed", "step 0: secret-unresolved:buyer", { signal: "native-execution-error" }]
  ]) {
    const { root, service } = makeService(t, {
      newId: () => `sess-${status}-${Math.random().toString(16).slice(2)}`,
      runTests: async () =>
        makeReport(
          {},
          {
            caseId: "plan-native",
            engine: "native-ios",
            status,
            error,
            executionVerdict: "unverified",
            executionError: signal,
            testSummary: {
              taskStatus: "error",
              passed: 0,
              failed: 0,
              inconclusive: 0,
              unchecked: 1,
              synthesized: true,
              failedItems: []
            }
          }
        )
    });
    const created = await service.createSession({
      plan: nativePlan(),
      platform: "ios",
      deviceSerial: "SIM-1",
      engine: "native"
    });
    await service.start(created.id, { commandId: `start-${created.id}` });
    const snapshot = await service.wait(created.id);
    assert.equal(snapshot.status, "error");
    assert.equal(snapshot.result.verdict, "unverified");
    assert.equal(snapshot.result.gate.result, "fail");
    assert.ok(snapshot.result.gate.reasons.includes("native-execution-error"));
    assert.equal(snapshot.attempts[0].status, "error");
    assert.equal(snapshot.attempts[0].unverifiedCause, "native-execution-error");
    assert.match(snapshot.attempts[0].reason, new RegExp(error.split(":")[0]));
    assert.deepEqual(snapshot.result.assertionFailures, { hard: 0, soft: 0 });
    const resultEvent = snapshot.events.find((event) => event.type === "attempt.result");
    assert.equal(resultEvent.payload.status, "error");
    assert.equal(resultEvent.payload.unverifiedCause, "native-execution-error");
    const reloaded = makeServiceAt(t, root, { ownerId: "owner-reloaded" });
    const exported = await reloaded.export(created.id);
    assert.deepEqual(exported.attempts, snapshot.attempts);
    assert.match(exported.triage.summary, /原生执行器异常/);
    assert.doesNotMatch(exported.triage.summary, /最低校验不可用|代理执行/);
    assert.equal(exported.triage.domain, null);
    assert.equal(exported.triage.gate.result, "fail");
  }
});

test("SessionService: running export/live DOM 来自活动 attempt 事件，不等完成后 attempts", async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  const { root, service } = makeService(t, {
    runTests: async (request) => {
      await request.onCaseEvent({
        phase: "start",
        caseId: "plan-native",
        traceId: null,
        status: "running",
        index: 1,
        total: 1
      });
      await request.onStepEvent({
        caseId: "plan-native",
        traceId: "trace-live",
        phase: "start",
        stepIndex: 0,
        action: "tap"
      });
      startedResolve();
      await gate;
      await request.onStepEvent({
        caseId: "plan-native",
        traceId: "trace-live",
        phase: "finish",
        stepIndex: 0,
        action: "tap",
        status: "passed",
        screenshotPath: "session-steps/step-0.png"
      });
      await request.onStepEvent({
        caseId: "plan-native",
        traceId: "trace-live",
        phase: "finish",
        stepIndex: 1,
        action: "wait",
        status: "passed"
      });
      return makeReport(
        {},
        { caseId: "plan-native", engine: "native-ios", traceId: "trace-live" }
      );
    }
  });
  await service.createSession({
    plan: nativePlan(),
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "native"
  });
  await service.start("sess-1", { commandId: "live-start" });
  await started;

  const running = await service.export("sess-1");
  assert.equal(running.attempts.length, 0, "attempt 只在完成后落盘");
  assert.ok(running.live, "运行中必须有服务端 live 投影");
  assert.equal(running.live.attemptId, "attempt-1");
  assert.equal(running.live.currentIndex, 1, "launch 不占用 native 0 基动作下标");
  assert.equal(running.live.currentStepId, "s2");
  assert.deepEqual(
    running.live.steps.map((step) => [step.index, step.planIndex, step.phase]),
    [[0, 1, "start"]]
  );
  const html = renderSessionWorkbench({
    detail: running,
    rootPath: root,
    capabilities: { actions: false, usage: false, mode: "standalone", role: "viewer" }
  });
  assert.match(html, /data-step-id="s2"[^>]*data-step-status="running"/);
  assert.match(html, />进行中</);
  assert.match(html, /data-step-id="s2"[\s\S]*?data-step-current>当前步骤/);
  assert.equal(html.includes("data-step-id=\"s1\" data-step-index=\"0\" data-step-status=\"pending\""), true);

  release();
  const terminal = await service.wait("sess-1");
  assert.equal(terminal.status, "completed");
  assert.equal((await service.export("sess-1")).live, null);
});

test("P0 E2E: native Plan 编辑→软警告→证据→重试仍保留首次 gate", async (t) => {
  const materialized = [];
  let runCalls = 0;
  const { service } = makeService(t, {
    runTests: async (request) => {
      runCalls += 1;
      materialized.push(JSON.parse(fs.readFileSync(request.testsPath, "utf8")));
      if (runCalls === 1) {
        await request.onCaseEvent({
          phase: "start",
          caseId: "plan-native",
          traceId: null,
          status: "running",
          index: 1,
          total: 1
        });
        await request.onStepEvent({
          caseId: "plan-native",
          traceId: "trace-native",
          phase: "start",
          stepIndex: 0,
          action: "tap"
        });
        await request.onStepEvent({
          caseId: "plan-native",
          traceId: "trace-native",
          phase: "finish",
          stepIndex: 0,
          action: "tap",
          status: "passed",
          screenshotPath: "session-steps/step-0.png",
          axSummary: "登录按钮",
          axPath: "session-steps/step-0-ax.json"
        });
        await request.onStepEvent({
          caseId: "plan-native",
          traceId: "trace-native",
          phase: "finish",
          stepIndex: 1,
          action: "wait",
          status: "warning",
          screenshotPath: "session-steps/step-1.png"
        });
        await request.onCaseEvent({
          phase: "finish",
          caseId: "plan-native",
          traceId: "trace-native",
          status: "passed",
          index: 1,
          total: 1
        });
        return makeReport(
          { warned: 1 },
          {
            caseId: "plan-native",
            engine: "native-ios",
            executionVerdict: "passed-with-warnings",
            assertionFailures: { hard: 0, soft: 1 },
            traceId: "trace-native"
          }
        );
      }
      return makeReport(
        {},
        { caseId: "plan-native", engine: "native-ios", traceId: "trace-native-clean" }
      );
    }
  });
  await service.createSession({
    plan: nativePlan(),
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "native"
  });
  const edited = await service.updatePlan("sess-1", {
    expectedRevision: 1,
    steps: [
      { id: "s1", kind: "launch", app: "com.example.app", reset: "fresh" },
      {
        id: "s2",
        kind: "action",
        action: {
          instruction: "点击登录并等待首页",
          structured: { action: "tap", target: { kind: "text", value: "登录" } }
        },
        confidence: 1
      },
      {
        id: "s3",
        kind: "assert",
        dependsOn: ["s2"],
        expectation: { hints: ["首页加载完成"] },
        severity: "soft"
      }
    ]
  });
  assert.equal(edited.plan.revision, 2);
  assert.equal(edited.status, "ready");

  await service.start("sess-1", { commandId: "native-e2e-start" });
  const first = await service.wait("sess-1");
  assert.equal(first.status, "completed");
  assert.equal(first.result.verdict, "passed-with-warnings");
  assert.equal(first.result.gate.result, "pass");
  assert.deepEqual(first.result.assertionFailures, { hard: 0, soft: 1 });
  assert.deepEqual(
    first.attempts[0].steps.map((step) => [step.stepId, step.status, step.severity]),
    [
      ["s2", "passed", undefined],
      ["s3", "warning", "soft"]
    ]
  );

  assert.equal(materialized[0].source, "session");
  assert.equal(materialized[0].schemaVersion, 2);
  assert.equal(materialized[0].plan.revision, 2);
  const flow = materialized[0].flows[0];
  assert.equal(flow.engine, "native");
  assert.equal(flow.taskDesc, "打开应用并登录");
  assert.deepEqual(flow.actions[1], {
    stepIndex: 1,
    action: "wait",
    expect: { hints: ["首页加载完成"], severity: "soft" }
  });

  const firstExport = await service.export("sess-1");
  assert.equal(firstExport.triage.verdict, "passed-with-warnings");
  assert.equal(firstExport.triage.gate.result, "pass");
  assert.ok(
    firstExport.triage.evidence.some(
      (link) => link.kind === "screenshot" && link.path === "session-steps/step-0.png"
    ),
    "软警告会话保留真实截图证据"
  );
  assert.ok(
    firstExport.triage.evidence.some(
      (link) => link.kind === "ax" && link.path === "session-steps/step-0-ax.json"
    ),
    "软警告会话保留真实 AX 证据"
  );
  assert.ok(
    firstExport.triage.nextSteps.some(
      (step) => step.kind === "retry-case" && step.available
    )
  );

  await service.control("sess-1", {
    commandId: "native-e2e-retry",
    command: { kind: "retry-case" }
  });
  const retried = await service.wait("sess-1");
  assert.equal(retried.result.verdict, "passed");
  assert.equal(retried.result.gate.attemptId, first.result.gate.attemptId);
  assert.equal(retried.result.gate.result, "pass");
  assert.equal(retried.attempts.length, 2);
  assert.deepEqual(retried.attempts[0].assertionFailures, { hard: 0, soft: 1 });
  assert.deepEqual(retried.attempts[1].assertionFailures, { hard: 0, soft: 0 });
  assert.equal(materialized[1].plan.revision, 2);
  assert.equal(runCalls, 2);
});

test("P0 E2E: iOS LLM 增量步骤与 proxy case-only 不混淆", async (t) => {
  const kindOf = (event) => {
    if (event.type === "case.start") return "case-start";
    if (event.type === "case.finish") return "case-finish";
    if (
      event.type === "step.start" ||
      event.type === "step.finish" ||
      event.type === "step.observed"
    ) {
      return "step";
    }
    return null;
  };

  const proxy = makeService(t, {
    readTraceSteps: () => [
      { index: 1, action: "tap", status: "passed" },
      { index: 2, action: "wait", status: "failed" }
    ],
    runTests: async (request) => {
      await request.onCaseEvent({
        phase: "start",
        caseId: "plan-proxy",
        traceId: null,
        status: "running",
        index: 1,
        total: 1
      });
      await request.onTracePoll({ traceId: "trace-proxy", status: "running" });
      await request.onCaseEvent({
        phase: "finish",
        caseId: "plan-proxy",
        traceId: "trace-proxy",
        status: "passed",
        index: 1,
        total: 1
      });
      return makeReport(
        {},
        { caseId: "plan-proxy", engine: "proxy", traceId: "trace-proxy" }
      );
    }
  });
  await proxy.service.createSession({
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  assert.equal((await proxy.service.capabilities("sess-1")).observation, "case");
  await proxy.service.start("sess-1", { commandId: "proxy-e2e-start" });
  const proxySnapshot = await proxy.service.wait("sess-1");
  const proxyAttempt = proxySnapshot.attempts[0];
  assert.deepEqual(
    proxySnapshot.events
      .filter((event) => event.attemptId === proxyAttempt.attemptId)
      .map(kindOf)
      .filter((kind) => kind !== null),
    ["case-start", "case-finish"]
  );
  assert.deepEqual(
    proxyAttempt.steps.map((step) => [step.index, step.status]),
    [
      [1, "passed"],
      [2, "failed"]
    ]
  );
  const proxyResult = proxySnapshot.events.find(
    (event) => event.type === "attempt.result"
  );
  assert.equal(proxyResult.payload.realtime, false);
  assert.equal(proxyResult.payload.traceSteps.length, 2);

  const ios = makeService(t, {
    readTraceSteps: () => [{ index: 1, action: "tap", status: "passed" }],
    runTests: async (request) => {
      await request.onCaseEvent({
        phase: "start",
        caseId: "case-ios",
        traceId: null,
        status: "running",
        index: 1,
        total: 1
      });
      await request.onTracePoll({ traceId: "trace-ios", status: "running" });
      await request.onCaseEvent({
        phase: "finish",
        caseId: "case-ios",
        traceId: "trace-ios",
        status: "passed",
        index: 1,
        total: 1
      });
      return makeReport(
        {},
        { caseId: "case-ios", engine: "ios-llm", traceId: "trace-ios" }
      );
    }
  });
  await ios.service.createSession({
    plan: proxyPlan(),
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "proxy"
  });
  const iosCapabilities = await ios.service.capabilities("sess-1");
  assert.equal(iosCapabilities.observation, "step");
  assert.equal(iosCapabilities.stop, "current-case");
  assert.equal(iosCapabilities.pause, false);
  await ios.service.start("sess-1", { commandId: "ios-e2e-start" });
  const iosSnapshot = await ios.service.wait("sess-1");
  const iosAttempt = iosSnapshot.attempts[0];
  assert.deepEqual(
    iosSnapshot.events
      .filter((event) => event.attemptId === iosAttempt.attemptId)
      .map(kindOf)
      .filter((kind) => kind !== null),
    ["case-start", "step", "case-finish"]
  );
  const observed = iosSnapshot.events.filter(
    (event) => event.type === "step.observed"
  );
  assert.equal(observed.length, 1);
  assert.equal(observed[0].payload.realtime, false);
  assert.equal(observed[0].payload.source, "trace-poll");
});

test("P0 集成: SessionService 转发批次执行选项与 session 登记", async (t) => {
  const dir = makeTempProject({ config: baseConfig() });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { runtime } = await loadTestRuntime(dir);
  const captured = [];
  const service = new SessionService(runtime.project.rootDir, {
    runtime,
    ownerId: "owner-forward",
    newId: () => "sess-forward",
    now: () => new Date("2026-12-07T00:00:00.000Z"),
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null,
    runBatch: async (batchRuntime, request, io) => {
      captured.push({ runtime: batchRuntime, request, io });
      const report = makeReport(
        { testsPath: request.options.testsPath },
        {
          caseId: "plan-forward",
          engine: "native-ios",
          traceId: "trace-forward"
        }
      );
      return executeSuiteBatch(
        batchRuntime,
        { ...request, execute: async () => report },
        io
      );
    },
    secrets: [],
    chat: null
  });
  await service.createSession({
    plan: nativePlan({ id: "plan-forward" }),
    platform: "ios",
    deviceSerial: "SIM-1",
    engine: "native",
    strictSoftAssertions: true
  });
  await service.start("sess-forward", { commandId: "forward-start" });
  const snapshot = await service.wait("sess-forward");
  assert.equal(snapshot.status, "completed");
  assert.equal(captured.length, 1);

  const { request, io } = captured[0];
  assert.equal(request.source, "session");
  assert.equal(request.retry, 0);
  assert.equal(request.quarantine, "skip");
  assert.equal(request.trigger, "session");
  assert.equal(request.logRegistration, false);
  assert.deepEqual(request.registration, {
    sessionId: "sess-forward",
    attemptId: "attempt-1",
    testsPath: request.options.testsPath
  });
  const options = request.options;
  assert.equal(options.failOnSoftAssertions, true);
  assert.equal(options.session.sessionId, "sess-forward");
  assert.equal(options.session.attemptId, "attempt-1");
  assert.equal(options.session.planId, "plan-forward");
  assert.equal(options.session.planRevision, 1);
  assert.deepEqual(options.session.planStepIdByIndex, { 0: "s2", 1: "s3" });
  for (const callback of [
    options.onCaseEvent,
    options.onStepEvent,
    options.onTracePoll,
    options.shouldAbort
  ]) {
    assert.equal(typeof callback, "function");
  }
  assert.equal(typeof io.log, "function");

  const materialized = JSON.parse(fs.readFileSync(options.testsPath, "utf8"));
  assert.equal(materialized.source, "session");
  assert.equal(materialized.schemaVersion, 2);
  assert.equal(materialized.plan.id, "plan-forward");
  assert.equal(materialized.plan.revision, 1);
  assert.equal(materialized.plan.engine, "native");

  const loaded = loadLatestRunManifest(runtime.configDirAbs);
  assert.equal(loaded.kind, "ok");
  assert.equal(loaded.manifest.source, "session");
  assert.equal(loaded.manifest.registration.sessionId, "sess-forward");
  assert.equal(loaded.manifest.registration.attemptId, "attempt-1");
  assert.equal(loaded.manifest.registration.testsPath, options.testsPath);
  assert.ok(loaded.manifest.registration.runner);
});
