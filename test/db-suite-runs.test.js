import assert from "node:assert/strict";
import test from "node:test";
import { newDb } from "pg-mem";

import { MemoryStore } from "../dist/db/memory.js";
import { PostgresStore } from "../dist/db/postgres.js";

async function makePgStore() {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const store = new PostgresStore(new Pool());
  await store.init();
  return store;
}

const CASES = [
  {
    caseId: "case-aaaa00000001",
    name: "Case 1",
    featureKey: "f-登录-41b473ed",
    platform: "android",
    status: "failed",
    traceId: "trace-1",
    failureDomain: "用例缺陷",
    failureConfidence: "medium",
    failureReason: "断言未命中",
    durationMs: null,
    quarantined: false,
    flaky: false,
    verdict: null,
    verdictBy: null,
    verdictAt: null,
    verdictNote: null
  },
  {
    caseId: "case-aaaa00000002",
    name: "Case 2",
    featureKey: "f-登录-41b473ed",
    platform: "android",
    status: "passed",
    traceId: "trace-2",
    failureDomain: null,
    failureConfidence: null,
    failureReason: null,
    durationMs: null,
    quarantined: false,
    flaky: true,
    verdict: null,
    verdictBy: null,
    verdictAt: null,
    verdictNote: null
  }
];

function runInput(overrides = {}) {
  return {
    rootPath: "/w/p1",
    createdAt: "2026-10-14T16:00:00.000Z",
    run: {
      trigger: "cli",
      regressionTaskId: "task-1",
      caseSetId: "cs-1",
      featureKey: "f-登录-41b473ed",
      featureName: "登录流程",
      platform: "android",
      device: "emulator-5554",
      appVersion: null,
      status: "completed",
      startedAt: "2026-10-14T16:00:00.000Z",
      finishedAt: "2026-10-14T16:05:00.000Z",
      total: 2,
      passed: 1,
      failed: 1,
      flaky: 1,
      quarantined: 0,
      failureDomains: { 用例缺陷: 1 },
      gateResult: "fail",
      exitCode: 1,
      manifestPath: null,
      comparison: { baseline: "compared", fixed: 0, regressed: 1 }
    },
    cases: CASES,
    ...overrides
  };
}

const FIRST_CAUSE = {
  kind: "isolation",
  caseId: CASES[0].caseId,
  name: CASES[0].name,
  status: "failed",
  traceId: "trace-1",
  reason: "网络阻塞，需人工复核",
  failureDomain: "environment",
  failureConfidence: "medium",
  blockedPage: { ruleId: "offline-page", kind: "offline", summary: "网络不可用" },
  stalled: { kind: "screen-unchanged", probes: 5 },
  skippedCaseIds: ["case-not-executed"]
};

test("suite_runs: firstCause 往返、深拷贝、缺失/损坏为 null（memory + pg-mem）", async () => {
  for (const store of [new MemoryStore(), await makePgStore()]) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    const input = runInput();
    const cause = structuredClone(FIRST_CAUSE);
    const saved = await store.recordSuiteRun({
      ...input,
      run: { ...input.run, manifestPath: "/m/cause.json", firstCause: cause }
    });
    assert.deepEqual(saved.firstCause, FIRST_CAUSE);
    cause.skippedCaseIds.push("not-saved");
    saved.firstCause.blockedPage.summary = "mutated";
    saved.firstCause.stalled.probes = 99;
    saved.firstCause.skippedCaseIds.push("also-not-saved");
    assert.deepEqual((await store.getSuiteRun("/w/p1", saved.id)).firstCause, FIRST_CAUSE);
    assert.deepEqual((await store.getSuiteRunByManifestPath("/w/p1", "/m/cause.json")).firstCause, FIRST_CAUSE);
    assert.deepEqual((await store.listSuiteRuns("/w/p1"))[0].firstCause, FIRST_CAUSE);
    const firstFailure = { ...FIRST_CAUSE, kind: "first-failure", blockedPage: null, stalled: null, skippedCaseIds: [] };
    const ordinary = await store.recordSuiteRun({ ...input, run: { ...input.run, firstCause: firstFailure } });
    assert.deepEqual((await store.getSuiteRun("/w/p1", ordinary.id)).firstCause, firstFailure);
    const legacy = await store.recordSuiteRun(input);
    assert.equal(legacy.firstCause, null);
    assert.equal((await store.getSuiteRun("/w/p1", legacy.id)).firstCause, null);
    const invalid = await store.recordSuiteRun({ ...input, run: { ...input.run, firstCause: { kind: "isolation" } } });
    assert.equal(invalid.firstCause, null);
    assert.equal((await store.getSuiteRun("/w/p1", invalid.id)).firstCause, null);
    assert.equal((await store.getSuiteRun("/w/p1", saved.id)).gateResult, "fail");
    await store.close();
  }
});

