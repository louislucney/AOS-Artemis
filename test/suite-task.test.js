import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import { runSuiteCommand } from "../dist/suite-command.js";
import { baseConfig, loadTestRuntime, makeTempProject, SuiteProxy } from "./helpers.js";

async function runCli(runtime, args, deps = {}) {
  const logs = [];
  const errors = [];
  const code = await runSuiteCommand(args, {
    buildRuntime: async () => ({ runtime, dispose: async () => {} }),
    log: (line) => logs.push(line),
    errorLog: (line) => errors.push(line),
    ...deps
  });
  return { code, logs, errors };
}

function caseEntry(index, feature, overrides = {}) {
  return {
    id: `case-${index}`,
    name: `Case ${index}`,
    screens: ["Home"],
    steps: ["点击「Go」，验证进入「Next」"],
    preconditions: ["应用已安装且可正常启动"],
    taskDesc: `run case ${index}（【真实数据】须经真实请求链路，禁止伪造页面/假数据）`,
    feature,
    ...overrides
  };
}

async function setupTaskProject({ statuses = {}, running = true, appiumDetector, dotenv = "" } = {}) {
  const dir = makeTempProject({ config: baseConfig(), dotenv });
  const store = new MemoryStore();
  const proxy = new SuiteProxy({ statuses, running });
  const crashCollector = { collect: async () => ({ status: "skipped", reason: "disabled" }) };
  const { runtime } = await loadTestRuntime(dir, {
    proxy,
    store,
    crashCollector,
    ...(appiumDetector === undefined ? {} : { appiumDetector })
  });
  const archiveDir = path.join(runtime.configDirAbs, "design", "case-sets");
  fs.mkdirSync(archiveDir, { recursive: true });
  const older = path.join(archiveDir, "20261010T090000_登录.json");
  const newer = path.join(archiveDir, "20261014T153000_登录.json");
  const other = path.join(archiveDir, "20261014T153000_下单.json");
  fs.writeFileSync(older, JSON.stringify({ flows: [caseEntry(1, "f-登录-aaaa1111")] }), "utf-8");
  fs.writeFileSync(
    newer,
    JSON.stringify({ flows: [caseEntry(1, "f-登录-aaaa1111"), caseEntry(2, "f-登录-aaaa1111")] }),
    "utf-8"
  );
  fs.writeFileSync(other, JSON.stringify({ flows: [caseEntry(3, "f-下单-bbbb2222")] }), "utf-8");
  const paths = (json) => ({
    jsonPath: json,
    mdPath: json.replace(/\.json$/, ".md"),
    xlsxPath: json.replace(/\.json$/, ".xlsx")
  });
  const oldSet = await store.recordCaseSet({
    rootPath: runtime.project.rootDir,
    source: "pen:a.pen",
    basename: "tests",
    createdAt: "2026-10-10T09:00:00.000Z",
    features: [
      { key: "f-登录-aaaa1111", name: "登录流程", caseCount: 1, screens: ["登录"], ...paths(older) }
    ]
  });
  const newSet = await store.recordCaseSet({
    rootPath: runtime.project.rootDir,
    source: "pen:a.pen",
    basename: "tests",
    createdAt: "2026-10-14T15:30:00.000Z",
    features: [
      {
        key: "f-登录-aaaa1111",
        name: "登录流程",
        caseCount: 2,
        screens: ["登录", "登录-验证"],
        ...paths(newer)
      }
    ]
  });
  const otherSet = await store.recordCaseSet({
    rootPath: runtime.project.rootDir,
    source: "pen:b.pen",
    basename: "tests",
    createdAt: "2026-10-14T15:30:00.000Z",
    features: [
      { key: "f-下单-bbbb2222", name: "下单流程", caseCount: 3, screens: ["下单"], ...paths(other) }
    ]
  });
  return { dir, runtime, store: runtime.store, proxy, older, newer, other, oldSet, newSet, otherSet };
}

test("suite task create: 解析最新份并落库", async () => {
  const { runtime, store, newer, newSet } = await setupTaskProject();
  const { code, logs } = await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111"]);
  assert.equal(code, 0);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, "pending");
  assert.deepEqual(tasks[0].platforms, ["ios", "android"]);
  assert.equal(tasks[0].baseline, "latest");
  assert.deepEqual(tasks[0].refs, [{ caseSetId: newSet.id, featureKey: "f-登录-aaaa1111" }]);
  assert.ok(logs.some((line) => line.includes("登录流程")));
  assert.ok(logs.some((line) => line.includes(newer)));
});

test("suite task create: --skip-ios-install + --expect-version 落库", async () => {
  const { runtime, store } = await setupTaskProject();
  const { code } = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--platform",
    "ios",
    "--app",
    "com.example.app",
    "--skip-ios-install",
    "--expect-version",
    "2.0.0"
  ]);
  assert.equal(code, 0);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].appInstallMode, "installed");
  assert.equal(tasks[0].appVersionExpected, "2.0.0");
  assert.equal(tasks[0].appVersionCheck, null);
});

test("suite task create: iOS 未选 IPA → 兼容为设备已安装并告警", async () => {
  const { runtime, store } = await setupTaskProject();
  const { code, logs } = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--platform",
    "ios",
    "--app",
    "com.example.app"
  ]);
  assert.equal(code, 0);
  const task = (await store.listRegressionTasks(runtime.project.rootDir))[0];
  assert.equal(task.appInstallMode, "installed");
  assert.equal(task.appVersionExpected, null);
  assert.ok(logs.some((line) => line.includes("未选择 iOS IPA")));
});

