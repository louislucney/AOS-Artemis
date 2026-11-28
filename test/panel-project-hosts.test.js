import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import { handlePanelActionRequest } from "../dist/panel/actions.js";
import { handleArtifactRequest } from "../dist/panel/artifact-route.js";
import { handlePanelRequest, resolveProjectKey } from "../dist/panel/web.js";

const ROOT_PATH = "/Users/louis/app";

function makeDeps() {
  const store = new MemoryStore();
  return {
    store,
    deps: {
      store,
      env: {},
      workspaceRoot: null,
      storeForHost: (hostId) => store.scopeHost(hostId)
    }
  };
}

async function seedSuiteRun(store, rootPath, caseName) {
  await store.upsertProject({ rootPath, name: "app" });
  return store.recordSuiteRun({
    rootPath,
    createdAt: "2026-10-14T10:00:00.000Z",
    run: {
      trigger: "cli",
      regressionTaskId: null,
      caseSetId: null,
      featureKey: null,
      featureName: null,
      platform: "android",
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
        caseId: `case-${caseName}`,
        name: caseName,
        featureKey: null,
        platform: "android",
        status: "failed",
        traceId: null,
        failureDomain: "用例缺陷",
        failureConfidence: "medium",
        failureReason: "断言未命中",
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
}

test("面板按 host+path 打开远端项目，不受同路径本机项目影响", async () => {
  const { store, deps } = makeDeps();
  await seedSuiteRun(store.scopeHost("h-a"), ROOT_PATH, "run-a");
  await seedSuiteRun(store.scopeHost("h-b"), ROOT_PATH, "run-b");

  const resolved = await resolveProjectKey(deps, ROOT_PATH, "h-b");
  assert.equal(resolved.hostId, "h-b");
  assert.equal(resolved.rootPath, ROOT_PATH);

  const html = String(
    (
      await handlePanelRequest(
        new URL(`http://x/panel?host=h-b&project=${encodeURIComponent(ROOT_PATH)}&view=review`),
        deps
      )
    ).body
  );
  assert.match(html, /run-b/);
  assert.doesNotMatch(html, /run-a/);
});

test("无 host 且同路径跨主机 → 409 候选列表（不取其一）", async () => {
  const { store, deps } = makeDeps();
  await seedSuiteRun(store.scopeHost("h-a"), ROOT_PATH, "run-a");
  await seedSuiteRun(store.scopeHost("h-b"), ROOT_PATH, "run-b");

  const res = await handlePanelRequest(
    new URL(`http://x/panel.json?project=${encodeURIComponent(ROOT_PATH)}`),
    deps
  );
  assert.equal(res.status, 409);
  const body = JSON.parse(res.body);
  assert.match(body.error, /跨主机重复/);
  assert.deepEqual(
    new Set(body.candidates.map((candidate) => candidate.hostId)),
    new Set(["h-a", "h-b"])
  );
});

test("本机身份存在时：legacy NULL 行与本机行共存 → 自动选本机行，不报 409", async () => {
  const store = new MemoryStore();
  await store.upsertProject({ rootPath: ROOT_PATH, name: "app" });
  await store.scopeHost("h-a").upsertProject({ rootPath: ROOT_PATH, name: "app" });
  const deps = {
    store,
    env: {},
    workspaceRoot: null,
    localHostId: "h-a",
    storeForHost: (hostId) => store.scopeHost(hostId)
  };

  const resolved = await resolveProjectKey(deps, ROOT_PATH);
  assert.equal(resolved.hostId, "h-a");
  assert.equal(resolved.rootPath, ROOT_PATH);

  const res = await handlePanelRequest(
    new URL(`http://x/panel.json?project=${encodeURIComponent(ROOT_PATH)}`),
    deps
  );
  assert.notEqual(res.status, 409);
});

test("动作层带 host 命中远端项目（裁决写回 h-b 不串 h-a）", async () => {
  const { store, deps } = makeDeps();
  const hA = store.scopeHost("h-a");
  const hB = store.scopeHost("h-b");
  const runA = await seedSuiteRun(hA, ROOT_PATH, "run-a");
  const runB = await seedSuiteRun(hB, ROOT_PATH, "run-b");

  const res = await handlePanelActionRequest(
    {
      method: "POST",
      url: new URL("http://localhost/panel/api/verdicts?host=h-b"),
      body: {
        project: ROOT_PATH,
        verdict: "case-defect",
        items: [{ runId: runB.id, caseId: `case-run-b` }]
      }
    },
    deps
  );
  assert.equal(res.status, 200);

  assert.equal((await hB.getSuiteRun(ROOT_PATH, runB.id)).cases[0].verdict, "case-defect");
  assert.equal((await hA.getSuiteRun(ROOT_PATH, runA.id)).cases[0].verdict, null);
});

test("同路径两主机产生互异的带 host 链接（切换器/总览）", async () => {
  const { store, deps } = makeDeps();
  await seedSuiteRun(store.scopeHost("h-a"), ROOT_PATH, "run-a");
  await seedSuiteRun(store.scopeHost("h-b"), ROOT_PATH, "run-b");

  const html = String((await handlePanelRequest(new URL("http://x/panel"), deps)).body);
  const enc = encodeURIComponent(ROOT_PATH);
  assert.match(html, new RegExp(`${enc}&amp;host=h-a`));
  assert.match(html, new RegExp(`${enc}&amp;host=h-b`));
});

test("动作层无 host 且同路径跨主机 → 409（非 500）", async () => {
  const { store, deps } = makeDeps();
  await seedSuiteRun(store.scopeHost("h-a"), ROOT_PATH, "run-a");
  await seedSuiteRun(store.scopeHost("h-b"), ROOT_PATH, "run-b");

  const res = await handlePanelActionRequest(
    {
      method: "POST",
      url: new URL("http://localhost/panel/api/verdicts"),
      body: {
        project: ROOT_PATH,
        verdict: "case-defect",
        items: [{ runId: "x", caseId: "y" }]
      }
    },
    deps
  );
  assert.equal(res.status, 409);
  const body = JSON.parse(res.body);
  assert.match(body.error, /跨主机重复/);
  assert.deepEqual(
    new Set(body.candidates.map((candidate) => candidate.hostId)),
    new Set(["h-a", "h-b"])
  );
});

test("产物路由无 host 且同路径跨主机 → 409（非 500）", async () => {
  const { store, deps } = makeDeps();
  await seedSuiteRun(store.scopeHost("h-a"), ROOT_PATH, "run-a");
  await seedSuiteRun(store.scopeHost("h-b"), ROOT_PATH, "run-b");

  const res = await handleArtifactRequest(
    new URL(`http://x/panel/artifact?project=${encodeURIComponent(ROOT_PATH)}&path=foo.txt`),
    deps
  );
  assert.equal(res.status, 409);
  const body = JSON.parse(res.body);
  assert.match(body.error, /跨主机重复/);
  assert.deepEqual(
    new Set(body.candidates.map((candidate) => candidate.hostId)),
    new Set(["h-a", "h-b"])
  );

  const scoped = await handleArtifactRequest(
    new URL(
      `http://x/panel/artifact?project=${encodeURIComponent(ROOT_PATH)}&host=h-b&path=foo.txt`
    ),
    deps
  );
  assert.notEqual(scoped.status, 409, "带 host 时不再歧义");
});

test("详情页下发/归因/统计/back-link 均带 host=h-b", async () => {
  const { store, deps } = makeDeps();
  await seedSuiteRun(store.scopeHost("h-a"), ROOT_PATH, "run-a");
  await seedSuiteRun(store.scopeHost("h-b"), ROOT_PATH, "run-b");
  const enc = encodeURIComponent(ROOT_PATH);

  const projectHtml = String(
    (await handlePanelRequest(new URL(`http://x/panel?host=h-b&project=${enc}`), deps)).body
  );
  assert.match(projectHtml, new RegExp(`${enc}&amp;section=create&amp;type=suite&amp;host=h-b`));
  assert.match(
    projectHtml,
    new RegExp(`${enc}&amp;section=tasks&amp;view=review&amp;host=h-b`)
  );
  assert.match(
    projectHtml,
    new RegExp(`${enc}&amp;section=tasks&amp;view=stats&amp;host=h-b`)
  );

  const reviewHtml = String(
    (await handlePanelRequest(new URL(`http://x/panel?host=h-b&project=${enc}&view=review`), deps))
      .body
  );
  assert.match(reviewHtml, new RegExp(`${enc}&amp;host=h-b`));

  const statsHtml = String(
    (await handlePanelRequest(new URL(`http://x/panel?host=h-b&project=${enc}&view=stats`), deps))
      .body
  );
  assert.match(statsHtml, new RegExp(`${enc}&amp;host=h-b`));
});

test("切换器只显示项目名称，不显示绑定主机", async () => {
  const { store, deps } = makeDeps();
  await store.upsertHost({ id: "h-a", hostname: "Mac-A" });
  await store.upsertHost({ id: "h-b", hostname: "Mac-B" });
  await store
    .scopeHost("h-a")
    .upsertProject({ rootPath: "/Users/louis/app-a", name: "alpha" });
  await store
    .scopeHost("h-b")
    .upsertProject({ rootPath: "/Users/louis/app-b", name: "beta" });

  const html = String((await handlePanelRequest(new URL("http://x/panel"), deps)).body);
  const switcher = html.match(/<nav class="c-switcher"[\s\S]*?<\/nav>/)?.[0] ?? "";
  assert.notEqual(switcher, "");
  assert.match(switcher, />alpha<\/option>/);
  assert.match(switcher, />beta<\/option>/);
  assert.doesNotMatch(switcher, /Mac-A|Mac-B/);
  assert.doesNotMatch(switcher, /·/);
});

test("工作区项目未登记到显式执行机 host 时，不伪造 host", async (t) => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "aos-project-hosts-ws-"));
  const rootPath = path.join(workspace, "app");
  fs.mkdirSync(rootPath, { recursive: true });
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const store = new MemoryStore();
  await store.upsertProject({ rootPath, name: "app" });
  const deps = {
    store,
    env: {},
    workspaceRoot: workspace,
    storeForHost: (hostId) => store.scopeHost(hostId)
  };
  const resolved = await resolveProjectKey(deps, rootPath, "h-runner");
  assert.equal(resolved.rootPath, rootPath);
  assert.equal(resolved.hostId, null, "本地项目不应被套上执行机 host");
});

