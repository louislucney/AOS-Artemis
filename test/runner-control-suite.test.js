import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import {
  adbInstallAndroidApk,
  androidInstalledApkMatches,
  materializeTaskApp,
  runSuiteCommand
} from "../dist/suite-command.js";
import { fireDueSchedules } from "../dist/runner/schedules.js";
import { createAosHttpServer } from "../dist/http-server.js";
import { buildRemoteSuiteRuntime } from "../dist/cli-runtime.js";
import { SuiteStoreClient } from "../dist/runner/control/suite-client.js";
import { rewriteDeepSeekStructuredOutput } from "../dist/runner/control/llm-proxy.js";
import { createHybridSuiteStore } from "../dist/runner/control/suite-store.js";
import { SuiteControlService } from "../dist/runner/control/suite-service.js";
import {
  buildTaskExecutionPlan,
  readTaskExecutionPlan,
  writeTaskExecutionPlan
} from "../dist/figma/task-execution-plan.js";
import { readSystemDialogs } from "../dist/figma/system-dialog-store.js";
import { DataLeaseError } from "../dist/figma/data-lease.js";
import { storeWebAsset } from "../dist/web/assets.js";
import { baseConfig, makeTempProject } from "./helpers.js";

const HOST = "suite-control-host";
const TOKEN = "suite-control-token-0123456789abcdef";

function tools() {
  return {
    adb: true,
    idb: false,
    simctl: false,
    ideviceId: false,
    appium: false,
    maestro: false,
    devicectl: false
  };
}

async function makeWorkspace() {
  return await fs.promises.mkdtemp(path.join(os.tmpdir(), "aos-suite-control-"));
}

function withEnv(key, value, fn) {
  const previous = process.env[key];
  process.env[key] = value;
  return fn().finally(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
}

async function makeCentral(rootPathOverride = null) {
  const store = new MemoryStore();
  const rootPath = rootPathOverride ?? (await makeWorkspace());
  const project = await store.upsertProject({ rootPath, name: path.basename(rootPath), hostId: HOST });
  const task = await store.createRegressionTask({
    rootPath,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: HOST
  });
  return { store, rootPath, project, task };
}

async function runRecord(rootPath, taskId) {
  return {
    rootPath,
    run: {
      runId: "run-suite-1",
      trigger: "task",
      regressionTaskId: taskId,
      caseSetId: null,
      featureKey: "login",
      featureName: "登录",
      platform: "android",
      device: "pixel-1",
      appVersion: "1.0.0",
      runner: "suite-control",
      status: "completed",
      startedAt: "2026-11-02T00:00:00.000Z",
      finishedAt: "2026-11-02T00:01:00.000Z",
      total: 1,
      passed: 1,
      failed: 0,
      flaky: 0,
      quarantined: 0,
      failureDomains: {},
      gateResult: "pass",
      exitCode: 0,
      manifestPath: null,
      comparison: null,
      apiReview: null
    },
    cases: [
      {
        caseId: "case-1",
        name: "Case 1",
        featureKey: "login",
        platform: "android",
        status: "passed",
        traceId: "trace-1",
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
        jiraIssueKey: null
      }
    ]
  };
}

test("suite control: task bundle carries the dispatch plan", async () => {
  const rootPath = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  await store.upsertProject({ rootPath, name: "plan", hostId: HOST });
  const task = await store.createRegressionTask({
    rootPath,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: HOST
  });
  writeTaskExecutionPlan(
    rootPath,
    buildTaskExecutionPlan({
      taskId: task.id,
      hostId: HOST,
      platforms: task.platforms,
      env: {},
      createdAt: "2026-11-16T00:00:00.000Z"
    })
  );
  const service = new SuiteControlService(store, HOST);
  const bundle = await service.getTaskBundle({ rootPath, taskId: task.id });
  assert.equal(bundle?.taskPlan?.taskId, task.id);
  assert.deepEqual(bundle?.taskPlan?.platforms, ["android"]);
});

test("suite control: 主机级跨项目领取/任务包/结果回写按任务所属项目", async () => {
  const rootA = makeTempProject({ config: baseConfig() });
  const rootB = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  await store.upsertHost({ id: HOST, hostname: "WIN-01", kind: "pc", osPlatform: "win32", capabilities: ["android"] });
  await store.upsertProject({ rootPath: rootA, name: "a", hostId: "other-host" });
  const projectB = await store.upsertProject({ rootPath: rootB, name: "b", hostId: "other-host" });
  const task = await store.createRegressionTask({
    rootPath: rootB,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: HOST
  });
  const service = new SuiteControlService(
    store,
    HOST,
    {
      ...process.env,
      AOS_RUNNER_DEFAULT_PROJECT: rootA
    },
    "inst-cross"
  );
  const claimed = await service.claimTask({
    input: {
      rootPath: rootA,
      runnerId: "runner-cross",
      platforms: ["android"],
      capabilities: ["android"],
      instanceId: "inst-cross",
      hostId: HOST
    }
  });
  assert.equal(claimed?.id, task.id, "从其它项目领取定向到本主机的任务");
  assert.equal(claimed?.claimedHostId, HOST);
  const bundle = await service.getTaskBundle({ rootPath: rootA, taskId: task.id });
  assert.equal(bundle?.task?.id, task.id);
  assert.equal(bundle?.project?.id, projectB.id, "任务包取任务所属项目");
  await service.beginTask({
    input: {
      rootPath: rootA,
      taskId: task.id,
      runnerId: "runner-cross",
      instanceId: "inst-cross"
    }
  });
  assert.equal((await store.getRegressionTask(rootB, task.id))?.status, "running");
  const record = await runRecord(rootA, task.id);
  await service.recordRun({ input: record });
  assert.equal((await store.listSuiteRuns(rootB)).length, 1, "结果写回任务所属项目");
  assert.equal((await store.listSuiteRuns(rootA)).length, 0);
  const baseline = await service.getTaskBaseline({
    taskId: task.id,
    caseSetId: null,
    featureKey: "login",
    platform: "android"
  });
  assert.equal(baseline.length, 1, "跨项目基线按任务所属项目取最近运行");
  assert.equal(baseline[0].caseId, "case-1");
  await service.recordAuditForTask({
    taskId: task.id,
    input: {
      domain: "suite",
      action: "cross.audit",
      result: "ok",
      summary: "跨项目审计"
    }
  });
  assert.ok(
    (await store.listAudit(rootB)).some((entry) => entry.action === "cross.audit"),
    "审计写到任务所属项目"
  );
});

test("suite control: baseline/audit 通过 HTTP 资源按任务所属项目", async () => {
  const central = await makeCentral();
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, async () => {
    const handle = await createAosHttpServer({
      port: 0,
      host: "127.0.0.1",
      workspaceRoot,
      store: central.store
    });
    try {
      const record = await runRecord(central.rootPath, central.task.id);
      await central.store.recordSuiteRun({
        rootPath: central.rootPath,
        createdAt: record.run.finishedAt,
        run: record.run,
        cases: record.cases
      });
      const baseUrl = `http://127.0.0.1:${handle.port}`;
      const client = new SuiteStoreClient({
        baseUrl,
        token: TOKEN,
        hostId: HOST,
        instanceId: "suite-instance-baseline"
      });
      const baseline = await client.getTaskBaseline({
        taskId: central.task.id,
        caseSetId: null,
        featureKey: "login",
        platform: "android"
      });
      assert.equal(baseline?.length, 1);
      assert.equal(baseline?.[0]?.caseId, "case-1");
      await client.recordAuditForTask({
        rootPath: central.rootPath,
        taskId: central.task.id,
        input: {
          domain: "suite",
          action: "http.audit",
          result: "ok",
          summary: "HTTP 审计"
        }
      });
      assert.ok(
        (await central.store.listAudit(central.rootPath)).some(
          (entry) => entry.action === "http.audit"
        )
      );
    } finally {
      await handle.close();
    }
  });
});