test("suite task create: APK 资产 + iOS-only → exit 2", async () => {
  const { runtime, store, dir } = await setupTaskProject();
  const apkPath = path.join(dir, "app.apk");
  fs.writeFileSync(apkPath, "apk");
  const apk = await store.createWebAsset({
    rootPath: runtime.project.rootDir,
    kind: "package",
    filename: "app.apk",
    sha256: "a".repeat(64),
    size: 3,
    storagePath: apkPath
  });
  const { code, errors } = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--platform",
    "ios",
    "--app-asset",
    apk.id
  ]);
  assert.equal(code, 2);
  assert.match(errors.join(" "), /APK 与目标端不匹配/);
});

test("suite run --task: secret 测试资料解析为占位符，台账保留模板", async () => {
  const { runtime, store, proxy, newer } = await setupTaskProject({
    statuses: { "trace-1": { status: "completed" } }
  });
  const rootPath = runtime.project.rootDir;
  fs.writeFileSync(
    newer,
    JSON.stringify({
      flows: [
        caseEntry(1, "f-登录-aaaa1111", {
          taskDesc: "登录邮箱 <secret:reg_email>，密码 <secret:reg_password>"
        })
      ]
    }),
    "utf-8"
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-materials-"));
  const file = path.join(dir, "creds.txt");
  fs.writeFileSync(file, "reg_email=qa@example.com\nreg_password=Secret@123\n", "utf-8");
  try {
    const mat = await store.createWebAsset({
      rootPath,
      kind: "materials",
      filename: "creds.txt",
      sha256: "f".repeat(64),
      size: fs.statSync(file).size,
      storagePath: file,
      metadata: { secret: true }
    });
    const created = await runCli(runtime, [
      "task",
      "create",
      "--ref",
      "f-登录-aaaa1111",
      "--materials",
      mat.id
    ]);
    assert.equal(created.code, 0);
    const tasks = await store.listRegressionTasks(rootPath);
    assert.equal(tasks[0].materialsAssetId, mat.id);

    const run = await runCli(runtime, [
      "run",
      "--task",
      tasks[0].id,
      "--device",
      "emulator-5554"
    ]);
    assert.equal(run.code, 0);
    const call = proxy.calls.find((entry) => entry.name === "mobile_run_task");
    assert.equal(call.args.task_desc, "登录邮箱 qa@example.com，密码 Secret@123");
    const stats = await store.listTasks(rootPath, 10);
    assert.match(stats[0].taskDesc, /<secret:reg_email>/);
    assert.doesNotMatch(stats[0].taskDesc, /qa@example\.com/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("suite run --task: 取消后不再启动后续用例集，也不登记空批次", async () => {
  const { runtime, store, proxy } = await setupTaskProject();
  await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--ref",
    "f-下单-bbbb2222"
  ]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  const code = await runSuiteCommand(
    ["run", "--task", tasks[0].id, "--device", "emulator-5554"],
    {
      buildRuntime: async () => ({ runtime, dispose: async () => {} }),
      log: () => {},
      errorLog: () => {},
      shouldAbort: () => true
    }
  );
  assert.equal(code, 2);
  assert.equal(proxy.calls.filter((call) => call.name === "mobile_run_task").length, 0);
  const runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.equal(runs.length, 0, "取消后不登记空批次");
});

test("suite task create: 未知 key → exit 2 且列出可用 key", async () => {
  const { runtime } = await setupTaskProject();
  const { code, errors } = await runCli(runtime, ["task", "create", "--ref", "f-不存在"]);
  assert.equal(code, 2);
  assert.ok(errors.some((line) => line.includes("未知 feature key")));
  assert.ok(errors.some((line) => line.includes("f-登录-aaaa1111")));
  assert.ok(errors.some((line) => line.includes("f-下单-bbbb2222")));
});

test("suite task create: --platform 覆盖默认；--ref 逗号分隔", async () => {
  const { runtime, store } = await setupTaskProject();
  const { code } = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111,f-下单-bbbb2222",
    "--platform",
    "ios"
  ]);
  assert.equal(code, 0);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].platforms, ["ios"]);
  assert.equal(tasks[0].refs.length, 2);
});

test("suite task list/show: 输出状态、解析路径与运行列表", async () => {
  const { runtime, store, newer } = await setupTaskProject();
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);

  const list = await runCli(runtime, ["task", "list"]);
  assert.equal(list.code, 0);
  assert.ok(list.logs.some((line) => line.includes(tasks[0].id)));
  assert.ok(list.logs.some((line) => line.includes("pending")));

  const show = await runCli(runtime, ["task", "show", tasks[0].id]);
  assert.equal(show.code, 0);
  assert.ok(show.logs.some((line) => line.includes("登录流程")));
  assert.ok(show.logs.some((line) => line.includes(newer)));

  const missing = await runCli(runtime, ["task", "show", "task-nope"]);
  assert.equal(missing.code, 2);
  assert.ok(missing.errors.some((line) => line.includes("未找到回归任务")));
});

