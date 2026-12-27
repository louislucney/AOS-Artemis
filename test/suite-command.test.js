import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import ExcelJS from "exceljs";

import { MemoryStore } from "../dist/db/memory.js";
import {
  loadLatestRunManifest,
  loadRunManifest,
  runManifestFileNames
} from "../dist/figma/run-manifest.js";
import { renderTestsWorkbook } from "../dist/figma/test-xlsx.js";
import {
  buildTaskExecutionPlan,
  readTaskExecutionPlan,
  writeTaskExecutionPlan
} from "../dist/figma/task-execution-plan.js";
import { writeSystemDialog } from "../dist/figma/system-dialog-store.js";
import { runSuiteCommand } from "../dist/suite-command.js";
import {
  baseConfig,
  createImage,
  fillRect,
  loadTestRuntime,
  makeTempProject,
  seedCaseSets,
  SuiteProxy,
  toPng
} from "./helpers.js";

function caseEntry(index, overrides = {}) {
  return {
    id: `case-${index}`,
    name: `Case ${index}`,
    screens: ["Home"],
    steps: ["点击「Go」，验证进入「Next」（页面应出现「Done」）"],
    preconditions: ["应用已安装且可正常启动"],
    taskDesc: `run case ${index}（【真实数据】须经真实请求链路，禁止伪造页面/假数据）`,
    ...overrides
  };
}

async function runCli(runtime, args, extra = {}) {
  const logs = [];
  const errors = [];
  const code = await runSuiteCommand(args, {
    buildRuntime: async () => ({ runtime, dispose: async () => {} }),
    log: (line) => logs.push(line),
    errorLog: (line) => errors.push(line),
    ...extra
  });
  return { code, logs, errors };
}

async function setupRun({ cases = [caseEntry(1)], statuses = {}, store, running = true } = {}) {
  const dir = makeTempProject({ config: baseConfig() });
  const projectStore = store ?? new MemoryStore();
  const proxy = new SuiteProxy({ statuses, running });
  const crashCollector = { collect: async () => ({ status: "skipped", reason: "disabled" }) };
  const { runtime } = await loadTestRuntime(dir, {
    proxy,
    store: projectStore,
    crashCollector
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(designDir, { recursive: true });
  if (cases) {
    fs.writeFileSync(path.join(designDir, "tests.json"), JSON.stringify({ flows: cases }));
    fs.writeFileSync(path.join(designDir, "tests.xlsx"), "fake-xlsx");
  }
  return { dir, runtime, store: runtime.store, proxy };
}

function writeStatus(runtime, traceId, payload) {
  const traceDir = runtime.traceDir(traceId);
  fs.mkdirSync(traceDir, { recursive: true });
  fs.writeFileSync(path.join(traceDir, "status.json"), JSON.stringify(payload));
}

const SOFT_SIM = "11111111-1111-1111-1111-111111111111";

function nativeSoftCase() {
  return {
    id: "case-native-soft",
    name: "Native soft assertion",
    screens: ["Home"],
    steps: ["点击「登录」"],
    preconditions: [],
    taskDesc: "native soft case",
    engine: "native",
    engineReason: null,
    exploreSteps: [],
    hintScreens: [],
    scriptProvenance: { asserts: 1, explores: 0 },
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "login_button" },
        expect: { screen: "首页", hints: ["首页"], severity: "soft" }
      }
    ]
  };
}

function installNativeSoftDevice(runtime) {
  let showHome = false;
  runtime.iosDevice = async () => ({
    serial: SOFT_SIM,
    platform: "ios",
    capabilities: { back: "none" },
    async size() {
      return { width: 402, height: 874 };
    },
    async nodes() {
      return showHome
        ? [
            {
              id: "home_title",
              label: "错误页",
              value: "",
              type: "Text",
              rect: { x: 20, y: 40, width: 120, height: 44 }
            }
          ]
        : [
            {
              id: "login_button",
              label: "登录",
              value: "",
              type: "Button",
              rect: { x: 20, y: 200, width: 120, height: 44 }
            }
          ];
    },
    async tap() {
      showHome = true;
    },
    async inputText() {},
    async swipe() {},
    async launch() {},
    async terminate() {
      return true;
    },
    async openUrl() {},
    async screenshot() {
      return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    },
    async handleAlerts() {
      return { handled: 0, tapped: [] };
    }
  });
  return {
    reset: () => {
      showHome = false;
    }
  };
}

test("suite run: all cases pass → exit 0 with preflight and per-case lines", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "completed" } }
  });
  const { code, logs, errors } = await runCli(runtime, ["run"]);
  assert.equal(code, 0);
  assert.equal(logs.filter((line) => line.startsWith("[PASS]")).length, 2);
  assert.ok(logs.some((line) => line.startsWith("预检:")));
  assert.ok(logs.some((line) => line.startsWith("结果: pass 2 / fail 0")));
  assert.ok(!logs.some((line) => line.startsWith("阻塞页:")), "无阻塞证据不展示恢复统计");
  assert.deepEqual(errors, []);
});

test("suite run: failure keeps classification and hints at evidence", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": {
        status: "failed",
        error: "assert mismatch",
        test_summary: {
          task_status: "failed",
          failed_items: [{ item_text: "校验金额", evidence: "expected 42 got 41" }]
        }
      }
    }
  });
  const { code, logs } = await runCli(runtime, ["run"]);
  assert.equal(code, 1);
  assert.ok(logs.some((line) => line.startsWith("[FAIL]") && line.includes("behavior-or-design")));
  assert.ok(logs.some((line) => line.includes("suite evidence trace-2")));
  assert.ok(logs.some((line) => line.startsWith("结果: pass 1 / fail 1")));
  assert.ok(logs.some((line) => line.startsWith("接入检查（按失败证据）")));
  assert.ok(
    logs.some((line) => line.includes("[page-reuse]") && line.includes("trace-2")),
    "行为/页面失败给页面复用检查"
  );
  assert.ok(
    logs.some((line) => line.includes("[rewrite]") && line.includes("trace-2")),
    "行为/页面失败给重写检查"
  );
});

test("suite run: data-environment 失败提醒 API，设备日志附注不算环境", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: {
      "trace-1": {
        status: "failed",
        error: "行動預點載入失敗：网络连接失败；设备日志已采集（1 行，来源 simctl-log）",
        test_summary: {
          task_status: "failed",
          failed_items: [{ item_text: "行動預點", evidence: "页面内容一直未渲染" }]
        }
      }
    }
  });
  const { code, logs } = await runCli(runtime, ["run"]);
  assert.equal(code, 1);
  assert.ok(logs.some((line) => line.includes("[api]") && line.includes("trace-1")));
  assert.ok(logs.some((line) => line.includes("[page-reuse]") && line.includes("trace-1")));
  assert.ok(!logs.some((line) => line.includes("[environment]")), "设备日志附注不得误判为环境失败");
});

test("suite run: missing tests.json exits 2; --json prints the report", async () => {
  const missing = await setupRun({ cases: null });
  const failed = await runCli(missing.runtime, ["run"]);
  assert.equal(failed.code, 2);
  assert.ok(failed.errors.some((line) => line.includes("套件未执行")));

  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const { code, logs } = await runCli(runtime, ["run", "--json"]);
  assert.equal(code, 0);
  const payload = JSON.parse(logs.at(-1));
  assert.equal(payload.ok, true);
  assert.equal(payload.passed, 1);
  assert.match(payload.cases[0].caseId, /^case-/);
  assert.deepEqual(payload.ui, { passed: 0, failed: 0, unverified: 1, notApplicable: 0 });
  assert.equal(payload.cases[0].ui.status, "unverified");
  assert.equal(payload.cases[0].ui.reason, "no-ui-contract");
  assert.equal(payload.readiness.needed, false);
});

test("suite evidence: aggregates failed items and degrades explicitly", async () => {
  const { runtime } = await setupRun({ cases: null });
  writeStatus(runtime, "trace-9", {
    status: "failed",
    test_summary: {
      task_status: "failed",
      failed_items: [{ item_text: "登录", evidence: "请先登录后重试" }]
    }
  });
  const { code, logs } = await runCli(runtime, ["evidence", "trace-9", "--no-save"]);
  assert.equal(code, 0);
  assert.ok(logs.some((line) => line.includes("失败项 1:") && line.includes("请先登录后重试")));
  assert.ok(logs.some((line) => line.startsWith("降级:")));

  const idle = await setupRun({ cases: null, running: false });
  const offline = await runCli(idle.runtime, ["evidence", "ghost", "--no-save"]);
  assert.equal(offline.code, 1);
  assert.ok(offline.logs.some((line) => line.includes("ok=false")));

  const usage = await runCli(runtime, ["evidence"]);
  assert.equal(usage.code, 2);
  assert.ok(usage.errors.some((line) => line.includes("用法:")));
});

class ShotProxy {
  constructor({ shots, serial = "emulator-5554" } = {}) {
    this.shots = shots;
    this.serial = serial;
  }

  isRunning() {
    return true;
  }

  async ensureStarted() {}

  async listTools() {
    return [];
  }

  async callTool(name, args) {
    if (name === "mobile_inspect_trace" && args.action === "view_step_screenshots") {
      const entry = this.shots[args.step_number];
      if (!entry) {
        return { content: [{ type: "text", text: JSON.stringify({ error: "no screenshot" }) }] };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              device_serial: this.serial,
              step_number: args.step_number,
              before_screenshot: entry.pre ?? null,
              after_screenshot: entry.post ?? null
            })
          }
        ]
      };
    }
    return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
  }

  status() {
    return { running: true, pid: 1, restarts: 0, lastError: null, stderrTail: [], fingerprint: null };
  }

  async markForRestart() {}

  async dispose() {}

  disposeSync() {}
}

test("suite baseline: save/compare lifecycle with --fail-on gating", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const shotPath = path.join(dir, "step-post.png");
  const page = (withSquare) => {
    const image = createImage(390, 844);
    if (withSquare) fillRect(image, 40, 80, 120, 60, [30, 64, 175, 255]);
    return toPng(image);
  };
  fs.writeFileSync(shotPath, page(true));
  const { runtime } = await loadTestRuntime(dir, {
    proxy: new ShotProxy({ shots: { 2: { post: shotPath } } })
  });

  const saved = await runCli(runtime, ["baseline", "save", "--case", "case-1", "--step", "2", "--trace", "trace-1"]);
  assert.equal(saved.code, 0);
  assert.ok(saved.logs.some((line) => line.startsWith("已保存基线")));

  const same = await runCli(runtime, [
    "baseline",
    "compare",
    "--case",
    "case-1",
    "--step",
    "2",
    "--trace",
    "trace-1",
    "--fail-on",
    "any"
  ]);
  assert.equal(same.code, 0);
  assert.ok(same.logs.some((line) => line.includes("新出现 0")));

  fs.writeFileSync(shotPath, page(false));
  const regressed = await runCli(runtime, [
    "baseline",
    "compare",
    "--case",
    "case-1",
    "--step",
    "2",
    "--trace",
    "trace-1",
    "--fail-on",
    "any"
  ]);
  assert.equal(regressed.code, 2);
  assert.ok(regressed.logs.some((line) => /新出现 [1-9]/.test(line)));

  const invalid = await runCli(runtime, ["baseline", "save", "--case", "case-1"]);
  assert.equal(invalid.code, 2);
});

test("suite report: 文本两分支都打印设计源警告；JSON 结构不变", async () => {
  const { runtime, store } = await setupRun({ cases: null });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(
    path.join(designDir, "tests.json"),
    JSON.stringify({
      flows: [],
      designWarnings: [
        { code: "pen-no-interactions", message: "未检测到交互线索" },
        { code: "screenshot-missing", message: "首页截图缺失" }
      ],
      designWarningsSummary: {
        available: true,
        total: 2,
        byCode: { "pen-no-interactions": 1, "screenshot-missing": 1 },
        codes: ["pen-no-interactions", "screenshot-missing"]
      }
    })
  );
  const { sets } = await seedCaseSets(store, runtime.project.rootDir, designDir);
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: sets[0].id, featureKey: "f-old" }],
    platforms: ["android"],
    baseline: "none",
    createdBy: "test"
  });

  const normal = await runCli(runtime, ["report", "--no-sync", "--no-save"]);
  assert.equal(normal.code, 0);
  assert.ok(
    normal.logs.some((line) =>
      line.startsWith("设计源警告: 2 条（pen-no-interactions、screenshot-missing）")
    ),
    normal.logs.join("\n")
  );

  const taskReport = await runCli(runtime, ["report", "--task", task.id, "--no-save"]);
  assert.equal(taskReport.code, 0);
  assert.ok(
    taskReport.logs.some((line) =>
      line.startsWith("设计源警告: 2 条（pen-no-interactions、screenshot-missing）")
    ),
    taskReport.logs.join("\n")
  );

  const json = await runCli(runtime, ["report", "--no-sync", "--no-save", "--json"]);
  assert.equal(json.code, 0);
  const payload = JSON.parse(json.logs.at(-1));
  assert.equal(payload.designWarnings.total, 2);
  assert.deepEqual(payload.designWarnings.codes, [
    "pen-no-interactions",
    "screenshot-missing"
  ]);

  const bare = await setupRun({ cases: null });
  const bareReport = await runCli(bare.runtime, ["report", "--no-sync", "--no-save"]);
  assert.equal(bareReport.code, 0);
  assert.ok(
    bareReport.logs.some((line) => line.startsWith("设计源警告: 不可用")),
    bareReport.logs.join("\n")
  );
});

