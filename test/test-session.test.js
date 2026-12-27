import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  SessionStore,
  evaluateSessionGate,
  sessionEventsFile,
  sessionFile,
  sessionPlanFile
} from "../dist/figma/test-session.js";

const intent = { goal: "登录并查看首页", platforms: ["ios"] };

function makeStore(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aos-session-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let tick = 0;
  const store = new SessionStore(root, {
    ownerId: "owner-a",
    now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, ++tick)),
    newId: () => "s1",
    ...overrides
  });
  return { root, store };
}

async function createSession(store, overrides = {}) {
  return store.create({
    id: "s1",
    projectId: "proj",
    intent,
    planId: "p1",
    platform: "ios",
    deviceSerial: "SIM-1",
    ...overrides
  });
}

function attempt(overrides = {}) {
  return {
    attemptId: "a1",
    sessionId: "s1",
    planId: "p1",
    planRevision: 1,
    kind: "initial",
    status: "completed",
    verdict: "failed",
    assertionFailures: { hard: 1, soft: 0 },
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:10.000Z",
    steps: [],
    ...overrides
  };
}

function plan(revision, stepId = "s1") {
  return {
    id: "p1",
    revision,
    source: { intent: "登录并查看首页" },
    steps: [{ id: stepId, kind: "wait", condition: { timeoutMs: 1000 } }]
  };
}

test("SessionStore: revision 不可变、attempt 追加、重试不洗首次 gate", async (t) => {
  const { root, store } = makeStore(t);
  await createSession(store);
  await store.recordAttempt(attempt());
  await assert.rejects(
    () =>
      store.recordAttempt(
        attempt({
          attemptId: "a1",
          verdict: "passed",
          assertionFailures: { hard: 0, soft: 0 }
        })
      ),
    /attempt-exists/
  );
  await store.recordAttempt(
    attempt({
      attemptId: "a2",
      kind: "retry-case",
      verdict: "passed",
      assertionFailures: { hard: 0, soft: 0 },
      startedAt: "2026-01-01T00:01:00.000Z",
      finishedAt: "2026-01-01T00:01:10.000Z"
    })
  );

  const snapshot = await store.readSnapshot("s1");
  assert.equal(snapshot.attempts.length, 2);
  assert.equal(snapshot.result.verdict, "passed");
  assert.equal(snapshot.result.attemptId, "a2");
  assert.deepEqual(snapshot.result.gate, {
    attemptId: "a1",
    result: "fail",
    reasons: ["failed:1"]
  });
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.finishedAt, "2026-01-01T00:01:10.000Z");

  const reloaded = new SessionStore(root, { ownerId: "owner-b" });
  const reloadedSnapshot = await reloaded.readSnapshot("s1");
  assert.equal(reloadedSnapshot.attempts.length, 2);
  assert.deepEqual(reloadedSnapshot.result.gate, snapshot.result.gate);
  assert.ok(fs.existsSync(sessionFile(root, "s1")));
  assert.ok(fs.existsSync(sessionEventsFile(root, "s1")));
});