test("suite run --task: 展开 refs×devices、逐例登记带 task 关联、状态 → completed", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" },
      "trace-3": { status: "completed" }
    }
  });
  const create = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--ref",
    "f-下单-bbbb2222",
    "--platform",
    "android"
  ]);
  assert.equal(create.code, 0);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  const run = await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);
  assert.equal(run.code, 0);
  const runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.equal(runs.length, 2);
  assert.ok(runs.every((entry) => entry.regressionTaskId === tasks[0].id));
  assert.equal(
    runs.reduce((sum, entry) => sum + entry.passed, 0),
    3
  );
  const updated = await store.getRegressionTask(runtime.project.rootDir, tasks[0].id);
  assert.equal(updated.status, "completed");
  assert.equal(updated.runIds.length, 2);
  assert.ok(run.logs.some((line) => line.includes("[android] 登录流程")));
  assert.ok(run.logs.some((line) => line.includes("子集运行不做全图覆盖门禁")));
});

test("suite run --task: 运行中取消不被终态覆盖（守卫写 + 重读）", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" },
      "trace-3": { status: "completed" }
    }
  });
  const create = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--ref",
    "f-下单-bbbb2222",
    "--platform",
    "android"
  ]);
  assert.equal(create.code, 0);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);

  const baseGet = store.getRegressionTask.bind(store);
  let cancelled = false;
  store.getRegressionTask = async (rootPath, id) => {
    const record = await baseGet(rootPath, id);
    if (!cancelled && record?.status === "running") {
      cancelled = true;
      await store.cancelRegressionTask({
        rootPath,
        taskId: record.id,
        source: "panel",
        actor: "panel",
        actorHostId: null,
        note: "运行中取消"
      });
    }
    return record;
  };

  const run = await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);
  assert.equal(run.code, 0, "用例本身全通过，退出码不因取消改写");
  assert.ok(cancelled, "取消发生在运行期间");
  const after = await store.getRegressionTask(runtime.project.rootDir, tasks[0].id);
  assert.equal(after.status, "stopping", "取消请求保留，终态不覆盖");
  assert.equal(after.cancelledBy, "panel");
  assert.equal(after.cancelNote, "运行中取消");
  assert.equal(after.cancelledAt, null, "未确认前不写完成时间");
  const runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.equal(runs.length, 2, "设备运行仍登记");
});

test("suite run --task: 有失败 → 退出码 1、状态 partial、对比含回归", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "failed", error: "boom" }
    }
  });
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  await store.recordSuiteRun({
    rootPath: runtime.project.rootDir,
    createdAt: "2026-10-14T10:00:00.000Z",
    run: {
      trigger: "cli",
      regressionTaskId: null,
      caseSetId: tasks[0].refs[0].caseSetId,
      featureKey: "f-登录-aaaa1111",
      featureName: "登录流程",
      platform: "android",
      device: null,
      appVersion: null,
      status: "completed",
      startedAt: "2026-10-14T10:00:00.000Z",
      finishedAt: "2026-10-14T10:05:00.000Z",
      total: 2,
      passed: 2,
      failed: 0,
      flaky: 0,
      quarantined: 0,
      failureDomains: {},
      gateResult: "pass",
      exitCode: 0,
      manifestPath: null,
      comparison: null
    },
    cases: ["case-1", "case-2"].map((caseId) => ({
      caseId,
      name: `Case ${caseId}`,
      featureKey: "f-登录-aaaa1111",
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
      verdictNote: null
    }))
  });

  const run = await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);
  assert.equal(run.code, 1);
  const runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].comparison.regressed, 1);
  assert.ok(run.logs.some((line) => line.includes("回归1")));
  const updated = await store.getRegressionTask(runtime.project.rootDir, tasks[0].id);
  assert.equal(updated.status, "partial");
});

test("suite run --task: 跨份重复 caseId 去重（同设备只跑一次）", async () => {
  const { runtime, store, proxy } = await setupTaskProject({
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" },
      "trace-3": { status: "completed" }
    }
  });
  const archiveDir = path.join(runtime.configDirAbs, "design", "case-sets");
  const overlapPath = path.join(archiveDir, "20261014T160000_登录补充.json");
  fs.writeFileSync(
    overlapPath,
    JSON.stringify({
      flows: [caseEntry(1, "f-登录-补充-cccc3333"), caseEntry(4, "f-登录-补充-cccc3333")]
    }),
    "utf-8"
  );
  await store.recordCaseSet({
    rootPath: runtime.project.rootDir,
    source: "pen:c.pen",
    basename: "tests",
    createdAt: "2026-10-14T16:00:00.000Z",
    features: [
      {
        key: "f-登录-补充-cccc3333",
        name: "登录补充",
        caseCount: 2,
        screens: ["登录"],
        jsonPath: overlapPath,
        mdPath: overlapPath,
        xlsxPath: overlapPath
      }
    ]
  });
  await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--ref",
    "f-登录-补充-cccc3333",
    "--platform",
    "android"
  ]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  const run = await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);
  assert.equal(run.code, 0);
  assert.equal(proxy.submitted, 3, "case-1 跨份去重，共提交 3 次");
  assert.ok(run.logs.some((line) => line.includes("去重 1 例")));
});

test("suite run --task: 缺端设备 → 标注该端未执行", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "completed" } }
  });
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  const run = await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);
  assert.equal(run.code, 0);
  assert.ok(
    run.logs.some((line) => line.includes("ios") && line.includes("未执行")),
    "缺端标注"
  );
});