test("suite control: 跨项目任务取消与失联回收按任务所属项目解析", async () => {
  const rootA = makeTempProject({ config: baseConfig() });
  const rootB = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  await store.upsertHost({ id: HOST, hostname: "WIN-01", kind: "pc", osPlatform: "win32", capabilities: ["android"] });
  await store.upsertProject({ rootPath: rootA, name: "a", hostId: "other-host" });
  await store.upsertProject({ rootPath: rootB, name: "b", hostId: "other-host" });
  const service = new SuiteControlService(
    store,
    HOST,
    { ...process.env, AOS_RUNNER_DEFAULT_PROJECT: rootA },
    "inst-cross"
  );

  const running = await store.createRegressionTask({
    rootPath: rootB,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: HOST
  });
  await store.claimRegressionTask({
    rootPath: rootB,
    runnerId: "runner-cross",
    platforms: ["android"],
    capabilities: ["android"],
    hostId: HOST,
    instanceId: "inst-cross"
  });
  await store.beginExecution({
    rootPath: rootB,
    taskId: running.id,
    runnerId: "runner-cross",
    instanceId: "inst-cross"
  });
  const cancelled = await service.cancelTask({
    input: {
      rootPath: rootA,
      taskId: running.id,
      source: "panel",
      actor: "tester",
      actorHostId: HOST
    }
  });
  assert.equal(cancelled?.status, "stopping", "跨项目取消按任务所属项目写入");

  const stale = await store.createRegressionTask({
    rootPath: rootB,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: HOST
  });
  await store.claimRegressionTask({
    rootPath: rootB,
    runnerId: "ghost-cross",
    platforms: ["android"],
    capabilities: ["android"],
    hostId: HOST,
    instanceId: "inst-ghost"
  });
  const staleRecord = store.regressionTasks.find((entry) => entry.id === stale.id);
  staleRecord.claimedAt = new Date(Date.now() - 20 * 60_000).toISOString();
  const released = await service.releaseStale({
    input: {
      rootPath: rootA,
      offlineBefore: new Date(Date.now() + 60_000).toISOString(),
      claimedBefore: new Date(Date.now() + 60_000).toISOString()
    }
  });
  assert.equal(released, 1, "从本机项目也能回收其它项目的失联领取（中心时钟/主机边界）");
  assert.equal((await store.getRegressionTask(rootB, stale.id))?.status, "pending");
});

test("suite control: 跨项目在线 runner 的领取不会被误回收", async () => {
  const rootA = makeTempProject({ config: baseConfig() });
  const rootB = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  await store.upsertHost({ id: HOST, hostname: "WIN-01", kind: "pc", osPlatform: "win32", capabilities: ["android"] });
  await store.upsertProject({ rootPath: rootA, name: "a", hostId: "other-host" });
  await store.upsertProject({ rootPath: rootB, name: "b", hostId: "other-host" });
  const runner = await store.upsertRunner({
    rootPath: rootA,
    name: "runner-online",
    hostname: "WIN-01",
    platforms: ["android"],
    devices: [],
    tools: tools(),
    hostId: HOST,
    instanceId: "inst-online"
  });
  const task = await store.createRegressionTask({
    rootPath: rootB,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: HOST
  });
  await store.claimRegressionTask({
    rootPath: rootB,
    runnerId: runner.id,
    platforms: ["android"],
    capabilities: ["android"],
    hostId: HOST,
    instanceId: "inst-online"
  });
  const service = new SuiteControlService(
    store,
    HOST,
    { ...process.env, AOS_RUNNER_DEFAULT_PROJECT: rootA },
    "inst-online"
  );
  const released = await service.releaseStale({
    input: {
      rootPath: rootA,
      offlineBefore: new Date(Date.now() - 60_000).toISOString(),
      claimedBefore: new Date(Date.now() + 60_000).toISOString()
    }
  });
  assert.equal(released, 0);
  assert.equal((await store.getRegressionTask(rootB, task.id))?.status, "claimed");
});

test("suite control: createTask writes a dispatch plan for the new task", async () => {
  const rootPath = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  await store.upsertProject({ rootPath, name: "plan", hostId: HOST });
  const service = new SuiteControlService(store, HOST);
  const task = await service.createTask({
    input: {
      rootPath,
      refs: [],
      platforms: ["android"],
      baseline: "latest",
      targetHostId: HOST
    }
  });
  const plan = readTaskExecutionPlan(rootPath, task.id);
  assert.equal(plan?.taskId, task.id);
  assert.deepEqual(plan?.platforms, ["android"]);
});

