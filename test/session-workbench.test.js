import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

import ExcelJS from "exceljs";

import { MemoryStore } from "../dist/db/memory.js";
import { handlePanelRequest } from "../dist/panel/web.js";
import { handleArtifactRequest } from "../dist/panel/artifact-route.js";
import { runPanelSessionAction } from "../dist/panel/sessions.js";
import { capabilitiesForEngine } from "../dist/figma/session-control.js";
import { SessionService } from "../dist/figma/session-service.js";
import { shouldHandleSessionShortcut } from "../dist/console/session-shortcuts.js";
import { renderSessionWorkbench } from "../dist/console/session-page.js";
import { baseConfig, loadTestRuntime, makeTempDir, makeTempProject } from "./helpers.js";

function createFakeDom() {
  const all = [];
  const byId = new Map();
  const documentListeners = new Map();

  function matches(node, selector) {
    const attr = /^([a-zA-Z0-9-]+)?\[([a-zA-Z0-9-]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attr !== null) {
      const tag = attr[1];
      const name = attr[2];
      const value = attr[3];
      if (tag !== undefined && node.tagName !== tag.toUpperCase()) return false;
      if (!Object.prototype.hasOwnProperty.call(node.attrs, name)) return false;
      return value === undefined || String(node.attrs[name]) === value;
    }
    if (selector.startsWith("#")) return node.id === selector.slice(1);
    return false;
  }

  function descendants(node) {
    const out = [];
    for (const child of node.children) {
      if (child.nodeType === 3) continue;
      out.push(child);
      out.push(...descendants(child));
    }
    return out;
  }

  function unregisterTree(node) {
    if (node.nodeType === 3) return;
    const index = all.indexOf(node);
    if (index >= 0) all.splice(index, 1);
    if (node.id !== "" && byId.get(node.id) === node) byId.delete(node.id);
    for (const child of node.children) unregisterTree(child);
  }

  function registerTree(node) {
    if (node.nodeType === 3) return;
    if (!all.includes(node)) all.push(node);
    if (node.id !== "") byId.set(node.id, node);
    for (const child of node.children) registerTree(child);
  }

  function makeElement(tag, attrs = {}) {
    const listeners = new Map();
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      attrs: { ...attrs },
      children: [],
      parentNode: null,
      className: "",
      hidden: false,
      disabled: false,
      checked: false,
      isContentEditable: false,
      _text: "",
      get textContent() {
        return this._text;
      },
      set textContent(value) {
        this._text = String(value);
        for (const child of [...this.children]) unregisterTree(child);
        this.children = [];
      },
      get id() {
        return this.attrs.id ?? "";
      },
      set id(value) {
        this.attrs.id = String(value);
        if (this.parentNode !== null) byId.set(this.attrs.id, this);
      },
      get name() {
        return this.attrs.name ?? "";
      },
      set name(value) {
        this.attrs.name = String(value);
      },
      get value() {
        return this.attrs.value ?? "";
      },
      set value(value) {
        this.attrs.value = String(value);
      },
      get type() {
        return this.attrs.type ?? "";
      },
      set type(value) {
        this.attrs.type = String(value);
      },
      setAttribute(name, value) {
        this.attrs[name] = String(value);
        if (name === "id") byId.set(String(value), this);
      },
      getAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name)
          ? String(this.attrs[name])
          : null;
      },
      appendChild(child) {
        child.parentNode = this;
        this.children.push(child);
        registerTree(child);
        return child;
      },
      removeChild(child) {
        const index = this.children.indexOf(child);
        if (index >= 0) {
          this.children.splice(index, 1);
          child.parentNode = null;
          unregisterTree(child);
        }
        return child;
      },
      insertBefore(child, reference) {
        const index = this.children.indexOf(reference);
        child.parentNode = this;
        if (index >= 0) this.children.splice(index, 0, child);
        else this.children.push(child);
        registerTree(child);
        return child;
      },
      addEventListener(type, handler) {
        const entries = listeners.get(type) ?? [];
        entries.push(handler);
        listeners.set(type, entries);
      },
      dispatchEvent(event) {
        const originalPrevent = typeof event.preventDefault === "function" ? event.preventDefault : null;
        const payload = {
          ...event,
          currentTarget: this,
          target: event.target ?? this,
          defaultPrevented: false,
          preventDefault() {
            this.defaultPrevented = true;
            if (originalPrevent !== null) originalPrevent();
          }
        };
        for (const handler of listeners.get(payload.type) ?? []) handler(payload);
        return !payload.defaultPrevented;
      },
      closest(selector) {
        let current = this;
        while (current !== null && current !== undefined) {
          if (current.nodeType === 1 && matches(current, selector)) return current;
          current = current.parentNode;
        }
        return null;
      },
      contains(node) {
        let current = node;
        while (current !== null && current !== undefined) {
          if (current === this) return true;
          current = current.parentNode;
        }
        return false;
      },
      querySelector(selector) {
        return descendants(this).find((entry) => matches(entry, selector)) ?? null;
      },
      querySelectorAll(selector) {
        return descendants(this).filter((entry) => matches(entry, selector));
      },
      focus() {
        document.activeElement = this;
      }
    };
    return node;
  }

  const body = makeElement("body");
  const documentElement = makeElement("html");
  const document = {
    documentElement,
    body,
    hidden: false,
    activeElement: body,
    createElement(tag) {
      return makeElement(tag);
    },
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text), parentNode: null };
    },
    getElementById(id) {
      return byId.get(id) ?? null;
    },
    querySelector(selector) {
      return descendants(body).find((entry) => matches(entry, selector)) ?? null;
    },
    querySelectorAll(selector) {
      return descendants(body).filter((entry) => matches(entry, selector));
    },
    addEventListener(type, handler) {
      const entries = documentListeners.get(type) ?? [];
      entries.push(handler);
      documentListeners.set(type, entries);
    },
    dispatchEvent(event) {
      const originalPrevent = typeof event.preventDefault === "function" ? event.preventDefault : null;
      const payload = {
        ...event,
        currentTarget: document,
        target: event.target ?? body,
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
          if (originalPrevent !== null) originalPrevent();
        }
      };
      for (const handler of documentListeners.get(payload.type) ?? []) handler(payload);
      return !payload.defaultPrevented;
    }
  };
  registerTree(body);
  return { document, documentElement, body, makeElement, register: registerTree };
}

function inlineScripts(html) {
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((match) => match[1]);
}

function actionScript(html) {
  return inlineScripts(html).find((code) => code.includes("var config=")) ?? null;
}

function pollScript(html) {
  return /<script id="session-poll-script"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? null;
}

function runScript(code, dom, overrides = {}) {
  const context = {
    document: dom.document,
    window: {
      matchMedia: () => ({ matches: false })
    },
    location: { search: "?project=%2Ftmp%2Fdemo&section=session&id=s1", reload: () => undefined },
    fetch: () => Promise.reject(new Error("unexpected fetch")),
    setInterval: () => 1,
    clearInterval: () => undefined,
    setTimeout,
    clearTimeout,
    console,
    ...overrides
  };
  vm.createContext(context);
  vm.runInContext(code, context);
  return context;
}

async function flushAsync() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

const STARTED = "2026-12-06T10:00:00.000Z";
const FINISHED = "2026-12-06T10:00:05.000Z";

