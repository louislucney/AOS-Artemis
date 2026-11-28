import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { FileStore } from "../dist/db/file.js";
import { MemoryStore } from "../dist/db/memory.js";
import { handlePanelActionRequest } from "../dist/panel/actions.js";
import { handlePanelRequest } from "../dist/panel/web.js";

const ADMIN = { name: "alice", role: "admin", source: "user" };
const DISPATCHER = { name: "bob", role: "dispatcher", source: "user" };

async function setup(t) {
  const store = new MemoryStore();
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "aos-web-api-"));
  if (t) t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  return { store, workspaceRoot, deps: { store, env: {}, workspaceRoot } };
}

function action(pathname, body, identity) {
  return {
    method: "POST",
    url: new URL(`http://localhost${pathname}`),
    body,
    ...(identity ? { identity } : {})
  };
}

test("web project api: 创建成功（store 记录 + 审计 project.create）", async (t) => {
  const { store, deps } = await setup(t);
  const res = await handlePanelActionRequest(
    action(
      "/panel/api/projects",
      { name: "星巴克咖啡", platforms: ["android", "ios"], appPackage: "com.starbucks.tw", customerName: "星巴克" },
      ADMIN
    ),
    deps
  );
  assert.equal(res.status, 200, res.body);
  const payload = JSON.parse(res.body);
  assert.equal(payload.ok, true);
  assert.equal(payload.project.name, "星巴克咖啡");
  assert.deepEqual(payload.project.platforms, ["android", "ios"]);
  assert.equal(payload.project.appPackage, "com.starbucks.tw");
  assert.equal(typeof payload.project.rootPath, "string");
  assert.ok(payload.project.rootPath.startsWith(deps.workspaceRoot));

  const web = await store.getWebProject(payload.project.rootPath);
  assert.equal(web.name, "星巴克咖啡");
  assert.equal(web.customerName, "星巴克");
  assert.equal(web.owner, "alice");

  const audit = await store.listAudit(payload.project.rootPath, { domain: "project" });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].action, "project.create");
  assert.equal(audit[0].result, "ok");
  assert.equal(audit[0].actor, "alice");
  assert.match(audit[0].summary, /星巴克咖啡/);
});

test("web project api: 重名（大小写/NFKC）409 且不落成功审计", async (t) => {
  const { store, deps } = await setup(t);
  const first = await handlePanelActionRequest(
    action("/panel/api/projects", { name: "dup", platforms: ["android"], appPackage: "com.x" }, ADMIN),
    deps
  );
  assert.equal(first.status, 200);

  const second = await handlePanelActionRequest(
    action("/panel/api/projects", { name: "DUP", platforms: ["android"], appPackage: "com.x" }, ADMIN),
    deps
  );
  assert.equal(second.status, 409);
  assert.match(JSON.parse(second.body).error, /已存在/);

  const projects = await store.listWebProjects();
  assert.equal(projects.length, 1, "重复创建不新增记录");

  const audit = await store.listAudit(deps.workspaceRoot, {
    domain: "project"
  });
  const failed = audit.find((event) => event.action === "project.create" && event.result === "failed");
  assert.ok(failed, "失败创建应写 failed 审计");
  assert.equal(failed.actor, "alice");
  assert.match(failed.summary, /dup/);
  assert.match(failed.summary, /已存在/);
});

test("web project api: appPackage 可省略/null/空串，均落为 null", async (t) => {
  const { store, deps } = await setup(t);
  for (const input of [
    { name: "no-pkg", platforms: ["android"] },
    { name: "null-pkg", platforms: ["android"], appPackage: null },
    { name: "blank-pkg", platforms: ["android"], appPackage: "   " }
  ]) {
    const res = await handlePanelActionRequest(action("/panel/api/projects", input, ADMIN), deps);
    assert.equal(res.status, 200, res.body);
    const payload = JSON.parse(res.body);
    assert.equal(payload.project.appPackage, null);
    const web = await store.getWebProject(payload.project.rootPath);
    assert.equal(web?.appPackage ?? null, null);
  }
  assert.equal((await store.listWebProjects()).length, 3);
});