test("suite control: hybrid store 通过 HTTP 资源读写任务/case set/run/租约", async () => {
  const central = await makeCentral();
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, async () => {
    const handle = await createAosHttpServer({
      port: 0,
      host: "127.0.0.1",
      workspaceRoot,
      store: central.store
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      const local = new MemoryStore();
      await local.upsertProject({ rootPath: central.rootPath, name: path.basename(central.rootPath), hostId: HOST });
      const client = new SuiteStoreClient({ baseUrl, token: TOKEN, hostId: HOST, instanceId: "suite-instance-1" });
      const hybrid = createHybridSuiteStore(local, client);

      assert.equal((await hybrid.getRegressionTask(central.rootPath, central.task.id)).id, central.task.id);
      const bundle = await hybrid.getTaskBundle?.(central.rootPath, central.task.id);
      assert.equal(bundle?.task.id, central.task.id);
      assert.equal(bundle?.project?.id, central.project.id);
      assert.deepEqual(await hybrid.listCaseSets(central.rootPath), []);
      assert.deepEqual(await hybrid.listSuiteRuns(central.rootPath), []);
      await hybrid.recordSystemDialog?.({
        rootPath: central.rootPath,
        taskId: central.task.id,
        dialog: {
          platform: "android",
          status: "dialog",
          title: "Update",
          message: null,
          buttons: ["OK"],
          at: "2026-11-16T00:00:00.000Z"
        }
      });
      assert.equal(readSystemDialogs(central.rootPath, central.task.id)[0]?.title, "Update");

      const lease = await hybrid.allocateDataLease?.({
        rootPath: central.rootPath,
        taskId: central.task.id,
        resource: "phone",
        value: "1000000",
        cooldownMs: 0
      });
      assert.equal(lease?.value, "1000000");
      assert.equal(lease?.taskId, central.task.id);
      await assert.rejects(
        () =>
          hybrid.allocateDataLease?.({
            rootPath: central.rootPath,
            taskId: central.task.id,
            resource: "phone",
            value: "1000000",
            cooldownMs: 0
          }),
        (error) => error instanceof DataLeaseError && error.code === "busy"
      );
      const releasedLease = await hybrid.releaseDataLease?.({
        rootPath: central.rootPath,
        taskId: central.task.id,
        leaseId: lease.id
      });
      assert.ok(releasedLease?.releasedAt);

      const runner = await hybrid.upsertRunner({
        rootPath: central.rootPath,
        name: "suite-control",
        hostname: "suite-control",
        platforms: ["android"],
        devices: [],
        tools: tools(),
        hostId: HOST,
        instanceId: "suite-instance-1"
      });
      assert.equal(runner.hostId, HOST);
      const leases = await hybrid.acquireDeviceLeases({
        hostId: HOST,
        taskId: central.task.id,
        projectId: central.project.id,
        serials: ["pixel-1"],
        ttlMs: 60_000
      });
      assert.equal(leases.ok, true);
      const claimed = await hybrid.claimRegressionTask({
        rootPath: central.rootPath,
        runnerId: runner.id,
        platforms: ["android"],
        hostId: HOST,
        instanceId: "suite-instance-1",
        capabilities: ["android"]
      });
      assert.equal(claimed.id, central.task.id);
      assert.equal(
        (await hybrid.beginExecution({
          rootPath: central.rootPath,
          taskId: claimed.id,
          runnerId: runner.id,
          instanceId: "suite-instance-1"
        })).status,
        "running"
      );

      const otherInstance = new SuiteStoreClient({
        baseUrl,
        token: TOKEN,
        hostId: HOST,
        instanceId: "other-instance"
      });
      await assert.rejects(
        () =>
          otherInstance.updateRegressionTask(central.rootPath, claimed.id, {
            lastProgressAt: new Date().toISOString()
          }),
        (error) =>
          error?.name === "SuiteStoreHttpError" &&
          error.status === 409 &&
          error.code === "instance-mismatch"
      );
      assert.equal(
        await hybrid.updateRegressionTask(central.rootPath, claimed.id, {
          status: "completed",
          expectStatuses: ["running"]
        }),
        true
      );
      const run = await hybrid.recordSuiteRun(await runRecord(central.rootPath, claimed.id));
      assert.ok(run.id);
      const runs = await hybrid.listSuiteRuns(central.rootPath, { limit: 5 });
      assert.equal(runs.length, 1);
      const tasks = await hybrid.listRegressionTasks(central.rootPath, 10);
      assert.ok(tasks.some((entry) => entry.id === claimed.id));
      const caseSet = await hybrid.recordCaseSet({
        rootPath: central.rootPath,
        source: "test",
        basename: "suite-control",
        createdAt: "2026-11-02T00:00:00.000Z",
        features: [
          {
            key: "login",
            name: "登录",
            caseCount: 1,
            screens: [],
            jsonPath: "/tmp/suite-control/login.json",
            mdPath: "/tmp/suite-control/login.md",
            xlsxPath: "/tmp/suite-control/login.xlsx"
          }
        ]
      });
      assert.ok(caseSet.id);
      assert.equal((await hybrid.listCaseSets(central.rootPath)).length, 1);
      assert.deepEqual(await hybrid.listRegisteredManifestPaths(central.rootPath), []);
      assert.equal(
        await hybrid.getSuiteRunByManifestPath(central.rootPath, "/tmp/missing.json"),
        null
      );
      assert.equal(
        await hybrid.updateCaseVerdict({
          rootPath: central.rootPath,
          runId: run.id,
          caseId: "case-1",
          verdict: "case-defect"
        }),
        true
      );
      assert.equal(
        await hybrid.setCaseIssueKey({
          rootPath: central.rootPath,
          runId: run.id,
          caseId: "case-1",
          jiraKey: "AOS-1"
        }),
        true
      );
      const earliest = await hybrid.getEarliestRegistrationCreatedAt(central.rootPath);
      assert.ok(earliest.runs);
      assert.ok(earliest.caseSets);
      assert.equal((await local.listCaseSets(central.rootPath)).length, 0);
      assert.equal(await hybrid.releaseDeviceLeases({ hostId: HOST, taskId: claimed.id }), 1);
    } finally {
      await handle.close();
    }
  });
});

