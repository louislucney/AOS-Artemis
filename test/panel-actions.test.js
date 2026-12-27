import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import { JiraApiError } from "../dist/jira/client.js";
import { handlePanelActionRequest, panelActionsEnabled } from "../dist/panel/actions.js";
import {
  panelRequiredRoleForPath,
  panelRoleFrom,
  panelRoleScopes
} from "../dist/panel/roles.js";
import { createRunCaseIssues, retryIssueEvidence } from "../dist/panel/issues.js";
import { baseConfig, loadTestRuntime, makeTempProject, seedCaseSets } from "./helpers.js";

function request(overrides = {}) {
  return {
    method: "POST",
    url: new URL("http://localhost/panel/api/tasks"),
    body: {},
    ...overrides
  };
}

async function setup() {
  const dir = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  const { runtime } = await loadTestRuntime(dir, { store });
  await runtime.store.upsertProject({ rootPath: runtime.project.rootDir, name: "p" });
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
        jsonPath: "/x/a.json",
        mdPath: "/x/a.md",
        xlsxPath: "/x/a.xlsx"
      }
    ]
  });
  const run = await store.recordSuiteRun({
    rootPath: runtime.project.rootDir,
    createdAt: "2026-10-14T10:00:00.000Z",
    run: {
      trigger: "cli",
      regressionTaskId: null,
      caseSetId: set.id,
      featureKey: "f-1",
      featureName: "登录流程",
      platform: "android",
      device: null,
      appVersion: null,
      status: "failed",
      startedAt: "2026-10-14T10:00:00.000Z",
      finishedAt: "2026-10-14T10:05:00.000Z",
      total: 2,
      passed: 0,
      failed: 2,
      flaky: 0,
      quarantined: 0,
      failureDomains: { 用例缺陷: 2 },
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
      },
      {
        caseId: "case-2",
        name: "Case 2",
        featureKey: "f-1",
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
  const deps = { store, env: {}, workspaceRoot: null };
  return { dir, runtime, store, set, run, deps };
}

test("panel actions: 开关关闭 404 / 非 POST 405 / body 非对象 400", async () => {
  const { deps } = await setup();
  const off = await handlePanelActionRequest(request(), {
    ...deps,
    env: { AOS_PANEL_ACTIONS: "0" }
  });
  assert.equal(off.status, 404);

  const notPost = await handlePanelActionRequest(request({ method: "GET", body: undefined }), deps);
  assert.equal(notPost.status, 405);

  const badBody = await handlePanelActionRequest(request({ body: "not-an-object" }), deps);
  assert.equal(badBody.status, 400);
  const nullBody = await handlePanelActionRequest(request({ body: null }), deps);
  assert.equal(nullBody.status, 400);

  assert.equal(
    panelRequiredRoleForPath("/panel/api/jobs/job-1/cases/TC-1/status"),
    "maintainer"
  );
  assert.equal(panelActionsEnabled({}), true);
  assert.equal(panelActionsEnabled({ AOS_PANEL_ACTIONS: "0" }), false);
});

test("panel actions: POST tasks 创建成功 / 未知项目 404 / refs 空 400 / 未知份 400 / 非法参数 400", async () => {
  const { runtime, store, set, deps } = await setup();
  const body = (payload) => ({ project: runtime.project.rootDir, ...payload });

  const ok = await handlePanelActionRequest(
    request({
      body: body({ refs: [{ caseSetId: set.id, featureKey: "f-1" }], platforms: ["android"], baseline: "none" })
    }),
    deps
  );
  assert.equal(ok.status, 200);
  const payload = JSON.parse(ok.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.task.baseline, "none");
  assert.deepEqual(payload.task.platforms, ["android"]);
  const tasks = await store.listRegressionTasks(runtime.project.rootDir);
  assert.equal(tasks.length, 1);
  assert.deepEqual(tasks[0].refs, [{ caseSetId: set.id, featureKey: "f-1" }]);
  const taskAudit = await store.listAudit(runtime.project.rootDir, { domain: "panel" });
  assert.ok(taskAudit.some((event) => event.action === "action.tasks" && event.result === "ok"));

  const unknownProject = await handlePanelActionRequest(
    request({ body: { project: "nope", refs: [] } }),
    deps
  );
  assert.equal(unknownProject.status, 404);

  const emptyRefs = await handlePanelActionRequest(request({ body: body({ refs: [] }) }), deps);
  assert.equal(emptyRefs.status, 400);

  const unknownRef = await handlePanelActionRequest(
    request({ body: body({ refs: [{ caseSetId: set.id, featureKey: "f-nope" }] }) }),
    deps
  );
  assert.equal(unknownRef.status, 400);

  const badPlatform = await handlePanelActionRequest(
    request({ body: body({ refs: [{ caseSetId: set.id, featureKey: "f-1" }], platforms: ["windows"] }) }),
    deps
  );
  assert.equal(badPlatform.status, 400);

  const badBaseline = await handlePanelActionRequest(
    request({ body: body({ refs: [{ caseSetId: set.id, featureKey: "f-1" }], baseline: "latestt" }) }),
    deps
  );
  assert.equal(badBaseline.status, 400);
});

test("panel actions: iOS 不下发 IPA 的确认/版本字段与校验", async () => {
  const { runtime, store, set, dir, deps } = await setup();
  const body = (payload) => ({
    project: runtime.project.rootDir,
    refs: [{ caseSetId: set.id, featureKey: "f-1" }],
    platforms: ["ios"],
    ...payload
  });

  const missingConfirm = await handlePanelActionRequest(
    request({ body: body({ skipIosInstall: true, appPackage: "com.example.app" }) }),
    deps
  );
  assert.equal(missingConfirm.status, 400);
  assert.match(JSON.parse(missingConfirm.body).error, /TestFlight/);

  const missingPackage = await handlePanelActionRequest(
    request({ body: body({ skipIosInstall: true, iosInstalledConfirmed: true }) }),
    deps
  );
  assert.equal(missingPackage.status, 400);

  const ok = await handlePanelActionRequest(
    request({
      body: body({
        skipIosInstall: true,
        iosInstalledConfirmed: true,
        appPackage: "com.example.app",
        appVersionExpected: "2.0.0"
      })
    }),
    deps
  );
  assert.equal(ok.status, 200);
  const task = JSON.parse(ok.body).task;
  assert.equal(task.appInstallMode, "installed");
  assert.equal(task.appVersionExpected, "2.0.0");
  assert.equal(task.appVersionCheck, null);

  const noAssetInstall = await handlePanelActionRequest(
    request({ body: body({ appPackage: "com.example.app", skipIosInstall: false }) }),
    deps
  );
  assert.equal(noAssetInstall.status, 400);
  assert.match(JSON.parse(noAssetInstall.body).error, /请选择 IPA/);

  const ipaPath = path.join(dir, "app.ipa");
  fs.writeFileSync(ipaPath, "not-a-real-ipa");
  const ipa = await store.createWebAsset({
    rootPath: runtime.project.rootDir,
    kind: "package",
    filename: "app.ipa",
    sha256: "e".repeat(64),
    size: 1,
    storagePath: ipaPath
  });
  const conflict = await handlePanelActionRequest(
    request({
      body: body({
        skipIosInstall: true,
        iosInstalledConfirmed: true,
        appPackage: "com.example.app",
        appAssetId: ipa.id
      })
    }),
    deps
  );
  assert.equal(conflict.status, 400);
  assert.match(JSON.parse(conflict.body).error, /不能同时选择 IPA/);

  const withIpa = await handlePanelActionRequest(
    request({ body: body({ appPackage: "com.example.app", appAssetId: ipa.id }) }),
    deps
  );
  assert.equal(withIpa.status, 200);
  const withIpaTask = JSON.parse(withIpa.body).task;
  assert.equal(withIpaTask.appInstallMode, "asset");
  assert.equal(withIpaTask.appVersionExpected, null);
});

test("panel actions: request identity drives role and audit actor", async () => {
  const { runtime, store, set, deps } = await setup();
  const rootPath = runtime.project.rootDir;
  const body = {
    project: rootPath,
    refs: [{ caseSetId: set.id, featureKey: "f-1" }],
    platforms: ["android"],
    baseline: "none"
  };

  const viewer = await handlePanelActionRequest(
    request({
      body,
      identity: { name: "alice", role: "viewer", source: "user" }
    }),
    deps
  );
  assert.equal(viewer.status, 403);
  assert.equal(JSON.parse(viewer.body).code, "role_forbidden");

  const admin = await handlePanelActionRequest(
    request({
      body,
      identity: { name: "bob", role: "admin", source: "user" }
    }),
    deps
  );
  assert.equal(admin.status, 200, admin.body);
  const audit = await store.listAudit(rootPath, { domain: "panel" });
  const created = audit.find((event) => event.action === "action.tasks");
  assert.equal(created?.actor, "bob", "审计 actor 使用请求身份");
});

test("panel actions: POST verdicts 批量裁决（重复幂等）/ 全未命中 400 / 非法裁决 400", async () => {
  const { runtime, store, run, deps } = await setup();
  const url = new URL("http://localhost/panel/api/verdicts");
  const body = (payload) => ({ project: runtime.project.rootDir, ...payload });

  const ok = await handlePanelActionRequest(
    request({
      url,
      body: body({
        items: [{ runId: run.id, caseId: "case-1" }],
        verdict: "case-defect",
        note: "期望错"
      })
    }),
    deps
  );
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { ok: true, updated: 1, missed: 0 });
  const runs = await store.listSuiteRuns(runtime.project.rootDir);
  assert.equal(runs[0].cases[0].verdict, "case-defect");
  assert.equal(runs[0].cases[0].verdictNote, "期望错");
  assert.equal(runs[0].cases[0].verdictBy, "panel");

  const again = await handlePanelActionRequest(
    request({
      url,
      body: body({ items: [{ runId: run.id, caseId: "case-1" }], verdict: "app-defect" })
    }),
    deps
  );
  assert.equal(again.status, 200);
  assert.equal((await store.listSuiteRuns(runtime.project.rootDir))[0].cases[0].verdict, "app-defect");

  const missed = await handlePanelActionRequest(
    request({
      url,
      body: body({ items: [{ runId: "run-nope", caseId: "case-1" }], verdict: "uncertain" })
    }),
    deps
  );
  assert.equal(missed.status, 400);

  const badVerdict = await handlePanelActionRequest(
    request({
      url,
      body: body({ items: [{ runId: run.id, caseId: "case-1" }], verdict: "nope" })
    }),
    deps
  );
  assert.equal(badVerdict.status, 400);
});

test("panel actions: verdicts 部分失败容忍 + 写后清缓存", async () => {
  const { runtime, store, run, deps } = await setup();
  const url = new URL("http://localhost/panel/api/verdicts");
  let cleared = 0;
  const cache = {
    get: () => undefined,
    set: () => {},
    clear: () => {
      cleared += 1;
    }
  };
  const original = store.updateCaseVerdict.bind(store);
  let calls = 0;
  store.updateCaseVerdict = async (input) => {
    calls += 1;
    if (calls === 2) throw new Error("db hiccup");
    return original(input);
  };

  const response = await handlePanelActionRequest(
    request({
      url,
      body: {
        project: runtime.project.rootDir,
        items: [
          { runId: run.id, caseId: "case-1" },
          { runId: run.id, caseId: "case-2" }
        ],
        verdict: "case-defect"
      }
    }),
    { ...deps, cache }
  );
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), { ok: true, updated: 1, missed: 0, failed: 1 });
  assert.equal(cleared, 1, "写后清缓存（含部分失败）");
  const runs = await store.listSuiteRuns(runtime.project.rootDir);
  assert.equal(
    runs[0].cases.find((entry) => entry.caseId === "case-1").verdict,
    "case-defect"
  );
  assert.equal(runs[0].cases.find((entry) => entry.caseId === "case-2").verdict, null);
});

