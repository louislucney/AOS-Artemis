import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runSessionCommand } from "../dist/session-command.js";
import { SessionService } from "../dist/figma/session-service.js";
import { SessionStore } from "../dist/figma/test-session.js";

function proxyPlan() {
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
    ]
  };
}

function nativePlan() {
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
    ]
  };
}

function makeReport(request, overrides = {}) {
  const caseResult = {
    caseId: request.plan.id,
    name: request.plan.source.intent,
    status: "passed",
    traceId: "trace-1",
    error: null,
    testSummary: null,
    failure: null,
    scriptProvenance: { asserts: 0, explores: 0 },
    apiErrors: [],
    apiErrorsDegraded: null,
    evidence: { notesDir: null, stderrLog: null, stdoutLog: null },
    reset: null,
    engine: request.engine === "proxy" ? "proxy" : "native",
    executionVerdict: "passed-with-warnings",
    assertionFailures: { hard: 0, soft: 1 },
    ...overrides
  };
  return {
    ok: true,
    testsPath: request.testsPath,
    total: 1,
    executed: 1,
    skipped: 0,
    passed: 1,
    failed: 0,
    warned: 1,
    unknownAssertionCounters: 0,
    ui: { passed: 0, failed: 0, unverified: 1, notApplicable: 0 },
    preflight: null,
    apiErrorCatalog: null,
    cases: [caseResult]
  };
}

function makeIo() {
  const lines = [];
  const errors = [];
  return {
    lines,
    errors,
    log: (line) => lines.push(String(line)),
    errorLog: (line) => errors.push(String(line)),
    text: () => [...lines, ...errors].join("\n")
  };
}

function lastJson(io) {
  for (let index = io.lines.length - 1; index >= 0; index -= 1) {
    const line = io.lines[index];
    try {
      return JSON.parse(line);
    } catch {
      /* not a JSON line */
    }
  }
  throw new Error(`没有 JSON 输出：\n${io.text()}`);
}

function makeService(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-cli-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ids = [...(overrides.ids ?? [])];
  let tick = 0;
  let command = 0;
  const service = new SessionService(root, {
    ownerId: "owner-cli",
    now: () => new Date(Date.UTC(2026, 11, 7, 0, 0, ++tick)),
    newId: () => ids.shift() ?? `sess-${String(++tick)}`,
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null,
    runTests: async (request) => makeReport(request),
    secrets: [],
    chat: async () => '{"steps":[{"kind":"action","instruction":"点击登录"}]}',
    ...overrides.options
  });
  return {
    root,
    service,
    deps: {
      service,
      newCommandId: () => `cmd-${String(++command)}`
    }
  };
}

async function createProxy(service, id, overrides = {}) {
  return service.createSession({
    id,
    plan: proxyPlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy",
    ...overrides
  });
}

function snapshotStub(overrides = {}) {
  return {
    id: "s-testcase",
    sessionGroupId: "group-testcase",
    projectId: "project-testcase",
    taskId: null,
    status: "ready",
    intent: { goal: "登录", platforms: ["ios"] },
    planId: "plan-testcase",
    planRevision: 1,
    platform: "ios",
    deviceSerial: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    startedAt: null,
    finishedAt: null,
    result: null,
    plan: {
      id: "plan-testcase",
      revision: 1,
      source: { intent: "登录" },
      steps: []
    },
    attempts: [],
    events: [],
    warnings: [],
    ...overrides
  };
}

