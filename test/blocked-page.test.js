import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  blockedPageAutoRecoverEnabled,
  blockedPageAutoRecoverMax,
  blockedPageForegroundStallThreshold,
  blockedPageStallThreshold,
  createAndroidBlockedPageProbe,
  detectBlockedPage,
  loadBlockedPageRules,
  recordBlockedPageObservation,
  uiStructureSignature
} from "../dist/figma/blocked-page.js";
import { classifyFailure } from "../dist/artemis/failure-taxonomy.js";

const NOW = 1_700_000_000_000;

function node(overrides = {}) {
  return {
    package: "com.example.app",
    className: "android.widget.TextView",
    text: "",
    desc: "",
    clickable: false,
    bounds: "[0,0][100,100]",
    ...overrides
  };
}

function detect(nodes, appPackage = "com.example.app", rules) {
  const ruleSet = rules ?? loadBlockedPageRules("/nonexistent-aos-project").rules;
  return detectBlockedPage(nodes, { appPackage, rules: ruleSet, nowMs: NOW });
}

test("blocked page: 正常应用页面不命中任何规则", () => {
  const hit = detect([
    node({ text: "商品列表" }),
    node({ text: "立即购买", clickable: true, className: "android.widget.Button" })
  ]);
  assert.equal(hit, null);
});

test("blocked page: 系统权限弹窗优先于普通系统弹窗", () => {
  const hit = detect([
    node({
      package: "com.google.android.permissioncontroller",
      className: "android.app.AlertDialog",
      text: "允许获取位置信息"
    })
  ]);
  assert.equal(hit?.ruleId, "android-permission");
  assert.equal(hit?.kind, "permission");
  assert.equal(hit?.package, "com.google.android.permissioncontroller");
});

test("blocked page: 前台离开被测应用回到 launcher", () => {
  const hit = detect([
    node({ package: "com.miui.home", text: "桌面" }),
    node({ package: "com.miui.home", text: "设置", clickable: true })
  ]);
  assert.equal(hit?.ruleId, "app-foreground-lost");
  assert.match(hit?.summary ?? "", /com\.example\.app/);
});

test("blocked page: 被测应用仍在前台时不误判 foreground-lost", () => {
  const hit = detect([
    node({ package: "com.android.systemui", className: "android.widget.FrameLayout" }),
    node({ text: "首页" })
  ]);
  assert.equal(hit, null);
});

test("blocked page: 开屏广告需可点击的短文本才命中", () => {
  const ad = detect([node({ text: "跳过", clickable: true, className: "android.widget.Button" })]);
  assert.equal(ad?.ruleId, "interstitial-ad");
  const article = detect([
    node({ text: "这是一篇介绍广告行业发展的长文章正文，不应被当成阻塞页", clickable: true })
  ]);
  assert.equal(article, null);
});

test("blocked page: 网络错误页命中 offline", () => {
  const hit = detect([node({ text: "网络连接失败，请检查网络" })]);
  assert.equal(hit?.ruleId, "offline-error");
});

test("blocked page: 登录墙要求输入框与登录按钮同时存在", () => {
  const onlyButton = detect([
    node({ text: "登录", clickable: true, className: "android.widget.Button" })
  ]);
  assert.equal(onlyButton, null);
  const wall = detect([
    node({ className: "android.widget.EditText" }),
    node({ text: "登录", clickable: true, className: "android.widget.Button" })
  ]);
  assert.equal(wall?.ruleId, "login-wall");
});

test("blocked page: 项目规则可禁用内置规则并追加自定义规则", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-blockers-"));
  const designDir = path.join(dir, ".artemis", "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(
    path.join(designDir, "blockers.json"),
    JSON.stringify({
      disabled: ["login-wall"],
      rules: [
        { id: "custom-update", kind: "interstitial", textPattern: "强制升级", requireClickable: true },
        { id: "broken", kind: "offline", textPattern: "([" }
      ]
    })
  );
  const { rules, warnings } = loadBlockedPageRules(dir);
  assert.equal(rules.find((rule) => rule.id === "login-wall")?.enabled, false);
  assert.ok(rules.some((rule) => rule.id === "custom-update"));
  assert.equal(rules.some((rule) => rule.id === "broken"), false);
  assert.ok(warnings.some((warning) => warning.includes("broken")));

  const login = detectBlockedPage(
    [
      node({ className: "android.widget.EditText" }),
      node({ text: "登录", clickable: true, className: "android.widget.Button" })
    ],
    { appPackage: "com.example.app", rules, nowMs: NOW }
  );
  assert.equal(login, null);
  const update = detectBlockedPage([node({ text: "强制升级", clickable: true })], {
    appPackage: "com.example.app",
    rules,
    nowMs: NOW
  });
  assert.equal(update?.ruleId, "custom-update");
});