test("suite_runs: PG 读取边界拒绝坏 JSON/坏结构，Memory 快照重载同样解析", async () => {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  const pg = new PostgresStore(pool);
  await pg.init();
  await pg.upsertProject({ rootPath: "/w/p1", name: "p1" });
  const saved = await pg.recordSuiteRun(runInput());
  for (const raw of ["{broken", JSON.stringify({ ...FIRST_CAUSE, skippedCaseIds: "case-x" }), "null"]) {
    await pool.query("UPDATE suite_runs SET first_cause=$1 WHERE id=$2", [raw, saved.id]);
    assert.equal((await pg.getSuiteRun("/w/p1", saved.id)).firstCause, null);
    assert.equal((await pg.listSuiteRuns("/w/p1"))[0].firstCause, null);
  }
  await pg.close();
  const memory = new MemoryStore();
  await memory.upsertProject({ rootPath: "/w/p1", name: "p1" });
  const record = await memory.recordSuiteRun(runInput());
  const snapshot = memory.exportState();
  snapshot.suiteRuns[0].firstCause = { ...FIRST_CAUSE, stalled: { probes: -1 } };
  memory.importState(snapshot);
  assert.equal((await memory.getSuiteRun("/w/p1", record.id)).firstCause, null);
});

function caseInput(caseId, overrides = {}) {
  return {
    caseId,
    name: `Case ${caseId}`,
    featureKey: "f-登录-41b473ed",
    platform: "android",
    status: "passed",
    traceId: null,
    failureDomain: null,
    failureConfidence: null,
    failureReason: null,
    durationMs: null,
    quarantined: false,
    flaky: false,
    verdict: null,
    verdictBy: null,
    verdictAt: null,
    verdictNote: null,
    ...overrides
  };
}

test("regression_tasks: create/get/list/update 往返（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    const task = await store.createRegressionTask({
      rootPath: "/w/p1",
      refs: [{ caseSetId: "cs-1", featureKey: "f-登录-41b473ed" }],
      platforms: ["ios", "android"],
      baseline: "latest",
      createdBy: "cli"
    });
    assert.ok(task.id);
    assert.equal(task.status, "pending");
    assert.deepEqual(task.refs, [{ caseSetId: "cs-1", featureKey: "f-登录-41b473ed" }]);
    assert.deepEqual(task.platforms, ["ios", "android"]);
    assert.deepEqual(task.runIds, []);

    const fetched = await store.getRegressionTask("/w/p1", task.id);
    assert.equal(fetched.baseline, "latest");
    assert.equal(fetched.createdBy, "cli");

    assert.equal(await store.updateRegressionTask("/w/p1", task.id, { status: "running" }), true);
    assert.equal(
      await store.updateRegressionTask("/w/p1", task.id, {
        status: "completed",
        runIds: ["run-1", "run-2"]
      }),
      true
    );
    const updated = await store.getRegressionTask("/w/p1", task.id);
    assert.equal(updated.status, "completed");
    assert.deepEqual(updated.runIds, ["run-1", "run-2"]);

    const listed = await store.listRegressionTasks("/w/p1");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, task.id);
    assert.equal(await store.getRegressionTask("/w/p1", "missing"), null);
  }
});

