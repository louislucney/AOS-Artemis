import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { newDb } from "pg-mem";

import { PostgresStore } from "../dist/db/postgres.js";
import { autoImportLocalLedger } from "../dist/ledger/auto-import.js";
import { baseConfig, loadTestRuntime, makeTempProject } from "./helpers.js";

async function makePgStore() {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const store = new PostgresStore(new Pool());
  await store.init();
  return store;
}

function writeLedgerState(root, state) {
  const ledger = path.join(root, ".artemis", "ledger");
  fs.mkdirSync(ledger, { recursive: true });
  fs.writeFileSync(
    path.join(ledger, "state.json"),
    JSON.stringify({ v: 1, rootPath: root, state }, null, 2),
    "utf-8"
  );
  return ledger;
}

function writeAssetFile(root, kind, sha, content) {
  const dir = path.join(root, ".artemis", "web", "assets", kind);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sha}.json`);
  fs.writeFileSync(file, content, "utf-8");
  return file;
}

function writeUsage(root, id = "usage-auto-1") {
  const ledger = path.join(root, ".artemis", "ledger");
  fs.mkdirSync(ledger, { recursive: true });
  fs.writeFileSync(
    path.join(ledger, "usage.jsonl"),
    `${JSON.stringify({
      id,
      projectId: "legacy-project",
      at: "2026-10-01T00:00:00.000Z",
      tool: "aos_status",
      family: "native",
      ok: true,
      durationMs: 12,
      errorClass: null,
      errorSummary: null,
      signals: [],
      argKeys: [],
      traceId: null
    })}\n`,
    "utf-8"
  );
  return ledger;
}

test("ledger auto-import: PG startup imports local usage once and stamps", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const ledger = writeUsage(dir);
  const store = await makePgStore();
  try {
    await loadTestRuntime(dir, { store });
    const events = await store.listUsageEvents(dir);
    assert.equal(events.length, 1);
    assert.equal(events[0].id, "usage-auto-1");
    assert.equal(fs.existsSync(path.join(ledger, ".pg-sync.json")), true);
    const stamp = JSON.parse(fs.readFileSync(path.join(ledger, ".pg-sync.json"), "utf-8"));
    assert.equal(typeof stamp.importerVersion, "number", "stamp 记录 importer 版本");

    await loadTestRuntime(dir, { store });
    assert.equal((await store.listUsageEvents(dir)).length, 1);
  } finally {
    await store.close();
  }
});

test("ledger auto-import: AOS_LEDGER_AUTO_IMPORT=0 disables the startup import", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeUsage(dir, "usage-auto-2");
  const sha = "e".repeat(64);
  writeLedgerState(dir, {
    webAssets: [
      {
        id: "asset-disabled",
        projectId: "legacy-project",
        rootPath: dir,
        kind: "materials",
        version: 1,
        filename: "disabled.secret.json",
        sha256: sha,
        size: 2,
        storagePath: writeAssetFile(dir, "materials", sha, "{}"),
        uploadedBy: "panel",
        createdAt: "2026-11-12T00:00:00.000Z",
        metadata: { secret: true },
        archivedAt: null
      }
    ]
  });
  const store = await makePgStore();
  try {
    await loadTestRuntime(dir, {
      store,
      baseEnv: { ...process.env, AOS_LEDGER_AUTO_IMPORT: "0" }
    });
    assert.equal((await store.listUsageEvents(dir)).length, 0);
    assert.equal((await store.listWebAssets(dir, "materials")).length, 0);
  } finally {
    await store.close();
  }
});

test("ledger auto-import: file/memory stores are left untouched", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeUsage(dir, "usage-auto-3");
  const { runtime } = await loadTestRuntime(dir);
  assert.notEqual(runtime.store.kind, "postgres");
  assert.equal(fs.existsSync(path.join(dir, ".artemis", "ledger", ".pg-sync.json")), false);
  assert.equal(fs.readFileSync(path.join(dir, ".artemis", "ledger", "usage.jsonl"), "utf-8").includes("usage-auto-3"), true);
});

test("ledger auto-import: assets 模式只回流 web 资产，不动 usage/任务且不写合并签名", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeUsage(dir, "usage-assets-only");
  const sha = "f".repeat(64);
  const ledger = writeLedgerState(dir, {
    webAssets: [
      {
        id: "asset-assets-only",
        projectId: "legacy-project",
        rootPath: dir,
        kind: "materials",
        version: 1,
        filename: "assets-only.secret.json",
        sha256: sha,
        size: 2,
        storagePath: writeAssetFile(dir, "materials", sha, "{}"),
        uploadedBy: "panel",
        createdAt: "2026-11-12T00:00:00.000Z",
        metadata: { secret: true },
        archivedAt: null
      }
    ]
  });
  const store = await makePgStore();
  try {
    const options = {
      store,
      baseEnv: { ...process.env, AOS_LEDGER_AUTO_IMPORT: "assets" }
    };
    await loadTestRuntime(dir, options);
    assert.equal((await store.listUsageEvents(dir)).length, 0, "assets 模式不导 usage");
    assert.equal((await store.listWebAssets(dir, "materials")).length, 1);
    assert.equal(fs.existsSync(path.join(ledger, ".pg-sync.json")), false);

    await loadTestRuntime(dir, options);
    assert.equal((await store.listWebAssets(dir, "materials")).length, 1, "重复启动不堆版本");
  } finally {
    await store.close();
  }
});

test("ledger auto-import: 本地 web 资产回流 PG（同内容取最新版本、secret 保留、幂等）", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const shaA = "a".repeat(64);
  const shaB = "b".repeat(64);
  const fileA = writeAssetFile(dir, "materials", shaA, JSON.stringify({ card: "4111" }));
  const fileB = writeAssetFile(dir, "materials", shaB, JSON.stringify({ card: "4222" }));
  const ledger = writeLedgerState(dir, {
    webAssets: [
      {
        id: "asset-a1",
        projectId: "legacy-project",
        rootPath: dir,
        kind: "materials",
        version: 1,
        filename: "old.secret.json",
        sha256: shaA,
        size: 20,
        storagePath: fileA,
        uploadedBy: "panel",
        createdAt: "2026-11-12T01:00:00.000Z",
        metadata: { secret: true },
        archivedAt: null
      },
      {
        id: "asset-a2",
        projectId: "legacy-project",
        rootPath: dir,
        kind: "materials",
        version: 2,
        filename: "new.secret.json",
        sha256: shaA,
        size: 20,
        storagePath: fileA,
        uploadedBy: "panel",
        createdAt: "2026-11-12T02:00:00.000Z",
        metadata: { secret: true },
        archivedAt: null
      },
      {
        id: "asset-b1",
        projectId: "legacy-project",
        rootPath: dir,
        kind: "materials",
        version: 1,
        filename: "other.secret.json",
        sha256: shaB,
        size: 20,
        storagePath: fileB,
        uploadedBy: "panel",
        createdAt: "2026-11-12T03:00:00.000Z",
        metadata: { secret: true },
        archivedAt: null
      }
    ]
  });
  const store = await makePgStore();
  try {
    await loadTestRuntime(dir, { store });
    const assets = await store.listWebAssets(dir, "materials");
    assert.equal(assets.length, 2, "同 kind+sha 只回流最新一条");
    assert.deepEqual(
      new Set(assets.map((asset) => asset.filename)),
      new Set(["new.secret.json", "other.secret.json"])
    );
    assert.equal(
      assets.every((asset) => asset.metadata.secret === true),
      true,
      "secret 标记随资产一起回流"
    );
    const stamp = JSON.parse(fs.readFileSync(path.join(ledger, ".pg-sync.json"), "utf-8"));
    assert.equal(stamp.assetsInserted, 2);

    await loadTestRuntime(dir, { store });
    assert.equal((await store.listWebAssets(dir, "materials")).length, 2, "重复启动不堆版本");
  } finally {
    await store.close();
  }
});

test("ledger auto-import: schedules 回流 PG（保留 id/启用态/上次触发）", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeLedgerState(dir, {
    schedules: [
      {
        id: "sched-local-1",
        projectId: "legacy-project",
        name: "nightly",
        featureKeys: ["login"],
        platforms: ["android"],
        baseline: "latest",
        everyMinutes: 30,
        enabled: false,
        lastFiredAt: "2026-11-12T09:00:00.000Z",
        lastNote: "上次缺用例集",
        createdAt: "2026-11-01T00:00:00.000Z",
        createdBy: "cli"
      }
    ]
  });
  const store = await makePgStore();
  try {
    await loadTestRuntime(dir, { store });
    const schedules = await store.listSchedules(dir);
    assert.equal(schedules.length, 1);
    assert.equal(schedules[0].id, "sched-local-1");
    assert.equal(schedules[0].enabled, false);
    assert.equal(schedules[0].lastFiredAt, "2026-11-12T09:00:00.000Z");
    assert.equal(schedules[0].lastNote, "上次缺用例集");

    await loadTestRuntime(dir, { store });
    assert.equal((await store.listSchedules(dir)).length, 1, "重复启动不重复建计划");
  } finally {
    await store.close();
  }
});

test("ledger auto-import: 任务资产引用按 kind+sha 映射到既有 PG 资产，新增资产保留原 id", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const existingSha = "1".repeat(64);
  const newSha = "2".repeat(64);
  const existingFile = writeAssetFile(dir, "package", existingSha, "apk");
  const newFile = writeAssetFile(dir, "materials", newSha, "{}");
  const store = await makePgStore();
  try {
    const existing = await store.createWebAsset({
      rootPath: dir,
      kind: "package",
      filename: "pg-existing.apk",
      sha256: existingSha,
      size: 3,
      storagePath: existingFile
    });
    writeLedgerState(dir, {
      webAssets: [
        {
          id: "asset-local-existing",
          projectId: "legacy-project",
          rootPath: dir,
          kind: "package",
          version: 3,
          filename: "local-existing.apk",
          sha256: existingSha,
          size: 3,
          storagePath: existingFile,
          uploadedBy: "panel",
          createdAt: "2026-11-12T06:00:00.000Z",
          metadata: {},
          archivedAt: null
        },
        {
          id: "asset-local-new",
          projectId: "legacy-project",
          rootPath: dir,
          kind: "materials",
          version: 1,
          filename: "new.secret.json",
          sha256: newSha,
          size: 2,
          storagePath: newFile,
          uploadedBy: "panel",
          createdAt: "2026-11-12T07:00:00.000Z",
          metadata: { secret: true },
          archivedAt: null
        }
      ],
      regressionTasks: [
        {
          id: "task-asset-1",
          projectId: "legacy-project",
          createdAt: "2026-11-12T08:00:00.000Z",
          createdBy: "cli",
          refs: [],
          platforms: ["android"],
          baseline: "latest",
          status: "pending",
          claimedBy: null,
          claimedAt: null,
          attempts: 0,
          runIds: [],
          targetHostId: null,
          createdHostId: null,
          claimedHostId: null,
          claimedInstanceId: null,
          priority: 0,
          lastProgressAt: null,
          startedAt: null,
          cancelSource: null,
          cancelledBy: null,
          cancelledHostId: null,
          cancelledAt: null,
          cancelNote: null,
          cancelRequestedAt: null,
          jobSpec: null,
          executionMode: "llm",
          deviceSerial: null,
          deviceLeaseId: null,
          appAssetId: "asset-local-existing",
          appPackage: null,
          appInstallMode: null,
          appVersionExpected: null,
          appVersionActual: null,
          appVersionCheck: null,
          appVersionCheckedAt: null,
          finishedAt: null,
          materialsAssetId: "asset-local-new",
          caseIds: [],
          progress: null,
          resetPolicy: "none"
        }
      ]
    });

    await loadTestRuntime(dir, { store });
    const task = await store.getRegressionTask(dir, "task-asset-1");
    assert.equal(task?.appAssetId, existing.id, "已有同内容资产 → 任务引用改到 PG 的既有 id");
    assert.equal(task?.materialsAssetId, "asset-local-new", "新资产保留本地 id");
    const materials = await store.listWebAssets(dir, "materials");
    assert.equal(materials[0]?.id, "asset-local-new");
  } finally {
    await store.close();
  }
});

test("ledger auto-import: 中心已有同内容资产不重复；文件缺失只跳过", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const existingSha = "c".repeat(64);
  const existingFile = writeAssetFile(dir, "package", existingSha, "apk");
  const missingSha = "d".repeat(64);
  const store = await makePgStore();
  try {
    const existing = await store.createWebAsset({
      rootPath: dir,
      kind: "package",
      filename: "existing.apk",
      sha256: existingSha,
      size: 3,
      storagePath: existingFile,
      metadata: { appId: "com.example.app" }
    });
    writeLedgerState(dir, {
      webAssets: [
        {
          id: "asset-existing",
          projectId: "legacy-project",
          rootPath: dir,
          kind: "package",
          version: 9,
          filename: "renamed.apk",
          sha256: existingSha,
          size: 3,
          storagePath: existingFile,
          uploadedBy: "panel",
          createdAt: "2026-11-12T04:00:00.000Z",
          metadata: {},
          archivedAt: null
        },
        {
          id: "asset-missing",
          projectId: "legacy-project",
          rootPath: dir,
          kind: "materials",
          version: 1,
          filename: "missing.secret.json",
          sha256: missingSha,
          size: 10,
          storagePath: path.join(dir, ".artemis", "web", "assets", "materials", "missing.json"),
          uploadedBy: "panel",
          createdAt: "2026-11-12T05:00:00.000Z",
          metadata: { secret: true },
          archivedAt: null
        }
      ]
    });

    await loadTestRuntime(dir, { store });
    const packages = await store.listWebAssets(dir, "package");
    assert.equal(packages.length, 1);
    assert.equal(packages[0].id, existing.id);
    assert.equal(packages[0].filename, "existing.apk");
    assert.equal((await store.listWebAssets(dir, "materials")).length, 0);
  } finally {
    await store.close();
  }
});

test("ledger auto-import: task_stats/审计/事件/LLM 池随启动回流且只导一次", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const ledger = writeLedgerState(dir, {
    tasks: [
      {
        id: "task-auto-1",
        projectId: "legacy-project",
        traceId: "trace-auto-1",
        caseId: "case-auto-1",
        model: "deepseek-flash",
        profile: "default",
        status: "completed",
        taskDesc: "打开首页",
        submittedAt: "2026-10-01T00:01:00.000Z",
        finishedAt: "2026-10-01T00:02:00.000Z"
      }
    ]
  });
  fs.writeFileSync(
    path.join(ledger, "audit.jsonl"),
    `${JSON.stringify({
      id: "audit-auto-1",
      rootPath: dir,
      at: "2026-10-01T00:03:00.000Z",
      domain: "suite",
      action: "run",
      result: "ok",
      summary: "自动回流审计",
      refs: {},
      actor: "runner",
      actorHostId: null,
      channel: "runner"
    })}\n`
  );
  fs.writeFileSync(
    path.join(ledger, "events.jsonl"),
    `${JSON.stringify({
      seq: 3,
      id: "event-auto-1",
      projectId: "legacy-project",
      hostId: null,
      eventId: "evt-auto-1",
      type: "run",
      source: "runner",
      runId: null,
      caseId: null,
      step: null,
      status: "ok",
      at: "2026-10-01T00:04:00.000Z",
      receivedAt: "2026-10-01T00:04:01.000Z",
      payload: { ok: true },
      payloadSha256: "hash",
      payloadBytes: 11,
      consumedAt: null
    })}\n`
  );
  const poolFile = path.join(dir, "llm-pool.json");
  fs.writeFileSync(
    poolFile,
    JSON.stringify({
      v: 1,
      state: {
        poolTokens: [
          {
            id: "pool-token-auto",
            name: "auto-pool",
            provider: "deepseek",
            baseUrl: "https://api.deepseek.com",
            apiKey: "sk-auto",
            keyEnv: null,
            modelAllowlist: [],
            status: "active",
            priority: 0,
            budgetPeriod: "monthly",
            budgetLimitMicros: null,
            budgetLimitTokens: null,
            currency: "CNY",
            maxConcurrency: 10,
            supportsStreamUsage: false,
            lastValidatedAt: null,
            lastError: null,
            createdBy: null,
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z"
          }
        ]
      }
    })
  );
  const store = await makePgStore();
  try {
    const options = {
      store,
      baseEnv: { ...process.env, AOS_LLM_POOL_FILE: poolFile }
    };
    await loadTestRuntime(dir, options);
    assert.equal((await store.listTasks(dir, 10))[0]?.id, "task-auto-1");
    assert.equal((await store.listAudit(dir, { limit: 10 }))[0]?.id, "audit-auto-1");
    assert.equal((await store.listProjectEvents(dir, { limit: 10 }))[0]?.id, "event-auto-1");
    assert.equal((await store.listLlmPoolTokens()).length, 1);
    const stamp = JSON.parse(fs.readFileSync(path.join(ledger, ".pg-sync.json"), "utf-8"));
    assert.equal(stamp.tasksInserted, 1);
    assert.equal(stamp.auditEventsInserted, 1);
    assert.equal(stamp.projectEventsInserted, 1);
    assert.equal(stamp.poolTokensInserted, 1);

    await loadTestRuntime(dir, options);
    assert.equal((await store.listTasks(dir, 10)).length, 1, "重复启动不重复导入");
    assert.equal((await store.listLlmPoolTokens()).length, 1);
  } finally {
    await store.close();
  }
});

test("ledger auto-import: 再次回流不覆盖 PG 侧已修改的 schedule（启用态/间隔/目标主机）", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeLedgerState(dir, {
    schedules: [
      {
        id: "sched-keep-1",
        projectId: "legacy-project",
        name: "nightly-keep",
        featureKeys: ["login"],
        platforms: ["android"],
        baseline: "latest",
        everyMinutes: 30,
        enabled: true,
        lastFiredAt: null,
        lastNote: null,
        createdAt: "2026-11-01T00:00:00.000Z",
        createdBy: "cli"
      }
    ]
  });
  const store = await makePgStore();
  try {
    await loadTestRuntime(dir, { store });
    const created = (await store.listSchedules(dir))[0];
    assert.equal(created.enabled, true);
    assert.equal(created.targetHostId, null);

    await store.updateSchedule(dir, created.id, {
      enabled: false,
      everyMinutes: 120,
      targetHostId: "h-b"
    });

    writeUsage(dir, "usage-schedule-refresh");
    await loadTestRuntime(dir, { store });
    const after = (await store.listSchedules(dir))[0];
    assert.equal(after.enabled, false, "本地旧快照不能重新启用 PG 已停用的计划");
    assert.equal(after.everyMinutes, 120, "本地旧间隔不覆盖 PG 侧调整");
    assert.equal(after.targetHostId, "h-b", "本地缺目标主机时不清空 PG 绑定");
  } finally {
    await store.close();
  }
});

test("ledger auto-import: 回流阶段失败不写成功签名（下次启动会重试）", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeUsage(dir, "usage-partial-1");
  writeLedgerState(dir, {
    schedules: [
      {
        id: "sched-partial-1",
        name: "partial",
        featureKeys: ["login"],
        platforms: ["android"],
        baseline: "latest",
        everyMinutes: 30,
        enabled: true,
        createdAt: "2026-11-01T00:00:00.000Z"
      }
    ]
  });
  const base = await makePgStore();
  await base.pool.query("DROP TABLE schedules");
  try {
    await loadTestRuntime(dir, { store: base });
    assert.equal(
      fs.existsSync(path.join(dir, ".artemis", "ledger", ".pg-sync.json")),
      false,
      "有阶段失败时不写成功签名"
    );
    assert.equal((await base.listUsageEvents(dir)).length, 1, "其它阶段已写入的数据保留");
  } finally {
    await base.close();
  }
});

test("ledger auto-import: 签名未变化时直接跳过（不重复扫描/导入）", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeUsage(dir, "usage-stamp-1");
  const store = await makePgStore();
  const env = {
    ...process.env,
    AOS_LEDGER_AUTO_IMPORT: "1",
    AOS_LLM_POOL_FILE: path.join(dir, "missing-pool.json"),
    AOS_LLM_USAGE_FILE: path.join(dir, "missing-usage.jsonl")
  };
  try {
    await store.upsertProject({ rootPath: dir, name: "stamp" });
    const runtime = { store, project: { rootDir: dir } };
    const first = await autoImportLocalLedger(runtime, { env });
    assert.equal(first.status, "imported");
    const second = await autoImportLocalLedger(runtime, { env });
    assert.equal(second.status, "skipped");
    assert.equal(second.reason, "up-to-date");
  } finally {
    await store.close();
  }
});