test("suite run --task: 未知任务/缺设备/与 --tests 互斥 → exit 2", async () => {
  const { runtime, store } = await setupTaskProject();
  const missing = await runCli(runtime, ["run", "--task", "task-nope", "--device", "emulator-5554"]);
  assert.equal(missing.code, 2);
  assert.ok(missing.errors.some((line) => line.includes("未找到回归任务")));

  const conflict = await runCli(runtime, [
    "run",
    "--task",
    "task-x",
    "--tests",
    "x.json",
    "--device",
    "d"
  ]);
  assert.equal(conflict.code, 2);
  assert.ok(conflict.errors.some((line) => line.includes("不能同用")));

  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  const noDevice = await runCli(runtime, ["run", "--task", tasks[0].id]);
  assert.equal(noDevice.code, 2);
  assert.ok(noDevice.errors.some((line) => line.includes("--device")));
});

test("suite report --task: 输出 xlsx/junit 两路径且文件存在", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "completed" } }
  });
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);

  const report = await runCli(runtime, ["report", "--task", tasks[0].id]);
  assert.equal(report.code, 0);
  const xlsxLine = report.logs.find((line) => line.startsWith("xlsx: "));
  assert.ok(xlsxLine, "xlsx 路径行");
  const xlsxPath = xlsxLine.slice("xlsx: ".length);
  assert.ok(fs.existsSync(xlsxPath));
  assert.ok(xlsxPath.includes("登录流程"));
  assert.ok(xlsxPath.endsWith("_回归.xlsx"));
  const junitLine = report.logs.find((line) => line.startsWith("junit: "));
  assert.ok(junitLine, "junit 路径行");
  assert.ok(fs.existsSync(junitLine.slice("junit: ".length)));
});

test("suite run --task: --fail-on-uncovered 被忽略并提示", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "completed" } }
  });
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  const run = await runCli(runtime, [
    "run",
    "--task",
    tasks[0].id,
    "--device",
    "emulator-5554",
    "--fail-on-uncovered"
  ]);
  assert.equal(run.code, 0);
  assert.ok(run.logs.some((line) => line.includes("--fail-on-uncovered 在 task 模式忽略")));
});

test("suite run --task: --baseline none 跳过对比并重建基准", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "failed", error: "boom" } }
  });
  await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--platform",
    "android",
    "--baseline",
    "none"
  ]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  assert.equal(tasks[0].baseline, "none");
  await store.recordSuiteRun({
    rootPath: runtime.project.rootDir,
    createdAt: "2026-10-14T10:00:00.000Z",
    run: {
      trigger: "cli",
      regressionTaskId: null,
      caseSetId: tasks[0].refs[0].caseSetId,
      featureKey: "f-登录-aaaa1111",
      featureName: "登录流程",
      platform: "android",
      device: null,
      appVersion: null,
      status: "completed",
      startedAt: "2026-10-14T10:00:00.000Z",
      finishedAt: "2026-10-14T10:05:00.000Z",
      total: 2,
      passed: 2,
      failed: 0,
      flaky: 0,
      quarantined: 0,
      failureDomains: {},
      gateResult: "pass",
      exitCode: 0,
      manifestPath: null,
      comparison: null
    },
    cases: ["case-1", "case-2"].map((caseId) => ({
      caseId,
      name: `Case ${caseId}`,
      featureKey: "f-登录-aaaa1111",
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
      verdictNote: null
    }))
  });

  const run = await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);
  assert.equal(run.code, 1);
  const runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.equal(runs[0].comparison.baseline, "established");
  assert.equal(runs[0].comparison.regressed, 0);
  assert.ok(run.logs.some((line) => line.includes("基准建立")));
});

test("suite report --task: 未知任务 → exit 2 且不落盘", async () => {
  const { runtime } = await setupTaskProject();
  const report = await runCli(runtime, ["report", "--task", "task-nope"]);
  assert.equal(report.code, 2);
  assert.ok(report.errors.some((line) => line.includes("未找到回归任务")));
  assert.equal(fs.existsSync(path.join(runtime.configDirAbs, "design", "reports")), false);
});

test("suite run --task: 任务状态回写失败 → 运行结果不受影响", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" }
    }
  });
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);

  store.updateRegressionTask = async () => {
    throw new Error("pg down");
  };
  const run = await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);
  assert.equal(run.code, 0, "运行结果不受状态回写失败影响");
  assert.ok(run.logs.some((line) => line.includes("[android] 登录流程")), "结果摘要行仍在");
  assert.ok(
    run.logs.some((line) => line.includes("注意: 任务状态回写失败（运行结果不受影响）")),
    "回写失败有提示"
  );
  const runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.equal(runs.length, 1, "运行仍登记");
});

test("suite task create: 非法 --platform/--baseline → exit 2 不落库", async () => {
  const { runtime, store } = await setupTaskProject();
  const badPlatform = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--platform",
    "windows"
  ]);
  assert.equal(badPlatform.code, 2);
  assert.ok(badPlatform.errors.some((line) => line.includes("非法 --platform")));

  const badBaseline = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--baseline",
    "latestt"
  ]);
  assert.equal(badBaseline.code, 2);
  assert.ok(badBaseline.errors.some((line) => line.includes("非法 --baseline")));

  assert.equal(
    (await store.listRegressionTasks(runtime.project.rootDir)).length,
    0,
    "非法参数不落库"
  );
});