test("recordSuiteRun: 往返完整（cases 嵌套、failureDomains、comparison JSON）（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    const record = await store.recordSuiteRun(runInput());
    assert.ok(record.id);
    assert.equal(record.trigger, "cli");
    assert.equal(record.regressionTaskId, "task-1");
    assert.equal(record.featureName, "登录流程");
    assert.deepEqual(record.failureDomains, { 用例缺陷: 1 });
    assert.deepEqual(record.comparison, { baseline: "compared", fixed: 0, regressed: 1 });
    assert.equal(record.cases.length, 2);
    const failed = record.cases.find((entry) => entry.caseId === "case-aaaa00000001");
    assert.equal(failed.name, "Case 1");
    assert.equal(failed.failureDomain, "用例缺陷");
    assert.equal(failed.failureConfidence, "medium");
    assert.equal(failed.traceId, "trace-1");
    const flaky = record.cases.find((entry) => entry.caseId === "case-aaaa00000002");
    assert.equal(flaky.flaky, true);
    assert.equal(flaky.quarantined, false);

    const listed = await store.listSuiteRuns("/w/p1");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].cases.length, 2);
    assert.equal(listed[0].featureName, "登录流程");
    assert.equal(listed[0].exitCode, 1);
    assert.equal(
      listed[0].cases.find((entry) => entry.caseId === "case-aaaa00000001").name,
      "Case 1"
    );
  }
});

test("listSuiteRuns: 过滤（taskId/caseSetId/featureKey/platform）与新→旧、limit（pg-mem）", async () => {
  const store = await makePgStore();
  await store.upsertProject({ rootPath: "/w/p2", name: "p2" });
  const base = runInput({ rootPath: "/w/p2" });
  await store.recordSuiteRun({
    ...base,
    createdAt: "2026-10-14T10:00:00.000Z",
    run: { ...base.run, regressionTaskId: "task-a" }
  });
  await store.recordSuiteRun({
    ...base,
    createdAt: "2026-10-14T12:00:00.000Z",
    run: { ...base.run, regressionTaskId: "task-a", platform: "ios" }
  });
  await store.recordSuiteRun({
    ...base,
    createdAt: "2026-10-14T14:00:00.000Z",
    run: { ...base.run, regressionTaskId: "task-b" }
  });

  const all = await store.listSuiteRuns("/w/p2");
  assert.equal(all.length, 3);
  assert.deepEqual(
    all.map((entry) => entry.regressionTaskId),
    ["task-b", "task-a", "task-a"]
  );
  const byTask = await store.listSuiteRuns("/w/p2", { taskId: "task-a" });
  assert.equal(byTask.length, 2);
  const byPlatform = await store.listSuiteRuns("/w/p2", { taskId: "task-a", platform: "ios" });
  assert.equal(byPlatform.length, 1);
  const byFeature = await store.listSuiteRuns("/w/p2", {
    caseSetId: "cs-1",
    featureKey: "f-登录-41b473ed"
  });
  assert.equal(byFeature.length, 3);
  const limited = await store.listSuiteRuns("/w/p2", { limit: 2 });
  assert.equal(limited.length, 2);
  assert.equal((await store.listSuiteRuns("/w/unknown")).length, 0);
});

test("listSuiteRuns: 零 run 守卫（limit 0 / 已注册无 run）→ [] 且不抛（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/zero", name: "zero" });
    assert.deepEqual(
      await store.listSuiteRuns("/w/zero", { limit: 0 }),
      [],
      "limit 0 → 空（pg-mem 命中 runIds.length === 0 守卫，不生成空 IN 查询）"
    );
    assert.deepEqual(await store.listSuiteRuns("/w/zero"), [], "已注册但无任何 run → 空");
    assert.deepEqual(await store.listSuiteRuns("/w/zero", { taskId: "task-x" }), []);
  }
});

