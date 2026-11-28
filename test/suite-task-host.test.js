import assert from "node:assert/strict";
import test from "node:test";

import { newDb } from "pg-mem";

import { PostgresStore } from "../dist/db/postgres.js";
import { runSuiteCommand } from "../dist/suite-command.js";

async function makePgStore() {
  const mem = newDb();
  const { Pool } = mem.adapters.createPg();
  const store = new PostgresStore(new Pool());
  await store.init();
  return store;
}

function throwBuildRuntime() {
  throw new Error("should not build local Runtime");
}

function caseSetFeature(rootPath, featureKey) {
  return {
    key: featureKey,
    name: featureKey.toUpperCase(),
    caseCount: 1,
    screens: [],
    jsonPath: `${rootPath}/${featureKey}.json`,
    mdPath: `${rootPath}/${featureKey}.md`,
    xlsxPath: `${rootPath}/${featureKey}.xlsx`
  };
}

async function seedHostProject(store, hostId, rootPath, featureKey) {
  const scoped = store.scopeHost(hostId);
  await scoped.upsertProject({ rootPath, name: "app" });
  await scoped.recordCaseSet({
    rootPath,
    source: "test",
    basename: "tests",
    features: [caseSetFeature(rootPath, featureKey)]
  });
}

test("suite task create --host h-b 不构建本地 Runtime，定向主机写入", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });
  await seedHostProject(store, "h-b", "/w/app", "f-1");

  const logs = [];
  const errors = [];
  const code = await runSuiteCommand(
    ["task", "create", "--host", "h-b", "--project", "/w/app", "--ref", "f-1"],
    {
      buildRuntime: throwBuildRuntime,
      log: (line) => logs.push(line),
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(code, 0, errors.join("\n"));

  const tasks = await store.scopeHost("h-b").listRegressionTasks("/w/app");
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].targetHostId, "h-b");
  assert.equal(tasks[0].createdHostId, null, "中心 CLI 未绑定本机 host：createdHostId 不再误写目标主机");
  assert.deepEqual(tasks[0].refs, [{ caseSetId: tasks[0].refs[0].caseSetId, featureKey: "f-1" }]);
  assert.equal(tasks[0].refs[0].featureKey, "f-1");
});

test("suite task list --host h-b 只返回 h-b 的任务", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });
  await store.upsertHost({ id: "h-a", hostname: "mac-a", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });

  await seedHostProject(store, "h-b", "/w/app", "f-1");
  const tb = await store.scopeHost("h-b").createRegressionTask({
    rootPath: "/w/app",
    refs: [{ caseSetId: "cs-b", featureKey: "f-1" }],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: "h-b",
    createdHostId: "h-b"
  });

  await seedHostProject(store, "h-a", "/w/app", "f-2");
  const ta = await store.scopeHost("h-a").createRegressionTask({
    rootPath: "/w/app",
    refs: [{ caseSetId: "cs-a", featureKey: "f-2" }],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: "h-a",
    createdHostId: "h-a"
  });

  const logs = [];
  const code = await runSuiteCommand(["task", "list", "--host", "h-b", "--json"], {
    buildRuntime: throwBuildRuntime,
    log: (line) => logs.push(line),
    errorLog: () => {},
    center: { store }
  });
  assert.equal(code, 0);
  const payload = JSON.parse(logs.join("\n"));
  assert.equal(payload.tasks.length, 1);
  assert.equal(payload.tasks[0].id, tb.id);
  assert.notEqual(payload.tasks[0].id, ta.id);
});

test("suite task create --host 未知主机 → exit 2", async () => {
  const store = await makePgStore();
  const errors = [];
  const code = await runSuiteCommand(
    ["task", "create", "--host", "nope", "--project", "/w/app", "--ref", "f-1"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /未知主机/);
});

test("suite task create --host 无 --project → exit 2", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });
  const errors = [];
  const code = await runSuiteCommand(["task", "create", "--host", "h-b", "--ref", "f-1"], {
    buildRuntime: throwBuildRuntime,
    log: () => {},
    errorLog: (line) => errors.push(line),
    center: { store }
  });
  assert.equal(code, 2);
});