test("suite report/feedback: ledger-derived artifacts and suggestions", async () => {
  const store = new MemoryStore();
  const { dir, runtime } = await setupRun({
    cases: [
      caseEntry(1),
      caseEntry(2, {
        name: "我的 → 登录",
        screens: ["我的", "登录"],
        preconditions: ["应用已安装且可正常启动", "「登录」需要有效账号可完成登录"]
      })
    ],
    store
  });
  writeStatus(runtime, "trace-1", { status: "completed" });
  writeStatus(runtime, "trace-2", {
    status: "failed",
    test_summary: {
      task_status: "failed",
      failed_items: [{ item_text: "登录", evidence: "请先登录后重试" }]
    }
  });
  for (const [traceId, caseId] of [
    ["trace-1", "case-1"],
    ["trace-2", "case-2"]
  ]) {
    await store.recordTask({
      rootPath: dir,
      traceId,
      caseId,
      status: traceId === "trace-1" ? "completed" : "failed",
      taskDesc: `run ${caseId}`,
      finishedAt: "2026-10-02T00:00:20.000Z"
    });
  }

  const report = await runCli(runtime, ["report", "--no-sync", "--stamp", "cli", "--json"]);
  assert.equal(report.code, 0);
  const reportPayload = JSON.parse(report.logs.at(-1));
  assert.equal(reportPayload.total, 2);
  assert.equal(reportPayload.passed, 1);
  assert.equal(reportPayload.failed, 1);
  assert.ok(fs.existsSync(reportPayload.saved.xlsx));
  assert.ok(fs.existsSync(reportPayload.saved.junit));
  assert.match(fs.readFileSync(reportPayload.saved.junit, "utf-8"), /<testsuites tests="2"/);

  const feedback = await runCli(runtime, ["feedback", "--min-failures", "1", "--json"]);
  assert.equal(feedback.code, 0);
  const feedbackPayload = JSON.parse(feedback.logs.at(-1));
  assert.ok(feedbackPayload.suggestions.some((suggestion) => suggestion.kind === "data"));
  assert.ok(feedbackPayload.suggestions.every((suggestion) => Array.isArray(suggestion.traceIds)));
});

test("suite report --update-tests: 回填执行结果 sheet，失败时 exit 1", async () => {
  const { runtime, store } = await setupRun({
    cases: [{ ...caseEntry(1), displayId: "TC_000001", expectations: [] }]
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.writeFileSync(
    path.join(designDir, "tests.xlsx"),
    await renderTestsWorkbook(
      [{ ...caseEntry(1), displayId: "TC_000001", expectations: [] }],
      {
        source: "test",
        generatedAt: "2026-10-26T00:00:00Z",
        counts: { cases: 1, screens: 1, edges: 1 }
      }
    )
  );
  writeStatus(runtime, "trace-1", { status: "completed" });
  await store.recordTask({
    rootPath: runtime.project.rootDir,
    traceId: "trace-1",
    caseId: "case-1",
    status: "completed",
    taskDesc: "run case 1",
    finishedAt: "2026-10-26T00:00:20.000Z"
  });
  await store.recordSuiteRun({
    rootPath: runtime.project.rootDir,
    run: {
      runId: "run-1",
      trigger: "cli",
      regressionTaskId: null,
      caseSetId: null,
      featureKey: null,
      featureName: null,
      platform: "android",
      device: "emulator-5554",
      appVersion: null,
      runner: null,
      status: "completed",
      startedAt: "2026-10-26T00:00:00.000Z",
      finishedAt: "2026-10-26T00:00:20.000Z",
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
        featureKey: null,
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
  });

  const result = await runCli(runtime, [
    "report",
    "--no-sync",
    "--no-save",
    "--update-tests",
    "--json"
  ]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.logs.at(-1));
  assert.equal(payload.testsUpdated.rows, 1);
  assert.equal(payload.testsUpdated.historyRows, 1);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path.join(designDir, "tests.xlsx"));
  const sheet = workbook.getWorksheet("执行结果");
  assert.ok(sheet);
  assert.equal(sheet.getRow(2).getCell(2).value, "TC_000001");
  assert.equal(sheet.getRow(2).getCell(5).value, "passed");
  const cross = workbook.getWorksheet("跨端对比");
  assert.ok(cross);
  assert.equal(cross.getRow(2).getCell(6).value, "passed");
  assert.equal(cross.getRow(2).getCell(7).value, "Android:新增");

  fs.rmSync(path.join(designDir, "tests.xlsx"));
  const missing = await runCli(runtime, [
    "report",
    "--no-sync",
    "--no-save",
    "--update-tests",
    "--json"
  ]);
  assert.equal(missing.code, 1);
  const missingPayload = JSON.parse(missing.logs.at(-1));
  assert.match(missingPayload.testsUpdateError, /未找到 tests.xlsx/);
});

test("suite text-weight-calibrate: CLI JSON, strict and missing manifest exits", async () => {
  const { dir, runtime } = await setupRun({ cases: null });
  const bars = (stroke, shift = 0) => {
    const image = createImage(120, 40);
    for (let index = 0; index < 6; index += 1) {
      fillRect(image, 10 + index * 18 + shift, 8, stroke, 24, [0, 0, 0, 255]);
    }
    return toPng(image);
  };
  fs.writeFileSync(path.join(dir, "regular.png"), bars(1));
  fs.writeFileSync(path.join(dir, "bold.png"), bars(3));
  fs.writeFileSync(path.join(dir, "shifted.png"), bars(3, 40));
  fs.writeFileSync(
    path.join(dir, "calibration.json"),
    JSON.stringify({
      pairs: [
        { design: "regular.png", device: "bold.png", expected: "heavier" },
        { design: "regular.png", device: "regular.png", expected: "similar" },
        { design: "regular.png", device: "shifted.png", expected: "similar" }
      ]
    })
  );

  const normal = await runCli(runtime, [
    "text-weight-calibrate",
    "--manifest",
    "calibration.json",
    "--json",
    "--no-save"
  ]);
  assert.equal(normal.code, 0);
  const payload = JSON.parse(normal.logs.at(-1));
  assert.equal(payload.total, 3);
  assert.equal(payload.checked, 2);
  assert.equal(payload.unverified, 1);

  const strict = await runCli(runtime, [
    "text-weight-calibrate",
    "--manifest",
    "calibration.json",
    "--json",
    "--no-save",
    "--strict"
  ]);
  assert.equal(strict.code, 1, "strict 把 unverified 判失败");

  const missing = await runCli(runtime, [
    "text-weight-calibrate",
    "--manifest",
    "missing.json",
    "--json",
    "--no-save"
  ]);
  assert.equal(missing.code, 2);
  assert.ok(JSON.parse(missing.logs.at(-1)).errors.length > 0);
});

test("suite reference-calibrate: CLI JSON, strict and missing manifest exits", async () => {
  const { dir, runtime } = await setupRun({ cases: null });
  const white = createImage(120, 240, [255, 255, 255, 255]);
  const changed = createImage(120, 240, [255, 255, 255, 255]);
  fillRect(changed, 20, 60, 80, 100, [0, 0, 0, 255]);
  fs.writeFileSync(path.join(dir, "white.png"), toPng(white));
  fs.writeFileSync(path.join(dir, "changed.png"), toPng(changed));
  fs.writeFileSync(
    path.join(dir, "reference-calibration.json"),
    JSON.stringify({
      pairs: [
        { name: "clean", reference: "white.png", device: "white.png", expected: "passed" },
        { name: "changed", reference: "white.png", device: "changed.png", expected: "failed" }
      ]
    })
  );
  fs.writeFileSync(
    path.join(dir, "reference-impossible.json"),
    JSON.stringify({
      pairs: [
        { name: "clean", reference: "white.png", device: "white.png", expected: "passed" },
        { name: "impossible", reference: "white.png", device: "white.png", expected: "failed" }
      ]
    })
  );

  const normal = await runCli(runtime, [
    "reference-calibrate",
    "--manifest",
    "reference-calibration.json",
    "--json",
    "--no-save"
  ]);
  assert.equal(normal.code, 0);
  const payload = JSON.parse(normal.logs.at(-1));
  assert.equal(payload.total, 2);
  assert.equal(payload.checked, 2);
  assert.equal(payload.best.missed, 0);
  assert.ok(payload.recommendedEnv?.AOS_L2_PIXEL_THRESHOLD);

  const strict = await runCli(runtime, [
    "reference-calibrate",
    "--manifest",
    "reference-impossible.json",
    "--json",
    "--no-save",
    "--strict"
  ]);
  assert.equal(strict.code, 1, "strict 把漏报判失败");

  const missing = await runCli(runtime, [
    "reference-calibrate",
    "--manifest",
    "missing.json",
    "--json",
    "--no-save"
  ]);
  assert.equal(missing.code, 2);
  assert.ok(JSON.parse(missing.logs.at(-1)).errors.length > 0);
});

function verdictRun(overrides = {}) {
  return {
    trigger: "cli",
    regressionTaskId: null,
    caseSetId: "cs-1",
    featureKey: "f-login",
    featureName: "登录",
    platform: "android",
    device: "emulator-5554",
    appVersion: null,
    runner: null,
    status: "failed",
    startedAt: "2026-10-14T10:00:00.000Z",
    finishedAt: "2026-10-14T10:05:00.000Z",
    total: 1,
    passed: 0,
    failed: 1,
    flaky: 0,
    quarantined: 0,
    failureDomains: { 用例缺陷: 1 },
    gateResult: "fail",
    exitCode: 1,
    manifestPath: null,
    comparison: null,
    ...overrides
  };
}

function verdictCase(caseId, verdict, extra = {}) {
  return {
    caseId,
    name: extra.name ?? `Case ${caseId}`,
    featureKey: "f-login",
    platform: "android",
    status: "failed",
    traceId: null,
    failureDomain: "用例缺陷",
    failureConfidence: "medium",
    failureReason: "断言未命中",
    durationMs: null,
    quarantined: false,
    flaky: false,
    verdict,
    verdictBy: verdict === null ? null : "alice",
    verdictAt: verdict === null ? null : "2026-10-14T12:00:00.000Z",
    verdictNote: null,
    jiraIssueKey: extra.jiraKey ?? null
  };
}

async function recordVerdictExits(store, dir) {
  await store.recordSuiteRun({
    rootPath: dir,
    createdAt: "2026-10-14T10:05:00.000Z",
    run: verdictRun(),
    cases: [verdictCase("case-1", "case-defect"), verdictCase("case-4", "execution-deviation")]
  });
  await store.recordSuiteRun({
    rootPath: dir,
    createdAt: "2026-10-14T10:06:00.000Z",
    run: verdictRun({ caseSetId: "cs-2", featureKey: "f-settings", featureName: "设置" }),
    cases: [verdictCase("case-2", "case-defect")]
  });
  await store.recordSuiteRun({
    rootPath: dir,
    createdAt: "2026-10-14T10:07:00.000Z",
    run: verdictRun({ caseSetId: "cs-3", featureKey: "f-order", featureName: "下单" }),
    cases: [verdictCase("case-3", "app-defect", { jiraKey: "AOS-9" })]
  });
}

test("suite feedback: exports verdict exits (JSON + text) and empty state", async () => {
  const store = new MemoryStore();
  const { dir, runtime } = await setupRun({ cases: [caseEntry(1)], store });
  await recordVerdictExits(store, dir);

  const json = await runCli(runtime, ["feedback", "--json"]);
  assert.equal(json.code, 0);
  const payload = JSON.parse(json.logs.at(-1));
  assert.equal(payload.exits.caseDefects.length, 2);
  assert.deepEqual(payload.exits.caseDefects.map((entry) => entry.caseId), ["case-1", "case-2"]);
  assert.equal(payload.exits.appDefects[0].jiraKey, "AOS-9");
  assert.equal(payload.exits.environment[0].count, 1);

  const text = await runCli(runtime, ["feedback"]);
  assert.equal(text.code, 0);
  assert.ok(text.logs.includes("出口清单（按最新裁决）："));
  assert.ok(text.logs.includes("- 案例问题：2 条（功能：登录、设置）"));
  assert.ok(text.logs.includes("- 执行偏差：1 条（设备：emulator-5554(1)）"));
  assert.ok(text.logs.includes("- 应用缺陷：1 条（已建单 1）"));

  const empty = await setupRun({ cases: [caseEntry(1)] });
  const emptyText = await runCli(empty.runtime, ["feedback"]);
  assert.equal(emptyText.code, 0);
  assert.ok(emptyText.logs.includes("出口清单为空（暂无已裁决失败）。"));
});

test("suite help and unknown subcommands", async () => {
  const { runtime } = await setupRun({ cases: null });
  const help = await runCli(runtime, ["help"]);
  assert.equal(help.code, 0);
  assert.ok(help.logs.some((line) => line.includes("mobile-testing-mcp suite")));

  const unknown = await runCli(runtime, ["nope"]);
  assert.equal(unknown.code, 2);
  assert.ok(unknown.errors.some((line) => line.includes('未知 suite 子命令 "nope"')));
});

test("suite bare: 2＋用法（现状锁定）", async () => {
  const { runtime } = await setupRun({ cases: null });
  const { code, logs } = await runCli(runtime, []);
  assert.equal(code, 2);
  assert.ok(logs.some((line) => line.includes("mobile-testing-mcp suite")));
});

test("suite run --help: 只打印用法、不执行", async () => {
  const { runtime } = await setupRun({ cases: null });
  const { code, logs } = await runCli(runtime, ["run", "--help"]);
  assert.equal(code, 0);
  assert.ok(logs.some((line) => line.includes("mobile-testing-mcp suite")));
  assert.equal(logs.some((line) => line.includes("套件:")), false, "不得走执行路径");
});

function writeErrorCodes(runtime, codes) {
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(path.join(designDir, "error-codes.json"), JSON.stringify({ version: 1, codes }));
}

test("suite api-errors: injected collector matches the registry and persists the artifact", async () => {
  const { runtime } = await setupRun({ cases: null });
  writeErrorCodes(runtime, {
    AUTH_401: {
      match: "HTTP\\s*401",
      handler: "relogin",
      expect: "跳转登录页",
      handledPattern: "AuthInterceptor"
    }
  });
  writeStatus(runtime, "trace-9", {
    status: "failed",
    device_serial: "emulator-5554",
    start_time: 1000,
    end_time: 1010
  });
  const requests = [];
  const collector = async (request) => {
    requests.push(request);
    return {
      status: "ok",
      serial: "emulator-5554",
      clockWarning: false,
      text: "10-02 04:11:42.319  1000  1000 E Api: HTTP 401 Unauthorized"
    };
  };

  const first = await runCli(runtime, ["api-errors", "trace-9"], { logcatCollector: collector });
  assert.equal(first.code, 0);
  assert.equal(requests[0].serial, "emulator-5554");
  assert.equal(requests[0].windowStartMs, 1000 * 1000);
  assert.ok(first.logs.some((line) => line.includes("AUTH_401 unhandled ×1 handler=relogin")));
  const artifactPath = path.join(runtime.traceDir("trace-9"), "api-errors.json");
  assert.ok(fs.existsSync(artifactPath));
  assert.equal(JSON.parse(fs.readFileSync(artifactPath, "utf-8")).errors[0].code, "AUTH_401");

  const noRegistry = await setupRun({ cases: null });
  const missing = await runCli(noRegistry.runtime, ["api-errors", "trace-9"], {});
  assert.equal(missing.code, 2);
  assert.ok(missing.errors.some((line) => line.includes("注册表")));

  const noStatus = await runCli(runtime, ["api-errors", "ghost"], { logcatCollector: collector });
  assert.equal(noStatus.code, 1);
  assert.ok(noStatus.errors.some((line) => line.includes("时间窗")));
});

test("suite run: --fail-on api-error blocks and prints the API note", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: {
      "trace-1": {
        status: "completed",
        device_serial: "emulator-5554",
        start_time: 1000,
        end_time: 1010
      }
    }
  });
  writeErrorCodes(runtime, {
    AUTH_401: {
      match: "HTTP\\s*401",
      handler: "relogin",
      handledPattern: "AuthInterceptor"
    }
  });
  const collector = async () => ({
    status: "ok",
    serial: "emulator-5554",
    clockWarning: false,
    text: "10-02 04:11:42.319  1000  1000 E Api: HTTP 401 Unauthorized"
  });

  const report = await runCli(runtime, ["run", "--fail-on", "api-error"], {
    logcatCollector: collector
  });
  assert.equal(report.code, 1);
  assert.ok(report.logs.some((line) => line.includes("API 错误 AUTH_401(unhandled)")));
  assert.ok(report.logs.some((line) => line.includes("失败域 api-error")));
});

