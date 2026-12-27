import assert from "node:assert/strict";
import test from "node:test";

import { runStructuredIosCase } from "../dist/ios/structured-runner.js";

function node(id, label, value, x, y) {
  return { id, label, value, type: "Button", rect: { x, y, width: 120, height: 44 } };
}

function fakeDevice(initial, onAction = () => initial) {
  let nodes = initial;
  const calls = [];
  return {
    calls,
    serial: "sim-1",
    platform: "ios",
    capabilities: { back: "none" },
    async size() {
      return { width: 402, height: 874 };
    },
    async nodes() {
      return nodes;
    },
    async tap(x, y) {
      calls.push({ action: "tap", x, y });
      nodes = onAction(x, y, nodes);
    },
    async inputText(text, at) {
      calls.push({ action: "type", text, at });
      nodes = nodes.map((entry) =>
        entry.id === "search" ? { ...entry, value: text } : entry
      );
    },
    async swipe() {},
    async launch() {},
    async terminate() {
      return true;
    },
    async openUrl() {},
    async screenshot() {
      return Buffer.from("");
    },
    async handleAlerts() {
      return { handled: 0, tapped: [] };
    }
  };
}

test("ios structured runner: tap → expect、type 中文、wait", async () => {
  const screens = {
    login: [node("login_button", "登录", "", 20, 200)],
    home: [node("home_title", "首页", "首页", 20, 40), node("search_entry", "搜索", "", 20, 120)],
    search: [node("search", "搜索", "搜索", 10, 60)]
  };
  let current = "login";
  const calls = [];
  const device = {
    calls,
    serial: "sim-1",
    platform: "ios",
    capabilities: { back: "none" },
    async size() {
      return { width: 402, height: 874 };
    },
    async nodes() {
      return screens[current];
    },
    async tap(x, y) {
      calls.push({ action: "tap", x, y });
      if (current === "login" && x === 80 && y === 222) current = "home";
      else if (current === "home" && x === 80 && y === 142) current = "search";
    },
    async inputText(text) {
      calls.push({ action: "type", text });
      screens.search = [{ ...screens.search[0], value: text }];
    },
    async swipe() {},
    async launch() {},
    async terminate() {
      return true;
    },
    async openUrl() {},
    async screenshot() {
      return Buffer.from("");
    },
    async handleAlerts() {
      return { handled: 0, tapped: [] };
    }
  };

  const result = await runStructuredIosCase({
    device,
    sleep: async () => {},
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "login_button" },
        expect: { screen: "首页", hints: ["首页"] }
      },
      {
        stepIndex: 1,
        action: "tap",
        target: { kind: "text", value: "搜索" },
        expect: { hints: ["搜索"] }
      },
      {
        stepIndex: 2,
        action: "type",
        target: { kind: "resource-id", value: "search" },
        input: { kind: "text", text: "中文测试" },
        expect: { hints: ["中文测试"] }
      },
      {
        stepIndex: 3,
        action: "wait",
        timeoutMs: 10,
        expect: { hints: ["中文测试"] }
      }
    ]
  });
  assert.equal(result.status, "passed", JSON.stringify(result));
  assert.equal(result.steps.length, 4);
  assert.equal(result.steps[0].resolvedBy, "id");
  assert.ok(device.calls.some((entry) => entry.action === "type" && entry.text === "中文测试"));
});

test("ios structured runner: secretRef 执行期解析并在证据中脱敏", async () => {
  let nodes = [node("search", "搜索", "搜索", 10, 60)];
  const device = {
    serial: "sim-1",
    platform: "ios",
    capabilities: { back: "none" },
    async size() {
      return { width: 402, height: 874 };
    },
    async nodes() {
      return nodes;
    },
    async tap() {},
    async inputText(text) {
      nodes = [{ ...nodes[0], value: text }];
    },
    async swipe() {},
    async launch() {},
    async terminate() {
      return true;
    },
    async openUrl() {},
    async screenshot() {
      return Buffer.from("");
    },
    async handleAlerts() {
      return { handled: 0, tapped: [] };
    }
  };
  const action = {
    stepIndex: 0,
    action: "type",
    target: { kind: "resource-id", value: "search" },
    input: { kind: "secretRef", ref: "pw" },
    expect: { hints: ["s3cret中文"] }
  };
  const result = await runStructuredIosCase({
    device,
    sleep: async () => {},
    resolveSecret: (ref) => (ref === "pw" ? "s3cret中文" : null),
    actions: [action]
  });
  assert.equal(result.status, "passed", JSON.stringify(result));
  assert.equal(result.steps[0].actual.texts.includes("***"), true);
  assert.equal(JSON.stringify(result.steps[0].actual).includes("s3cret"), false);

  const missing = await runStructuredIosCase({
    device,
    sleep: async () => {},
    actions: [action]
  });
  assert.equal(missing.status, "error");
  assert.match(missing.error, /secret-unresolved:pw/);
});

