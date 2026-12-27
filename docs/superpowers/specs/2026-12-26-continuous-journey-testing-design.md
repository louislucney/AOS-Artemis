# 连续旅程测试设计（Excel + Figma 交互流转 + 网页下发）

> 2026-12-26 · 状态：**v0.3.41 已实现（自动化测试覆盖）**；真实标注样本准确率、screenObserver 误认率、Figma 像素误报率与真实设备端到端验收仍待补，不能据此宣称验收指标全部达标。
> 关联：`DESIGN.md` §3–§6、`docs/superpowers/specs/2026-11-09-design-assisted-excel-enrich.md`、`docs/superpowers/specs/2026-12-06-app-testing-collaboration-design.md`
> 目标读者：执行器 / 网页面板 / 设计索引与回归编排开发者

## 0. 一句话目标

把网页下发的 Excel 测试文档与 Figma/pen 设计稿合成一条**像真人 QA 一样连贯执行的真机测试旅程**：自动识别 Excel 用例要素并对齐设计交互逻辑（含 `Related TC` 先后/依赖），App 启动一次后顺次测完同一 Section 的多条用例——优先用 **deep link 直达目标屏**（几乎所有 App 支持）、其次安全导航/免复位续跑，贯穿失败自动独立复跑防止状态污染假失败；途中同步做功能、Figma 结构优先的 UI 对齐与每用例 Crash 核验，最终闭环回写报告与 Excel。

```text
网站上传 Excel + Figma/pen（多数为 Figma）
        │
        ▼
① 识别 Excel 要素（含 Related TC 依赖）+ 结构拓扑匹配设计屏（准确率验收）
        │
        ▼
② 生成连续旅程计划（Section 分组 + 依赖排序 + stay / deep-link / walk / reset 显式落盘）
        │
        ▼
③ 执行：
    原生行：stay / deep-link / 安全 walk / reset
    代理行：stay / deep-link / reset（不做确定性 walk；注入上下文）
    续跑失败 → 自动复位独立复跑；独立结果为准，疑似状态依赖显式标注
    计划外复位 → 本段余下用例降级逐条复位
    每用例 Crash 自动扫描（区分崩溃/进程被杀）+ 启动崩溃熔断
    Figma UI：结构对比为主；像素对比仅校准后辅助/旁路
        │
        ▼
④ 闭环输出：旅程报告 + UI/Crash/失败域证据链 + Excel 回写
```

## 1. 背景与现状断层

真实工作流（模板 `GU Navigation Menu-Test Case.xlsx`，见 `docs/superpowers/specs/2026-11-09-design-assisted-excel-enrich.md` §5.5）：

- 测试人员通过**网站面板**上传 Excel（`TC / Modules / Section / Test Case / Precondition / Test Data / Related TC / Test Step / Expected Result / Wireframe / AOS Result / IOS Result / Jira / Remarks`）并下发任务。
- 设计源以 **Figma** 为主、`.pen` 为辅；`Related TC` 已确认为**先后/依赖关系**。
- 测试人员期待：自动识别 Excel 要素、符合设计交互逻辑、像真人一样连贯不走逐条冷启动、过程中发现 Crash 与 UI 对不齐、闭环回写。

对照当前代码的断层（均已代码核验）：