test("suite task create: --platform 去重", async () => {
  const { runtime, store } = await setupTaskProject();
  const { code } = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-登录-aaaa1111",
    "--platform",
    "android",
    "--platform",
    "android"
  ]);
  assert.equal(code, 0);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  assert.deepEqual(tasks[0].platforms, ["android"]);
});

test("suite task release：离线/未知执行机 → 重置；在线未 --force → 拒；--force → 强制；未知任务 → exit 2", async () => {
  const { runtime, store } = await setupTaskProject();
  const rootPath = runtime.project.rootDir;
  const mk = async () =>
    store.createRegressionTask({
      rootPath,
      refs: [{ caseSetId: "cs-1", featureKey: "f-1" }],
      platforms: ["android"],
      baseline: "latest",
      createdBy: "cli"
    });

  const offlineTask = await mk();
  await store.claimRegressionTask({ rootPath, runnerId: "r-ghost", platforms: ["android"], capabilities: ["android"] });

  const onlineTask = await mk();
  const runner = await store.upsertRunner({
    rootPath,
    name: "r-on",
    hostname: "r-on",
    platforms: ["android"],
    devices: [],
    tools: { adb: true, idb: false, simctl: false, ideviceId: false, appium: false }
  });
  await store.claimRegressionTask({ rootPath, runnerId: runner.id, platforms: ["android"], capabilities: ["android"] });

  const refused = await runCli(runtime, ["task", "release", onlineTask.id]);
  assert.equal(refused.code, 2);
  assert.ok(refused.errors.some((line) => line.includes("--force")));
  assert.equal((await store.getRegressionTask(rootPath, onlineTask.id)).status, "claimed");

  const forced = await runCli(runtime, ["task", "release", onlineTask.id, "--force"]);
  assert.equal(forced.code, 0);
  const afterForced = await store.getRegressionTask(rootPath, onlineTask.id);
  assert.equal(afterForced.status, "pending");
  assert.equal(afterForced.claimedBy, null);

  const released = await runCli(runtime, ["task", "release", offlineTask.id]);
  assert.equal(released.code, 0);
  const afterReleased = await store.getRegressionTask(rootPath, offlineTask.id);
  assert.equal(afterReleased.status, "pending");
  assert.equal(afterReleased.claimedBy, null);

  const missing = await runCli(runtime, ["task", "release", "task-nope"]);
  assert.equal(missing.code, 2);
  assert.ok(missing.errors.some((line) => line.includes("未找到")));

  const pendingTask = await mk();
  const notClaimed = await runCli(runtime, ["task", "release", pendingTask.id]);
  assert.equal(notClaimed.code, 2);

  const noId = await runCli(runtime, ["task", "release"]);
  assert.equal(noId.code, 2);
});

test("suite task release：claimed_by 为空的数据异常态——默认拒绝、--force 重置", async () => {
  const { runtime, store } = await setupTaskProject();
  const rootPath = runtime.project.rootDir;
  const task = await store.createRegressionTask({
    rootPath,
    refs: [{ caseSetId: "cs-1", featureKey: "f-1" }],
    platforms: ["android"],
    baseline: "latest",
    createdBy: "cli"
  });
  await store.updateRegressionTask(rootPath, task.id, {
    status: "claimed",
    claimedBy: null,
    claimedAt: null
  });

  const refused = await runCli(runtime, ["task", "release", task.id]);
  assert.equal(refused.code, 2);
  assert.ok(refused.errors.some((line) => line.includes("--force")));

  const forced = await runCli(runtime, ["task", "release", task.id, "--force"]);
  assert.equal(forced.code, 0);
  const after = await store.getRegressionTask(rootPath, task.id);
  assert.equal(after.status, "pending");
  assert.equal(after.claimedBy, null);
});

test("suite run --task: runnerName 透传（缺省 hostname）", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" },
      "trace-3": { status: "completed" },
      "trace-4": { status: "completed" }
    }
  });
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);

  const logs = [];
  const errors = [];
  const baseDeps = {
    buildRuntime: async () => ({ runtime, dispose: async () => {} }),
    log: (line) => logs.push(line),
    errorLog: (line) => errors.push(line)
  };
  const withName = await runSuiteCommand(["run", "--task", tasks[0].id, "--device", "emulator-5554"], {
    ...baseDeps,
    runnerName: "runner-alpha"
  });
  assert.equal(withName, 0);
  const withoutName = await runSuiteCommand(
    ["run", "--task", tasks[0].id, "--device", "emulator-5554"],
    baseDeps
  );
  assert.equal(withoutName, 0);

  const runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.equal(runs.length, 2);
  assert.equal(runs[0].runner, os.hostname(), "缺省记 hostname");
  assert.equal(runs[1].runner, "runner-alpha", "显式 runnerName 透传");
});

test("claimed 任务可手动执行（不因领取状态阻塞，契约锁）", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" }
    }
  });
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  await store.claimRegressionTask({
    rootPath: runtime.project.rootDir,
    runnerId: "r-ghost",
    hostId: runtime.hostIdentity.id,
    instanceId: "i-ghost",
    platforms: ["android"],
    capabilities: ["android"]
  });
  assert.equal(
    (await store.getRegressionTask(runtime.project.rootDir, tasks[0].id)).status,
    "claimed"
  );

  const run = await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);
  assert.equal(run.code, 0, "claimed 不阻塞手动执行");
  const after = await store.getRegressionTask(runtime.project.rootDir, tasks[0].id);
  assert.equal(after.status, "completed");
});