test("suite api-errors: iOS UDID 走 simctl 采集并标注 source", async () => {
  const { runtime } = await setupRun({ cases: null });
  writeErrorCodes(runtime, {
    AUTH_401: {
      match: "HTTP\\s*401",
      handler: "relogin"
    }
  });
  writeStatus(runtime, "ios-1234", {
    status: "failed",
    platform: "ios",
    device_serial: "65584900-E161-4125-8928-587499DD6457",
    start_time: 1000,
    end_time: 1010
  });
  const requests = [];
  const iosCollector = async (request) => {
    requests.push(request);
    return { status: "ok", serial: request.serial, text: "HTTP 401 Unauthorized" };
  };
  const result = await runCli(runtime, ["api-errors", "ios-1234", "--app", "com.example.MyApp"], {
    iosLogCollector: iosCollector
  });
  assert.equal(result.code, 0);
  assert.equal(requests[0].processName, "MyApp");
  const artifact = JSON.parse(
    fs.readFileSync(path.join(runtime.traceDir("ios-1234"), "api-errors.json"), "utf-8")
  );
  assert.equal(artifact.source, "simctl-log");
  assert.equal(artifact.errors[0].code, "AUTH_401");
});

test("suite api-errors: 真机 UDID 走 idevicesyslog 并标注 source", async () => {
  const { runtime } = await setupRun({ cases: null });
  writeErrorCodes(runtime, {
    AUTH_401: {
      match: "HTTP\\s*401",
      handler: "relogin"
    }
  });
  writeStatus(runtime, "ios-2345", {
    status: "failed",
    platform: "ios",
    device_serial: "00008110-0000000000000000",
    start_time: 1000,
    end_time: 1010
  });
  const iosCollector = async (request) => ({
    status: "ok",
    serial: request.serial,
    text: "HTTP 401 Unauthorized"
  });
  const result = await runCli(runtime, ["api-errors", "ios-2345"], { iosLogCollector: iosCollector });
  assert.equal(result.code, 0);
  const artifact = JSON.parse(
    fs.readFileSync(path.join(runtime.traceDir("ios-2345"), "api-errors.json"), "utf-8")
  );
  assert.equal(artifact.source, "idevicesyslog");
  assert.equal(artifact.errors[0].code, "AUTH_401");
});

test("suite run --fail-on-uncovered: exits 2 on uncovered flow, 0 when fully covered", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "completed" } }
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  const writeFlows = (payload) =>
    fs.writeFileSync(path.join(designDir, "flows.json"), JSON.stringify(payload), "utf-8");

  writeFlows({
    screens: [
      { id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] },
      { id: "2", name: "Orphan", suggestedRoute: "/orphan", childNames: [], textHints: [] }
    ],
    edges: []
  });
  const gated = await runCli(runtime, ["run", "--fail-on-uncovered"]);
  assert.equal(gated.code, 2);
  assert.ok(gated.errors.some((line) => line.includes("流程未完整覆盖")));
  assert.ok(gated.logs.some((line) => line.startsWith("[PASS]")));

  writeFlows({
    screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
    edges: [{ from: { name: "Home" }, to: { name: "Home" } }]
  });
  const clean = await runCli(runtime, ["run", "--fail-on-uncovered"]);
  assert.equal(clean.code, 0);
  assert.deepEqual(clean.errors, []);
});

test("suite run --fail-on-uncovered: custom tests path is validated; missing flows.json fails closed", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "completed" } }
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  const qaDir = path.join(runtime.project.rootDir, "qa");
  fs.mkdirSync(qaDir, { recursive: true });
  fs.writeFileSync(
    path.join(qaDir, "tests.json"),
    JSON.stringify({ flows: [caseEntry(1)] }),
    "utf-8"
  );
  fs.writeFileSync(path.join(qaDir, "tests.xlsx"), "fake-xlsx");

  const missingFlows = await runCli(runtime, ["run", "--tests", "qa/tests.json", "--fail-on-uncovered"]);
  assert.equal(missingFlows.code, 2);
  assert.ok(missingFlows.errors.some((line) => line.includes("缺 flows.json")));

  fs.writeFileSync(
    path.join(designDir, "flows.json"),
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: []
    }),
    "utf-8"
  );
  const okRun = await runCli(runtime, ["run", "--tests", "qa/tests.json", "--fail-on-uncovered"]);
  assert.equal(okRun.code, 0);
  assert.ok(okRun.logs.some((line) => line.startsWith("预检:")));
  assert.deepEqual(okRun.errors, []);
});

test("suite run --fail-on-uncovered: execution failure is reported before coverage issue", async () => {
  const { runtime } = await setupRun({ cases: null });
  const result = await runCli(runtime, ["run", "--fail-on-uncovered"]);
  assert.equal(result.code, 2);
  const executionIndex = result.errors.findIndex((line) => line.includes("套件未执行"));
  const coverageIndex = result.errors.findIndex((line) => line.includes("流程覆盖校验不可用"));
  assert.ok(executionIndex >= 0, "execution failure line present");
  assert.ok(coverageIndex >= 0, "coverage issue line present");
  assert.ok(executionIndex < coverageIndex, "execution failure comes first");
});

test("suite check: static coverage without device (0 complete, 2 uncovered/missing flows)", async () => {
  const { runtime, proxy } = await setupRun({ cases: [caseEntry(1)], statuses: {} });
  const designDir = path.join(runtime.configDirAbs, "design");
  const writeFlows = (payload) =>
    fs.writeFileSync(path.join(designDir, "flows.json"), JSON.stringify(payload), "utf-8");

  writeFlows({
    screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
    edges: []
  });
  const complete = await runCli(runtime, ["check"]);
  assert.equal(complete.code, 0);
  assert.ok(complete.logs.some((line) => line.includes("结论: 完整")));

  const jsonRun = await runCli(runtime, ["check", "--json"]);
  assert.equal(jsonRun.code, 0);
  assert.equal(JSON.parse(jsonRun.logs[0]).ok, true);
  assert.equal(proxy.calls.length, 0, "check never touches the device proxy");

  writeFlows({
    screens: [
      { id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] },
      { id: "2", name: "Orphan", suggestedRoute: "/orphan", childNames: [], textHints: [] }
    ],
    edges: []
  });
  const incomplete = await runCli(runtime, ["check"]);
  assert.equal(incomplete.code, 2);
  assert.ok(incomplete.errors.some((line) => line.includes("流程未完整覆盖")));

  fs.rmSync(path.join(designDir, "flows.json"));
  const missing = await runCli(runtime, ["check"]);
  assert.equal(missing.code, 2);
  assert.ok(missing.errors.some((line) => line.includes("缺 flows.json")));
});

test("suite check --strict: weak assertions gate when requested; explore steps stay exempt", async () => {
  const { runtime } = await setupRun({
    cases: [
      caseEntry(1, {
        screens: ["Home"],
        steps: ["进入首页"],
        expectations: [
          { screen: null, hints: [], provenance: "explicit", confidence: "high", kind: "assert" }
        ]
      })
    ]
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.writeFileSync(
    path.join(designDir, "flows.json"),
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: []
    }),
    "utf-8"
  );

  const relaxed = await runCli(runtime, ["check"]);
  assert.equal(relaxed.code, 0);
  assert.ok(relaxed.logs.some((line) => line.includes("弱用例 1")));

  const strict = await runCli(runtime, ["check", "--strict"]);
  assert.equal(strict.code, 2);
  assert.ok(strict.errors.some((line) => line.includes("--strict 门禁未通过")));
  assert.ok(strict.errors.some((line) => line.includes("弱断言 1 条")));

  const exploreCase = caseEntry(2, {
    screens: ["Home"],
    steps: [
      "探索到达「Next」（来源未确认）：自行尝试触发通往该页的交互，记录实际路径与页面变化；不参与断言判定"
    ],
    expectations: [
      { screen: "Next", hints: [], provenance: "inferred", confidence: "low", kind: "explore" }
    ]
  });
  fs.writeFileSync(path.join(designDir, "tests.json"), JSON.stringify({ flows: [exploreCase] }));
  fs.writeFileSync(path.join(designDir, "tests.xlsx"), "fake-xlsx");

  const exploreStrict = await runCli(runtime, ["check", "--strict"]);
  assert.equal(exploreStrict.code, 0, "explore steps are exempt from --strict");
});

test("suite check: 三件套与真实数据约束门禁（缺 xlsx / xlsx 过期 / 缺标记 → exit 2）", async () => {
  const { runtime } = await setupRun({ cases: [caseEntry(1)] });
  const designDir = path.join(runtime.configDirAbs, "design");
  const testsPath = path.join(designDir, "tests.json");
  const xlsxPath = path.join(designDir, "tests.xlsx");
  fs.writeFileSync(
    path.join(designDir, "flows.json"),
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: []
    }),
    "utf-8"
  );

  const ok = await runCli(runtime, ["check"]);
  assert.equal(ok.code, 0, "三件套与真实数据标记齐备时通过");

  // 缺真实数据标记
  fs.writeFileSync(
    testsPath,
    JSON.stringify({ flows: [caseEntry(1, { taskDesc: "run case 1" })] })
  );
  fs.writeFileSync(xlsxPath, "fake-xlsx");
  const noPolicy = await runCli(runtime, ["check"]);
  assert.equal(noPolicy.code, 2);
  assert.ok(noPolicy.errors.some((line) => line.includes("缺少真实数据约束")));

  // 缺 xlsx
  fs.writeFileSync(
    testsPath,
    JSON.stringify({ flows: [caseEntry(1)] })
  );
  fs.rmSync(xlsxPath);
  const noXlsx = await runCli(runtime, ["check"]);
  assert.equal(noXlsx.code, 2);
  assert.ok(noXlsx.errors.some((line) => line.includes("缺少配套 tests.xlsx")));

  // xlsx 早于 tests.json（疑似手改）
  fs.writeFileSync(xlsxPath, "fake-xlsx");
  const older = new Date(Date.now() - 60_000);
  fs.utimesSync(xlsxPath, older, older);
  const stale = await runCli(runtime, ["check"]);
  assert.equal(stale.code, 2);
  assert.ok(stale.errors.some((line) => line.includes("tests.xlsx 早于 tests.json")));
});