test("panel actions: verdicts 全部写入失败 → 500 通用错误（不泄露详情）", async () => {
  const { runtime, store, run, deps } = await setup();
  const url = new URL("http://localhost/panel/api/verdicts");
  store.updateCaseVerdict = async () => {
    throw new Error("relation pg_stat_activity does not exist");
  };
  const response = await handlePanelActionRequest(
    request({
      url,
      body: {
        project: runtime.project.rootDir,
        items: [{ runId: run.id, caseId: "case-1" }],
        verdict: "case-defect"
      }
    }),
    deps
  );
  assert.equal(response.status, 500);
  const payload = JSON.parse(response.body);
  assert.equal(payload.error, "裁决写入失败");
  assert.ok(!response.body.includes("pg_stat_activity"), "不泄露底层错误详情");
});

test("panel actions: platforms 去重", async () => {
  const { runtime, store, set, deps } = await setup();
  const response = await handlePanelActionRequest(
    request({
      body: {
        project: runtime.project.rootDir,
        refs: [{ caseSetId: set.id, featureKey: "f-1" }],
        platforms: ["android", "android"]
      }
    }),
    deps
  );
  assert.equal(response.status, 200);
  const payload = JSON.parse(response.body);
  assert.deepEqual(payload.task.platforms, ["android"]);
  assert.deepEqual(
    (await store.listRegressionTasks(runtime.project.rootDir))[0].platforms,
    ["android"]
  );
});

// ---------------------------------------------------------------------------
// POST /panel/api/issues — 一键建单
// ---------------------------------------------------------------------------

function fakeRuntime(overrides = {}) {
  const resolverValues = {
    JIRA_ISSUE_PROJECT: "AOS",
    JIRA_ISSUE_TYPE: "Bug",
    JIRA_ISSUE_LABELS: "",
    ...(overrides.resolverValues ?? {})
  };
  const rootDir = overrides.rootDir ?? "/issues-proj";
  return {
    project: {
      rootDir,
      resolver: {
        getValue: (name) => ({ value: resolverValues[name] ?? null, source: null })
      }
    },
    traceDir: (traceId) => `${rootDir}/.artemis/traces/${traceId}`,
    jiraConfig:
      overrides.jiraConfig ??
      (() => ({ configured: false, siteUrl: null, email: null, apiToken: null, missing: [] }))
  };
}

async function issueStore(rootPath = "/issues-proj") {
  const store = new MemoryStore();
  await store.upsertProject({ rootPath, name: "issues" });
  return store;
}