test("SessionStore: Plan 快照按 revision 不可变，陈旧 expectedRevision 不覆盖", async (t) => {
  const { root, store } = makeStore(t);
  await createSession(store);
  await store.savePlan({ sessionId: "s1", plan: plan(1), expectedRevision: 1 });
  const firstPath = path.join(
    root,
    ".artemis",
    "design",
    "session-plans",
    "p1",
    "1.json"
  );
  assert.equal(sessionPlanFile(root, "p1", 1), firstPath);
  assert.equal(JSON.parse(fs.readFileSync(firstPath, "utf8")).revision, 1);
  assert.equal(
    (await store.savePlan({ sessionId: "s1", plan: plan(1), expectedRevision: 1 }))
      .revision,
    1
  );

  await assert.rejects(
    () => store.savePlan({ sessionId: "s1", plan: plan(1, "s2"), expectedRevision: 1 }),
    /plan-revision-immutable/
  );
  await store.savePlan({ sessionId: "s1", plan: plan(2, "s2"), expectedRevision: 1 });
  assert.equal((await store.get("s1")).planRevision, 2);
  assert.equal(
    (await store.savePlan({ sessionId: "s1", plan: plan(2, "s2"), expectedRevision: 2 }))
      .revision,
    2
  );
  await assert.rejects(
    () => store.savePlan({ sessionId: "s1", plan: plan(2, "s3"), expectedRevision: 2 }),
    /plan-revision-immutable/
  );

  await assert.rejects(
    () => store.savePlan({ sessionId: "s1", plan: plan(3, "s3"), expectedRevision: 1 }),
    /stale-plan/
  );
  assert.equal(fs.existsSync(sessionPlanFile(root, "p1", 3)), false);

  const snapshot = await store.readSnapshot("s1");
  assert.equal(snapshot.plan.revision, 2);
  assert.deepEqual(snapshot.plan.steps.map((step) => step.id), ["s2"]);
});

test("SessionStore: savePlan 在 revision 文件已写、指针未更新时可幂等恢复", async (t) => {
  const { root, store } = makeStore(t);
  await createSession(store);
  await store.savePlan({ sessionId: "s1", plan: plan(1), expectedRevision: 1 });

  const second = plan(2, "s2");
  fs.writeFileSync(
    sessionPlanFile(root, "p1", 2),
    `${JSON.stringify(second, null, 2)}\n`
  );
  assert.equal((await store.get("s1")).planRevision, 1);

  const recovered = await store.savePlan({
    sessionId: "s1",
    plan: second,
    expectedRevision: 1
  });
  assert.equal(recovered.revision, 2);
  assert.equal((await store.get("s1")).planRevision, 2);

  await store.savePlan({ sessionId: "s1", plan: second, expectedRevision: 2 });
  await assert.rejects(
    () => store.savePlan({ sessionId: "s1", plan: plan(2, "s3"), expectedRevision: 2 }),
    /plan-revision-immutable/
  );
  const snapshot = await store.readSnapshot("s1");
  assert.equal(snapshot.plan.revision, 2);
  assert.deepEqual(snapshot.plan.steps.map((step) => step.id), ["s2"]);
});

test("SessionStore: 并发 savePlan 由 expectedRevision 与文件锁串行", async (t) => {
  const { store } = makeStore(t);
  await createSession(store);
  await store.savePlan({ sessionId: "s1", plan: plan(1), expectedRevision: 1 });
  const results = await Promise.allSettled([
    store.savePlan({ sessionId: "s1", plan: plan(2, "s2"), expectedRevision: 1 }),
    store.savePlan({ sessionId: "s1", plan: plan(3, "s3"), expectedRevision: 1 })
  ]);
  assert.equal(
    results.filter((entry) => entry.status === "fulfilled").length,
    1
  );
  assert.equal(
    results.filter((entry) => entry.status === "rejected").length,
    1
  );
  assert.equal((await store.get("s1")).planRevision, 2);
});

test("SessionStore: running/terminal 会话拒绝 savePlan，终态不可复活", async (t) => {
  const { store } = makeStore(t);
  await createSession(store);
  await store.savePlan({ sessionId: "s1", plan: plan(1), expectedRevision: 1 });
  await store.updateSession("s1", { status: "running" });
  await assert.rejects(
    () => store.savePlan({ sessionId: "s1", plan: plan(2, "s2"), expectedRevision: 1 }),
    /session-running/
  );
  assert.equal((await store.get("s1")).planRevision, 1);

  await store.recordAttempt(
    attempt({
      attemptId: "a1",
      status: "completed",
      verdict: "passed",
      assertionFailures: { hard: 0, soft: 0 },
      steps: [{ stepId: "s1", index: 0, status: "passed" }]
    })
  );
  await assert.rejects(
    () => store.updateSession("s1", { status: "ready" }),
    /session-terminal-immutable/
  );
  await assert.rejects(
    () => store.updateSession("s1", { status: "running" }),
    /session-terminal-immutable/
  );
  assert.equal((await store.get("s1")).status, "completed");
});

