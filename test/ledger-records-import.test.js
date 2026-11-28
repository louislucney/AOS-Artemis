import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { newDb } from "pg-mem";

import { PostgresStore } from "../dist/db/postgres.js";
import { migrateLegacyLedger, readLegacyLedger } from "../dist/ledger/migrate.js";
import { makeTempDir } from "./helpers.js";

async function makePgStore() {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const store = new PostgresStore(new Pool());
  await store.init();
  return store;
}

const ROOT = "/tmp/legacy-records-project";
const SHA = "a".repeat(64);

function makeLegacyProject() {
  const dir = makeTempDir("aos-ledger-records-");
  const ledger = path.join(dir, ".artemis", "ledger");
  fs.mkdirSync(ledger, { recursive: true });
  const state = {
    webAssets: [
      {
        id: "asset-local",
        projectId: "legacy-project",
        rootPath: dir,
        kind: "excel",
        version: 1,
        filename: "cases.xlsx",
        sha256: SHA,
        size: 10,
        storagePath: path.join(dir, ".artemis", "web", "assets", "excel", `${SHA}.xlsx`),
        uploadedBy: "panel",
        createdAt: "2026-10-01T00:00:00.000Z",
        archivedAt: null,
        metadata: {}
      }
    ],
    tasks: [
      {
        id: "task-legacy",
        projectId: "legacy-project",
        traceId: "trace-legacy",
        caseId: "case-legacy",
        model: "deepseek-flash",
        profile: "default",
        status: "completed",
        taskDesc: "打开首页",
        submittedAt: "2026-10-01T00:01:00.000Z",
        finishedAt: "2026-10-01T00:02:00.000Z"
      }
    ],
    regressionTasks: [
      {
        id: "regression-legacy",
        projectId: "legacy-project",
        createdAt: "2026-10-01T00:00:00.000Z",
        createdBy: "cli",
        refs: [{ caseSetId: "set-legacy", featureKey: "f-legacy" }],
        platforms: ["android"],
        baseline: "latest",
        status: "pending",
        claimedBy: null,
        claimedAt: null,
        attempts: 0,
        runIds: [],
        targetHostId: "host-legacy",
        createdHostId: "host-legacy",
        priority: 42,
        executionMode: "llm",
        deviceSerial: "emulator-live"
      }
    ],
    webProjects: [
      {
        id: "web-project-legacy",
        projectId: "legacy-project",
        rootPath: dir,
        name: "示例项目",
        normalizedName: `示例项目-${path.basename(dir)}`,
        platforms: ["android"],
        appPackage: "com.example.app",
        customerName: "客户",
        owner: "louis",
        status: "active",
        createdAt: "2026-10-01T00:00:00.000Z"
      }
    ],
    hosts: [
      {
        id: "host-legacy",
        hardwareId: "HW-1",
        hostname: "legacy-host",
        username: "louis",
        osPlatform: "darwin",
        osVersion: "27.0",
        arch: "arm64",
        identitySource: "file",
        kind: "mac",
        capabilities: ["ios"],
        env: {},
        envAt: null,
        ipPrimary: "192.168.1.10",
        label: "构建机",
        owner: "louis",
        expectedOs: "darwin",
        expectedHostname: "legacy-host",
        registeredAt: "2026-09-01T00:00:00.000Z",
        registeredBy: "panel",
        clientSeenAt: "2026-10-01T00:00:00.000Z",
        runnerSeenAt: null,
        lastSeenAt: "2026-10-01T00:00:00.000Z",
        queuePaused: false,
        queuePausedAt: null,
        queuePausedBy: null,
        firstSeenAt: "2026-09-01T00:00:00.000Z",
        createdAt: "2026-09-01T00:00:00.000Z"
      }
    ],
    hostAddresses: [
      {
        hostId: "host-legacy",
        source: "self",
        iface: "en0",
        family: "ipv4",
        address: "192.168.1.10",
        firstSeenAt: "2026-09-01T00:00:00.000Z",
        lastSeenAt: "2026-10-01T00:00:00.000Z"
      }
    ],
    hostSessions: [
      {
        id: "session-legacy",
        hostId: "host-legacy",
        projectId: "legacy-project",
        rootPath: dir,
        username: "louis",
        client: "opencode",
        clientVersion: "2.0.0",
        pid: 1234,
        startedAt: "2026-10-01T00:00:00.000Z",
        lastSeenAt: "2026-10-01T00:05:00.000Z",
        endedAt: null
      }
    ],
    deviceLeases: [
      {
        hostId: "host-legacy",
        serial: "emulator-expired",
        taskId: "task-expired",
        projectId: "legacy-project",
        acquiredAt: "2026-10-01T00:00:00.000Z",
        renewAt: "2026-10-01T00:00:30.000Z",
        expiresAt: "2026-10-01T00:01:00.000Z"
      },
      {
        hostId: "host-legacy",
        serial: "emulator-live",
        taskId: "task-live",
        projectId: "legacy-project",
        acquiredAt: "2030-01-01T00:00:00.000Z",
        renewAt: "2030-01-01T00:00:30.000Z",
        expiresAt: "2030-01-01T00:01:00.000Z"
      }
    ],
    excelMappings: [
      {
        id: "mapping-legacy",
        rootPath: dir,
        assetId: "asset-local",
        sheetName: "用例",
        headerFingerprint: "fp-1",
        columnMap: { caseId: "用例编号", expected: "预期结果" },
        createdBy: "panel",
        createdAt: "2026-10-01T00:00:00.000Z"
      }
    ],
    excelWritebacks: [
      {
        id: "writeback-legacy",
        projectId: "legacy-project",
        rootPath: dir,
        assetId: "asset-local",
        sheetName: "用例",
        jobId: "job-1",
        caseId: "case-legacy",
        columnKey: "executionResult",
        cellRef: "用例!F2",
        value: "通过",
        actor: "runner",
        writtenAt: "2026-10-01T00:03:00.000Z",
        status: "confirmed"
      }
    ],
    llms: [
      {
        rootPath: dir,
        entries: [
          {
            id: "llm-legacy",
            projectId: "legacy-project",
            name: "legacy-model",
            provider: "custom",
            baseUrl: "https://example.invalid",
            model: "model-x",
            apiKey: null,
            isActive: true,
            createdAt: "2026-10-01T00:00:00.000Z",
            updatedAt: "2026-10-01T00:00:00.000Z",
            poolTokenId: null,
            poolMode: "pinned",
            poolModel: null
          }
        ]
      }
    ]
  };
  fs.writeFileSync(path.join(ledger, "state.json"), JSON.stringify({ v: 1, state }, null, 2));
  fs.writeFileSync(
    path.join(ledger, "audit.jsonl"),
    `${JSON.stringify({
      id: "audit-legacy",
      rootPath: dir,
      at: "2026-10-01T00:04:00.000Z",
      domain: "suite",
      action: "run",
      result: "ok",
      summary: "历史审计",
      refs: { runId: "run-1" },
      actor: "runner",
      actorHostId: "host-legacy",
      channel: "runner"
    })}\n`
  );
  fs.writeFileSync(
    path.join(ledger, "events.jsonl"),
    `${JSON.stringify({
      seq: 7,
      id: "event-legacy",
      projectId: "legacy-project",
      hostId: "host-legacy",
      eventId: "evt-1",
      type: "run",
      source: "runner",
      runId: "run-1",
      caseId: null,
      step: null,
      status: "ok",
      at: "2026-10-01T00:05:00.000Z",
      receivedAt: "2026-10-01T00:05:01.000Z",
      payload: { ok: true },
      payloadSha256: "hash",
      payloadBytes: 11,
      consumedAt: null
    })}\n`
  );
  return dir;
}