| 断层 | 现有代码锚点 | 现象 |
|---|---|---|
| A. 网页导入依赖显式 `Wireframe` 列 | `src/panel/actions.ts` `runDesignImport` / `designImportPreflight` | 无 `Wireframe` 列直接返回 `no-wireframe`，不做步骤/预期→设计元素/边结构拓扑匹配 |
| B. 网页提取关闭设计屏渲染 | `src/panel/actions.ts` `executeDesignSource`（`screens: false`） | UI 对比缺少基准图；且整文件渲染浪费 |
| C. Figma UI 对比不可用/噪声大 | `src/ui/auto-check.ts` 只认 `.pen`；`src/diff/tool.ts:735-740` 对 `source:"image"` 为 **pixel/tiles**（无节点几何），`autoCheckUi` 未传 ignore/insets | Figma 源全部 `unverified`；直接启用像素 diff 会因状态栏/安全区/真实数据噪声刷满 warning |
| D. 逐条无条件冷启动 | `src/figma/case-runner.ts` 每次 `resetFn`；`test-gen.ts` 的 `continuation/prelude` 仅限设计生成 | 每条用例重启 App，状态割裂、不像真人；且未利用 deep link |
| E. Excel 行无 native actions | `src/workflow/excel-import.ts:589-607` 导入行无 `engine/actions`；`case-runner.ts:1080-1082` 仅 native/auto+actions 走 native | Excel 行实际走 proxy（LLM）；衔接设计必须按执行器区分 |
| F. Crash 采集未自动按用例接线且不区分进程被杀 | `src/crash/parse.ts` 只识别 FATAL/ANR；`src/crash/ios.ts` 未区分 Jetsam；`scanTraceForCrashes` 仅 `aos_crashes` 工具调用 | suite run 未自动按用例扫描 Crash；无“无日志进程消失”类别；无启动崩溃熔断 |
| G. 整份 flows 指纹过粗 | `src/figma/test-gen.ts:1477+` `flowGraphFingerprint` 纳入 textHints/bounds/elements 等 | 视觉微调也导致旅程全部失效被拒派发 |

## 2. 目标、非目标与反目标

### 2.1 目标

1. **Excel 要素自动识别**：不依赖单一列名；有 `Wireframe` 精确匹配（同名多屏 `ambiguous` 不猜），无 `Wireframe` 时从步骤/预期抽取动作与标签，对 `flows.json` 的 `screens[].elements`/`textHints`、`edges[].element`/`textHints` 做**结构拓扑匹配**；输出可解释映射，`matched` 准确率满足验收门槛（§9）。
2. **设计交互逻辑一致**：每条 Excel 用例绑定目标设计屏与起点；若步骤/预期与设计屏内容或流转冲突，显式 warning/review，不篡改 Excel 原步骤。`Related TC` 依赖作为顺序一等输入。
3. **连续旅程执行**：同一 Section 的 Excel 行组成 `JourneyPlan`；衔接优先级 **`stay` → `deep-link` → `walk`（仅 native）→ `reset`**。deep link 直达目标屏为确定性首选（几乎所有 App 支持），不再把逐条冷启动作为默认。
4. **不会制造假失败（状态安全协议）**：经 `stay`/`deep-link`/`walk` 续跑失败的用例，自动复位后**独立复跑一次**并以独立结果为准：续跑失败+独立通过→不写 FAIL，标“疑似状态依赖”；计划外复位（Crash/衔接失败/阻塞页/屏幕漂移）后本 Section 余下用例降级为逐条复位。`requiresResetBefore` 只作提示，不作正确性保证。
5. **同程多维核验**：功能预期核对；**Figma UI 以结构对比为主**（Figma 节点树文本/位置 vs 设备 AX/UI 树），图片像素对比仅作辅助且须先校准误报率、屏蔽状态栏/安全区、仅高置信下结论；**每用例 Crash 自动扫描**并区分 App 崩溃 / 进程被杀（LMK/Jetsam）/ 无日志消失；启动连续崩溃熔断。
6. **网页入口打通与闭环回写**：上传 Excel + Figma/pen → 设计预检/按需提取 → 映射预览确认（含 deep link 配置与依赖顺序）→ JourneyPlan 确认派发（结构指纹变才拒绝；视觉变仅标基准更新）→ 任务携带/跨机 bundle → 报告与 Excel 回写；保留既有路径兼容。

### 2.2 非目标