test("web project api: 新项目从全局 LLM 池初始化并设默认模型", async (t) => {
  const { store, deps } = await setup(t);
  const sourceDir = path.join(deps.workspaceRoot, "source");
  await mkdir(sourceDir, { recursive: true });
  await store.upsertProject({ rootPath: sourceDir, name: "source" });
  await store.upsertLlm(sourceDir, {
    name: "deepseek",
    provider: "custom",
    model: "deepseek-flash",
    baseUrl: "https://api.deepseek.com",
    apiKey: "sk-test",
    makeActive: true
  });
  await store.upsertLlm(sourceDir, {
    name: "gpt-4o",
    provider: "openai",
    model: "gpt-4o",
    baseUrl: "https://api.openai.com/v1",
    apiKey: "sk-openai",
    makeActive: false
  });

  const page = await handlePanelRequest(new URL("http://x/panel"), {
    ...deps,
    capabilities: { actions: true, usage: true, mode: "http", role: "admin" }
  });
  const select = page.body.match(/<select name="llm"[\s\S]*?<\/select>/)?.[0] ?? "";
  assert.match(select, /deepseek-flash/, "模型池显示模型名");
  assert.match(select, /gpt-4o/);
  assert.doesNotMatch(select, /source/, "下拉不挂来源项目名");
  assert.doesNotMatch(page.body, /sk-test|sk-openai/, "LLM key 不出现在页面");

  const res = await handlePanelActionRequest(
    action(
      "/panel/api/projects",
      {
        name: "with-llm",
        platforms: ["android"],
        llm: JSON.stringify({
          name: "deepseek",
          provider: "custom",
          model: "deepseek-flash"
        })
      },
      ADMIN
    ),
    deps
  );
  assert.equal(res.status, 200, res.body);
  const payload = JSON.parse(res.body);
  assert.equal(payload.project.llm.name, "deepseek");
  assert.equal(payload.project.llmPool, 2);
  const llms = await store.listLlms(payload.project.rootPath);
  assert.equal(llms.length, 2);
  const active = llms.find((entry) => entry.isActive);
  assert.equal(active?.name, "deepseek");
  assert.equal(active?.apiKey, "sk-test");
  assert.equal(llms.find((entry) => entry.name === "gpt-4o")?.apiKey, "sk-openai");
});

test("web project api: customerName 接受显式 null 与省略", async (t) => {
  const { store, deps } = await setup(t);
  const nullCustomer = await handlePanelActionRequest(
    action(
      "/panel/api/projects",
      { name: "null-customer", platforms: ["ios"], appPackage: "com.n", customerName: null },
      ADMIN
    ),
    deps
  );
  assert.equal(nullCustomer.status, 200, nullCustomer.body);
  const rootPath = JSON.parse(nullCustomer.body).project.rootPath;
  assert.equal((await store.getWebProject(rootPath)).customerName, null);

  const omitted = await handlePanelActionRequest(
    action(
      "/panel/api/projects",
      { name: "omit-customer", platforms: ["ios"], appPackage: "com.o" },
      ADMIN
    ),
    deps
  );
  assert.equal(omitted.status, 200, omitted.body);
  assert.equal((await store.getWebProject(JSON.parse(omitted.body).project.rootPath)).customerName, null);
});

test("web project api: 目标目录已存在 409（类型化错误，非文案匹配）", async (t) => {
  const { store, deps } = await setup(t);
  await mkdir(path.join(deps.workspaceRoot, "taken"), { recursive: true });
  const res = await handlePanelActionRequest(
    action(
      "/panel/api/projects",
      { name: "taken", platforms: ["ios"], appPackage: "com.t" },
      ADMIN
    ),
    deps
  );
  assert.equal(res.status, 409, res.body);
  assert.match(JSON.parse(res.body).error, /目录已存在/);
  assert.equal((await store.listWebProjects()).length, 0);

  const audit = await store.listAudit(deps.workspaceRoot, {
    domain: "project"
  });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].result, "failed");
});

test("web project api: dispatcher 请求 403 role_forbidden", async (t) => {
  const { deps } = await setup(t);
  const res = await handlePanelActionRequest(
    action("/panel/api/projects", { name: "x", platforms: ["android"], appPackage: "com.x" }, DISPATCHER),
    deps
  );
  assert.equal(res.status, 403);
  assert.equal(JSON.parse(res.body).code, "role_forbidden");
});

test("web project api: 非法 name/platforms 400", async (t) => {
  const { deps } = await setup(t);
  const noName = await handlePanelActionRequest(
    action("/panel/api/projects", { platforms: ["android"], appPackage: "com.x" }, ADMIN),
    deps
  );
  assert.equal(noName.status, 400);

  const badPlatform = await handlePanelActionRequest(
    action("/panel/api/projects", { name: "x", platforms: ["windows"], appPackage: "com.x" }, ADMIN),
    deps
  );
  assert.equal(badPlatform.status, 400);

  const emptyPlatforms = await handlePanelActionRequest(
    action("/panel/api/projects", { name: "x", platforms: [], appPackage: "com.x" }, ADMIN),
    deps
  );
  assert.equal(emptyPlatforms.status, 400);

  const badAppPackage = await handlePanelActionRequest(
    action("/panel/api/projects", { name: "x", platforms: ["android"], appPackage: 42 }, ADMIN),
    deps
  );
  assert.equal(badAppPackage.status, 400);
});

