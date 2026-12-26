import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { autoCheckUi } from "../dist/ui/auto-check.js";
import { summarizeUi, summarizeUiCoverage } from "../dist/ui/verification.js";
import { baseConfig, loadTestRuntime, makeTempProject } from "./helpers.js";

function writeDesign(dir) {
  const design = path.join(dir, ".artemis", "design");
  fs.mkdirSync(path.join(design, "pen", "screens"), { recursive: true });
  fs.writeFileSync(
    path.join(design, "ui-contract.json"),
    JSON.stringify({ schemaVersion: 1, screens: [] }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(design, "flows.json"),
    JSON.stringify({
      schemaVersion: 3,
      screens: [
        { id: "s1", name: "首頁", suggestedRoute: "/", childNames: [], textHints: [{ text: "首頁", textClass: "runtime-text" }] }
      ],
      edges: [],
      entryScreens: ["s1"],
      unresolvedDestinations: []
    }),
    "utf-8"
  );
  fs.writeFileSync(path.join(design, "pen", "screens", "s1.pen"), "{}", "utf-8");
}

function writeTrace(runtime, traceId) {
  const dir = runtime.traceDir(traceId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "run.json"),
    JSON.stringify({
      trace_id: traceId,
      status: "completed",
      steps: [{ step: 3, screen: "STBTW 首頁 鄰近門市 行動預點" }]
    }),
    "utf-8"
  );
}

function fakeDiff(bySeverity = { minor: 1 }) {
  return async () => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: true,
          summary: { regions: 1, bySeverity },
          unit: { device: { sourceFormat: "png", lossless: true } },
          saved: { dir: "/tmp/ui-report" }
        })
      }
    ]
  });
}

test("ui auto-check: matched visited screen with PNG source passes", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeDesign(dir);
  const { runtime } = await loadTestRuntime(dir);
  writeTrace(runtime, "ios-t1");
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-t1", screens: ["首頁"], deviceSerial: null, maxScreens: 3 },
    { designDeviceDiff: fakeDiff() }
  );
  assert.equal(ui.status, "passed");
  assert.equal(ui.sourceFormat, "png");
  assert.equal(ui.lossless, true);
  assert.equal(ui.regions, 1);
  assert.deepEqual(ui.evidence, ["/tmp/ui-report"]);
  assert.deepEqual(ui.coverage, {
    requested: 1,
    matched: 1,
    compared: 1,
    skipped: 0,
    unmatched: 0,
    comparedScreens: [{ id: "s1", name: "首頁" }],
    skippedScreens: [],
    unmatchedScreens: []
  });
  const coverage = summarizeUiCoverage(
    [{ ui }],
    [
      { id: "s1", name: "首頁" },
      { id: "s2", name: "其他" }
    ]
  );
  assert.deepEqual(coverage, {
    cases: 1,
    requested: 1,
    matched: 1,
    compared: 1,
    skipped: 0,
    unmatched: 0,
    comparedScreens: [{ id: "s1", name: "首頁" }],
    skippedScreens: [],
    unmatchedScreens: [],
    contractScreens: 2,
    contractStates: 0,
    contractNotCompared: [{ id: "s2", name: "其他" }],
    contractNotComparedScreens: [{ id: "s2", name: "其他" }],
    contractNotComparedStates: []
  });
  assert.equal(
    summarizeUiCoverage([{ ui: { status: "unverified" } }]),
    null,
    "未跑 UI diff 时不伪造覆盖率"
  );
});

test("ui coverage: states counted separately from main screens", () => {
  const ui = {
    status: "unverified",
    coverage: {
      requested: 1,
      matched: 1,
      compared: 1,
      skipped: 0,
      unmatched: 0,
      comparedScreens: [{ id: "s1", name: "首頁" }],
      skippedScreens: [],
      unmatchedScreens: []
    }
  };
  const coverage = summarizeUiCoverage(
    [{ ui }],
    [
      { id: "s1", name: "首頁", presentation: "screen" },
      { id: "st1", name: "首頁-下滑", presentation: "state", parentScreenId: "s1" }
    ]
  );
  assert.equal(coverage.contractScreens, 1);
  assert.equal(coverage.contractStates, 1);
  assert.deepEqual(coverage.contractNotCompared, [
    { id: "st1", name: "首頁-下滑", presentation: "state", parentScreenId: "s1" }
  ]);
  assert.deepEqual(coverage.contractNotComparedScreens, []);
  assert.deepEqual(coverage.contractNotComparedStates, [
    { id: "st1", name: "首頁-下滑", presentation: "state", parentScreenId: "s1" }
  ]);
});