- 不重写/扩写 Excel 原始步骤（模式 B `rewrite` 不在范围）。
- 本期**不新造完整的 Excel 步骤→结构化 `actions[]` 编译通道**；已有 `actions` 的行继续 `native`，其余 Excel 行沿用现有代理执行（见 §7.0）；LLM 仅用于离线生成与歧义候选，不得未经人工确认进入旅程。
- 不做多机集群扩容、LLM 计费池二期、Guided Session 跨机化等支线扩展。
- 不新增前端构建链；沿用服务端渲染面板与既有数据结构。
- 不伪造任何未真正比对/未捕获的证据：未覆盖屏/缺数据仍显式 `unverified`/`skipped`。

### 2.3 反目标（踩到即失败）

- 为了“连贯”跳过步骤断言、把推断跳转当硬断言、或把未配置的 deep link 当作已到达。
- 续跑失败不经独立复跑就直接写 FAIL（状态污染假失败）；或计划外复位后仍盲目续跑。
- 用未校准/噪声大的 Figma 像素对比直接判业务失败、刷爆 warning。
- 无 `Wireframe` 或匹配失败的行静默丢弃/猜屏；LLM 歧义映射自动进入自动旅程。
- 进程被杀/无日志进程消失被当成 App 崩溃，或 Crash 循环被记成一串用例失败。
- 现有普通导入、`suite run`、`suite check`、`run_regression`、`design_to_test` 退化。

## 3. 用户已拍板的决策（约束，不再重议）

1. **入口**：测试人员通过网站面板上传 Excel、选择 Figma/pen 设计稿并下发任务。
2. **设计源**：Figma 居多，兼容 `.pen`；统一产出 `flows.json` 与屏基准。
3. **首要目标**：**连贯执行 / 覆盖冷启动到不了的中间状态**（像真人操作）优先；省耗时为附带收益，不单独以耗时作为删减旅程的理由。
4. **Deep link 必需**：几乎所有被测 App 支持 deep link/启动直达；设计必须把 deep link 作为确定性衔接首选，而不是只靠 flow 边 walk 或冷启动。
5. **`Related TC` = 先后/依赖关系**：作为旅程排序的一等输入（被引用用例先执行），比 flows 推断可靠。
6. **衔接与复位**：顺承用例默认不重启；衔接用 `stay`/`deep-link`/`walk`/`reset`，仅不可达/失败/崩溃/计划外复位才冷启动。
7. **UI 与异常**：轻量 UI 偏差记录后继续；像素图对比先测量误报率再决定是否参与判定；重大不可恢复异常才隔离；不中断整段旅程。
8. **闭环**：结果、Crash、UI 偏差、失败域与证据链接闭环输出，并回写 Excel 结果列（不覆盖人工已填列）。

## 4. 数据模型与状态契约

### 4.1 Excel 要素识别结果（扩展既有 `DesignAssistedImport` 报告）

- 行级字段：`caseId/displayId/name/module/section/preconditions/testData/steps/expected/relatedCases` 保留原文；`relatedCases` 参与依赖排序。
- 设计关联：`designRefs { screens, screenIds, route? }`；`matchedBy: "structure" | "exact" | "near" | "human" | "llm"`。
- 状态：`matched | review | unmapped | no-wireframe`；仅 `matched`（全部屏 `exact`，或人工确认 `human`）可进入自动旅程。
- **LLM 硬约束**：`matchedBy:"llm"` 一律停在 `near`/`review`（现有代码行为），永不自动算 `matched`；须人工确认（overrides/human）后才进入旅程。
- 结构拓扑：抽取动作词 + 引号/括号标签，对 `FlowScreen.elements[].label|intent`、`textHints[].text`、`FlowEdge.element.name/textHints/trigger` 打分；多候选同分 `ambiguous`。显式 Wireframe 与步骤目标冲突时记 `design-step-conflict` warning，不改步骤。
- 复用 `overrides`、`enrich-overrides.json`、`mapping-cache.json` 逐屏 delta 与 `needs-info`（不猜）。

### 4.2 连续旅程计划（JourneyPlan）

