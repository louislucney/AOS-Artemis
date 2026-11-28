import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import { handlePanelRequest } from "../dist/panel/web.js";

const NOW = Date.parse("2026-10-29T00:00:00.000Z");
const SEEN = new Date(NOW - 5_000).toISOString();

function tools(overrides = {}) {
  return {
    adb: false,
    idb: false,
    simctl: false,
    ideviceId: false,
    appium: false,
    maestro: false,
    devicectl: false,
    ...overrides
  };
}

function device(serial, model, osVersion, state = "device") {
  return {
    serial,
    name: model,
    model,
    osVersion,
    platform: "android",
    kind: "device",
    state
  };
}

async function setup(t) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "aos-web-devices-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const rootPath = path.join(workspace, "acme");
  await mkdir(rootPath, { recursive: true });
  const store = new MemoryStore();
  const project = await store.upsertProject({ rootPath, name: "acme" });
  await store.createWebProject({
    rootPath,
    name: "acme",
    normalizedName: "acme",
    platforms: ["android"],
    projectId: project.id
  });
  await store.upsertRunner({
    rootPath,
    name: "runner-a",
    hostname: "host-a.local",
    platforms: ["android"],
    devices: [
      device("emulator-5554", "Pixel 7", "14"),
      device("emulator-5556", "Pixel 8", "15")
    ],
    tools: tools({ adb: true }),
    hostId: "host-a",
    version: "0.1.0",
    instanceId: "inst-a",
    lastSeenAt: SEEN
  });
  const runnerB = await store.upsertRunner({
    rootPath,
    name: "runner-b",
    hostname: "host-b.local",
    platforms: ["android"],
    devices: [device("R58M12345", "Galaxy S23", "15")],
    tools: tools({ adb: true }),
    hostId: "host-b",
    version: "0.1.0",
    instanceId: "inst-b",
    lastSeenAt: new Date(NOW - 10 * 60_000).toISOString()
  });
  await store.markRunnerStopped({
    rootPath,
    runnerId: runnerB.id,
    instanceId: "inst-b",
    at: new Date(NOW - 10 * 60_000).toISOString()
  });
  const task = await store.createRegressionTask({
    rootPath,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: "host-a",
    deviceSerial: "emulator-5556"
  });
  await store.updateRegressionTask(rootPath, task.id, { status: "running" });
  await store.acquireDeviceLeases({
    hostId: "host-a",
    taskId: task.id,
    projectId: project.id,
    serials: ["emulator-5556"],
    ttlMs: 120_000,
    at: new Date(NOW).toISOString()
  });
  return { store, rootPath, task, workspace };
}

function depsFor(store, workspace) {
  return { store, env: {}, workspaceRoot: workspace, buildStale: false, now: () => NOW };
}

async function page(store, workspace, query = "") {
  const response = await handlePanelRequest(
    new URL(`http://x/panel?section=devices${query}`),
    depsFor(store, workspace)
  );
  assert.equal(response.status, 200);
  return response.body;
}