test("suite run --task: 设备运行批次清单落盘并登记 manifest_path（--no-save/AOS_SUITE_RUNS=0 → null）", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" },
      "trace-3": { status: "completed" },
      "trace-4": { status: "completed" },
      "trace-5": { status: "completed" },
      "trace-6": { status: "completed" }
    }
  });
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  const runsDir = path.join(runtime.configDirAbs, "design", "runs");

  const first = await runCli(runtime, ["run", "--task", tasks[0].id, "--device", "emulator-5554"]);
  assert.equal(first.code, 0);
  let runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.ok(runs[0].manifestPath, "清单路径登记");
  assert.ok(fs.existsSync(runs[0].manifestPath), "清单文件存在");
  const manifestCount = fs.readdirSync(runsDir).length;

  const noSave = await runCli(runtime, [
    "run",
    "--task",
    tasks[0].id,
    "--device",
    "emulator-5554",
    "--no-save"
  ]);
  assert.equal(noSave.code, 0);
  runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.equal(runs[0].manifestPath, null, "--no-save → null");
  assert.equal(fs.readdirSync(runsDir).length, manifestCount, "--no-save 不写清单");

  const logs = [];
  const errors = [];
  const envOff = await runSuiteCommand(["run", "--task", tasks[0].id, "--device", "emulator-5554"], {
    buildRuntime: async () => ({ runtime, dispose: async () => {} }),
    log: (line) => logs.push(line),
    errorLog: (line) => errors.push(line),
    env: { AOS_SUITE_RUNS: "0" }
  });
  assert.equal(envOff, 0);
  runs = await store.listSuiteRuns(runtime.project.rootDir, { taskId: tasks[0].id });
  assert.equal(runs[0].manifestPath, null, "AOS_SUITE_RUNS=0 → null");
});

test("suite run --task: 设备已安装模式版本不一致 → 执行前失败并记录实际版本", async () => {
  const appiumDetector = async () => ({
    appium: { found: true, path: "appium", version: "2.11.0" },
    xcuitest: { installed: true, version: "7.0.0" },
    guidance: []
  });
  const { runtime, store } = await setupTaskProject({
    appiumDetector,
    dotenv: "AOS_IOS_XCODE_ORG_ID=TEAMID\n"
  });
  let disposedIosWda = 0;
  const originalDisposeIosWda = runtime.disposeIosWda.bind(runtime);
  runtime.disposeIosWda = async () => {
    disposedIosWda += 1;
    await originalDisposeIosWda();
  };
  const sets = await store.listCaseSets(runtime.project.rootDir);
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: sets[0].id, featureKey: "f-登录-aaaa1111" }],
    platforms: ["ios"],
    baseline: "none",
    createdBy: "cli",
    appPackage: "com.example.app",
    appInstallMode: "installed",
    appVersionExpected: "2.0.0",
    appVersionCheck: null
  });
  const { code, errors } = await runCli(
    runtime,
    ["run", "--task", task.id, "--device", "00008110-0000000000000000"],
    {
      iosAppVersionReader: async () => ({
        ok: true,
        version: { version: "1.9.0", build: "19", source: "devicectl" }
      })
    }
  );
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /版本不一致/);
  const after = await store.getRegressionTask(runtime.project.rootDir, task.id);
  assert.equal(after.status, "failed");
  assert.equal(after.appVersionCheck, "mismatched");
  assert.equal(after.appVersionActual, "1.9.0 (19)");
  assert.ok(after.finishedAt, "终态写入测试结束时间");
  assert.equal((await store.listSuiteRuns(runtime.project.rootDir, { taskId: task.id })).length, 0);
  assert.equal(disposedIosWda, 1, "任务结束后关闭 iOS Appium/WDA 会话");
});

test("suite run --task: iOS 真机缺 XCUITest 驱动 → 环境预检失败 exit 2（不装包/不跑用例）", async () => {
  const appiumDetector = async () => ({
    appium: { found: true, path: "appium", version: "2.11.0" },
    xcuitest: { installed: false, version: null },
    guidance: ["xcuitest 驱动未安装：appium driver install xcuitest。"]
  });
  const { runtime, store } = await setupTaskProject({ appiumDetector });
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: (await store.listCaseSets(runtime.project.rootDir))[0].id, featureKey: "f-登录-aaaa1111" }],
    platforms: ["ios"],
    baseline: "none",
    createdBy: "cli"
  });

  const { code, errors } = await runCli(runtime, [
    "run",
    "--task",
    task.id,
    "--device",
    "00008110-0000000000000000"
  ]);
  assert.equal(code, 2);
  assert.match(errors.join("\n"), /appium driver install xcuitest/);
  const after = await store.getRegressionTask(runtime.project.rootDir, task.id);
  assert.equal(after.status, "failed");
  assert.equal(after.progress?.errorCode, "appium-driver-missing");
  assert.equal((await store.listSuiteRuns(runtime.project.rootDir, { taskId: task.id })).length, 0);
});