test("ui auto-check: text weight styles are report-only aggregate", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeDesign(dir);
  const { runtime } = await loadTestRuntime(dir);
  writeTrace(runtime, "ios-t-text");
  const fake = async () => ({
    content: [
      {
        type: "text",
        text: JSON.stringify({
          ok: true,
          summary: { regions: 0, bySeverity: {} },
          unit: { device: { sourceFormat: "png", lossless: true } },
          detail: {
            textStyles: {
              scope: "contract",
              screenId: "s1",
              textsTotal: 3,
              checked: 2,
              lighter: 0,
              similar: 1,
              heavier: 1,
              highConfidenceHeavier: 1,
              unverified: 1,
              byReason: { "no-geometry": 1 }
            }
          }
        })
      }
    ]
  });
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-t-text", screens: ["首頁"], deviceSerial: null, maxScreens: 3 },
    { designDeviceDiff: fake }
  );
  assert.equal(ui.status, "passed");
  assert.deepEqual(ui.textStyles, {
    textsTotal: 3,
    checked: 2,
    lighter: 0,
    similar: 1,
    heavier: 1,
    highConfidenceHeavier: 1,
    unverified: 1,
    byReason: { "no-geometry": 1 }
  });
  assert.deepEqual(summarizeUi([{ ui }]).textStyles, ui.textStyles);
});

test("ui auto-check: blocker difference fails UI", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeDesign(dir);
  const { runtime } = await loadTestRuntime(dir);
  writeTrace(runtime, "ios-t2");
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-t2", screens: ["首頁"], deviceSerial: null, maxScreens: 3 },
    { designDeviceDiff: fakeDiff({ blocker: 1 }) }
  );
  assert.equal(ui.status, "failed");
  assert.equal(ui.reason, "auto-diff");
});

test("ui auto-check: screen without per-screen .pen stays unverified", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const design = path.join(dir, ".artemis", "design");
  fs.mkdirSync(design, { recursive: true });
  fs.writeFileSync(path.join(design, "ui-contract.json"), "{}", "utf-8");
  fs.writeFileSync(
    path.join(design, "flows.json"),
    JSON.stringify({
      schemaVersion: 3,
      screens: [{ id: "s1", name: "首頁", suggestedRoute: "/", childNames: [], textHints: [] }],
      edges: [],
      entryScreens: ["s1"],
      unresolvedDestinations: []
    }),
    "utf-8"
  );
  const { runtime } = await loadTestRuntime(dir);
  writeTrace(runtime, "ios-t3");
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-t3", screens: ["首頁"], deviceSerial: null, maxScreens: 3 },
    { designDeviceDiff: fakeDiff() }
  );
  assert.equal(ui.status, "unverified");
  assert.equal(ui.reason, "no-comparable-screen");
  assert.deepEqual(ui.coverage, {
    requested: 1,
    matched: 1,
    compared: 0,
    skipped: 1,
    unmatched: 0,
    comparedScreens: [],
    skippedScreens: [{ id: "s1", name: "首頁" }],
    unmatchedScreens: []
  });
});

test("ui auto-check: 步骤截图已是 PNG 但缺 lossless 标记仍按无损比对", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeDesign(dir);
  const { runtime } = await loadTestRuntime(dir);
  writeTrace(runtime, "ios-t-png-flag");
  const fake = fakeDiff({ blocker: 1 });
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-t-png-flag", screens: ["首頁"], deviceSerial: null, maxScreens: 3 },
    {
      designDeviceDiff: async () => {
        const result = await fake();
        const payload = JSON.parse(result.content[0].text);
        payload.unit = { device: { sourceFormat: "png", lossless: false } };
        return { ...result, content: [{ type: "text", text: JSON.stringify(payload) }] };
      }
    }
  );
  assert.equal(ui.status, "failed");
  assert.equal(ui.reason, "auto-diff");
  assert.equal(ui.lossless, true);
});

