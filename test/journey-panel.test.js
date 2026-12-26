import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import ExcelJS from "exceljs";

import { MemoryStore } from "../dist/db/memory.js";
import { deepLinksPath, loadDeepLinks } from "../dist/figma/deep-links.js";
import { loadJourneyPlan, journeyPlanPath } from "../dist/figma/journey.js";
import { handlePanelActionRequest } from "../dist/panel/actions.js";
import { storeWebAsset } from "../dist/web/assets.js";
import {
  inferResetBefore,
  planJourneyFromReport
} from "../dist/workflow/journey-from-report.js";
import { baseConfig, loadTestRuntime, makeTempProject } from "./helpers.js";

function flowsDoc(overrides = {}) {
  return {
    schemaVersion: 3,
    fileKey: "FIGKEY",
    screens: [
      {
        id: "s1",
        name: "Homepage",
        suggestedRoute: "/",
        childNames: [],
        textHints: [{ text: "Home", textClass: "runtime-text" }],
        elements: []
      },
      {
        id: "s2",
        name: "OrderPage",
        suggestedRoute: "/order",
        childNames: [],
        textHints: [{ text: "Order", textClass: "runtime-text" }],
        elements: []
      }
    ],
    edges: [
      {
        from: { id: "s1", name: "Homepage" },
        to: { id: "s2", name: "OrderPage" },
        element: { id: "e1", name: "Go", type: "BUTTON" },
        textHints: [],
        trigger: "ON_CLICK",
        actionType: "navigate",
        provenance: "explicit",
        confidence: "high"
      }
    ],
    entryScreens: ["s1"],
    unresolvedDestinations: [],
    ...overrides
  };
}

function reportFixture() {
  return {
    schemaVersion: 1,
    mode: "preview",
    generatedAt: "2026-12-26T00:00:00.000Z",
    source: {
      excel: "x.xlsx",
      excelSha8: "deadbeef",
      designIndex: "flows.json",
      designIndexKind: "flows",
      screenCount: 2
    },
    summary: {
      rows: 3,
      withWireframe: 3,
      withoutWireframe: 0,
      uniqueScreens: 3,
      screenStatus: { exact: 2, near: 0, ambiguous: 0, unmapped: 1 },
      rowStatus: { matched: 2, review: 1, unmapped: 1, "no-wireframe": 0 },
      structuralCandidates: 0,
      humanMapped: 0,
      llmMapped: 0,
      llmCalls: 0
    },
    rows: [
      {
        rowNumber: 2,
        caseId: "TC_01",
        module: "M",
        section: "Order",
        name: "A",
        status: "matched",
        screens: [
          {
            screen: "Homepage",
            status: "exact",
            design: { id: "s1", name: "Homepage" },
            candidates: [],
            matchedBy: "exact"
          }
        ]
      },
      {
        rowNumber: 3,
        caseId: "TC_02",
        module: "M",
        section: "Order",
        name: "B",
        status: "matched",
        screens: [
          {
            screen: "OrderPage",
            status: "exact",
            design: { id: "s2", name: "OrderPage" },
            candidates: [],
            matchedBy: "exact"
          }
        ]
      },
      {
        rowNumber: 4,
        caseId: "TC_03",
        module: "M",
        section: "Order",
        name: "C",
        status: "review",
        screens: [
          {
            screen: "UnknownPage",
            status: "near",
            design: { id: "s2", name: "OrderPage" },
            candidates: [],
            matchedBy: "llm"
          }
        ]
      }
    ],
    warnings: [],
    delta: { reused: 0, remapped: 0, added: 0, removed: 0 }
  };
}

test("journey-from-report: 仅 matched/exact 行进旅程，review/llm 行进 excluded", () => {
  const result = planJourneyFromReport({
    report: reportFixture(),
    graph: flowsDoc(),
    id: "j1"
  });
  assert.equal(result.feature, "Order");
  assert.equal(result.plan.cases.length, 2);
  assert.deepEqual(
    result.plan.cases.map((entry) => entry.caseRef),
    ["TC_01", "TC_02"]
  );
  assert.equal(result.plan.transitions.length, 2);
  assert.deepEqual(result.excluded, [{ rowNumber: 4, caseId: "TC_03", status: "review" }]);
});

