import assert from "node:assert/strict";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import { handlePanelRequest } from "../dist/panel/web.js";
import { baseConfig, loadTestRuntime, makeTempProject } from "./helpers.js";

async function harness() {
  const dir = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  const { runtime } = await loadTestRuntime(dir, { store });
  const rootPath = runtime.project.rootDir;
  await runtime.store.upsertProject({ rootPath, name: "p" });
  await store.recordCaseSet({
    rootPath,
    source: "figma:x",
    basename: "回归",
    features: [
      { key: "f", name: "登录", caseCount: 1, screens: [], jsonPath: "/x/a.json", mdPath: "/x/a.md", xlsxPath: "/x/a.xlsx" }
    ]
  });
  await store.recordAudit(rootPath, { domain: "suite", action: "run.recorded", result: "ok", summary: "s" });
  const deps = { store, env: {} };
  return { deps, rootPath };
}

function sectionUrl(rootPath, section) {
  const params = new URLSearchParams({ project: rootPath });
  if (section !== null) params.set("section", section);
  return new URL(`http://x/panel?${params.toString()}`);
}

test("console a11y: 每页唯一 h1、zh-CN、focus-visible、无禁用语义", async () => {
  const { deps, rootPath } = await harness();
  const pages = [
    ["overview", new URL("http://x/panel")],
    ["project", sectionUrl(rootPath, null)],
    ["dispatch", sectionUrl(rootPath, "dispatch")],
    ["library", sectionUrl(rootPath, "library")],
    ["archive", sectionUrl(rootPath, "archive")],
    ["audit", sectionUrl(rootPath, "audit")],
    ["ops", sectionUrl(rootPath, "ops")],
    ["search", new URL("http://x/panel?section=search&q=登录")]
  ];
  for (const [name, url] of pages) {
    const html = await handlePanelRequest(url, deps);
    assert.equal(html.status, 200, name);
    assert.match(html.body, /lang="zh-CN"/, name);
    const h1Count = (html.body.match(/<h1[ >]/g) ?? []).length;
    assert.equal(h1Count, 1, `${name}: 恰一个 h1`);
    const mainCount = (html.body.match(/<main[ >]/g) ?? []).length;
    assert.equal(mainCount, 1, `${name}: 恰一个 main（不嵌套）`);
    assert.match(html.body, /:focus-visible/, `${name}: 焦点可见样式`);
    assert.match(html.body, /@media \(max-width:960px\)/, `${name}: 窄屏适配`);
    assert.ok(!/color:\s*#86868B/i.test(html.body), `${name}: 正文禁用法外灰（装饰色不得进正文）`);
    assert.ok(!html.body.includes('http-equiv="refresh"'), `${name}: 默认无整页刷新`);
    assert.ok(!html.body.includes("color-scheme:light dark"), `${name}: 不声明双色系（亮色唯一）`);
    assert.ok(!html.body.includes("#2563eb"), `${name}: 无 legacy 链接色（单一样式源）`);
    assert.equal((html.body.match(/<style>/g) ?? []).length, 1, `${name}: 单一 <style> 块`);
  }
});

test("console a11y: 表格语义（th scope）与表单页刷新纪律", async () => {
  const { deps, rootPath } = await harness();
  const archive = await handlePanelRequest(sectionUrl(rootPath, "archive"), deps);
  assert.match(archive.body, /<th scope="col">/);
  const project = await handlePanelRequest(sectionUrl(rootPath, null), deps);
  assert.match(project.body, /<th scope="col">/, "遗留表格补 scope");
  const dispatch = await handlePanelRequest(sectionUrl(rootPath, "dispatch"), deps);
  assert.match(dispatch.body, /<form/);
  assert.match(dispatch.body, /aria-label="用例集"/);
  assert.match(dispatch.body, /aria-label="基线"/);
  assert.ok(!dispatch.body.includes('http-equiv="refresh"'), "含表单页永不整页刷新");
  assert.match(archive.body, /aria-label="产物类型"/);
  assert.match(archive.body, /aria-label="产物关键词"/);
  const audit = await handlePanelRequest(sectionUrl(rootPath, "audit"), deps);
  assert.match(audit.body, /aria-label="事件域"/);
  assert.match(audit.body, /aria-label="结果"/);
  const ops = await handlePanelRequest(sectionUrl(rootPath, "ops"), deps);
  assert.ok(!ops.body.includes('http-equiv="refresh"'));
});

function sessionDetailFixture(rootPath) {
  const capabilities = {
    schemaVersion: 1,
    observation: "step",
    stepControl: "case",
    pause: false,
    resume: false,
    stop: "case-boundary",
    retryStep: false,
    retryCase: true,
    takeover: false,
    resumeFrom: "none"
  };
  return {
    schemaVersion: 1,
    session: {
      id: "a11y-session",
      sessionGroupId: "a11y-session",
      projectId: "demo",
      taskId: null,
      status: "completed",
      intent: { goal: "登录", platforms: ["android"] },
      planId: "plan-a11y",
      planRevision: 1,
      platform: "android",
      deviceSerial: "emulator-1",
      sourceSnapshot: null,
      startedAt: "2026-12-06T10:00:00.000Z",
      finishedAt: "2026-12-06T10:00:05.000Z",
      result: null
    },
    plan: {
      id: "plan-a11y",
      revision: 1,
      source: { intent: "登录", taskDesc: "打开应用并登录" },
      steps: [{ id: "s1", kind: "action", action: { instruction: "点击登录" }, confidence: 1 }]
    },
    result: null,
    attempts: [],
    events: [],
    warnings: [],
    capabilities,
    triage: {
      schemaVersion: 1,
      generatedBy: "deterministic",
      verdict: null,
      gate: null,
      assertionFailures: { hard: 0, soft: 0 },
      domain: null,
      confidence: null,
      summary: "尚未执行",
      reason: "无运行结果",
      evidence: [],
      nextSteps: [],
      notes: [],
      advisory: null,
      sideEffects: { llm: false, jira: false, flaky: false }
    }
  };
}

test("console a11y: 引导会话列表与工作台（唯一 h1/main、样式与刷新纪律）", async () => {
  const { deps, rootPath } = await harness();
  const detail = sessionDetailFixture(rootPath);
  const scoped = {
    ...deps,
    runtimeFor: async () => ({ project: { rootDir: rootPath } }),
    sessionServiceFor: () => ({
      async export() {
        return detail;
      }
    })
  };
  const sessionUrl = new URL(
    `http://x/panel?project=${encodeURIComponent(rootPath)}&section=session&id=${encodeURIComponent(
      detail.session.id
    )}`
  );
  const pages = [
    ["sessions", sectionUrl(rootPath, "sessions")],
    ["session", sessionUrl]
  ];
  for (const [name, url] of pages) {
    const html = await handlePanelRequest(url, scoped);
    assert.equal(html.status, 200, name);
    assert.match(html.body, /lang="zh-CN"/, name);
    assert.equal((html.body.match(/<h1[ >]/g) ?? []).length, 1, `${name}: 恰一个 h1`);
    assert.equal((html.body.match(/<main[ >]/g) ?? []).length, 1, `${name}: 恰一个 main`);
    assert.match(html.body, /:focus-visible/, `${name}: 焦点可见`);
    assert.match(html.body, /@media \(max-width:960px\)/, `${name}: 窄屏`);
    assert.match(html.body, /prefers-reduced-motion/, `${name}: reduced motion`);
    assert.ok(!html.body.includes('http-equiv="refresh"'), `${name}: 无整页刷新`);
    assert.equal((html.body.match(/<style>/g) ?? []).length, 1, `${name}: 单一 style`);
    assert.ok(!/color:\s*#86868B/i.test(html.body), `${name}: 正文禁用法外灰`);
  }
  assert.match(
    (await handlePanelRequest(sessionUrl, scoped)).body,
    /id="session-timeline"[^>]*tabindex="0"/,
    "时间线可聚焦"
  );
});