test("ui auto-check: 屏名只在 thought 中出现时仍匹配到正确步骤", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const design = path.join(dir, ".artemis", "design");
  fs.mkdirSync(path.join(design, "pen", "screens"), { recursive: true });
  fs.writeFileSync(
    path.join(design, "ui-contract.json"),
    JSON.stringify({ schemaVersion: 1, screens: [] }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(design, "flows.json"),
    JSON.stringify({
      schemaVersion: 3,
      screens: [
        {
          id: "s1",
          name: "選擇取餐時間",
          suggestedRoute: "/",
          childNames: [],
          textHints: [{ text: "到店自取", textClass: "runtime-text" }]
        }
      ],
      edges: [],
      entryScreens: ["s1"],
      unresolvedDestinations: []
    }),
    "utf-8"
  );
  fs.writeFileSync(path.join(design, "pen", "screens", "s1.pen"), "{}", "utf-8");
  const { runtime } = await loadTestRuntime(dir);
  const traceDir = runtime.traceDir("ios-t-thought");
  fs.mkdirSync(traceDir, { recursive: true });
  fs.writeFileSync(
    path.join(traceDir, "run.json"),
    JSON.stringify({
      trace_id: "ios-t-thought",
      status: "completed",
      steps: [
        { step: 1, screen: "到店自取 內用點餐", thought: "「選擇取餐時間」彈層已開啟" },
        { step: 2, screen: "到店自取 店外取餐", thought: "切換到店外取餐分頁" }
      ]
    }),
    "utf-8"
  );
  const seenSteps = [];
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-t-thought", screens: ["選擇取餐時間"], deviceSerial: null, maxScreens: 3 },
    {
      designDeviceDiff: async (_runtime, args) => {
        seenSteps.push(args.device.stepNumber);
        return fakeDiff({ minor: 1 })();
      }
    }
  );
  assert.deepEqual(seenSteps, [1]);
  assert.equal(ui.status, "passed");
});

test("ui auto-check: 弹层/瞬时屏 post 差异大时回看 pre 取更优", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const design = path.join(dir, ".artemis", "design");
  fs.mkdirSync(path.join(design, "pen", "screens"), { recursive: true });
  fs.writeFileSync(path.join(design, "ui-contract.json"), "{}", "utf-8");
  fs.writeFileSync(
    path.join(design, "flows.json"),
    JSON.stringify({
      schemaVersion: 3,
      screens: [
        { id: "s1", name: "選擇取餐時間", suggestedRoute: "/", childNames: [], textHints: [] }
      ],
      edges: [],
      entryScreens: ["s1"],
      unresolvedDestinations: []
    }),
    "utf-8"
  );
  fs.writeFileSync(path.join(design, "pen", "screens", "s1.pen"), "{}", "utf-8");
  const { runtime } = await loadTestRuntime(dir);
  const traceDir = runtime.traceDir("ios-t-pre");
  fs.mkdirSync(traceDir, { recursive: true });
  fs.writeFileSync(
    path.join(traceDir, "run.json"),
    JSON.stringify({
      trace_id: "ios-t-pre",
      status: "completed",
      steps: [{ step: 1, screen: "到店自取 內用點餐", thought: "「選擇取餐時間」彈層已開啟，點選即時" }]
    }),
    "utf-8"
  );
  const images = [];
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-t-pre", screens: ["選擇取餐時間"], deviceSerial: null, maxScreens: 3 },
    {
      designDeviceDiff: async (_runtime, args) => {
        images.push(args.device.image);
        const bySeverity = args.device.image === "post" ? { blocker: 1 } : { minor: 1 };
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                ok: true,
                summary: { regions: 1, bySeverity },
                unit: { device: { sourceFormat: "png", lossless: true } },
                saved: { dir: `/tmp/ui-report-${args.device.image}` }
              })
            }
          ]
        };
      }
    }
  );
  assert.deepEqual(images, ["post", "pre"]);
  assert.equal(ui.status, "passed");
  assert.deepEqual(ui.evidence, ["/tmp/ui-report-pre"]);
});

function writeFigmaDesign(dir, { hints = ["首頁", "鄰近門市"], fileKey = "fileKEY", screenId = "s1", name = "首頁" } = {}) {
  const design = path.join(dir, ".artemis", "design");
  fs.mkdirSync(path.join(design, "screens", `figma-${fileKey}`), { recursive: true });
  fs.writeFileSync(path.join(design, "ui-contract.json"), JSON.stringify({ schemaVersion: 1, screens: [] }), "utf-8");
  fs.writeFileSync(
    path.join(design, "flows.json"),
    JSON.stringify({
      schemaVersion: 3,
      fileKey,
      screens: [
        {
          id: screenId,
          name,
          suggestedRoute: "/",
          childNames: [],
          textHints: hints.map((text) => ({ text, textClass: "runtime-text" }))
        }
      ],
      edges: [],
      entryScreens: [screenId],
      unresolvedDestinations: []
    }),
    "utf-8"
  );
  fs.writeFileSync(
    path.join(design, "screens", `figma-${fileKey}`, `${screenId}.png`),
    Buffer.from([0x89, 0x50, 0x4e, 0x47])
  );
}