test("SessionStore: completed/error/cancelled/needs-input 的 verdict 与 gate 映射", async (t) => {
  const { store } = makeStore(t);
  await createSession(store, { status: "needs-input" });
  assert.equal((await store.get("s1")).result, null);
  await store.updateSession("s1", { status: "ready" });

  await store.recordAttempt(
    attempt({
      attemptId: "a1",
      status: "completed",
      verdict: "passed",
      assertionFailures: { hard: 0, soft: 0 }
    })
  );
  let snapshot = await store.readSnapshot("s1");
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.result.verdict, "passed");
  assert.deepEqual(snapshot.result.gate, {
    attemptId: "a1",
    result: "pass",
    reasons: []
  });

  await store.recordAttempt(
    attempt({
      attemptId: "a2",
      kind: "retry-case",
      status: "completed",
      verdict: "passed-with-warnings",
      assertionFailures: { hard: 0, soft: 1 }
    })
  );
  snapshot = await store.readSnapshot("s1");
  assert.equal(snapshot.result.verdict, "passed-with-warnings");
  assert.deepEqual(snapshot.result.gate, {
    attemptId: "a1",
    result: "pass",
    reasons: []
  });
  assert.equal(snapshot.attempts[1].assertionFailures.soft, 1);

  await createSession(store, { id: "s2" });
  await store.recordAttempt(
    attempt({
      attemptId: "e1",
      sessionId: "s2",
      status: "error",
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      unverifiedCause: "process-restarted"
    })
  );
  snapshot = await store.readSnapshot("s2");
  assert.equal(snapshot.status, "error");
  assert.equal(snapshot.result.verdict, "unverified");
  assert.deepEqual(snapshot.result.gate, {
    attemptId: "e1",
    result: "fail",
    reasons: ["process-restarted"]
  });

  await createSession(store, { id: "s3" });
  await store.recordAttempt(
    attempt({
      attemptId: "c1",
      sessionId: "s3",
      status: "cancelled",
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      unverifiedCause: "no-executed"
    })
  );
  snapshot = await store.readSnapshot("s3");
  assert.equal(snapshot.status, "cancelled");
  assert.deepEqual(snapshot.result.gate, {
    attemptId: "c1",
    result: "fail",
    reasons: ["no-executed"]
  });

  await createSession(store, { id: "s4" });
  await store.recordAttempt(
    attempt({
      attemptId: "u1",
      sessionId: "s4",
      status: "completed",
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      unverifiedCause: "proxy-assertions-unresolved"
    })
  );
  snapshot = await store.readSnapshot("s4");
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.result.verdict, "unverified");
  assert.deepEqual(snapshot.result.gate, {
    attemptId: "u1",
    result: "pass",
    reasons: []
  });

  await createSession(store, { id: "s5" });
  await store.recordAttempt(
    attempt({
      attemptId: "m1",
      sessionId: "s5",
      status: "completed",
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      unverifiedCause: "manual-required-skipped"
    })
  );
  assert.deepEqual((await store.readSnapshot("s5")).result.gate, {
    attemptId: "m1",
    result: "fail",
    reasons: ["manual-required-skipped"]
  });

  await createSession(store, { id: "s7" });
  await store.recordAttempt(
    attempt({
      attemptId: "m2",
      sessionId: "s7",
      status: "completed",
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      unverifiedCause: "manual-optional-skipped"
    })
  );
  assert.deepEqual((await store.readSnapshot("s7")).result.gate, {
    attemptId: "m2",
    result: "pass",
    reasons: []
  });

  await createSession(store, { id: "s8" });
  await store.recordAttempt(
    attempt({
      attemptId: "u2",
      sessionId: "s8",
      status: "completed",
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 }
    })
  );
  assert.deepEqual((await store.readSnapshot("s8")).result.gate, {
    attemptId: "u2",
    result: "fail",
    reasons: ["unverified-cause-missing"]
  });
  assert.deepEqual(
    evaluateSessionGate({
      ...attempt({ attemptId: "u3", verdict: "unverified" }),
      unverifiedCause: "future-cause"
    }),
    {
      attemptId: "u3",
      result: "fail",
      reasons: ["unverified-cause-invalid"]
    }
  );

  const strict = evaluateSessionGate(
    attempt({
      attemptId: "w1",
      verdict: "passed-with-warnings",
      assertionFailures: { hard: 0, soft: 2 }
    }),
    { failOnSoftAssertions: true }
  );
  assert.deepEqual(strict, {
    attemptId: "w1",
    result: "fail",
    reasons: ["soft-assertions:2"]
  });

  await createSession(store, { id: "s6" });
  await store.recordAttempt(
    attempt({
      attemptId: "w2",
      sessionId: "s6",
      verdict: "passed-with-warnings",
      assertionFailures: { hard: 0, soft: 2 }
    }),
    { failOnSoftAssertions: true }
  );
  assert.deepEqual((await store.readSnapshot("s6")).result.gate, {
    attemptId: "w2",
    result: "fail",
    reasons: ["soft-assertions:2"]
  });
});