test("suite control: 资源路由鉴权 / host / 未知路由", async () => {
  const central = await makeCentral();
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, async () => {
    const handle = await createAosHttpServer({
      port: 0,
      host: "127.0.0.1",
      workspaceRoot,
      store: central.store
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    const headers = {
      authorization: `Bearer ${TOKEN}`,
      "x-aos-host-id": HOST,
      "content-type": "application/json"
    };
    try {
      const unauthorized = await fetch(
        `${baseUrl}/panel/api/runners/suite/projects?rootPath=${encodeURIComponent(central.rootPath)}`,
        {
          method: "GET",
          headers: { ...headers, authorization: "Bearer wrong" }
        }
      );
      assert.equal(unauthorized.status, 401);
      const wrongHost = await fetch(
        `${baseUrl}/panel/api/runners/suite/projects?rootPath=${encodeURIComponent(central.rootPath)}`,
        {
          method: "GET",
          headers: { ...headers, "x-aos-host-id": "other-host" }
        }
      );
      assert.equal(wrongHost.status, 403);
      const unknown = await fetch(`${baseUrl}/panel/api/runners/suite/nope`, {
        method: "POST",
        headers,
        body: JSON.stringify({})
      });
      assert.equal(unknown.status, 404);
    } finally {
      await handle.close();
    }
  });
});

test("suite control: buildRemoteSuiteRuntime 使用本地文件台账 + HTTP 数据面", async () => {
  const projectDir = makeTempProject({ config: baseConfig() });
  const central = await makeCentral(projectDir);
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, async () => {
    const handle = await createAosHttpServer({
      port: 0,
      host: "127.0.0.1",
      workspaceRoot,
      store: central.store
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      const env = {
        AOS_HOST_ID: HOST,
        AOS_RUNNER_JOB_TOKEN: TOKEN,
        AOS_RUNNER_CONTROL_URL: baseUrl,
        MOBILE_TESTING_PANEL_BASE_URL: baseUrl,
        AOS_PROJECT_DIR: projectDir,
        AOS_CONFIG: ""
      };
      const built = await buildRemoteSuiteRuntime(projectDir, env);
      try {
        assert.equal(built.runtime.store.kind, "file");
        const task = await built.runtime.store.getRegressionTask(projectDir, central.task.id);
        assert.equal(task?.id, central.task.id);
        const reuse = { runtime: built.runtime, dispose: async () => {} };
        const listLogs = [];
        const listCode = await runSuiteCommand(
          ["task", "list", "--json", "--project", projectDir],
          {
            buildRuntime: async () => reuse,
            log: (line) => listLogs.push(line),
            errorLog: (line) => listLogs.push(line)
          }
        );
        assert.equal(listCode, 0, listLogs.join("\n"));
        assert.match(listLogs.join("\n"), new RegExp(central.task.id));

        const setsDir = path.join(projectDir, ".artemis", "design", "case-sets");
        fs.mkdirSync(setsDir, { recursive: true });
        fs.writeFileSync(
          path.join(setsDir, "20260101_000000_backfill.json"),
          JSON.stringify({
            features: [{ key: "login", name: "登录", screens: [] }],
            flows: [{ id: "case-1" }]
          })
        );
        const backfillLogs = [];
        const backfillCode = await runSuiteCommand(["backfill", "--json", "--project", projectDir], {
          buildRuntime: async () => reuse,
          log: (line) => backfillLogs.push(line),
          errorLog: (line) => backfillLogs.push(line)
        });
        assert.equal(backfillCode, 0, backfillLogs.join("\n"));
        const remoteSets = await central.store.listCaseSets(projectDir);
        assert.equal(remoteSets.length, 1);
        assert.equal(remoteSets[0].features[0].key, "login");
      } finally {
        await built.dispose();
      }
    } finally {
      await handle.close();
    }
  });
});


function probe(present = false) {
  return { present, version: present ? "1.0" : null, path: present ? "/bin/tool" : null };
}

function hostSnapshot() {
  return {
    identity: {
      id: HOST,
      hardwareId: null,
      hostname: "suite-control-host",
      username: "qa",
      osPlatform: "darwin",
      osVersion: "14.0",
      arch: "arm64",
      kind: "mac",
      identitySource: "env"
    },
    env: {
      collectedAt: new Date().toISOString(),
      node: process.version,
      aos: "test",
      cpu: { model: "test", count: 1 },
      memory: { totalBytes: 1024 },
      disk: { path: "/", freeBytes: null, totalBytes: null },
      tools: {
        adb: probe(true),
        xcodebuild: probe(),
        simctl: probe(),
        idb: probe(),
        ideviceId: probe(),
        idevicesyslog: probe(),
        appium: probe(),
        uv: probe()
      }
    },
    capabilities: ["android"],
    ipPrimary: null,
    addresses: []
  };
}

test("suite control: suite runner 仅凭 AOS_RUNNER_CONTROL_URL 领取并执行一轮", async () => {
  const projectDir = makeTempProject({ config: baseConfig() });
  const central = await makeCentral(projectDir);
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, async () => {
    const handle = await createAosHttpServer({
      port: 0,
      host: "127.0.0.1",
      workspaceRoot,
      store: central.store
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      const executed = [];
      const code = await runSuiteCommand(
        ["runner", "--project", projectDir, "--name", "suite-http", "--once", "--artifact-port", "0"],
        {
          env: {
            AOS_HOST_ID: HOST,
            AOS_RUNNER_JOB_TOKEN: TOKEN,
            AOS_RUNNER_CONTROL_URL: baseUrl,
            MOBILE_TESTING_PANEL_BASE_URL: baseUrl
          },
          runner: {
            executeSuite: async (argv) => {
              executed.push(argv);
              return 0;
            },
            collectInventory: async () => ({
              platforms: ["android"],
              devices: [
                {
                  serial: "pixel-1",
                  name: "",
                  model: "Pixel 7",
                  osVersion: "14",
                  platform: "android",
                  kind: "device",
                  state: "device"
                }
              ],
              tools: tools()
            }),
            collectHostSnapshot: async () => hostSnapshot(),
            sleep: async () => {}
          }
        }
      );
      assert.equal(code, 0);
      assert.equal(executed.length, 1);
      assert.ok(executed[0].includes("--task"));
      const stored = await central.store.getRegressionTask(projectDir, central.task.id);
      assert.equal(stored.status, "completed", "executeSuite 成功但未写终态时 runner 补写 completed");
    } finally {
      await handle.close();
    }
  });
});


test("suite control: buildRemoteSuiteRuntime 首次接入会登记 host/project（中心原无项目行）", async () => {
  const projectDir = makeTempProject({ config: baseConfig() });
  const central = new MemoryStore();
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, async () => {
    const handle = await createAosHttpServer({
      port: 0,
      host: "127.0.0.1",
      workspaceRoot,
      store: central
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      const env = {
        AOS_HOST_ID: HOST,
        AOS_RUNNER_JOB_TOKEN: TOKEN,
        AOS_RUNNER_CONTROL_URL: baseUrl,
        MOBILE_TESTING_PANEL_BASE_URL: baseUrl,
        AOS_PROJECT_DIR: projectDir,
        AOS_CONFIG: ""
      };
      const built = await buildRemoteSuiteRuntime(projectDir, env);
      try {
        const project = await central.getProjectByPath(projectDir);
        assert.ok(project);
        assert.equal(project.hostId, HOST);
        assert.ok(await central.getHost(HOST));
      } finally {
        await built.dispose();
      }
    } finally {
      await handle.close();
    }
  });
});


test("suite control: 定时回归窗口与审计通过 HTTP 资源", async () => {
  const central = await makeCentral();
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, async () => {
    const handle = await createAosHttpServer({
      port: 0,
      host: "127.0.0.1",
      workspaceRoot,
      store: central.store
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      await central.store.recordCaseSet({
        rootPath: central.rootPath,
        source: "figma",
        basename: "login",
        features: [
          {
            key: "login",
            name: "登录",
            caseCount: 1,
            screens: ["Home"],
            jsonPath: "/tmp/login.json",
            mdPath: "/tmp/login.md",
            xlsxPath: "/tmp/login.xlsx"
          }
        ]
      });
      await central.store.createSchedule({
        rootPath: central.rootPath,
        name: "nightly",
        featureKeys: ["login"],
        platforms: ["android"],
        baseline: "latest",
        everyMinutes: 1
      });
      const local = new MemoryStore();
      await local.upsertProject({ rootPath: central.rootPath, name: path.basename(central.rootPath), hostId: HOST });
      const client = new SuiteStoreClient({ baseUrl, token: TOKEN, hostId: HOST, instanceId: "suite-instance-1" });
      const hybrid = createHybridSuiteStore(local, client);
      const fired = await fireDueSchedules({ store: hybrid, rootPath: central.rootPath });
      assert.equal(fired, 1);
      const tasks = await central.store.listRegressionTasks(central.rootPath);
      assert.ok(tasks.some((task) => task.createdBy === "schedule:nightly"));
      const schedules = await hybrid.listSchedules(central.rootPath);
      assert.ok(schedules[0].lastFiredAt);
    } finally {
      await handle.close();
    }
  });
});

test("suite control: /llm 用中心默认项目返回代理，runner 不需要项目路径", async () => {
  const projectDir = makeTempProject({ config: baseConfig() });
  const central = await makeCentral(projectDir);
  await central.store.upsertLlm(central.rootPath, {
    name: "center-deepseek",
    provider: "custom",
    model: "deepseek-flash",
    baseUrl: "https://api.deepseek.com/v1",
    apiKey: "sk-center-test",
    makeActive: true
  });
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, () =>
    withEnv("AOS_RUNNER_DEFAULT_PROJECT", central.rootPath, async () => {
      const handle = await createAosHttpServer({
        port: 0,
        host: "127.0.0.1",
        workspaceRoot,
        store: central.store
      });
      const baseUrl = `http://127.0.0.1:${handle.port}`;
      const headers = { authorization: `Bearer ${TOKEN}`, "x-aos-host-id": HOST };
      try {
        const response = await fetch(`${baseUrl}/panel/api/runners/suite/llm`, { headers });
        assert.equal(response.status, 200);
        const payload = await response.json();
        assert.equal(payload.ok, true);
        assert.equal(payload.value.found, true);
        assert.equal(payload.value.entry.model, "deepseek-flash");
        assert.equal(payload.value.entry.apiKey, null, "真实 key 不下发给 runner");
        assert.match(payload.value.entry.baseUrl, /\/panel\/api\/runners\/suite\/llm\/proxy\//);
        assert.equal(JSON.stringify(payload).includes("sk-center-test"), false);

        const env = {
          AOS_HOST_ID: HOST,
          AOS_RUNNER_JOB_TOKEN: TOKEN,
          AOS_RUNNER_CONTROL_URL: baseUrl,
          MOBILE_TESTING_PANEL_BASE_URL: baseUrl,
          AOS_PROJECT_DIR: projectDir,
          AOS_CONFIG: "",
          AOS_LLM_FROM_CENTER: "1"
        };
        const built = await buildRemoteSuiteRuntime(projectDir, env);
        try {
          const active = await built.runtime.activeEntry();
          assert.equal(active?.name, "center:center-deepseek");
          assert.equal(active?.model, "deepseek-flash");
          assert.match(active?.baseUrl ?? "", /\/panel\/api\/runners\/suite\/llm\/proxy\//);
          assert.equal(active?.apiKey, TOKEN, "runner 用 runner token 调中心代理");
          const entries = await built.runtime.entries();
          assert.ok(entries.some((entry) => entry.name === "center:center-deepseek"));
        } finally {
          await built.dispose();
        }
      } finally {
        await handle.close();
      }
    })
  );
});

test("rewriteDeepSeekStructuredOutput: json_schema -> json_object + schema prompt", () => {
  const body = {
    model: "deepseek-flash",
    messages: [{ role: "user", content: "hi" }],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "x",
        schema: { type: "object", properties: { ok: { type: "boolean" } } }
      }
    }
  };
  const result = rewriteDeepSeekStructuredOutput(body, {
    model: "deepseek-flash",
    baseUrl: "https://api.deepseek.com/v1"
  });
  assert.equal(result.rewritten, true);
  const out = result.body;
  assert.deepEqual(out.response_format, { type: "json_object" });
  assert.match(out.messages[0].content, /JSON schema/);
  assert.match(out.messages[0].content, /"ok"/);
  const other = rewriteDeepSeekStructuredOutput(body, {
    model: "gpt-4o",
    baseUrl: "https://api.openai.com/v1"
  });
  assert.equal(other.rewritten, false);
});