test("session CLI: create/run/show/export 复用 SessionService，软警告默认 0 严格 1", async (t) => {
  const { root, service, deps } = makeService(t, {
    ids: ["s-created"]
  });
  await createProxy(service, "s-soft-default");
  await createProxy(service, "s-soft-strict");

  const io = makeIo();
  const created = await runSessionCommand(
    ["create", "--goal", "登录", "--device", "emulator-1", "--json"],
    io,
    deps
  );
  assert.equal(created, 0, io.text());
  const createJson = lastJson(io);
  assert.equal(createJson.session.id, "s-created");
  assert.equal(createJson.session.status, "ready");

  const defaultRun = await runSessionCommand(["run", "--id", "s-soft-default", "--json"], io, deps);
  assert.equal(defaultRun, 0, io.text());
  assert.equal(lastJson(io).session.id, "s-soft-default");
  assert.equal(lastJson(io).session.result.verdict, "passed-with-warnings");
  assert.equal(lastJson(io).session.result.gate.result, "pass");

  const strictRun = await runSessionCommand(
    ["run", "--id", "s-soft-strict", "--strict-soft-assertions", "--json"],
    io,
    deps
  );
  assert.equal(strictRun, 1, io.text());
  assert.equal(lastJson(io).session.result.verdict, "passed-with-warnings");
  assert.equal(lastJson(io).session.result.gate.result, "fail");
  assert.deepEqual(lastJson(io).session.result.gate.reasons, ["soft-assertions:1"]);

  const shown = await runSessionCommand(["show", "--id", "s-soft-default", "--json"], io, deps);
  assert.equal(shown, 0, io.text());
  assert.equal(lastJson(io).session.id, "s-soft-default");
  assert.equal(lastJson(io).session.status, "completed");

  const out = path.join(root, "exports", "session.json");
  const exported = await runSessionCommand(
    ["export", "--id", "s-soft-default", "--out", out],
    io,
    deps
  );
  assert.equal(exported, 0, io.text());
  const document = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(document.schemaVersion, 1);
  assert.equal(document.session.id, "s-soft-default");
  assert.equal(document.result.verdict, "passed-with-warnings");
  assert.ok(fs.readFileSync(out, "utf8").includes("passed-with-warnings"));
});

test("session CLI: control 只暴露 stop/retry-case，retry-case 等待终态", async (t) => {
  let releaseStop;
  const stopGate = new Promise((resolve) => {
    releaseStop = resolve;
  });
  let stopStarted;
  const started = new Promise((resolve) => {
    stopStarted = resolve;
  });
  const { service, deps } = makeService(t, {
    ids: ["s-stop", "s-retry"],
    options: {
      runTests: async (request) => {
        if (request.sessionId === "s-stop") {
          stopStarted();
          await stopGate;
        }
        return makeReport(request);
      }
    }
  });
  await createProxy(service, "s-stop");
  await createProxy(service, "s-retry");
  await service.start("s-stop", { commandId: "background-stop" });
  await started;

  const io = makeIo();
  const blockedRun = await runSessionCommand(["run", "--id", "s-stop", "--json"], io, deps);
  assert.equal(blockedRun, 2, io.text());
  assert.match(io.text(), /session-running:running/);
  assert.match(io.text(), /其它进程|其他进程|跨进程/);

  const stopped = await runSessionCommand(
    ["control", "--id", "s-stop", "--kind", "stop", "--command-id", "stop-1", "--json"],
    io,
    deps
  );
  assert.equal(stopped, 0, io.text());
  assert.equal(lastJson(io).receipt.kind, "stop");
  assert.equal(lastJson(io).session.stopRequested, true);
  releaseStop();
  await service.wait("s-stop");

  await service.start("s-retry", { commandId: "background-retry" });
  await service.wait("s-retry");
  const retried = await runSessionCommand(
    [
      "control",
      "--id",
      "s-retry",
      "--kind",
      "retry-case",
      "--command-id",
      "retry-1",
      "--json"
    ],
    io,
    deps
  );
  assert.equal(retried, 0, io.text());
  assert.equal(lastJson(io).session.attempts.length, 2);
  assert.equal(lastJson(io).receipt.kind, "retry-case");

  const unsupported = await runSessionCommand(
    ["control", "--id", "s-retry", "--kind", "pause", "--command-id", "pause-1"],
    io,
    deps
  );
  assert.equal(unsupported, 2);
  assert.match(io.text(), /stop\|retry-case/);

  const missingCommand = await runSessionCommand(
    ["control", "--id", "s-retry", "--kind", "stop"],
    io,
    deps
  );
  assert.equal(missingCommand, 2);
  assert.match(io.text(), /--command-id/);
});

test("session CLI: accepted-loss-required 列出 codes 并要求 --accept-loss", async (t) => {
  const { service, deps } = makeService(t, { ids: ["s-loss"] });
  await service.createSession({
    id: "s-loss",
    plan: nativePlan(),
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });

  const io = makeIo();
  const rejected = await runSessionCommand(["run", "--id", "s-loss", "--json"], io, deps);
  assert.equal(rejected, 2, io.text());
  assert.match(io.text(), /accepted-loss-required:structured-action-flattened/);
  assert.match(io.text(), /--accept-loss structured-action-flattened/);

  const accepted = await runSessionCommand(
    [
      "run",
      "--id",
      "s-loss",
      "--accept-loss",
      "structured-action-flattened,assertion-severity-flattened,dependency-flattened",
      "--json"
    ],
    io,
    deps
  );
  assert.equal(accepted, 0, io.text());
  assert.equal(lastJson(io).session.result.verdict, "passed-with-warnings");
});