test("journey-from-report: Related TC 依赖排序与 inferResetBefore 提示", () => {
  const result = planJourneyFromReport({
    report: reportFixture(),
    graph: flowsDoc(),
    id: "j2",
    rowMeta: {
      2: { relatedCases: [] },
      3: { relatedCases: ["TC_01"] }
    }
  });
  assert.deepEqual(
    result.plan.cases.map((entry) => entry.caseRef),
    ["TC_01", "TC_02"]
  );

  assert.equal(
    inferResetBefore({ preconditions: "" }, { preconditions: "切换账号后重新登录" }),
    "account-switch"
  );
  assert.equal(
    inferResetBefore(
      { testData: "注册 手机号 13800000001" },
      { testData: "注册 手机号 13800000002" }
    ),
    "data-reset"
  );
  assert.equal(
    inferResetBefore({ testData: "注册 手机号 13800000001" }, { testData: "注册 手机号 13800000001" }),
    null
  );
});

async function setupPanel() {
  const dir = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  const { runtime } = await loadTestRuntime(dir, { store });
  await runtime.store.upsertProject({ rootPath: runtime.project.rootDir, name: "p" });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(path.join(designDir, "flows.json"), JSON.stringify(flowsDoc()));
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Sheet1");
  sheet.addRow([
    "TC",
    "Modules",
    "Section",
    "Test Case",
    "Precondition",
    "Test Data",
    "Related TC",
    "Test Step",
    "Expected Result",
    "Wireframe"
  ]);
  sheet.addRow([
    "TC_01",
    "M",
    "Order",
    "打开首页",
    "正常启动",
    "",
    "",
    "点击【Go】",
    "看到【Home】",
    "Homepage"
  ]);
  sheet.addRow([
    "TC_02",
    "M",
    "Order",
    "进入订单",
    "正常启动",
    "",
    "TC_01",
    "点击【Open】",
    "看到【Order】",
    "OrderPage"
  ]);
  sheet.addRow([
    "TC_03",
    "M",
    "Order",
    "未知页",
    "正常启动",
    "",
    "",
    "点击【X】",
    "看到【X】",
    "UnknownPage"
  ]);
  const asset = await storeWebAsset({
    store,
    rootPath: runtime.project.rootDir,
    kind: "excel",
    filename: "journey.xlsx",
    buffer: Buffer.from(await workbook.xlsx.writeBuffer())
  });
  const renderCalls = [];
  const deps = {
    store,
    env: {},
    runtimeFor: async () => runtime,
    renderFigmaScreens: async (_runtime, fileKey, screenIds) => {
      renderCalls.push({ fileKey, screenIds: [...screenIds] });
      return { imagePaths: new Map(), warnings: [], rendered: 0, skipped: [] };
    }
  };
  const call = (pathname, body) =>
    handlePanelActionRequest(
      {
        method: "POST",
        url: new URL(`http://localhost${pathname}`),
        body
      },
      deps
    );
  return { runtime, store, rootPath: runtime.project.rootDir, asset, deps, call, renderCalls, designDir };
}