test("ios structured runner: secretRef 证据脱敏覆盖逐字分隔回显", async () => {
  const secret = "UnicodeSecret123";
  const spaced = secret.split("").join("\u2006");
  let nodes = [node("search", "搜索", "搜索", 10, 60)];
  const device = {
    serial: "sim-1",
    platform: "ios",
    capabilities: { back: "none" },
    async size() {
      return { width: 402, height: 874 };
    },
    async nodes() {
      return nodes;
    },
    async tap() {},
    async inputText() {
      nodes = [{ ...nodes[0], value: spaced }];
    },
    async foregroundApp() {
      return "com.demo.app";
    },
    async swipe() {},
    async launch() {},
    async terminate() {
      return true;
    },
    async openUrl() {},
    async screenshot() {
      return Buffer.from("");
    },
    async handleAlerts() {
      return { handled: 0, tapped: [] };
    }
  };
  const result = await runStructuredIosCase({
    device,
    sleep: async () => {},
    resolveSecret: () => secret,
    appPackage: "com.demo.app",
    actions: [
      {
        stepIndex: 0,
        action: "type",
        target: { kind: "text", value: "搜索" },
        input: { kind: "secretRef", ref: "pw" }
      }
    ]
  });
  assert.equal(result.status, "passed", JSON.stringify(result));
  const evidence = JSON.stringify(result.steps[0].actual);
  assert.equal(evidence.includes(secret), false);
  assert.equal(
    evidence.replace(/[\u2000-\u200f\u2028-\u202f\u205f-\u206f\ufeff]/g, "").includes(secret),
    false
  );
  assert.ok(evidence.includes("***"));
});

test("ios structured runner: 软断言失败继续独立步骤并按依赖跳过，硬失败仍停止", async () => {
  const nodes = [
    node("soft", "软失败", "", 10, 10),
    node("dependent", "依赖步骤", "", 10, 100),
    node("independent", "独立步骤", "", 10, 190)
  ];
  const result = await runStructuredIosCase({
    device: fakeDevice(nodes),
    sleep: async () => {},
    dependencies: [{ stepIndex: 1, dependsOn: [0] }],
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "soft" },
        expect: { screen: "首页", severity: "soft" }
      },
      {
        stepIndex: 1,
        action: "tap",
        target: { kind: "resource-id", value: "dependent" },
        expect: { hints: ["依赖步骤"] }
      },
      {
        stepIndex: 2,
        action: "tap",
        target: { kind: "resource-id", value: "independent" },
        expect: { hints: ["独立步骤"] }
      }
    ]
  });
  assert.equal(result.status, "passed", JSON.stringify(result));
  assert.equal(result.softFailures, 1);
  assert.equal(result.hardFailures, 0);
  assert.deepEqual(result.observationErrors, []);
  assert.equal(result.error, undefined);
  assert.deepEqual(result.steps.map((step) => step.status), [
    "warning",
    "skipped",
    "passed"
  ]);
  assert.equal(result.steps[0].error, "screen-mismatch:首页");
  assert.equal(result.steps[0].severity, "soft");
  assert.equal(result.steps[1].dependencySkipped, true);
  assert.equal(result.steps[1].error, "dependency-skipped:0");

  const hard = await runStructuredIosCase({
    device: fakeDevice(nodes),
    sleep: async () => {},
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "soft" },
        expect: { screen: "首页" }
      },
      {
        stepIndex: 1,
        action: "tap",
        target: { kind: "resource-id", value: "independent" },
        expect: { hints: ["独立步骤"] }
      }
    ]
  });
  assert.equal(hard.status, "failed");
  assert.equal(hard.steps.length, 1);
  assert.equal(hard.hardFailures, 1);
  assert.equal(hard.softFailures, 0);
  assert.equal(hard.error, "step 0: screen-mismatch:首页");
});