test("web project api: 非法名称（分隔符/超长）400 且不建目录", async (t) => {
  const { store, deps } = await setup(t);
  for (const name of ["a/b", "x".repeat(65), "a..b"]) {
    const res = await handlePanelActionRequest(
      action("/panel/api/projects", { name, platforms: ["android"], appPackage: "com.x" }, ADMIN),
      deps
    );
    assert.equal(res.status, 400, `${name} 应被拒绝`);
    assert.equal(typeof JSON.parse(res.body).error, "string");
  }
  assert.equal((await store.listWebProjects()).length, 0);
  assert.equal((await readdir(deps.workspaceRoot)).length, 0, "校验失败不落目录");
});

test("web project api: workspace 不可写时返回结构化 JSON 错误（不崩溃）", async (t) => {
  const { deps } = await setup(t);
  const blocker = path.join(deps.workspaceRoot, "not-a-dir");
  await writeFile(blocker, "x");
  const res = await handlePanelActionRequest(
    action(
      "/panel/api/projects",
      { name: "blocked", platforms: ["android"], appPackage: "com.x" },
      ADMIN
    ),
    { ...deps, workspaceRoot: blocker }
  );
  assert.equal(res.status, 500);
  assert.match(res.contentType, /application\/json/);
  assert.equal(typeof JSON.parse(res.body).error, "string");
  assert.match(JSON.parse(res.body).error, /创建项目失败/);
});

test("web project api: archive 成功（状态归档 + 审计 project.archive）", async (t) => {
  const { store, deps } = await setup(t);
  const created = await handlePanelActionRequest(
    action("/panel/api/projects", { name: "arch", platforms: ["ios"], appPackage: "com.a" }, ADMIN),
    deps
  );
  const rootPath = JSON.parse(created.body).project.rootPath;

  const res = await handlePanelActionRequest(
    action("/panel/api/projects/archive", { project: rootPath }, ADMIN),
    deps
  );
  assert.equal(res.status, 200, res.body);
  assert.equal(JSON.parse(res.body).ok, true);

  const web = await store.getWebProject(rootPath);
  assert.equal(web.status, "archived");

  const audit = await store.listAudit(rootPath, { domain: "project" });
  const archiveEvent = audit.find((event) => event.action === "project.archive");
  assert.ok(archiveEvent, "应存在 project.archive 审计");
  assert.equal(archiveEvent.result, "ok");
  assert.equal(archiveEvent.actor, "alice");
});

test("web project api: archive 未知项目 404", async (t) => {
  const { deps } = await setup(t);
  const res = await handlePanelActionRequest(
    action("/panel/api/projects/archive", { project: "/nope/unknown" }, ADMIN),
    deps
  );
  assert.equal(res.status, 404);
});

test("web project api: 创建失败审计写 workspace 哨兵（不在项目路径重建目录），同名可重试", async (t) => {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "aos-web-api-file-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const store = await FileStore.create({ homeDir: path.join(workspaceRoot, "ledger-home") });
  t.after(() => store.close());
  const deps = { store, env: {}, workspaceRoot };

  const originalUpsert = store.upsertProject.bind(store);
  let failNext = true;
  store.upsertProject = async (input) => {
    if (failNext) {
      failNext = false;
      throw new Error("upsert boom");
    }
    return originalUpsert(input);
  };

  const body = { name: "ghost", platforms: ["android"], appPackage: "com.ghost" };
  const first = await handlePanelActionRequest(action("/panel/api/projects", body, ADMIN), deps);
  assert.equal(first.status, 500, first.body);
  const slugPath = path.join(workspaceRoot, "ghost");
  await assert.rejects(() => access(slugPath), "失败创建后不得留下项目目录");
  assert.equal(await store.getWebProject(slugPath), null);

  const audit = await store.listAudit(workspaceRoot, { domain: "project" });
  const failed = audit.find((event) => event.action === "project.create" && event.result === "failed");
  assert.ok(failed, "失败审计应落在 workspace 哨兵");
  assert.match(failed.summary, /ghost/);
  assert.match(failed.summary, /upsert boom/);

  const retried = await handlePanelActionRequest(action("/panel/api/projects", body, ADMIN), deps);
  assert.equal(retried.status, 200, retried.body);
  assert.equal(await access(path.join(slugPath, "aos.config.jsonc")).then(() => true), true);
});