function planFixture(instruction = "点击登录") {
  return {
    id: "plan-1",
    revision: 3,
    source: { intent: "登录", taskDesc: "打开应用并登录" },
    steps: [
      { id: "s1", kind: "launch", app: "demo.app", reset: "none" },
      {
        id: "s2",
        kind: "action",
        action: { instruction },
        confidence: 1
      },
      {
        id: "s3",
        kind: "assert",
        expectation: { hints: ["首页"] },
        severity: "hard"
      },
      { id: "s4", kind: "wait", condition: { timeoutMs: 1000 } },
      { id: "s5", kind: "manual", instruction: "人工检查登录态" }
    ]
  };
}

function triageFixture(overrides = {}) {
  return {
    schemaVersion: 1,
    generatedBy: "deterministic",
    verdict: "failed",
    gate: { attemptId: "attempt-1", result: "fail", reasons: ["assert"] },
    assertionFailures: { hard: 1, soft: 0 },
    domain: "case-defect",
    confidence: "high",
    summary: "硬断言失败",
    reason: "断言未命中",
    evidence: [
      { kind: "trace", label: "执行轨迹", path: "trace-1" },
      {
        kind: "screenshot",
        label: "步骤截图：s3",
        path: ".artemis/traces/t1/s3.png",
        stepId: "s3",
        index: 2
      },
      { kind: "ax", label: "AX：首页标题", stepId: "s3", index: 2 }
    ],
    nextSteps: [{ kind: "edit-plan", label: "调整计划", available: true }],
    notes: ["确定性规则：硬断言失败"],
    advisory: null,
    sideEffects: { llm: false, jira: false, flaky: false },
    ...overrides
  };
}

function attemptFixture() {
  return {
    attemptId: "attempt-1",
    sessionId: "s1",
    planId: "plan-1",
    planRevision: 3,
    kind: "initial",
    status: "completed",
    verdict: "failed",
    assertionFailures: { hard: 1, soft: 0 },
    startedAt: STARTED,
    finishedAt: FINISHED,
    steps: [
      { stepId: "s1", index: 0, status: "passed" },
      { stepId: "s2", index: 1, status: "passed" },
      { stepId: "s3", index: 2, status: "failed", severity: "hard" },
      { stepId: "s4", index: 3, status: "skipped" }
    ],
    reason: "断言未命中",
    traceId: "trace-1"
  };
}

function detailFixture({
  status = "completed",
  capabilities = capabilitiesForEngine("native", "p0"),
  plan = planFixture(),
  warnings = [],
  extraEvents = [],
  triage = triageFixture(),
  platform = "android",
  deviceSerial = "emulator-1",
  attempts
} = {}) {
  const terminal = status === "completed" || status === "cancelled" || status === "error";
  const started = status === "ready" || status === "planning" || status === "needs-input" ? null : STARTED;
  const finished = terminal ? FINISHED : null;
  const attempt = attemptFixture();
  const result = terminal
    ? {
        attemptId: "attempt-1",
        verdict: "failed",
        assertionFailures: { hard: 1, soft: 0 },
        gate: { attemptId: "attempt-1", result: "fail", reasons: ["assert"] }
      }
    : null;
  const events = [
    {
      seq: 1,
      sessionId: "s1",
      at: "2026-12-06T09:59:00.000Z",
      type: "precondition.evaluated",
      payload: { status: "ready", issues: null }
    },
    {
      seq: 2,
      sessionId: "s1",
      at: STARTED,
      type: "step.start",
      attemptId: "attempt-1",
      payload: { stepIndex: 0, stepId: "s1", action: "launch" }
    },
    {
      seq: 3,
      sessionId: "s1",
      at: "2026-12-06T10:00:01.000Z",
      type: "step.finish",
      attemptId: "attempt-1",
      payload: { stepIndex: 0, stepId: "s1", status: "passed", screenshotPath: null }
    },
    {
      seq: 4,
      sessionId: "s1",
      at: "2026-12-06T10:00:02.000Z",
      type: "step.start",
      attemptId: "attempt-1",
      payload: { stepIndex: 2, stepId: "s3", action: "assert" }
    },
    {
      seq: 5,
      sessionId: "s1",
      at: "2026-12-06T10:00:04.000Z",
      type: "step.finish",
      attemptId: "attempt-1",
      payload: { stepIndex: 2, stepId: "s3", status: "failed", screenshotPath: null }
    },
    ...extraEvents
  ];
  for (const warning of warnings) {
    const code = warning.slice("loss:".length).split("@")[0];
    events.push({
      seq: events.length + 1,
      sessionId: "s1",
      at: FINISHED,
      type: "session.warning",
      payload: { code, planRevision: 3 }
    });
  }
  return {
    schemaVersion: 1,
    session: {
      id: "s1",
      sessionGroupId: "g1",
      projectId: "demo",
      taskId: null,
      status,
      intent: { goal: "登录", platforms: ["android"] },
      planId: "plan-1",
      planRevision: 3,
      platform,
      deviceSerial,
      sourceSnapshot: null,
      startedAt: started,
      finishedAt: finished,
      result
    },
    plan,
    result,
    attempts: attempts ?? (status === "completed" ? [attempt] : []),
    events,
    warnings,
    capabilities,
    triage
  };
}

async function makeHarness(detail) {
  const store = new MemoryStore();
  const workspace = makeTempDir("aos-session-workbench-");
  const projectDir = path.join(workspace, "demo");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.writeFileSync(path.join(projectDir, "aos.config.jsonc"), JSON.stringify(baseConfig()), "utf-8");
  await store.upsertProject({ rootPath: projectDir, name: "demo" });
  const deps = {
    store,
    env: {},
    workspaceRoot: workspace,
    runtimeFor: async () => ({ project: { rootDir: projectDir } }),
    sessionServiceFor: () => ({
      async export(sessionId) {
        if (sessionId !== "s1") throw new Error(`session-not-found:${sessionId}`);
        return detail;
      }
    })
  };
  const pageUrl = (suffix = "") =>
    new URL(
      `http://x/panel?project=${encodeURIComponent(projectDir)}&section=session&id=s1${suffix}`
    );
  return { deps, projectDir, pageUrl };
}

function assertNoIllegalStepControls(html) {
  assert.ok(!html.includes(">暂停<"), "P0 不得出现暂停按钮");
  assert.ok(!html.includes(">继续<"), "P0 不得出现继续按钮");
  assert.ok(!html.includes(">重试当前步骤<"), "P0 不得重试当前步骤");
}