test("panel journeys: preview → confirm 门禁、stale、overrides/deepLinks 与按需渲染", async () => {
  const { runtime, rootPath, asset, call, renderCalls, designDir } = await setupPanel();
  const preview = await call("/panel/api/journeys/preview", {
    project: rootPath,
    assetId: asset.id
  });
  assert.equal(preview.status, 200, preview.body);
  const previewBody = JSON.parse(preview.body);
  assert.equal(previewBody.ok, true);
  assert.ok(previewBody.plan.id);
  assert.equal(previewBody.plan.cases.length, 2);
  assert.equal(previewBody.plan.transitions.length, 2);
  assert.equal(previewBody.excluded.length, 1);

  const blocked = await call("/panel/api/journeys/confirm", {
    project: rootPath,
    assetId: asset.id,
    plan: previewBody.plan
  });
  assert.equal(blocked.status, 409, blocked.body);
  const blockedBody = JSON.parse(blocked.body);
  assert.equal(blockedBody.needs, "info");
  assert.equal(blockedBody.category, "journey-unmapped");

  const confirmed = await call("/panel/api/journeys/confirm", {
    project: rootPath,
    assetId: asset.id,
    plan: previewBody.plan,
    allowUnmapped: true,
    overrides: { forceReset: ["TC_02"] },
    deepLinks: { schemaVersion: 1, links: [{ screenId: "s2", url: "demo://order" }] }
  });
  assert.equal(confirmed.status, 200, confirmed.body);
  const confirmedBody = JSON.parse(confirmed.body);
  assert.equal(confirmedBody.ok, true);
  assert.ok(fs.existsSync(journeyPlanPath(runtime.configDirAbs, previewBody.plan.id)));
  assert.ok(loadJourneyPlan(runtime.configDirAbs, previewBody.plan.id) !== null);
  assert.ok(renderCalls.length >= 1);
  assert.equal(renderCalls[0].fileKey, "FIGKEY");
  assert.deepEqual([...renderCalls[0].screenIds].sort(), ["s1", "s2"]);
  assert.ok(fs.existsSync(deepLinksPath(runtime.configDirAbs)));
  assert.equal(loadDeepLinks(runtime.configDirAbs).links.length, 1);
  const overridesFile = path.join(
    designDir,
    "journeys",
    `${previewBody.plan.id}.overrides.json`
  );
  assert.ok(fs.existsSync(overridesFile));
  const saved = loadJourneyPlan(runtime.configDirAbs, previewBody.plan.id);
  const second = saved.transitions[1];
  assert.equal(second.reason, "override-force-reset");

  // 视觉变化不拒绝
  fs.writeFileSync(
    path.join(designDir, "flows.json"),
    JSON.stringify(
      flowsDoc({
        screens: flowsDoc().screens.map((screen) =>
          screen.id === "s1"
            ? { ...screen, textHints: [{ text: "Home v2", textClass: "runtime-text" }] }
            : screen
        )
      })
    )
  );
  const visual = await call("/panel/api/journeys/confirm", {
    project: rootPath,
    assetId: asset.id,
    plan: previewBody.plan,
    allowUnmapped: true
  });
  assert.equal(visual.status, 200, visual.body);

  // 结构变化拒绝
  const structural = flowsDoc();
  structural.screens.push({
    id: "s3",
    name: "ExtraPage",
    suggestedRoute: "/extra",
    childNames: [],
    textHints: [],
    elements: []
  });
  fs.writeFileSync(path.join(designDir, "flows.json"), JSON.stringify(structural));
  const stale = await call("/panel/api/journeys/confirm", {
    project: rootPath,
    assetId: asset.id,
    plan: previewBody.plan,
    allowUnmapped: true
  });
  assert.equal(stale.status, 409, stale.body);
  assert.match(JSON.parse(stale.body).error, /结构|stale|过期/);
});

test("panel journeys: designOverrides 人工确认未匹配行后可进旅程（无需 allowUnmapped）", async () => {
  const { runtime, rootPath, asset, call } = await setupPanel();
  const preview = await call("/panel/api/journeys/preview", {
    project: rootPath,
    assetId: asset.id
  });
  assert.equal(preview.status, 200, preview.body);
  const previewBody = JSON.parse(preview.body);
  const confirmed = await call("/panel/api/journeys/confirm", {
    project: rootPath,
    assetId: asset.id,
    plan: previewBody.plan,
    designOverrides: [{ rowNumber: 4, screenId: "s2" }]
  });
  assert.equal(confirmed.status, 200, confirmed.body);
  const body = JSON.parse(confirmed.body);
  assert.equal(body.summary.cases, 3);
  assert.equal(body.summary.excluded, 0);
  const saved = loadJourneyPlan(runtime.configDirAbs, previewBody.plan.id);
  assert.equal(saved.cases.length, 3);
  assert.ok(saved.cases.some((entry) => entry.caseRef === "TC_03"));
});