test("listSuiteRuns: 多 run 批量装配——cases 数不等、含 0 case、逐 run 完整、新→旧与 limit（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p3", name: "p3" });
    const base = runInput({ rootPath: "/w/p3" });
    await store.recordSuiteRun({
      ...base,
      createdAt: "2026-10-14T10:00:00.000Z",
      cases: [caseInput("case-aa01"), caseInput("case-aa02")]
    });
    await store.recordSuiteRun({
      ...base,
      createdAt: "2026-10-14T11:00:00.000Z",
      cases: []
    });
    await store.recordSuiteRun({
      ...base,
      createdAt: "2026-10-14T12:00:00.000Z",
      cases: [caseInput("case-bb01"), caseInput("case-bb02"), caseInput("case-bb03")]
    });

    const runs = await store.listSuiteRuns("/w/p3");
    assert.equal(runs.length, 3);
    assert.deepEqual(
      runs.map((entry) => entry.createdAt),
      ["2026-10-14T12:00:00.000Z", "2026-10-14T11:00:00.000Z", "2026-10-14T10:00:00.000Z"]
    );
    assert.deepEqual(
      runs[0].cases.map((entry) => entry.caseId),
      ["case-bb01", "case-bb02", "case-bb03"]
    );
    assert.deepEqual(runs[1].cases, []);
    assert.deepEqual(
      runs[2].cases.map((entry) => entry.caseId),
      ["case-aa01", "case-aa02"]
    );

    const limited = await store.listSuiteRuns("/w/p3", { limit: 2 });
    assert.equal(limited.length, 2);
    assert.deepEqual(
      limited[0].cases.map((entry) => entry.caseId),
      ["case-bb01", "case-bb02", "case-bb03"]
    );
    assert.deepEqual(limited[1].cases, []);
  }
});

test("listSuiteRuns: 批读逐 run 内 case_id 升序（乱序写入）（pg-mem）", async () => {
  const store = await makePgStore();
  await store.upsertProject({ rootPath: "/w/p4", name: "p4" });
  await store.recordSuiteRun({
    ...runInput({ rootPath: "/w/p4" }),
    createdAt: "2026-10-14T10:00:00.000Z",
    cases: [caseInput("case-zz09"), caseInput("case-aa01"), caseInput("case-mm05")]
  });
  const runs = await store.listSuiteRuns("/w/p4");
  assert.deepEqual(
    runs[0].cases.map((entry) => entry.caseId),
    ["case-aa01", "case-mm05", "case-zz09"]
  );
});

test("recordSuiteRun: 事务协议——失败时 BEGIN→ROLLBACK→release，不 COMMIT", async () => {
  const calls = [];
  let caseInserts = 0;
  const client = {
    async query(text) {
      calls.push(text);
      if (text.startsWith("INSERT INTO suite_run_cases")) {
        caseInserts += 1;
        if (caseInserts > 1) throw new Error("boom");
      }
      return { rows: [] };
    },
    release() {
      calls.push("release");
    }
  };
  const pool = {
    async query(text) {
      calls.push(`pool:${text}`);
      return { rows: [] };
    },
    async connect() {
      return client;
    }
  };
  const store = new PostgresStore(pool);

  await assert.rejects(store.recordSuiteRun(runInput()), /boom/);
  assert.ok(calls.includes("BEGIN"), "BEGIN issued");
  assert.ok(calls.includes("ROLLBACK"), "ROLLBACK issued");
  assert.ok(!calls.includes("COMMIT"), "no COMMIT on failure");
  assert.equal(calls.at(-1), "release");
});