test("workbench: proxy 无 step 控制且标事后；native P0 只有完成后停止/case重跑", async () => {
  const proxy = detailFixture({
    capabilities: capabilitiesForEngine("proxy", "p0"),
    warnings: ["loss:proxy-assertions-unresolved"],
    triage: triageFixture({
      verdict: "unverified",
      domain: null,
      confidence: null,
      summary: "执行完成，但代理执行无法核对已声明断言",
      reason: "代理断言不可解析",
      evidence: []
    })
  });
  const proxyHarness = await makeHarness(proxy);
  const proxyPage = await handlePanelRequest(proxyHarness.pageUrl(), proxyHarness.deps);
  assert.equal(proxyPage.status, 200);
  assertNoIllegalStepControls(proxyPage.body);
  assert.match(proxyPage.body, /停止当前用例/);
  assert.match(proxyPage.body, /事后步骤/);
  assert.match(proxyPage.body, /重跑该用例/);
  assert.ok(!proxyPage.body.includes("实时画面 (实时)"), "不得伪造实时画面");
  assert.match(proxyPage.body, /data-evidence-missing="screenshot"/, "代理 case 时间线标记缺失截图");
  assert.match(proxyPage.body, /data-evidence-missing="screenshot">截图：尚未采集/);
  assert.match(proxyPage.body, /data-evidence-missing="session"/, "会话级证据缺失有显式标记");
  assert.match(proxyPage.body, /data-case-evidence-missing/, "case 时间线显式标注缺失证据");
  assert.ok(!proxyPage.body.includes("缺失时显示「尚未采集」"), "不靠静态文案冒充证据缺失");
  assert.ok(!proxyPage.body.includes("未采集的截图显示「尚未采集」"));

  const native = detailFixture({ capabilities: capabilitiesForEngine("native", "p0") });
  const nativeHarness = await makeHarness(native);
  const nativePage = await handlePanelRequest(nativeHarness.pageUrl(), nativeHarness.deps);
  assert.equal(nativePage.status, 200);
  assert.match(nativePage.body, /完成后停止/);
  assert.ok(!nativePage.body.includes("重试当前步骤"));
  assert.match(nativePage.body, /重跑该用例/);
  assertNoIllegalStepControls(nativePage.body);
  assert.match(nativePage.body, /data-evidence-missing="screenshot"/, "native 步骤缺失截图显式标记");
  assert.ok(!nativePage.body.includes('data-evidence-missing="session"'), "有证据时不伪造会话级缺失");

  const ios = detailFixture({
    capabilities: capabilitiesForEngine("ios-llm", "p0"),
    platform: "ios",
    deviceSerial: "SIM-1"
  });
  const iosHarness = await makeHarness(ios);
  const iosPage = await handlePanelRequest(iosHarness.pageUrl(), iosHarness.deps);
  assert.equal(iosPage.status, 200);
  assertNoIllegalStepControls(iosPage.body);
  assert.match(iosPage.body, /停止当前用例/);

  const unknown = detailFixture({ capabilities: capabilitiesForEngine("mystery", "p0") });
  const unknownHarness = await makeHarness(unknown);
  const unknownPage = await handlePanelRequest(unknownHarness.pageUrl(), unknownHarness.deps);
  assert.equal(unknownPage.status, 200);
  assertNoIllegalStepControls(unknownPage.body);
  assert.match(unknownPage.body, /不支持停止/);
  assert.ok(!unknownPage.body.includes(">重跑该用例<"));
});

test("workbench: 快捷键只处理已支持动作，输入/设备接管时不拦截", () => {
  const nativeP0 = capabilitiesForEngine("native", "p0");
  const proxyP0 = capabilitiesForEngine("proxy", "p0");
  assert.equal(
    shouldHandleSessionShortcut({
      key: "r",
      tagName: "INPUT",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: false,
      status: "completed",
      capabilities: nativeP0
    }),
    false
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: " ",
      tagName: "DIV",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: false,
      status: "running",
      capabilities: proxyP0
    }),
    false
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: "r",
      tagName: "DIV",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: false,
      status: "completed",
      capabilities: nativeP0
    }),
    true
  );

  const pausable = { ...nativeP0, pause: true, resume: true };
  assert.equal(
    shouldHandleSessionShortcut({
      key: " ",
      tagName: "DIV",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: false,
      status: "running",
      capabilities: pausable
    }),
    true
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: " ",
      tagName: "DIV",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: false,
      status: "completed",
      capabilities: pausable
    }),
    false
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: " ",
      tagName: "BUTTON",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: false,
      status: "running",
      capabilities: pausable
    }),
    false,
    "按钮原生 Space 不拦截"
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: "r",
      tagName: "DIV",
      isContentEditable: true,
      timelineFocused: true,
      deviceTakeover: false,
      status: "completed",
      capabilities: nativeP0
    }),
    false
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: "r",
      tagName: "DIV",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: true,
      status: "completed",
      capabilities: nativeP0
    }),
    false
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: "r",
      tagName: "DIV",
      isContentEditable: false,
      timelineFocused: false,
      deviceTakeover: false,
      status: "completed",
      capabilities: nativeP0
    }),
    false
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: "s",
      tagName: "DIV",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: false,
      status: "running",
      capabilities: nativeP0
    }),
    false,
    "P0 不伪造 skip"
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: "r",
      tagName: "DIV",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: false,
      status: "running",
      capabilities: { ...nativeP0, retryStep: true }
    }),
    true
  );
  assert.equal(
    shouldHandleSessionShortcut({
      key: "r",
      tagName: "DIV",
      isContentEditable: false,
      timelineFocused: true,
      deviceTakeover: false,
      status: "running",
      capabilities: { ...nativeP0, retryStep: false, retryCase: true }
    }),
    false,
    "case 重跑只在结束后可用"
  );
  for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
    assert.equal(
      shouldHandleSessionShortcut({
        key: "r",
        tagName: "DIV",
        isContentEditable: false,
        timelineFocused: true,
        takeoverActive: false,
        status: "completed",
        capabilities: nativeP0,
        [modifier]: true
      }),
      false,
      `${modifier}+R 不重跑`
    );
    assert.equal(
      shouldHandleSessionShortcut({
        key: " ",
        tagName: "DIV",
        isContentEditable: false,
        timelineFocused: true,
        takeoverActive: false,
        status: "running",
        capabilities: pausable,
        [modifier]: true
      }),
      false,
      `${modifier}+Space 不暂停`
    );
  }
});

test("workbench: 计划编辑器带 revision、增删改排序与重生成", async () => {
  const ready = detailFixture({ status: "ready", triage: triageFixture({ verdict: null, domain: null, confidence: null }) });
  const harness = await makeHarness(ready);
  const page = await handlePanelRequest(harness.pageUrl(), harness.deps);
  assert.equal(page.status, 200);
  assert.match(page.body, /data-session-plan-editor/);
  assert.match(page.body, /expectedRevision/);
  assert.match(page.body, /update-plan/);
  assert.match(page.body, /regenerate-step/);
  assert.match(page.body, /regenerate-plan/);
  assert.match(page.body, /上移/);
  assert.match(page.body, /下移/);
  assert.match(page.body, /删除/);
  assert.match(page.body, /textarea/);
  assert.match(page.body, /开始执行/);

  const running = detailFixture({ status: "running" });
  const runningHarness = await makeHarness(running);
  const runningPage = await handlePanelRequest(runningHarness.pageUrl(), runningHarness.deps);
  assert.equal(runningPage.status, 200);
  assert.ok(!runningPage.body.includes("data-session-plan-editor"), "running 禁止编辑");
  assert.ok(!runningPage.body.includes("data-session-update-plan"), "running 不提交计划");
  assert.match(runningPage.body, /执行中不可编辑计划/);
});