test("session CLI: host-preflight 风险需 --accept-risk 显式接受", async (t) => {
  const { service, deps } = makeService(t, {
    ids: ["s-risk"],
    options: {
      hostChecks: async () => ({
        checks: [
          {
            ok: false,
            reason: "insufficient-disk",
            message: "执行机磁盘不足"
          }
        ],
        devicePresent: true
      })
    }
  });
  await createProxy(service, "s-risk");

  const io = makeIo();
  const rejected = await runSessionCommand(["run", "--id", "s-risk", "--json"], io, deps);
  assert.equal(rejected, 2, io.text());
  assert.match(io.text(), /host-preflight-blocked:insufficient-disk/);
  assert.match(io.text(), /--accept-risk insufficient-disk/);

  const accepted = await runSessionCommand(
    ["run", "--id", "s-risk", "--accept-risk", "insufficient-disk", "--json"],
    io,
    deps
  );
  assert.equal(accepted, 0, io.text());
  assert.equal(lastJson(io).session.status, "completed");
});

test("session CLI: 用法错误 exit 2，非法参数不启动 runtime/service", async (t) => {
  const { service, deps } = makeService(t);
  const io = makeIo();

  const cases = [
    ["create", "--device", "emulator-1"],
    ["create", "--goal", "登录"],
    ["create", "--goal", "登录", "--device", "emulator-1", "--engine", "maestro"],
    ["create", "--goal", "登录", "--device", "emulator-1", "--tests", "tests.json"],
    ["create", "--goal", "登录", "--device", "emulator-1", "--tests", "tests.json", "--case", "c1"],
    ["run"],
    ["run", "--id", "s1", "--unknown"],
    ["control", "--id", "s1", "--kind", "stop", "--command-id", "c1", "--unknown"],
    ["show"],
    ["export", "--id", "s1"],
    ["bogus"]
  ];
  for (const argv of cases) {
    const code = await runSessionCommand(argv, io, deps);
    assert.equal(code, 2, `${argv.join(" ")}\n${io.text()}`);
  }
  assert.ok(io.errors.length >= cases.length);
  assert.equal(io.lines.some((line) => line.includes('"session"')), false);
});

test("session CLI: recover 显式收尾其它进程遗留的 running 会话", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-cli-recover-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dead = new SessionStore(root, { ownerId: "dead-owner" });
  await dead.create({
    id: "s-stale",
    status: "running",
    intent: { goal: "登录", platforms: ["android"] },
    planId: "plan-stale",
    platform: "android",
    deviceSerial: "emulator-1",
    startedAt: "2026-12-07T00:00:00.000Z"
  });
  const service = new SessionService(root, {
    ownerId: "owner-cli",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null
  });
  const io = makeIo();
  const code = await runSessionCommand(["recover", "--json"], io, { service });
  assert.equal(code, 0, io.text());
  assert.deepEqual(lastJson(io).recovered, ["s-stale"]);
  const snapshot = await service.readSnapshot("s-stale");
  assert.equal(snapshot.status, "error");
  assert.equal(snapshot.result.verdict, "unverified");
  assert.equal(snapshot.attempts[0].unverifiedCause, "process-restarted");
});

test("session CLI: buildRuntime 收到 --project 并在 finally dispose", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-cli-project-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(root, { ownerId: "owner-cli" });
  await store.create({
    id: "s-project",
    status: "ready",
    intent: { goal: "登录", platforms: ["android"] },
    planId: "plan-project",
    platform: "android",
    deviceSerial: "emulator-1"
  });
  await store.savePlan({
    sessionId: "s-project",
    expectedRevision: 1,
    plan: { ...proxyPlan(), id: "plan-project" }
  });

  const calls = [];
  const io = makeIo();
  const code = await runSessionCommand(
    ["show", "--id", "s-project", "--project", root, "--json"],
    io,
    {
      buildRuntime: async (projectDir) => {
        calls.push(projectDir);
        return {
          runtime: { project: { rootDir: root } },
          dispose: async () => {
            calls.push("dispose");
          }
        };
      }
    }
  );
  assert.equal(code, 0, io.text());
  assert.equal(lastJson(io).session.id, "s-project");
  assert.deepEqual(calls, [root, "dispose"]);
});