test("suite control: LLM 代理转发到中心 provider，runner 不接触真实 key", async () => {
  const projectDir = makeTempProject({ config: baseConfig() });
  const central = await makeCentral(projectDir);
  const providerRequests = [];
  const provider = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      providerRequests.push({
        url: req.url,
        authorization: req.headers.authorization,
        body
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-test", choices: [] }));
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const providerPort = provider.address().port;
  await central.store.upsertLlm(central.rootPath, {
    name: "center-deepseek",
    provider: "custom",
    model: "deepseek-flash",
    baseUrl: `http://127.0.0.1:${providerPort}/v1`,
    apiKey: "sk-upstream",
    makeActive: true
  });
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, async () => {
    const handle = await createAosHttpServer({
      port: 0,
      host: "127.0.0.1",
      workspaceRoot,
      store: central.store
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      const proxyUrl = `${baseUrl}/panel/api/runners/suite/llm/proxy/${Buffer.from(
        central.rootPath,
        "utf8"
      ).toString("base64url")}/chat/completions`;
      const response = await fetch(proxyUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "x-aos-host-id": HOST,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: "deepseek-flash",
          messages: [{ role: "user", content: "hi" }]
        })
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).id, "chatcmpl-test");
      assert.equal(providerRequests.length, 1);
      assert.equal(providerRequests[0].url, "/v1/chat/completions");
      assert.equal(providerRequests[0].authorization, "Bearer sk-upstream");

      const schemaResponse = await fetch(proxyUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "x-aos-host-id": HOST,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: "deepseek-flash",
          messages: [{ role: "user", content: "return a value" }],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "result",
              schema: { type: "object", properties: { ok: { type: "boolean" } } }
            }
          }
        })
      });
      assert.equal(schemaResponse.status, 200);
      const forwarded = JSON.parse(providerRequests[1].body);
      assert.deepEqual(forwarded.response_format, { type: "json_object" });
      assert.match(forwarded.messages[0].content, /JSON schema/);
    } finally {
      await handle.close();
      await new Promise((resolve) => provider.close(resolve));
    }
  });
});

test("suite control: LLM 代理原样转发上游错误（429）", async () => {
  const projectDir = makeTempProject({ config: baseConfig() });
  const central = await makeCentral(projectDir);
  const provider = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(429, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "rate limited" } }));
    });
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const providerPort = provider.address().port;
  await central.store.upsertLlm(central.rootPath, {
    name: "center-deepseek",
    provider: "custom",
    model: "deepseek-flash",
    baseUrl: `http://127.0.0.1:${providerPort}/v1`,
    apiKey: "sk-upstream",
    makeActive: true
  });
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, async () => {
    const handle = await createAosHttpServer({
      port: 0,
      host: "127.0.0.1",
      workspaceRoot,
      store: central.store
    });
    const baseUrl = `http://127.0.0.1:${handle.port}`;
    try {
      const proxyUrl = `${baseUrl}/panel/api/runners/suite/llm/proxy/${Buffer.from(
        central.rootPath,
        "utf8"
      ).toString("base64url")}/chat/completions`;
      const response = await fetch(proxyUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "x-aos-host-id": HOST,
          "content-type": "application/json"
        },
        body: JSON.stringify({
          model: "deepseek-flash",
          messages: [{ role: "user", content: "hi" }]
        })
      });
      assert.equal(response.status, 429);
      assert.deepEqual((await response.json()).error.message, "rate limited");
    } finally {
      await handle.close();
      await new Promise((resolve) => provider.close(resolve));
    }
  });
});