落盘：`.artemis/design/journeys/<journeyId>.json`（由 `design-store` 统一读取）；deep link 配置：`.artemis/design/deep-links.json`。

```ts
type JourneyTransitionKind = "stay" | "deep-link" | "walk" | "reset";

interface JourneyDeepLinkConfig {          // .artemis/design/deep-links.json
  schemaVersion: 1;
  links: Array<{ screenId?: string; screenName?: string; url: string }>;
}

interface JourneyPlan {
  schemaVersion: 2;
  id: string;
  feature: string;                        // Excel Section
  structureFingerprint: string;           // 仅屏 id 集合 + 边 {from,to,back}；变化才拒绝派发
  visualFingerprint: string;              // name/textHints/bounds/elements/渲染 PNG 等；变化仅标基准更新
  entryScreenId: string | null;
  cases: JourneyCase[];
  transitions: JourneyTransition[];       // transitions[i] 进入 cases[i]
  warnings: string[];                     // 依赖环/引用缺失/未配置 deep link 等
}

interface JourneyCase {
  index: number;
  caseRef: string;                        // caseId
  displayId: string | null;               // TC 编号（Related TC 引用对象）
  name: string;
  startScreenId: string | null;
  targetScreenIds: string[];
  relatedCases: string[];                 // Related TC 依赖
  requiresResetBefore: "account-switch" | "data-reset" | null; // 仅提示，不作安全保证
  assertionRefs: string[];
}

interface JourneyTransition {
  fromScreenId: string | null;
  toScreenId: string | null;
  kind: JourneyTransitionKind;
  steps: Array<{ action: "openUrl" | "tap" | "back" | "wait"; url?: string; targetText?: string; edgeId?: string; toScreenId?: string }>;
  reason: string;
}
```

**排序规则**：按 Section 聚合；`Related TC` 依赖优先（被引用用例必须在引用它的用例之前；依赖拓扑 + 同层保持 Excel 原行序）；检测到依赖环/引用缺失记 warning，不猜，回退原行序并预览显式展示。

**衔接优先级**（运行时按可用性逐级回退）：

```text
当前用例 j 结束后 → 准备进入用例 j+1：
  0. cases[j+1].requiresResetBefore 或人工 forceReset → reset
  1. stay：screenObserver 核验当前屏 == startScreenId（无法核验不算 stay）
  2. deep-link：deep-links.json 配置该 startScreenId 的 URL → openUrl 并在到达后核验
  3. walk：仅 native 行且走了安全路径规则（见模块 C）→ 逐步操作并核验
  4. reset：以上都不可用/失败 → 冷启动复位
```

### 4.3 状态安全协议（防止“屏相同但状态不同”制造假失败）

```text
经 stay / deep-link / walk 进入（非 reset）的用例：
  ├─ 用例通过 → 正常通过（不额外复跑）
  └─ 用例失败 → 自动复位并独立复跑一次同一用例（标准 reset → 独立执行）：
        ├─ 独立通过 → 最终按通过（不写 FAIL）；结果/Excel Remarks 标「疑似状态依赖」；
        │              同时保留续跑失败与独立通过两次结果/trace/证据
        └─ 独立失败 → 以独立结果为准正常记失败（不标状态依赖）
计划外复位（Crash / walk 失败 / deep-link 失败 / 阻塞页 / screen drift / 无法核验）：
  └─ 本 Section 余下用例全部降级为逐条复位模式（每条执行前 reset），记 degradedToPerCaseReset；
     不再猜测“受影响子流程”
```

### 4.4 指纹分级

- `structureFingerprint(graph)`：只哈希屏 id 集合 + 边集合 `{from.id,to.id,back}`（排序规范化）。
- `visualFingerprint(graph)`：哈希屏 name/textHints/bounds/elements/acceptance 与渲染 PNG sha 等。
- 结构变 → 映射/旅程失效，拒绝派发并提示重算；仅视觉变 → 不阻塞派发，标对应屏基准“设计已更新”。

## 5. 分模块设计