async function recordIssueRun(store, rootPath, { cases } = {}) {
  return await store.recordSuiteRun({
    rootPath,
    createdAt: "2026-10-14T10:00:00.000Z",
    run: {
      trigger: "cli",
      regressionTaskId: null,
      caseSetId: null,
      featureKey: null,
      featureName: "登录流程",
      platform: "android",
      device: "emulator-5554",
      appVersion: "1.2.3",
      status: "failed",
      startedAt: "2026-10-14T10:00:00.000Z",
      finishedAt: "2026-10-14T10:05:00.000Z",
      total: 1,
      passed: 0,
      failed: 1,
      flaky: 0,
      quarantined: 0,
      failureDomains: { 应用缺陷: 1 },
      gateResult: "fail",
      exitCode: 1,
      manifestPath: null,
      comparison: null
    },
    cases:
      cases ?? [
        {
          caseId: "case-1",
          name: "Case 1",
          featureKey: null,
          platform: "android",
          status: "failed",
          traceId: "trace-1",
          failureDomain: "应用缺陷",
          failureConfidence: "high",
          failureReason: "崩溃",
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

function fakeClientFor({ siteUrl = "https://acme.atlassian.net", createIssue } = {}) {
  const calls = [];
  const clientFor = () => ({
    siteUrl,
    client: {
      createIssue: async (fields) => {
        calls.push(fields);
        if (createIssue) return await createIssue(fields, calls.length);
        return { id: "10001", key: "AOS-1" };
      }
    }
  });
  return { clientFor, calls };
}

const noopEvidence = async () => ({ ok: true });

test("panel issues: 成功建单（模板字段/证据 key-trace/回写/响应）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath);
  const { clientFor, calls } = fakeClientFor();
  const evidenceCalls = [];
  const postEvidence = async (runtime, args) => {
    evidenceCalls.push(args);
    return { ok: true, issue: args.key };
  };

  const preview = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence },
    { rootPath, items: [{ runId: run.id, caseId: "case-1" }], dryRun: true }
  );
  assert.equal(preview.ok, true);
  const outcome = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence },
    {
      rootPath,
      items: [{ runId: run.id, caseId: "case-1" }],
      previewId: preview.ok ? preview.previewId : ""
    }
  );

  assert.equal(outcome.ok, true);
  assert.equal(outcome.created, 1);
  assert.equal(outcome.existing, 0);
  assert.equal(outcome.skipped, 0);
  assert.equal(outcome.failed, 0);
  assert.equal(outcome.results[0].status, "created");
  assert.equal(outcome.results[0].key, "AOS-1");
  assert.equal(outcome.results[0].url, "https://acme.atlassian.net/browse/AOS-1");
  assert.equal(outcome.results[0].evidence, "posted");
  const issueAudit = await store.listAudit(rootPath, { domain: "issues" });
  assert.ok(
    issueAudit.some((event) => event.action === "linked" && event.refs.issueKey === "AOS-1"),
    "建单回写落审计"
  );

  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].project, { key: "AOS" });
  assert.deepEqual(calls[0].issuetype, { name: "Bug" });
  assert.equal(calls[0].summary, "[回归] 登录流程 · Case 1 失败");
  assert.ok(calls[0].description, "含 ADF 描述");
  assert.deepEqual(calls[0].labels, []);

  const createEvidence = evidenceCalls.filter((entry) => entry.dryRun === false);
  assert.equal(createEvidence.length, 1);
  assert.equal(createEvidence[0].key, "AOS-1");
  assert.equal(createEvidence[0].traceId, "trace-1");
  assert.equal(createEvidence[0].platform, "android");
  assert.equal(createEvidence[0].deviceSerial, "emulator-5554");
  assert.equal(createEvidence[0].dryRun, false);

  const stored = await store.getSuiteRun(rootPath, run.id);
  assert.equal(stored.cases.find((c) => c.caseId === "case-1").jiraIssueKey, "AOS-1");
});

test("panel issues: 路由成功 → 200 + 清缓存（existing 离线）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath, {
    cases: [
      {
        caseId: "case-1",
        name: "Case 1",
        featureKey: null,
        platform: "android",
        status: "failed",
        traceId: "trace-1",
        failureDomain: "应用缺陷",
        failureConfidence: "high",
        failureReason: "崩溃",
        durationMs: null,
        quarantined: false,
        flaky: false,
        verdict: "app-defect",
        verdictBy: "panel",
        verdictAt: null,
        verdictNote: null,
        jiraIssueKey: "AOS-42"
      }
    ]
  });
  let cleared = 0;
  const cache = {
    get: () => undefined,
    set: () => {},
    clear: () => {
      cleared += 1;
    }
  };
  const deps = {
    store,
    env: {},
    workspaceRoot: null,
    runtimeFor: async () =>
      fakeRuntime({
        jiraConfig: () => ({
          configured: true,
          siteUrl: "https://acme.atlassian.net",
          email: "a@b.c",
          apiToken: "tok",
          missing: []
        })
      })
  };
  const previewResponse = await handlePanelActionRequest(
    request({
      url: new URL("http://localhost/panel/api/issues"),
      body: { project: rootPath, items: [{ runId: run.id, caseId: "case-1" }], dryRun: true }
    }),
    deps
  );
  assert.equal(previewResponse.status, 200);
  const previewId = JSON.parse(previewResponse.body).previewId;
  assert.ok(typeof previewId === "string" && previewId.length === 16, "dryRun 签发预览回执");

  const response = await handlePanelActionRequest(
    request({
      url: new URL("http://localhost/panel/api/issues"),
      body: { project: rootPath, items: [{ runId: run.id, caseId: "case-1" }], previewId }
    }),
    { ...deps, cache }
  );
  assert.equal(response.status, 200);
  const payload = JSON.parse(response.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.existing, 1);
  assert.equal(payload.results[0].status, "existing");
  assert.equal(payload.results[0].url, "https://acme.atlassian.net/browse/AOS-42");
  assert.equal(cleared, 1, "写后清缓存（existing 亦清）");
});

test("panel issues: existing 幂等（不调 createIssue）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath, {
    cases: [
      {
        caseId: "case-1",
        name: "Case 1",
        featureKey: null,
        platform: "android",
        status: "failed",
        traceId: "trace-1",
        failureDomain: "应用缺陷",
        failureConfidence: "high",
        failureReason: "崩溃",
        durationMs: null,
        quarantined: false,
        flaky: false,
        verdict: null,
        verdictBy: null,
        verdictAt: null,
        verdictNote: null,
        jiraIssueKey: "AOS-9"
      }
    ]
  });
  const { clientFor, calls } = fakeClientFor();
  let evidenceCalls = 0;
  const postEvidence = async () => {
    evidenceCalls += 1;
    return { ok: true };
  };

  const preview = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence },
    { rootPath, items: [{ runId: run.id, caseId: "case-1" }], dryRun: true }
  );
  assert.equal(preview.ok, true);
  const outcome = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence },
    {
      rootPath,
      items: [{ runId: run.id, caseId: "case-1" }],
      previewId: preview.ok ? preview.previewId : ""
    }
  );

  assert.equal(outcome.ok, true);
  assert.equal(outcome.existing, 1);
  assert.equal(outcome.created, 0);
  assert.equal(outcome.results[0].status, "existing");
  assert.equal(outcome.results[0].key, "AOS-9");
  assert.equal(outcome.results[0].url, "https://acme.atlassian.net/browse/AOS-9");
  assert.equal(calls.length, 0, "existing 不触发 createIssue");
  assert.equal(evidenceCalls, 0, "existing 不触发证据");
});