test("suite reconcile: list/confirm/reject with exit codes and asset writes", async () => {
  const { runtime } = await setupRun({ cases: [caseEntry(1)] });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.writeFileSync(
    path.join(designDir, "reconciliation.json"),
    JSON.stringify({
      version: 1,
      updatedAt: null,
      edges: [
        {
          from: "Home",
          to: "Next",
          designProvenance: "inferred",
          provenance: "inferred",
          status: "pending",
          traces: [],
          hits: 0,
          lastSeenAt: null,
          review: null
        }
      ]
    })
  );

  const list = await runCli(runtime, ["reconcile", "list"]);
  assert.equal(list.code, 0);
  assert.ok(list.logs.some((line) => line.includes("[pending] Home → Next")));
  assert.ok(list.logs.some((line) => line.includes("汇总: pending 1")));

  const badUsage = await runCli(runtime, ["reconcile", "confirm"]);
  assert.equal(badUsage.code, 2);

  const confirm = await runCli(runtime, [
    "reconcile",
    "confirm",
    "--from",
    "Home",
    "--to",
    "Next",
    "--reviewer",
    "louis"
  ]);
  assert.equal(confirm.code, 0);
  assert.ok(confirm.logs.some((line) => line.includes("human-confirmed")));
  const asset = JSON.parse(
    fs.readFileSync(path.join(designDir, "reconciliation.json"), "utf-8")
  );
  assert.equal(asset.edges[0].status, "confirmed");
  assert.equal(asset.edges[0].review.reviewer, "louis");

  const unknown = await runCli(runtime, ["reconcile", "reject", "--from", "X", "--to", "Y"]);
  assert.equal(unknown.code, 1);
  assert.ok(unknown.errors.some((line) => line.includes("未找到边")));

  const jsonList = await runCli(runtime, ["reconcile", "list", "--json"]);
  assert.equal(jsonList.code, 0);
  assert.equal(JSON.parse(jsonList.logs[0]).counts.confirmed, 1);
});

test("suite check: route drift warning (test screens absent from design, non-blocking)", async () => {
  const { runtime } = await setupRun({ cases: [caseEntry(1, { screens: ["Home", "ObservedOnly"] })] });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.writeFileSync(
    path.join(designDir, "flows.json"),
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: []
    }),
    "utf-8"
  );
  const result = await runCli(runtime, ["check"]);
  assert.equal(result.code, 0);
  assert.ok(result.logs.some((line) => line.includes("路线漂移") && line.includes("ObservedOnly")));
});

test("suite check: 文本与 --json 都显示 designWarnings 摘要", async () => {
  const { runtime } = await setupRun({ cases: [caseEntry(1)] });
  const designDir = path.join(runtime.configDirAbs, "design");
  const flowsPath = path.join(designDir, "flows.json");
  const testsPath = path.join(designDir, "tests.json");
  const xlsxPath = path.join(designDir, "tests.xlsx");
  const base = Date.now();
  fs.writeFileSync(
    flowsPath,
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: [],
      warnings: [{ code: "flow-warn", message: "仅在回退时采用" }]
    }),
    "utf-8"
  );
  fs.writeFileSync(
    testsPath,
    JSON.stringify({
      flows: [caseEntry(1)],
      designWarnings: [
        { code: "pen-no-interactions", message: "无交互数据" },
        { code: "screenshot-missing", message: "缺屏幕截图" }
      ]
    }),
    "utf-8"
  );
  fs.writeFileSync(xlsxPath, "fake-xlsx");
  fs.utimesSync(flowsPath, new Date(base - 60_000), new Date(base - 60_000));
  fs.utimesSync(testsPath, new Date(base), new Date(base));
  fs.utimesSync(xlsxPath, new Date(base), new Date(base));

  const text = await runCli(runtime, ["check"]);
  assert.equal(text.code, 0, "设计源警告不改变退出码");
  const line = text.logs.find((entry) => entry.startsWith("设计源警告:"));
  assert.ok(line, `缺少设计源警告行: ${text.logs.join("\n")}`);
  assert.match(line, /^设计源警告: 2 条（pen-no-interactions、screenshot-missing）/);
  assert.match(line, /来源 tests/);
  assert.match(line, /快照 \d{4}-\d{2}-\d{2}T/);
  assert.doesNotMatch(line, /stale-snapshot/);

  const jsonRun = await runCli(runtime, ["check", "--json"]);
  assert.equal(jsonRun.code, 0);
  const payload = JSON.parse(jsonRun.logs[0]);
  assert.equal(payload.designWarnings.length, 2);
  assert.deepEqual(payload.designWarningSummary.codes, [
    "pen-no-interactions",
    "screenshot-missing"
  ]);
  assert.equal(payload.designWarningSummary.total, 2);
  assert.equal(payload.designWarningSummary.available, true);
  assert.equal(payload.designWarningsSource, "tests");
  assert.equal(payload.designWarningsStale, false);
  assert.ok(!Number.isNaN(Date.parse(payload.designWarningsSnapshotAt)));
});

test("suite check: tests 快照早于 flows → stale-snapshot", async () => {
  const { runtime } = await setupRun({ cases: [caseEntry(1)] });
  const designDir = path.join(runtime.configDirAbs, "design");
  const flowsPath = path.join(designDir, "flows.json");
  const testsPath = path.join(designDir, "tests.json");
  const xlsxPath = path.join(designDir, "tests.xlsx");
  const base = Date.now();
  fs.writeFileSync(
    flowsPath,
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: [],
      warnings: [{ code: "flow-warn", message: "flows 已更新" }]
    }),
    "utf-8"
  );
  fs.writeFileSync(
    testsPath,
    JSON.stringify({
      flows: [caseEntry(1)],
      designWarnings: [{ code: "old-snapshot", message: "生成时的旧警告" }]
    }),
    "utf-8"
  );
  fs.writeFileSync(xlsxPath, "fake-xlsx");
  fs.utimesSync(testsPath, new Date(base), new Date(base));
  fs.utimesSync(xlsxPath, new Date(base), new Date(base));
  fs.utimesSync(flowsPath, new Date(base + 60_000), new Date(base + 60_000));

  const text = await runCli(runtime, ["check"]);
  assert.equal(text.code, 0, "陈旧快照只提示、不阻断");
  const line = text.logs.find((entry) => entry.startsWith("设计源警告:"));
  assert.ok(line, `缺少设计源警告行: ${text.logs.join("\n")}`);
  assert.match(line, /^设计源警告: 1 条（old-snapshot）/);
  assert.match(line, /来源 tests/);
  assert.match(line, /stale-snapshot/);

  const jsonRun = await runCli(runtime, ["check", "--json"]);
  assert.equal(jsonRun.code, 0);
  const payload = JSON.parse(jsonRun.logs[0]);
  assert.equal(payload.designWarningsSource, "tests");
  assert.equal(payload.designWarningsStale, true);
  assert.equal(payload.designWarningSummary.stale, true);
  assert.deepEqual(payload.designWarnings.map((entry) => entry.code), ["old-snapshot"]);
});

test("suite calibrate: aligns xcresult report with the ledger and reports miss rate", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "failed", error: "boom" }
    }
  });
  const run = await runCli(runtime, ["run"]);
  assert.equal(run.code, 1);

  const reportPath = path.join(runtime.project.rootDir, "qa", "xc.json");
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(
    reportPath,
    JSON.stringify({
      tests: [
        { name: "testFlow_case-1()", status: "Passed" },
        { name: "testFlow2_case-2()", status: "Passed" }
      ]
    }),
    "utf-8"
  );

  const result = await runCli(runtime, ["calibrate", "--report", "qa/xc.json", "--json", "--no-save"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.logs[0]);
  assert.equal(payload.agreedPass, 1);
  assert.equal(payload.mcpFalseAlarm, 1);
  assert.equal(payload.missRate, null);
  assert.equal(payload.falseAlarmRate, 0.5);
});

test("suite calibrate: injected xcresult reader and --fail-on-miss gating", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const run = await runCli(runtime, ["run"]);
  assert.equal(run.code, 0);

  const result = await runCli(
    runtime,
    ["calibrate", "--xcresult", "/tmp/fake.xcresult", "--json", "--no-save", "--fail-on-miss"],
    { xcresultReader: async () => ({ tests: [{ name: "test_case-1()", status: "Failed" }] }) }
  );
  assert.equal(result.code, 2);
  const payload = JSON.parse(result.logs[0]);
  assert.equal(payload.mcpMiss, 1);
  assert.equal(payload.missRate, 1);
});

test("suite report: traceability matrix joins design, cases, traces and evidence", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1, { screens: ["Home", "Checkout"] })],
    statuses: { "trace-1": { status: "completed" } }
  });
  await runCli(runtime, ["run"]);
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.writeFileSync(
    path.join(designDir, "flows.json"),
    JSON.stringify({
      screens: [
        { id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] },
        { id: "2", name: "Checkout", suggestedRoute: "/c", childNames: [], textHints: [] },
        { id: "3", name: "Orphan", suggestedRoute: "/o", childNames: [], textHints: [] }
      ],
      edges: [{ from: { name: "Home" }, to: { name: "Checkout" } }]
    }),
    "utf-8"
  );

  const result = await runCli(runtime, ["report", "--json", "--no-save"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.logs[0]);
  assert.deepEqual(payload.traceability.uncoveredScreens, ["Orphan"]);
  const home = payload.traceability.screens.find((entry) => entry.screen === "Home");
  assert.deepEqual(home.caseIds, ["case-1"]);
  assert.deepEqual(home.traceIds, ["trace-1"]);
});

test("suite run --retry: reruns failures for diagnosis; first-run result still gates", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: {
      "trace-1": { status: "failed", error: "transient" },
      "trace-2": { status: "completed" }
    }
  });
  const result = await runCli(runtime, ["run", "--retry", "1"]);
  assert.equal(result.code, 1, "first-run failure still gates");
  assert.ok(
    result.logs.some((line) => line.includes("重试 1 次") && line.includes("flaky，不计首跑")),
    "retry annotation is honest in text output"
  );
});

test("suite run --retry: retry annotation is machine-readable and counters stay first-run", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: {
      "trace-1": { status: "failed", error: "transient" },
      "trace-2": { status: "completed" }
    }
  });
  const result = await runCli(runtime, ["run", "--retry", "1", "--json"]);
  assert.equal(result.code, 1);
  const payload = JSON.parse(result.logs[0]);
  assert.equal(payload.failed, 1, "counters reflect first run");
  assert.equal(payload.passed, 0);
  assert.deepEqual(payload.cases[0].retry, {
    attempts: 1,
    finalStatus: "passed",
    finalTraceId: "trace-2",
    flaky: true
  });
});

test("suite loop --skip-run: static closed-loop report without device (0 complete, 2 uncovered)", async () => {
  const { runtime } = await setupRun({ cases: [caseEntry(1)] });
  const designDir = path.join(runtime.configDirAbs, "design");
  const writeFlows = (payload) =>
    fs.writeFileSync(path.join(designDir, "flows.json"), JSON.stringify(payload), "utf-8");
  writeFlows({
    screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
    edges: []
  });

  const result = await runCli(runtime, ["loop", "--skip-run", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.logs[0]);
  assert.equal(payload.steps.check.issue, null);
  assert.equal(payload.steps.run, null);
  assert.ok(payload.nextActions.length >= 1);
  assert.ok(fs.existsSync(payload.savedTo.json));
  assert.ok(fs.existsSync(payload.savedTo.markdown));
  const markdown = fs.readFileSync(payload.savedTo.markdown, "utf-8");
  assert.match(markdown, /测试闭环报告/);

  writeFlows({
    screens: [
      { id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] },
      { id: "2", name: "Orphan", suggestedRoute: "/orphan", childNames: [], textHints: [] }
    ],
    edges: []
  });
  const incomplete = await runCli(runtime, ["loop", "--skip-run", "--no-save"]);
  assert.equal(incomplete.code, 2);
  assert.ok(incomplete.logs.some((line) => line.includes("未通过")));
});

test("suite loop: runs the loop with execution, feedback and calibration merge", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.writeFileSync(
    path.join(designDir, "flows.json"),
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: []
    }),
    "utf-8"
  );
  const calPath = path.join(runtime.project.rootDir, "qa", "cal.json");
  fs.mkdirSync(path.dirname(calPath), { recursive: true });
  fs.writeFileSync(
    calPath,
    JSON.stringify({
      generatedAt: "2026-10-08T00:00:00.000Z",
      xcSource: "fixture",
      matched: 1,
      mcpMiss: 1,
      mcpFalseAlarm: 0,
      agreedPass: 0,
      agreedFail: 0,
      missRate: 1,
      falseAlarmRate: null,
      cases: [],
      unmatchedXcTests: []
    }),
    "utf-8"
  );

  const result = await runCli(runtime, [
    "loop",
    "--calibration",
    "qa/cal.json",
    "--json",
    "--no-save"
  ]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.logs[0]);
  assert.equal(payload.steps.run.passed, 1);
  assert.equal(payload.steps.feedback.suggestions, 0);
  assert.equal(payload.steps.calibration.mcpMiss, 1);
  assert.ok(payload.nextActions.some((line) => line.includes("MCP 漏报 1 例")));
});