test("ledger migrate: 读取剩余类型的本地台账快照", () => {
  const dir = makeLegacyProject();
  const snapshot = readLegacyLedger(dir);
  assert.equal(snapshot.tasks.length, 1);
  assert.equal(snapshot.auditEvents.length, 1);
  assert.equal(snapshot.projectEvents.length, 1);
  assert.equal(snapshot.webProjects.length, 1);
  assert.equal(snapshot.hosts.length, 1);
  assert.equal(snapshot.hostAddresses.length, 1);
  assert.equal(snapshot.hostSessions.length, 1);
  assert.equal(snapshot.deviceLeases.length, 2);
  assert.equal(snapshot.excelMappings.length, 1);
  assert.equal(snapshot.excelWritebacks.length, 1);
  assert.equal(snapshot.llms.length, 1);
});

test("ledger migrate: task_stats/审计/事件/web_projects/hosts/excel/LLM 幂等回流", async () => {
  const dir = makeLegacyProject();
  const store = await makePgStore();
  try {
    await store.upsertProject({ rootPath: dir, name: "demo" });
    const pgAssetFile = path.join(dir, "pg-asset.json");
    fs.writeFileSync(pgAssetFile, "{}");
    const pgAsset = await store.createWebAsset({
      rootPath: dir,
      kind: "excel",
      filename: "cases.xlsx",
      sha256: SHA,
      size: 2,
      storagePath: pgAssetFile
    });

    const dry = await migrateLegacyLedger(store, dir, { dryRun: true });
    assert.equal(dry.ok, true);
    assert.deepEqual(dry.counts?.tasks, { found: 1, existing: 0, inserted: 0 });
    assert.equal((await store.listTasks(dir, 10)).length, 0);

    const first = await migrateLegacyLedger(store, dir, { dryRun: false });
    assert.equal(first.ok, true);
    assert.deepEqual(first.counts?.regressionTasks, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.tasks, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.auditEvents, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.projectEvents, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.webProjects, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.hosts, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.hostAddresses, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.hostSessions, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.deviceLeases, { found: 2, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.excelMappings, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.excelWritebacks, { found: 1, existing: 0, inserted: 1 });
    assert.deepEqual(first.counts?.llms, { found: 1, existing: 0, inserted: 1 });

    const tasks = await store.listTasks(dir, 10);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, "task-legacy");
    assert.equal(tasks[0].submittedAt, "2026-10-01T00:01:00.000Z");

    const regression = await store.getRegressionTask(dir, "regression-legacy");
    assert.equal(regression?.targetHostId, "host-legacy");
    assert.equal(regression?.createdHostId, "host-legacy");
    assert.equal(regression?.priority, 42);
    assert.equal(regression?.executionMode, "llm");
    assert.equal(regression?.deviceSerial, "emulator-live");
    assert.deepEqual(regression?.refs, [{ caseSetId: "set-legacy", featureKey: "f-legacy" }]);

    const audit = await store.listAudit(dir, { limit: 10 });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].id, "audit-legacy");
    assert.equal(audit[0].refs.runId, "run-1");

    const events = await store.listProjectEvents(dir, { limit: 10, includePayload: true });
    assert.equal(events.length, 1);
    assert.equal(events[0].id, "event-legacy");
    assert.equal(typeof events[0].seq, "number");
    assert.deepEqual(events[0].payload, { ok: true });

    const webProject = await store.getWebProject(dir);
    assert.equal(webProject?.id, "web-project-legacy");
    assert.deepEqual(webProject?.platforms, ["android"]);
    assert.equal(webProject?.appPackage, "com.example.app");

    const host = await store.getHost("host-legacy");
    assert.equal(host?.label, "构建机");
    assert.equal(host?.expectedHostname, "legacy-host");
    const addresses = await store.listHostAddresses("host-legacy");
    assert.equal(addresses.length, 1);
    const sessions = await store.listHostSessions("host-legacy");
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].id, "session-legacy");

    const leases = await store.listDeviceLeases({ hostId: "host-legacy" });
    assert.deepEqual(
      leases.map((lease) => lease.serial),
      ["emulator-live"],
      "过期租约不回流，避免新库误判设备占用"
    );

    const mappings = await store.listExcelMappings(dir);
    assert.equal(mappings.length, 1);
    assert.equal(mappings[0].id, "mapping-legacy");
    assert.equal(mappings[0].assetId, pgAsset.id, "Excel 资产引用映射到 PG 既有资产 id");
    const lastWriteback = await store.lastExcelWriteback(dir, pgAsset.id, "用例!F2");
    assert.equal(lastWriteback?.id, "writeback-legacy");
    assert.equal(lastWriteback?.value, "通过");

    const llms = await store.listLlms(dir);
    assert.equal(llms.length, 1);
    assert.equal(llms[0].id, "llm-legacy");
    assert.equal(llms[0].apiKey, null);

    const second = await migrateLegacyLedger(store, dir, { dryRun: false });
    assert.deepEqual(second.counts?.regressionTasks, { found: 1, existing: 1, inserted: 0 });
    assert.deepEqual(second.counts?.tasks, { found: 1, existing: 1, inserted: 0 });
    assert.deepEqual(second.counts?.auditEvents, { found: 1, existing: 1, inserted: 0 });
    assert.deepEqual(second.counts?.projectEvents, { found: 1, existing: 1, inserted: 0 });
    assert.deepEqual(second.counts?.excelMappings, { found: 1, existing: 1, inserted: 0 });
    assert.deepEqual(second.counts?.hosts, { found: 1, existing: 1, inserted: 0 });
  } finally {
    await store.close();
  }
});

test("ledger migrate: 本地 LLM 条目中的 key 不写入 PG", async () => {
  const dir = makeLegacyProject();
  const stateFile = path.join(dir, ".artemis", "ledger", "state.json");
  const state = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  state.state.llms[0].entries[0].apiKey = "sk-should-not-be-imported";
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const store = await makePgStore();
  try {
    await store.upsertProject({ rootPath: dir, name: "demo" });
    const result = await migrateLegacyLedger(store, dir, { dryRun: false });
    assert.equal(result.ok, true);
    const llms = await store.listLlms(dir);
    assert.equal(llms[0].apiKey, null);
  } finally {
    await store.close();
  }
});