test("panel issues: skipped 三态（未知/通过/裁决冲突）不触 Jira", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath, {
    cases: [
      {
        caseId: "case-pass",
        name: "Pass",
        featureKey: null,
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
      },
      {
        caseId: "case-defect",
        name: "Defect",
        featureKey: null,
        platform: "android",
        status: "failed",
        traceId: null,
        failureDomain: "用例缺陷",
        failureConfidence: null,
        failureReason: null,
        durationMs: null,
        quarantined: false,
        flaky: false,
        verdict: "case-defect",
        verdictBy: "panel",
        verdictAt: null,
        verdictNote: null
      }
    ]
  });
  const { clientFor, calls } = fakeClientFor();
  let evidenceCalls = 0;
  const postEvidence = async () => {
    evidenceCalls += 1;
    return { ok: true };
  };

  const preview = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence },
    {
      rootPath,
      items: [
        { runId: "run-nope", caseId: "case-1" },
        { runId: run.id, caseId: "case-pass" },
        { runId: run.id, caseId: "case-defect" }
      ],
      dryRun: true
    }
  );
  assert.equal(preview.ok, true);
  const outcome = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence },
    {
      rootPath,
      items: [
        { runId: "run-nope", caseId: "case-1" },
        { runId: run.id, caseId: "case-pass" },
        { runId: run.id, caseId: "case-defect" }
      ],
      previewId: preview.ok ? preview.previewId : ""
    }
  );

  assert.equal(outcome.ok, true);
  assert.equal(outcome.skipped, 3);
  assert.equal(outcome.created, 0);
  assert.deepEqual(outcome.results.map((r) => r.status), ["skipped", "skipped", "skipped"]);
  assert.equal(outcome.results[0].reason, "未知运行或用例");
  assert.equal(outcome.results[1].reason, "用例已通过，无需建单");
  assert.equal(outcome.results[2].reason, "裁决为 case-defect，与建单不符");
  assert.equal(calls.length, 0, "skipped 不触 createIssue");
  assert.equal(evidenceCalls, 0, "skipped 不触证据");
});

test("panel issues: dryRun 预览（不触 createIssue；证据以 dryRun:true）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath);
  const { clientFor, calls } = fakeClientFor();
  const evidenceCalls = [];
  const postEvidence = async (runtime, args) => {
    evidenceCalls.push(args);
    return { ok: true, dryRun: true, attachments: ["traces/trace-1/screenshot.png"] };
  };

  const outcome = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence },
    { rootPath, items: [{ runId: run.id, caseId: "case-1" }], dryRun: true }
  );

  assert.equal(outcome.ok, true);
  assert.equal(outcome.created, 0);
  assert.equal(outcome.results[0].status, "preview");
  assert.equal(outcome.results[0].summary, "[回归] 登录流程 · Case 1 失败");
  assert.deepEqual(outcome.results[0].attachments, ["traces/trace-1/screenshot.png"]);
  assert.equal(calls.length, 0, "dryRun 不触 createIssue");
  assert.equal(evidenceCalls.length, 1);
  assert.equal(evidenceCalls[0].key, "");
  assert.equal(evidenceCalls[0].dryRun, true);
  const stored = await store.getSuiteRun(rootPath, run.id);
  assert.equal(stored.cases.find((c) => c.caseId === "case-1").jiraIssueKey, null, "dryRun 不回写");

  const failingEvidence = async () => {
    throw new Error("attachment preview down");
  };
  const degraded = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence: failingEvidence },
    { rootPath, items: [{ runId: run.id, caseId: "case-1" }], dryRun: true }
  );
  assert.equal(degraded.ok, true);
  assert.equal(degraded.results[0].attachmentsFailed, true, "附件预览失败如实标注");
  assert.deepEqual(degraded.results[0].attachments, []);
});

test("panel issues: 证据重试（未建单 400 语义／成功回执＋审计／无轨迹／上传失败如实回报）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath);
  const calls = [];
  const postEvidence = async (runtime, args) => {
    calls.push(args);
    return { ok: true, attachments: ["a.png"] };
  };

  const noKey = await retryIssueEvidence(
    { store, runtimeFor: async () => fakeRuntime(), postEvidence },
    { rootPath, runId: run.id, caseId: "case-1" }
  );
  assert.equal(noKey.ok, false);
  assert.match(noKey.error, /尚未建单/);

  await store.setCaseIssueKey({ rootPath, runId: run.id, caseId: "case-1", jiraKey: "AOS-7" });
  const ok = await retryIssueEvidence(
    { store, runtimeFor: async () => fakeRuntime(), postEvidence },
    { rootPath, runId: run.id, caseId: "case-1" }
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.evidence, "posted");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].key, "AOS-7");
  assert.equal(calls[0].dryRun, false);
  const audit = await store.listAudit(rootPath, { domain: "issues" });
  assert.ok(audit.some((event) => event.action === "evidence.retried"), "重试落审计");

  const noTraceRun = await recordIssueRun(store, rootPath, {
    cases: [
      {
        caseId: "case-nt",
        name: "NT",
        featureKey: null,
        platform: "android",
        status: "failed",
        traceId: null,
        failureDomain: "应用缺陷",
        failureConfidence: "high",
        failureReason: "崩溃",
        durationMs: null,
        quarantined: false,
        flaky: false,
        verdict: null,
        verdictBy: null,
        verdictAt: null,
        verdictNote: null,
        jiraIssueKey: "AOS-8"
      }
    ]
  });
  const noTrace = await retryIssueEvidence(
    { store, runtimeFor: async () => fakeRuntime(), postEvidence },
    { rootPath, runId: noTraceRun.id, caseId: "case-nt" }
  );
  assert.equal(noTrace.ok, false);
  assert.match(noTrace.error, /无轨迹/);

  const failing = await retryIssueEvidence(
    {
      store,
      runtimeFor: async () => fakeRuntime(),
      postEvidence: async () => {
        throw new Error("jira down");
      }
    },
    { rootPath, runId: run.id, caseId: "case-1" }
  );
  assert.equal(failing.ok, true);
  assert.equal(failing.evidence, "error");
  assert.match(failing.reason, /证据上传失败/);
});

test("panel issues: 未配置 Jira / runtimeFor 缺失 → ok:false 指引", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath);

  const unconfigured = await createRunCaseIssues(
    {
      store,
      runtimeFor: async () =>
        fakeRuntime({
          jiraConfig: () => ({
            configured: false,
            siteUrl: null,
            email: null,
            apiToken: null,
            missing: ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"]
          })
        }),
      clientFor: () => null,
      postEvidence: noopEvidence
    },
    { rootPath, items: [{ runId: run.id, caseId: "case-1" }] }
  );
  assert.equal(unconfigured.ok, false);
  assert.ok(unconfigured.error.includes("JIRA_BASE_URL"), "错误含缺失项");
  assert.ok(Array.isArray(unconfigured.hints) && unconfigured.hints.length > 0);

  const noRuntime = await createRunCaseIssues(
    { store, runtimeFor: async () => null },
    { rootPath, items: [{ runId: run.id, caseId: "case-1" }] }
  );
  assert.equal(noRuntime.ok, false);
  assert.equal(noRuntime.error, "项目运行时不可用（仅限 workspace 内项目、HTTP 模式）");
});