test("devices page: lists idle, busy and offline devices", async (t) => {
  const { store, task, workspace } = await setup(t);
  const html = await page(store, workspace);
  assert.match(html, /<h1>设备<\/h1>/);
  assert.match(html, /c-device-layout/);
  assert.match(html, /c-filterbar/);
  assert.match(html, /下载执行机/);
  assert.match(html, /aria-label="执行机安装包下载"/);
  assert.match(html, /class="c-download-option"/);
  assert.match(html, /class="c-download-copy"/);
  assert.match(html, /<strong>Windows 离线版<\/strong>/);
  assert.doesNotMatch(html, /href="\/panel\/runner-toolchain"/);
  assert.doesNotMatch(html, /iOS 设备/);
  assert.doesNotMatch(html, /Remote XPC/);
  assert.doesNotMatch(html, /role=mcp-runner&amp;platform=win32&amp;arch=x64"/, "Windows 不再提供在线包");
  assert.match(html, /role=mcp-runner&amp;platform=win32&amp;arch=x64&amp;variant=offline/, "Windows 只保留离线包");
  assert.doesNotMatch(html, /role=adb-host&amp;platform=win32/, "Windows 不再提供 adb-host");
  assert.match(html, /role=mcp-runner&amp;platform=darwin&amp;arch=arm64"/, "macOS MCP runner 下载");
  assert.match(html, /role=mcp-runner&amp;platform=darwin&amp;arch=arm64&amp;variant=offline/, "macOS 离线 runner 下载");
  assert.doesNotMatch(html, /role=adb-host&amp;platform=darwin/, "macOS 不再单列 adb-host");
  assert.match(html, /包含 adb|含 adb/, "说明 macOS MCP runner 包内含 adb");
  assert.match(html, /MCP runner/);
  assert.match(html, /Windows 只提供离线包/, "下载提示");
  assert.match(html, /href="\/panel\?section=devices"/);
  assert.match(html, /emulator-5554/);
  assert.match(html, /emulator-5556/);
  assert.match(html, /R58M12345/);
  assert.match(html, /Pixel 7/);
  assert.match(html, /Galaxy S23/);
  assert.match(html, /空闲/);
  assert.match(html, /占用/);
  assert.match(html, /离线/);
  assert.match(html, /<time datetime=/);
  assert.doesNotMatch(html, /&lt;time/);
  assert.match(html, new RegExp(task.id));
  assert.doesNotMatch(html, /AOS_RUNNER_JOB_TOKEN=/);
});

test("devices page: idle/platform filters only hide non-matching rows", async (t) => {
  const { store, workspace } = await setup(t);
  const idle = await page(store, workspace, "&state=idle");
  assert.match(idle, /emulator-5554/);
  assert.doesNotMatch(idle, /emulator-5556/);
  assert.doesNotMatch(idle, /R58M12345/);

  const ios = await page(store, workspace, "&platform=ios");
  assert.match(ios, /当前筛选下没有设备/);
});

test("devices page: 指定项目时保留项目导航；离线执行机不再显示「去下发」", async (t) => {
  const { store, rootPath, workspace } = await setup(t);
  const html = await page(store, workspace, `&project=${encodeURIComponent(rootPath)}`);
  assert.match(html, /当前项目：/);
  assert.match(html, /section=tasks#tasks/, "项目级导航保留");
  assert.match(html, /section=create/, "新建测试导航保留");
  assert.doesNotMatch(html, /进入任一项目后显示项目级版块/);
  assert.match(html, /执行机离线/);
  assert.match(html, /href="\/panel\?section=devices#runner-download"/);
  assert.equal(
    (html.match(/>去下发</g) ?? []).length,
    2,
    "仅在线设备显示去下发（idle + busy），离线的 R58M12345 不显示"
  );
});

test("devices page: pending suite task without a lease does not mark the device busy", async (t) => {
  const { store, rootPath, workspace } = await setup(t);
  await store.createRegressionTask({
    rootPath,
    refs: [],
    platforms: ["android"],
    baseline: "latest",
    targetHostId: "host-a",
    deviceSerial: "emulator-5554"
  });
  const response = await handlePanelRequest(
    new URL("http://x/panel.json?section=devices"),
    depsFor(store, workspace)
  );
  const body = JSON.parse(response.body);
  const idle = body.devices.find((entry) => entry.serial === "emulator-5554");
  assert.equal(idle.state, "idle");
  assert.equal(idle.jobTaskId, null);
  assert.equal(body.counts.idle, 1);
  assert.equal(body.counts.busy, 1);
});

test("devices page: json exposes counts and device state without secrets", async (t) => {
  const { store, workspace } = await setup(t);
  const response = await handlePanelRequest(
    new URL("http://x/panel.json?section=devices"),
    depsFor(store, workspace)
  );
  assert.equal(response.status, 200);
  const body = JSON.parse(response.body);
  assert.equal(body.view, "devices");
  assert.equal(body.counts.total, 3);
  assert.equal(body.counts.idle, 1);
  assert.equal(body.counts.busy, 1);
  assert.equal(body.counts.offline, 1);
  assert.equal(body.devices.find((entry) => entry.serial === "emulator-5556").jobTaskId.length > 0, true);
  assert.equal(JSON.stringify(body).includes("AOS_RUNNER_JOB_TOKEN"), false);
});


test("devices page: 空状态使用宽布局与 adb 接入说明", async (t) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "aos-web-devices-empty-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const store = new MemoryStore();
  const html = await page(store, workspace);
  assert.match(html, /c-device-empty/);
  assert.match(html, /还没有设备宿主/);
  assert.match(html, /<details class="c-device-help">/);
  assert.match(html, /<summary class="c-button">查看接入说明<\/summary>/);
  assert.doesNotMatch(html, /href="\/panel\?section=runners">查看接入说明/);
  assert.match(html, /ADB_SERVER_SOCKET/);
  assert.match(html, /platform-tools/);
  assert.doesNotMatch(html, /AOS_RUNNER_JOB_TOKEN/);
});

test("devices page: suite runner devices appear", async (t) => {
  const { store, rootPath, workspace } = await setup(t);
  await store.upsertRunner({
    rootPath,
    name: "win-runner-01",
    hostname: "CN2368578W1",
    platforms: ["android"],
    devices: [device("10CF6609P900059", "V2453A", "16")],
    tools: tools({ adb: true }),
    hostId: "win-runner-01",
    instanceId: "inst-win",
    lastSeenAt: SEEN
  });
  const html = await page(store, workspace);
  assert.match(html, /win-runner-01/);
  assert.match(html, /CN2368578W1/);
  assert.match(html, /10CF6609P900059/);
});

test("devices page: duplicate serial prefers the newer online suite runner", async (t) => {
  const { store, rootPath, workspace } = await setup(t);
  const hostA = (await store.listRunners(rootPath)).find((runner) => runner.hostId === "host-a");
  assert.ok(hostA);
  await store.markRunnerStopped({
    rootPath,
    runnerId: hostA.id,
    instanceId: "inst-a",
    at: new Date(NOW - 60_000).toISOString()
  });
  await store.upsertRunner({
    rootPath,
    name: "win-runner-01",
    hostname: "CN2368578W1",
    platforms: ["android"],
    devices: [device("emulator-5554", "Pixel 7", "14")],
    tools: tools({ adb: true }),
    hostId: "win-runner-01",
    instanceId: "inst-win",
    lastSeenAt: new Date(NOW - 1_000).toISOString()
  });
  const html = await page(store, workspace);
  const index = html.indexOf("emulator-5554");
  assert.ok(index >= 0);
  const segment = html.slice(Math.max(0, index - 600), index + 200);
  assert.match(segment, /win-runner-01/);
  assert.doesNotMatch(segment, /host-a/);
  assert.match(html, /emulator-5556/);
});

test("devices page: 同主机在线 runner 不因注册在其它项目而隐藏", async (t) => {
  const { store, rootPath, workspace } = await setup(t);
  const otherRoot = path.join(workspace, "other");
  await mkdir(otherRoot, { recursive: true });
  await store.upsertProject({ rootPath: otherRoot, name: "other" });
  await store.upsertRunner({
    rootPath: otherRoot,
    name: "runner-b",
    hostname: "host-b.local",
    platforms: ["android"],
    devices: [
      device("R58M12345", "Galaxy S23", "15"),
      device("OTHER-ONLY", "Other", "15")
    ],
    tools: tools({ adb: true }),
    hostId: "host-b",
    instanceId: "inst-other",
    lastSeenAt: SEEN
  });

  const html = await page(store, workspace, `&project=${encodeURIComponent(rootPath)}`);
  assert.match(html, /当前项目：/);
  assert.match(html, /OTHER-ONLY/, "同主机 runner 的设备仍可见");
  const index = html.indexOf("R58M12345");
  assert.ok(index >= 0);
  const rowStart = html.lastIndexOf("<tr>", index);
  const rowEnd = html.indexOf("</tr>", index);
  const segment = html.slice(rowStart === -1 ? 0 : rowStart, rowEnd === -1 ? html.length : rowEnd);
  assert.match(segment, /空闲/, "同主机在线 runner 覆盖同 serial 的旧记录");
  assert.match(segment, /去下发/);
});

test("devices page: global view asks to pick a project and switcher keeps devices section", async (t) => {
  const { store, workspace } = await setup(t);
  const html = await page(store, workspace);
  assert.match(html, /当前为全局设备视图/, "全局视图显式说明");
  assert.match(html, /选择项目/, "操作列不再只剩破折号");
  assert.match(html, /project=[^"&]+&amp;section=devices/, "切换项目后留在设备页");
});

test("devices page: offline device cannot dispatch", async (t) => {
  const { store, rootPath, workspace } = await setup(t);
  const html = await page(store, workspace, `&project=${encodeURIComponent(rootPath)}`);
  const index = html.indexOf("R58M12345");
  assert.ok(index >= 0);
  const rowStart = html.lastIndexOf("<tr>", index);
  const rowEnd = html.indexOf("</tr>", index);
  const segment = html.slice(rowStart === -1 ? 0 : rowStart, rowEnd === -1 ? html.length : rowEnd);
  assert.match(segment, /执行机离线/, "离线设备明确标注");
  assert.doesNotMatch(segment, /去下发/, "离线设备不显示去下发");
  assert.doesNotMatch(segment, /section=create&amp;type=suite/, "离线设备不渲染下发链接");
  assert.match(segment, /#runner-download/, "给出接入执行机入口");
});

test("devices page: preserves project context and offers dispatch action", async (t) => {
  const { store, rootPath, workspace } = await setup(t);
  const query = `&project=${encodeURIComponent(rootPath)}`;
  const html = await page(store, workspace, query);
  assert.match(html, /当前项目：/);
  assert.match(html, /去下发/);
  assert.match(html, /section=create&amp;type=suite/);
  assert.doesNotMatch(html, /&amp;amp;section=create/, "去下发链接只转义一次");
  assert.match(html, /project=/);
  assert.match(html, /host-a/);
});