test("session CLI: dispose 失败记录诊断但不改变命令结果", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-cli-dispose-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = new SessionStore(root, { ownerId: "owner-cli" });
  await store.create({
    id: "s-dispose",
    status: "ready",
    intent: { goal: "登录", platforms: ["android"] },
    planId: "plan-dispose",
    platform: "android",
    deviceSerial: "emulator-1"
  });
  await store.savePlan({
    sessionId: "s-dispose",
    expectedRevision: 1,
    plan: { ...proxyPlan(), id: "plan-dispose" }
  });

  const io = makeIo();
  const code = await runSessionCommand(
    ["show", "--id", "s-dispose", "--project", root, "--json"],
    io,
    {
      buildRuntime: async () => ({
        runtime: { project: { rootDir: root } },
        dispose: async () => {
          throw new Error("close-failed");
        }
      })
    }
  );
  assert.equal(code, 0, io.text());
  assert.equal(lastJson(io).session.id, "s-dispose");
  assert.match(io.errors.join("\n"), /会话运行时释放失败：close-failed/);
});

test("session CLI: 布尔旗标不吞后续 token；重复/非法值在构建 runtime/service 前 exit 2", async () => {
  const invalid = [
    ["run", "--id", "s1", "--json", "stray"],
    ["run", "--id", "s1", "--strict-soft-assertions", "typo"],
    ["run", "--id", "s1", "--json=maybe"],
    ["run", "--id", "s1", "--json="],
    ["run", "--id", "s1", "--json", "--json"],
    ["run", "--id", "s1", "--id", "s2"],
    ["show", "--id", "s1", "--json", "extra"],
    ["show", "--id", "s1", "--id", "s2"]
  ];

  let builds = 0;
  for (const argv of invalid) {
    const io = makeIo();
    const code = await runSessionCommand(argv, io, {
      buildRuntime: async () => {
        builds += 1;
        throw new Error("must not build runtime");
      }
    });
    assert.equal(code, 2, `${argv.join(" ")}\n${io.text()}`);
  }
  assert.equal(builds, 0, "校验失败不得构建 runtime");

  let starts = 0;
  const service = {
    start: async () => {
      starts += 1;
    }
  };
  for (const argv of invalid) {
    const io = makeIo();
    const code = await runSessionCommand(argv, io, { service });
    assert.equal(code, 2, `${argv.join(" ")}\n${io.text()}`);
  }
  assert.equal(starts, 0, "校验失败不得调用 start");
});

test("session CLI: create --tests 相对项目根解析，iOS serial 推断平台", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-cli-create-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const captured = [];
  const service = {
    createSession: async (input) => {
      captured.push(input);
      return snapshotStub({ platform: input.platform, deviceSerial: input.deviceSerial });
    }
  };
  const io = makeIo();
  const code = await runSessionCommand(
    [
      "create",
      "--tests",
      ".artemis/design/tests.json",
      "--case",
      "case-1",
      "--device",
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      "--engine",
      "native",
      "--project",
      root,
      "--json"
    ],
    io,
    { service }
  );
  assert.equal(code, 0, io.text());
  assert.equal(captured.length, 1);
  assert.equal(captured[0].testsPath, path.join(root, ".artemis", "design", "tests.json"));
  assert.equal(captured[0].caseId, "case-1");
  assert.equal(captured[0].platform, "ios");
  assert.equal(captured[0].deviceSerial, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
  assert.equal(captured[0].engine, "native");
});