### 模块 A：Excel 要素识别与结构拓扑匹配（网页与 MCP 共用）

- 扩展 `src/panel/actions.ts` 的 `runDesignImport` / `designImportPreflight`：无 `Wireframe` 列但存在 `flows.json`/`ui-contract.json` 时不再短路，照常走 `designAssistedImport` 结构候选预览；无索引仍 `design-index-missing`。
- `src/workflow/design-enrich.ts` 补齐 `matchStructuralRow`（动作-元素/边拓扑）、`design-step-conflict` warning、`matchedBy:"llm"` 永不自动 matched 的锁定测试。
- 结构拓扑抽样准确率验收见 §9；`Related TC` 依赖解析在模块 C 的 JourneyPlan 构建中消费（本模块保留原文）。

### 模块 B：Figma UI 对齐（结构对比为主，像素辅助须校准）

- **结构对比优先**：利用 Figma flows 的 `screens[].textHints[].bounds`、`elements[].bbox`、screen bounds，与设备 AX/UI 树（native 步骤实际节点、`suite ui-parity` 已有 AX 语义对比基础）比对元素有无、相对顺序、大致位置；输出结构化 `{status: consistent | divergent | inconclusive, findings}`，对真实数据/mock 文案不敏感。
- **像素对比辅助**：`src/diff/tool.ts` 已证实 `source:"image"` 为 pixel/tiles 级；若启用须：
  - 默认屏蔽状态栏/安全区/动态区域（`alignment.insets`、`alignment.ignoreRegions`、`ui.ignoreDynamicRegions`、`expectedAssets` 不整块忽略）；
  - **先测量再参与判定**：用真实配对样本（≥10–20 屏，含已知一致屏）经既有 `suite reference-calibrate`/校准链路统计各 severity 误报率；已知一致屏上 major/blocker 误报率须满足上限（目标 ≤5%）；若整体准确率明显偏低（如 <80%）则只作旁路证据，不参与 pass/fail；
  - 结论分级：高置信给通过/失败；低置信/未校准只给并排截图与 `unverified`/report-only，不下结论；
  - 按需渲染：仅渲染被匹配用例涉及的屏，不整文件渲染。
- 网页路径：提取设计源开启屏渲染（按需），旅程任务默认启用 UI 核验（结构优先；像素 diff 默认旁路，校准通过后才参与门禁）。

### 模块 C：连续旅程编排与衔接执行

- **执行器分层（已按代码现状校准）**：
  - **native 行**（已有 `actions[]`）：可走 `stay` / `deep-link` / `walk` / `reset`。
  - **proxy（现有 LLM 代理）行**：只允许 `stay` / `deep-link` / `reset`，**不做确定性 walk / 不自动 tap**；移除复位时可把当前观测屏、上一例结果摘要与本例前置条件作为补充上下文注入 `taskDesc`（不改业务预期原文）。
- **Deep link 衔接**：
  - `.artemis/design/deep-links.json` 支持 `screenId`/`screenName` → `url`（`screenName` 规范化匹配，重名不猜）；人工/网页可配置。
  - 执行 `openUrl(url)`：iOS 结构化执行器在 URL 命中配置白名单时允许 `openUrl`（`src/ios/run-loop.ts:196` 目前 `locked_app_package` 一律禁止，需要放行受信 deep-link）；Android `StructuredDevice.openUrl` 当前为空实现，需要实现 `am start -a android.intent.action.VIEW -d <url>`；deep link 可能导致应用重启/新建任务栈，记录 `deepLinkLaunch` 计数。
  - 到达后用 `screenObserver` 核验；核验失败/无法核验 → 回退 reset（不假装到达）。