test("panel issues: projectKey/issueType/labels 缺省解析（逗号拆分去重）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath);
  const { clientFor, calls } = fakeClientFor();
  const runtime = fakeRuntime({
    resolverValues: {
      JIRA_ISSUE_PROJECT: "AOS",
      JIRA_ISSUE_TYPE: "Task",
      JIRA_ISSUE_LABELS: " login , pay , , login "
    }
  });

  const preview = await createRunCaseIssues(
    { store, runtimeFor: async () => runtime, clientFor, postEvidence: noopEvidence },
    { rootPath, items: [{ runId: run.id, caseId: "case-1" }], dryRun: true }
  );
  assert.equal(preview.ok, true);
  const outcome = await createRunCaseIssues(
    { store, runtimeFor: async () => runtime, clientFor, postEvidence: noopEvidence },
    {
      rootPath,
      items: [{ runId: run.id, caseId: "case-1" }],
      previewId: preview.ok ? preview.previewId : ""
    }
  );

  assert.equal(outcome.ok, true);
  assert.equal(outcome.created, 1);
  assert.deepEqual(calls[0].project, { key: "AOS" });
  assert.deepEqual(calls[0].issuetype, { name: "Task" });
  assert.deepEqual(calls[0].labels, ["login", "pay"]);
});

test("panel issues: 部分失败容忍（第 1 条 create 抛错、第 2 条成功）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath, {
    cases: [
      {
        caseId: "case-1",
        name: "Case 1",
        featureKey: null,
        platform: "android",
        status: "failed",
        traceId: "trace-1",
        failureDomain: "应用缺陷",
        failureConfidence: "high",
        failureReason: "崩溃",
        durationMs: null,
        quarantined: false,
        flaky: false,
        verdict: null,
        verdictBy: null,
        verdictAt: null,
        verdictNote: null
      },
      {
        caseId: "case-2",
        name: "Case 2",
        featureKey: null,
        platform: "android",
        status: "failed",
        traceId: "trace-2",
        failureDomain: "应用缺陷",
        failureConfidence: "high",
        failureReason: "崩溃",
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
  const calls = [];
  const clientFor = () => ({
    siteUrl: "https://acme.atlassian.net",
    client: {
      createIssue: async (fields) => {
        calls.push(fields);
        if (calls.length === 1) throw new Error("jira hiccup");
        return { id: "10002", key: "AOS-2" };
      }
    }
  });

  const preview = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence: noopEvidence },
    {
      rootPath,
      items: [
        { runId: run.id, caseId: "case-1" },
        { runId: run.id, caseId: "case-2" }
      ],
      dryRun: true
    }
  );
  assert.equal(preview.ok, true);
  const outcome = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence: noopEvidence },
    {
      rootPath,
      items: [
        { runId: run.id, caseId: "case-1" },
        { runId: run.id, caseId: "case-2" }
      ],
      previewId: preview.ok ? preview.previewId : ""
    }
  );

  assert.equal(outcome.ok, true);
  assert.equal(outcome.created, 1);
  assert.equal(outcome.failed, 1);
  assert.equal(outcome.results[0].status, "error");
  assert.equal(outcome.results[0].reason, "Jira 建单失败");
  assert.equal(outcome.results[1].status, "created");
  assert.equal(outcome.results[1].key, "AOS-2");
  const stored = await store.getSuiteRun(rootPath, run.id);
  assert.equal(stored.cases.find((c) => c.caseId === "case-2").jiraIssueKey, "AOS-2");
  assert.equal(stored.cases.find((c) => c.caseId === "case-1").jiraIssueKey, null);
});

test("panel issues: createIssue 抛 JiraApiError → reason 通用短语（不泄露 body 与 Jira API 原文）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath);
  const clientFor = () => ({
    siteUrl: "https://acme.atlassian.net",
    client: {
      createIssue: async () => {
        throw new JiraApiError(500, "UNIQUE_MARKER_SECRET_BODY_42", null);
      }
    }
  });

  const preview = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence: noopEvidence },
    { rootPath, items: [{ runId: run.id, caseId: "case-1" }], dryRun: true }
  );
  assert.equal(preview.ok, true);
  const outcome = await createRunCaseIssues(
    { store, runtimeFor: async () => fakeRuntime(), clientFor, postEvidence: noopEvidence },
    {
      rootPath,
      items: [{ runId: run.id, caseId: "case-1" }],
      previewId: preview.ok ? preview.previewId : ""
    }
  );

  assert.equal(outcome.ok, true);
  assert.equal(outcome.failed, 1);
  assert.equal(outcome.results[0].status, "error");
  assert.equal(outcome.results[0].reason, "Jira 建单失败");
  assert.ok(!outcome.results[0].reason.includes("UNIQUE_MARKER_SECRET_BODY_42"), "不泄露 Jira body");
  assert.ok(!outcome.results[0].reason.includes("Jira API"), "不泄露底层原文");
});

test("panel issues: 路由校验（items 超 20 → 400；labels 非字符串 → 400）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath);
  const deps = {
    store,
    env: {},
    workspaceRoot: null,
    runtimeFor: async () =>
      fakeRuntime({
        jiraConfig: () => ({
          configured: true,
          siteUrl: "https://acme.atlassian.net",
          email: "a@b.c",
          apiToken: "tok",
          missing: []
        })
      })
  };
  const url = new URL("http://localhost/panel/api/issues");
  const body = (payload) => ({ project: rootPath, ...payload });

  const tooMany = await handlePanelActionRequest(
    request({
      url,
      body: body({ items: Array.from({ length: 21 }, () => ({ runId: run.id, caseId: "case-1" })) })
    }),
    deps
  );
  assert.equal(tooMany.status, 400);
  assert.ok(JSON.parse(tooMany.body).error.includes("超过上限"));

  const badLabels = await handlePanelActionRequest(
    request({ url, body: body({ items: [{ runId: run.id, caseId: "case-1" }], labels: 123 }) }),
    deps
  );
  assert.equal(badLabels.status, 400);

  const emptyItems = await handlePanelActionRequest(
    request({ url, body: body({ items: [] }) }),
    deps
  );
  assert.equal(emptyItems.status, 400);

  const noPreview = await handlePanelActionRequest(
    request({ url, body: body({ items: [{ runId: run.id, caseId: "case-1" }] }) }),
    deps
  );
  assert.equal(noPreview.status, 400, "建单必须携带预览回执");
  assert.match(JSON.parse(noPreview.body).error, /预览/);

  const previewResponse = await handlePanelActionRequest(
    request({ url, body: body({ items: [{ runId: run.id, caseId: "case-1" }], dryRun: true }) }),
    deps
  );
  assert.equal(previewResponse.status, 200);
  const previewId = JSON.parse(previewResponse.body).previewId;
  assert.ok(typeof previewId === "string" && previewId.length === 16);

  const stalePreview = await handlePanelActionRequest(
    request({
      url,
      body: body({ items: [{ runId: run.id, caseId: "case-1" }], previewId: "deadbeefdeadbeef" })
    }),
    deps
  );
  assert.equal(stalePreview.status, 409, "篡改回执 → 409");
  assert.equal(JSON.parse(stalePreview.body).stale, true);

  const evidenceMissing = await handlePanelActionRequest(
    request({ url: new URL("http://localhost/panel/api/issues/evidence"), body: body({}) }),
    deps
  );
  assert.equal(evidenceMissing.status, 400, "缺 runId/caseId → 400");

  const evidenceNoKey = await handlePanelActionRequest(
    request({
      url: new URL("http://localhost/panel/api/issues/evidence"),
      body: body({ runId: run.id, caseId: "case-1" })
    }),
    deps
  );
  assert.equal(evidenceNoKey.status, 400, "未建单用例 → 400（不发网络）");
  assert.match(JSON.parse(evidenceNoKey.body).error, /尚未建单/);
});