test("updateCaseVerdict: 往返 + 重复覆盖更新 verdictAt（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    const record = await store.recordSuiteRun(runInput());
    const updated = await store.updateCaseVerdict({
      rootPath: "/w/p1",
      runId: record.id,
      caseId: "case-aaaa00000001",
      verdict: "case-defect",
      verdictBy: "alice",
      verdictNote: "期望值写错"
    });
    assert.equal(updated, true);
    const runs = await store.listSuiteRuns("/w/p1");
    const entry = runs[0].cases.find((item) => item.caseId === "case-aaaa00000001");
    assert.equal(entry.verdict, "case-defect");
    assert.equal(entry.verdictBy, "alice");
    assert.equal(entry.verdictNote, "期望值写错");
    assert.ok(entry.verdictAt);

    const firstAt = entry.verdictAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await store.updateCaseVerdict({
      rootPath: "/w/p1",
      runId: record.id,
      caseId: "case-aaaa00000001",
      verdict: "execution-deviation"
    });
    assert.equal(again, true);
    const reread = (await store.listSuiteRuns("/w/p1"))[0].cases.find(
      (item) => item.caseId === "case-aaaa00000001"
    );
    assert.equal(reread.verdict, "execution-deviation");
    assert.equal(reread.verdictBy, null);
    assert.notEqual(reread.verdictAt, firstAt, "重复裁决更新 verdictAt");
  }
});

test("updateCaseVerdict: 未知 run/case/项目 → false（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    const record = await store.recordSuiteRun(runInput());
    assert.equal(
      await store.updateCaseVerdict({
        rootPath: "/w/p1",
        runId: "run-nope",
        caseId: "case-aaaa00000001",
        verdict: "uncertain"
      }),
      false
    );
    assert.equal(
      await store.updateCaseVerdict({
        rootPath: "/w/p1",
        runId: record.id,
        caseId: "case-nope",
        verdict: "uncertain"
      }),
      false
    );
    assert.equal(
      await store.updateCaseVerdict({
        rootPath: "/w/unknown",
        runId: record.id,
        caseId: "case-aaaa00000001",
        verdict: "uncertain"
      }),
      false
    );
  }
});

test("suite_runs: runner 字段往返（显式值 / 缺省 null；memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    const input = runInput();
    const withRunner = await store.recordSuiteRun({
      ...input,
      run: { ...input.run, runner: "runner-a" }
    });
    const withoutRunner = await store.recordSuiteRun(input);
    const runs = await store.listSuiteRuns("/w/p1");
    assert.equal(runs.find((entry) => entry.id === withRunner.id).runner, "runner-a");
    assert.equal(runs.find((entry) => entry.id === withoutRunner.id).runner, null);
  }
});

test("suite_runs: 存量库迁移——旧表缺 runner 列时 init 补列", async () => {
  // noAstCoverageCheck：旧表已存在时 pg-mem 会因未读取的 AST 约束直接报错，这里只关注迁移结果
  const mem = newDb({ noAstCoverageCheck: true });
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  await pool.query(
    `CREATE TABLE suite_runs (
       id TEXT PRIMARY KEY,
       project_id TEXT,
       created_at TEXT NOT NULL,
       trigger TEXT NOT NULL,
       regression_task_id TEXT,
       case_set_id TEXT,
       feature_key TEXT,
       feature_name TEXT,
       platform TEXT NOT NULL,
       device TEXT,
       app_version TEXT,
       status TEXT NOT NULL,
       started_at TEXT NOT NULL,
       finished_at TEXT NOT NULL,
       total INTEGER NOT NULL,
       passed INTEGER NOT NULL,
       failed INTEGER NOT NULL,
       flaky INTEGER NOT NULL,
       quarantined INTEGER NOT NULL,
       failure_domains TEXT NOT NULL DEFAULT '{}',
       gate_result TEXT,
       exit_code INTEGER NOT NULL,
       manifest_path TEXT,
       comparison TEXT
     )`
  );
  const store = new PostgresStore(pool);
  await store.init();
  await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
  const input = runInput();
  const record = await store.recordSuiteRun({
    ...input,
    run: { ...input.run, runner: "legacy-fix", firstCause: FIRST_CAUSE }
  });
  const runs = await store.listSuiteRuns("/w/p1");
  assert.equal(runs.find((entry) => entry.id === record.id).runner, "legacy-fix");
  assert.deepEqual(runs.find((entry) => entry.id === record.id).firstCause, FIRST_CAUSE);
});