- **Walk 安全规则（仅 native）**：
  - 导航优先级：`back`（`FlowEdge.back === true`）> hub（入口屏/tab 根/高出度屏）> 有向前向 tap；
  - `provenance` 为 `inferred`/`vision-inferred`/`legacy-unknown` 的边**只允许 back，不允许 tap**；
  - 不可逆/高副作用边（删除/提交/支付/登出/注销/delete/submit/pay/logout 等，按元素名/trigger 词表 + 可配置黑名单）禁止自动 walk；命中即不选该路径；
  - 最大步数阈值（默认 ≤4，超过直接 reset，不先试再失败）；使用 DFS/依赖顺序而非环图拓扑排序；hub 按出度；人工可 `disableWalk`。
- **状态安全协议**：按 §4.3 执行（续跑失败→复位独立复跑、疑似状态依赖标注、计划外复位后本段余下逐条复位）。
- **执行主循环**：`SuiteRunOptions.journey` 存在时在 `suite-runner.ts` 编排；`case-runner.ts` 的 `CaseRunContext.skipReset` 控制复位；结果附加 `journey`（`journeyId/index/enteredFrom: start|stay|deep-link|walk|reset/transitionSteps/resetReason/fallbackReason/suspectedStateDependency/independentRerun`）。
- **兼容性**：未提供 `journey` 的调用方保持旧语义完全不变。

### 模块 D：Crash 全周期监听、归属、分类与熔断

- **按用例自动扫描**：suite run 每用例终态后自动触发 `scanTraceForCrashes`（当前仅 `aos_crashes` 手动触发），再供失败分类与 `journey.caseCrashes` 使用。
- **分类**：
  - App 崩溃：Android `FATAL EXCEPTION`/`Fatal signal`/`ANR`；iOS 非 Jetsam `.ips`；
  - `process-killed`：Android LMK/`am_kill`/signal 9 无崩溃堆栈；iOS Jetsam `.ips`（`termination.namespace`/资源类）；
  - `process-vanished-no-log`：进程消失但无任何崩溃/被杀日志（显式标出，不当普通不可达复位，也不冒充 App 崩溃）。
  - `process-killed`/`process-vanished-no-log` 归环境/阻塞证据，不判 App 缺陷。
- **衔接窗口归属**：transition window 内 `process-killed`/crash 归属到 transition；用例内按 trace 归属；轻量 UI 偏差不中断旅程。
- **启动崩溃熔断**：连续 N=3 次“启动即崩溃/进程被杀” → 终止本段旅程；余下用例标为 `blocked`（不记 failed；报告 `blockedCaseIds` + `boot-crash-loop`），保留证据；复位后仍失败不计业务缺陷。
- 证据链沿用 `.artemis/traces/` + `remote-evidence/`，增加旅程索引。

### 模块 E：网页下发与闭环回写

- 导入/下发向导：
  1. 上传 Excel → 设计源检测（Figma/pen，后台 job 化）；
  2. 映射预览（无 Wireframe 自动结构候选、`ambiguous/unmapped` 显式、LLM 映射仅候选）；
  3. 生成旅程预览：Section 分组 + `Related TC` 依赖排序 + 每段衔接（stay/deep-link/walk/reset）、deep link 配置入口、`forceReset`/`disableWalk` overrides；
  4. 确认/派发：结构指纹不匹配 → 拒绝并要求重算；仅视觉指纹变化 → 标基准更新不拒绝；任务写旅程旁车并随跨机 bundle 下发；
  5. 结果回写：任务报告新增「连续旅程」sheet/字段；Excel 回写追加旅程摘要列（不覆盖人工列）；“疑似状态依赖”写入 Remarks；Crash/UI 证据链接入。
- 保持普通导入（无设计稿）与既有 `run_regression` / `design_to_test` 行为不变。

## 6. 现有基础与代码锚点（已核验）