test("suite calibrate: JUnit XML report (Android instrumentation) aligns by case_id", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const run = await runCli(runtime, ["run"]);
  assert.equal(run.code, 0);

  const xmlPath = path.join(runtime.project.rootDir, "qa", "android-results.xml");
  fs.mkdirSync(path.dirname(xmlPath), { recursive: true });
  fs.writeFileSync(
    xmlPath,
    '<testsuites><testsuite name="suite"><testcase classname="C" name="test_case-1()" time="0.1"/></testsuite></testsuites>',
    "utf-8"
  );

  const result = await runCli(runtime, ["calibrate", "--report", "qa/android-results.xml", "--json", "--no-save"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.logs[0]);
  assert.equal(payload.agreedPass, 1);
  assert.equal(payload.matched, 1);
});

test("suite flake: repeated sampling detects a flaky case and saves the report", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "failed", error: "boom" } }
  });
  const result = await runCli(runtime, ["flake", "--cases", "case-1", "--runs", "2", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.logs[0]);
  assert.equal(payload.runs, 2);
  assert.deepEqual(payload.cases[0].statuses, ["passed", "failed"]);
  assert.equal(payload.cases[0].flaky, true);
  assert.equal(payload.summary.flakyCases, 1);
  assert.equal(payload.blocked, null, "无阻塞证据时 flake 报告如实为 null");
  assert.ok(fs.existsSync(payload.savedTo.json));
  assert.ok(fs.existsSync(payload.savedTo.markdown));
});

test("suite flake: 混合新旧恢复计数保守累加，失败点击不进入验证统计", async () => {
  const { runtime } = await setupRun();
  const base = { executed: 1, blockedCases: 1, failed: 1, blockedFailures: 1 };
  const metrics = [
    { ...base, recoveryAttempts: 3, recoverySucceeded: 2 },
    {
      ...base,
      recoveryAttempts: 5,
      recoverySucceeded: 4,
      recoveryConfirmed: 1,
      recoveryBlocked: 1,
      recoveryUnverified: 2
    },
    {
      ...base,
      recoveryAttempts: 2,
      recoverySucceeded: 0,
      recoveryConfirmed: 0,
      recoveryBlocked: 0,
      recoveryUnverified: 0
    },
    null
  ];
  const script = `
    import { mock } from "node:test";
    const runnerUrl = ${JSON.stringify(new URL("../dist/figma/suite-runner.js", import.meta.url).href)};
    const runner = await import(runnerUrl);
    const metrics = ${JSON.stringify(metrics)};
    let round = 0;
    mock.module(runnerUrl, {
      namedExports: {
        ...runner,
        runGeneratedTests: async () => ({
          cases: [{ caseId: "case-1", status: "failed" }],
          blockedMetrics: metrics[round++]
        })
      }
    });
    const { runSuiteCommand } = await import(${JSON.stringify(new URL("../dist/suite-command.js", import.meta.url).href)});
    const runtime = ${JSON.stringify({ configDirAbs: runtime.configDirAbs, project: { rootDir: runtime.project.rootDir } })};
    const results = [];
    for (const extra of [["--json"], []]) {
      round = 0;
      const logs = [];
      const errors = [];
      const code = await runSuiteCommand(["flake", "--cases", "case-1", "--runs", "4", "--no-save", ...extra], {
        buildRuntime: async () => ({ runtime, dispose: async () => {} }),
        env: {},
        log: (line) => logs.push(line),
        errorLog: (line) => errors.push(line)
      });
      results.push({ code, logs, errors });
    }
    mock.restoreAll();
    console.log(JSON.stringify(results));
  `;
  const results = JSON.parse(execFileSync(process.execPath, [
    "--experimental-test-module-mocks", "--input-type=module", "-e", script
  ], { encoding: "utf8", timeout: 30_000 }));
  for (const result of results) {
    assert.equal(result.code, 0, result.errors.join("\n"));
    assert.deepEqual(result.errors, []);
  }
  const payload = JSON.parse(results[0].logs[0]);
  assert.deepEqual(payload.blocked, {
    executed: 3,
    blockedCases: 3,
    failed: 3,
    blockedFailures: 3,
    recoveryAttempts: 10,
    recoverySucceeded: 6,
    recoveryConfirmed: 1,
    recoveryBlocked: 1,
    recoveryUnverified: 4,
    rounds: 3
  });
  assert.equal(
    payload.blocked.recoveryConfirmed + payload.blocked.recoveryBlocked + payload.blocked.recoveryUnverified,
    payload.blocked.recoverySucceeded
  );
  const text = results[1].logs.join("\n");
  assert.match(text, /恢复尝试 10 · 点击已执行 6 · 已确认清除 1 · 仍阻塞 1 · 未验证 4/);
  assert.match(text, /3\/4 轮采样/);
  assert.doesNotMatch(text, /恢复成功/);
});

test("suite flake: --fail-on-flaky gates; missing/absent case ids are rejected", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "failed" } }
  });
  const flaky = await runCli(runtime, ["flake", "--cases", "case-1", "--runs", "2", "--fail-on-flaky", "--no-save"]);
  assert.equal(flaky.code, 2);

  const missing = await runCli(runtime, ["flake", "--cases", "case-nope", "--runs", "1"]);
  assert.equal(missing.code, 2);
  assert.ok(missing.errors.some((line) => line.includes("用例不存在")));

  const noCases = await runCli(runtime, ["flake"]);
  assert.equal(noCases.code, 2);
});

test("suite run: quarantined failures are annotated and do not gate; --no-quarantine restores gating", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: {
      "trace-1": { status: "failed", error: "known" },
      "trace-2": { status: "failed", error: "known" },
      "trace-3": { status: "failed", error: "known" }
    }
  });
  fs.writeFileSync(
    path.join(runtime.configDirAbs, "design", "quarantine.json"),
    JSON.stringify({
      entries: [
        {
          caseId: "case-1",
          owner: "alice",
          signedAt: "2026-10-01T00:00:00.000Z",
          expiresAt: "2099-01-01T00:00:00.000Z",
          reason: "known staging crash"
        }
      ]
    }),
    "utf-8"
  );

  const quarantined = await runCli(runtime, ["run"]);
  assert.equal(quarantined.code, 0, "quarantined failure does not gate");
  assert.ok(quarantined.logs.some((line) => line.includes("quarantine: 1 条生效")));
  assert.ok(quarantined.logs.some((line) => line.includes("已隔离（不计门禁）")));
  assert.ok(quarantined.logs.some((line) => line.includes("隔离 1 例失败")));

  const jsonRun = await runCli(runtime, ["run", "--json"]);
  assert.equal(jsonRun.code, 0);
  const payload = JSON.parse(jsonRun.logs[0]);
  assert.equal(payload.cases[0].quarantined, true);

  const strict = await runCli(runtime, ["run", "--no-quarantine"]);
  assert.equal(strict.code, 1, "strict run ignores quarantine entries");
});

test("suite run: expired quarantine restores gating with a warning", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "failed" } }
  });
  fs.writeFileSync(
    path.join(runtime.configDirAbs, "design", "quarantine.json"),
    JSON.stringify({
      entries: [
        {
          caseId: "case-1",
          owner: "alice",
          signedAt: "2026-10-01T00:00:00.000Z",
          expiresAt: "2026-10-07T00:00:00.000Z"
        }
      ]
    }),
    "utf-8"
  );
  const result = await runCli(runtime, ["run"]);
  assert.equal(result.code, 1);
  assert.ok(result.logs.some((line) => line.includes("quarantine 已过期、恢复门禁")));
});

test("suite retention: 只读超期报告（不删除文件）", async () => {
  const { runtime } = await setupRun({ cases: [caseEntry(1)] });
  const root = runtime.project.rootDir;
  const oldFile = path.join(root, ".artemis", "design", "reports", "run-old.json");
  const freshFile = path.join(root, ".artemis", "traces", "trace-x", "shot.png");
  fs.mkdirSync(path.dirname(oldFile), { recursive: true });
  fs.mkdirSync(path.dirname(freshFile), { recursive: true });
  fs.writeFileSync(oldFile, "x".repeat(100));
  fs.writeFileSync(freshFile, "y".repeat(50));
  const oldSeconds = (Date.now() - 120 * 24 * 60 * 60 * 1000) / 1000;
  fs.utimesSync(oldFile, oldSeconds, oldSeconds);

  const result = await runCli(runtime, ["retention", "--days", "90", "--json"]);
  assert.equal(result.code, 0);
  const payload = JSON.parse(result.logs[0]);
  assert.equal(payload.overdue.count, 1);
  assert.equal(payload.items[0].category, "reports");
  assert.equal(payload.items[0].path, ".artemis/design/reports/run-old.json");
  assert.ok(fs.existsSync(oldFile) && fs.existsSync(freshFile), "只读，不删除");

  const text = await runCli(runtime, ["retention", "--days", "90"]);
  assert.equal(text.code, 0);
  assert.ok(text.logs.some((line) => line.includes("只读，不删除")));
});

test("suite run: 批次清单自动落盘（gate/failureDomains/指纹）", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": {
        status: "failed",
        error: "assert mismatch",
        test_summary: {
          task_status: "failed",
          failed_items: [{ item_text: "校验金额", evidence: "expected 42 got 41" }]
        }
      }
    }
  });
  const { code } = await runCli(runtime, ["run"]);
  assert.equal(code, 1);
  const runsDir = path.join(runtime.configDirAbs, "design", "runs");
  const files = fs.readdirSync(runsDir).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1);
  assert.match(files[0], /^run-\d{8}T\d{6}-[0-9a-f]{6}\.json$/);
  const manifest = JSON.parse(fs.readFileSync(path.join(runsDir, files[0]), "utf-8"));
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.source, "suite-run");
  assert.equal(manifest.taxonomyVersion, 2);
  assert.equal(manifest.summary.total, 2);
  assert.equal(manifest.summary.passed, 1);
  assert.equal(manifest.summary.failed, 1);
  assert.deepEqual(manifest.summary.ui, { passed: 0, failed: 0, unverified: 2, notApplicable: 0 });
  assert.equal(manifest.cases[0].ui.status, "unverified");
  assert.equal(manifest.gate.result, "fail");
  assert.deepEqual(manifest.gate.reasons, ["failed:1"]);
  assert.equal(manifest.failureDomains["behavior-or-design"], 1);
  assert.equal(manifest.tests.path, path.join(runtime.configDirAbs, "design", "tests.json"));
  assert.equal(manifest.tests.sha256.length, 64);
  assert.ok(manifest.cases.some((entry) => entry.traceId === "trace-2"));
});

test("suite run: 批次清单 --no-save 与 AOS_SUITE_RUNS=0 均可跳过", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" },
      "trace-3": { status: "completed" }
    }
  });
  const runsDir = path.join(runtime.configDirAbs, "design", "runs");

  const noSave = await runCli(runtime, ["run", "--no-save"]);
  assert.equal(noSave.code, 0);
  assert.equal(fs.existsSync(runsDir), false);

  const disabled = await runCli(runtime, ["run"], {
    env: { ...process.env, AOS_SUITE_RUNS: "0" }
  });
  assert.equal(disabled.code, 0);
  assert.equal(fs.existsSync(runsDir), false);

  const enabled = await runCli(runtime, ["run"], { env: { ...process.env } });
  assert.equal(enabled.code, 0);
  assert.equal(fs.readdirSync(runsDir).filter((name) => name.endsWith(".json")).length, 1);
});

test("suite run: 批次清单写入失败不影响退出码（best-effort）", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  fs.writeFileSync(path.join(runtime.configDirAbs, "design", "runs"), "not-a-dir");
  const { code } = await runCli(runtime, ["run"]);
  assert.equal(code, 0, "写失败降级为 WARN，退出码不变");
});

test("suite loop: 批次清单来源标记为 suite-loop", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  fs.writeFileSync(
    path.join(runtime.configDirAbs, "design", "flows.json"),
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: []
    }),
    "utf-8"
  );
  const result = await runCli(runtime, ["loop"]);
  assert.equal(result.code, 0);
  const runsDir = path.join(runtime.configDirAbs, "design", "runs");
  const files = fs.readdirSync(runsDir).filter((name) => name.endsWith(".json"));
  assert.equal(files.length, 1);
  const manifest = JSON.parse(fs.readFileSync(path.join(runsDir, files[0]), "utf-8"));
  assert.equal(manifest.source, "suite-loop");
  assert.equal(manifest.gate.result, "pass");
});

test("suite run: 登记 suite_runs + 逐例（memory store）", async () => {
  const { runtime, store } = await setupRun({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": {
        status: "failed",
        error: "assert mismatch",
        test_summary: {
          task_status: "failed",
          failed_items: [{ item_text: "校验金额", evidence: "expected 42 got 41" }]
        }
      }
    }
  });
  const { code, logs } = await runCli(runtime, ["run"]);
  assert.equal(code, 1);
  const runs = await store.listSuiteRuns(runtime.project.rootDir);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].trigger, "cli");
  assert.equal(runs[0].platform, "unknown");
  assert.equal(runs[0].total, 2);
  assert.equal(runs[0].passed, 1);
  assert.equal(runs[0].failed, 1);
  assert.equal(runs[0].cases.length, 2);
  assert.deepEqual(runs[0].cases.map((entry) => entry.caseId).sort(), ["case-1", "case-2"]);
  assert.ok(logs.some((line) => line.startsWith("登记: run ")), "登记摘要行");
  assert.ok(runs[0].manifestPath, "批次清单路径登记");
  assert.ok(fs.existsSync(runs[0].manifestPath), "批次清单文件存在");
});