test("suite control: default project + bundle documents allow a different runner root", async () => {
  const centerDir = await makeWorkspace();
  const central = await makeCentral(centerDir);
  const designDir = path.join(centerDir, ".artemis", "design");
  const caseSetDir = path.join(designDir, "case-sets");
  fs.mkdirSync(caseSetDir, { recursive: true });
  const caseSetJson = path.join(caseSetDir, "login.json");
  fs.writeFileSync(
    caseSetJson,
    JSON.stringify({ flows: [{ id: "TC_01", name: "登录" }] })
  );
  fs.writeFileSync(path.join(designDir, "flows.json"), JSON.stringify({ screens: [] }));
  await central.store.recordCaseSet({
    rootPath: central.rootPath,
    source: "test",
    basename: "login",
    features: [
      {
        key: "login",
        name: "登录",
        caseCount: 1,
        screens: [],
        jsonPath: caseSetJson,
        mdPath: "",
        xlsxPath: ""
      }
    ]
  });
  const [caseSet] = await central.store.listCaseSets(central.rootPath);
  const app = await storeWebAsset({
    store: central.store,
    rootPath: central.rootPath,
    kind: "package",
    filename: "app-release.apk",
    buffer: Buffer.from("fake-apk-bytes")
  });
  const materials = await storeWebAsset({
    store: central.store,
    rootPath: central.rootPath,
    kind: "materials",
    filename: "virtual-card-reg.txt",
    buffer: Buffer.from("reg_email=qa@example.com\n"),
    metadata: { secret: true }
  });
  const task = await central.store.createRegressionTask({
    rootPath: central.rootPath,
    refs: [{ caseSetId: caseSet.id, featureKey: "login" }],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: HOST,
    appAssetId: app.id,
    appPackage: "com.example.app",
    materialsAssetId: materials.id
  });
  const localDir = makeTempProject({ config: baseConfig() });
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, () =>
    withEnv("AOS_RUNNER_DEFAULT_PROJECT", central.rootPath, async () => {
      const handle = await createAosHttpServer({
        port: 0,
        host: "127.0.0.1",
        workspaceRoot,
        store: central.store
      });
      const baseUrl = `http://127.0.0.1:${handle.port}`;
      const headers = { authorization: `Bearer ${TOKEN}`, "x-aos-host-id": HOST };
      try {
        const defaultProject = await fetch(
          `${baseUrl}/panel/api/runners/suite/default-project`,
          { headers }
        );
        assert.equal(defaultProject.status, 200);
        const defaultPayload = await defaultProject.json();
        assert.equal(defaultPayload.value.found, true);
        assert.equal(defaultPayload.value.rootPath, central.rootPath);

        const bundleResponse = await fetch(
          `${baseUrl}/panel/api/runners/suite/tasks/${encodeURIComponent(task.id)}/bundle?rootPath=${encodeURIComponent(central.rootPath)}`,
          { headers }
        );
        assert.equal(bundleResponse.status, 200);
        const bundlePayload = await bundleResponse.json();
        assert.equal(bundlePayload.value.documents.length, 1);
        assert.match(bundlePayload.value.documents[0].content, /TC_01/);
        assert.match(bundlePayload.value.flows.content, /screens/);
        assert.equal(bundlePayload.value.appAsset.id, app.id);
        assert.equal(bundlePayload.value.appAsset.filename, "app-release.apk");
        assert.equal(bundlePayload.value.materialsAsset.id, materials.id);
        assert.equal(bundlePayload.value.materialsAsset.secret, true);
        assert.equal(bundlePayload.value.task.appPackage, "com.example.app");

        const materialsResponse = await fetch(
          `${baseUrl}/panel/api/runners/suite/tasks/${encodeURIComponent(task.id)}/materials?rootPath=${encodeURIComponent(central.rootPath)}`,
          { headers }
        );
        assert.equal(materialsResponse.status, 200);
        assert.equal(materialsResponse.headers.get("x-aos-sha256"), materials.sha256);
        assert.equal(
          Buffer.from(await materialsResponse.arrayBuffer()).toString(),
          "reg_email=qa@example.com\n"
        );

        const appResponse = await fetch(
          `${baseUrl}/panel/api/runners/suite/tasks/${encodeURIComponent(task.id)}/app?rootPath=${encodeURIComponent(central.rootPath)}`,
          { headers }
        );
        assert.equal(appResponse.status, 200);
        assert.equal(appResponse.headers.get("x-aos-sha256"), app.sha256);
        assert.equal(Buffer.from(await appResponse.arrayBuffer()).toString(), "fake-apk-bytes");

        const env = {
          AOS_HOST_ID: HOST,
          AOS_RUNNER_JOB_TOKEN: TOKEN,
          AOS_RUNNER_CONTROL_URL: baseUrl,
          MOBILE_TESTING_PANEL_BASE_URL: baseUrl,
          AOS_PROJECT_DIR: localDir,
          AOS_CONFIG: ""
        };
        const built = await buildRemoteSuiteRuntime(localDir, env);
        try {
          const remoteTask = await built.runtime.store.getRegressionTask(localDir, task.id);
          assert.equal(remoteTask?.id, task.id);
          const remoteBundle = await built.runtime.store.getTaskBundle?.(localDir, task.id);
          assert.equal(remoteBundle?.documents?.length, 1);
          assert.equal(remoteBundle?.appAsset?.id, app.id);
          assert.equal(remoteBundle?.materialsAsset?.id, materials.id);
          const downloaded = await built.runtime.store.downloadTaskApp?.(localDir, task.id);
          assert.equal(downloaded?.filename, "app-release.apk");
          assert.equal(downloaded?.buffer.toString(), "fake-apk-bytes");
          const downloadedMaterials = await built.runtime.store.downloadTaskMaterials?.(
            localDir,
            task.id
          );
          assert.equal(downloadedMaterials?.filename, "virtual-card-reg.txt");
          assert.equal(downloadedMaterials?.buffer.toString(), "reg_email=qa@example.com\n");
          const projectAfter = await central.store.getProjectByPath(central.rootPath);
          assert.equal(projectAfter?.name, path.basename(central.rootPath));
        } finally {
          await built.dispose();
        }
      } finally {
        await handle.close();
      }
    })
  );
});