| 能力 | 现成锚点与事实 |
|---|---|
| Excel 列识别/导入 | `src/workflow/excel-import.ts:589-607`（导入行无 engine/actions；`relatedCases` 仅存储/展示）；`src/web/excel-columns.ts`；`src/panel/actions.ts` |
| 设计辅助 enrich | `src/workflow/design-enrich.ts`（LLM 命中置 `near`/`llm`，行 status 仅全 exact 才 matched；`:968-1004`） |
| Figma/pen flows | `src/figma/flows.ts`（`FlowEdge.back`、provenance）；`src/figma/static-flows.ts` 与 `src/pen/flows.ts` 产出 `provenance:"inferred"` |
| 指纹 | `src/figma/test-gen.ts:1477+` `flowGraphFingerprint`（含 textHints/bounds/elements → 过粗，需拆结构/视觉） |
| UI 对比 | `src/ui/auto-check.ts`（只认 `.pen`）；`src/diff/tool.ts:735-740`（image 源 pixel/tiles）；`src/ui/contract.ts`（flows+.pen 投影）；`src/ui/parity.ts`/`semantics.ts`（AX 语义对比基础）；`suite reference-calibrate`（参考图校准） |
| Deep link 现状 | `StructuredDevice.openUrl`（`src/structured/device.ts:25`）；iOS `run-loop.ts:194-201` locked 时禁止 openUrl；Android `android-actions.ts:181-183` openUrl 为空实现；`AOS_IOS_RESET_URL`/`AOS_ANDROID_RESET_URL` 复位入口 |
| 用例执行 | `src/figma/case-runner.ts:1080-1093`（native 判定）、复位块；`src/figma/suite-runner.ts` |
| Crash | `src/crash/parse.ts`（仅 FATAL/signal/ANR）；`src/crash/ios.ts`（通用 .ips，无 Jetsam 区分）；`runtime.scanTraceForCrashes` 仅 `src/tools/crash.ts` 调用 |
| 网页面板/下发 | `src/panel/actions.ts`、`src/runner/control/suite-service.ts`（`getTaskBundle`）、`src/suite-command.ts` |
| 报告/回写 | `src/figma/run-report.ts`（多 sheet 模式）、`src/web/writeback.ts`（固定 8 个系统列，`SYSTEM_COLUMNS`）、`src/web/results.ts` |

## 7. 已定细则

0. **Excel 行执行引擎（先快后稳，已按代码校准）**
   - 本期不新造 Excel 步骤→结构化 actions 编译通道；导入行无 `actions` → 沿用现有 Artemis/LLM 代理；已有 `actions` 的行走 native。
   - 功能断言口径：沿用现有 `taskDesc`/执行器结果判定 + 设计命中屏的结构 UI 核验。
1. **`startScreenId` 与到达认定**
   - 起点屏：显式 Wireframe 首屏 / 首步动作命中 `flows.edges[].from.id` > 上一条用例目标屏 > `flows.entryScreens[0]`。
   - `screenObserver`：native 用结构化观察；proxy 用 trace `step.screen`+textHints；Android 必要时 UI tree/OCR 文本兜底；弱匹配/同名屏歧义 → `screen-unrecognized`，不假装到达（无法核验则不能 stay/deep-link 成功）。
2. **Deep link 与 walk 选择**
   - 衔接优先级：stay（核验）→ deep-link（配置命中）→ walk（仅 native 安全路径）→ reset。
   - walk 规则：back > hub > 前向 tap；inferred/legacy 边只允许 back；不可逆操作禁止 tap；≤4 步；超限/不可达直接 reset。
3. **状态安全 / 复位**
   - 续跑失败必须自动复位独立复跑，独立结果为准；续跑失败+独立通过标「疑似状态依赖」不写 FAIL。
   - 计划外复位后本 Section 余下逐条复位；`requiresResetBefore` 仅提示（文本/secret/人工 override），不作正确性保证；人工可 `forceReset`。
4. **人工介入范围（本期）**
   - 只读映射/旅程预览 + 确认派发 + overrides 持久化（行→屏映射、`forceReset`、`disableWalk`、deep-links 配置）；不做拖拽编辑器。