test("ios structured runner: 旧 optional 仍按原失败行为；target/secret 错误不软化", async () => {
  const nodes = [node("field", "字段", "", 10, 10)];
  const legacy = await runStructuredIosCase({
    device: fakeDevice(nodes),
    sleep: async () => {},
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "missing" },
        optional: true
      }
    ]
  });
  assert.equal(legacy.status, "failed");
  assert.equal(legacy.softFailures, 0);
  assert.equal(legacy.hardFailures, 0);

  const softTarget = await runStructuredIosCase({
    device: fakeDevice(nodes),
    sleep: async () => {},
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "missing" },
        expect: { hints: ["字段"], severity: "soft" }
      }
    ]
  });
  assert.equal(softTarget.status, "failed");
  assert.equal(softTarget.softFailures, 0);
  assert.match(softTarget.error, /target-not-found/);

  const secret = await runStructuredIosCase({
    device: fakeDevice(nodes),
    sleep: async () => {},
    resolveSecret: () => null,
    actions: [
      {
        stepIndex: 0,
        action: "type",
        target: { kind: "resource-id", value: "field" },
        input: { kind: "secretRef", ref: "pw" },
        expect: { hints: ["字段"], severity: "soft" }
      }
    ]
  });
  assert.equal(secret.status, "error");
  assert.equal(secret.softFailures, 0);
  assert.match(secret.error, /secret-unresolved:pw/);
});

test("ios structured runner: 目标多候选/缺失/断言失败/不支持动作", async () => {
  const nodes = [
    node("a", "重复", "", 10, 10),
    node("b", "重复", "", 10, 100)
  ];
  const result = await runStructuredIosCase({
    device: fakeDevice(nodes),
    sleep: async () => {},
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "text", value: "重复" },
        expect: { hints: ["重复"] }
      }
    ]
  });
  assert.equal(result.status, "failed");
  assert.match(result.error, /target-ambiguous/);

  const missing = await runStructuredIosCase({
    device: fakeDevice(nodes),
    sleep: async () => {},
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "missing" },
        expect: { hints: ["x"] }
      }
    ]
  });
  assert.equal(missing.status, "failed");
  assert.match(missing.error, /target-not-found/);

  const mismatch = await runStructuredIosCase({
    device: fakeDevice([node("a", "错误页", "", 10, 10)]),
    sleep: async () => {},
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "text", value: "错误页" },
        expect: { screen: "首页" }
      }
    ]
  });
  assert.equal(mismatch.status, "failed");
  assert.match(mismatch.error, /screen-mismatch/);

  const unsupported = await runStructuredIosCase({
    device: fakeDevice(nodes),
    sleep: async () => {},
    actions: [{ stepIndex: 0, action: "back" }]
  });
  assert.equal(unsupported.status, "error");
  assert.match(unsupported.error, /unsupported-action/);
});

function spinner(x = 10, y = 10) {
  return { id: "spinner", label: "", value: "", type: "ActivityIndicator", rect: { x, y, width: 32, height: 32 } };
}

test("ios structured runner: 无 expect 时停在加载态 → loading-state 失败（最低断言）", async () => {
  const device = fakeDevice([node("go", "去首页", "", 20, 200), spinner()]);
  const result = await runStructuredIosCase({
    device,
    sleep: async () => {},
    stepTimeoutMs: 40,
    pollMs: 1,
    actions: [{ stepIndex: 0, action: "tap", target: { kind: "resource-id", value: "go" } }]
  });
  assert.equal(result.status, "failed", JSON.stringify(result));
  assert.match(result.error, /loading-state:still-loading/);
  assert.equal(result.hardFailures, 1);
  assert.equal(result.steps[0].status, "failed");
  assert.equal(result.steps[0].severity, "hard");
});

test("ios structured runner: 加载清除后才算稳定（静态 spinner 不作稳定证据）", async () => {
  const ready = [node("home_title", "首页", "首页", 20, 40)];
  const device = fakeDevice(
    [node("home_title", "首页", "首页", 20, 40), spinner()],
    () => ready
  );
  device.foregroundApp = async () => "com.demo.app";
  const result = await runStructuredIosCase({
    device,
    appPackage: "com.demo.app",
    sleep: async () => {},
    stepTimeoutMs: 200,
    pollMs: 1,
    actions: [{ stepIndex: 0, action: "tap", target: { kind: "resource-id", value: "home_title" } }]
  });
  assert.equal(result.status, "passed", JSON.stringify(result));
});

