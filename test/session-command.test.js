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