test("suite run: 指向归档 JSON 时解析份血统并写对比（修复）", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  const proxy = new SuiteProxy({ statuses: { "trace-1": { status: "completed" } }, running: true });
  const crashCollector = { collect: async () => ({ status: "skipped", reason: "disabled" }) };
  const { runtime } = await loadTestRuntime(dir, { proxy, store, crashCollector });
  await runtime.store.upsertProject({ rootPath: runtime.project.rootDir, name: "p" });
  const design = path.join(runtime.configDirAbs, "design");
  const archiveDir = path.join(design, "case-sets");
  fs.mkdirSync(archiveDir, { recursive: true });
  const archivePath = path.join(archiveDir, "20261014T153000_登录.json");
  fs.writeFileSync(archivePath, JSON.stringify({ flows: [caseEntry(1)] }), "utf-8");

  const set = await store.recordCaseSet({
    rootPath: runtime.project.rootDir,
    source: "pen:a.pen",
    basename: "tests",
    features: [
      {
        key: "f-1",
        name: "登录流程",
        caseCount: 1,
        screens: ["Home"],
        jsonPath: archivePath,
        mdPath: archivePath.replace(/\.json$/, ".md"),
        xlsxPath: archivePath.replace(/\.json$/, ".xlsx")
      }
    ]
  });
  await store.recordSuiteRun({
    rootPath: runtime.project.rootDir,
    createdAt: "2026-10-14T10:00:00.000Z",
    run: {
      trigger: "cli",
      regressionTaskId: null,
      caseSetId: set.id,
      featureKey: "f-1",
      featureName: "登录流程",
      platform: "unknown",
      device: null,
      appVersion: null,
      status: "failed",
      startedAt: "2026-10-14T10:00:00.000Z",
      finishedAt: "2026-10-14T10:05:00.000Z",
      total: 1,
      passed: 0,
      failed: 1,
      flaky: 0,
      quarantined: 0,
      failureDomains: { 用例缺陷: 1 },
      gateResult: "fail",
      exitCode: 1,
      manifestPath: null,
      comparison: null
    },
    cases: [
      {
        caseId: "case-1",
        name: "Case 1",
        featureKey: "f-1",
        platform: "unknown",
        status: "failed",
        traceId: "old-trace",
        failureDomain: "用例缺陷",
        failureConfidence: "medium",
        failureReason: "旧失败",
        durationMs: null,
        quarantined: false,
        flaky: false,
        verdict: null,
        verdictBy: null,
        verdictAt: null,
        verdictNote: null
      }
    ]
  });

  const { code, logs } = await runCli(runtime, ["run", "--tests", archivePath]);
  assert.equal(code, 0);
  assert.ok(logs.some((line) => line.includes("对比 修复1/回归0")), "对比摘要");
  const runs = await store.listSuiteRuns(runtime.project.rootDir);
  assert.equal(runs.length, 2);
  const newRun = runs.find((entry) => entry.status === "completed");
  assert.ok(newRun, "新运行已登记");
  assert.equal(newRun.caseSetId, set.id);
  assert.equal(newRun.featureKey, "f-1");
  assert.equal(newRun.comparison.baseline, "compared");
  assert.equal(newRun.comparison.fixed, 1);
  assert.equal(newRun.comparison.regressed, 0);
});

test("suite run: store 抛错 → 执行仍成功 + 登记降级标注", async () => {
  const { runtime, store } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  store.listCaseSets = async () => {
    throw new Error("down");
  };
  store.recordSuiteRun = async () => {
    throw new Error("down");
  };
  const { code, logs } = await runCli(runtime, ["run"]);
  assert.equal(code, 0);
  assert.ok(logs.some((line) => line.startsWith("登记降级")), "降级标注");
});

test("suite run --no-save: 不登记", async () => {
  const { runtime, store } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const { code } = await runCli(runtime, ["run", "--no-save"]);
  assert.equal(code, 0);
  assert.equal((await store.listSuiteRuns(runtime.project.rootDir)).length, 0);
});

test("suite loop: run 步骤登记 suite_runs", async () => {
  const { runtime, store } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  fs.writeFileSync(
    path.join(runtime.configDirAbs, "design", "flows.json"),
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: []
    }),
    "utf-8"
  );
  const result = await runCli(runtime, ["loop"]);
  assert.equal(result.code, 0);
  const runs = await store.listSuiteRuns(runtime.project.rootDir);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].passed, 1);
  assert.equal(runs[0].status, "completed");
});

test("suite run: manifest 写侧 registration 可得即写（runner/testsPath；缺维度不写）", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const { code } = await runCli(runtime, ["run"]);
  assert.equal(code, 0);
  const latest = loadLatestRunManifest(runtime.configDirAbs);
  assert.equal(latest.kind, "ok");
  assert.equal(latest.manifest.schemaVersion, 1);
  assert.deepEqual(latest.manifest.registration, {
    platform: null,
    runner: os.hostname(),
    testsPath: path.join(runtime.configDirAbs, "design", "tests.json")
  });
});

test("suite check: imported case set applies artifact+data gates only (coverage n/a)", async () => {
  const { runtime } = await setupRun({ cases: null });
  const qaDir = path.join(runtime.project.rootDir, "qa");
  fs.mkdirSync(qaDir, { recursive: true });
  const importedPath = path.join(qaDir, "imported.json");
  const importedXlsx = path.join(qaDir, "imported.xlsx");
  const writeImported = (cases) => {
    fs.writeFileSync(
      importedPath,
      JSON.stringify({ meta: { source: "imported:qa.xlsx@abcd1234", importedAt: "2026-10-17T00:00:00.000Z" }, flows: cases })
    );
    fs.writeFileSync(importedXlsx, "fake-xlsx");
  };

  writeImported([caseEntry(1)]);
  const ok = await runCli(runtime, ["check", "--tests", "qa/imported.json"]);
  assert.equal(ok.code, 0);
  assert.ok(ok.logs.some((line) => line.includes("覆盖: n/a (imported)")), ok.logs.join("\n"));
  assert.ok(ok.logs.some((line) => line.includes("结论: 完整")));
  assert.deepEqual(ok.errors, []);

  writeImported([caseEntry(1, { taskDesc: "run case 1" })]);
  const noPolicy = await runCli(runtime, ["check", "--tests", "qa/imported.json"]);
  assert.equal(noPolicy.code, 2);
  assert.ok(noPolicy.errors.some((line) => line.includes("【真实数据】")));

  fs.rmSync(importedXlsx);
  const noXlsx = await runCli(runtime, ["check", "--tests", "qa/imported.json"]);
  assert.equal(noXlsx.code, 2);
  assert.ok(noXlsx.errors.some((line) => line.includes("缺少配套 tests.xlsx")));
});

test("suite loop --skip-run: 导入集覆盖闸 n/a（不被缺 flows 拦截）", async () => {
  const { runtime } = await setupRun({ cases: null });
  const qaDir = path.join(runtime.project.rootDir, "qa");
  fs.mkdirSync(qaDir, { recursive: true });
  fs.writeFileSync(
    path.join(qaDir, "imported.json"),
    JSON.stringify({ meta: { source: "imported:qa.xlsx@abcd1234" }, flows: [caseEntry(1)] })
  );
  fs.writeFileSync(path.join(qaDir, "imported.xlsx"), "fake-xlsx");
  const result = await runCli(runtime, ["loop", "--tests", "qa/imported.json", "--skip-run", "--no-save"]);
  assert.equal(result.code, 0, `${result.logs.join("\n")}\n${result.errors.join("\n")}`);
  assert.ok(result.logs.some((line) => line.includes("静态检查: 通过")), result.logs.join("\n"));
});

test("suite run --fail-on-uncovered: 导入集不做覆盖门禁（n/a）", async () => {
  const { runtime } = await setupRun({
    cases: null,
    statuses: { "trace-1": { status: "completed" } }
  });
  const qaDir = path.join(runtime.project.rootDir, "qa");
  fs.mkdirSync(qaDir, { recursive: true });
  fs.writeFileSync(
    path.join(qaDir, "imported.json"),
    JSON.stringify({ meta: { source: "imported:qa.xlsx@abcd1234" }, flows: [caseEntry(1)] })
  );
  fs.writeFileSync(path.join(qaDir, "imported.xlsx"), "fake-xlsx");
  const result = await runCli(runtime, ["run", "--tests", "qa/imported.json", "--fail-on-uncovered"]);
  assert.equal(result.code, 0, `${result.logs.join("\n")}\n${result.errors.join("\n")}`);
  assert.ok(result.logs.some((line) => line.startsWith("[PASS]")), result.logs.join("\n"));
});

test("suite task create: >50 份仍识别窗口外功能（正确性路径全量）", async () => {
  const { runtime, store } = await setupRun({ cases: null });
  await seedCaseSets(store, runtime.project.rootDir, path.join(runtime.configDirAbs, "design"));
  const { code, logs, errors } = await runCli(runtime, ["task", "create", "--ref", "f-old"]);
  assert.equal(code, 0, errors.join(" | "));
  assert.ok(logs.some((line) => line.includes("目标功能")));
});

test("suite task create: --reset-policy 写入任务与 plan", async () => {
  const { runtime, store } = await setupRun({ cases: null });
  await seedCaseSets(store, runtime.project.rootDir, path.join(runtime.configDirAbs, "design"));
  const { code, errors } = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-old",
    "--platform",
    "android",
    "--reset-policy",
    "none"
  ]);
  assert.equal(code, 0, errors.join(" | "));
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  assert.equal(tasks[0]?.resetPolicy, "none");
  const plan = readTaskExecutionPlan(runtime.project.rootDir, tasks[0].id);
  assert.equal(plan?.plans[0]?.reset.mode, "none");
});

test("suite task create: --reset-policy 非法值 exit 2", async () => {
  const { runtime, store } = await setupRun({ cases: null });
  await seedCaseSets(store, runtime.project.rootDir, path.join(runtime.configDirAbs, "design"));
  const { code } = await runCli(runtime, [
    "task",
    "create",
    "--ref",
    "f-old",
    "--reset-policy",
    "bogus"
  ]);
  assert.equal(code, 2);
});

test("suite run --task: >50 份仍可执行窗口外引用（不误报不可用）", async () => {
  const { runtime, store } = await setupRun({
    cases: null,
    statuses: { "trace-1": { status: "completed" } }
  });
  const { sets } = await seedCaseSets(
    store,
    runtime.project.rootDir,
    path.join(runtime.configDirAbs, "design")
  );
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: sets[0].id, featureKey: "f-old" }],
    platforms: ["android"],
    baseline: "none",
    createdBy: "test"
  });
  const { code, logs, errors } = await runCli(runtime, [
    "run",
    "--task",
    task.id,
    "--device",
    "emulator-1"
  ]);
  assert.equal(errors.some((line) => line.includes("均不可用")), false, errors.join(" | "));
  assert.ok(logs.some((line) => line.includes("目标功能")));
  assert.equal(code, 0, errors.join(" | "));
});

test("suite run --task: task caseIds only submits the selected case", async () => {
  const { runtime, store, proxy } = await setupRun({
    cases: [caseEntry(1), caseEntry(2)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  const testsPath = path.join(designDir, "tests.json");
  const set = await store.recordCaseSet({
    rootPath: runtime.project.rootDir,
    source: "test",
    basename: "two-cases",
    features: [
      {
        key: "f-two",
        name: "两例",
        caseCount: 2,
        screens: [],
        jsonPath: testsPath,
        mdPath: "",
        xlsxPath: ""
      }
    ]
  });
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: set.id, featureKey: "f-two" }],
    platforms: ["android"],
    baseline: "none",
    createdBy: "test",
    caseIds: ["case-2"]
  });
  const { code, errors } = await runCli(runtime, [
    "run",
    "--task",
    task.id,
    "--device",
    "emulator-1"
  ]);
  assert.equal(code, 0, errors.join(" | "));
  assert.equal(proxy.submitted, 1);
  const rebuiltFile = path.join(
    runtime.project.rootDir,
    ".artemis",
    "design",
    "task-plans",
    `${task.id}.json`
  );
  assert.ok(fs.existsSync(rebuiltFile), "missing rebuilt task plan");
  assert.deepEqual(JSON.parse(fs.readFileSync(rebuiltFile, "utf8")).warnings, [
    "plan-rebuilt:no-sidecar"
  ]);
});

test("suite run --task: mismatched plan blocks before execution", async () => {
  const { runtime, store, proxy } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  const set = await store.recordCaseSet({
    rootPath: runtime.project.rootDir,
    source: "test",
    basename: "gate",
    features: [
      {
        key: "f-gate",
        name: "Gate",
        caseCount: 1,
        screens: [],
        jsonPath: path.join(designDir, "tests.json"),
        mdPath: "",
        xlsxPath: path.join(designDir, "tests.xlsx")
      }
    ]
  });
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: set.id, featureKey: "f-gate" }],
    platforms: ["ios", "android"],
    baseline: "none",
    createdBy: "test"
  });
  writeTaskExecutionPlan(
    runtime.project.rootDir,
    buildTaskExecutionPlan({
      taskId: task.id,
      hostId: "host-b",
      platforms: ["ios"],
      env: {},
      createdAt: "2026-11-16T00:00:00.000Z"
    })
  );
  const { code, errors } = await runCli(runtime, [
    "run",
    "--task",
    task.id,
    "--device",
    "emulator-1"
  ]);
  assert.equal(code, 2);
  assert.match(errors.join(" "), /执行计划门禁未通过/);
  assert.equal(proxy.submitted, 0);
});