test("panel issues: 路由级请求错误分支（runtimeFor null / Jira 未配置 → 400 指引）", async () => {
  const rootPath = "/issues-proj";
  const store = await issueStore(rootPath);
  const run = await recordIssueRun(store, rootPath);
  const url = new URL("http://localhost/panel/api/issues");
  const body = { project: rootPath, items: [{ runId: run.id, caseId: "case-1" }] };

  const noRuntime = await handlePanelActionRequest(request({ url, body }), {
    store,
    env: {},
    workspaceRoot: null,
    runtimeFor: async () => null
  });
  assert.equal(noRuntime.status, 400);
  const noRuntimePayload = JSON.parse(noRuntime.body);
  assert.equal(noRuntimePayload.ok, false);
  assert.match(noRuntimePayload.error, /项目运行时不可用/);

  const unconfigured = await handlePanelActionRequest(request({ url, body }), {
    store,
    env: {},
    workspaceRoot: null,
    runtimeFor: async () =>
      fakeRuntime({
        jiraConfig: () => ({
          configured: false,
          siteUrl: null,
          email: null,
          apiToken: null,
          missing: ["JIRA_BASE_URL", "JIRA_EMAIL", "JIRA_API_TOKEN"]
        })
      })
  });
  assert.equal(unconfigured.status, 400);
  const unconfiguredPayload = JSON.parse(unconfigured.body);
  assert.equal(unconfiguredPayload.ok, false);
  assert.ok(unconfiguredPayload.error.includes("JIRA_BASE_URL"), "缺失项进 error");
  assert.ok(Array.isArray(unconfiguredPayload.hints) && unconfiguredPayload.hints.length > 0);
  assert.ok(
    unconfiguredPayload.hints.some((hint) => hint.includes("JIRA_BASE_URL")),
    "指引含 JIRA_BASE_URL"
  );
});

test("panel actions: >50 份时窗口外引用可建任务（与 CLI 同口径）", async () => {
  const { runtime, store, deps } = await setup();
  const { sets } = await seedCaseSets(
    store,
    runtime.project.rootDir,
    path.join(runtime.configDirAbs, "design")
  );
  const created = await handlePanelActionRequest(
    request({
      body: {
        project: runtime.project.rootDir,
        refs: [{ caseSetId: sets[0].id, featureKey: "f-old" }],
        platforms: ["android"],
        baseline: "none"
      }
    }),
    deps
  );
  assert.equal(created.status, 200, String(created.body));
});

test("panel roles: 默认/显式角色与动作范围", () => {
  assert.equal(panelRoleFrom({}), "admin");
  assert.equal(panelRoleFrom({ AOS_PANEL_ACTIONS: "0" }), "viewer");
  assert.equal(panelRoleFrom({ AOS_PANEL_ACTIONS: "0", AOS_PANEL_ROLE: "admin" }), "viewer");
  assert.equal(panelRoleFrom({ AOS_PANEL_ROLE: "dispatcher" }), "dispatcher");
  assert.equal(panelRoleFrom({ AOS_PANEL_ROLE: "nope" }), "viewer", "非法值 fail closed");
  assert.equal(panelRequiredRoleForPath("/panel/api/tasks"), "dispatcher");
  assert.equal(panelRequiredRoleForPath("/panel/api/verdicts"), "maintainer");
  assert.equal(panelRequiredRoleForPath("/panel/api/projects/scripts/generate"), "maintainer");
  assert.equal(panelRequiredRoleForPath("/panel/api/projects/assets/figma"), "maintainer");
  assert.equal(panelRequiredRoleForPath("/panel/api/issues"), "admin");
  assert.equal(panelRequiredRoleForPath("/panel/api/projects/config"), "admin");
  assert.equal(panelRequiredRoleForPath("/panel/api/unknown"), null);
  assert.equal(panelRequiredRoleForPath("/panel/api/sessions"), "dispatcher");
  assert.deepEqual(panelRoleScopes("viewer"), {
    dispatch: false,
    tasks: false,
    sessions: false,
    export: false,
    verdicts: false,
    library: false,
    schedules: false,
    issues: false
  });
  const dispatcher = panelRoleScopes("dispatcher");
  assert.equal(dispatcher.tasks, true);
  assert.equal(dispatcher.sessions, true);
  assert.equal(dispatcher.verdicts, false);
  const maintainer = panelRoleScopes("maintainer");
  assert.equal(maintainer.verdicts, true);
  assert.equal(maintainer.issues, false);
  assert.equal(panelRoleScopes("admin").issues, true);
});

test("panel roles: 动作路由按角色拒绝", async () => {
  const { deps } = await setup();
  const create = (overrides = {}) => request(overrides);

  const viewer = await handlePanelActionRequest(create(), {
    ...deps,
    env: { AOS_PANEL_ROLE: "viewer" }
  });
  assert.equal(viewer.status, 403);
  assert.equal(JSON.parse(viewer.body).code, "role_forbidden");
  assert.equal(JSON.parse(viewer.body).required, "dispatcher");

  const dispatcherVerdict = await handlePanelActionRequest(
    create({ url: new URL("http://localhost/panel/api/verdicts"), body: {} }),
    { ...deps, env: { AOS_PANEL_ROLE: "dispatcher" } }
  );
  assert.equal(dispatcherVerdict.status, 403);
  assert.equal(JSON.parse(dispatcherVerdict.body).required, "maintainer");

  const maintainerIssue = await handlePanelActionRequest(
    create({ url: new URL("http://localhost/panel/api/issues"), body: {} }),
    { ...deps, env: { AOS_PANEL_ROLE: "maintainer" } }
  );
  assert.equal(maintainerIssue.status, 403);
  assert.equal(JSON.parse(maintainerIssue.body).required, "admin");

  const adminVerdict = await handlePanelActionRequest(
    create({ url: new URL("http://localhost/panel/api/verdicts"), body: {} }),
    { ...deps, env: { AOS_PANEL_ROLE: "admin" } }
  );
  assert.notEqual(adminVerdict.status, 403, "admin 不应被角色闸门拦截");
});