test("suite run --task: 声明的安装包资产缺失时拒绝执行（不静默跑设备现有版本）", async () => {
  const { runtime, store } = await setupTaskProject();
  const sets = await store.listCaseSets(runtime.project.rootDir);
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: sets[0].id, featureKey: sets[0].features[0].key }],
    platforms: ["android"],
    baseline: "latest",
    appAssetId: "missing-asset"
  });
  store.getTaskBundle = async (rootPath, id) => {
    const record = await store.getRegressionTask(rootPath, id);
    return {
      task: record,
      project: await store.getProjectByPath(rootPath),
      caseSets: await store.listCaseSets(rootPath),
      documents: [],
      flows: null,
      taskPlan: null,
      appAsset: null,
      materialsAsset: null
    };
  };
  const run = await runCli(runtime, ["run", "--task", task.id, "--device", "emulator-5554"]);
  assert.equal(run.code, 2);
  assert.match(run.errors.join("\n"), /安装包资产/);
});

async function recordTargetedRun(store, rootPath, task, runPatch, cases) {
  return await store.recordSuiteRun({
    rootPath,
    createdAt: "2026-10-18T00:00:00.000Z",
    run: {
      trigger: "cli",
      regressionTaskId: task.id,
      caseSetId: task.refs[0].caseSetId,
      featureKey: task.refs[0].featureKey,
      featureName: "登录流程",
      platform: "android",
      device: "emulator-5554",
      appVersion: null,
      status: "failed",
      startedAt: "2026-10-18T00:00:00.000Z",
      finishedAt: "2026-10-18T00:01:00.000Z",
      total: cases.length,
      passed: 0,
      failed: cases.filter((entry) => entry.status === "failed").length,
      flaky: 0,
      quarantined: 0,
      failureDomains: {},
      gateResult: "fail",
      exitCode: 1,
      manifestPath: null,
      comparison: null,
      ...runPatch
    },
    cases: cases.map((entry) => ({
      caseId: entry.caseId,
      name: entry.caseId,
      featureKey: task.refs[0].featureKey,
      platform: "android",
      status: entry.status,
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
      verdictNote: null
    }))
  });
}

test("suite task rerun: 首因/受影响严格限定原批次（--dry-run 不写库）", async () => {
  const { runtime, store } = await setupTaskProject();
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const task = (await store.listRegressionTasks(runtime.project.rootDir))[0];
  await store.updateRegressionTask(runtime.project.rootDir, task.id, {
    status: "failed",
    targetHostId: "h-1"
  });
  const isoRun = await recordTargetedRun(
    store,
    runtime.project.rootDir,
    task,
    {
      firstCause: {
        kind: "isolation",
        caseId: "case-1",
        name: "阻塞",
        status: "failed",
        traceId: "trace-iso",
        reason: "系统弹窗未清除",
        failureDomain: "环境",
        failureConfidence: "high",
        blockedPage: { ruleId: "perm-dialog", kind: "permission", summary: "权限弹窗" },
        stalled: null,
        skippedCaseIds: ["case-2"]
      }
    },
    [{ caseId: "case-1", status: "failed" }]
  );

  const dry = await runCli(runtime, [
    "task",
    "rerun",
    task.id,
    "--run-id",
    isoRun.id,
    "--scope",
    "affected",
    "--dry-run"
  ]);
  assert.equal(dry.code, 0, dry.errors.join("\n"));
  assert.ok(dry.logs.some((line) => line.includes("未写入（--dry-run）")));
  assert.ok(dry.logs.some((line) => line.includes("emulator-5554")));
  assert.equal(
    (await store.listRegressionTasks(runtime.project.rootDir)).length,
    1,
    "dry-run 不写库"
  );

  const created = await runCli(runtime, [
    "task",
    "rerun",
    task.id,
    "--run-id",
    isoRun.id,
    "--scope",
    "affected",
    "--json"
  ]);
  assert.equal(created.code, 0, created.errors.join("\n"));
  const payload = JSON.parse(created.logs.join("\n"));
  assert.equal(payload.sourceTaskId, task.id);
  assert.equal(payload.runId, isoRun.id);
  assert.equal(payload.scope, "affected");
  assert.deepEqual([...payload.task.caseIds].sort(), ["case-1", "case-2"], "首因 + 隔离跳过");
  assert.deepEqual(payload.task.platforms, ["android"]);
  assert.equal(payload.task.deviceSerial, "emulator-5554");
  assert.equal(payload.task.targetHostId, "h-1");
  assert.equal(payload.task.baseline, "latest");
  assert.deepEqual(payload.task.refs, [
    { caseSetId: task.refs[0].caseSetId, featureKey: task.refs[0].featureKey }
  ]);
  const audit = await store.listAudit(runtime.project.rootDir, { domain: "suite" });
  assert.ok(
    audit.some(
      (event) =>
        event.action === "action.tasks.rerun" &&
        event.refs.runId === isoRun.id &&
        event.refs.rerunScope === "affected" &&
        event.refs.resultTaskId === payload.task.id
    ),
    "审计记录批次/范围/新任务"
  );

  const plainRun = await recordTargetedRun(
    store,
    runtime.project.rootDir,
    task,
    {
      firstCause: {
        kind: "first-failure",
        caseId: "case-3",
        name: "失败",
        status: "failed",
        traceId: null,
        reason: "断言未命中",
        failureDomain: null,
        failureConfidence: null,
        blockedPage: null,
        stalled: null,
        skippedCaseIds: []
      }
    },
    [{ caseId: "case-3", status: "failed" }]
  );
  const firstOnly = await runCli(runtime, [
    "task",
    "rerun",
    task.id,
    "--run-id",
    plainRun.id,
    "--scope",
    "first-cause",
    "--json"
  ]);
  assert.equal(firstOnly.code, 0, firstOnly.errors.join("\n"));
  assert.deepEqual(JSON.parse(firstOnly.logs.join("\n")).task.caseIds, ["case-3"]);
  const affectedPlain = await runCli(runtime, [
    "task",
    "rerun",
    task.id,
    "--run-id",
    plainRun.id,
    "--scope",
    "affected"
  ]);
  assert.equal(affectedPlain.code, 2);
  assert.match(affectedPlain.errors.join("\n"), /级联隔离/);

  const missingRun = await runCli(runtime, [
    "task",
    "rerun",
    task.id,
    "--run-id",
    "nope",
    "--scope",
    "first-cause"
  ]);
  assert.equal(missingRun.code, 2);
  assert.match(missingRun.errors.join("\n"), /未找到批次/);

  const badScope = await runCli(runtime, [
    "task",
    "rerun",
    task.id,
    "--run-id",
    isoRun.id,
    "--scope",
    "all"
  ]);
  assert.equal(badScope.code, 2);
  assert.match(badScope.errors.join("\n"), /用法/);
});