test("suite control: suite runner claims center task with a different local root via default project", async () => {
  const centerDir = await makeWorkspace();
  const central = await makeCentral(centerDir);
  const localDir = makeTempProject({ config: baseConfig() });
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, () =>
    withEnv("AOS_RUNNER_DEFAULT_PROJECT", central.rootPath, async () => {
      const handle = await createAosHttpServer({
        port: 0,
        host: "127.0.0.1",
        workspaceRoot,
        store: central.store
      });
      const baseUrl = `http://127.0.0.1:${handle.port}`;
      try {
        const executed = [];
        const code = await runSuiteCommand(
          [
            "runner",
            "--project",
            localDir,
            "--name",
            "suite-cross-root",
            "--once",
            "--artifact-port",
            "0"
          ],
          {
            env: {
              AOS_HOST_ID: HOST,
              AOS_RUNNER_JOB_TOKEN: TOKEN,
              AOS_RUNNER_CONTROL_URL: baseUrl,
              MOBILE_TESTING_PANEL_BASE_URL: baseUrl
            },
            runner: {
              executeSuite: async (argv) => {
                executed.push(argv);
                return 0;
              },
              collectInventory: async () => ({
                platforms: ["android"],
                devices: [
                  {
                    serial: "pixel-1",
                    name: "",
                    model: "Pixel 7",
                    osVersion: "14",
                    platform: "android",
                    kind: "device",
                    state: "device"
                  }
                ],
                tools: tools()
              }),
              collectHostSnapshot: async () => hostSnapshot(),
              sleep: async () => {}
            }
          }
        );
        assert.equal(code, 0);
        assert.equal(executed.length, 1);
        assert.ok(executed[0].includes("--task"));
        const stored = await central.store.getRegressionTask(central.rootPath, central.task.id);
        assert.equal(stored.status, "completed", "executeSuite 成功但未写终态时 runner 补写 completed");
      } finally {
        await handle.close();
      }
    })
  );
});

test("suite runner: control URL from project .env is used (bundle scenario)", async () => {
  const centerDir = await makeWorkspace();
  const central = await makeCentral(centerDir);
  const localDir = makeTempProject({ config: baseConfig() });
  const workspaceRoot = await makeWorkspace();
  await withEnv("AOS_RUNNER_JOB_TOKEN", TOKEN, () =>
    withEnv("AOS_RUNNER_DEFAULT_PROJECT", central.rootPath, async () => {
      const handle = await createAosHttpServer({
        port: 0,
        host: "127.0.0.1",
        workspaceRoot,
        store: central.store
      });
      const baseUrl = `http://127.0.0.1:${handle.port}`;
      try {
        fs.writeFileSync(
          path.join(localDir, ".env"),
          [
            `MOBILE_TESTING_RUNNER_CONTROL_URL=${baseUrl}`,
            `MOBILE_TESTING_RUNNER_JOB_TOKEN=${TOKEN}`,
            `MOBILE_TESTING_HOST_ID=${HOST}`,
            ""
          ].join("\n")
        );
        const executed = [];
        const code = await runSuiteCommand(
          [
            "runner",
            "--project",
            localDir,
            "--name",
            "suite-project-env",
            "--once",
            "--artifact-port",
            "0"
          ],
          {
            env: { AOS_HOST_ID: HOST },
            runner: {
              executeSuite: async (argv) => {
                executed.push(argv);
                return 0;
              },
              collectInventory: async () => ({
                platforms: ["android"],
                devices: [
                  {
                    serial: "pixel-1",
                    name: "",
                    model: "Pixel 7",
                    osVersion: "14",
                    platform: "android",
                    kind: "device",
                    state: "device"
                  }
                ],
                tools: tools()
              }),
              collectHostSnapshot: async () => hostSnapshot(),
              sleep: async () => {}
            }
          }
        );
        assert.equal(code, 0);
        assert.equal(executed.length, 1);
        const stored = await central.store.getRegressionTask(central.rootPath, central.task.id);
        assert.equal(stored.status, "completed", "executeSuite 成功但未写终态时 runner 补写 completed");
      } finally {
        await handle.close();
      }
    })
  );
});