function fakeSessionService() {
  const capabilities = {
    schemaVersion: 1,
    observation: "case",
    stepControl: "case",
    pause: false,
    resume: false,
    stop: "current-case",
    retryStep: false,
    retryCase: true,
    takeover: false,
    resumeFrom: "none"
  };
  const snapshot = {
    id: "s1",
    sessionGroupId: "g1",
    projectId: "p1",
    taskId: null,
    status: "ready",
    intent: { goal: "登录", platforms: ["android"] },
    planId: "plan-s1",
    planRevision: 1,
    platform: "android",
    deviceSerial: "emulator-1",
    sourceSnapshot: null,
    startedAt: null,
    finishedAt: null,
    result: null,
    plan: {
      id: "plan-s1",
      revision: 1,
      source: { intent: "登录" },
      steps: [
        {
          id: "s1",
          kind: "action",
          action: { instruction: "点击登录" },
          confidence: 1
        }
      ]
    },
    attempts: [],
    events: [],
    warnings: ["loss:proxy-assertions-unresolved"]
  };
  const state = { attemptsCreated: 0, starts: [], receipts: new Map(), created: null };
  const service = {
    async createSession(input) {
      state.created = input;
      if (input.id === "exists") throw new Error("session-exists:exists");
      if (input.goal === "no-llm") {
        throw new Error("plan-generation-unavailable: 需要可用 LLM");
      }
      return snapshot;
    },
    async updatePlan(sessionId, input) {
      if (input.expectedRevision === 66) throw new Error("session-not-editable:running");
      if (input.expectedRevision === 77) throw new Error("plan-revision-gap: 当前 1，提交 3");
      return snapshot;
    },
    async regenerateStep() {
      return snapshot;
    },
    async regeneratePlan() {
      return snapshot;
    },
    async resolvePrecondition() {
      return snapshot;
    },
    async start(sessionId, options) {
      state.starts.push(options);
      if (options.expectedPlanRevision === 99) {
        throw new Error("stale-plan: 期望 revision 99，当前 1");
      }
      if (options.commandId === "start-needs-loss") {
        throw new Error("accepted-loss-required:lossy-assert,lossy-wait");
      }
      if (options.commandId === "start-terminal") {
        throw new Error("session-terminal:completed");
      }
      if (options.commandId === "start-preflight") {
        throw new Error("host-preflight-blocked:insufficient-disk");
      }
      if (options.commandId === "start-invalid-id") {
        throw new Error("invalid-session-id: ../bad");
      }
      if (options.commandId === "start-corrupt") {
        throw new Error("session-corrupt:/tmp/private/sessions/s1.json");
      }
      const receipt = {
        receiptId: `receipt-${options.commandId}`,
        commandId: options.commandId,
        sessionId,
        kind: "start",
        acceptedAt: "2026-12-06T10:00:00.000Z"
      };
      const existing = state.receipts.get(receipt.commandId);
      if (existing !== undefined) return existing;
      state.receipts.set(receipt.commandId, receipt);
      state.attemptsCreated += 1;
      return receipt;
    },
    async control(sessionId, request) {
      if (request.command.kind === "pause") {
        throw new Error("unsupported-control:pause");
      }
      if (request.commandId === "stop-idle") {
        throw new Error("session-not-running:ready");
      }
      const existing = state.receipts.get(request.commandId);
      if (existing !== undefined) return existing;
      const receipt = {
        receiptId: `receipt-${request.commandId}`,
        commandId: request.commandId,
        sessionId,
        kind: request.command.kind,
        acceptedAt: "2026-12-06T10:00:00.000Z"
      };
      state.receipts.set(receipt.commandId, receipt);
      state.attemptsCreated += 1;
      return receipt;
    },
    async readSnapshot() {
      return snapshot;
    },
    async preflight(sessionId, expectedPlanRevision) {
      state.preflights = (state.preflights ?? 0) + 1;
      if (expectedPlanRevision === 99) throw new Error("stale-plan: 期望 revision 99，当前 1");
      if (sessionId === "running") throw new Error("session-running:running");
      const readiness = { at: "2026-12-09T10:00:00.000Z", planRevision: 1, status: "blocked", issues: [{ code: "artifact-gate", message: "请准备源用例三件套" }], lossCodes: [] };
      snapshot.events.push({ type: "session.readiness", payload: readiness });
      return { checks: [], devicePresent: true, readiness };
    },
    async recoverInterrupted() {
      state.recovered = (state.recovered ?? 0) + 1;
      return [{ id: "s-recovered" }];
    },
    async capabilities() {
      return capabilities;
    },
    async export() {
      return {
        schemaVersion: 1,
        session: snapshot,
        plan: snapshot.plan,
        result: null,
        attempts: [],
        events: [],
        warnings: snapshot.warnings,
        capabilities,
        triage: null
      };
    },
    state
  };
  return service;
}