test("session CLI: run 退出码分支 needs-input/unverified/cancelled/error", async (t) => {
  const needs = makeService(t, { ids: ["s-needs"] });
  await needs.service.createSession({
    id: "s-needs",
    plan: {
      id: "plan-manual",
      revision: 1,
      source: { intent: "验证" },
      steps: [{ id: "s1", kind: "manual", instruction: "先完成短信验证" }]
    },
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy"
  });
  const needsIo = makeIo();
  assert.equal(
    await runSessionCommand(["run", "--id", "s-needs", "--json"], needsIo, needs.deps),
    2,
    needsIo.text()
  );
  assert.match(needsIo.text(), /precondition-unmet/);

  const unverified = makeService(t, {
    ids: ["s-unverified"],
    options: {
      runTests: async (request) =>
        makeReport(request, {
          executionVerdict: "unverified",
          assertionFailures: { hard: 0, soft: 0 }
        })
    }
  });
  await createProxy(unverified.service, "s-unverified");
  const unverifiedIo = makeIo();
  assert.equal(
    await runSessionCommand(
      ["run", "--id", "s-unverified", "--json"],
      unverifiedIo,
      unverified.deps
    ),
    1,
    unverifiedIo.text()
  );
  assert.equal(lastJson(unverifiedIo).session.result.verdict, "unverified");

  let releaseCancel;
  const cancelGate = new Promise((resolve) => {
    releaseCancel = resolve;
  });
  let cancelStarted;
  const cancelStartedGate = new Promise((resolve) => {
    cancelStarted = resolve;
  });
  const cancelled = makeService(t, {
    ids: ["s-cancelled"],
    options: {
      runTests: async (request) => {
        cancelStarted();
        await cancelGate;
        request.shouldAbort();
        return makeReport(request, {
          status: "failed",
          executionVerdict: "failed",
          assertionFailures: { hard: 1, soft: 0 }
        });
      }
    }
  });
  await createProxy(cancelled.service, "s-cancelled");
  const cancelledIo = makeIo();
  const runPromise = runSessionCommand(
    ["run", "--id", "s-cancelled", "--json"],
    cancelledIo,
    cancelled.deps
  );
  await cancelStartedGate;
  try {
    await cancelled.service.control("s-cancelled", {
      commandId: "stop-during-run",
      command: { kind: "stop" }
    });
  } finally {
    releaseCancel();
  }
  assert.equal(await runPromise, 1, cancelledIo.text());
  assert.equal(lastJson(cancelledIo).session.status, "cancelled");

  const errored = makeService(t, {
    ids: ["s-error"],
    options: {
      runTests: async () => {
        throw new Error("runner exploded");
      }
    }
  });
  await createProxy(errored.service, "s-error");
  const erroredIo = makeIo();
  assert.equal(
    await runSessionCommand(["run", "--id", "s-error", "--json"], erroredIo, errored.deps),
    2,
    erroredIo.text()
  );
  assert.equal(lastJson(erroredIo).session.status, "error");
});

test("session CLI: control retry-case 的新风险提示不推荐 run 专用接受参数", async (t) => {
  let hostState = "ok";
  const first = makeService(t, {
    ids: ["s-retry-risk"],
    options: {
      hostChecks: async () =>
        hostState === "ok"
          ? { checks: [], devicePresent: true }
          : {
              checks: [
                { ok: false, reason: "insufficient-disk", message: "执行机磁盘不足" }
              ],
              devicePresent: true
            }
    }
  });
  await createProxy(first.service, "s-retry-risk");
  const io = makeIo();
  assert.equal(
    await runSessionCommand(["run", "--id", "s-retry-risk"], io, first.deps),
    0,
    io.text()
  );
  hostState = "risk";
  assert.equal(
    await runSessionCommand(
      [
        "control",
        "--id",
        "s-retry-risk",
        "--kind",
        "retry-case",
        "--command-id",
        "retry-risk-1"
      ],
      io,
      first.deps
    ),
    2,
    io.text()
  );
  assert.match(io.text(), /沿用上次/);
  assert.match(io.text(), /面板|新建会话/);
  assert.equal(io.text().includes("--accept-risk"), false);
  assert.equal(io.text().includes("--accept-loss"), false);

  const lossIo = makeIo();
  const lossService = {
    control: async () => {
      throw new Error("accepted-loss-required:new-loss");
    }
  };
  assert.equal(
    await runSessionCommand(
      ["control", "--id", "s", "--kind", "retry-case", "--command-id", "retry-loss-1"],
      lossIo,
      { service: lossService }
    ),
    2
  );
  assert.match(lossIo.text(), /沿用上次/);
  assert.match(lossIo.text(), /面板|新建会话/);
  assert.equal(lossIo.text().includes("--accept-loss"), false);
});

test("session CLI: device-missing 不能通过 --accept-risk 绕过", async (t) => {
  const { service, deps } = makeService(t, {
    ids: ["s-missing"],
    options: {
      hostChecks: async () => ({ checks: [], devicePresent: false })
    }
  });
  await createProxy(service, "s-missing");
  const io = makeIo();
  assert.equal(
    await runSessionCommand(
      ["run", "--id", "s-missing", "--accept-risk", "device-missing", "--json"],
      io,
      deps
    ),
    2,
    io.text()
  );
  assert.match(io.text(), /host-preflight-blocked:device-missing/);
  assert.match(io.text(), /不能通过 --accept-risk 绕过/);
});