test("updateCaseVerdict: 跨项目 runId → false 且不误写（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    await store.upsertProject({ rootPath: "/w/p2", name: "p2" });
    const record = await store.recordSuiteRun(runInput());
    assert.equal(
      await store.updateCaseVerdict({
        rootPath: "/w/p2",
        runId: record.id,
        caseId: "case-aaaa00000001",
        verdict: "case-defect"
      }),
      false
    );
    const runs = await store.listSuiteRuns("/w/p1");
    const entry = runs[0].cases.find((item) => item.caseId === "case-aaaa00000001");
    assert.equal(entry.verdict, null, "跨项目裁决不生效");
  }
});

test("setCaseIssueKey: 写入可经 getSuiteRun 读回、null 清空（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    const record = await store.recordSuiteRun(runInput());
    assert.equal(
      await store.setCaseIssueKey({
        rootPath: "/w/p1",
        runId: record.id,
        caseId: "case-aaaa00000001",
        jiraKey: "AOS-123"
      }),
      true
    );
    const fetched = await store.getSuiteRun("/w/p1", record.id);
    assert.equal(
      fetched.cases.find((item) => item.caseId === "case-aaaa00000001").jiraIssueKey,
      "AOS-123"
    );
    assert.equal(
      fetched.cases.find((item) => item.caseId === "case-aaaa00000002").jiraIssueKey,
      null
    );

    assert.equal(
      await store.setCaseIssueKey({
        rootPath: "/w/p1",
        runId: record.id,
        caseId: "case-aaaa00000001",
        jiraKey: null
      }),
      true
    );
    const after = await store.getSuiteRun("/w/p1", record.id);
    assert.equal(
      after.cases.find((item) => item.caseId === "case-aaaa00000001").jiraIssueKey,
      null
    );
  }
});

test("setCaseIssueKey: 未知 run/case/项目与跨项目 → false 且不误写（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    await store.upsertProject({ rootPath: "/w/p2", name: "p2" });
    const record = await store.recordSuiteRun(runInput());
    assert.equal(
      await store.setCaseIssueKey({
        rootPath: "/w/p1",
        runId: "run-nope",
        caseId: "case-aaaa00000001",
        jiraKey: "AOS-1"
      }),
      false
    );
    assert.equal(
      await store.setCaseIssueKey({
        rootPath: "/w/p1",
        runId: record.id,
        caseId: "case-nope",
        jiraKey: "AOS-1"
      }),
      false
    );
    assert.equal(
      await store.setCaseIssueKey({
        rootPath: "/w/unknown",
        runId: record.id,
        caseId: "case-aaaa00000001",
        jiraKey: "AOS-1"
      }),
      false
    );
    assert.equal(
      await store.setCaseIssueKey({
        rootPath: "/w/p2",
        runId: record.id,
        caseId: "case-aaaa00000001",
        jiraKey: "AOS-1"
      }),
      false
    );
    const runs = await store.listSuiteRuns("/w/p1");
    assert.equal(
      runs[0].cases.find((item) => item.caseId === "case-aaaa00000001").jiraIssueKey,
      null,
      "跨项目写入不生效"
    );
  }
});

test("getSuiteRun: 含 cases；未知 id / 项目不匹配 → null（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    await store.upsertProject({ rootPath: "/w/p2", name: "p2" });
    const record = await store.recordSuiteRun(runInput());
    const fetched = await store.getSuiteRun("/w/p1", record.id);
    assert.ok(fetched);
    assert.equal(fetched.id, record.id);
    assert.equal(fetched.trigger, "cli");
    assert.equal(fetched.cases.length, 2);
    assert.equal(
      fetched.cases.find((item) => item.caseId === "case-aaaa00000002").name,
      "Case 2"
    );
    assert.equal(await store.getSuiteRun("/w/p1", "run-nope"), null);
    assert.equal(await store.getSuiteRun("/w/p2", record.id), null);
    assert.equal(await store.getSuiteRun("/w/unknown", record.id), null);
  }
});