test("adbInstallAndroidApk: wakes, uses streamed install, reports failure", async () => {
  const calls = [];
  let mode = "ok";
  const exec = async (command, args) => {
    calls.push(args);
    if (args.includes("install")) {
      return mode === "ok"
        ? { code: 0, stdout: "Performing Streamed Install\nSuccess\n", stderr: "" }
        : { code: 1, stdout: "", stderr: "Failure [INSTALL_FAILED_ABORTED]" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const ok = await adbInstallAndroidApk(
    { AOS_ADB_PATH: "/fake/adb" },
    "serial-1",
    "C:/app.apk",
    exec
  );
  assert.equal(ok.ok, true);
  assert.ok(calls.some((args) => args.includes("KEYCODE_WAKEUP")), "先唤醒设备");
  assert.ok(
    calls.some((args) => args.includes("install") && args.includes("-r") && args.includes("-t")),
    "streamed adb install -r -t"
  );
  mode = "fail";
  const bad = await adbInstallAndroidApk(
    { AOS_ADB_PATH: "/fake/adb" },
    "serial-1",
    "C:/app.apk",
    exec
  );
  assert.equal(bad.ok, false);
  assert.match(bad.error, /INSTALL_FAILED_ABORTED/);
});

test("androidInstalledApkMatches: compares installed APK sha256", async () => {
  const expected = "a".repeat(64);
  const calls = [];
  const exec = async (command, args) => {
    calls.push({ command, args });
    if (args.includes("path")) {
      return { code: 0, stdout: "package:/data/app/base.apk\n", stderr: "" };
    }
    return { code: 0, stdout: `${expected}  /data/app/base.apk\n`, stderr: "" };
  };
  assert.equal(
    await androidInstalledApkMatches(
      { AOS_ADB_PATH: "/fake/adb" },
      "serial-1",
      "com.example.app",
      expected,
      exec
    ),
    true
  );
  assert.equal(
    await androidInstalledApkMatches(
      { AOS_ADB_PATH: "/fake/adb" },
      "serial-1",
      "com.example.app",
      "b".repeat(64),
      exec
    ),
    false
  );
  assert.deepEqual(calls[0].args.slice(0, 4), ["-s", "serial-1", "shell", "pm"]);
  assert.deepEqual(calls[1].args.slice(0, 4), ["-s", "serial-1", "shell", "sha256sum"]);
});

test("materializeTaskApp: 控制面下载按任务 id，不拿资产 id 当任务 id", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-app-materialize-"));
  const calls = [];
  const runtime = {
    project: { rootDir: dir },
    store: {
      downloadTaskApp: async (rootPath, taskId) => {
        calls.push({ rootPath, taskId });
        return { filename: "app.apk", sha256: "", size: 3, buffer: Buffer.from("apk") };
      }
    }
  };
  try {
    const result = await materializeTaskApp(
      runtime,
      { id: "task-1", appAssetId: "asset-1" },
      { appAsset: { id: "asset-1", filename: "app.apk", sha256: "", size: 3 } }
    );
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [{ rootPath: dir, taskId: "task-1" }]);
    assert.match(result.path, /\.artemis[\\/]cache[\\/]apps[\\/].+\.apk$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SuiteStoreClient: 网络失败包含中心地址与排查提示", async () => {
  const client = new SuiteStoreClient({
    baseUrl: "http://10.0.0.9:8765",
    token: TOKEN,
    hostId: HOST,
    fetchImpl: async () => {
      const failure = new TypeError("fetch failed");
      Object.assign(failure, {
        cause: Object.assign(new Error("connect ECONNREFUSED 10.0.0.9:8765"), {
          code: "ECONNREFUSED"
        })
      });
      throw failure;
    }
  });
  await assert.rejects(
    () => client.getDefaultProject(),
    (error) => {
      assert.equal(error.code, "network-error");
      assert.match(
        error.message,
        /http:\/\/10\.0\.0\.9:8765\/panel\/api\/runners\/suite\/default-project/
      );
      assert.match(error.message, /ECONNREFUSED/);
      assert.match(error.message, /MOBILE_TESTING_RUNNER_CONTROL_URL/);
      return true;
    }
  );
});

test("materializeTaskApp: 本地缓存命中（SHA 一致）不再从中心下载", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-app-cache-"));
  const sha = "c".repeat(64);
  const cacheDir = path.join(dir, ".artemis", "cache", "apps");
  fs.mkdirSync(cacheDir, { recursive: true });
  const cached = path.join(cacheDir, `${sha}.apk`);
  fs.writeFileSync(cached, "apk");
  let downloads = 0;
  const runtime = {
    project: { rootDir: dir },
    store: {
      downloadTaskApp: async () => {
        downloads += 1;
        return { filename: "app.apk", sha256: sha, size: 3, buffer: Buffer.from("apk") };
      }
    }
  };
  try {
    const result = await materializeTaskApp(
      runtime,
      { id: "task-2", appAssetId: "asset-2" },
      { appAsset: { id: "asset-2", filename: "app.apk", sha256: sha, size: 3 } }
    );
    assert.equal(result.ok, true);
    assert.equal(result.path, cached);
    assert.equal(downloads, 0, "缓存命中的任务不再下载安装包");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("suite control: 项目/task bundle 不回传 figmaToken", async () => {
  const central = await makeCentral();
  await central.store.setFigmaToken(central.rootPath, "figd_SUPER_SECRET_CENTER_TOKEN");
  const service = new SuiteControlService(central.store, HOST);
  const project = await service.getProject({ rootPath: central.rootPath });
  assert.equal(project.figmaToken, null, "getProject 只回传脱敏项目");
  const bundle = await service.getTaskBundle({
    rootPath: central.rootPath,
    taskId: central.task.id
  });
  assert.equal(bundle.project.figmaToken, null, "task bundle 不携带中心 Figma token");
});

test("suite control: 释放/停止/失联回收按认证主机隔离，manual 租约可解析真实任务", async () => {
  const rootA = makeTempProject({ config: baseConfig() });
  const rootB = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  await store.upsertHost({ id: HOST, hostname: "WIN-01", kind: "pc", osPlatform: "win32", capabilities: ["android"] });
  await store.upsertHost({ id: "other-host", hostname: "WIN-02", kind: "pc", osPlatform: "win32", capabilities: ["android"] });
  await store.upsertProject({ rootPath: rootA, name: "a", hostId: HOST });
  await store.upsertProject({ rootPath: rootB, name: "b", hostId: "other-host" });
  const otherRunner = await store.upsertRunner({
    rootPath: rootB,
    name: "other-runner",
    hostname: "WIN-02",
    platforms: ["android"],
    devices: [],
    tools: tools(),
    hostId: "other-host",
    instanceId: "other-inst"
  });
  const task = await store.createRegressionTask({
    rootPath: rootB,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: "other-host"
  });
  await store.claimRegressionTask({
    rootPath: rootB,
    runnerId: otherRunner.id,
    platforms: ["android"],
    capabilities: ["android"],
    hostId: "other-host",
    instanceId: "other-inst"
  });
  const service = new SuiteControlService(
    store,
    HOST,
    { ...process.env, AOS_RUNNER_DEFAULT_PROJECT: rootA },
    "inst-a"
  );

  await assert.rejects(
    () => service.releaseTasks({ input: { rootPath: rootA, runnerId: otherRunner.id } }),
    (error) => error.code === "forbidden"
  );
  await assert.rejects(
    () =>
      service.markStopped({
        input: { rootPath: rootA, runnerId: otherRunner.id, instanceId: "other-inst" }
      }),
    (error) => error.code === "forbidden"
  );
  assert.equal((await store.getRegressionTask(rootB, task.id))?.status, "claimed");

  const record = store.regressionTasks.find((entry) => entry.id === task.id);
  record.claimedAt = new Date(Date.now() - 20 * 60_000).toISOString();
  const released = await service.releaseStale({
    input: { rootPath: rootA, offlineBefore: "", claimedBefore: "" }
  });
  assert.equal(released, 0, "不能回收其它主机的领取");
  assert.equal((await store.getRegressionTask(rootB, task.id))?.status, "claimed");

  const manualTask = await store.createRegressionTask({
    rootPath: rootA,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: HOST
  });
  const leases = await service.acquireLeases({
    input: { rootPath: rootA, taskId: `manual:${manualTask.id}`, serials: ["pixel-1"] }
  });
  assert.equal(leases.ok, true);
  assert.equal(leases.leases[0].taskId, `manual:${manualTask.id}`);
});

test("suite control: listRuns 带 taskId 时按任务所属项目解析", async () => {
  const rootA = makeTempProject({ config: baseConfig() });
  const rootB = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  await store.upsertHost({ id: HOST, hostname: "WIN-01", kind: "pc", osPlatform: "win32", capabilities: ["android"] });
  await store.upsertHost({ id: "other-host", hostname: "WIN-02", kind: "pc", osPlatform: "win32", capabilities: ["android"] });
  await store.upsertProject({ rootPath: rootA, name: "a", hostId: HOST });
  await store.upsertProject({ rootPath: rootB, name: "b", hostId: "other-host" });
  const task = await store.createRegressionTask({
    rootPath: rootB,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: HOST
  });
  const record = await runRecord(rootB, task.id);
  await store.recordSuiteRun({
    rootPath: rootB,
    createdAt: record.run.finishedAt,
    run: record.run,
    cases: record.cases
  });
  const service = new SuiteControlService(
    store,
    HOST,
    { ...process.env, AOS_RUNNER_DEFAULT_PROJECT: rootA },
    "inst-runs"
  );
  const runs = await service.listRuns({
    rootPath: rootA,
    query: { taskId: task.id }
  });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].regressionTaskId, task.id);
});