test("ios structured runner: 无 expect 时前台应用不符 → foreground-lost；不可读不制造失败", async () => {
  const staticNodes = [node("go", "去首页", "", 20, 200)];
  const device = fakeDevice(staticNodes);
  const actions = [{ stepIndex: 0, action: "tap", target: { kind: "resource-id", value: "go" } }];

  device.foregroundApp = async () => "com.other.app";
  const lost = await runStructuredIosCase({
    device,
    sleep: async () => {},
    stepTimeoutMs: 60,
    pollMs: 1,
    appPackage: "com.demo.app",
    actions
  });
  assert.equal(lost.status, "failed", JSON.stringify(lost));
  assert.match(lost.error, /foreground-lost:com\.other\.app/);

  device.foregroundApp = async () => "com.demo.app";
  const ok = await runStructuredIosCase({
    device,
    sleep: async () => {},
    stepTimeoutMs: 60,
    pollMs: 1,
    appPackage: "com.demo.app",
    actions
  });
  assert.equal(ok.status, "passed", JSON.stringify(ok));

  device.foregroundApp = async () => {
    throw new Error("wda unavailable");
  };
  const degraded = await runStructuredIosCase({
    device,
    sleep: async () => {},
    stepTimeoutMs: 60,
    pollMs: 1,
    appPackage: "com.demo.app",
    actions
  });
  assert.equal(degraded.status, "unverified", "前台读取失败不冒充已验证通过，也不制造断言失败");
  assert.equal(degraded.hardFailures, 0);
  assert.equal(degraded.steps[0].status, "unverified");
  assert.equal(degraded.steps[0].error, "foreground-unavailable");
});

test("ios structured runner: 最低校验不可用明确未验证，停止后续动作且不增加失败计数", async (t) => {
  for (const [name, configure, appPackage, reason] of [
    ["未实现", () => {}, "com.demo.app", "foreground-unsupported"],
    ["返回 null", (device) => { device.foregroundApp = async () => null; }, "com.demo.app", "foreground-unavailable"],
    ["返回空白", (device) => { device.foregroundApp = async () => "  "; }, "com.demo.app", "foreground-unavailable"],
    ["未配置应用", () => {}, null, "foreground-app-unspecified"],
    ["观察树为空", (device) => { device.nodes = async () => []; }, "com.demo.app", "observation-empty"]
  ]) {
    await t.test(name, async () => {
      const device = fakeDevice([node("go", "去首页", "", 20, 200)]);
      configure(device);
      const events = [];
      const result = await runStructuredIosCase({
        device,
        appPackage,
        sleep: async () => {},
        onStepEvent: (event) => events.push(event),
        actions: [
          { stepIndex: 0, action: "wait", timeoutMs: 1 },
          { stepIndex: 1, action: "tap", target: { kind: "resource-id", value: "go" } }
        ]
      });
      assert.equal(result.status, "unverified");
      assert.equal(result.steps.length, 1);
      assert.equal(result.steps[0].status, "unverified");
      assert.equal(result.steps[0].error, reason);
      assert.equal(result.steps[0].severity, undefined);
      assert.equal(result.hardFailures, 0);
      assert.equal(result.softFailures, 0);
      assert.deepEqual(device.calls, []);
      assert.equal(events.at(-1).status, "unverified");
    });
  }
});

test("ios structured runner: expect 在场时不叠加最低断言；minCheck=false 关闭", async () => {
  const device = fakeDevice([node("go", "去首页", "", 20, 200), spinner()]);
  const withExpect = await runStructuredIosCase({
    device,
    sleep: async () => {},
    stepTimeoutMs: 30,
    pollMs: 1,
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "resource-id", value: "go" },
        expect: { hints: ["去首页"] }
      }
    ]
  });
  assert.equal(withExpect.status, "passed", JSON.stringify(withExpect));

  const disabled = await runStructuredIosCase({
    device,
    sleep: async () => {},
    stepTimeoutMs: 30,
    pollMs: 1,
    minCheck: false,
    actions: [{ stepIndex: 0, action: "tap", target: { kind: "resource-id", value: "go" } }]
  });
  assert.equal(disabled.status, "passed", JSON.stringify(disabled));
});