function caseSetInput(overrides = {}) {
  return {
    rootPath: "/w/p1",
    source: "pen:a.pen",
    basename: "tests",
    features: [
      {
        key: "f-登录-41b473ed",
        name: "登录流程",
        caseCount: 1,
        screens: ["Home"],
        jsonPath: "/w/p1/.artemis/design/tests.json",
        mdPath: "/w/p1/.artemis/design/tests.md",
        xlsxPath: "/w/p1/.artemis/design/tests.xlsx"
      }
    ],
    ...overrides
  };
}

test("listRegisteredManifestPaths: 仅非 null、跨项目隔离、未注册 → []（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    await store.upsertProject({ rootPath: "/w/p2", name: "p2" });
    const base = runInput({ rootPath: "/w/p1" });
    await store.recordSuiteRun({ ...base, run: { ...base.run, manifestPath: "/m/a.json" } });
    await store.recordSuiteRun({ ...base, run: { ...base.run, manifestPath: "/m/b.json" } });
    await store.recordSuiteRun({ ...base, run: { ...base.run, manifestPath: null } });
    assert.deepEqual(
      (await store.listRegisteredManifestPaths("/w/p1")).sort(),
      ["/m/a.json", "/m/b.json"]
    );
    assert.deepEqual(await store.listRegisteredManifestPaths("/w/p2"), []);
    assert.deepEqual(await store.listRegisteredManifestPaths("/w/unknown"), []);
  }
});

test("getEarliestRegistrationCreatedAt: runs/sets 各自 min、无行 null、跨项目隔离（memory + pg-mem）", async () => {
  const stores = [new MemoryStore(), await makePgStore()];
  for (const store of stores) {
    await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
    await store.upsertProject({ rootPath: "/w/p2", name: "p2" });
    const base = runInput({ rootPath: "/w/p1" });
    await store.recordSuiteRun({ ...base, createdAt: "2026-10-14T12:00:00.000Z" });
    await store.recordSuiteRun({ ...base, createdAt: "2026-10-14T10:00:00.000Z" });
    await store.recordCaseSet(caseSetInput({ createdAt: "2026-10-13T09:00:00.000Z" }));
    await store.recordCaseSet(caseSetInput({ createdAt: "2026-10-13T08:00:00.000Z" }));

    const earliest = await store.getEarliestRegistrationCreatedAt("/w/p1");
    assert.equal(earliest.runs, "2026-10-14T10:00:00.000Z");
    assert.equal(earliest.caseSets, "2026-10-13T08:00:00.000Z");

    const empty = await store.getEarliestRegistrationCreatedAt("/w/p2");
    assert.equal(empty.runs, null);
    assert.equal(empty.caseSets, null);

    const unknown = await store.getEarliestRegistrationCreatedAt("/w/unknown");
    assert.equal(unknown.runs, null);
    assert.equal(unknown.caseSets, null);
  }
});