test("SessionStore: native 最低校验不可用保留未验证步骤，重试不洗绿门禁", async (t) => {
  const { root, store } = makeStore(t);
  const unverified = attempt({
    verdict: "unverified",
    assertionFailures: { hard: 0, soft: 0 },
    unverifiedCause: "native-minimum-check-unavailable",
    reason: "step 0: foreground-unavailable",
    steps: [{ stepId: "s1", index: 0, status: "unverified" }]
  });
  const gate = {
    attemptId: "a1",
    result: "fail",
    reasons: ["native-minimum-check-unavailable"]
  };
  assert.deepEqual(evaluateSessionGate(unverified), gate);
  assert.deepEqual(
    evaluateSessionGate(unverified, { failOnSoftAssertions: true }),
    gate
  );

  await createSession(store);
  await store.recordAttempt(unverified);
  const reloaded = new SessionStore(root, { ownerId: "owner-b" });
  const snapshot = await reloaded.readSnapshot("s1");
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.result.verdict, "unverified");
  assert.deepEqual(snapshot.result.assertionFailures, { hard: 0, soft: 0 });
  assert.deepEqual(snapshot.attempts, [unverified]);
  assert.deepEqual(snapshot.result.gate, gate);

  await reloaded.recordAttempt(attempt({
    attemptId: "a2",
    kind: "retry-case",
    verdict: "passed",
    assertionFailures: { hard: 0, soft: 0 }
  }));
  const retried = await reloaded.readSnapshot("s1");
  assert.equal(retried.result.verdict, "passed");
  assert.deepEqual(retried.result.gate, gate);
});

test("SessionStore: running 只能保持 running，不可 demote 为可启动状态", async (t) => {
  const { store } = makeStore(t);
  await createSession(store);
  await store.updateSession("s1", { status: "ready" });
  await store.updateSession("s1", { status: "running" });
  for (const status of ["planning", "ready", "needs-input", "paused"]) {
    await assert.rejects(
      () => store.updateSession("s1", { status }),
      new RegExp(`running-status-immutable:${status}`)
    );
  }
  await store.updateSession("s1", {
    status: "running",
    stopRequested: true,
    taskId: "task-1"
  });
  const running = await store.get("s1");
  assert.equal(running.status, "running");
  assert.equal(running.stopRequested, true);
  assert.equal(running.taskId, "task-1");
  await assert.rejects(
    () => store.updateSession("s1", { status: "completed" }),
    /terminal-status-requires-attempt/
  );
  assert.equal((await store.get("s1")).status, "running");
});