test("跨机 runner：中心项目未在 runner host 登记时，面板仍可按 runner host 打开并下发", async () => {
  const { store, deps } = makeDeps();
  await store.upsertProject({ rootPath: ROOT_PATH, name: "app", hostId: "h-center" });
  await store.upsertHost({ id: "h-center", hostname: "Mac-Center" });
  await store.upsertHost({ id: "h-runner", hostname: "WIN-Runner" });
  await store.upsertRunner({
    rootPath: ROOT_PATH,
    name: "win-runner-01",
    hostname: "WIN-Runner",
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
    hostId: "h-runner"
  });

  const resolved = await resolveProjectKey(deps, ROOT_PATH, "h-runner");
  assert.equal(resolved.rootPath, ROOT_PATH);
  assert.equal(resolved.hostId, "h-center", "数据仍按中心项目读取，不伪造 runner host 项目行");

  const url = new URL(
    `http://x/panel?project=${encodeURIComponent(
      ROOT_PATH
    )}&section=create&type=suite&host=h-runner&platforms=android`
  );
  const response = await handlePanelRequest(url, deps);
  assert.equal(response.status, 200);
  const html = String(response.body);
  assert.doesNotMatch(html, /跨机 runner/, "按主机执行，不再提示项目归属");
  assert.match(html, /value="h-runner" selected/);
});