test("迁移 D11: manifest_path 部分唯一索引——多 NULL 共存、同 (project, 非空 path) 二次插入 23505", async () => {
  // noAstCoverageCheck：旧表已存在时 pg-mem 会因未读取的 AST 约束直接报错，这里只关注迁移结果
  const mem = newDb({ noAstCoverageCheck: true });
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  await pool.query(
    `CREATE TABLE suite_runs (
       id TEXT PRIMARY KEY,
       project_id TEXT,
       created_at TEXT NOT NULL,
       trigger TEXT NOT NULL,
       regression_task_id TEXT,
       case_set_id TEXT,
       feature_key TEXT,
       feature_name TEXT,
       platform TEXT NOT NULL,
       device TEXT,
       app_version TEXT,
       runner TEXT,
       status TEXT NOT NULL,
       started_at TEXT NOT NULL,
       finished_at TEXT NOT NULL,
       total INTEGER NOT NULL,
       passed INTEGER NOT NULL,
       failed INTEGER NOT NULL,
       flaky INTEGER NOT NULL,
       quarantined INTEGER NOT NULL,
       failure_domains TEXT NOT NULL DEFAULT '{}',
       gate_result TEXT,
       exit_code INTEGER NOT NULL,
       manifest_path TEXT,
       comparison TEXT
     )`
  );
  const store = new PostgresStore(pool);
  await store.init();
  await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
  const base = runInput({ rootPath: "/w/p1" });

  await store.recordSuiteRun({ ...base, run: { ...base.run, manifestPath: null } });
  await store.recordSuiteRun({ ...base, run: { ...base.run, manifestPath: null } });
  assert.equal(
    (await store.listRegisteredManifestPaths("/w/p1")).length,
    0,
    "两条 NULL manifest_path 均被部分索引排除，共存"
  );

  await store.recordSuiteRun({ ...base, run: { ...base.run, manifestPath: "/m/dup.json" } });
  await assert.rejects(
    store.recordSuiteRun({ ...base, run: { ...base.run, manifestPath: "/m/dup.json" } }),
    (error) => error.code === "23505",
    "同 (project, 非空 path) 二次插入命中唯一索引 23505"
  );
});

test("suite_run_cases: 存量库迁移——旧表缺 jira_issue_key 列时 init 补列并用", async () => {
  // noAstCoverageCheck：旧表已存在时 pg-mem 会因未读取的 AST 约束直接报错，这里只关注迁移结果
  const mem = newDb({ noAstCoverageCheck: true });
  const { Pool } = mem.adapters.createPg();
  const pool = new Pool();
  await pool.query(
    `CREATE TABLE suite_runs (
       id TEXT PRIMARY KEY,
       project_id TEXT,
       created_at TEXT NOT NULL,
       trigger TEXT NOT NULL,
       regression_task_id TEXT,
       case_set_id TEXT,
       feature_key TEXT,
       feature_name TEXT,
       platform TEXT NOT NULL,
       device TEXT,
       app_version TEXT,
       runner TEXT,
       status TEXT NOT NULL,
       started_at TEXT NOT NULL,
       finished_at TEXT NOT NULL,
       total INTEGER NOT NULL,
       passed INTEGER NOT NULL,
       failed INTEGER NOT NULL,
       flaky INTEGER NOT NULL,
       quarantined INTEGER NOT NULL,
       failure_domains TEXT NOT NULL DEFAULT '{}',
       gate_result TEXT,
       exit_code INTEGER NOT NULL,
       manifest_path TEXT,
       comparison TEXT
     )`
  );
  await pool.query(
    `CREATE TABLE suite_run_cases (
       run_id TEXT NOT NULL,
       case_id TEXT NOT NULL,
       name TEXT NOT NULL,
       feature_key TEXT,
       platform TEXT NOT NULL,
       status TEXT NOT NULL,
       trace_id TEXT,
       failure_domain TEXT,
       failure_confidence TEXT,
       failure_reason TEXT,
       duration_ms INTEGER,
       quarantined BOOLEAN NOT NULL DEFAULT FALSE,
       flaky BOOLEAN NOT NULL DEFAULT FALSE,
       verdict TEXT,
       verdict_by TEXT,
       verdict_at TEXT,
       verdict_note TEXT,
       PRIMARY KEY (run_id, case_id)
     )`
  );
  const store = new PostgresStore(pool);
  await store.init();
  await store.upsertProject({ rootPath: "/w/p1", name: "p1" });
  const record = await store.recordSuiteRun(runInput());
  assert.equal(
    await store.setCaseIssueKey({
      rootPath: "/w/p1",
      runId: record.id,
      caseId: "case-aaaa00000001",
      jiraKey: "AOS-9"
    }),
    true
  );
  const fetched = await store.getSuiteRun("/w/p1", record.id);
  assert.equal(
    fetched.cases.find((item) => item.caseId === "case-aaaa00000001").jiraIssueKey,
    "AOS-9"
  );
});