test("suite run --task: preflight writes a clear dialog record when no dialog", async () => {
  const { runtime, store } = await setupRun({
    cases: [caseEntry(1)],
    statuses: { "trace-1": { status: "completed" } }
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  const set = await store.recordCaseSet({
    rootPath: runtime.project.rootDir,
    source: "test",
    basename: "dialog-clear",
    features: [
      {
        key: "f-dialog",
        name: "Dialog",
        caseCount: 1,
        screens: [],
        jsonPath: path.join(designDir, "tests.json"),
        mdPath: "",
        xlsxPath: path.join(designDir, "tests.xlsx")
      }
    ]
  });
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: set.id, featureKey: "f-dialog" }],
    platforms: ["android"],
    baseline: "none",
    createdBy: "test"
  });
  const dialogSyncs = [];
  runtime.store.recordSystemDialog = async (input) => {
    dialogSyncs.push(input);
    return { saved: true };
  };
  const { code, errors } = await runCli(
    runtime,
    ["run", "--task", task.id, "--device", "emulator-1"],
    {
      androidSystemDialogReader: async () => ({ status: "none", dialog: null, reason: null })
    }
  );
  assert.equal(code, 0, errors.join(" | "));
  const file = path.join(
    runtime.project.rootDir,
    ".artemis",
    "design",
    "system-dialogs",
    `${task.id}.json`
  );
  const records = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(records.find((record) => record.platform === "android")?.status, "clear");
  assert.equal(dialogSyncs.length, 1);
  assert.equal(dialogSyncs[0].dialog.status, "clear");
});

test("suite run --task: task appPackage passed as locked_app_package", async () => {
  const { runtime, store, proxy } = await setupRun({
    cases: null,
    statuses: { "trace-1": { status: "completed" } }
  });
  const { sets } = await seedCaseSets(
    store,
    runtime.project.rootDir,
    path.join(runtime.configDirAbs, "design"),
    { count: 1 }
  );
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: sets[0].id, featureKey: "f-old" }],
    platforms: ["android"],
    baseline: "none",
    createdBy: "test",
    appPackage: "com.example.app"
  });
  const { code, errors } = await runCli(runtime, [
    "run",
    "--task",
    task.id,
    "--device",
    "emulator-1"
  ]);
  assert.equal(code, 0, errors.join(" | "));
  const submit = proxy.calls.find((call) => call.name === "mobile_run_task");
  assert.equal(submit?.args?.locked_app_package, "com.example.app");
});

test("suite schedule add: >50 份仍识别窗口外功能", async () => {
  const { runtime, store } = await setupRun({ cases: null });
  await seedCaseSets(store, runtime.project.rootDir, path.join(runtime.configDirAbs, "design"));
  const { code, errors } = await runCli(runtime, ["schedule", "add", "--ref", "f-old", "--every", "5"]);
  assert.equal(code, 0, errors.join(" | "));
});

test("suite task show: >50 份不误报「份已清理」", async () => {
  const { runtime, store } = await setupRun({ cases: null });
  const { sets } = await seedCaseSets(
    store,
    runtime.project.rootDir,
    path.join(runtime.configDirAbs, "design")
  );
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: sets[0].id, featureKey: "f-old" }],
    platforms: ["android"],
    baseline: "none",
    createdBy: "test"
  });
  const { code, logs } = await runCli(runtime, ["task", "show", task.id]);
  assert.equal(code, 0);
  assert.ok(logs.some((line) => line.includes("目标功能")));
  assert.equal(logs.some((line) => line.includes("份已清理")), false);
});

test("suite check: apiReview pending 默认阻断，--allow-pending-api 放行门禁", async () => {
  const { runtime } = await setupRun({ cases: [caseEntry(1)] });
  const testsPath = path.join(runtime.configDirAbs, "design", "tests.json");
  const parsed = JSON.parse(fs.readFileSync(testsPath, "utf-8"));
  parsed.apiReview = {
    change: "new",
    status: "pending",
    apiSpec: null,
    apiSpecSha256: null,
    designFingerprint: "fp",
    updatedAt: "2026-10-23T00:00:00Z"
  };
  fs.writeFileSync(testsPath, JSON.stringify(parsed));
  const blocked = await runCli(runtime, ["check"]);
  assert.equal(blocked.code, 2);
  assert.match(blocked.errors.join("\n"), /apiReview\.status=pending/);

  const allowed = await runCli(runtime, ["check", "--allow-pending-api"]);
  assert.doesNotMatch(allowed.errors.join("\n"), /apiReview\.status=pending/);
});

test("suite selectors: flake 支持 semanticId/displayId，歧义显式列候选", async () => {
  const { runtime } = await setupRun({
    cases: [
      caseEntry(1, { semanticId: "sem-1", displayId: "TC_001" }),
      caseEntry(2, { semanticId: "sem-2", displayId: "TC_002" })
    ],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" }
    }
  });
  const bySemantic = await runCli(runtime, ["flake", "--cases", "sem-1", "--runs", "1", "--json"]);
  assert.equal(bySemantic.code, 0);
  assert.equal(JSON.parse(bySemantic.logs.at(-1)).cases[0].caseId, "case-1");

  const byDisplay = await runCli(runtime, ["flake", "--cases", "TC_002", "--runs", "1", "--json"]);
  assert.equal(byDisplay.code, 0);
  assert.equal(JSON.parse(byDisplay.logs.at(-1)).cases[0].caseId, "case-2");

  const ambiguousRuntime = await setupRun({
    cases: [
      caseEntry(1, { displayId: "TC_DUP" }),
      caseEntry(2, { displayId: "TC_DUP" })
    ]
  });
  const ambiguous = await runCli(ambiguousRuntime.runtime, ["flake", "--cases", "TC_DUP", "--runs", "1"]);
  assert.equal(ambiguous.code, 2);
  assert.match(ambiguous.errors.join("\n"), /歧义|候选/);
});

test("suite selectors: quarantine 支持 displayId/semanticId 条目匹配", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1, { semanticId: "sem-1", displayId: "TC_001" })],
    statuses: { "trace-1": { status: "failed", error: "known" } }
  });
  fs.writeFileSync(
    path.join(runtime.configDirAbs, "design", "quarantine.json"),
    JSON.stringify({
      entries: [
        {
          caseId: "TC_001",
          owner: "alice",
          signedAt: "2026-10-01T00:00:00.000Z",
          expiresAt: "2099-01-01T00:00:00.000Z"
        }
      ]
    }),
    "utf-8"
  );
  const result = await runCli(runtime, ["run"]);
  assert.equal(result.code, 0);
  assert.ok(result.logs.some((line) => line.includes("quarantine: 1 条生效")));
  assert.ok(result.logs.some((line) => line.includes("已隔离（不计门禁）")));
});

test("suite selectors: run --case 支持 semanticId/displayId 并只跑选中用例", async () => {
  const { runtime } = await setupRun({
    cases: [
      caseEntry(1, { semanticId: "sem-1", displayId: "TC_001" }),
      caseEntry(2, { semanticId: "sem-2", displayId: "TC_002" })
    ],
    statuses: {
      "trace-1": { status: "completed" },
      "trace-2": { status: "completed" }
    }
  });
  const bySemantic = await runCli(runtime, ["run", "--case", "sem-2", "--json"]);
  assert.equal(bySemantic.code, 0);
  const payload = JSON.parse(bySemantic.logs.at(-1));
  assert.deepEqual(payload.cases.map((entry) => entry.caseId), ["case-2"]);

  const byDisplay = await runCli(runtime, ["run", "--case", "TC_001", "--json"]);
  assert.equal(byDisplay.code, 0);
  assert.deepEqual(
    JSON.parse(byDisplay.logs.at(-1)).cases.map((entry) => entry.caseId),
    ["case-1"]
  );
});

test("suite selectors: baseline --case 支持 displayId 并归一为 caseId", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const shotPath = path.join(dir, "baseline-selector.png");
  const image = createImage(390, 844);
  fillRect(image, 40, 80, 120, 60, [30, 64, 175, 255]);
  fs.writeFileSync(shotPath, toPng(image));
  const designDir = path.join(dir, ".artemis", "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(
    path.join(designDir, "tests.json"),
    JSON.stringify({
      flows: [
        {
          id: "case-1",
          name: "Case 1",
          displayId: "TC_001",
          semanticId: "sem-1",
          taskDesc: "run case-1"
        }
      ]
    }),
    "utf-8"
  );
  const { runtime } = await loadTestRuntime(dir, {
    proxy: new ShotProxy({ shots: { 2: { post: shotPath } } })
  });
  const saved = await runCli(runtime, [
    "baseline",
    "save",
    "--case",
    "TC_001",
    "--step",
    "2",
    "--trace",
    "trace-1"
  ]);
  assert.equal(saved.code, 0);
  assert.ok(saved.logs.some((line) => line.includes("case=case-1")));
});

test("suite report: 历史 case 选择器无法解析时按原值保留，不阻断报告", async () => {
  const { runtime } = await setupRun({ cases: null });
  const result = await runCli(runtime, [
    "report",
    "--no-sync",
    "--no-save",
    "--case",
    "case-old"
  ]);
  assert.equal(result.code, 0);
});

