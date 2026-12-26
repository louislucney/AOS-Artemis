# Continuous Journey Testing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 网页下发的 Excel + Figma/pen 自动识别为设计屏要素与依赖顺序，编排成连续旅程计划；真机上优先用 deep link/免复位续跑顺流程一次执行，续跑失败自动独立复跑防假失败，途中做结构优先 UI 核验与每用例 Crash 核验，最后闭环回写报告与 Excel。

**Architecture:** 在现有 Excel enrich、`autoCheckUi`、`suite-runner`/`case-runner`、`crash` 与网页面板之上加薄层：① 无 `Wireframe` 行结构拓扑匹配 + 准确率验收 + LLM 永不自动 matched；② Figma UI 结构对比优先、像素对比经校准才参与判定；③ `JourneyPlan` v2（`stay/deep-link/walk/reset`、`Related TC` 依赖排序、安全 walk、结构/视觉双指纹）；④ 执行层按执行器分层（native 可 walk；proxy 只 stay/deep-link/reset 并注入上下文）、续跑失败自动独立复跑、计划外复位后本段降级逐条复位；⑤ Crash 自动按用例扫描、区分 App 崩溃/进程被杀/无日志消失、连续启动崩溃熔断；⑥ 网页旅程预览/确认、deep-link 配置、跨机 bundle、报告/Excel 回写。旧无 `journey` 路径完全不变。

**Tech Stack:** TypeScript ESM（NodeNext，相对导入带 `.js`）、Node 内置 `node --test`、`exceljs`、现有 `pg-mem`/假子进程/假设备夹具。测试跑 `dist/`，改后先 `npm run build`。

**Spec:** `docs/superpowers/specs/2026-12-26-continuous-journey-testing-design.md`

## Global Constraints

- Node ≥ 20；TypeScript ESM + strict；`src/` 内相对导入带 `.js` 后缀。
- 测试不依赖真实 PG / 真机 / 外网；SQL 用 `pg-mem`，Artemis 用假子进程，Figma 不打网。
- 单文件测试：`npm run test:file -- test/<file>.test.js`（先构建）；全量 `npm test`；lint `npm run lint`；类型 `npm run test:types`。
- 完成后 `npm run build && npm test && npm run lint` 全绿；同步更新 `DESIGN.md`（用法变更同步 `README.md`）。
- 文案中文、标识符英文；默认不写复述代码注释。
- 不覆盖 Excel 人工已填列；不伪造未核验结果；缺数据显式 `unverified`/`unmapped`/`inconclusive`。
- **工作区有既有未提交改动**：每次提交只 `git add` 本任务文件，禁止 `git add -A`。
- Excel 行业务步骤沿用现有路径（proxy 或已有 `actions` 的 native）；不新造完整 Excel→actions 编译通道。
- 不传 `journey` 的旧调用方行为完全不变。

## Review Focus

1. **续跑状态污染/假失败**：经 stay/deep-link/walk 进入的用例失败时，必须自动复位独立复跑并以独立结果为准；独立通过标「疑似状态依赖」不写 FAIL；计划外复位后余下用例逐条复位（Task 11 测试钉住）。
2. **proxy 行不允许确定性 walk；deep-link 未核验不得算到达**：proxy 行走 walk 必须回退 reset；deep-link 失败/未核验回退 reset（Task 11）。
3. **walk 安全**：inferred/legacy 边只允许 back 不可 tap；不可逆操作（提交/删除/支付/登出）禁止自动 walk；超过步数阈值直接 reset（Task 9）。
4. **指纹分级与 Related TC**：仅视觉变化不得阻塞派发；结构变化必须拒绝；`Related TC` 依赖排序生效，环/缺失引用记 warning 回退原序（Task 9/12/13）。
5. **UI 噪声与 Crash 分类**：未校准/低置信的 Figma 像素对比不得判失败；LMK/Jetsam/无日志进程消失不得当 App 崩溃；连续 3 次启动崩溃中止段且余下用例 `blocked` 非 failed（Task 4/6/11）。
6. **准确率**：结构匹配与屏幕观察必须用人工标注样本验证 `matched` 准确率 ≥95%、屏幕误认率 ≤2%，LLM 映射永不自动进入旅程（Task 1/9/10）。

---

## Phase 1 — Excel 识别与网页预检

### Task 1: 结构拓扑匹配 + 准确率/LLM 锁定/冲突 warning

**Files:**
- Modify: `src/workflow/design-enrich.ts`
- Test: `test/design-enrich.test.js`

**Interfaces:**
- Consumes: 现有 `normalizeName`、`matchScreen`、`parseScreenIndex`、`loadDesignIndex`、`designAssistedImport`。
- Produces:
  - `export function extractStepTargets(text: string): string[]`
  - `export function matchStructuralRow(input: { name: string; steps: string; expected: string }, screens: DesignScreenIndexEntry[], threshold: number, maxCandidates: number): DesignMappingMatch`
  - `DesignScreenIndexEntry` 增加可选 `edgeTargets?: string[]`
  - `DesignMappingMatch.matchedBy` 增加 `"structure"`

- [ ] **Step 1: 写失败测试（`test/design-enrich.test.js` 追加）**

```js
test("design_assisted_import: 无 Wireframe 行按步骤动作与流转边做结构候选", async () => {
  const { dir, runtime } = await project();
  const excel = await writeExcel(path.join(dir, "struct.xlsx"), [
    ["TC", "Modules", "Section", "Test Case", "Test Step", "Expected Result"],
    ["TC_11", "Checkout", "Order", "提交订单", "1.点击【下一步】", "1.看到【提交订单】按钮"]
  ]);
  const flows = path.join(dir, "flows.json");
  fs.writeFileSync(flows, JSON.stringify({
    schemaVersion: 3,
    screens: [
      { id: "s1", name: "0.1_Welcome", suggestedRoute: "/w", childNames: [], textHints: [{ text: "Welcome", textClass: "runtime-text" }], elements: [] },
      { id: "s2", name: "0.2_Order", suggestedRoute: "/order", childNames: [], textHints: [{ text: "Order", textClass: "runtime-text" }], elements: [{ id: "e1", class: "button", intent: "submit", label: "提交订单", provenance: "explicit", confidence: "high" }] }
    ],
    edges: [{ from: { id: "s1", name: "0.1_Welcome" }, to: { id: "s2", name: "0.2_Order" }, element: { id: "n1", name: "下一步", type: "INSTANCE" }, textHints: [], trigger: "ON_CLICK", actionType: "navigate", provenance: "explicit", confidence: "high" }],
    entryScreens: ["s1"],
    unresolvedDestinations: []
  }));
  const result = await designAssistedImport(runtime, { excelPath: excel, flowsPath: flows });
  assert.equal(result.ok, true, JSON.stringify(result));
  const row = result.report.rows.find((entry) => entry.caseId === "TC_11");
  assert.equal(row.status, "review");
  assert.ok(row.structural.matches.some((match) => match.id === "s2"));
});

test("design_assisted_import: 结构候选多屏同分不猜屏", async () => {
  const { dir, runtime } = await project();
  const excel = await writeExcel(path.join(dir, "struct-amb.xlsx"), [
    ["TC", "Modules", "Section", "Test Case", "Test Step", "Expected Result"],
    ["TC_12", "Checkout", "Order", "提交订单", "1.点击【提交订单】", "1.看到【提交订单】"]
  ]);
  const flows = path.join(dir, "flows-amb.json");
  fs.writeFileSync(flows, JSON.stringify({
    schemaVersion: 3,
    screens: [
      { id: "s1", name: "0.1_A", suggestedRoute: "/a", childNames: [], textHints: [{ text: "提交订单", textClass: "runtime-text" }], elements: [] },
      { id: "s2", name: "0.2_B", suggestedRoute: "/b", childNames: [], textHints: [{ text: "提交订单", textClass: "runtime-text" }], elements: [] }
    ],
    edges: [],
    entryScreens: ["s1"],
    unresolvedDestinations: []
  }));
  const result = await designAssistedImport(runtime, { excelPath: excel, flowsPath: flows });
  assert.equal(result.ok, true, JSON.stringify(result));
  const row = result.report.rows.find((entry) => entry.caseId === "TC_12");
  assert.equal(row.status, "review");
  assert.equal(row.screens.length, 0);
  assert.ok(row.structural.matches.length >= 2);
});

test("design_assisted_import: 显式 Wireframe 屏与步骤动作冲突记 warning 不改步骤", async () => {
  const { dir, runtime } = await project();
  const excel = await writeExcel(path.join(dir, "conflict.xlsx"), [
    ["TC", "Modules", "Section", "Test Case", "Test Step", "Expected Result", "Wireframe"],
    ["TC_13", "Checkout", "Order", "提交订单", "1.点击【不存在的按钮】", "1.看到【确认】", "0.2_Order"]
  ]);
  const flows = path.join(dir, "flows-conflict.json");
  fs.writeFileSync(flows, JSON.stringify({
    schemaVersion: 3,
    screens: [{ id: "s2", name: "0.2_Order", suggestedRoute: "/order", childNames: [], textHints: [{ text: "确认", textClass: "runtime-text" }], elements: [] }],
    edges: [], entryScreens: ["s2"], unresolvedDestinations: []
  }));
  const result = await designAssistedImport(runtime, { excelPath: excel, flowsPath: flows });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(result.report.warnings.some((warning) => warning.includes("design-step-conflict")));
});

test("design_assisted_import: LLM 映射永不成为 matched", async () => {
  const { dir, runtime } = await project();
  const excel = await writeExcel(path.join(dir, "llm.xlsx"), [
    ["TC", "Modules", "Section", "Test Case", "Test Step", "Expected Result", "Wireframe"],
    ["TC_14", "Home", "Home", "Home", "1.Open home", "1.See home", "1.0_Homepage"]
  ]);
  const index = path.join(dir, "screen-index.json");
  fs.writeFileSync(index, JSON.stringify({ screens: [{ id: "s2", name: "Homepage", textHints: ["Home"], elements: [] }] }));
  const result = await designAssistedImport(runtime, {
    excelPath: excel, screenIndexPath: index, threshold: 0.5, llmMapping: "auto",
    chat: async () => JSON.stringify([{ screen: "1.0_Homepage", screenId: "s2", confidence: 0.99, reason: "same" }])
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  const row = result.report.rows.find((entry) => entry.caseId === "TC_14");
  assert.notEqual(row.status, "matched");
  assert.equal(row.screens[0].matchedBy, "llm");
  assert.equal(row.screens[0].status, "near");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/design-enrich.test.js`