test("suite task create/list --host 未登记的项目路径 → exit 2", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });
  await seedHostProject(store, "h-b", "/w/app", "f-1");

  const createErrors = [];
  const create = await runSuiteCommand(
    ["task", "create", "--host", "h-b", "--project", "/w/other", "--ref", "f-1"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => createErrors.push(line),
      center: { store }
    }
  );
  assert.equal(create, 2);
  assert.match(createErrors.join("\n"), /未知项目/);
  assert.match(createErrors.join("\n"), /\/w\/app/);

  const listErrors = [];
  const list = await runSuiteCommand(["task", "list", "--host", "h-b", "--project", "/w/other"], {
    buildRuntime: throwBuildRuntime,
    log: () => {},
    errorLog: (line) => listErrors.push(line),
    center: { store }
  });
  assert.equal(list, 2);
  assert.match(listErrors.join("\n"), /未知项目/);
});

test("suite task create --host 预检：win32+ios 硬拒绝；无能力主机仅告警排队", async () => {
  const store = await makePgStore();
  await store.upsertHost({
    id: "h-win",
    hostname: "win-01",
    kind: "pc",
    osPlatform: "win32",
    capabilities: ["android"]
  });
  await seedHostProject(store, "h-win", "/w/win", "f-win");

  const winErrors = [];
  const winCode = await runSuiteCommand(
    ["task", "create", "--host", "h-win", "--project", "/w/win", "--ref", "f-win", "--platform", "ios"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => winErrors.push(line),
      center: { store }
    }
  );
  assert.equal(winCode, 2);
  assert.match(winErrors.join("\n"), /iOS 需要 macOS/);
  assert.equal((await store.scopeHost("h-win").listRegressionTasks("/w/win")).length, 0, "不入队");

  await store.upsertHost({
    id: "h-new",
    hostname: "mac-new",
    kind: "mac",
    osPlatform: "darwin",
    capabilities: []
  });
  await seedHostProject(store, "h-new", "/w/new", "f-new");
  const logs = [];
  const newErrors = [];
  const newCode = await runSuiteCommand(
    ["task", "create", "--host", "h-new", "--project", "/w/new", "--ref", "f-new", "--platform", "android"],
    {
      buildRuntime: throwBuildRuntime,
      log: (line) => logs.push(line),
      errorLog: (line) => newErrors.push(line),
      center: { store }
    }
  );
  assert.equal(newCode, 0, newErrors.join("\n"));
  assert.match(logs.join("\n"), /尚无执行机上报，任务会排队等待/);
  const tasks = await store.scopeHost("h-new").listRegressionTasks("/w/new");
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].targetHostId, "h-new");
});

test("suite task create --host --priority 解析 0–100 并透传；越界 exit 2", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });
  await seedHostProject(store, "h-b", "/w/app", "f-1");

  const errors = [];
  const code = await runSuiteCommand(
    ["task", "create", "--host", "h-b", "--project", "/w/app", "--ref", "f-1", "--priority", "42"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(code, 0, errors.join("\n"));
  const tasks = await store.scopeHost("h-b").listRegressionTasks("/w/app");
  assert.equal(tasks[0].priority, 42);

  const invalidErrors = [];
  const invalid = await runSuiteCommand(
    ["task", "create", "--host", "h-b", "--project", "/w/app", "--ref", "f-1", "--priority", "101"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => invalidErrors.push(line),
      center: { store }
    }
  );
  assert.equal(invalid, 2);
  assert.match(invalidErrors.join("\n"), /0–100/);
});

test("suite task --host 无 PG → exit 2 且提示 MOBILE_TESTING_DATABASE_URL", async () => {
  const errors = [];
  const code = await runSuiteCommand(["task", "list", "--host", "h-b"], {
    buildRuntime: throwBuildRuntime,
    log: () => {},
    errorLog: (line) => errors.push(line),
    env: {},
    center: {}
  });
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /MOBILE_TESTING_DATABASE_URL/);
});

test("suite task create --host 容忍 --project 结尾斜杠", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });
  await seedHostProject(store, "h-b", "/w/app", "f-1");
  const errors = [];
  const code = await runSuiteCommand(
    ["task", "create", "--host", "h-b", "--project", "/w/app/", "--ref", "f-1"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(code, 0, errors.join("\n"));
  const tasks = await store.scopeHost("h-b").listRegressionTasks("/w/app");
  assert.equal(tasks.length, 1);
});