test("workbench: 有损启动必须内联勾选损失代码，轮询只在 running 启用", async () => {
  const ready = detailFixture({
    status: "ready",
    capabilities: capabilitiesForEngine("proxy", "p0"),
    warnings: ["loss:proxy-assertions-unresolved", "loss:manual-assertion@ s2"],
    triage: triageFixture({ verdict: null, domain: null, confidence: null })
  });
  const harness = await makeHarness(ready);
  const page = await handlePanelRequest(harness.pageUrl(), harness.deps);
  assert.match(page.body, /acceptedLossCodes/);
  assert.match(page.body, /name="acceptedLossCode"/);
  assert.match(page.body, /proxy-assertions-unresolved/);
  assert.match(page.body, /data-session-start[^>]*disabled/);
  assert.ok(!page.body.includes("data-session-poll"), "未运行不启动轮询");

  const running = detailFixture({ status: "running" });
  const runningHarness = await makeHarness(running);
  const runningPage = await handlePanelRequest(runningHarness.pageUrl(), runningHarness.deps);
  const scripts = [...runningPage.body.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (match) => match[1]
  );
  for (const code of scripts) assert.doesNotThrow(() => new Function(code));
  assert.match(runningPage.body, /data-session-poll/);
  assert.match(runningPage.body, /\/panel\.json/);
  assert.match(runningPage.body, /document\.hidden/);
  assert.match(runningPage.body, /closest\("form"\)/);
  assert.ok(!runningPage.body.includes('http-equiv="refresh"'));
  const pollMatch = /<script id="session-poll-script"[^>]*>([\s\S]*?)<\/script>/.exec(
    runningPage.body
  );
  assert.ok(pollMatch, "轮询脚本单独存在");
  assert.ok(!pollMatch[1].includes("location.reload"), "轮询不得整页刷新");
  assert.match(pollMatch[1], /stopPolling\(status==="completed"\|\|status==="cancelled"\|\|status==="error"\)/, "仅终态显示结束");
  assert.match(pollMatch[1], /已暂停：轮询停止/, "暂停不冒充结束");
  assert.match(runningPage.body, /timeline\.addEventListener\("keydown"/, "时间线快捷键接线");
  assert.match(runningPage.body, /"takeoverActive":false/, "实际接管状态独立于能力位");
  assert.match(runningPage.body, /var sessionShortcutAction=function sessionShortcutAction/, "内联快捷键复用纯决策函数");
  assert.match(runningPage.body, /sessionShortcutAction\(\{key:e\.key/, "处理器调用同一决策函数");
  assert.ok(!runningPage.body.includes("config.capabilities.takeover"), "不使用能力位冒充接管状态");
  assert.match(runningPage.body, /navPending/, "g 导航前缀不冲突");
  assert.match(runningPage.body, /key:e\.key/, "处理器把按键交给纯决策函数");
  assert.match(runningPage.body, /input\.key === " "/, "Space 判定在共享函数内");
  assert.match(runningPage.body, /takeoverActive:config\.takeoverActive===true/);

  const completed = detailFixture({ status: "completed" });
  const completedHarness = await makeHarness(completed);
  const completedPage = await handlePanelRequest(completedHarness.pageUrl(), completedHarness.deps);
  assert.ok(!completedPage.body.includes("/panel.json"), "结束后停止轮询");

  const pausedHarness = await makeHarness(detailFixture({ status: "paused" }));
  const pausedPage = await handlePanelRequest(pausedHarness.pageUrl(), pausedHarness.deps);
  assert.ok(!pausedPage.body.includes("/panel.json"), "暂停不轮询");
  assert.match(pausedPage.body, /已暂停/);
  assert.ok(!pausedPage.body.includes("会话已结束"), "暂停不冒充结束");
});

test("workbench: running 轮询更新徽章/当前步骤/耗时（VM）", async () => {
  const detail = detailFixture({ status: "running", plan: planFixture() });
  const html = renderSessionWorkbench({ rootPath: "/tmp/demo", rootLabel: "demo", detail });
  assert.match(html, /data-step-badge data-step-status="pending"/);
  assert.match(html, /data-step-current hidden>当前步骤/);
  assert.match(html, /data-step-duration/);
  const poll = pollScript(html);
  assert.ok(poll, "running 页面包含轮询脚本");
  assert.match(poll, /\[data-step-badge\]/);
  assert.match(poll, /badge\.textContent/);
  assert.match(poll, /badge\.className/);
  assert.match(poll, /\[data-step-current\]/);
  assert.match(poll, /\[data-step-duration\]/);
  assert.match(poll, /configId&&session\.id!==configId/, "拒绝其他会话的陈旧 payload");

  const dom = createFakeDom();
  const timeline = dom.makeElement("ol", { id: "session-timeline" });
  dom.body.appendChild(timeline);
  const step = (id, index, durationText) => {
    const item = dom.makeElement("li", {
      "data-timeline-step": "",
      "data-step-id": id,
      "data-step-index": index,
      "data-step-status": "pending"
    });
    const badge = dom.makeElement("span", {
      "data-step-badge": "",
      "data-step-status": "pending"
    });
    badge.textContent = "未执行";
    badge.className = "c-badge";
    const current = dom.makeElement("strong", { "data-step-current": "" });
    current.hidden = true;
    const duration = dom.makeElement("span", { "data-step-duration": "" });
    duration.textContent = durationText;
    item.appendChild(badge);
    item.appendChild(current);
    item.appendChild(duration);
    timeline.appendChild(item);
    return item;
  };
  const first = step("s1", "0", "进行中 3.0s");
  const second = step("s2", "1", "进行中 2.0s");
  const statusStat = dom.makeElement("div", { "data-session-stat": "status" });
  dom.body.appendChild(statusStat);
  const attemptsStat = dom.makeElement("div", { "data-session-stat": "attempts" });
  dom.body.appendChild(attemptsStat);
  const end = dom.makeElement("p", { id: "session-live-end" });
  end.hidden = true;
  dom.body.appendChild(end);
  let tick = null;
  const payloads = [
    {
      view: "session",
      session: { id: "other-session", status: "running" },
      attempts: [{ steps: [{ stepId: "s1", index: 0, status: "passed" }] }]
    },
    {
      view: "session",
      session: { id: "s1", status: "running" },
      attempts: [
        {
          steps: [{ stepId: "s1", index: 1, status: "passed" }]
        }
      ],
      live: {
        attemptId: "attempt-1",
        currentIndex: 1,
        steps: [
          {
            stepId: "s1",
            planIndex: 0,
            index: 0,
            phase: "finish",
            status: "passed",
            durationMs: 3000
          },
          { stepId: "s2", planIndex: 1, index: 1, phase: "start" }
        ]
      }
    },
    {
      view: "session",
      session: { id: "s1", status: "completed" },
      attempts: [
        {
          steps: [
            { stepId: "s1", index: 1, status: "passed" },
            { stepId: "s2", index: 2, status: "passed" }
          ]
        }
      ],
      live: null
    }
  ];
  const fetch = async () => ({
    ok: true,
    json: async () => payloads.shift() ?? { view: "session", session: { id: "s1", status: "completed" } }
  });
  runScript(poll, dom, {
    fetch,
    setInterval: (handler) => {
      tick = handler;
      return 1;
    }
  });
  assert.equal(typeof tick, "function");

  tick();
  await flushAsync();
  const firstBadge = first.querySelector("[data-step-badge]");
  assert.equal(firstBadge.textContent, "未执行", "陈旧 payload 不更新");
  assert.equal(statusStat.textContent, "");

  tick();
  await flushAsync();
  assert.equal(firstBadge.textContent, "通过");
  assert.match(firstBadge.className, /c-badge-success/);
  assert.equal(firstBadge.getAttribute("data-step-status"), "passed");
  assert.equal(first.querySelector("[data-step-current]").hidden, true);
  assert.equal(first.querySelector("[data-step-duration]").textContent, "3.0s");
  assert.equal(second.querySelector("[data-step-current]").hidden, false, "全部步骤完成后仍保留当前标记");
  assert.equal(second.querySelector("[data-step-duration]").textContent, "进行中");
  assert.equal(statusStat.textContent, "执行中");
  assert.equal(dom.documentElement.getAttribute("data-session-status"), "running");

  tick();
  await flushAsync();
  assert.equal(second.querySelector("[data-step-current]").hidden, true);
  assert.equal(second.querySelector("[data-step-duration]").textContent, "已完成", "结束后不残留进行中");
  assert.equal(first.querySelector("[data-step-duration]").textContent, "已完成");
  assert.equal(end.hidden, false, "终态显示结束提示");
  assert.equal(statusStat.textContent, "已完成");
  assert.equal(dom.documentElement.getAttribute("data-session-status"), "completed");
});

test("workbench: 首次有损 start 409 内联生成勾选并允许重试（VM）", async () => {
  const detail = detailFixture({
    status: "ready",
    capabilities: capabilitiesForEngine("proxy", "p0"),
    warnings: []
  });
  const html = renderSessionWorkbench({ rootPath: "/tmp/demo", rootLabel: "demo", detail });
  const script = actionScript(html);
  assert.ok(script, "含操作脚本");
  assert.ok(
    !html.includes('<input type="checkbox" name="acceptedLossCode"'),
    "初始没有已知损失时不预先渲染勾选控件"
  );

  const dom = createFakeDom();
  const status = dom.makeElement("p", { id: "session-action-status" });
  dom.body.appendChild(status);
  const area = dom.makeElement("fieldset", { id: "session-loss-area" });
  dom.body.appendChild(area);
  const start = dom.makeElement("button", { "data-session-start": "" });
  dom.body.appendChild(start);
  const calls = [];
  let reloads = 0;
  const fetch = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          ok: false,
          code: "accepted_loss_required",
          error: "accepted-loss-required:loss-a,loss-b",
          lossCodes: ["loss-a", "loss-b"]
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  runScript(script, dom, {
    fetch,
    location: { search: "", reload: () => (reloads += 1) }
  });
  assert.equal(dom.document.querySelectorAll('input[name="acceptedLossCode"]').length, 0);
  dom.document.dispatchEvent({ type: "click", target: start });
  await flushAsync();
  const boxes = dom.document.querySelectorAll('input[name="acceptedLossCode"]');
  assert.deepEqual(
    boxes.map((box) => box.value),
    ["loss-a", "loss-b"],
    "服务端 409 的 lossCodes 立即渲染为勾选项"
  );
  assert.equal(start.disabled, true, "未勾选前禁止重试");
  for (const box of boxes) {
    box.checked = true;
    dom.document.dispatchEvent({ type: "change", target: box });
  }
  assert.equal(start.disabled, false, "全部勾选后可重新开始");
  dom.document.dispatchEvent({ type: "click", target: start });
  await flushAsync();
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].acceptedLossCodes, ["loss-a", "loss-b"]);
  assert.equal(reloads, 1);
});

test("workbench: 二次 409 合并旧勾选与新损失后提交并集（VM）", async () => {
  const detail = detailFixture({
    status: "ready",
    capabilities: capabilitiesForEngine("proxy", "p0"),
    warnings: []
  });
  const html = renderSessionWorkbench({ rootPath: "/tmp/demo", rootLabel: "demo", detail });
  const script = actionScript(html);
  assert.ok(script);

  const dom = createFakeDom();
  const status = dom.makeElement("p", { id: "session-action-status" });
  dom.body.appendChild(status);
  const area = dom.makeElement("fieldset", { id: "session-loss-area" });
  dom.body.appendChild(area);
  const start = dom.makeElement("button", { "data-session-start": "" });
  dom.body.appendChild(start);
  const calls = [];
  const fetch = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    if (calls.length === 1) {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          ok: false,
          code: "accepted_loss_required",
          lossCodes: ["loss-a", "loss-b"]
        })
      };
    }
    if (calls.length === 2) {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          ok: false,
          code: "accepted_loss_required",
          lossCodes: ["loss-b", "loss-c"]
        })
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  runScript(script, dom, {
    fetch,
    location: { search: "", reload: () => undefined }
  });

  const click = async () => {
    dom.document.dispatchEvent({ type: "click", target: start });
    await flushAsync();
  };
  await click();
  let boxes = dom.document.querySelectorAll('input[name="acceptedLossCode"]');
  assert.deepEqual(boxes.map((box) => box.value), ["loss-a", "loss-b"]);
  for (const box of boxes) {
    box.checked = true;
    dom.document.dispatchEvent({ type: "change", target: box });
  }
  await click();
  boxes = dom.document.querySelectorAll('input[name="acceptedLossCode"]');
  assert.deepEqual(
    boxes.map((box) => box.value),
    ["loss-a", "loss-b", "loss-c"],
    "旧损失不被替换"
  );
  assert.equal(boxes.find((box) => box.value === "loss-a").checked, true);
  assert.equal(boxes.find((box) => box.value === "loss-b").checked, true);
  assert.equal(boxes.find((box) => box.value === "loss-c").checked, false);
  assert.equal(start.disabled, true, "新增损失未勾选前禁止重试");
  boxes.find((box) => box.value === "loss-c").checked = true;
  dom.document.dispatchEvent({
    type: "change",
    target: boxes.find((box) => box.value === "loss-c")
  });
  await click();
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].acceptedLossCodes, ["loss-a", "loss-b", "loss-c"]);
});