test("web project api: archive 未知项目 404 不创建请求路径目录", async (t) => {
  const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "aos-web-api-file-"));
  t.after(() => rm(workspaceRoot, { recursive: true, force: true }));
  const store = await FileStore.create({ homeDir: path.join(workspaceRoot, "ledger-home") });
  t.after(() => store.close());
  const deps = { store, env: {}, workspaceRoot };

  const ghost = path.join(workspaceRoot, "ghost-request");
  const res = await handlePanelActionRequest(
    action("/panel/api/projects/archive", { project: ghost }, ADMIN),
    deps
  );
  assert.equal(res.status, 404);
  await assert.rejects(() => access(ghost), "未知项目审计不得创建请求派生目录");

  const audit = await store.listAudit(workspaceRoot, { domain: "project" });
  assert.ok(audit.some((event) => event.action === "project.archive" && event.result === "failed"));
});

test("web project api: 总览新增项目表单（admin 可见/提交；非 admin 隐藏；actions 关闭禁用）", async (t) => {
  const { deps } = await setup(t);

  const admin = await handlePanelRequest(new URL("http://x/panel"), {
    ...deps,
    capabilities: { actions: true, usage: true, mode: "http", role: "admin" }
  });
  assert.equal(admin.status, 200);
  assert.match(admin.body, /新增项目/);
  assert.match(admin.body, /panel\/api\/projects/);
  assert.match(admin.body, /name="name"/);
  assert.match(admin.body, /value="android"/);
  assert.match(admin.body, /value="ios"/);
  assert.match(admin.body, /name="appPackage"/);
  assert.match(admin.body, /name="llm"/);
  assert.match(admin.body, /name="customerName"/);
  assert.match(admin.body, /class="c-modal-form"/);
  assert.match(admin.body, /class="c-modal-grid"/);
  assert.match(admin.body, /class="c-modal-actions"/);
  assert.match(admin.body, /class="c-modal-check"/);
  assert.match(admin.body, /<legend>平台<\/legend>/);
  assert.match(admin.body, /创建中…/, "提交时展示进行中状态");
  assert.match(admin.body, /submit\.disabled=value/, "提交期间禁用按钮，避免重复创建");
  assert.match(admin.body, /AbortController/, "关闭弹窗时中止未完成的创建请求");
  assert.match(admin.body, /document\.getElementById\('create-project-status'\)/, "关闭弹窗清理状态");
  assert.match(admin.body, /X-AOS-Console/);
  assert.match(admin.body, /aosFlash/);
  assert.match(admin.body, /location\.href='\/panel\?project='/);
  assert.match(admin.body, /aosBindCreateProjectForm/, "表单绑定函数应可重入");
  assert.match(admin.body, /data-aos-bound/, "绑定时应有幂等守卫");
  assert.match(admin.body, /window\.aosOnRefresh/, "自动刷新后应重新绑定表单");
  assert.match(admin.body, /prevHook/, "应链式保留既有 aosOnRefresh");

  const demoDir = path.join(deps.workspaceRoot, "demo");
  await mkdir(demoDir, { recursive: true });
  await deps.store.upsertProject({ rootPath: demoDir, name: "demo" });
  const requested = await handlePanelRequest(new URL("http://x/panel?new=1"), {
    ...deps,
    capabilities: { actions: true, usage: true, mode: "http", role: "admin" }
  });
  assert.match(requested.body, /<dialog class="c-modal" id="new-project"/);
  assert.match(requested.body, /showModal/, "新增项目以模态对话框打开");
  assert.doesNotMatch(requested.body, /<details class="c-details" id="new-project"/);

  const viewer = await handlePanelRequest(new URL("http://x/panel"), {
    ...deps,
    capabilities: { actions: true, usage: true, mode: "http", role: "viewer" }
  });
  assert.doesNotMatch(viewer.body, /新增项目/);

  const noActions = await handlePanelRequest(new URL("http://x/panel"), {
    ...deps,
    capabilities: { actions: false, usage: true, mode: "standalone", role: "admin" }
  });
  assert.match(noActions.body, /新增项目/);
  assert.match(noActions.body, /disabled/, "actions 关闭时提交入口禁用");
});