test("suite task --host 关闭 openStore 打开的存储", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });
  await seedHostProject(store, "h-b", "/w/app", "f-1");
  let closed = false;
  const proxy = new Proxy(store, {
    get(target, property, receiver) {
      if (property === "close") {
        return async () => {
          closed = true;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  });
  const code = await runSuiteCommand(["task", "list", "--host", "h-b"], {
    buildRuntime: throwBuildRuntime,
    log: () => {},
    errorLog: () => {},
    center: { openStore: async () => proxy }
  });
  assert.equal(code, 0);
  assert.equal(closed, true);
});


test("suite task create --host 跨机 runner 复用中心项目，不要求 runner host 重复登记", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-center", hostname: "mac-center", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });
  await store.upsertHost({ id: "h-runner", hostname: "win-runner", kind: "windows", osPlatform: "win32", capabilities: ["android"] });
  await seedHostProject(store, "h-center", "/w/app", "f-1");
  await store.upsertRunner({
    rootPath: "/w/app",
    name: "win-runner-01",
    hostname: "win-runner",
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
    tools: {
      adb: true,
      idb: false,
      simctl: false,
      ideviceId: false,
      appium: false,
      maestro: false,
      devicectl: false
    },
    hostId: "h-runner",
    instanceId: "runner-instance-1"
  });

  const logs = [];
  const errors = [];
  const code = await runSuiteCommand(
    ["task", "create", "--host", "h-runner", "--project", "/w/app", "--ref", "f-1", "--platform", "android"],
    {
      buildRuntime: throwBuildRuntime,
      log: (line) => logs.push(line),
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(code, 0, errors.join("\n"));
  assert.match(logs.join("\n"), /跨机 runner/);
  const tasks = await store.listRegressionTasks("/w/app");
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].targetHostId, "h-runner");
  assert.equal(tasks[0].refs[0].featureKey, "f-1");
});