test("workbench: 内联快捷键处理器与纯决策共享守卫（VM）", async () => {
  const detail = detailFixture({ status: "completed" });
  const html = renderSessionWorkbench({ rootPath: "/tmp/demo", rootLabel: "demo", detail });
  const script = actionScript(html);
  assert.ok(script);
  assert.match(script, /var sessionShortcutAction=function sessionShortcutAction/);
  assert.match(script, /sessionShortcutAction\(\{key:e\.key/);
  assert.match(html, /"takeoverActive":false/);
  assert.ok(!script.includes("config.capabilities.takeover"));

  const dom = createFakeDom();
  const timeline = dom.makeElement("ol", { id: "session-timeline", tabindex: "0" });
  dom.body.appendChild(timeline);
  const status = dom.makeElement("p", { id: "session-action-status" });
  dom.body.appendChild(status);
  dom.documentElement.setAttribute("data-session-status", "completed");
  let reloads = 0;
  const calls = [];
  const fetch = async (_url, options) => {
    calls.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  runScript(script, dom, {
    fetch,
    location: { search: "", reload: () => (reloads += 1) }
  });

  dom.document.activeElement = dom.body;
  timeline.dispatchEvent({ type: "keydown", key: "r" });
  await flushAsync();
  assert.equal(calls.length, 0, "时间线未聚焦不拦截");

  const input = dom.makeElement("input");
  dom.body.appendChild(input);
  dom.document.activeElement = input;
  timeline.dispatchEvent({ type: "keydown", key: "r" });
  await flushAsync();
  assert.equal(calls.length, 0, "输入框内 R 不拦截");

  const button = dom.makeElement("button");
  dom.body.appendChild(button);
  dom.document.activeElement = button;
  timeline.dispatchEvent({ type: "keydown", key: " " });
  await flushAsync();
  assert.equal(calls.length, 0, "按钮原生 Space 不拦截");

  const editable = dom.makeElement("div");
  editable.isContentEditable = true;
  dom.body.appendChild(editable);
  dom.document.activeElement = editable;
  timeline.dispatchEvent({ type: "keydown", key: "r" });
  await flushAsync();
  assert.equal(calls.length, 0, "contenteditable 不拦截");

  dom.document.activeElement = timeline;
  timeline.dispatchEvent({ type: "keydown", key: "r" });
  await flushAsync();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].command, { kind: "retry-case" });
  assert.equal(reloads, 1);
});

test("workbench: 证据索引按 1 基精确定位，不落到相邻步骤", () => {
  const detail = detailFixture({
    status: "completed",
    triage: triageFixture({
      evidence: [
        {
          kind: "screenshot",
          label: "步骤截图",
          path: ".artemis/traces/index-one.png",
          index: 1
        }
      ]
    })
  });
  const html = renderSessionWorkbench({ rootPath: "/tmp/demo", rootLabel: "demo", detail });
  const timeline = /<ol id="session-timeline"[\s\S]*?<\/ol>/.exec(html)?.[0] ?? "";
  const first = /<li data-timeline-step[^>]*data-step-id="s1"[\s\S]*?<\/li>/.exec(timeline)?.[0] ?? "";
  const second = /<li data-timeline-step[^>]*data-step-id="s2"[\s\S]*?<\/li>/.exec(timeline)?.[0] ?? "";
  const stepsWithEvidence = timeline
    .split("<li data-timeline-step")
    .slice(1)
    .filter((chunk) => chunk.includes("index-one.png"));
  assert.equal(stepsWithEvidence.length, 1, "证据只落到一个步骤");
  assert.match(first, /index-one\.png/, "index=1 对应第一步");
  assert.doesNotMatch(first, /data-evidence-missing="screenshot"/);
  assert.match(second, /data-evidence-missing="screenshot"/, "相邻步骤仍显式标记缺失");
  assert.doesNotMatch(second, /index-one\.png/);
});

test("workbench: Cmd/Ctrl/Alt 不触发重跑或暂停（VM）", async () => {
  const completedDetail = detailFixture({ status: "completed" });
  const completedHtml = renderSessionWorkbench({
    rootPath: "/tmp/demo",
    rootLabel: "demo",
    detail: completedDetail
  });
  const completedScript = actionScript(completedHtml);
  assert.ok(completedScript);
  const retryDom = createFakeDom();
  const retryTimeline = retryDom.makeElement("ol", { id: "session-timeline" });
  retryDom.body.appendChild(retryTimeline);
  retryDom.body.appendChild(retryDom.makeElement("p", { id: "session-action-status" }));
  retryDom.documentElement.setAttribute("data-session-status", "completed");
  const retryCalls = [];
  runScript(completedScript, retryDom, {
    fetch: async (_url, options) => {
      retryCalls.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    location: { search: "", reload: () => undefined }
  });
  retryDom.document.activeElement = retryTimeline;
  for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
    let prevented = false;
    retryTimeline.dispatchEvent({
      type: "keydown",
      key: "r",
      [modifier]: true,
      preventDefault() {
        prevented = true;
      }
    });
    await flushAsync();
    assert.equal(retryCalls.length, 0, `${modifier}+R 不得重跑`);
    assert.equal(prevented, false, `${modifier}+R 不得 preventDefault`);
  }
  retryTimeline.dispatchEvent({
    type: "keydown",
    key: "r",
    preventDefault() {
      return undefined;
    }
  });
  await flushAsync();
  assert.equal(retryCalls.length, 1);
  assert.equal(retryCalls[0].command.kind, "retry-case");

  const runningDetail = detailFixture({
    status: "running",
    capabilities: { ...capabilitiesForEngine("native", "p0"), pause: true, resume: true }
  });
  const runningHtml = renderSessionWorkbench({
    rootPath: "/tmp/demo",
    rootLabel: "demo",
    detail: runningDetail
  });
  const runningScript = actionScript(runningHtml);
  assert.ok(runningScript);
  const pauseDom = createFakeDom();
  const pauseTimeline = pauseDom.makeElement("ol", { id: "session-timeline" });
  pauseDom.body.appendChild(pauseTimeline);
  pauseDom.body.appendChild(pauseDom.makeElement("p", { id: "session-action-status" }));
  pauseDom.documentElement.setAttribute("data-session-status", "running");
  const pauseCalls = [];
  runScript(runningScript, pauseDom, {
    fetch: async (_url, options) => {
      pauseCalls.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
    location: { search: "", reload: () => undefined }
  });
  pauseDom.document.activeElement = pauseTimeline;
  for (const modifier of ["metaKey", "ctrlKey", "altKey"]) {
    let prevented = false;
    pauseTimeline.dispatchEvent({
      type: "keydown",
      key: " ",
      [modifier]: true,
      preventDefault() {
        prevented = true;
      }
    });
    await flushAsync();
    assert.equal(pauseCalls.length, 0, `${modifier}+Space 不得暂停`);
    assert.equal(prevented, false, `${modifier}+Space 不得 preventDefault`);
  }
  pauseTimeline.dispatchEvent({ type: "keydown", key: " " });
  await flushAsync();
  assert.equal(pauseCalls.length, 1);
  assert.equal(pauseCalls[0].command.kind, "pause");
});

test("workbench: 时间线/证据/Triage 不伪造采集且全量转义", async () => {
  const secret = "super-secret-payload";
  const detail = detailFixture({
    status: "completed",
    plan: planFixture(`点击 <img src=x onerror=alert(1)> 登录`),
    triage: triageFixture({
      summary: `<script>alert("triage")</script>`,
      reason: `原因 & <b>bold</b>`,
      notes: [`<em>note</em>`]
    }),
    extraEvents: [
      {
        seq: 98,
        sessionId: "s1",
        at: FINISHED,
        type: "step.finish",
        attemptId: "attempt-1",
        payload: {
          stepIndex: 3,
          stepId: "s4",
          status: "skipped",
          screenshotPath: ".artemis/traces/t1/s4.png",
          axSummary: "首页标题"
        }
      },
      {
        seq: 99,
        sessionId: "s1",
        at: FINISHED,
        type: "precondition.confirmed",
        payload: { instruction: secret, actor: "alice" }
      }
    ]
  });
  const harness = await makeHarness(detail);
  const page = await handlePanelRequest(harness.pageUrl(), harness.deps);
  assert.equal(page.status, 200);
  assert.ok(!page.body.includes("<img src=x"), "计划文本必须转义");
  assert.match(page.body, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.ok(!page.body.includes(`<script>alert("triage")</script>`));
  assert.match(page.body, /&lt;script&gt;alert\(&quot;triage&quot;\)&lt;\/script&gt;/);
  assert.ok(!page.body.includes(secret), "事件 payload 不回显");
  assert.match(page.body, /data-evidence-missing="screenshot"/);
  assert.match(page.body, /data-evidence-missing="screenshot">截图：尚未采集/);
  assert.match(page.body, /s3\.png/);
  assert.match(page.body, /s4\.png/, "原始 step 事件里的截图也作为证据");
  assert.match(page.body, /首页标题/, "axSummary 作为 AX 证据");
  assert.match(page.body, /确定性/);
  assert.match(page.body, /案例缺陷|用例缺陷/);
  assert.match(page.body, /高/);
  assert.match(page.body, /调整计划/);
  assert.ok(!page.body.includes("AI 摘要"), "P0 不展示 AI 摘要");
});

test("workbench: 无障碍、窄屏与快捷键帮助", async () => {
  const detail = detailFixture({ status: "running" });
  const harness = await makeHarness(detail);
  const page = await handlePanelRequest(harness.pageUrl(), harness.deps);
  assert.equal((page.body.match(/<h1[ >]/g) ?? []).length, 1);
  assert.equal((page.body.match(/<main[ >]/g) ?? []).length, 1);
  assert.match(page.body, /lang="zh-CN"/);
  assert.match(page.body, /:focus-visible/);
  assert.match(page.body, /@media \(max-width:960px\)/);
  assert.match(page.body, /prefers-reduced-motion/);
  assert.match(page.body, /id="session-timeline"[^>]*tabindex="0"/);
  assert.match(page.body, /id="session-shortcuts-help"/);
  assert.match(page.body, /重跑该用例（会话结束后）|重试当前步骤/);
  assert.ok(!page.body.includes("S 跳过当前步骤"), "P0 不展示 skip 快捷键");
  assert.equal((page.body.match(/<style>/g) ?? []).length, 1);
});

test("workbench: renderSessionWorkbench 可直接断言能力驱动按钮", () => {
  const html = renderSessionWorkbench({
    rootPath: "/tmp/demo",
    rootLabel: "demo",
    detail: detailFixture({ status: "running", capabilities: capabilitiesForEngine("native", "p0") })
  });
  assert.match(html, /完成后停止/);
  assertNoIllegalStepControls(html);

  const completed = renderSessionWorkbench({
    rootLabel: "demo",
    detail: detailFixture({ status: "completed", capabilities: capabilitiesForEngine("native", "p0") })
  });
  assert.match(completed, /重跑该用例/);
  assert.ok(!completed.includes("data-session-stop"), "结束后不显示停止");
});

function writeSessionSnapshot(projectDir, id, status = "completed") {
  const directory = path.join(projectDir, ".artemis", "design", "sessions");
  fs.mkdirSync(directory, { recursive: true });
  const document = {
    schemaVersion: 1,
    ownerId: "test-owner",
    updatedAt: "2026-12-06T10:01:00.000Z",
    session: {
      id,
      sessionGroupId: id,
      projectId: "demo",
      taskId: null,
      status,
      intent: { goal: "登录", platforms: ["android"] },
      planId: `plan-${id}`,
      planRevision: 2,
      platform: "android",
      deviceSerial: "emulator-1",
      sourceSnapshot: null,
      startedAt: "2026-12-06T10:00:00.000Z",
      finishedAt: status === "completed" ? "2026-12-06T10:01:00.000Z" : null,
      result:
        status === "completed"
          ? {
              attemptId: "attempt-1",
              verdict: "failed",
              assertionFailures: { hard: 1, soft: 0 },
              gate: { attemptId: "attempt-1", result: "fail", reasons: [] }
            }
          : null
    },
    attempts: []
  };
  fs.writeFileSync(
    path.join(directory, `${id}.json`),
    `${JSON.stringify(document, null, 2)}\n`,
    "utf-8"
  );
}

test("workbench: 只读角色不渲染写控件（viewer）", () => {
  const html = renderSessionWorkbench({
    rootPath: "/tmp/demo",
    rootLabel: "demo",
    capabilities: { actions: true, usage: true, mode: "http", role: "viewer", scopes: { sessions: false } },
    detail: detailFixture({ status: "ready" })
  });
  assert.match(html, /写操作未启用/);
  assert.ok(!html.includes("data-session-start"));
  assert.ok(!html.includes("data-session-plan-editor"));
  assert.ok(!html.includes("data-session-command"));
  assert.ok(!html.includes("data-session-resolve-precondition"));
  assert.ok(!html.includes('id="session-loss-area"'), "viewer 无损失勾选区");
  assert.ok(!html.includes('name="acceptedLossCode"'), "viewer 无损失勾选控件");
});

test("workbench: 宿主预检按 code 展示可降级勾选与硬阻断", () => {
  const detail = detailFixture({ status: "ready" });
  detail.preflight = {
    at: "2026-12-06T10:00:00.000Z",
    devicePresent: true,
    acceptedWarnings: [],
    checks: [
      { ok: false, reason: "insufficient-disk", message: "磁盘余量不足" },
      { ok: false, reason: "unavailable", message: "设备忙" },
      { ok: false, reason: "device-not-booted", message: "设备未启动" }
    ]
  };
  detail.warnings = ["loss:proxy-assertions-unresolved"];
  const html = renderSessionWorkbench({ rootPath: "/tmp/demo", detail });
  assert.match(html, /name="acceptedWarning" value="insufficient-disk"/);
  assert.match(html, /name="acceptedWarning" value="unavailable"/);
  assert.ok(!html.includes('name="acceptedWarning" value="device-not-booted"'));
  assert.match(html, /data-host-blocked/);
  assert.match(html, /设备未启动/);
  assert.match(html, /acceptedWarnings/);
  assert.match(html, /function showRisks/);
  assert.match(html, /host_preflight_blocked/);
  assert.match(html, /data-session-start/);
});

test("workbench: 四种能力 profile × 状态均无非法按钮且内联脚本可解析", () => {
  for (const engine of ["native", "ios-llm", "proxy", "mystery"]) {
    for (const status of ["ready", "running", "completed"]) {
      const html = renderSessionWorkbench({
        rootPath: "/tmp/demo",
        rootLabel: "demo",
        detail: detailFixture({
          status,
          capabilities: capabilitiesForEngine(engine, "p0"),
          platform: engine === "ios-llm" ? "ios" : "android"
        })
      });
      assertNoIllegalStepControls(html);
      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
        (match) => match[1]
      );
      for (const code of scripts) {
        assert.doesNotThrow(
          () => new Function(code),
          `${engine}/${status}: 内联脚本语法错误`
        );
      }
    }
  }
});

test("workbench: 会话列表渲染状态与截断说明", async () => {
  const detail = detailFixture({ status: "completed" });
  const harness = await makeHarness(detail);
  writeSessionSnapshot(harness.projectDir, "s-list", "completed");
  const list = await handlePanelRequest(
    new URL(`http://x/panel?project=${encodeURIComponent(harness.projectDir)}&section=sessions`),
    harness.deps
  );
  assert.equal(list.status, 200);
  assert.match(list.body, /引导会话/);
  assert.match(list.body, /s-list/);
  assert.match(list.body, /已完成/);
  assert.match(list.body, /失败/);
  assert.match(list.body, /data-session-create/);
  for (const name of ["goal", "testsPath", "caseId", "deviceSerial", "platform", "engine"]) {
    assert.match(list.body, new RegExp(`name="${name}"`), `create form 缺少 ${name}`);
  }
  assert.match(list.body, /data-session-recover/);
  assert.equal((list.body.match(/<h1[ >]/g) ?? []).length, 1);
});

function panelSessionReport(caseId) {
  return {
    ok: true,
    testsPath: "/tmp/tests.json",
    total: 1,
    executed: 1,
    skipped: 0,
    passed: 1,
    failed: 0,
    warned: 0,
    unknownAssertionCounters: 0,
    ui: { passed: 0, failed: 0, unverified: 1, notApplicable: 0 },
    preflight: null,
    apiErrorCatalog: null,
    cases: [
      {
        caseId,
        name: "登录",
        status: "passed",
        traceId: "trace-panel",
        error: null,
        testSummary: null,
        failure: null,
        scriptProvenance: { asserts: 1, explores: 0 },
        apiErrors: [],
        apiErrorsDegraded: null,
        evidence: { notesDir: null, stderrLog: null, stdoutLog: null },
        reset: null,
        engine: "proxy",
        executionVerdict: "passed",
        assertionFailures: { hard: 0, soft: 0 }
      }
    ]
  };
}

test("P0 垂直：真实 SessionService+executeSuiteBatch+runGeneratedTests 只假设备边界", async (t) => {
  const project = makeTempProject({ config: baseConfig() });
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  const { runtime } = await loadTestRuntime(project);
  const designDir = path.join(project, ".artemis", "design");
  fs.mkdirSync(designDir, { recursive: true });
  const realData =
    "【真实数据】数据必须经被测应用的真实请求链路准备（界面操作或其后端 API 请求），禁止伪造/写死页面或数据。";
  const testsPath = path.join(designDir, "tests.json");
  fs.writeFileSync(
    testsPath,
    `${JSON.stringify(
      {
        ok: true,
        schemaVersion: 2,
        meta: { source: "imported:excel" },
        flows: [
          {
            id: "TC_VERTICAL",
            name: "登录后看首页",
            semanticId: null,
            displayId: "TC_VERTICAL",
            preconditions: [],
            taskDesc: `${realData}\n打开应用，点击登录，确认进入首页。`,
            screens: ["登录", "首页"],
            feature: null,
            steps: ["点击登录"],
            expectations: [{ kind: "assert" }],
            actions: [
              {
                stepIndex: 0,
                action: "tap",
                target: { kind: "text", value: "登录" },
                expect: { screen: "首页", hints: ["首页"] }
              }
            ],
            dependencies: [],
            engine: "native",
            engineReason: null
          }
        ]
      },
      null,
      2
    )}\n`
  );
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("测试用例");
  sheet.addRow(["#", "用例名称", "步骤", "执行器"]);
  sheet.addRow([1, "登录后看首页", "打开应用；点击登录；确认首页", "TC_VERTICAL"]);
  await workbook.xlsx.writeFile(path.join(designDir, "tests.xlsx"));

  let failAssertion = true;
  let tapEnteredResolve;
  const tapEntered = new Promise((resolve) => {
    tapEnteredResolve = resolve;
  });
  let releaseTap;
  const tapGate = new Promise((resolve) => {
    releaseTap = resolve;
  });
  let tapped = false;
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
    "base64"
  );
  const device = {
    serial: "emulator-1",
    platform: "android",
    capabilities: { back: "keyevent" },
    async size() {
      return { width: 1080, height: 1920 };
    },
    async nodes() {
      return tapped && !failAssertion
        ? [{ id: "home", label: "首页", value: "", type: "Text", rect: { x: 10, y: 20, width: 200, height: 40 } }]
        : [{ id: "login", label: "登录", value: "", type: "Button", rect: { x: 20, y: 200, width: 120, height: 44 } }];
    },
    async tap() {
      tapped = true;
      tapEnteredResolve();
      await tapGate;
    },
    async inputText() {},
    async swipe() {},
    async launch() {},
    async terminate() {
      return true;
    },
    async openUrl() {},
    async screenshot() {
      return png;
    },
    async handleAlerts() {
      return { handled: 0, tapped: [] };
    }
  };
  const service = new SessionService(project, {
    runtime,
    ownerId: "owner-vertical",
    newId: () => "sess-vertical",
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    structuredDevice: device,
    secrets: []
  });
  const created = await service.createSession({
    testsPath,
    caseId: "TC_VERTICAL",
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "native"
  });
  assert.equal(created.plan.steps.some((step) => step.kind === "launch"), false);
  await service.start("sess-vertical", { commandId: "vertical-start" });
  await tapEntered;

  const running = await service.export("sess-vertical");
  assert.equal(running.attempts.length, 0);
  assert.ok(running.live);
  assert.equal(running.live.engine, "native");
  assert.ok(running.live.traceId, "真实批次 step 事件应带回当前 attempt trace");
  assert.equal(running.live.steps[0].planIndex, 0);
  assert.equal(running.live.steps[0].phase, "start");
  assert.equal(running.live.currentIndex, 0);
  const runningHtml = renderSessionWorkbench({
    detail: running,
    rootPath: project,
    capabilities: { actions: false, usage: false, mode: "standalone", role: "viewer" }
  });
  assert.match(runningHtml, /data-step-status="running"/);
  assert.match(runningHtml, /data-step-current>当前步骤/);

  releaseTap();
  const failed = await service.wait("sess-vertical");
  assert.equal(failed.status, "completed");
  assert.equal(failed.result.verdict, "failed");
  assert.equal(failed.result.gate.result, "fail");
  const failedExport = await service.export("sess-vertical");
  const screenshotLink = failedExport.triage.evidence.find(
    (link) => link.kind === "screenshot"
  );
  assert.ok(screenshotLink?.path, "失败证据必须有截图");
  const traceId = failedExport.attempts[0].traceId;
  assert.ok(traceId);
  const artifactPath = path.posix.join(
    ".artemis",
    "traces",
    traceId,
    screenshotLink.path
  );
  const artifact = await handleArtifactRequest(
    new URL(
      `http://x/panel/artifact?project=${encodeURIComponent(project)}&path=${encodeURIComponent(artifactPath)}`
    ),
    {
      store: runtime.store,
      env: {},
      workspaceRoot: path.dirname(project),
      localHostId: null
    }
  );
  assert.equal(artifact.status, 200);
  assert.equal(artifact.contentType, "image/png");

  failAssertion = false;
  tapped = false;
  await service.control("sess-vertical", {
    commandId: "vertical-retry",
    command: { kind: "retry-case" }
  });
  const retried = await service.wait("sess-vertical");
  assert.equal(retried.result.verdict, "passed");
  assert.equal(retried.result.gate.attemptId, failed.result.gate.attemptId);
  assert.equal(retried.result.gate.result, "fail");
  assert.deepEqual(
    retried.attempts[1].interventions.map((entry) => entry.kind),
    ["retry"]
  );
  const evidenceFile = path.join(
    runtime.traceDir(retried.attempts[1].traceId),
    "execution-evidence.json"
  );
  const evidence = JSON.parse(fs.readFileSync(evidenceFile, "utf8"));
  assert.deepEqual(
    evidence.session.interventions.map((entry) => entry.kind),
    ["retry"]
  );
});

test("P0 E2E: 面板真实会话损失接受→执行→工作台能力", async (t) => {
  const root = makeTempDir("aos-session-panel-e2e-");
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const service = new SessionService(root, {
    ownerId: "owner-panel",
    newId: () => "sess-panel",
    now: () => new Date("2026-12-07T00:00:00.000Z"),
    hostChecks: async () => ({ checks: [], devicePresent: true }),
    gateCheck: async () => null,
    runTests: async () => panelSessionReport("plan-panel"),
    secrets: [],
    chat: null
  });
  const deps = {
    runtimeFor: async () => ({ project: { rootDir: root } }),
    sessionServiceFor: () => service
  };
  const act = (payload) =>
    runPanelSessionAction({ deps, rootPath: root, actor: "alice", payload });

  const created = await act({
    action: "create",
    id: "sess-panel",
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy",
    plan: {
      id: "plan-panel",
      revision: 1,
      source: { intent: "登录" },
      steps: [
        {
          id: "s1",
          kind: "action",
          action: {
            instruction: "点击登录",
            structured: { action: "tap", target: { kind: "text", value: "登录" } }
          },
          confidence: 1
        }
      ]
    }
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.session.status, "ready");

  const blocked = await act({
    action: "start",
    sessionId: "sess-panel",
    commandId: "panel-start-1",
    expectedPlanRevision: 1
  });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.body.code, "accepted_loss_required");
  assert.deepEqual(blocked.body.lossCodes, ["structured-action-flattened"]);

  const accepted = await act({
    action: "start",
    sessionId: "sess-panel",
    commandId: "panel-start-2",
    expectedPlanRevision: 1,
    acceptedLossCodes: ["structured-action-flattened"]
  });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.body.lossCodes, ["structured-action-flattened"]);
  assert.equal(accepted.body.capabilities.observation, "case");
  assert.equal(accepted.body.capabilities.pause, false);
  assert.equal(accepted.body.capabilities.stop, "current-case");

  const snapshot = await service.wait("sess-panel");
  assert.equal(snapshot.status, "completed");
  assert.equal(snapshot.result.verdict, "passed");
  assert.equal(snapshot.result.gate.result, "pass");

  const html = renderSessionWorkbench(await service.export("sess-panel"));
  assert.match(html, /代理执行：<\/strong>步骤、截图与 AX 均为事后采集/);
  assert.match(html, /structured-action-flattened/);
  assert.match(html, /重跑该用例/);
  assertNoIllegalStepControls(html);
});