function writeTraceText(runtime, traceId, screenText) {
  const dir = runtime.traceDir(traceId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "run.json"),
    JSON.stringify({ trace_id: traceId, status: "completed", steps: [{ step: 1, screen: screenText }] }),
    "utf-8"
  );
}

test("ui auto-check: Figma 屏结构一致即 passed，不调用像素 diff", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeFigmaDesign(dir);
  const { runtime } = await loadTestRuntime(dir);
  writeTrace(runtime, "ios-figma");
  let pixelCalls = 0;
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-figma", screens: ["首頁"], maxScreens: 3 },
    {
      designDeviceDiff: async () => {
        pixelCalls += 1;
        throw new Error("不应调用像素 diff");
      }
    }
  );
  assert.equal(ui.status, "passed");
  assert.equal(pixelCalls, 0);
});

test("ui auto-check: Figma 结构缺失 → failed", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeFigmaDesign(dir);
  const { runtime } = await loadTestRuntime(dir);
  writeTraceText(runtime, "ios-figma-fail", "首頁 只有部分");
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-figma-fail", screens: ["首頁"], maxScreens: 3 },
    { designDeviceDiff: async () => { throw new Error("不应调用像素 diff"); } }
  );
  assert.equal(ui.status, "failed");
});

test("ui auto-check: Figma 未校准 inconclusive → unverified 且不调像素 diff", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeFigmaDesign(dir, { hints: ["不存在的文案"] });
  const { runtime } = await loadTestRuntime(dir);
  writeTraceText(runtime, "ios-figma-inconclusive", "首頁");
  let pixelCalls = 0;
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-figma-inconclusive", screens: ["首頁"], maxScreens: 3 },
    {
      designDeviceDiff: async () => {
        pixelCalls += 1;
        return fakeDiff({ minor: 1 })();
      }
    }
  );
  assert.equal(ui.status, "unverified");
  assert.equal(pixelCalls, 0);
});

test("ui auto-check: 校准门禁开启时 inconclusive 才允许像素 diff 且带 alignment", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeFigmaDesign(dir, { hints: ["不存在的文案"] });
  const design = path.join(dir, ".artemis", "design");
  fs.writeFileSync(
    path.join(design, "ui-calibration.json"),
    JSON.stringify({
      schemaVersion: 1,
      figmaPixelGate: "gate",
      alignment: { insets: { top: 44 }, ignoreRegions: [] }
    }),
    "utf-8"
  );
  const { runtime } = await loadTestRuntime(dir);
  writeTraceText(runtime, "ios-figma-gate", "首頁");
  const calls = [];
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-figma-gate", screens: ["首頁"], maxScreens: 3 },
    {
      designDeviceDiff: async (_runtime, args) => {
        calls.push(args);
        return fakeDiff({ minor: 1 })();
      }
    }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].design.source, "image");
  assert.equal(path.basename(calls[0].design.imagePath), "s1.png");
  assert.equal(calls[0].alignment.insets.top, 44);
  assert.equal(ui.status, "passed");
});

test("ui auto-check: native 产物文本作为结构比对来源", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeFigmaDesign(dir, { hints: ["首頁", "鄰近門市"] });
  const { runtime } = await loadTestRuntime(dir);
  const traceDir = runtime.traceDir("ios-figma-native");
  fs.mkdirSync(traceDir, { recursive: true });
  fs.writeFileSync(
    path.join(traceDir, "native-ios.json"),
    JSON.stringify({ steps: [{ index: 0, actual: { texts: ["首頁", "鄰近門市"] } }] }),
    "utf-8"
  );
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-figma-native", screens: ["首頁"], maxScreens: 3 },
    { designDeviceDiff: async () => { throw new Error("不应调用像素 diff"); } }
  );
  assert.equal(ui.status, "passed");
});

test("ui auto-check: 有损 JPEG 源即使像素差异大也只标 unverified/lossy-source", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  writeDesign(dir);
  const { runtime } = await loadTestRuntime(dir);
  writeTrace(runtime, "ios-lossy");
  const ui = await autoCheckUi(
    runtime,
    { traceId: "ios-lossy", screens: ["首頁"], deviceSerial: null, maxScreens: 3 },
    {
      designDeviceDiff: async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              summary: { regions: 1, bySeverity: { blocker: 1 } },
              unit: { device: { sourceFormat: "jpeg", lossless: false } },
              saved: { dir: "/tmp/ui-lossy" }
            })
          }
        ]
      })
    }
  );
  assert.equal(ui.status, "unverified");
  assert.equal(ui.reason, "lossy-source");
});