test("suite task create/list/cancel --host 按目标主机而非项目登记解析跨项目任务", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-center", hostname: "mac-center", kind: "mac", osPlatform: "darwin", capabilities: ["ios-simulator", "android"] });
  await store.upsertHost({ id: "h-runner", hostname: "win-runner", kind: "windows", osPlatform: "win32", capabilities: ["android"] });
  await seedHostProject(store, "h-center", "/w/center", "f-center");
  await seedHostProject(store, "h-runner", "/w/runner", "f-runner");
  await store.upsertRunner({
    rootPath: "/w/runner",
    name: "win-runner-01",
    hostname: "win-runner",
    platforms: ["android"],
    devices: [],
    tools: {
      adb: true,
      idb: false,
      simctl: false,
      ideviceId: false,
      appium: false,
      maestro: false,
      devicectl: false
    },
    hostId: "h-runner",
    instanceId: "runner-instance-1"
  });

  const errors = [];
  const created = await runSuiteCommand(
    ["task", "create", "--host", "h-runner", "--project", "/w/center", "--ref", "f-center", "--platform", "android"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(created, 0, errors.join("\n"));
  const centerTasks = await store.listRegressionTasks("/w/center");
  assert.equal(centerTasks.length, 1);
  assert.equal(centerTasks[0].targetHostId, "h-runner");

  const runnerTask = await store.scopeHost("h-runner").createRegressionTask({
    rootPath: "/w/runner",
    refs: [{ caseSetId: "cs-runner", featureKey: "f-runner" }],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: "h-runner",
    createdHostId: "h-runner"
  });

  const logs = [];
  const listed = await runSuiteCommand(["task", "list", "--host", "h-runner", "--json"], {
    buildRuntime: throwBuildRuntime,
    log: (line) => logs.push(line),
    errorLog: (line) => errors.push(line),
    center: { store }
  });
  assert.equal(listed, 0, errors.join("\n"));
  const payload = JSON.parse(logs.join("\n"));
  const ids = new Set(payload.tasks.map((task) => task.id));
  assert.equal(ids.has(centerTasks[0].id), true, "跨项目任务按 targetHostId 归到目标主机");
  assert.equal(ids.has(runnerTask.id), true, "本机项目任务仍可见");

  const cancelLogs = [];
  const cancelled = await runSuiteCommand(
    ["task", "cancel", centerTasks[0].id, "--host", "h-runner", "--project", "/w/center", "--json"],
    {
      buildRuntime: throwBuildRuntime,
      log: (line) => cancelLogs.push(line),
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(cancelled, 0, errors.join("\n"));
  assert.equal((await store.getRegressionTask("/w/center", centerTasks[0].id)).status, "cancelled");
});

test("suite task create --host 拒绝未认领的 legacy 项目定向下发", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-runner", hostname: "win-runner", kind: "windows", osPlatform: "win32", capabilities: ["android"] });
  await seedHostProject(store, null, "/w/legacy", "f-legacy");
  await seedHostProject(store, "h-runner", "/w/runner", "f-runner");
  await store.upsertRunner({
    rootPath: "/w/runner",
    name: "win-runner-01",
    hostname: "win-runner",
    platforms: ["android"],
    devices: [],
    tools: {
      adb: true,
      idb: false,
      simctl: false,
      ideviceId: false,
      appium: false,
      maestro: false,
      devicectl: false
    },
    hostId: "h-runner",
    instanceId: "runner-instance-legacy"
  });
  const errors = [];
  const code = await runSuiteCommand(
    ["task", "create", "--host", "h-runner", "--project", "/w/legacy", "--ref", "f-legacy", "--platform", "android"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /legacy/);
  assert.match(errors.join("\n"), /adopt-legacy/);
});

test("suite task cancel --host 拒绝取消不属于该主机的任务", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-center", hostname: "mac-center", kind: "mac", osPlatform: "darwin", capabilities: ["android"] });
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["android"] });
  await store.upsertHost({ id: "h-c", hostname: "mac-c", kind: "mac", osPlatform: "darwin", capabilities: ["android"] });
  await seedHostProject(store, "h-center", "/w/center", "f-center");
  const task = await store.createRegressionTask({
    rootPath: "/w/center",
    refs: [{ caseSetId: "cs-center", featureKey: "f-center" }],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: "h-c"
  });
  const errors = [];
  const code = await runSuiteCommand(
    ["task", "cancel", task.id, "--host", "h-b", "--project", "/w/center"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /不属于主机 h-b/);
  assert.equal((await store.getRegressionTask("/w/center", task.id)).status, "pending");
});

test("suite task list/cancel --project 汇总同路径多主机登记的全部定向任务", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-a", hostname: "mac-a", kind: "mac", osPlatform: "darwin", capabilities: ["android"] });
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["android"] });
  await seedHostProject(store, "h-a", "/w/shared", "f-a");
  await seedHostProject(store, "h-b", "/w/shared", "f-b");
  const crossTask = await store.scopeHost("h-a").createRegressionTask({
    rootPath: "/w/shared",
    refs: [{ caseSetId: "cs-a", featureKey: "f-a" }],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: "h-b"
  });
  const localTask = await store.scopeHost("h-b").createRegressionTask({
    rootPath: "/w/shared",
    refs: [{ caseSetId: "cs-b", featureKey: "f-b" }],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: "h-b"
  });

  const logs = [];
  const errors = [];
  const listed = await runSuiteCommand(
    ["task", "list", "--host", "h-b", "--project", "/w/shared", "--json"],
    {
      buildRuntime: throwBuildRuntime,
      log: (line) => logs.push(line),
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(listed, 0, errors.join("\n"));
  const payload = JSON.parse(logs.join("\n"));
  const ids = new Set(payload.tasks.map((task) => task.id));
  assert.equal(ids.has(crossTask.id), true, "另一主机登记的定向任务也要列出");
  assert.equal(ids.has(localTask.id), true);

  const cancelled = await runSuiteCommand(
    ["task", "cancel", crossTask.id, "--host", "h-b", "--project", "/w/shared", "--json"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(cancelled, 0, errors.join("\n"));
  assert.equal((await store.scopeHost("h-a").getRegressionTask("/w/shared", crossTask.id)).status, "cancelled");
});

test("suite task create --host 拒绝在重复登记的项目路径上猜测归属", async () => {
  const store = await makePgStore();
  await store.upsertHost({ id: "h-a", hostname: "mac-a", kind: "mac", osPlatform: "darwin", capabilities: ["android"] });
  await store.upsertHost({ id: "h-b", hostname: "mac-b", kind: "mac", osPlatform: "darwin", capabilities: ["android"] });
  await store.upsertHost({ id: "h-c", hostname: "mac-c", kind: "mac", osPlatform: "darwin", capabilities: ["android"] });
  await seedHostProject(store, "h-a", "/w/dup", "f-dup");
  await seedHostProject(store, "h-b", "/w/dup", "f-dup");
  const errors = [];
  const code = await runSuiteCommand(
    ["task", "create", "--host", "h-c", "--project", "/w/dup", "--ref", "f-dup", "--platform", "android"],
    {
      buildRuntime: throwBuildRuntime,
      log: () => {},
      errorLog: (line) => errors.push(line),
      center: { store }
    }
  );
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /多个主机登记/);
});