test("suite run --task：绑定设备严格匹配（其它/多设备/平台不符均 exit 2）", async () => {
  const { runtime, store } = await setupTaskProject({
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "completed" } }
  });
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const task = (await store.listRegressionTasks(runtime.project.rootDir))[0];
  await store.updateRegressionTask(runtime.project.rootDir, task.id, {
    deviceSerial: "emulator-5554"
  });

  const wrong = await runCli(runtime, ["run", "--task", task.id, "--device", "emulator-5555"]);
  assert.equal(wrong.code, 2);
  assert.match(wrong.errors.join("\n"), /已绑定设备 emulator-5554/);

  const multi = await runCli(runtime, [
    "run",
    "--task",
    task.id,
    "--device",
    "emulator-5554",
    "--device",
    "emulator-5555"
  ]);
  assert.equal(multi.code, 2);
  assert.match(multi.errors.join("\n"), /只允许 --device emulator-5554/);

  await store.updateRegressionTask(runtime.project.rootDir, task.id, {
    deviceSerial: "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
  });
  const platformMismatch = await runCli(runtime, [
    "run",
    "--task",
    task.id,
    "--device",
    "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE"
  ]);
  assert.equal(platformMismatch.code, 2);
  assert.match(platformMismatch.errors.join("\n"), /不在任务平台/);

  await store.updateRegressionTask(runtime.project.rootDir, task.id, {
    deviceSerial: "emulator-5554"
  });
  const ok = await runCli(runtime, ["run", "--task", task.id, "--device", "emulator-5554"]);
  assert.equal(ok.code, 0, ok.errors.join("\n"));
});

test("suite report --task：首因摘要、隔离跳过行与定向重跑建议命令", async () => {
  const { runtime, store } = await setupTaskProject();
  await runCli(runtime, ["task", "create", "--ref", "f-登录-aaaa1111", "--platform", "android"]);
  const task = (await store.listRegressionTasks(runtime.project.rootDir))[0];
  const run = await recordTargetedRun(
    store,
    runtime.project.rootDir,
    task,
    {
      firstCause: {
        kind: "isolation",
        caseId: "case-1",
        name: "阻塞",
        status: "failed",
        traceId: "trace-iso",
        reason: "系统弹窗未清除",
        failureDomain: "环境",
        failureConfidence: "high",
        blockedPage: { ruleId: "perm-dialog", kind: "permission", summary: "权限弹窗" },
        stalled: null,
        skippedCaseIds: ["case-2"]
      }
    },
    [{ caseId: "case-1", status: "failed" }]
  );

  const report = await runCli(runtime, ["report", "--task", task.id, "--no-save"]);
  assert.equal(report.code, 0, report.errors.join("\n"));
  const text = report.logs.join("\n");
  assert.match(text, /首因线索（观察值，非根因定论；其他失败仍须独立复核）/);
  assert.match(text, /case-1（阻塞）· failed · 系统弹窗未清除/);
  assert.match(text, /阻塞页 perm-dialog（permission）：权限弹窗/);
  assert.match(text, /隔离跳过（未执行）1 条：case-2/);
  assert.match(text, new RegExp(`suite task rerun ${task.id} --run-id ${run.id} --scope first-cause`));
  assert.match(text, new RegExp(`suite task rerun ${task.id} --run-id ${run.id} --scope affected`));
  assert.match(text, /待定 1/, "隔离跳过计入待定，不计失败");

  const json = await runCli(runtime, ["report", "--task", task.id, "--no-save", "--json"]);
  assert.equal(json.code, 0);
  const payload = JSON.parse(json.logs.join("\n"));
  assert.equal(payload.firstCauses.length, 1);
  assert.equal(payload.firstCauses[0].runId, run.id);
  assert.equal(payload.firstCauses[0].cause.caseId, "case-1");
  const skippedRow = payload.cases.find((entry) => entry.caseId === "case-2");
  assert.equal(skippedRow.outcome, "pending");
  assert.equal(skippedRow.ledgerStatus, "isolated-skipped");
  assert.equal(skippedRow.isolationCauseCaseId, "case-1");
});