test("blocked page: 规则文件损坏时回退内置规则并给出 warning", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-blockers-"));
  const designDir = path.join(dir, ".artemis", "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(path.join(designDir, "blockers.json"), "{ not json");
  const { rules, warnings } = loadBlockedPageRules(dir);
  assert.ok(rules.some((rule) => rule.id === "offline-error"));
  assert.equal(warnings.length, 1);
});

test("blocked page: 同一规则连续命中只聚合计数与时间窗", () => {
  const first = detect([node({ text: "网络连接失败" })]);
  assert.ok(first);
  const later = { ...first, firstSeenMs: NOW + 5000, lastSeenMs: NOW + 5000 };
  const list = recordBlockedPageObservation(recordBlockedPageObservation([], first), later);
  assert.equal(list.length, 1);
  assert.equal(list[0].count, 2);
  assert.equal(list[0].firstSeenMs, NOW);
  assert.equal(list[0].lastSeenMs, NOW + 5000);
});

test("blocked page: Android 探针复用 uiautomator dump，失败只降级", async () => {
  const xml =
    '<hierarchy><node package="com.google.android.permissioncontroller" class="android.app.AlertDialog" text="允许" content-desc="" clickable="false" bounds="[0,0][1,1]"/></hierarchy>';
  const calls = [];
  const exec = async (file, args) => {
    calls.push(args.join(" "));
    if (args.includes("dump")) return { code: 0, stdout: "", stderr: "", error: null };
    return { code: 0, stdout: xml, stderr: "", error: null };
  };
  const probe = createAndroidBlockedPageProbe({
    rootDir: "/nonexistent-aos-project",
    appPackage: "com.example.app",
    env: {},
    exec
  });
  const observed = await probe({ serial: "emulator-5554", nowMs: NOW });
  assert.equal(observed.status, "observed");
  assert.equal(observed.observation?.ruleId, "android-permission");
  assert.ok(calls.some((line) => line.includes("uiautomator")));

  const failing = createAndroidBlockedPageProbe({
    rootDir: "/nonexistent-aos-project",
    appPackage: "com.example.app",
    env: {},
    exec: async () => ({ code: 1, stdout: "", stderr: "boom", error: "device offline" })
  });
  const degraded = await failing({ serial: "emulator-5554", nowMs: NOW });
  assert.equal(degraded.status, "unavailable");
  assert.equal(degraded.reason, "device offline");
});

function failedStatus() {
  return {
    traceId: "trace-1",
    status: "failed",
    deviceSerial: null,
    error: null,
    message: null,
    notesDir: null,
    stderrLog: null,
    stdoutLog: null,
    startTimeMs: null,
    endTimeMs: null,
    testSummary: {
      taskStatus: "failed",
      passed: 0,
      failed: 1,
      inconclusive: null,
      unchecked: null,
      failedItems: [{ itemText: "结算页应出现", kind: "assert", evidence: "text mismatch" }]
    }
  };
}

test("failure taxonomy: 阻塞页之后的断言失败不再判高置信应用行为/设计差异", () => {
  const result = classifyFailure({
    status: failedStatus(),
    blockedPages: [{ ruleId: "android-permission", kind: "permission", summary: "允许获取位置" }]
  });
  assert.equal(result.domain, "environment");
  assert.equal(result.confidence, "medium");
  assert.match(result.reason, /阻塞页/);
  assert.ok(result.evidence.includes("blocked:android-permission"));
  assert.ok(result.evidence.some((entry) => entry.includes("结算页应出现")));
});

test("failure taxonomy: 登录墙归为数据环境，超时同样按阻塞归因", () => {
  const login = classifyFailure({
    status: failedStatus(),
    blockedPages: [{ ruleId: "login-wall", kind: "login-wall", summary: "登录" }]
  });
  assert.equal(login.domain, "data-environment");

  const timeout = classifyFailure({
    status: null,
    timedOut: true,
    blockedPages: [{ ruleId: "offline-error", kind: "offline", summary: "网络连接失败", count: 4 }]
  });
  assert.equal(timeout.domain, "environment");
  assert.equal(timeout.confidence, "medium");
  assert.ok(timeout.evidence.some((entry) => entry.includes("命中 4 次")));
});

test("failure taxonomy: 有阻塞证据时只有被测包自身崩溃仍判应用缺陷", () => {
  const blockedPages = [{ ruleId: "app-foreground-lost", kind: "app-foreground-lost", summary: "桌面" }];
  const thirdParty = classifyFailure({
    status: failedStatus(),
    appPackage: "com.example.app",
    crashes: [{ id: "c1", kind: "java", package: "com.android.systemui", exceptionClass: "E" }],
    blockedPages
  });
  assert.equal(thirdParty.domain, "environment");
  assert.equal(thirdParty.confidence, "medium");

  const ownCrash = classifyFailure({
    status: failedStatus(),
    appPackage: "com.example.app",
    crashes: [{ id: "c2", kind: "java", package: "com.example.app", exceptionClass: "NPE" }],
    blockedPages
  });
  assert.equal(ownCrash.domain, "app-defect");
  assert.equal(ownCrash.confidence, "high");
  assert.deepEqual(ownCrash.evidence, ["c2"]);
});

test("failure taxonomy: 无阻塞证据时归因保持不变", () => {
  const result = classifyFailure({ status: failedStatus(), appPackage: "com.example.app" });
  assert.equal(result.domain, "behavior-or-design");
  assert.equal(result.confidence, "high");

  const explicitEnvironment = classifyFailure({
    status: { ...failedStatus(), error: "device offline: no devices connected" },
    blockedPages: [{ ruleId: "offline-error", kind: "offline", summary: "网络连接失败" }]
  });
  assert.equal(explicitEnvironment.domain, "environment");
  assert.equal(explicitEnvironment.confidence, "high");
});

test("blocked page: 屏幕结构签名对相同层级稳定、对变化敏感", () => {
  const nodes = [
    node({ text: "首页", bounds: "[0,0][100,100]" }),
    node({ text: "我的", clickable: true, className: "android.widget.Button" })
  ];
  const base = uiStructureSignature(nodes);
  assert.equal(base, uiStructureSignature(nodes.map((entry) => ({ ...entry }))));
  assert.notEqual(
    base,
    uiStructureSignature([...nodes, node({ text: "新弹层", bounds: "[0,100][100,200]" })])
  );
  assert.equal(base.length, 16);
});

test("blocked page: 停滞熔断阈值解析支持默认值、0 关闭与非法回退", () => {
  assert.equal(blockedPageStallThreshold({}), 5);
  assert.equal(blockedPageStallThreshold({ AOS_BLOCKED_PAGE_STALL_PROBES: "0" }), 0);
  assert.equal(blockedPageStallThreshold({ AOS_BLOCKED_PAGE_STALL_PROBES: "3" }), 3);
  assert.equal(blockedPageStallThreshold({ AOS_BLOCKED_PAGE_STALL_PROBES: "abc" }), 5);
  assert.equal(blockedPageStallThreshold({ AOS_BLOCKED_PAGE_STALL_PROBES: "-2" }), 5);
  assert.equal(blockedPageForegroundStallThreshold({}), 2);
  assert.equal(blockedPageForegroundStallThreshold({ AOS_BLOCKED_PAGE_FOREGROUND_STALL_PROBES: "0" }), 0);
  assert.equal(blockedPageForegroundStallThreshold({ AOS_BLOCKED_PAGE_FOREGROUND_STALL_PROBES: "4" }), 4);
});

test("failure taxonomy: 无进展熔断优先归因环境，不判应用缺陷", () => {
  const screen = classifyFailure({
    status: failedStatus(),
    appPackage: "com.example.app",
    stalled: { kind: "screen-unchanged", probes: 5 }
  });
  assert.equal(screen.domain, "environment");
  assert.equal(screen.confidence, "medium");
  assert.match(screen.reason, /无进展|熔断/);
  assert.ok(screen.evidence.includes("stall:screen-unchanged"));
  assert.ok(screen.evidence.includes("stall:probes=5"));

  const noItems = classifyFailure({
    status: { ...failedStatus(), testSummary: null, error: "阻塞页熔断：前台连续 2 次离开被测应用" },
    stalled: { kind: "foreground-lost", probes: 2 }
  });
  assert.equal(noItems.domain, "environment");
  assert.match(noItems.reason, /前台持续离开被测应用/);
});

test("failure taxonomy: 阻塞页与熔断同时命中时理由包含熔断细节", () => {
  const result = classifyFailure({
    status: failedStatus(),
    blockedPages: [{ ruleId: "app-foreground-lost", kind: "app-foreground-lost", summary: "桌面" }],
    stalled: { kind: "foreground-lost", probes: 3 }
  });
  assert.equal(result.domain, "environment");
  assert.equal(result.confidence, "medium");
  assert.match(result.reason, /熔断/);
  assert.ok(result.evidence.includes("blocked:app-foreground-lost"));
  assert.ok(result.evidence.includes("stall:foreground-lost"));
});

function dumpExec(xml, calls = []) {
  return async (file, args) => {
    calls.push(args.join(" "));
    if (args.includes("dump")) return { code: 0, stdout: "", stderr: "", error: null };
    return { code: 0, stdout: xml, stderr: "", error: null };
  };
}

test("blocked page: 权限弹窗自动恢复只点系统包内的安全按钮", async () => {
  const xml =
    '<hierarchy>' +
    '<node package="com.google.android.permissioncontroller" class="android.app.AlertDialog" text="允许获取位置信息" content-desc="" clickable="false" bounds="[0,800][1080,1600]"/>' +
    '<node package="com.google.android.permissioncontroller" class="android.widget.Button" text="允许" content-desc="" clickable="true" bounds="[700,1200][840,1300]"/>' +
    "</hierarchy>";
  const calls = [];
  const probe = createAndroidBlockedPageProbe({
    rootDir: "/nonexistent-aos-project",
    appPackage: "com.example.app",
    env: {},
    exec: dumpExec(xml, calls)
  });
  const observed = await probe({ serial: "emulator-5554", nowMs: NOW, autoRecover: true });
  assert.equal(observed.status, "observed");
  assert.equal(observed.observation?.ruleId, "android-permission");
  assert.equal(observed.recovery?.ok, true);
  assert.equal(observed.recovery?.ruleId, "android-permission");
  assert.equal(observed.recovery?.targetText, "允许");
  assert.equal(observed.recovery?.x, 770);
  assert.equal(observed.recovery?.y, 1250);
  assert.equal(observed.recovery?.error, null);
  assert.equal(observed.recovery?.verification, "blocked", "点击成功不代表阻塞页已清除");
  assert.equal(observed.recovery?.verificationReason, "blocked:android-permission");
  assert.equal(calls.filter((line) => line.includes("uiautomator dump")).length, 2);
  assert.equal(calls.filter((line) => line.includes("input tap")).length, 1);
  assert.ok(calls.some((line) => line.includes("input tap 770 1250")));
});

test("blocked page: 开屏广告自动恢复点击跳过", async () => {
  const xml =
    '<hierarchy><node package="com.example.app" class="android.widget.Button" text="跳过" content-desc="" clickable="true" bounds="[900,100][1000,200]"/></hierarchy>';
  const calls = [];
  const probe = createAndroidBlockedPageProbe({
    rootDir: "/nonexistent-aos-project",
    appPackage: "com.example.app",
    env: {},
    exec: dumpExec(xml, calls)
  });
  const observed = await probe({ serial: "emulator-5554", nowMs: NOW, autoRecover: true });
  assert.equal(observed.observation?.ruleId, "interstitial-ad");
  assert.equal(observed.recovery?.ok, true);
  assert.equal(observed.recovery?.targetText, "跳过");
  assert.equal(observed.recovery?.x, 950);
  assert.equal(observed.recovery?.y, 150);
});

const RECOVERY_PERMISSION_XML =
  '<hierarchy><node package="com.google.android.permissioncontroller" class="android.app.AlertDialog" text="允许获取位置信息" content-desc="" clickable="false" bounds="[0,800][1080,1600]"/><node package="com.google.android.permissioncontroller" class="android.widget.Button" text="允许" content-desc="" clickable="true" bounds="[700,1200][840,1300]"/></hierarchy>';
const RECOVERY_APP_XML =
  '<hierarchy><node package="com.example.app" class="android.widget.TextView" text="商品列表" content-desc="" clickable="false" bounds="[0,0][1080,1600]"/></hierarchy>';

function recoveryScenario({
  appPackage = "com.example.app",
  afterXml = RECOVERY_APP_XML,
  tapResult = {},
  dumpResult = {},
  readResult = { stdout: afterXml }
} = {}) {
  const calls = [];
  const responses = [{}, { stdout: RECOVERY_PERMISSION_XML }, tapResult, dumpResult, readResult];
  const probe = createAndroidBlockedPageProbe({
    rootDir: "/nonexistent-aos-project",
    appPackage,
    env: {},
    exec: async (file, args, options) => {
      calls.push({ command: args.join(" "), timeoutMs: options?.timeoutMs });
      assert.ok(responses.length > 0, "不应额外点击或重试复查");
      const response = responses.shift();
      if (response instanceof Error) throw response;
      return { code: 0, stdout: "", stderr: "", error: null, ...response };
    }
  });
  return { probe, calls };
}

const RECOVERY_PROBE_INPUT = { serial: "emulator-5554", nowMs: NOW, autoRecover: true };

test("blocked page: 一次有界复查确认已知阻塞清除，保留动作前证据", async () => {
  const beforeProbe = createAndroidBlockedPageProbe({
    rootDir: "/nonexistent-aos-project",
    appPackage: "com.example.app",
    env: {},
    exec: dumpExec(RECOVERY_PERMISSION_XML)
  });
  const before = await beforeProbe({ serial: "emulator-5554", nowMs: NOW });
  const { probe, calls } = recoveryScenario();
  const observed = await probe(RECOVERY_PROBE_INPUT);
  assert.equal(observed.status, "observed");
  assert.equal(observed.recovery?.ok, true);
  assert.equal(observed.recovery?.error, null);
  assert.equal(observed.recovery?.verification, "confirmed");
  assert.equal(observed.recovery?.verificationReason, null);
  assert.deepEqual(observed.observation, before.observation);
  assert.equal(observed.signature, before.signature);
  assert.deepEqual(calls, [
    { command: "-s emulator-5554 shell uiautomator dump /sdcard/mobile-testing-window.xml", timeoutMs: 15_000 },
    { command: "-s emulator-5554 shell cat /sdcard/mobile-testing-window.xml", timeoutMs: 10_000 },
    { command: "-s emulator-5554 shell input tap 770 1250", timeoutMs: 10_000 },
    { command: "-s emulator-5554 shell uiautomator dump /sdcard/mobile-testing-window.xml", timeoutMs: 15_000 },
    { command: "-s emulator-5554 shell cat /sdcard/mobile-testing-window.xml", timeoutMs: 10_000 }
  ]);
});

test("blocked page: 复查出现不同阻塞规则仍为 blocked，不追加安全点击", async (t) => {
  for (const { ruleId, xml } of [
    {
      ruleId: "offline-error",
      xml: '<hierarchy><node package="com.example.app" class="android.widget.TextView" text="网络连接失败"/></hierarchy>'
    },
    {
      ruleId: "interstitial-ad",
      xml: '<hierarchy><node package="com.example.app" class="android.widget.Button" text="跳过" clickable="true" bounds="[900,100][1000,200]"/></hierarchy>'
    },
    {
      ruleId: "app-foreground-lost",
      xml: '<hierarchy><node package="com.miui.home" class="android.widget.TextView" text="桌面"/></hierarchy>'
    }
  ]) {
    await t.test(ruleId, async () => {
      const { probe, calls } = recoveryScenario({ afterXml: xml });
      const observed = await probe(RECOVERY_PROBE_INPUT);
      assert.equal(observed.observation?.ruleId, "android-permission");
      assert.equal(observed.recovery?.ruleId, "android-permission");
      assert.equal(observed.recovery?.ok, true);
      assert.equal(observed.recovery?.verification, "blocked");
      assert.equal(observed.recovery?.verificationReason, `blocked:${ruleId}`);
      assert.equal(calls.length, 5);
      assert.equal(calls.filter(({ command }) => command.includes("input tap")).length, 1);
    });
  }
});

test("blocked page: 无可靠应用节点证据的复查只能 unverified", async (t) => {
  for (const { name, reason, ...scenario } of [
    { name: "appPackage 未知", appPackage: null, reason: "app-package-unknown" },
    { name: "appPackage 为空", appPackage: "", reason: "app-package-unknown" },
    { name: "appPackage 仅空白", appPackage: "  ", reason: "app-package-unknown" },
    {
      name: "只有其它应用可见",
      afterXml: '<hierarchy><node package="com.other.app" class="android.widget.TextView" text="商品列表"/></hierarchy>',
      reason: "app-not-visible"
    },
    { name: "空节点树", afterXml: "<hierarchy/>", reason: "empty-nodes" },
    { name: "不可读节点", afterXml: "<hierarchy><node/></hierarchy>", reason: "empty-nodes" },
    { name: "损坏 XML", afterXml: "not xml", reason: "empty-nodes" },
    { name: "截断节点", afterXml: '<hierarchy><node package="com.example.app"', reason: "empty-nodes" },
    { name: "空 XML", afterXml: "", reason: "dump-unavailable:cat exit 0" },
    { name: "仅空白 XML", afterXml: " \n ", reason: "dump-unavailable:cat exit 0" }
  ]) {
    await t.test(name, async () => {
      const { probe, calls } = recoveryScenario(scenario);
      const observed = await probe(RECOVERY_PROBE_INPUT);
      assert.equal(observed.status, "observed");
      assert.equal(observed.observation?.ruleId, "android-permission");
      assert.equal(observed.recovery?.ok, true);
      assert.equal(observed.recovery?.error, null);
      assert.equal(observed.recovery?.verification, "unverified");
      assert.equal(observed.recovery?.verificationReason, reason);
      assert.equal(calls.length, 5);
    });
  }
});

test("blocked page: 复查失败或抛错保留点击成功与动作前证据，不重试", async (t) => {
  for (const { name, reason, callCount, ...scenario } of [
    { name: "dump 非零退出", dumpResult: { code: 1 }, reason: "uiautomator exit 1", callCount: 4 },
    { name: "dump 超时", dumpResult: { error: "timeout" }, reason: "timeout", callCount: 4 },
    { name: "dump 抛错", dumpResult: new Error("dump threw"), reason: "dump threw", callCount: 4 },
    { name: "读取失败", readResult: { code: 1 }, reason: "cat exit 1", callCount: 5 },
    { name: "读取抛错", readResult: new Error("read threw"), reason: "read threw", callCount: 5 }
  ]) {
    await t.test(name, async () => {
      const { probe, calls } = recoveryScenario(scenario);
      const observed = await probe(RECOVERY_PROBE_INPUT);
      assert.equal(observed.status, "observed");
      assert.equal(observed.observation?.ruleId, "android-permission");
      assert.equal(observed.recovery?.ok, true);
      assert.equal(observed.recovery?.error, null);
      assert.equal(observed.recovery?.verification, "unverified");
      assert.equal(observed.recovery?.verificationReason, `dump-unavailable:${reason}`);
      assert.equal(calls.length, callCount);
    });
  }
});

test("blocked page: 点击失败或抛错时不复查，verificationReason 为 tap-failed", async (t) => {
  for (const { name, tapResult, error } of [
    { name: "非零退出", tapResult: { code: 1 }, error: "adb exit 1" },
    { name: "code 0 但带错误", tapResult: { error: "timeout" }, error: "timeout" },
    { name: "点击抛错", tapResult: new Error("tap threw"), error: "tap threw" }
  ]) {
    await t.test(name, async () => {
      const { probe, calls } = recoveryScenario({ tapResult });
      const observed = await probe(RECOVERY_PROBE_INPUT);
      assert.equal(observed.status, "observed");
      assert.equal(observed.observation?.ruleId, "android-permission");
      assert.equal(observed.recovery?.ok, false);
      assert.equal(observed.recovery?.error, error);
      assert.equal(observed.recovery?.verification, "unverified");
      assert.equal(observed.recovery?.verificationReason, "tap-failed");
      assert.equal(calls.length, 3);
      assert.equal(calls.filter(({ command }) => command.includes("uiautomator dump")).length, 1);
      assert.equal(calls.filter(({ command }) => command.includes("input tap")).length, 1);
    });
  }
});

test("blocked page: 未请求 autoRecover 时不点击，登录墙永不自动处置", async () => {
  const permissionXml =
    '<hierarchy><node package="com.google.android.permissioncontroller" class="android.app.AlertDialog" text="允许获取位置信息" content-desc="" clickable="false" bounds="[0,800][1080,1600]"/><node package="com.google.android.permissioncontroller" class="android.widget.Button" text="允许" content-desc="" clickable="true" bounds="[700,1200][840,1300]"/></hierarchy>';
  const calls = [];
  const probe = createAndroidBlockedPageProbe({
    rootDir: "/nonexistent-aos-project",
    appPackage: "com.example.app",
    env: {},
    exec: dumpExec(permissionXml, calls)
  });
  const observed = await probe({ serial: "emulator-5554", nowMs: NOW });
  assert.equal(observed.recovery, undefined);
  assert.equal(calls.some((line) => line.includes("input tap")), false);

  const loginXml =
    '<hierarchy><node package="com.example.app" class="android.widget.EditText" text="" content-desc="" clickable="true" bounds="[100,500][900,600]"/><node package="com.example.app" class="android.widget.Button" text="登录" content-desc="" clickable="true" bounds="[400,700][680,800]"/></hierarchy>';
  const loginProbe = createAndroidBlockedPageProbe({
    rootDir: "/nonexistent-aos-project",
    appPackage: "com.example.app",
    env: {},
    exec: dumpExec(loginXml)
  });
  const login = await loginProbe({ serial: "emulator-5554", nowMs: NOW, autoRecover: true });
  assert.equal(login.observation?.ruleId, "login-wall");
  assert.equal(login.recovery, undefined);
});

test("blocked page: 恢复目标 bounds 非法或 adb 缺失时放弃点击", async () => {
  const badBoundsXml =
    '<hierarchy><node package="com.google.android.permissioncontroller" class="android.app.AlertDialog" text="允许获取位置信息" content-desc="" clickable="false" bounds="[0,800][1080,1600]"/><node package="com.google.android.permissioncontroller" class="android.widget.Button" text="允许" content-desc="" clickable="true" bounds="bad"/></hierarchy>';
  const calls = [];
  const probe = createAndroidBlockedPageProbe({
    rootDir: "/nonexistent-aos-project",
    appPackage: "com.example.app",
    env: {},
    exec: dumpExec(badBoundsXml, calls)
  });
  const observed = await probe({ serial: "emulator-5554", nowMs: NOW, autoRecover: true });
  assert.equal(observed.observation?.ruleId, "android-permission");
  assert.equal(observed.recovery, undefined);
  assert.equal(calls.some((line) => line.includes("input tap")), false);
});

test("blocked page: 自动恢复开关与次数上限解析", () => {
  assert.equal(blockedPageAutoRecoverEnabled({}), false);
  assert.equal(blockedPageAutoRecoverEnabled({ AOS_BLOCKED_PAGE_AUTO_RECOVER: "0" }), false);
  assert.equal(blockedPageAutoRecoverEnabled({ AOS_BLOCKED_PAGE_AUTO_RECOVER: "1" }), true);
  assert.equal(blockedPageAutoRecoverEnabled({ AOS_BLOCKED_PAGE_AUTO_RECOVER: "true" }), true);
  assert.equal(blockedPageAutoRecoverEnabled({ AOS_BLOCKED_PAGE_AUTO_RECOVER: "yes" }), false);
  assert.equal(blockedPageAutoRecoverMax({}), 3);
  assert.equal(blockedPageAutoRecoverMax({ AOS_BLOCKED_PAGE_AUTO_RECOVER_MAX: "0" }), 0);
  assert.equal(blockedPageAutoRecoverMax({ AOS_BLOCKED_PAGE_AUTO_RECOVER_MAX: "5" }), 5);
  assert.equal(blockedPageAutoRecoverMax({ AOS_BLOCKED_PAGE_AUTO_RECOVER_MAX: "abc" }), 3);
});

test("blocked page: 自定义规则可关闭自动恢复，非法 autoRecoverText 仅告警", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aos-blockers-"));
  const designDir = path.join(dir, ".artemis", "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(
    path.join(designDir, "blockers.json"),
    JSON.stringify({
      rules: [
        {
          id: "custom-ad",
          kind: "interstitial",
          textPattern: "跳过广告",
          autoRecoverText: "跳过广告",
          autoRecover: false
        },
        { id: "custom-bad", kind: "interstitial", textPattern: "升级", autoRecoverText: "([" }
      ]
    })
  );
  const { rules, warnings } = loadBlockedPageRules(dir);
  const custom = rules.find((rule) => rule.id === "custom-ad");
  assert.equal(custom?.autoRecover, false);
  assert.equal(custom?.autoRecoverText, "跳过广告");
  assert.equal(rules.find((rule) => rule.id === "custom-bad")?.autoRecoverText, undefined);
  assert.ok(warnings.some((warning) => warning.includes("autoRecoverText")));
});