test("SessionStore: updateSession 不覆盖结果、不放行终态、attempt 后拒绝 needs-input", async (t) => {
  const { root, store } = makeStore(t);
  await createSession(store);
  await store.updateSession("s1", { status: "needs-input" });
  await store.updateSession("s1", { status: "ready" });
  await store.recordAttempt(
    attempt({
      attemptId: "w1",
      sessionId: "s1",
      verdict: "passed-with-warnings",
      assertionFailures: { hard: 0, soft: 2 }
    }),
    { failOnSoftAssertions: true }
  );
  const before = await store.get("s1");
  assert.equal(before.status, "completed");
  assert.deepEqual(before.result.gate, {
    attemptId: "w1",
    result: "fail",
    reasons: ["soft-assertions:2"]
  });

  await assert.rejects(
    () => store.updateSession("s1", { status: "needs-input" }),
    /needs-input-after-attempt/
  );
  await assert.rejects(
    () => store.updateSession("s1", { status: "completed" }),
    /terminal-status-requires-attempt/
  );
  await assert.rejects(
    () => store.updateSession("s1", { status: "error" }),
    /terminal-status-requires-attempt/
  );
  await assert.rejects(
    () => createSession(store, { id: "s2", status: "completed" }),
    /terminal-status-requires-attempt/
  );

  await assert.rejects(
    () => store.updateSession("s1", { status: "running" }),
    /session-terminal-immutable/
  );
  const afterReady = await store.get("s1");
  assert.deepEqual(afterReady.result, before.result);

  await store.recordAttempt(
    attempt({
      attemptId: "w2",
      sessionId: "s1",
      kind: "retry-case",
      status: "completed",
      verdict: "passed",
      assertionFailures: { hard: 0, soft: 0 }
    })
  );
  const retried = await store.get("s1");
  assert.equal(retried.result.verdict, "passed");
  assert.deepEqual(retried.result.gate, before.result.gate);

  const file = sessionFile(root, "s1");
  const document = JSON.parse(fs.readFileSync(file, "utf8"));
  document.session.status = "completed";
  document.session.result = null;
  fs.writeFileSync(file, JSON.stringify(document));
  await assert.rejects(() => store.get("s1"), /session-corrupt/);
});

test("SessionStore: JSONL 事件追加；损坏行显式降级不改历史", async (t) => {
  const { root, store } = makeStore(t);
  await createSession(store);
  const created = (await store.readSnapshot("s1")).events;
  assert.equal(created.length, 1);
  assert.equal(created[0].type, "session.created");

  const first = await store.appendEvent("s1", {
    type: "step",
    attemptId: "a1",
    payload: { stepId: "s1", status: "passed" }
  });
  const second = await store.appendEvent("s1", {
    type: "control",
    payload: { commandId: "c1", kind: "stop" }
  });
  assert.equal(first.seq, 2);
  assert.equal(second.seq, 3);

  fs.appendFileSync(sessionEventsFile(root, "s1"), "{not-json\n");
  const snapshot = await store.readSnapshot("s1");
  assert.equal(snapshot.events.length, 3);
  assert.equal(snapshot.events.at(-1).type, "control");
  assert.ok(snapshot.warnings.includes("event-line:4:invalid-json"));

  const next = await store.appendEvent("s1", {
    type: "control",
    payload: { kind: "retry-case" }
  });
  assert.equal(next.seq, 4);
});