test("suite check: flowsFingerprint 与当前 flows 不一致时显式 stale", async () => {
  const { runtime } = await setupRun({ cases: null });
  const design = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(design, { recursive: true });
  fs.writeFileSync(
    path.join(design, "flows.json"),
    JSON.stringify({
      screens: [{ id: "s1", name: "Home", childNames: [], textHints: [] }],
      edges: [],
      entryScreens: ["Home"],
      unresolvedDestinations: []
    }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(design, "tests.json"),
    JSON.stringify({ flowsFingerprint: "old-fp", flows: [] }),
    "utf-8"
  );
  fs.writeFileSync(path.join(design, "tests.xlsx"), "fake", "utf-8");
  const result = await runCli(runtime, ["check", "--json"]);
  const payload = JSON.parse(result.logs.at(-1));
  assert.equal(payload.flowsFingerprint.stale, true);
});

test("suite check: design.sharedDir 共享 flows 参与覆盖校验", async () => {
  const shared = os.tmpdir() + `/aos-shared-check-${process.pid}-${Date.now()}`;
  fs.mkdirSync(shared, { recursive: true });
  const dir = makeTempProject({ config: baseConfig({ design: { sharedDir: shared } }) });
  fs.writeFileSync(
    path.join(shared, "flows.json"),
    JSON.stringify({
      screens: [{ id: "s1", name: "Home", childNames: [], textHints: [] }],
      edges: [],
      entryScreens: ["Home"],
      unresolvedDestinations: []
    }),
    "utf-8"
  );
  const design = path.join(dir, ".artemis", "design");
  fs.mkdirSync(design, { recursive: true });
  fs.writeFileSync(
    path.join(design, "tests.json"),
    JSON.stringify({
      flowsFingerprint: "placeholder",
      flows: [
        {
          id: "case-1",
          name: "Case 1",
          screens: ["Home"],
          steps: ["应看到首页"],
          taskDesc: "run（【真实数据】须经真实请求链路，禁止伪造页面/假数据）"
        }
      ]
    }),
    "utf-8"
  );
  fs.writeFileSync(path.join(design, "tests.xlsx"), "fake", "utf-8");
  const { runtime } = await loadTestRuntime(dir, { proxy: new SuiteProxy({ running: false }) });
  const result = await runCli(runtime, ["check", "--json"]);
  const payload = JSON.parse(result.logs.at(-1));
  assert.equal(payload.coverage.available, true);
  assert.deepEqual(payload.coverage.designScreens, ["Home"]);
});

test("suite check: dynamic content warn/fail/baseline", async () => {
  const { runtime } = await setupRun({
    cases: [
      caseEntry(1, { taskDesc: "點擊「冰蘋果山茶花風味美式」，價格 $120 起（【真实数据】须经真实请求链路）" }),
      caseEntry(2)
    ]
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.writeFileSync(
    path.join(designDir, "flows.json"),
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: []
    })
  );
  const semanticsPath = path.join(designDir, "ui-semantics.json");
  const writeSemantics = (examples) =>
    fs.writeFileSync(
      semanticsPath,
      JSON.stringify({
        version: 1,
        screens: [
          {
            screenId: "home",
            regions: [
              {
                id: "list",
                role: "product-list",
                dynamicExamples: examples,
                dynamicPatterns: ["\\$[0-9]+"]
              }
            ]
          }
        ]
      })
    );
  writeSemantics(["冰蘋果山茶花風味美式", "$120 起"]);

  const warn = await runCli(runtime, ["check", "--json"]);
  assert.equal(warn.code, 0, warn.errors.join("\n"));
  const payload = JSON.parse(warn.logs[0]);
  assert.equal(payload.dynamicContent.total, 1);
  assert.equal(payload.dynamicContent.fresh, 1);
  assert.equal(payload.dynamicContent.cases[0].caseId, "case-1");

  const fail = await runCli(runtime, ["check", "--fail-on-dynamic"]);
  assert.equal(fail.code, 2);
  assert.ok(fail.errors.some((line) => line.includes("动态内容未基线化")));

  const text = await runCli(runtime, ["check"]);
  assert.ok(text.logs.some((line) => line.includes("非穷尽")));

  const update = await runCli(runtime, ["check", "--update-dynamic-baseline", "--json"]);
  assert.equal(update.code, 0, update.errors.join("\n"));
  const baseline = path.join(designDir, "ui-dynamic-baseline.json");
  assert.ok(fs.existsSync(baseline));

  const suppressed = await runCli(runtime, [
    "check", "--fail-on-dynamic", "--dynamic-baseline", baseline, "--json"
  ]);
  assert.equal(suppressed.code, 0, suppressed.errors.join("\n"));
  const suppressedPayload = JSON.parse(suppressed.logs[0]);
  assert.equal(suppressedPayload.dynamicContent.baselined, 1);
  assert.equal(suppressedPayload.dynamicContent.fresh, 0);

  writeSemantics(["冰蘋果山茶花風味美式", "$120 起", "另一個動態商品"]);
  fs.writeFileSync(
    path.join(designDir, "tests.json"),
    JSON.stringify({
      flows: [
        caseEntry(1, { taskDesc: "點擊「冰蘋果山茶花風味美式」" }),
        caseEntry(2, { taskDesc: "點擊「另一個動態商品」" })
      ]
    })
  );
  const fresh = await runCli(runtime, [
    "check", "--fail-on-dynamic", "--dynamic-baseline", baseline, "--json"
  ]);
  assert.equal(fresh.code, 2);
  const freshPayload = JSON.parse(fresh.logs[0]);
  assert.equal(freshPayload.dynamicContent.fresh, 1);

  const bad = path.join(designDir, "bad-dynamic-baseline.json");
  fs.writeFileSync(bad, "{broken");
  const badResult = await runCli(runtime, ["check", "--dynamic-baseline", bad, "--json"]);
  assert.equal(badResult.code, 2);
});

test("suite check: malformed ui-semantics exits 2 instead of silently disabling dynamic scan", async () => {
  const { runtime } = await setupRun({
    cases: [caseEntry(1, { taskDesc: "點擊「冰蘋果山茶花風味美式」" })]
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.writeFileSync(
    path.join(designDir, "flows.json"),
    JSON.stringify({
      screens: [{ id: "1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: []
    })
  );
  fs.writeFileSync(path.join(designDir, "ui-semantics.json"), "{broken");
  const result = await runCli(runtime, ["check", "--fail-on-dynamic", "--json"]);
  assert.equal(result.code, 2);
  assert.ok(result.errors.some((line) => line.includes("ui-semantics 解析失败")));
});

test("suite parity --task: 读取 execution-evidence 评估跨端条件可比性", async () => {
  const { runtime, store } = await setupRun({ cases: [caseEntry(1)] });
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: "cs", featureKey: "f" }],
    platforms: ["ios", "android"],
    baseline: "latest",
    createdBy: "cli"
  });
  const plan = (platform) => ({
    schemaVersion: 1,
    platform,
    engine: "proxy",
    reset: { mode: "reuse", entryConfigured: false },
    data: { policy: "per-platform", aliases: ["reg_email"] },
    budget: {
      maxWallMs: null,
      maxSteps: null,
      maxStepsEffective: null,
      maxActions: null
    },
    evidence: { steps: true, screenshots: false }
  });
  for (const platform of ["ios", "android"]) {
    const traceId = `trace-${platform}`;
    const dir = path.join(
      runtime.project.rootDir,
      ".artemis",
      "remote-evidence",
      task.id,
      traceId
    );
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "execution-evidence.json"),
      JSON.stringify({ schemaVersion: 1, plan: plan(platform), stepsAvailable: true })
    );
    await store.recordSuiteRun({
      rootPath: runtime.project.rootDir,
      run: {
        trigger: "cli",
        regressionTaskId: task.id,
        caseSetId: "cs",
        featureKey: "f",
        featureName: "Feature",
        platform,
        device: null,
        appVersion: null,
        runner: "local",
        status: "completed",
        startedAt: "2026-11-15T10:00:00.000Z",
        finishedAt: "2026-11-15T10:01:00.000Z",
        total: 1,
        passed: 1,
        failed: 0,
        flaky: 0,
        quarantined: 0,
        failureDomains: {},
        gateResult: "pass",
        exitCode: 0,
        manifestPath: null,
        comparison: null
      },
      cases: [
        {
          caseId: "case-1",
          name: "Case 1",
          featureKey: "f",
          platform,
          status: "passed",
          traceId,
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
    });
  }
  const { code, logs, errors } = await runCli(runtime, [
    "parity",
    "--task",
    task.id,
    "--json"
  ]);
  assert.equal(code, 0, errors.join("\n"));
  const payload = JSON.parse(logs.at(-1));
  assert.equal(payload.comparable, 1);
  assert.equal(payload.notComparable, 0);
  assert.equal(payload.cases[0].comparable, true);

  const noDialogEvidence = await runCli(runtime, [
    "parity",
    "--task",
    task.id,
    "--fail-on-dialog-diff",
    "--json"
  ]);
  assert.equal(noDialogEvidence.code, 0);
  assert.equal(
    JSON.parse(noDialogEvidence.logs.at(-1)).systemDialog.comparable,
    false,
    "no evidence must not be reported comparable"
  );
  const requireDialogEvidence = await runCli(runtime, [
    "parity",
    "--task",
    task.id,
    "--require-dialog-evidence",
    "--json"
  ]);
  assert.equal(requireDialogEvidence.code, 1);

  writeSystemDialog(runtime.project.rootDir, task.id, {
    platform: "ios",
    status: "dialog",
    title: "Update",
    message: null,
    buttons: ["Later"],
    at: "2026-11-16T00:00:00.000Z"
  });
  writeSystemDialog(runtime.project.rootDir, task.id, {
    platform: "android",
    status: "dialog",
    title: "Update",
    message: null,
    buttons: ["OK"],
    at: "2026-11-16T00:00:00.000Z"
  });
  const dialogDiff = await runCli(runtime, [
    "parity",
    "--task",
    task.id,
    "--fail-on-dialog-diff",
    "--json"
  ]);
  assert.equal(dialogDiff.code, 1);
  assert.equal(JSON.parse(dialogDiff.logs.at(-1)).systemDialog.comparable, false);

  const dialogFile = path.join(
    runtime.project.rootDir,
    ".artemis",
    "design",
    "system-dialogs",
    `${task.id}.json`
  );
  fs.rmSync(dialogFile, { force: true });
  writeSystemDialog(runtime.project.rootDir, task.id, {
    platform: "ios",
    status: "clear",
    title: null,
    message: null,
    buttons: [],
    at: "2026-11-16T00:00:00.000Z"
  });
  writeSystemDialog(runtime.project.rootDir, task.id, {
    platform: "android",
    status: "dialog",
    title: "Update",
    message: null,
    buttons: ["OK"],
    at: "2026-11-16T00:00:00.000Z"
  });
  const dialogPresence = await runCli(runtime, [
    "parity",
    "--task",
    task.id,
    "--fail-on-dialog-diff",
    "--json"
  ]);
  assert.equal(dialogPresence.code, 1);
  assert.ok(
    JSON.parse(dialogPresence.logs.at(-1)).systemDialog.reasons.includes(
      "dialog-presence-mismatch"
    )
  );

  fs.rmSync(dialogFile, { force: true });
  for (const platform of ["ios", "android"]) {
    writeSystemDialog(runtime.project.rootDir, task.id, {
      platform,
      status: "clear",
      title: null,
      message: null,
      buttons: [],
      at: "2026-11-16T00:00:00.000Z"
    });
  }
  const dialogClear = await runCli(runtime, [
    "parity",
    "--task",
    task.id,
    "--fail-on-dialog-diff",
    "--require-dialog-evidence",
    "--json"
  ]);
  assert.equal(dialogClear.code, 0);
  assert.equal(JSON.parse(dialogClear.logs.at(-1)).systemDialog.comparable, true);
});

test("suite parity --task --fail-on-not-comparable: 不可比时 exit 1", async () => {
  const { runtime, store } = await setupRun({ cases: [caseEntry(1)] });
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: "cs", featureKey: "f" }],
    platforms: ["ios", "android"],
    baseline: "latest",
    createdBy: "cli"
  });
  await store.recordSuiteRun({
    rootPath: runtime.project.rootDir,
    run: {
      trigger: "cli",
      regressionTaskId: task.id,
      caseSetId: "cs",
      featureKey: "f",
      featureName: "Feature",
      platform: "ios",
      device: null,
      appVersion: null,
      runner: "local",
      status: "completed",
      startedAt: "2026-11-15T10:00:00.000Z",
      finishedAt: "2026-11-15T10:01:00.000Z",
      total: 1,
      passed: 1,
      failed: 0,
      flaky: 0,
      quarantined: 0,
      failureDomains: {},
      gateResult: "pass",
      exitCode: 0,
      manifestPath: null,
      comparison: null
    },
    cases: [
      {
        caseId: "case-1",
        name: "Case 1",
        featureKey: "f",
        platform: "ios",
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
        jiraIssueKey: null
      }
    ]
  });
  const { code, logs } = await runCli(runtime, [
    "parity",
    "--task",
    task.id,
    "--fail-on-not-comparable",
    "--json"
  ]);
  assert.equal(code, 1);
  const payload = JSON.parse(logs.at(-1));
  assert.equal(payload.notComparable, 1);
  assert.equal(payload.failed, true);

  const text = await runCli(runtime, ["parity", "--task", task.id, "--fail-on-not-comparable"]);
  assert.equal(text.code, 1, "text mode must honor --fail-on-not-comparable");
  assert.ok(text.logs.some((line) => line.includes("not-comparable")));
});

test("suite run: --fail-on-soft-assertions 严格软门禁 exit 1，默认 exit 0", async () => {
  const { runtime } = await setupRun({ cases: [nativeSoftCase()] });
  const device = installNativeSoftDevice(runtime);

  const defaultRun = await runCli(runtime, ["run", "--device", SOFT_SIM]);
  assert.equal(defaultRun.code, 0, defaultRun.errors.join("\n"));
  assert.ok(defaultRun.logs.some((line) => line.startsWith("[PASS]") && line.includes("case-native-soft")));
  assert.ok(defaultRun.logs.some((line) => line.includes("软断言警告")));

  device.reset();
  const strictRun = await runCli(runtime, [
    "run",
    "--device",
    SOFT_SIM,
    "--fail-on-soft-assertions"
  ]);
  assert.equal(strictRun.code, 1);
  assert.ok(strictRun.errors.some((line) => line.includes("soft-assertions")));
  const manifests = runManifestFileNames(runtime.configDirAbs)
    .map((name) => loadRunManifest(runtime.configDirAbs, name))
    .filter((read) => read.kind === "ok");
  const strictManifest = manifests.find(
    (read) => read.manifest.options.failOnSoftAssertions === true
  );
  assert.ok(strictManifest, "严格运行应落盘 failOnSoftAssertions=true 的清单");
  assert.match(strictManifest.manifest.gate.reasons.join(","), /soft-assertions:1/);
  assert.equal(strictManifest.manifest.summary.warned, 1);
  const defaultManifest = manifests.find((read) => read !== strictManifest);
  assert.ok(defaultManifest);
  assert.deepEqual(defaultManifest.manifest.gate.reasons, []);
});

test("suite run --task: 严格软门禁使任务聚合 exit 1", async () => {
  const { runtime, store } = await setupRun({ cases: [nativeSoftCase()] });
  installNativeSoftDevice(runtime);
  const designDir = path.join(runtime.configDirAbs, "design");
  const set = await store.recordCaseSet({
    rootPath: runtime.project.rootDir,
    source: "test",
    basename: "soft-task",
    features: [
      {
        key: "f-soft",
        name: "软断言功能",
        caseCount: 1,
        screens: [],
        jsonPath: path.join(designDir, "tests.json"),
        mdPath: "",
        xlsxPath: ""
      }
    ]
  });
  const task = await store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: [{ caseSetId: set.id, featureKey: "f-soft" }],
    platforms: ["ios"],
    baseline: "none",
    createdBy: "test"
  });
  const { code, errors } = await runCli(runtime, [
    "run",
    "--task",
    task.id,
    "--device",
    SOFT_SIM,
    "--fail-on-soft-assertions"
  ]);
  assert.equal(code, 1, errors.join("\n"));
  const manifest = runManifestFileNames(runtime.configDirAbs)
    .map((name) => loadRunManifest(runtime.configDirAbs, name))
    .find((read) => read.kind === "ok" && read.manifest.options.failOnSoftAssertions === true);
  assert.ok(manifest);
  assert.match(manifest.manifest.gate.reasons.join(","), /soft-assertions:1/);
});

test("suite loop: 严格软门禁 exit 1", async () => {
  const { runtime } = await setupRun({ cases: [nativeSoftCase()] });
  installNativeSoftDevice(runtime);
  const { code, errors } = await runCli(runtime, [
    "loop",
    "--device",
    SOFT_SIM,
    "--allow-uncovered",
    "--fail-on-soft-assertions"
  ]);
  assert.equal(code, 1, errors.join("\n"));
  assert.ok(errors.some((line) => line.includes("soft-assertions")));
});