Expected: FAIL（结构匹配/冲突 warning 未实现）。

- [ ] **Step 3: 实现**

在 `src/workflow/design-enrich.ts`：
1. `DesignMappingMatch.matchedBy` 增加 `"structure"`；`DesignScreenIndexEntry` 增加可选 `edgeTargets?: string[]`。
2. `parseScreenIndex` 解析可选 `edges`：把 `to.id` 命中屏的边 `element.name`/`trigger`/`textHints[].text` 收集进 `edgeTargets`（去重，异常忽略）。
3. `export function extractStepTargets(text)`：提取 `【…】/『…』/「…」/"…"` 内容及动作词（点击|选择|输入|勾选|验证|看到|进入|tap|click|select|enter|verify|see）其后非空白片段（截到标点/换行）；`normalizeName` 后去重，长度 1..40。
4. `export function matchStructuralRow(input, screens, threshold, maxCandidates)`：每屏值集合 `[name, ...textHints, ...elements, ...(edgeTargets ?? [])]`；有目标时取各目标 `scoreName` 最大值，全 < 阈值回退 `matchScreen(input.name+" "+input.steps+" "+input.expected, ...)`；最高与次高分差 < 0.1 → `ambiguous` 候选列表；否则 `near` + `matchedBy:"structure"`。
5. `designAssistedImport` 中 `screens.length === 0` 改用 `matchStructuralRow`；显式 Wireframe 精确命中时若抽取目标既不匹配命中屏的 `[name,textHints,elements,edgeTargets]` 也不匹配任何屏内元素/边项，`warnings.push("...design-step-conflict...")`。
6. 锁定 LLM 行为：LLM 命中只能设置 `status:"near"`/`matchedBy:"llm"`，行状态只有在全部屏 `exact` 时才是 `matched`（现有代码已有，补测试保护）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/design-enrich.test.js`
Expected: PASS（既有 enrich 测试不退化）。

- [ ] **Step 5: Commit**

```bash
git add src/workflow/design-enrich.ts test/design-enrich.test.js
git commit -m "feat(design-enrich): structural candidates, conflict warning and llm match lock"
```

---

### Task 2: 网页设计预检不再因缺少 Wireframe 短路

**Files:**
- Modify: `src/panel/actions.ts:3287-3389`
- Test: `test/panel-console-actions.test.js`

**Interfaces:**
- Consumes: Task 1 的 `designAssistedImport` 无 Wireframe 结构候选；`handlePanelActionRequest`/`storeWebAsset`/`request` 夹具。
- Produces: `POST /panel/api/import` 的 `design-preview`/`design-apply` 在无 `Wireframe` 列但设计索引存在时返回 `design.available=true`、`design.hasWireframe=false` + 映射报告；无索引仍 `design-index-missing`。

- [ ] **Step 1: 写失败测试（`test/panel-console-actions.test.js` 追加）**

```js
test("console actions: 无 Wireframe 列仍给结构候选预览", async () => {
  const { deps, rootPath, store, runtime } = await setup();
  const designDir = join(runtime.configDirAbs, "design");
  await mkdir(designDir, { recursive: true });
  await writeFile(
    join(designDir, "flows.json"),
    JSON.stringify({
      schemaVersion: 3,
      screens: [{ id: "h1", name: "Homepage", suggestedRoute: "/", childNames: [], textHints: [{ text: "首页", textClass: "runtime-text" }], elements: [] }],
      edges: [], entryScreens: ["h1"], unresolvedDestinations: []
    })
  );
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet("Sheet1");
  sheet.addRow(["用例编号", "用例名称", "步骤", "期望结果"]);
  sheet.addRow(["TC-1", "首页", "打开首页", "看到首页"]);
  const asset = await storeWebAsset({ store, rootPath, kind: "excel", filename: "no-wireframe.xlsx", buffer: Buffer.from(await workbook.xlsx.writeBuffer()) });
  const response = await handlePanelActionRequest(
    request("/panel/api/import", { project: rootPath, assetId: asset.id, mode: "design-preview" }),
    { ...deps, runtimeFor: async () => runtime }
  );
  assert.equal(response.status, 200, response.body);
  const body = JSON.parse(response.body);
  assert.equal(body.ok, true);
  assert.equal(body.design.available, true);
  assert.equal(body.design.hasWireframe, false);
  assert.equal(body.design.report.summary.withoutWireframe, 1);
  assert.equal(body.design.report.rows[0].status, "review");
  assert.equal(body.design.report.rows[0].structural.matches[0].id, "h1");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/panel-console-actions.test.js`
Expected: FAIL（当前返回 `no-wireframe`）。

- [ ] **Step 3: 实现**

在 `src/panel/actions.ts` `runDesignImport`：
- 移除 `if (!preflight.hasWireframe) ... no-wireframe` 提前返回；
- 保留 `if (preflight.indexKind === null)` 的 `design-index-missing` 返回；
- 照常调 `designAssistedImport` 并返回 `design: { hasWireframe, indexKind, available: true, report }`；沿用现有 `needs-info` 处理。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/panel-console-actions.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/panel/actions.ts test/panel-console-actions.test.js
git commit -m "feat(panel): structural design preview without wireframe column"
```

---

## Phase 2 — Figma UI 对比（结构优先、像素先校准）

### Task 3: Figma 结构对比器

**Files:**
- Create: `src/ui/figma-structure.ts`
- Test: `test/figma-structure.test.js`

**Interfaces:**
- Consumes: `FlowScreen`（`src/figma/flows.ts`）。
- Produces:

```ts
export interface FigmaStructureFinding {
  kind: "missing-text";
  severity: "major";
  text: string;
}
export interface FigmaStructureResult {
  status: "consistent" | "divergent" | "inconclusive";
  expected: number;
  matched: number;
  findings: FigmaStructureFinding[];
}
export function normalizeStructureText(text: string): string;
export function compareFigmaStructure(
  screen: FlowScreen,
  runtimeTexts: readonly string[]
): FigmaStructureResult;
```

规则：`expectedTexts` = `screen.textHints` 中 `textClass !== "annotation" && textClass !== "layer-name"` 的非空文本（归一化去重）；`normalizeStructureText` 小写去空白；`hits` = expected 被 `runtimeTexts` 归一化后拼接文本包含的个数；`expected === 0` 或 `(missing > 0 && expected < 2)` → `inconclusive`；`missing === 0` → `consistent`；否则 `divergent`（findings 列出缺失文本，severity `major`）。

- [ ] **Step 1: 写失败测试（`test/figma-structure.test.js`）**

```js
import assert from "node:assert/strict";
import test from "node:test";

import { compareFigmaStructure, normalizeStructureText } from "../dist/ui/figma-structure.js";

const screen = (overrides = {}) => ({
  id: "s1", name: "Order", suggestedRoute: "/order", childNames: [], textHints: [
    { text: "确认订单", textClass: "runtime-text" },
    { text: "提交", textClass: "runtime-text" },
    { text: "设计批注", textClass: "annotation" }
  ],
  ...overrides
});

test("figma structure: 运行时包含全部设计运行期文本 → consistent", () => {
  assert.equal(normalizeStructureText(" 确认 订单 "), "确认订单");
  const result = compareFigmaStructure(screen(), ["请确认订单 信息", "点击提交"]);
  assert.equal(result.status, "consistent");
  assert.equal(result.expected, 2);
  assert.equal(result.matched, 2);
});

test("figma structure: 缺失运行期文本 → divergent major", () => {
  const result = compareFigmaStructure(screen(), ["请确认订单 信息"]);
  assert.equal(result.status, "divergent");
  assert.deepEqual(result.findings.map((f) => f.text), ["提交"]);
  assert.equal(result.findings[0].severity, "major");
});

test("figma structure: 样本不足或仅 1 条文本缺失 → inconclusive", () => {
  assert.equal(compareFigmaStructure(screen({ textHints: [] }), ["anything"]).status, "inconclusive");
  assert.equal(compareFigmaStructure(screen({ textHints: [{ text: "提交", textClass: "runtime-text" }] }), ["blank"]).status, "inconclusive");
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/figma-structure.test.js`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现 `src/ui/figma-structure.ts`**

按上方规则实现纯函数（无 IO/无异常抛出）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/figma-structure.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/ui/figma-structure.ts test/figma-structure.test.js
git commit -m "feat(ui): figma structural text comparison"
```

---

### Task 4: `autoCheckUi` Figma 结构优先 + 像素旁路/校准门禁

**Files:**
- Modify: `src/ui/auto-check.ts`
- Test: `test/ui-auto-check.test.js`

**Interfaces:**
- Consumes: Task 3 的 `compareFigmaStructure`；`figmaScreensDir`/`screenFileName`；`readFlowDocumentMeta`；现有 `designDeviceDiff`（`source:"image"` 为 pixel/tiles）。
- Produces: `autoCheckUi` 对 Figma 屏：结构对比优先决定 `status`（consistent→passed / divergent→failed / inconclusive→受校准门禁控制）；像素 diff 仅在 `.artemis/design/ui-calibration.json` 的 `figmaPixelGate === "gate"` 时参与判定；默认只作旁路/不调用。校准文件同时可带 `alignment?: { insets?: Partial<Insets>; ignoreRegions?: Bbox[] }` 传给像素 diff。

校准文件形状（`.artemis/design/ui-calibration.json`）：
```json
{ "schemaVersion": 1, "figmaPixelGate": "off", "alignment": { "insets": { "top": 44 }, "ignoreRegions": [] } }
```
缺省等价 `figmaPixelGate:"off"`；文件损坏/缺失一律当 off（旁路）。

- [ ] **Step 1: 写失败测试（`test/ui-auto-check.test.js` 追加）**

```js
test("ui auto-check: Figma 屏结构一致即 passed，不调用像素 diff", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const design = path.join(dir, ".artemis", "design");
  fs.mkdirSync(path.join(design, "screens", "figma-fileKEY"), { recursive: true });
  fs.writeFileSync(path.join(design, "ui-contract.json"), JSON.stringify({ schemaVersion: 1, screens: [] }));
  fs.writeFileSync(path.join(design, "flows.json"), JSON.stringify({
    schemaVersion: 3, fileKey: "fileKEY",
    screens: [{ id: "s1", name: "首頁", suggestedRoute: "/", childNames: [], textHints: [
      { text: "首頁", textClass: "runtime-text" }, { text: "鄰近門市", textClass: "runtime-text" }
    ] }],
    edges: [], entryScreens: ["s1"], unresolvedDestinations: []
  }));
  fs.writeFileSync(path.join(design, "screens", "figma-fileKEY", "s1.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const { runtime } = await loadTestRuntime(dir);
  writeTrace(runtime, "ios-figma");
  let pixelCalls = 0;
  const ui = await autoCheckUi(runtime, { traceId: "ios-figma", screens: ["首頁"], maxScreens: 3 }, {
    designDeviceDiff: async () => { pixelCalls += 1; throw new Error("不应调用像素 diff"); }
  });
  assert.equal(ui.status, "passed");
  assert.equal(pixelCalls, 0);
});

test("ui auto-check: Figma 结构缺失 → failed；未校准 inconclusive → unverified", async () => {
  // 同一 setup，trace 中只含「首頁」，缺「鄰近門市」→ status failed 且含 finding
  // trace 仅含「首頁」但设计只有 1 条 textHint → inconclusive + figmaPixelGate off → ui.status === "unverified" 且 pixelCalls === 0
});

test("ui auto-check: 校准门禁开启时 inconclusive 才允许像素 diff 且带 alignment", async () => {
  // 写 .artemis/design/ui-calibration.json { schemaVersion:1, figmaPixelGate:"gate", alignment:{ insets:{top:44}, ignoreRegions:[] } }
  // fakeDiff 捕获 args → assert args.design.source === "image" 且 args.alignment.insets.top === 44
});
```

（其中第二、三个测试按注释中的断言写全。）

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/ui-auto-check.test.js`
Expected: FAIL（Figma 仍只找 `.pen`）。

- [ ] **Step 3: 实现**

在 `src/ui/auto-check.ts`：
1. `readTraceSteps` 扩展：`run.json` 读不到 steps 时回退读 `native-ios.json`/`native-android.json` 最后一步 `actual.texts.join(" ")` 作为 `screen`；`matchScreens` 与结构对比共用该文本。
2. 解析校准文件 `readFigmaUiCalibration(configDirAbs)`（内部 helper，缺失/损坏返回 `{ figmaPixelGate: "off" }`）。
3. 对每个 `match`：
   - 结构对比：`compareFigmaStructure(match.screen, [step.screen, step.thought ?? ""])`；
   - Figma PNG 路径：`meta?.fileKey ? path.join(figmaScreensDir(...), screenFileName(match.screen.id)) : null`；
   - 若 `.pen` 存在：保持现有 pen 像素逻辑；
   - 否则仅 Figma PNG 存在时：
     - structure `divergent` → 追加 evidence/finding 标记，`failed += 1`（不调像素 diff）；
     - structure `consistent` → 计为通过（`comparedScreens.push`），不调像素 diff；
     - structure `inconclusive`：仅当校准 `figmaPixelGate === "gate"` 时调 `diff`（`design:{source:"image", imagePath: figmaPngPath}`，带 `alignment` 配置与 `regions:"auto", zoom:2, returnCrops:0`）并按现有 severity 判定；否则 `skippedScreens.push`（最终若全 skipped → `unverifiedUi("figma-structure-inconclusive")`）。
   - 未校准且无结构结论时不调用像素 diff。
4. `UiVerification` 如需附加结构结果，仅在现有 `warnings`/`evidence` 字段记录，不改既有字段类型（避免破坏消费方）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/ui-auto-check.test.js`
Expected: PASS（原 pen 测试保持通过）。

- [ ] **Step 5: Commit**

```bash
git add src/ui/auto-check.ts test/ui-auto-check.test.js
git commit -m "feat(ui): figma structure-first check with calibrated pixel fallback"
```

---

### Task 5: Figma 按需渲染接口（只渲染匹配到的屏）

**Files:**
- Modify: `src/figma/flows.ts`
- Test: `test/figma-flows.test.js`

**Interfaces:**
- Consumes: 现有 `captureFigmaScreens`、`storeScreenPng`、`figmaScreensDir`、`FigmaFlowsDeps`。
- Produces:
```ts
export async function renderFigmaScreenImages(
  runtime: DesignRuntimeLike,
  fileKey: string,
  screenIds: readonly string[],
  deps?: FigmaFlowsDeps
): Promise<{ imagePaths: Map<string, string>; warnings: FlowWarning[]; rendered: number; skipped: string[] }>;
```
只对 `screenIds` 渲染并落盘；无 ids/空数组返回空结果；复用现有 `captureFigmaScreens` 与 `storeScreenPng`；失败逐屏降级返回 warnings，不抛。

- [ ] **Step 1: 写失败测试（`test/figma-flows.test.js` 追加）**

```js
test("renderFigmaScreenImages: 仅渲染指定屏并落盘 PNG", async () => {
  // 复用本文件现有 fake Figma deps（拦截 images endpoint 返回 PNG buffer）
  // 调用 renderFigmaScreenImages(runtime, "FILEKEY", ["s1"])
  // 断言 imagePaths.keys() 只有 "s1"，文件位于 .artemis/design/screens/figma-FILEKEY/s1.png
  // 再调一次 ["s1","s2"] 断言补渲染 s2 且 s1 复用/存在
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/figma-flows.test.js`
Expected: FAIL（导出不存在）。

- [ ] **Step 3: 实现**

在 `src/figma/flows.ts` 导出 `renderFigmaScreenImages`：构造只含指定 `screenIds` 的 `screens` 子集调用 `captureAndStoreFigmaScreens`，返回 `imagePaths`/`warnings`/`rendered`/`skipped`（`skipped = screenIds.filter(id => !imagePaths.has(id))`）。不改 `figmaExtractFlows` 既有全部渲染行为。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/figma-flows.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/figma/flows.ts test/figma-flows.test.js
git commit -m "feat(flows): on-demand figma screen rendering helper"
```

---

## Phase 3 — Crash 自动采集与分类

### Task 6: Crash 分类（process-killed / Jetsam / 无日志消失）

**Files:**
- Modify: `src/crash/types.ts`、`src/crash/parse.ts`、`src/crash/ios.ts`
- Create: `src/figma/journey-crash.ts`
- Test: `test/crash-parse.test.js`、`test/ios-crash.test.js`、`test/journey-crash.test.js`

**Interfaces:**
- Consumes: 现有 `CrashKind`、`ParsedCrash`、`parseLogcatCrashes`、`parseIps`；`CrashSummary`；`CrashSignal`。
- Produces:
  - `CrashKind` 增加 `"process-killed"`；
  - Android parser 识别 LMK/ActivityManager kill 行 → `kind:"process-killed"`；
  - iOS `parseIps` 识别 Jetsam（`termination.namespace` 或 `exception.type` 含 `jetsam` 不区分大小写）→ `kind:"process-killed"`、`exceptionClass:"Jetsam"`；
  - `src/figma/journey-crash.ts`：
```ts
export interface JourneyCrashWindow { deviceSerial: string | null; startMs: number; endMs: number; }
export function transitionCrashesFromRecords(records: readonly CrashSummary[], window: JourneyCrashWindow): CrashSignal[];
export function listTransitionCrashes(runtime: Runtime, window: JourneyCrashWindow): CrashSignal[];
export function classifyProcessLoss(input: {
  crashSignals: readonly CrashSignal[];
  foregroundLost: boolean;
}): "app-crash" | "process-killed" | "process-vanished-no-log" | null;
```

- [ ] **Step 1: 写失败测试**

```js
// test/crash-parse.test.js 追加
test("parseLogcatCrashes: LMK/ActivityManager kill 归为 process-killed", () => {
  const log = "12-26 10:00:00.000  1000  1234 I lowmemorykiller: Killing 'com.app' (4321), adj 1000, to free 51200kB\n";
  const crashes = parseLogcatCrashes(log, { targetPackage: "com.app" });
  assert.equal(crashes.length, 1);
  assert.equal(crashes[0].kind, "process-killed");
  assert.equal(crashes[0].package, "com.app");
});

// test/ios-crash.test.js 追加
test("parseIps: Jetsam 报告归为 process-killed 且不冒充 App 崩溃", () => {
  const content = [
    JSON.stringify({ app_name: "com.app", timestamp: "2026-12-26 10:00:00.00 +0800" }),
    JSON.stringify({ termination: { namespace: "Jetsam", reason: "memorystatus" }, procName: "com.app" })
  ].join("\n");
  const record = parseIps(content);
  assert.equal(record.kind, "process-killed");
  assert.equal(record.exceptionClass, "Jetsam");
});

// test/journey-crash.test.js
import { classifyProcessLoss, transitionCrashesFromRecords } from "../dist/figma/journey-crash.js";
test("transition crashes 按设备与时间窗过滤", () => {
  const rec = (id, serial, occurredAt) => ({ id, kind: "java", package: "com.app", attribution: "process-line", exceptionClass: "E", message: "", rootCauseClass: "E", topFrame: "", signatureBasis: "", source: "crash-buffer", deviceSerial: serial, occurredAt, capturedAt: occurredAt, occurrences: 1, outcomeCounts: {}, firstSeenAt: occurredAt, lastSeenAt: occurredAt, traceIds: [] });
  const out = transitionCrashesFromRecords(
    [rec("c1", "S1", "2026-12-26T10:00:01.000Z"), rec("c2", "S2", "2026-12-26T10:00:01.000Z")],
    { deviceSerial: "S1", startMs: Date.parse("2026-12-26T10:00:00.000Z"), endMs: Date.parse("2026-12-26T10:01:00.000Z") }
  );
  assert.deepEqual(out.map((x) => x.id), ["c1"]);
});
test("classifyProcessLoss: 无崩溃日志的前台丢失 → process-vanished-no-log", () => {
  assert.equal(classifyProcessLoss({ crashSignals: [], foregroundLost: true }), "process-vanished-no-log");
  assert.equal(classifyProcessLoss({ crashSignals: [{ id: "x", kind: "process-killed", package: "com.app", exceptionClass: "LMK" }], foregroundLost: true }), "process-killed");
  assert.equal(classifyProcessLoss({ crashSignals: [{ id: "y", kind: "java", package: "com.app", exceptionClass: "E" }], foregroundLost: true }), "app-crash");
  assert.equal(classifyProcessLoss({ crashSignals: [], foregroundLost: false }), null);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/crash-parse.test.js test/ios-crash.test.js test/journey-crash.test.js`
Expected: FAIL。

- [ ] **Step 3: 实现**

- `src/crash/types.ts`：`CrashKind` 增加 `"process-killed"`。
- `src/crash/parse.ts`：新增 LMK/`ActivityManager` kill 行解析（`Killing ... 'pkg'`/`Killing \d+:pkg`/`lowmemorykiller`/`lmkd`/`am_kill` 等；提取包名、kind `process-killed`、exceptionClass `"LMK"`/`"am_kill"`、signature 用 pkg+kind，occurredAt 尽量用行时间/保留 null）；不误匹配正常 FATAL/ANR。
- `src/crash/ios.ts`：`parseIps` 检测 Jetsam：`termination.namespace` 或 `exception.type` 含 `jetsam` → `kind:"process-killed"`、`exceptionClass:"Jetsam"`，其他 `.ips` 仍 `kind:"ios"`。
- `src/figma/journey-crash.ts`：按 Interfaces 实现（`listTransitionCrashes` 调 `runtime.crashStore.list({limit:100})`，异常返回 `[]`；`classifyProcessLoss` 按 crashSignals 中 `kind==="process-killed"`/其他 crash/foregroundLost 判定）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/crash-parse.test.js test/ios-crash.test.js test/journey-crash.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/crash/types.ts src/crash/parse.ts src/crash/ios.ts src/figma/journey-crash.ts test/crash-parse.test.js test/ios-crash.test.js test/journey-crash.test.js
git commit -m "feat(crash): classify process-killed and vanished-without-log evidence"
```

---

### Task 7: suite run 每用例自动 Crash 扫描

**Files:**
- Modify: `src/figma/case-runner.ts`、`src/figma/suite-runner.ts`
- Test: `test/suite-crash-scan.test.js`

**Interfaces:**
- Consumes: `runtime.scanTraceForCrashes({ traceId, force: true })`（现有）；`crashesForTrace`。
- Produces:
  - `CaseRunContext` 增加 `scanTraceCrashes?: (input: { traceId: string; caseId: string }) => Promise<void>`；
  - `SuiteRunOptions` 增加 `scanTraceCrashes?: (input: { traceId: string; caseId: string }) => Promise<void>`（透传）；默认实现调用 `runtime.scanTraceForCrashes({ traceId, force: true })`（异常仅 logWarn，不改变用例 verdict）。

- [ ] **Step 1: 写失败测试（`test/suite-crash-scan.test.js`）**

复用 `test/suite-runner.test.js` 的 `setup`（1 条 proxy case、fake `SuiteProxy` completed）：
```js
test("suite run: 每用例终态自动触发 crash 扫描", async () => {
  const scanned = [];
  const res = await run({ scanTraceCrashes: async ({ traceId, caseId }) => { scanned.push({ traceId, caseId }); } });
  assert.equal(res.cases.length, 1);
  assert.deepEqual(scanned.map((x) => x.caseId), ["case-1"]);
  assert.ok(scanned[0].traceId);
});
test("suite run: 未注入时默认走 runtime.scanTraceForCrashes", async () => {
  // 把 runtime.scanTraceForCrashes 替换为记录调用并返回 {enabled:true,results:[]} 的假函数
  // 跑 run({}) 后断言调用 1 次且 force === true
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/suite-crash-scan.test.js`
Expected: FAIL（无自动扫描调用）。

- [ ] **Step 3: 实现**

- `case-runner.ts`：在 trace 终态后、`crashesForTrace` 分类前调用 `context.scanTraceCrashes?.({ traceId, caseId: testCase.id })`（缺失则用 `runtime.scanTraceForCrashes({ traceId, force: true })`，try/catch 记 logWarn 不阻断）。
- `suite-runner.ts`：`SuiteRunOptions` 增加 `scanTraceCrashes` 并透传进 `executeCase` context。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/suite-crash-scan.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/figma/case-runner.ts src/figma/suite-runner.ts test/suite-crash-scan.test.js
git commit -m "feat(crash): auto-scan crash evidence per suite case"
```

---

## Phase 4 — Deep link 与连续旅程核心

### Task 8: Deep link 配置解析与 Android openUrl 实现

**Files:**
- Create: `src/figma/deep-links.ts`
- Modify: `src/device/android-actions.ts:181-183`
- Test: `test/deep-links.test.js`、`test/android-open-url.test.js`

**Interfaces:**
- Consumes: `sanitizeScreenId`、`normalizeName`（或本地归一化）；`adb` exec 注入。
- Produces:
```ts
export interface DeepLinkEntry { screenId?: string; screenName?: string; url: string; }
export interface DeepLinkConfig { schemaVersion: 1; links: DeepLinkEntry[]; }
export function deepLinksPath(configDirAbs: string): string; // <configDir>/design/deep-links.json
export function loadDeepLinks(configDirAbs: string): DeepLinkConfig; // 缺失/损坏返回 {schemaVersion:1,links:[]}
export function resolveDeepLink(configDirAbs: string, screen: { id?: string | null; name?: string | null }): string | null;
export function buildAndroidViewIntentArgs(url: string): string[]; // ["shell","am","start","-a","android.intent.action.VIEW","-d",url]
```
- `resolveDeepLink`：先按 `screenId` 精确匹配，再按 `screenName` 归一化精确匹配（重名多条不猜 → null）；非 http/https/自定义 scheme 的纯空白忽略。

- [ ] **Step 1: 写失败测试（`test/deep-links.test.js`）**

```js
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { buildAndroidViewIntentArgs, deepLinksPath, loadDeepLinks, resolveDeepLink } from "../dist/figma/deep-links.js";
import { makeTempDir } from "./helpers.js";

test("deep-links: 读取配置并按 screenId/screenName 解析，缺失损坏不抛", () => {
  const dir = makeTempDir("aos-deeplinks-");
  fs.mkdirSync(path.dirname(deepLinksPath(dir)), { recursive: true });
  fs.writeFileSync(deepLinksPath(dir), JSON.stringify({
    schemaVersion: 1,
    links: [
      { screenId: "s1", screenName: "首页", url: "demo://home" },
      { screenName: "Confirm Order", url: "demo://order/confirm" }
    ]
  }));
  assert.equal(resolveDeepLink(dir, { id: "s1", name: "x" }), "demo://home");
  assert.equal(resolveDeepLink(dir, { id: "other", name: "confirm  order" }), "demo://order/confirm");
  assert.equal(resolveDeepLink(dir, { id: "missing", name: "unknown" }), null);
  fs.writeFileSync(deepLinksPath(dir), "{broken");
  assert.deepEqual(loadDeepLinks(dir), { schemaVersion: 1, links: [] });
  assert.equal(resolveDeepLink(dir, { id: "s1" }), null);
});

test("android openUrl intent 参数", () => {
  assert.deepEqual(buildAndroidViewIntentArgs("demo://home"), ["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", "demo://home"]);
});
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/deep-links.test.js`
Expected: FAIL（模块不存在）。

- [ ] **Step 3: 实现**

- `src/figma/deep-links.ts` 按 Interfaces 实现；`loadDeepLinks` 校验每条 `url` 为非空字符串且至少带 scheme（`/^[a-z][a-z0-9+.-]*:/i`），否则丢弃；重名 `screenName` 的多条同名不同 URL 解析时返回 null（不猜）。
- `src/device/android-actions.ts` `openUrl(url)`：改为 `await shell(buildAndroidViewIntentArgs(url))`（或按该文件现有 shell 封装等价调用，如 `shell(["am","start","-a","android.intent.action.VIEW","-d",url])`）；空 URL 抛错；其余行为不变。补一条测试用 fake exec 断言参数。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/deep-links.test.js test/android-open-url.test.js test/android-native-case-runner.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/figma/deep-links.ts src/device/android-actions.ts test/deep-links.test.js test/android-open-url.test.js
git commit -m "feat(journey): deep link config resolver and android openUrl intent"
```

---

### Task 9: JourneyPlan v2（Related TC 依赖排序、安全 walk、双指纹、overrides）

**Files:**
- Modify: `src/figma/journey.ts`（新建于本任务，见 Interfaces）
- Test: `test/journey-plan.test.js`

**Interfaces:**
- Consumes: `FlowGraph`（`src/figma/flows.ts`）、`DeepLinkConfig`（Task 8）、`writeFileAtomic`、`sanitizeScreenId`。
- Produces:

```ts
export type JourneyTransitionKind = "stay" | "deep-link" | "walk" | "reset";

export interface JourneyWalkStep {
  action: "tap" | "back" | "wait";
  edgeId?: string;
  targetText?: string;
  toScreenId?: string;
}

export interface JourneyTransition {
  fromScreenId: string | null;
  toScreenId: string | null;
  kind: JourneyTransitionKind;
  steps: Array<JourneyWalkStep & { url?: string; action: "openUrl" | "tap" | "back" | "wait" }>;
  reason: string;
}

export interface JourneyCaseInput {
  caseRef: string;
  displayId: string | null;
  name: string;
  startScreenId: string | null;
  targetScreenIds: string[];
  relatedCases?: string[];
  engine?: "native" | "proxy" | null;
  preconditions?: string;
  requiresResetBefore?: "account-switch" | "data-reset" | null;
}

export interface JourneyCase extends Required<Pick<JourneyCaseInput, "caseRef" | "displayId" | "name" | "startScreenId" | "targetScreenIds" | "relatedCases">> {
  index: number;
  engine: "native" | "proxy" | null;
  requiresResetBefore: "account-switch" | "data-reset" | null;
}

export interface JourneyOverrides { forceReset?: string[]; disableWalk?: string[]; }

export interface JourneyPlan {
  schemaVersion: 2;
  id: string;
  feature: string;
  structureFingerprint: string;
  visualFingerprint: string;
  entryScreenId: string | null;
  cases: JourneyCase[];
  transitions: JourneyTransition[];
  warnings: string[];
}

export function orderByRelatedCases(cases: JourneyCaseInput[]): { ordered: JourneyCaseInput[]; warnings: string[] };
export function findSafeWalkPath(
  graph: FlowGraph,
  fromScreenId: string,
  toScreenId: string,
  options?: { maxSteps?: number; blockedPatterns?: readonly RegExp[] }
): JourneyWalkStep[] | null;
export function structureFingerprint(graph: FlowGraph): string;
export function visualFingerprint(graph: FlowGraph): string;
export function buildJourneyPlan(input: {
  id: string;
  feature: string;
  graph: FlowGraph;
  cases: JourneyCaseInput[];
  deepLinks?: DeepLinkConfig;
  overrides?: JourneyOverrides;
}): JourneyPlan;
export function journeyPlanPath(configDirAbs: string, id: string): string;
export function writeJourneyPlan(configDirAbs: string, plan: JourneyPlan): string;
export function loadJourneyPlan(configDirAbs: string, id: string): JourneyPlan | null;
export function isStructureStale(plan: JourneyPlan, current: string): boolean;
export function isVisualStale(plan: JourneyPlan, current: string): boolean;
```

规则：
- `orderByRelatedCases`：同一 Section 内，行 A 的 `relatedCases` 引用 displayId/caseRef 属于行 B → B 先于 A（依赖边 B→A）；Kahn 拓扑 + 原始下标优先 tie-break；环或引用缺失 → `warnings` 记 `related-cycle`/`related-missing`，未解析节点按原序追加。
- `findSafeWalkPath`：有向图 BFS；`from === to` 返回 `[]`；`edge.to` 空跳过；`provenance` 为 `inferred`/`vision-inferred`/`legacy-unknown` 的边仅当 `edge.back === true`（动作 `back`）才允许，禁止 tap；`edge.back === true` 动作 `back`，其余 `tap`；若 `element.name`/`trigger`/`textHints[].text` 匹配不可逆黑名单（默认 `/(删除|提交|支付|确认下单|登出|注销|退出登录|delete|remove|submit|pay|logout|sign\s*out)/i` 或 `options.blockedPatterns`）则跳过该边；`maxSteps` 默认 4，超限返回 null；出边排序先 `back` 后按目标出度（hub 优先）。
- `structureFingerprint(graph)`：sha256(JSON(sorted screen ids, sorted edge `${from.id}>${to.id}:${back?1:0}`))。
- `visualFingerprint(graph)`：sha256(JSON(graph.screens 的 name/textHints/bounds/elements/acceptance + graph.edges 的 element/textHints)。
- `buildJourneyPlan`：先 `orderByRelatedCases`；`cases[i].index = i`；`transitions[0]` 恒 `reset/initial-launch`（无 cases 时空）；对 `i > 0`：
  1. `requiresResetBefore` 非空或 `overrides.forceReset` 包含 `caseRef` → `reset`（reason `account-switch`/`data-reset`/`override-force-reset`）；
  2. `prevEnd = prev.targetScreenIds.at(-1) ?? prev.startScreenId`；`prevEnd === cur.startScreenId` → `stay/already-on-start-screen`；
  3. `resolveDeepLink`（传入 `deepLinks`，按 `startScreenId` 及其屏名？builder 只知 screen id；`deepLinks` 匹配用 id；可用 graph.screens 找 name 再匹配）命中 → `deep-link`（steps `[{action:"openUrl", url}]`，reason `deep-link`）；
  4. `cur.engine === "native" && startScreenId !== null && !overrides.disableWalk?.includes(cur.caseRef)` 且 `findSafeWalkPath(graph, prevEnd, cur.startScreenId)` 命中 → `walk/flow-walk`；
  5. 否则 `reset`（reason `unreachable` / `walk-unsupported`（proxy 或 engine null）/ `walk-disabled` / `unknown-start-screen`）。
  - `entryScreenId = graph.entryScreens[0] ?? null`；`warnings` 合并依赖 warning。
- `writeJourneyPlan` 落盘 `.artemis/design/journeys/<sanitizeScreenId(id)>.json`（`writeFileAtomic`）；`loadJourneyPlan` 校验 `schemaVersion === 2` + 数组字段，否则 null。

- [ ] **Step 1: 写失败测试（`test/journey-plan.test.js`）**

```js
// 至少覆盖：
// 1) orderByRelatedCases: TC_03 related ["TC_01"] → TC_01 先于 TC_03；无依赖保持原序
// 2) orderByRelatedCases: 环 TC_01↔TC_02 → warnings 含 related-cycle，不抛且保留所有用例
// 3) structureFingerprint vs visualFingerprint: 仅改 textHints/bounds → structure 不变、visual 变；
//    增删屏或边 → structure 变
// 4) findSafeWalkPath: explicit 边 s1→s2 返回 tap 步骤；inferred 边 tap 返回 null；
//    inferred + back:true 返回 back 步骤；不可逆边（element.name "提交订单"）跳过；
//    超 4 步返回 null；同屏返回 []
// 5) buildJourneyPlan:
//    - prevEnd === cur.start → stay
//    - deepLinks 命中 → deep-link + steps[0].action === "openUrl"
//    - proxy 行（engine:"proxy"）即使有可达边也 → reset/walk-unsupported
//    - native 行可达 → walk/flow-walk；disableWalk → reset/walk-disabled
//    - forceReset / requiresResetBefore → reset
// 6) write/load roundtrip + isStructureStale/isVisualStale
```

（测试按上述断言写全，复用 Task 8 的 deep-links 结构内联对象 `{schemaVersion:1, links:[...]}`，无需写文件。）

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/journey-plan.test.js`
Expected: FAIL（模块未实现）。

- [ ] **Step 3: 实现 `src/figma/journey.ts`**

按 Interfaces 与规则实现纯函数与持久化；`blocked` 默认词表单独常量导出 `DEFAULT_IRREVERSIBLE_EDGE_PATTERN` 便于测试。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/journey-plan.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/figma/journey.ts test/journey-plan.test.js
git commit -m "feat(journey): journey plan v2 with related ordering, deep links and safe walk"
```

---

### Task 10: 屏幕观测器 `screen-observer`

**Files:**
- Create: `src/figma/screen-observer.ts`
- Test: `test/screen-observer.test.js`

**Interfaces:**
- Produces:
```ts
export interface ObservedScreen {
  screenId: string | null;
  matchedBy: "name" | "text-hint" | "none";
  score: number;
}
export function normalizeScreenText(text: string): string;
export function observeScreenInText(graph: FlowGraph, text: string): ObservedScreen;
export function observeScreenFromTraceDir(traceDir: string, graph: FlowGraph): ObservedScreen;
```
- 规则：归一化小写去空白；屏名匹配取最长命中，最长长度并列不同屏 → `none`；否则 textHints 命中计数唯一最高且 ≥1 → `text-hint`；平票 → `none`；`observeScreenFromTraceDir` 依次读 `run.json` 末 3 步 `screen`+`thought`、`native-ios.json`/`native-android.json` 末步 `actual.texts`；异常/缺失 → `none`。

- [ ] **Step 1: 写失败测试（`test/screen-observer.test.js`）**

覆盖：屏名命中、textHint 命中、同名屏歧义 `none`、run.json 字段、native 回退、空目录/坏 JSON → `none`。

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/screen-observer.test.js`
Expected: FAIL。

- [ ] **Step 3: 实现 `src/figma/screen-observer.ts`** 按规则实现。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/screen-observer.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/figma/screen-observer.ts test/screen-observer.test.js
git commit -m "feat(journey): screen observer from trace and native artifacts"
```

---

### Task 11: Suite 旅程执行 v2（衔接优先级、执行器分层、状态安全、Crash 归属、启动熔断）

**Files:**
- Modify: `src/figma/case-runner.ts`（`CaseRunContext.skipReset?: boolean`、`skipReset` 跳过复位）
- Modify: `src/figma/suite-runner.ts`（`SuiteCaseResult.journey`、`SuiteRunOptions`、旅程循环、安全复跑、降级、熔断、Crash 归属、`SuiteRunReport.journey`）
- Test: `test/suite-journey.test.js`

**Interfaces:**
- Consumes: Tasks 6/7/8/9/10 的能力；现有 `executeCase`、`SuiteResetFn`、`crashesForTrace`、`listTransitionCrashes`。
- Produces:
```ts
export interface SuiteJourneyResult {
  journeyId: string;
  index: number;
  enteredFrom: "start" | "stay" | "deep-link" | "walk" | "reset";
  transitionSteps: number;
  resetReason: string | null;
  fallbackReason: string | null;
  suspectedStateDependency?: boolean;
  independentRerun?: { status: "passed" | "failed"; traceId: string | null };
  caseCrashes?: CrashSignal[];
  transitionCrashes?: CrashSignal[];
  processLoss?: "app-crash" | "process-killed" | "process-vanished-no-log";
}
```
`SuiteCaseResult.journey?: SuiteJourneyResult`；`SuiteRunReport.journey?: { id; feature; launches; stay; deepLink; walk; reset; fallbackResets; suspectedStateDependencies; caseCrashes; transitionCrashes; blockedByBootCrashLoop: string[] }`。

`SuiteRunOptions` 新增（均可注入便于测试）：
- `journey?: JourneyPlan | null`
- `observeJourneyScreen?: (input: { previousTraceId: string | null }) => Promise<string | null> | string | null`
- `openJourneyUrl?: (url: string) => Promise<{ ok: boolean; error?: string }>`
- `executeJourneyWalk?: (steps: JourneyWalkStep[]) => Promise<{ ok: boolean; error?: string }>`
- `scanTraceCrashes?: (input: { traceId: string; caseId: string }) => Promise<void>`
- `executeCaseImpl?: typeof executeCase`（测试注入）

执行规则：
1. **衔接决策前**：`jIndex` 按 `cases.findIndex(c => c.caseRef === testCase.id)` 定位；`transition = plan.transitions[jIndex]`。
2. **degraded 模式**（计划外复位触发后置 true，旅程内保持）：强制 `enteredFrom:"reset"`、`skipReset=false`、`resetReason:"degraded-after-unplanned-reset"`，不再尝试 stay/deep-link/walk。
3. **按 transition.kind 执行**（首例恒 `enteredFrom:"start"`，正常复位）：
   - `stay`：需 `observeJourneyScreen`，观测值等于 `transition.toScreenId`（非 null）才 `skipReset=true, enteredFrom="stay"`；否则回退 reset 并 `resetReason="screen-drift"`、`fallbackReason="screen-unrecognized" | "screen-mismatch"`，置 `degraded=true`。
   - `deep-link`：调 `openJourneyUrl(steps[0].url)`；失败 → 回退 reset `resetReason="deep-link-failed"`、`fallbackReason=error`、`degraded=true`；成功但 observer 未核验到 `toScreenId` → 回退 reset `resetReason="deep-link-unverified"`、`degraded=true`；核验成功 → `skipReset=true, enteredFrom="deep-link"`。
   - `walk`：若该用例 `engine !== "native"`（proxy/unknown）→ 直接回退 reset `resetReason="walk-unsupported"`（不调 walk）；否则调 `executeJourneyWalk(steps)`，成功且 observer 核验到 `toScreenId` → `skipReset=true, enteredFrom="walk"`；失败/未核验 → 回退 reset `resetReason="walk-failed" | "walk-unverified"`、`fallbackReason`、`degraded=true`。
   - `reset`：`enteredFrom="reset"`、`resetReason=transition.reason`（计划内 reset 不置 degraded）。
   - 衔接窗口记录 `windowStart = now()`，之后用 `listTransitionCrashes(runtime, { deviceSerial: options.deviceSerial ?? null, startMs, endMs: now() })` 得到 `transitionCrashes`（经 Task 6）。
4. **调用用例**：传 `skipReset` 到 `executeCase` context；`executeCaseImpl` 优先于默认 `executeCase`。
5. **续跑失败自动独立复跑**：若 `enteredFrom ∈ {stay, deep-link, walk}` 且 `outcome.result.status !== "passed"`：再调一次 `executeCase`（`skipReset=false`，重新走正常复位；复用 `executeCaseImpl`），把独立结果作为最终 `outcome.result`；若独立通过 → 结果改为 passed（保留独立 traceId/evidence），`journey.suspectedStateDependency = true`、`independentRerun = { status: "passed", traceId }`；若独立失败 → 取独立结果、`independentRerun = { status: "failed", traceId }`，不标状态依赖；独立复跑若本身 submit-error/timeout 按环境结果处理。失败续跑原 trace 记入原结果日志/报告（不丢证据）。
6. **Crash 归属**：用例终态后 `caseCrashes = crashesForTrace(runtime, outcome.result.traceId)`（非空时写入 `journey.caseCrashes`）；`foregroundLost` 通过 `outcome.result.stalled?.kind === "foreground-lost"` 判定；`journey.processLoss = classifyProcessLoss({ crashSignals: caseCrashes, foregroundLost })`。
7. **启动崩溃熔断**：维护连续计数 `consecutiveBootCrashes`：当 `enteredFrom === "reset"`（或 `"start"`）且结果 failed 且 `journey.caseCrashes` 非空且 `assertionFailures.hard === 0 && soft === 0` 且 `transitionSteps === 0` 且 trace 无成功步骤（用 `testSummary`/步骤缺失或 `stalled` 辅助判定）→ +1，否则清零；达到 3 → 终止循环，余下未执行用例记入 `journey.blockedByBootCrashLoop`（不产生 failed 用例；不调用 executeCase），报告 `skipped` 计数 +1 每例并保留原因；`degraded` 无需再设。测试可通过注入 `executeCaseImpl` 构造三次启动崩溃结果触发熔断。
8. **结果**：每例 `outcome.result.journey = {...}`；`runGeneratedTests` 汇总 `report.journey`（`launches = 1 + 后续 reset 次数`，各 `enteredFrom` 计数，`fallbackResets` = 因 screen-drift/deep-link-failed/unverified/walk-failed/unverified/screen-mismatch 触发的 reset 次数，`suspectedStateDependencies` 计数，`caseCrashes`/`transitionCrashes` 数组长度和，`blockedByBootCrashLoop`）。
9. 无 `journey` 时循环逻辑与现状完全一致。

- [ ] **Step 1: 写失败测试（`test/suite-journey.test.js`）**

复用 `test/suite-runner.test.js` 的 `setup`；用 `executeCaseImpl` 注入假执行结果简化用例（每条断言清楚）：
```js
// 1) stay 衔接：transition[0]=reset, transition[1]=stay，observer 返回 s-home → reset 仅 1 次，enteredFrom 依次 start/stay
// 2) deep-link：transition[1].kind="deep-link" + url → openJourneyUrl 收到 url、observer 核验 → reset 仅 1 次、enteredFrom="deep-link"
//    deep-link 失败/openJourneyUrl ok:false → reset 2 次、resetReason="deep-link-failed"、后续用例进入 degraded（第 3 例即使 stay 也 reset）
// 3) proxy 行不走 walk：transition[1].kind="walk" 但 case.engine="proxy" → executeJourneyWalk 不被调用、resetReason="walk-unsupported"
// 4) 状态安全：case2（stay 进入）首次执行 fail（executeCaseImpl 第 1 次 fail，第 2 次即独立复跑 pass）→ 最终结果 passed、journey.suspectedStateDependency===true、independentRerun.status==="passed"；若两次均 fail → 最终 failed、无 suspectedStateDependency
// 5) 计划外复位后降级：第 2 例 walk 失败回退 reset → 第 3 例（plan 为 stay）仍走 reset，resetReason="degraded-after-unplanned-reset"
// 6) crash 归属：case traceId 对应 crash store 记录 → journey.caseCrashes 含该条；衔接窗口内记录 → journey.transitionCrashes
// 7) 启动崩溃熔断：连续 3 例 reset 进入、failed、caseCrashes 非空、hard/soft=0 → 第 4 例未执行，report.journey.blockedByBootCrashLoop 含第 4 例 id，report 不把它计 failed
// 8) 无 journey → reset 每例都调用（旧行为）
```

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/suite-journey.test.js`
Expected: FAIL。

- [ ] **Step 3: 实现**

按规则修改 `src/figma/case-runner.ts`、`src/figma/suite-runner.ts`（引入 `JourneyPlan`、`JourneyWalkStep`、`listTransitionCrashes`、`classifyProcessLoss`、`crashesForTrace`；`CaseRunContext.skipReset` 包裹复位块）。注意保持 `shouldAbort`、隔离、阻塞页逻辑顺序，`executeCaseImpl` 默认 `executeCase`。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/suite-journey.test.js test/suite-runner.test.js test/ios-native-case-runner.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/figma/case-runner.ts src/figma/suite-runner.ts test/suite-journey.test.js
git commit -m "feat(suite): continuous journey v2 with deep links, safety rerun and crash fuse"
```

---

## Phase 5 — CLI、网页下发与回写

### Task 12: CLI 旅程运行、任务旁车与结构/视觉双指纹门禁

**Files:**
- Create: `src/figma/task-journey.ts`
- Modify: `src/suite-command.ts`
- Test: `test/journey-command.test.js`

**Interfaces:**
- Produces:
```ts
// src/figma/task-journey.ts
export function taskJourneyDir(rootPath: string): string; // <rootPath>/.artemis/design/task-journeys
export function writeTaskJourneyPlan(rootPath: string, taskId: string, plan: JourneyPlan): string;
export function readTaskJourneyPlan(rootPath: string, taskId: string): JourneyPlan | null;
export function currentFingerprints(runtime: Runtime): { structure: string; visual: string } | null;
export function resolveJourneyForRun(
  runtime: Runtime,
  options: { journeyId?: string | null; taskId?: string | null }
): { plan: JourneyPlan; visualUpdated: boolean } | { error: string } | null;
```
- `resolveJourneyForRun`：`journeyId` → `loadJourneyPlan`；否则 `taskId` → `readTaskJourneyPlan`；缺失（无 task 旁车）→ null（旧任务）；有 plan 后取 `currentFingerprints`：`structure` 不一致 → `{ error: "旅程计划结构已变更（设计屏/边已更新），请重新生成旅程计划" }`；仅 `visual` 不一致 → 返回 `{ plan, visualUpdated: true }`（allowed，不拒绝）；与两者一致 → `{ plan, visualUpdated: false }`。
- `suite-command.ts`：`suite run --journey <id>` 与 `suite run --task <id>` 读取旅程；报错 exit 2；有 plan 时设 `runOptions.journey = plan` 且 `uiDiff` 默认 true；`visualUpdated` 时打印警告“设计基准已更新（视觉变化）”。

- [ ] **Step 1: 写失败测试（`test/journey-command.test.js`）**

纯函数 + CLI：
```js
// 1) task sidecar roundtrip
// 2) resolveJourneyForRun: 无 id 返回 null；id 不存在 → error；结构变 → error；仅视觉变 → { plan, visualUpdated: true }
// 3) CLI runSuiteCommand(["run","--tests",testsPath,"--journey",planId, ...])：
//    有效 plan（2 例 stay）→ exit 0 且 reset 调用 1 次
//    plan.structureFingerprint 与 flows 不一致 → exit 2 且 errorLog 含「结构已变更/重新生成」
//    plan 仅 visualFingerprint 不一致 → exit 0（不拒绝）
//    plan id 不存在 → exit 2
```
（复用 `test/suite-command.test.js` 的 `runCli`/`setupRun` 夹具；flows.json 与 plan 用 `structureFingerprint`/`visualFingerprint` 现场生成。）

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/journey-command.test.js`
Expected: FAIL。

- [ ] **Step 3: 实现**

- 新建 `src/figma/task-journey.ts`：
  - 旁车路径 `path.join(rootPath, ".artemis", "design", "task-journeys", `${sanitizeScreenId(taskId)}.json`)`；读写 `writeFileAtomic`/JSON 校验 `schemaVersion === 2`。
  - `currentFingerprints(runtime)`：`loadDesignFlowGraph(runtime.configDirAbs, { flowsPath: designFlowsPath(runtime) })` → `structureFingerprint` + `visualFingerprint`。
  - `resolveJourneyForRun` 按上述规则。
- `src/suite-command.ts`：改造 `suiteRunOptions` 或调用点：在 `suiteRun` 与 `suiteRunTask` 构造 `runOptions` 后调用 `resolveJourneyForRun(runtime, { journeyId: flags.get("journey"), taskId })`；处理 `{ error }` exit 2；`{ plan, visualUpdated }` 设置 `runOptions.journey = plan`、`runOptions.uiDiff = true`，`visualUpdated` 打印警告；`taskId` 路径同时保留 bundle 同步（Task 13）。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/journey-command.test.js test/suite-command.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/figma/task-journey.ts src/suite-command.ts test/journey-command.test.js
git commit -m "feat(journey): task sidecar, CLI journey flag and split fingerprint gate"
```

---

### Task 13: 网页旅程预览/确认、跨机 bundle、按需渲染与报告/回写

**Files:**
- Create: `src/workflow/journey-from-report.ts`
- Modify: `src/panel/actions.ts`（预览/确认 API、createTask 携带 journeyId）
- Modify: `src/runner/control/suite-service.ts`（`getTaskBundle` 返回 `journeyPlan`）
- Modify: `src/suite-command.ts`（`suiteRunTask` 落盘 bundle.journeyPlan 到本地旁车）
- Modify: `src/figma/run-report.ts`（「连续旅程」sheet）
- Modify: `src/web/writeback.ts` + `src/web/results.ts`（可选旅程摘要列）
- Test: `test/journey-panel.test.js`、`test/run-report.test.js`、`test/web-writeback.test.js`

**Interfaces:**
- Consumes: Tasks 1/4/5/8/9/12 能力；`designAssistedImport`、`flowGraphFingerprint`→改用 `structureFingerprint`/`visualFingerprint`、`loadDesignFlowGraph`、`renderFigmaScreenImages`。
- Produces:
```ts
// src/workflow/journey-from-report.ts
export interface JourneyRowMeta { preconditions?: string; testData?: string; engine?: "native" | "proxy" | null; }
export interface JourneyFromReportResult {
  feature: string;
  plan: JourneyPlan;
  excluded: Array<{ rowNumber: number; caseId: string; status: string }>;
  warnings: string[];
}
export function inferResetBefore(prev: JourneyRowMeta | null, cur: JourneyRowMeta): "account-switch" | "data-reset" | null;
export function planJourneyFromReport(input: {
  report: DesignAssistedReport;
  graph: FlowGraph;
  feature?: string | null;
  id: string;
  rowMeta?: Record<number, JourneyRowMeta>;
  deepLinks?: DeepLinkConfig;
  overrides?: JourneyOverrides;
}): JourneyFromReportResult;
```
规则：
- `planJourneyFromReport`：按 `feature`（缺省首行 section）过滤；仅把 `status === "matched"` 或 `screens` 全 `exact`（含 `human`）的行作为 journey cases，`caseRef=row.caseId`、`displayId` 由行 caseId/case 编号（如报告未含 displayId 用 caseId）、`startScreenId=row.screens[0].design.id`、`targetScreenIds=row.screens[].design.id`、`relatedCases` 由 Excel `Related TC`（在 preview 路由从 `readCaseSheet` 解析传入 `rowMeta` 或扩展 report）；`review`/`unmapped`/`llm` 行进 `excluded`（不猜不丢）。
- `inferResetBefore` 仅作提示：含账号切换词（切换账号|换账号|退出登录|logout|sign out|登录新账号|未登录）→ `"account-switch"`；注册/有状态数据词（注册|register|验证码|otp|测试邮箱|手机号）且文本变化 → `"data-reset"`；否则 null；作为 `requiresResetBefore` 提示传入，安全由 Task 11 独立复跑保证。
- `POST /panel/api/journeys/preview`（`{project, assetId?, excelPath?, columns?, feature?}`）：解析 Excel 路径（`store.getWebAsset`/项目根解析）→ `designAssistedImport({save:false})` → `loadDesignFlowGraph` → 组 `rowMeta`（读 Precondition/Test Data、Related TC、engine 由是否有 actions 推断或 null）→ `planJourneyFromReport` → 返回 `{ ok:true, plan, excluded, warnings, reportSummary, deepLinks: loadDeepLinks(...), structureFingerprint, visualFingerprint }`；无索引/Excel 错误 400。
- `POST /panel/api/journeys/confirm`（`{project, assetId?, excelPath?, columns?, feature?, plan?, allowUnmapped?, overrides?, deepLinks?}`）：若有 `excluded` 且 `allowUnmapped !== true` → 409 `{ ok:false, needs:"info", category:"journey-unmapped", excluded, questions:[...] }`；重算当前 `structureFingerprint` 与 plan 不一致 → 409 stale；`deepLinks` 提供则写 `.artemis/design/deep-links.json`；`overrides` 写 `.artemis/design/journeys/<id>.overrides.json`；命中屏调用 `renderFigmaScreenImages(runtime, fileKey, matchedScreenIds)` 按需渲染（仅匹配用例涉及的 Figma 屏）；`writeJourneyPlan`；返回 `{ ok:true, id, path, summary }`。
- `createTask` 接受可选 `journeyId`：创建前加载并校验结构指纹（不一致 409，不创建任务）；创建成功后 `writeTaskJourneyPlan(rootPath, task.id, plan)`。
- `getTaskBundle`（`src/runner/control/suite-service.ts`）返回增加 `journeyPlan: readTaskJourneyPlan(rootPath, taskId)`；`suiteRunTask` 处理 bundle 时把 `bundle.journeyPlan` 写本地旁车（与现有 taskPlan 同步逻辑并列）。
- `run-report.ts`：`report.journey` 存在时新增「连续旅程」sheet（列：`journeyId/feature/launches/stay/deepLink/walk/reset/fallbackResets/suspectedStateDependencies/caseCrashes/transitionCrashes/blockedByBootCrashLoop`）。
- `writeback.ts`：`WritebackInput` 可选 `extraColumns?: Array<{key:string;header:string}>`、`WritebackRow.extraValues?: Record<string,string>`，仅传入时在固定 8 列后追加缺失表头并写值（不传时与现状一致，`SYSTEM_COLUMNS` 不变）；`results.ts` 在任务结果含 `journey` 摘要时传 `extraColumns: [{ key:"journey", header:"执行｜连续旅程" }]` 与每行 `extraValues`（含 `launches/stay/deepLink/walk/reset` 与“疑似状态依赖”标记）。
- 更新 `DESIGN.md`、`README.md`。

- [ ] **Step 1: 写失败测试**

1. `test/journey-panel.test.js`：
```js
// planJourneyFromReport: 2 matched + 1 review → plan.cases 2 条、excluded 1 条、transitions 等长
// inferResetBefore: 账号切换词 → account-switch；注册资料不同 → data-reset；相同 → null
// preview 路由：flows.json + 无 Wireframe Excel 资产 → 200，plan.id 非空、plan.transitions.length === plan.cases.length、excluded 存在
// confirm 带 excluded 且未 allowUnmapped → 409 needs==="info" category==="journey-unmapped"
// confirm allowUnmapped:true → 200，可 loadJourneyPlan 读回；结构变后 confirm → 409（含 stale/结构）
// 仅视觉变化（改 flows textHints）→ confirm 不拒绝
// confirm 传 overrides {forceReset:["TC_02"]} → overrides 文件落盘；传 deepLinks → deep-links.json 落盘
// preview/confirm 对 Figma 只调用 renderFigmaScreenImages 渲染 matched screen ids（注入 deps 或 mock）
```

2. `test/run-report.test.js`：带 `report.journey` 的 `buildRunReport` 产出「连续旅程」sheet 且表头含上述列。
3. `test/web-writeback.test.js`：传入 `extraColumns` + `extraValues` 追加列成功；不传时行为不变。

- [ ] **Step 2: 跑测试确认失败**

Run: `npm run test:file -- test/journey-panel.test.js test/run-report.test.js test/web-writeback.test.js`
Expected: FAIL。

- [ ] **Step 3: 实现**

按 Interfaces 实现各模块；`panel/actions.ts` 在 `handlePanelActionRequest` 项目作用域分支（与 `/panel/api/import` 同级）注册两个路由并沿用既有角色/审计约定（audit action `action.journeys.confirm`）；Excel `rowMeta` 用 `readCaseSheet` + `suggestExcelMapping` 读取 `Precondition`/`Test Data`/`Related TC`（若 `DesignAssistedReport` 行未带相关字段，本地解析后传入）。`getTaskBundle` 与 `suiteRunTask` 旁车同步沿用现有 `taskPlan` 写法。

- [ ] **Step 4: 跑测试确认通过**

Run: `npm run test:file -- test/journey-panel.test.js test/run-report.test.js test/web-writeback.test.js test/panel-console-actions.test.js`
Expected: PASS。

- [ ] **Step 5: Commit**

```bash
git add src/workflow/journey-from-report.ts src/panel/actions.ts src/runner/control/suite-service.ts src/suite-command.ts src/figma/run-report.ts src/web/writeback.ts src/web/results.ts test/journey-panel.test.js test/run-report.test.js test/web-writeback.test.js DESIGN.md README.md
git commit -m "feat(journey): web preview/confirm, bundle sync, report sheet and writeback summary"
```

---

## 收尾验收

- [ ] 跑全量：`npm run build && npm test && npm run lint`
- [ ] 逐条核对 Review Focus 6 条与 Spec §9 验收 8 条均有对应测试且通过
- [ ] `git status --short` 确认未误 stage 既有工作区改动