test("SessionStore: 并发 recordAttempt 由文件锁串行且不丢 attempt", async (t) => {
  const { root, store } = makeStore(t);
  await createSession(store);
  const other = new SessionStore(root, { ownerId: "owner-b" });
  await Promise.all([
    store.recordAttempt(
      attempt({
        attemptId: "c1",
        status: "completed",
        verdict: "passed",
        assertionFailures: { hard: 0, soft: 0 }
      })
    ),
    other.recordAttempt(
      attempt({
        attemptId: "c2",
        kind: "retry-case",
        status: "completed",
        verdict: "failed",
        assertionFailures: { hard: 1, soft: 0 }
      })
    )
  ]);

  const snapshot = await store.readSnapshot("s1");
  assert.deepEqual(
    snapshot.attempts.map((entry) => entry.attemptId).sort(),
    ["c1", "c2"]
  );
  assert.equal(snapshot.result.gate.attemptId, snapshot.attempts[0].attemptId);
  assert.equal(snapshot.result.attemptId, snapshot.attempts[1].attemptId);
  assert.equal(
    fs.existsSync(
      path.join(root, ".artemis", "design", "sessions", "s1.lock")
    ),
    false
  );
});

test("SessionStore: 重启恢复其他 owner 的 running/paused 为 error/unverified/process-restarted", async (t) => {
  const { root, store } = makeStore(t, { ownerId: "owner-a" });
  await createSession(store);
  await createSession(store, { id: "s2" });
  await store.updateSession("s1", {
    status: "running",
    startedAt: "2026-01-01T00:00:00.000Z"
  });
  await store.updateSession("s2", { status: "paused" });

  const next = new SessionStore(root, {
    ownerId: "owner-b",
    now: () => new Date("2026-01-02T00:00:00.000Z")
  });
  assert.deepEqual(await next.recoverInterrupted("owner-a"), []);

  const recovered = await next.recoverInterrupted("owner-b");
  assert.deepEqual(
    recovered.map((session) => session.id),
    ["s1", "s2"]
  );
  for (const session of recovered) {
    assert.equal(session.status, "error");
    assert.equal(session.result.verdict, "unverified");
    assert.equal(session.result.gate.result, "fail");
    assert.deepEqual(session.result.gate.reasons, ["process-restarted"]);
    assert.equal(session.finishedAt, "2026-01-02T00:00:00.000Z");
  }
  const snapshot = await next.readSnapshot("s1");
  assert.equal(snapshot.attempts.length, 1);
  assert.equal(snapshot.attempts[0].recovered, true);
  assert.equal(snapshot.attempts[0].unverifiedCause, "process-restarted");
  assert.deepEqual(await next.recoverInterrupted("owner-b"), []);
});

test("SessionStore: 恢复不洗掉已有首次完整 attempt 的 gate", async (t) => {
  const { root, store } = makeStore(t);
  await createSession(store);
  await store.recordAttempt(attempt());
  const file = sessionFile(root, "s1");
  const document = JSON.parse(fs.readFileSync(file, "utf8"));
  document.session.status = "running";
  document.session.finishedAt = null;
  document.updatedAt = "2026-01-01T00:01:00.000Z";
  fs.writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`);

  const next = new SessionStore(root, { ownerId: "owner-b" });
  const [recovered] = await next.recoverInterrupted("owner-b");
  assert.equal(recovered.status, "error");
  assert.equal(recovered.result.verdict, "unverified");
  assert.deepEqual(recovered.result.gate, {
    attemptId: "a1",
    result: "fail",
    reasons: ["failed:1"]
  });

  const snapshot = await next.readSnapshot("s1");
  assert.equal(snapshot.attempts.length, 2);
  assert.equal(snapshot.attempts[1].recovered, true);
});

test("SessionStore: create/get 持久化与非法 id 拒绝", async (t) => {
  const { store } = makeStore(t);
  assert.equal(await store.get("missing"), null);
  const session = await createSession(store);
  assert.equal(session.status, "planning");
  assert.equal(session.result, null);
  assert.equal(session.sessionGroupId, "s1");
  assert.equal((await store.get("s1")).id, "s1");
  await assert.rejects(() => createSession(store), /session-exists/);
  await assert.rejects(
    () =>
      store.create({
        id: "../escape",
        intent,
        planId: "p1",
        platform: "ios",
        deviceSerial: "SIM-1"
      }),
    /invalid-session-id/
  );
});