test("session API: 角色/跨站/陈旧 revision/能力失败与幂等", async () => {
  const { runtime, store, deps } = await setup();
  const rootPath = runtime.project.rootDir;
  const service = fakeSessionService();
  let cleared = 0;
  const scopedDeps = {
    ...deps,
    runtimeFor: async () => runtime,
    sessionServiceFor: () => service,
    cache: {
      get: () => undefined,
      set: () => undefined,
      clear: () => {
        cleared += 1;
      }
    }
  };
  const post = (body, overrides = {}) =>
    handlePanelActionRequest(
      request({
        url: new URL("http://localhost/panel/api/sessions"),
        body: { project: rootPath, ...body },
        ...overrides
      }),
      scopedDeps
    );

  const viewer = await post(
    { action: "start", sessionId: "s1", commandId: "start-viewer" },
    { identity: { name: "viewer", role: "viewer", source: "user" } }
  );
  assert.equal(viewer.status, 403);

  const crossSite = await post(
    { action: "start", sessionId: "s1", commandId: "start-cross" },
    { headers: { "sec-fetch-site": "cross-site" } }
  );
  assert.equal(crossSite.status, 403);

  const stale = await post({
    action: "start",
    sessionId: "s1",
    commandId: "start-stale",
    expectedPlanRevision: 99
  });
  assert.equal(stale.status, 409);
  assert.equal(JSON.parse(stale.body).code, "stale_plan");

  const pause = await post({
    action: "control",
    sessionId: "s1",
    commandId: "pause-1",
    command: { kind: "pause" }
  });
  assert.equal(pause.status, 409);
  assert.equal(JSON.parse(pause.body).code, "unsupported_control");

  const lossRequired = await post({
    action: "start",
    sessionId: "s1",
    commandId: "start-needs-loss"
  });
  assert.equal(lossRequired.status, 409);
  assert.equal(JSON.parse(lossRequired.body).code, "accepted_loss_required");
  assert.deepEqual(JSON.parse(lossRequired.body).lossCodes, ["lossy-assert", "lossy-wait"]);

  const terminal = await post({
    action: "start",
    sessionId: "s1",
    commandId: "start-terminal"
  });
  assert.equal(terminal.status, 409);
  assert.equal(JSON.parse(terminal.body).code, "session_terminal");

  const preflight = await post({
    action: "start",
    sessionId: "s1",
    commandId: "start-preflight"
  });
  assert.equal(preflight.status, 409);
  assert.equal(JSON.parse(preflight.body).code, "host_preflight_blocked");

  const malformedId = await post({
    action: "start",
    sessionId: "s1",
    commandId: "start-invalid-id"
  });
  assert.equal(malformedId.status, 400);
  assert.equal(JSON.parse(malformedId.body).code, "invalid_session_id");

  const corrupt = await post({
    action: "start",
    sessionId: "s1",
    commandId: "start-corrupt"
  });
  assert.equal(corrupt.status, 500);
  const corruptPayload = JSON.parse(corrupt.body);
  assert.equal(corruptPayload.code, "session_corrupt");
  assert.equal(corruptPayload.error, "会话数据损坏或不可读");
  assert.ok(!corrupt.body.includes("/tmp/private"), "损坏会话不泄露 fs 路径");

  const duplicateCreate = await post({
    action: "create",
    id: "exists",
    platform: "android",
    deviceSerial: "emulator-1",
    plan: {
      id: "plan-exists",
      revision: 1,
      source: { intent: "登录" },
      steps: [{ id: "s1", kind: "action", action: { instruction: "点击" }, confidence: 1 }]
    }
  });
  assert.equal(duplicateCreate.status, 409);
  assert.equal(JSON.parse(duplicateCreate.body).code, "session_exists");

  const notEditable = await post({
    action: "update-plan",
    sessionId: "s1",
    expectedRevision: 66,
    steps: [{ id: "s1", kind: "action", action: { instruction: "点击" }, confidence: 1 }]
  });
  assert.equal(notEditable.status, 409);
  assert.equal(JSON.parse(notEditable.body).code, "session_not_editable");

  const revisionGap = await post({
    action: "update-plan",
    sessionId: "s1",
    expectedRevision: 77,
    steps: [{ id: "s1", kind: "action", action: { instruction: "点击" }, confidence: 1 }]
  });
  assert.equal(revisionGap.status, 409);
  assert.equal(JSON.parse(revisionGap.body).code, "plan_revision_gap");

  const notRunning = await post({
    action: "control",
    sessionId: "s1",
    commandId: "stop-idle",
    command: { kind: "stop" }
  });
  assert.equal(notRunning.status, 409);
  assert.equal(JSON.parse(notRunning.body).code, "session_not_running");

  const lossy = await post({
    action: "start",
    sessionId: "s1",
    commandId: "start-loss",
    acceptedLossCodes: ["lossy-assert"],
    acceptedWarnings: ["insufficient-disk"]
  });
  assert.equal(lossy.status, 200);
  assert.equal(cleared, 1);
  assert.deepEqual(service.state.starts.at(-1).acceptedLossCodes, ["lossy-assert"]);
  assert.deepEqual(service.state.starts.at(-1).acceptedWarnings, ["insufficient-disk"]);

  const recovered = await post({ action: "recover" });
  assert.equal(recovered.status, 200);
  assert.deepEqual(JSON.parse(recovered.body).recovered, ["s-recovered"]);
  assert.equal(service.state.recovered, 1);

  const retry = { action: "control", sessionId: "s1", commandId: "retry-1", command: { kind: "retry-case" } };
  const first = await post(retry);
  const duplicate = await post(retry);
  assert.equal(first.status, 200);
  assert.equal(duplicate.status, 200);
  assert.equal(JSON.parse(first.body).receipt.receiptId, JSON.parse(duplicate.body).receipt.receiptId);
  assert.equal(service.state.attemptsCreated, 2, "start-loss 与 retry 各一次；重复 retry 不新增");

  const created = await post({
    action: "create",
    platform: "android",
    deviceSerial: "emulator-1",
    engine: "proxy",
    plan: {
      id: "plan-create",
      revision: 1,
      source: { intent: "登录" },
      steps: [{ id: "s1", kind: "action", action: { instruction: "点击登录" }, confidence: 1 }]
    }
  });
  assert.equal(created.status, 200);
  assert.equal(JSON.parse(created.body).action, "create");
  assert.equal(service.state.created.platform, "android");

  const noLlm = await post({
    action: "create",
    platform: "android",
    deviceSerial: "emulator-1",
    goal: "no-llm"
  });
  assert.equal(noLlm.status, 503);
  assert.equal(JSON.parse(noLlm.body).code, "plan_generation_unavailable");

  const outside = await post({
    action: "create",
    platform: "android",
    deviceSerial: "emulator-1",
    testsPath: "/tmp/outside-tests.json",
    caseId: "TC_1"
  });
  assert.equal(outside.status, 400);
  assert.match(JSON.parse(outside.body).error, /\.artemis/);

  const planSteps = [
    { id: "s1", kind: "action", action: { instruction: "点击登录" }, confidence: 1 }
  ];
  const updated = await post({
    action: "update-plan",
    sessionId: "s1",
    expectedRevision: 1,
    steps: planSteps
  });
  assert.equal(updated.status, 200);
  const regeneratedStep = await post({
    action: "regenerate-step",
    sessionId: "s1",
    stepId: "s1",
    instruction: "改成点击注册",
    expectedRevision: 2
  });
  assert.equal(regeneratedStep.status, 200);
  const regeneratedPlan = await post({
    action: "regenerate-plan",
    sessionId: "s1",
    expectedRevision: 3,
    goal: "重新生成登录计划"
  });
  assert.equal(regeneratedPlan.status, 200);
  const resolved = await post({
    action: "resolve-precondition",
    sessionId: "s1",
    instruction: "已准备测试账号",
    expectedPlanRevision: 4
  });
  assert.equal(resolved.status, 200);

  const beforeChecks = service.state.preflights;
  for (const overrides of [
    { identity: { name: "viewer", role: "viewer", source: "user" } },
    { headers: { "sec-fetch-site": "cross-site" } }
  ]) {
    const denied = await post({ action: "preflight", sessionId: "s1", expectedPlanRevision: 1 }, overrides);
    assert.equal(denied.status, 403);
  }
  assert.equal(service.state.preflights, beforeChecks);
  const missingRevision = await post({ action: "preflight", sessionId: "s1" });
  assert.equal(missingRevision.status, 400);
  const staleCheck = await post({ action: "preflight", sessionId: "s1", expectedPlanRevision: 99 });
  assert.equal(staleCheck.status, 409);
  const runningCheck = await post({ action: "preflight", sessionId: "running", expectedPlanRevision: 1 });
  assert.equal(runningCheck.status, 409);
  const attemptsBeforeCheck = service.state.attemptsCreated;
  const checked = await post({ action: "preflight", sessionId: "s1", expectedPlanRevision: 1 });
  assert.equal(checked.status, 200);
  const checkedPayload = JSON.parse(checked.body);
  assert.equal(checkedPayload.action, "preflight");
  assert.equal(checkedPayload.readiness.status, "blocked");
  assert.equal(checkedPayload.preflight.devicePresent, true);
  assert.equal(service.state.attemptsCreated, attemptsBeforeCheck);
  for (const source of [
    { goal: "登录", testsPath: ".artemis/design/tests.json", caseId: "TC_1" },
    { testsPath: ".artemis/design/tests.json" },
    { caseId: "TC_1" }
  ]) {
    const invalidSource = await post({ action: "create", platform: "android", deviceSerial: "emulator-1", ...source });
    assert.equal(invalidSource.status, 400);
  }

  const invalid = await post({ action: "start", sessionId: "s1" });
  assert.equal(invalid.status, 400);
  const invalidPayload = JSON.parse(invalid.body);
  assert.equal(invalidPayload.code, "invalid_payload");
  assert.ok(
    Array.isArray(invalidPayload.issues) &&
      invalidPayload.issues.some((issue) => issue.path === "commandId"),
    "invalid_payload 恢复字段级 issues"
  );

  const audit = await store.listAudit(rootPath, { domain: "panel" });
  assert.ok(audit.some((event) => event.action === "session.preflight" && event.result === "ok" && event.refs.sessionId === "s1"));
  const startAudit = audit.find((event) => event.action === "session.start" && event.result === "ok");
  assert.ok(startAudit);
  assert.equal(startAudit.refs.sessionId, "s1");
  const retryAudit = audit.find((event) => event.action === "session.control" && event.result === "ok");
  assert.ok(retryAudit);
  assert.equal(retryAudit.refs.sessionId, "s1");

  const unknownProject = await handlePanelActionRequest(
    request({
      url: new URL("http://localhost/panel/api/sessions"),
      body: { project: "nope", action: "start", sessionId: "s1", commandId: "c" }
    }),
    scopedDeps
  );
  assert.equal(unknownProject.status, 404);

  const noRuntime = await handlePanelActionRequest(
    request({
      url: new URL("http://localhost/panel/api/sessions"),
      body: { project: rootPath, action: "start", sessionId: "s1", commandId: "c" }
    }),
    { ...deps, sessionServiceFor: () => service }
  );
  assert.equal(noRuntime.status, 503);
  assert.equal(JSON.parse(noRuntime.body).error, "会话服务不可用");
  assert.equal(JSON.parse(noRuntime.body).code, "session_unavailable");
});