5. **`ambiguous/unmapped` / LLM / 指纹**
   - `ambiguous/unmapped` 与 `matchedBy:"llm"` 均不混入自动旅程；预览显式展示需人工确认；可显式 `allowUnmapped` 让 matched 行成旅程、unmapped 行按旧路径逐条跑。
   - 结构指纹变更 → 拒绝派发提示重算；仅视觉指纹变更 → 标基准更新不阻塞。deep-link 配置缺失对应屏时自动退回下一衔接选项并记 warning。
6. **UI 对比**
   - Figma 结构对比为主；像素 diff 先测量误报率（已知一致屏 major/blocker 误报率 ≤5% 目标；整体准确率 <80% 不参与判定），未校准/低置信只旁路证据（并排截图/`unverified`），屏蔽状态栏/安全区/动态区域，按需渲染。
7. **Crash**
   - 每用例自动 crash 扫描；区分 App 崩溃 / `process-killed`（LMK/Jetsam/无堆栈）/ `process-vanished-no-log`；后两者归环境证据。
   - 连续 3 次启动即崩溃/被杀 → 终止本段旅程，余下用例 `blocked`（不记 failed）。
8. **`Related TC`**
   - 依赖先后：被引用用例先执行；依赖拓扑 + 同层原行序；环/缺失引用记 warning 回退原序，不猜。

## 8. 留给构建者自行决定的事项

- `JourneyPlan`/状态机精确类型位置与序列化细节（建议 `src/figma/journey*.ts`）。
- deep-links.json 参数模板/占位符细节与预览交互文案。
- 结构对比的阈值/粗略位置容差具体数值（须满足 §9 误报率上限）。
- Excel 回写摘要列名/位置（不覆盖人工列、保持固定 8 系统列兼容）。
- Crash 窗口对齐精度与跨平台采集补丁细节。
- 测试夹具与假设备边界；分阶段开关命名（默认网页旅程路径启用、可关闭回退旧行为）。

## 9. 验收标准

1. `npm run build && npm test && npm run lint` 全绿；按 `AGENTS.md` 同步更新 `DESIGN.md`（及 `README.md`）。
2. **结构匹配准确率**：人工标注样本（≥40 条，覆盖同模块文案相近屏/脏数据）上 `matched` 准确率 ≥95%；`screenObserver` 误认率有上限（≤2%）；`ambiguous/unmapped` 不猜；`matchedBy:"llm"` 永不自动 matched；冲突 warning 正确。
3. **状态安全**：续跑失败+独立通过 → 最终通过且标「疑似状态依赖」（保留两次证据）；独立也失败 → 记失败；计划外复位（crash/walk失败/阻塞）→ 余下用例逐条复位；有测试覆盖。
4. **Figma UI 对比**：结构对比为主；已知一致屏上 major/blocker 像素误报率 ≤5%（或若整体准确率 <80% 则不参与判定，仅旁路/并排截图/`unverified`）；屏蔽 insets/动态区；未校准不下结论；缺图/缺索引显式降级；按需渲染只渲匹配屏。
5. **连续旅程**：同 Section 多用例按 `stay`/`deep-link`/`walk`/`reset` 优先级衔接；proxy 行不走 walk；deep-link 配置/核验/失败回退；walk 仅安全边（inferred 只 back、不可逆禁止、≤4 步超限直 reset）；`Related TC` 依赖排序与环 warning；结构指纹变拒绝派发、视觉变不阻塞；旧无 journey 路径无回归。
6. **Crash 与熔断**：每用例自动 crash 扫描；区分 App 崩溃 / `process-killed` / `process-vanished-no-log`；连续 3 次启动崩溃终止旅程且余下用例 `blocked` 非 failed；衔接期 vs 用例期归属正确；轻量 UI 偏差不中断旅程。
7. **网页下发与回写**：上传 Excel + Figma 的契约测试走通（预览 → 旅程确认 → 派单 → 报告/Excel 回写）；旧普通导入不退化。
8. **离线可测**：测试沿用 `pg-mem`、假子进程、假设备边界；不依赖真实 PG/设备/外网。
