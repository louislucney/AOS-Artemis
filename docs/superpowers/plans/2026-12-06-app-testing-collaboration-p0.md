# App 测试协作化 P0 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在本机交付 Guided Run P0：可编辑 TestPlan、Session 时间线、native 软断言、确定性 Triage、前置条件、能力感知的停止与 case 重跑，以及 panel 工作台和精简 CLI。

**Architecture:** `TestPlan` 只经有界编译层生成既有 `taskDesc` / `actions[]`，不让 structured runner 解释第二套 DSL。Session 使用本地 sidecar、不可变 Plan revision 和 append-only attempt/event；执行复用 `runGeneratedTests` / `executeCase`，native 只增加只读步骤事件、软断言和依赖跳过。P0 不改 PG、不跨机、不做 pause/resume/retry-step/takeover。

**Tech Stack:** TypeScript ESM + NodeNext + strict、Zod、Node `node:test`、现有 Console SSR/HTTP actions、现有 iOS/Android structured runner；不新增依赖。

**Spec:** `docs/superpowers/specs/2026-12-06-app-testing-collaboration-design.md`（v0.2，D1–D18 已确认）

## Global Constraints

- 只实现 P0；禁止夹带 P1/P2 的 PG/跨机、运行中 pause/resume/retry-step/takeover、API seed/deepLink、AI triage、AI 自愈、Recorder、Web/Desktop。
- native 只执行既有有效 `actions[]` 或用户显式确认的结构化目标；LLM 不得从任意自然语言直接生成 native selector/postcondition 后执行，投影失败不得自动改走 proxy。
- 旧 `tests.json`/Excel/批量任务行为不变；缺省 severity 为 `hard`，旧 `optional` 不得因新 Plan 语义改变原失败行为。
- `passed-with-warnings` 与 gate 分离；默认软失败可过门禁，严格模式可失败；重试追加 attempt，首次完整 attempt 的 gate 不被洗绿。
- proxy 只有 case 状态 + 事后 trace、停止当前用例和 case 重跑；UI 与服务端都对未知/不支持能力 fail-closed。
- “风险继续”仅限 Guided Session 中明确列名的可降级宿主警告；三件套、`【真实数据】`、非法 actions、缺设备/必需 secret、鉴权、设备租约、adapter 版本不匹配、不支持能力和不可逆操作保持 fail-closed。
- 所有新 schema 用 Zod + TS 判别联合；相对导入带 `.js`；用户可见文案用中文，代码标识符用英文，不写复述代码的注释。
- stdout 仍属于 MCP stdio 协议；日志走 `log()`/stderr。密钥只读现有 secret 链路，事件、Plan、审计和日志不得写 secret 值。
- 不新增外部依赖、不改 `artemis` submodule、不依赖真实 PG/设备/外网测试；设备、子进程、LLM、HTTP 均用 fake。
- 测试运行 `dist/`：单文件用 `npm run test:file -- test/<file>.test.js`，每个 Task 至少跑相关旧测试；最终 `npm run build && npm test && npm run lint` 全绿。
- 实施开始时使用 `superpowers:using-git-worktrees` 隔离工作区；当前仓库已有 `artemis` 修改不得纳入任何提交。每个提交只 add 本任务明确路径，禁止 `git add -A`。

## Review Focus

- 旧 UI/重复请求：过期 `expectedPlanRevision` 必须返回 `stale-plan`，重复 `commandId` 不得产生第二个 attempt（Task 4/8/9 的状态与 HTTP 测试）。
- 软失败后的状态依赖：依赖步骤必须传递跳过，独立步骤继续；动作定位/secret 错误不能被当成软断言（Task 5/6 的 runner 与结果测试）。
- proxy/未知引擎：不得出现暂停、继续、重试当前步骤按钮或接受对应命令，事后步骤不得标为实时（Task 4/9/10 的 profile、API 与 HTML 测试）。
- 中断与缺数据：进程重启后的 running Session 不得恢复为 pass；缺账号/manual 前置不得启动执行（Task 4/7/8 的恢复和前置测试）。
- LLM 输出与旧输入：坏 JSON、伪造 selector、循环依赖、旧 `optional` 均不得导致静默执行或行为变化（Task 1/2/3/5 的 schema、编译和兼容测试）。

---

### Task 1: TestPlan Schema 与 Revision 编辑

**Files:**
- Create: `src/figma/test-plan.ts`
- Test: `test/test-plan.test.js`
- Include in first commit: `docs/superpowers/specs/2026-12-06-app-testing-collaboration-design.md`, `docs/superpowers/plans/2026-12-06-app-testing-collaboration-p0.md`

**Interfaces:**
- Produces: `TestIntent`、`TestPlan`、`PlanStep`、`AppAction`、`AssertionSeverity`、`testPlanSchema`、`createTestPlan(input)`、`applyPlanEdit(plan, edit)`。
- `AppAction = { instruction: string; structured?: Omit<StructuredAction, "stepIndex" | "expect"> }`；LLM 只产生 `instruction`，既有 actions/用户编辑才可提供 `structured`。`assert.expectation` 复用 `StructuredActionExpect`，`wait.condition = { timeoutMs?: number; expect?: StructuredActionExpect }`。
- `createTestPlan({ id, source, steps })` 返回 `revision: 1`；`applyPlanEdit(plan, { expectedRevision, steps })` 返回同 id、`revision + 1` 的新对象。

- [ ] **Step 1: 写 schema 与 revision 的失败测试**

```js
test("TestPlan: 缺省 hard、稳定 stepId、revision 递增", () => {
  const plan = createTestPlan({ id: "p1", source: { intent: "登录" }, steps: [assertStep] });
  assert.equal(plan.steps[0].severity, "hard");
  const edited = applyPlanEdit(plan, { expectedRevision: 1, steps: [assertStep, waitStep] });
  assert.equal(edited.revision, 2);
  assert.equal(edited.steps[0].id, assertStep.id);
});

test("TestPlan: 重复 id、前向依赖、环、非法 recovery、stale revision 均拒绝", () => {
  for (const input of [duplicateIds, forwardDependency, cyclicDependency, attempts4]) {
    assert.throws(() => testPlanSchema.parse(input));
  }
  assert.throws(() => applyPlanEdit(plan, { expectedRevision: 0, steps: [] }), /stale-plan/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/test-plan.test.js`
Expected: FAIL，找不到 `../dist/figma/test-plan.js`。

- [ ] **Step 3: 实现 Zod schema 与纯编辑函数**

实现 spec 的 `launch/action/assert/wait/manual` 判别联合、`groupId/dependsOn`、有界 `RecoveryPolicy`；对象使用 strict 校验，拒绝未知 `fallback`。依赖只能指向之前步骤，重复 id、缺失引用、环均失败。编辑保持未删除步骤 id，不就地修改旧 revision。

- [ ] **Step 4: 运行新旧测试**

Run: `npm run test:file -- test/test-plan.test.js && npm run test:file -- test/ios-structured-runner.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/figma/test-plan.ts test/test-plan.test.js docs/superpowers/specs/2026-12-06-app-testing-collaboration-design.md docs/superpowers/plans/2026-12-06-app-testing-collaboration-p0.md
git commit -m "feat: add editable test plan schema"
```

### Task 2: Plan 生成与单步局部重生成

**Files:**
- Create: `src/figma/test-plan-generator.ts`
- Test: `test/test-plan-generator.test.js`

**Interfaces:**
- Consumes: Task 1 的 `TestPlan`、`createTestPlan`、`applyPlanEdit`；`GeneratedCase`；`ChatFn`；现有 `makeChatForRuntime`。
- Produces: `planFromGeneratedCase(case, { planId }): TestPlan`、`generateTestPlan(input, deps): Promise<TestPlan>`、`regenerateTestPlanStep(plan, { stepId, instruction, expectedRevision }, deps): Promise<TestPlan>`。
- `generateTestPlan` 支持 `{ sourceCase }` 或 `{ goal, taskDesc? }`；局部重生成只替换一个 step 的内容并保留该 stepId，整体重生成必须另建 revision 且由用户显式触发。

- [ ] **Step 1: 写生成安全边界的失败测试**

```js
test("Plan generation: 既有 actions 确定性保留 structured，不调用 LLM", async () => {
  const plan = planFromGeneratedCase(nativeCase, { planId: "p1" });
  assert.deepEqual(plan.steps.find((s) => s.kind === "action").structured.target, nativeCase.actions[0].target);
  assert.equal(chatCalls, 0);
});

test("Plan generation: 坏 JSON/伪造 selector 不落 Plan；单步重生成不影响其他步骤", async () => {
  await assert.rejects(() => generateTestPlan({ goal: "登录" }, { chat: async () => "bad-json" }), /plan-generation-invalid/);
  const regenerated = await regenerateTestPlanStep(plan, { stepId: "s2", expectedRevision: 1, instruction: "改写" }, { chat: fakeChat });
  assert.equal(regenerated.steps[0], plan.steps[0]);
  assert.equal(regenerated.steps[1].id, "s2");
  assert.equal(regenerated.revision, 2);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/test-plan-generator.test.js`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现确定性转换与受约束 LLM 生成**

既有 action+expect 转成一个 action step 和必要的独立 assert step，共享 groupId 并保留 target/fallbackTargets/input。任意 goal 只生成高层步骤；chat 返回的 `structured`、selector、postcondition 一律不采纳。JSON 解析和 Zod 校验失败返回 `plan-generation-invalid`，不写 sidecar。chat 不可用时返回 `plan-generation-unavailable`，不伪造计划。

- [ ] **Step 4: 运行测试**

Run: `npm run test:file -- test/test-plan-generator.test.js && npm run test:file -- test/test-plan.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/figma/test-plan-generator.ts test/test-plan-generator.test.js
git commit -m "feat: generate bounded guided test plans"
```

### Task 3: Plan 有界编译与 Session 用例物化

**Files:**
- Create: `src/figma/test-plan-compiler.ts`
- Modify: `src/figma/structured-actions.ts`
- Test: `test/test-plan-compiler.test.js`

**Interfaces:**
- Consumes: Task 1/2 的 `TestPlan`、`planFromGeneratedCase`、`GeneratedCase`。
- Produces: `compileNativePlan(plan, options)`、`compileProxyPlan(plan, options)`、`materializeCompiledCase(compiled, directory)`；在 `structured-actions.ts` 定义 `StructuredStepDependency = { stepIndex: number; dependsOn: number[] }` 供编译器与 runner 共用。
- `compileNativePlan` 返回 `{ ok: true, generatedCase, dependencies, stepIndexById, resetPolicy, lockedAppPackage } | { ok: false, issues }`；`materializeCompiledCase` 返回独占 attempt 目录内的 `testsPath`。

- [ ] **Step 1: 写编译映射与 fail-closed 测试**

```js
test("Plan compiler: assert→wait+expect，launch→reset，原子步骤下标唯一", () => {
  const compiled = compileNativePlan(plan, { sourceCase });
  assert.equal(compiled.ok, true);
  assert.equal(compiled.lockedAppPackage, "com.example.app");
  assert.equal(compiled.generatedCase.actions.some((a) => a.action === "tap" && a.target?.value === "launch"), false, "不把 launch 伪造成 tap");
  assert.equal(new Set(compiled.generatedCase.actions.map((a) => a.stepIndex)).size, compiled.generatedCase.actions.length);
  assert.deepEqual(compiled.dependencies[0], { stepIndex: 1, dependsOn: [0] });
});

test("Plan compiler: 未确认 target/运行中 manual 拒绝 native，不自动 proxy", () => {
  assert.deepEqual(compileNativePlan(highLevelPlan, {}).issues, [{ code: "native-target-unconfirmed", stepId: "s1" }]);
  assert.equal(compileNativePlan(manualPlan, {}).issues[0].code, "manual-requires-checkpoint");
});

test("Plan compiler: 未编辑既有 case 的 actions golden roundtrip 不变", () => {
  const plan = planFromGeneratedCase(nativeCase, { planId: "p1" });
  const compiled = compileNativePlan(plan, { sourceCase: nativeCase });
  assert.deepEqual(compiled.generatedCase.actions, nativeCase.actions);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/test-plan-compiler.test.js`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现编译与物化**

`launch` 映射为执行上下文的 app/reset；`action/wait` 各生成一个 `StructuredAction`；独立 `assert` 生成带 `expect.severity` 的 `wait`；`manual` 只允许已在执行前完成的 id。编译 `dependsOn` 为 `StructuredStepDependency[]`，组内 action→assert 关系也显式生成。proxy 编译返回 `taskDesc + losses`，任何丢失都显式记录。物化文件包含现有 flows 所需 steps/expectations/actions，不能修改源 tests.json。

- [ ] **Step 4: 运行测试与既有 design-store 回归**

Run: `npm run test:file -- test/test-plan-compiler.test.js && npm run test:file -- test/suite-runner.test.js`
Expected: PASS。

- [ ] **Step 5: 提交**

```bash
git add src/figma/test-plan-compiler.ts src/figma/structured-actions.ts test/test-plan-compiler.test.js
git commit -m "feat: compile guided plans into existing case inputs"
```

### Task 4: Session Sidecar、Attempt 与 P0 能力模型

**Files:**
- Create: `src/figma/test-session.ts`
- Create: `src/figma/session-control.ts`
- Test: `test/test-session.test.js`
- Test: `test/session-control.test.js`

**Interfaces:**
- Produces: `TestSession`、`SessionResult`、`SessionEvent`、`SessionAttempt`、`SessionStore`、`ExecutionCapabilities`、`SessionControlRequest`、`capabilitiesForEngine(engine, "p0")`。
- Sidecar：`.artemis/design/sessions/<id>.json`、`.artemis/design/session-plans/<planId>/<revision>.json`、`.artemis/design/sessions/<id>.events.jsonl`。
- `SessionStore` 提供 `create/get/savePlan/appendEvent/recordAttempt/readSnapshot/recoverInterrupted`；`savePlan` 检查 expectedRevision；`recordAttempt` append-only。

- [ ] **Step 1: 写持久化、首次门禁和能力 profile 的失败测试**

```js
test("SessionStore: revision 不可变、attempt 追加、重试不洗首次 gate", async () => {
  await store.recordAttempt(attempt1Failed);
  await store.recordAttempt(attempt2Passed);
  const snapshot = await store.readSnapshot("s1");
  assert.equal(snapshot.attempts.length, 2);
  assert.equal(snapshot.result.verdict, "passed");
  assert.deepEqual(snapshot.result.gate, { attemptId: "a1", result: "fail", reasons: ["failed:1"] });
});

test("P0 capabilities: native/iOS/proxy/未知均精确降级", () => {
  assert.deepEqual(capabilitiesForEngine("native-ios", "p0"), nativeP0);
  assert.equal(capabilitiesForEngine("ios-llm", "p0").observation, "step");
  assert.equal(capabilitiesForEngine("proxy", "p0").retryStep, false);
  assert.equal(capabilitiesForEngine(null, "p0").stop, "none");
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/test-session.test.js && npm run test:file -- test/session-control.test.js`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现 sidecar、状态机、结果映射与能力**

使用 `writeFileAtomic` 写快照、append JSONL 事件；写前重读并检查 revision，避免陈旧覆盖。实现 spec 的 completed/error/cancelled/needs-input 与 verdict/gate 映射。`recoverInterrupted(ownerId)` 将其他 owner 遗留 running/paused 标为 `error + unverified + gate fail(process-restarted)`，不自动续跑。P0 native/iOS LLM 的 stepControl 均为 case；native stop=case-boundary，iOS/proxy stop=current-case。

- [ ] **Step 4: 运行测试**

Run: `npm run test:file -- test/test-session.test.js && npm run test:file -- test/session-control.test.js`
Expected: PASS，含重启恢复和损坏事件显式降级测试。

- [ ] **Step 5: 提交**

```bash
git add src/figma/test-session.ts src/figma/session-control.ts test/test-session.test.js test/session-control.test.js
git commit -m "feat: add local guided session persistence"
```

### Task 5: Native 软断言、依赖跳过与只读步骤事件

**Files:**
- Modify: `src/figma/structured-actions.ts`
- Modify: `src/ios/structured-runner.ts`
- Test: `test/ios-structured-runner.test.js`
- Test: `test/android-structured-runner.test.js`

**Interfaces:**
- Consumes: Task 3 在 `structured-actions.ts` 定义的 `StructuredStepDependency`。
- Produces: `StructuredActionExpect.severity?: "hard" | "soft"`、`StructuredStepEvent`、`StructuredIosRunInput.dependencies/onStepEvent`、`StructuredIosRunResult.softFailures/hardFailures/observationErrors`。
- Step status 增加 `warning | skipped`，结果步骤增加 `severity?/dependencySkipped?`；`onStepEvent({ phase: "start" | "finish", stepIndex, action, status? })` 不携带 secret。

- [ ] **Step 1: 写软断言和旧行为兼容的失败测试**

```js
test("structured runner: 软失败继续独立步骤并传递跳过依赖，硬失败仍停止", async () => {
  const result = await runStructuredCase({ device, actions: softThenIndependent, dependencies });
  assert.equal(result.status, "passed");
  assert.equal(result.softFailures, 1);
  assert.deepEqual(result.steps.map((s) => s.status), ["warning", "skipped", "passed"]);
  const hard = await runStructuredCase({ device, actions: hardThenIndependent });
  assert.equal(hard.steps.length, 1);
});

test("structured runner: 旧 optional 仍按原失败行为；target/secret 错误不软化", async () => {
  const legacy = await runStructuredCase({ device, actions: [{ stepIndex: 0, action: "tap", target: missing, optional: true }] });
  assert.equal(legacy.status, "failed");
  assert.equal(legacy.softFailures, 0);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/ios-structured-runner.test.js && npm run test:file -- test/android-structured-runner.test.js`
Expected: FAIL，缺少 warning/softFailures/dependency 行为。

- [ ] **Step 3: 实现最小 runner 改造**

只对 expect mismatch 应用 severity；target/action/secret/设备异常保持原失败。按依赖闭包跳过受影响步骤并记 `dependency-skipped:<stepIndex>`，独立步骤继续。每个步骤 start/finish 发事件；事件回调异常计入 `observationErrors`，不改变执行 verdict。无 dependencies/onStepEvent 的旧调用走原路径，不增加 stop checkpoint。

- [ ] **Step 4: 运行双端 runner 回归**

Run: `npm run test:file -- test/ios-structured-runner.test.js && npm run test:file -- test/android-structured-runner.test.js && npm run test:file -- test/android-native-case-runner.test.js`
Expected: PASS，事件顺序为 start→finish，回调异常可见且不假失败。

- [ ] **Step 5: 提交**

```bash
git add src/figma/structured-actions.ts src/ios/structured-runner.ts test/ios-structured-runner.test.js test/android-structured-runner.test.js
git commit -m "feat: add soft assertions to native structured runs"
```

### Task 6: Case/Suite 结果、证据与严格软断言门禁

**Files:**
- Modify: `src/figma/design-store.ts`
- Modify: `src/figma/case-runner.ts`
- Modify: `src/figma/suite-runner.ts`
- Modify: `src/figma/suite-batch.ts`
- Modify: `src/figma/run-manifest.ts`
- Modify: `src/figma/execution-evidence.ts`
- Modify: `src/suite-command.ts`
- Test: `test/ios-native-case-runner.test.js`, `test/android-native-case-runner.test.js`, `test/suite-runner.test.js`, `test/suite-run-manifest.test.js`, `test/suite-command.test.js`, `test/evidence.test.js`, `test/parity.test.js`

**Interfaces:**
- Produces: `SuiteCaseResult.executionVerdict?: "passed" | "passed-with-warnings" | "failed" | "unverified"`、`assertionFailures?: { hard: number; soft: number }`、`SuiteRunReport.warned?: number`、`SuiteRunOptions.failOnSoftAssertions/onStepEvent/onTracePoll/session`。`executionVerdict` 与既有人工裁决 `verdict` 完全分离。
- `RunManifestSource` 增加 `"session"`，`RunManifestRegistration` 增加可选 `sessionId/attemptId`；Session 经 `executeSuiteBatch` 写现有 manifest，不另立结果档案。
- `session` 上下文为 `{ sessionId, attemptId, planId, planRevision, planStepIdByIndex: Record<number, string> }`；证据步骤可带 stepId/severity/screenshot，旧证据解析忽略这些可选字段。SessionService 从编译结果的 `stepIndexById: Record<string, number>` 反建该映射。
- CLI 新增 `--fail-on-soft-assertions`；严格软门禁 exit 1，manifest reason=`soft-assertions:<n>`。

- [ ] **Step 1: 写结果与门禁失败测试**

```js
test("native case: 软失败保持 status=passed，但 verdict/warned/证据完整", async () => {
  const outcome = await executeCase(softCase, context);
  assert.equal(outcome.result.status, "passed");
  assert.equal(outcome.result.executionVerdict, "passed-with-warnings");
  assert.deepEqual(outcome.result.assertionFailures, { hard: 0, soft: 1 });
  const evidence = readJson(evidencePath);
  assert.equal(evidence.steps[0].severity, "soft");
});

test("suite gate: 默认软警告 exit 0，--fail-on-soft-assertions exit 1且首跑原因保留", async () => {
  assert.equal((await executeSuiteBatch(runtime, defaultRequest, io)).exitCode, 0);
  const strict = await executeSuiteBatch(runtime, strictRequest, io);
  assert.equal(strict.exitCode, 1);
  assert.match(readJson(strict.manifestPath).gate.reasons.join(","), /soft-assertions:1/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/ios-native-case-runner.test.js && npm run test:file -- test/suite-run-manifest.test.js && npm run test:file -- test/suite-command.test.js`
Expected: FAIL，缺少 verdict/warned/严格门禁。

- [ ] **Step 3: 接线结果模型与证据**

传递 dependencies/onStepEvent，native run 软失败时保持 `status=passed` 但写 `executionVerdict` 和 hard/soft 计数；passed/failed testSummary 不再把 warning/skipped 当普通 passed。native finish 事件在 case-runner 包装层把当前截图写入 trace 的 `session-steps/`，并附 AX 摘要/路径；截图失败记 observation 降级，不改变测试 verdict。证据写 `session:{sessionId,attemptId,planId}`，每步写自己的 planRevision/stepId/severity，interventions 由 SessionService 追加。`SuiteRunReport`/manifest 增加 warned 与 `executionVerdict`，旧读取方字段均可选，人工裁决 `verdict` 不读写。导出安全 trace step 读取函数供 iOS LLM 增量观察复用；proxy 终态读取不得标实时。

- [ ] **Step 4: 接严格门禁与 CLI**

共享 `executeSuiteBatch` 和 task 聚合出口都计算非隔离 softFailures；默认不改变 exit code，严格时 exit 1。`RunManifestOptions` 保存开关，gate.reasons 明确软失败数。`source:"session"` 与 registration 的 sessionId/attemptId 原样落 manifest，既有人工裁决列保持 null/原值。README 使用说明留到 Task 11/12。

- [ ] **Step 5: 运行相关回归**

Run: `npm run test:file -- test/ios-native-case-runner.test.js && npm run test:file -- test/android-native-case-runner.test.js && npm run test:file -- test/suite-runner.test.js && npm run test:file -- test/suite-run-manifest.test.js && npm run test:file -- test/suite-command.test.js && npm run test:file -- test/evidence.test.js && npm run test:file -- test/parity.test.js`
Expected: PASS，旧 `optional`、proxy adherence、quarantine、retry 首跑门禁不变；旧证据无 session 字段时 parity 结果不变。

- [ ] **Step 6: 提交**

```bash
git add src/figma/design-store.ts src/figma/case-runner.ts src/figma/suite-runner.ts src/figma/suite-batch.ts src/figma/run-manifest.ts src/figma/execution-evidence.ts src/suite-command.ts test/ios-native-case-runner.test.js test/android-native-case-runner.test.js test/suite-runner.test.js test/suite-run-manifest.test.js test/suite-command.test.js test/evidence.test.js test/parity.test.js
git commit -m "feat: report soft assertion warnings and gates"
```

### Task 7: P0 前置条件与 Guided 可降级预检

**Files:**
- Create: `src/figma/session-preconditions.ts`
- Modify: `src/figma/host-preflight.ts`
- Test: `test/session-preconditions.test.js`
- Test: `test/host-preflight.test.js`

**Interfaces:**
- Produces: `Precondition`、`evaluateSessionPreconditions(input)`、`guidedHostGate(results, acceptedWarnings)`。
- `evaluateSessionPreconditions` 返回 `{ status: "ready", resetPolicy } | { status: "needs-input", issues }`；acceptedWarnings 只能包含 `insufficient-disk | unavailable`。

- [ ] **Step 1: 写前置与硬门禁失败测试**

```js
test("preconditions: 缺账号/manual 时 needs-input，确认后 ready，api.seed 明确不支持", () => {
  assert.equal(evaluate({ accountWithoutSecret }).status, "needs-input");
  assert.equal(evaluate({ manualConfirmed }).status, "ready");
  assert.equal(evaluate({ apiSeed }).issues[0].code, "unsupported-precondition");
});

test("guided host gate: 警告须逐项接受，device-not-booted 永不可绕过", () => {
  assert.equal(guidedHostGate([diskWarning], []).ok, false);
  assert.equal(guidedHostGate([diskWarning], ["insufficient-disk"]).ok, true);
  assert.equal(guidedHostGate([notBooted], ["unavailable", "insufficient-disk"]).ok, false);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/session-preconditions.test.js && npm run test:file -- test/host-preflight.test.js`
Expected: FAIL，新模块/新函数不存在。

- [ ] **Step 3: 实现前置求值与 Guided-only 风险决策**

account 只检查现有 secret alias/字段，不回显值；appReset 映射现有 ResetPolicy，真正复位仍由 case-runner 执行；manual 以带 actor/at 的确认事件为满足。api.seed/deepLink 明确 unsupported。宿主 unavailable/磁盘不足须按 code 显式接受并写风险事件；未 boot、缺设备/secret、非法 actions 等不走此豁免，也不修改 suite 既有调用。

- [ ] **Step 4: 运行测试**

Run: `npm run test:file -- test/session-preconditions.test.js && npm run test:file -- test/host-preflight.test.js && npm run test:file -- test/test-preflight.test.js`
Expected: PASS，既有 suite 预检结果不变。

- [ ] **Step 5: 提交**

```bash
git add src/figma/session-preconditions.ts src/figma/host-preflight.ts test/session-preconditions.test.js test/host-preflight.test.js
git commit -m "feat: evaluate guided session preconditions"
```

### Task 8: 本机 Session Executor、控制与确定性 Triage

**Files:**
- Create: `src/figma/session-service.ts`
- Create: `src/figma/session-result.ts`
- Test: `test/session-service.test.js`
- Test: `test/session-result.test.js`

**Interfaces:**
- Produces: `SessionService`、`getSessionService(runtime)`、`buildSessionTriage(result, evidence)`。
- `SessionService` 提供 `createSession/updatePlan/regenerateStep/start/wait/control/readSnapshot/export`；`start` 后台执行，`wait` 等终态，`control` 接收 Task 4 的 `SessionControlRequest`。
- 执行依赖可注入 `runTests`、`hostChecks`、`now/id`，测试不触真实设备/LLM。

- [ ] **Step 1: 写执行生命周期与命令失败测试**

```js
test("SessionService: needs-input 不执行；native 编译失败不自动 proxy", async () => {
  await service.createSession(missingAccount);
  assert.equal(runCalls, 0);
  await assert.rejects(() => service.start(id, { commandId: "cmd-1" }), /native-target-unconfirmed/);
  assert.equal(runCalls, 0);
});

test("SessionService: stop/retry 按能力执行，commandId 幂等且首次 gate 不洗绿", async () => {
  await service.start(id, { commandId: "start-1" });
  await service.wait(id);
  const first = await service.control(id, { commandId: "retry-1", command: { kind: "retry-case" } });
  const duplicate = await service.control(id, { commandId: "retry-1", command: { kind: "retry-case" } });
  assert.equal(duplicate.receiptId, first.receiptId);
  assert.equal((await service.readSnapshot(id)).attempts.length, 2);
  await assert.rejects(() => service.control(id, { commandId: "p1", command: { kind: "pause" } }), /unsupported-control/);
});

test("SessionService: native完成后停止保留真实结果，proxy停止当前case为cancelled/unverified", async () => {
  const native = await stopNativeAfterCurrentCase();
  assert.equal(native.session.status, "completed");
  assert.equal(native.session.stopRequested, true);
  assert.equal(native.session.result.verdict, "passed-with-warnings");
  const proxy = await stopProxyInFlightCase();
  assert.equal(proxy.session.status, "cancelled");
  assert.equal(proxy.session.result.verdict, "unverified");
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/session-service.test.js && npm run test:file -- test/session-result.test.js`
Expected: FAIL，模块不存在。

- [ ] **Step 3: 实现本机执行编排**

创建时生成/保存 Plan 并求值前置；start 再编译、检查 preflight/acceptedWarnings、创建 attempt 和物化 testsPath。调用 `executeSuiteBatch({ source:"session", registration:{ sessionId, attemptId }, retry:0 })`，native 转发只读步骤事件；iOS LLM 通过 `onTracePoll` 增量读安全 steps；proxy 只发 case 事件并在终态读 trace。native shouldAbort 仅 case 边界；P0 单 case 在完成后保留真实 verdict/evidence 并标 `stopRequested`，不伪报 cancelled/已中断。proxy 复用现有停止当前任务逻辑并映射 cancelled/unverified。每个事件立即落 sidecar，异常映射 error/unverified，崩溃/硬失败映射 completed/failed，软失败映射 warnings。

- [ ] **Step 4: 实现控制和 Triage**

stop/retry-case 前重新读 capability/session/status；retry 只在终态创建新 attempt 并固定当前 revision，commandId 返回原 receipt。其他命令返回 `unsupported-control`，revision 旧返回 `stale-plan`。`buildSessionTriage` 只使用现有 FailureClassification、trace/截图/AX 链接和确定性建议，不调用 LLM、不自动建 Jira/flaky。

- [ ] **Step 5: 运行执行与结果回归**

Run: `npm run test:file -- test/session-service.test.js && npm run test:file -- test/session-result.test.js && npm run test:file -- test/case-runner-abort.test.js`
Expected: PASS，覆盖 start/finish 事件顺序、proxy 无实时步骤、重试 attempt、重复命令、进程恢复和 secret 不落盘。

- [ ] **Step 6: 提交**

```bash
git add src/figma/session-service.ts src/figma/session-result.ts test/session-service.test.js test/session-result.test.js
git commit -m "feat: execute local guided test sessions"
```

### Task 9: Panel Session API 与同源视图

**Files:**
- Create: `src/panel/sessions.ts`
- Modify: `src/panel/actions.ts`
- Modify: `src/panel/roles.ts`
- Modify: `src/panel/web.ts`
- Modify: `src/console/shell.ts`
- Test: `test/panel-actions.test.js`
- Test: `test/panel-web.test.js`
- Test: `test/console-shell.test.js`

**Interfaces:**
- Produces: `POST /panel/api/sessions`（`create | update-plan | regenerate-step | start | control | resolve-precondition`）、`GET /panel[.json]?section=sessions`、`GET /panel[.json]?section=session&id=<id>`。
- `PanelWebDeps.sessionServiceFor?: (runtime) => SessionService`；所有写动作要求 dispatcher、既有 same-origin、项目解析和审计。

- [ ] **Step 1: 写 API 权限、陈旧 revision 与能力失败测试**

```js
test("session API: viewer/跨站拒绝；stale-plan/unsupported-control=409；重复命令不重复执行", async () => {
  assert.equal((await post(viewerRequest)).status, 403);
  assert.equal((await post(crossSiteRequest)).status, 403);
  assert.equal((await post(stalePlanRequest)).status, 409);
  assert.equal((await post(pauseProxyRequest)).status, 409);
  await post(retryCommand);
  await post(retryCommand);
  assert.equal(fakeService.attemptsCreated, 1);
});

test("session view: HTML 与 /panel.json 使用同一 Session/capabilities", async () => {
  const html = await handlePanelRequest(sessionUrl, deps);
  const json = await handlePanelRequest(sessionJsonUrl, deps);
  assert.equal(JSON.parse(json.body).session.id, "s1");
  assert.match(html.body, /完成后停止|停止当前用例/);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/panel-actions.test.js && npm run test:file -- test/panel-web.test.js`
Expected: FAIL，路由/视图不存在。

- [ ] **Step 3: 实现 action 与只读视图**

在现有项目作用域内解析 runtime/service；runtime 不可用返回 503，不伪造 Session。写动作校验 Zod payload、角色、revision 并记 `session.*` 审计，成功清缓存。`buildPanelView` 增加 sessions/session 数据，HTML/JSON 同源；Console nav/action scope 增加 sessions，viewer 只能读。

- [ ] **Step 4: 运行 API/视图/角色回归**

Run: `npm run test:file -- test/panel-actions.test.js && npm run test:file -- test/panel-web.test.js && npm run test:file -- test/console-shell.test.js && npm run test:file -- test/panel-console-actions.test.js`
Expected: PASS，既有 tasks/issues/import 路由和角色不变。

- [ ] **Step 5: 提交**

```bash
git add src/panel/sessions.ts src/panel/actions.ts src/panel/roles.ts src/panel/web.ts src/console/shell.ts test/panel-actions.test.js test/panel-web.test.js test/console-shell.test.js test/panel-console-actions.test.js
git commit -m "feat: expose guided sessions through panel APIs"
```

### Task 10: Guided Run 工作台、时间线与快捷键

**Files:**
- Create: `src/console/session-page.ts`
- Create: `src/console/session-shortcuts.ts`
- Modify: `src/panel/web.ts`
- Test: `test/session-workbench.test.js`
- Test: `test/console-a11y.test.js`

**Interfaces:**
- Produces: `renderSessionListPage(data)`、`renderSessionWorkbench(data)`、`shouldHandleSessionShortcut(input)`。
- 页面包含 Plan 结构化编辑、设备/最近证据、步骤时间线、确定性 Triage；`/panel.json` 轮询只在 running 时启用，proxy 明示“事后步骤”。

- [ ] **Step 1: 写全能力矩阵 HTML/JS 与无障碍失败测试**

```js
test("workbench: proxy 无 step 控制且标事后；native P0 只有完成后停止/case重跑", async () => {
  const proxy = await handlePanelRequest(proxySessionUrl, deps);
  for (const label of [">暂停<", ">继续<", ">重试当前步骤<"]) assert.ok(!proxy.body.includes(label));
  assert.match(proxy.body, /停止当前用例|事后步骤/);
  const native = await handlePanelRequest(nativeSessionUrl, deps);
  assert.match(native.body, /完成后停止/);
  assert.ok(!native.body.includes("重试当前步骤"));
});

test("workbench: 快捷键只处理已支持动作，输入/设备接管时不拦截", () => {
  assert.equal(shouldHandleSessionShortcut({ key: "r", tagName: "INPUT", isContentEditable: false, timelineFocused: true, deviceTakeover: false, status: "completed", capabilities: nativeP0 }), false);
  assert.equal(shouldHandleSessionShortcut({ key: " ", tagName: "DIV", isContentEditable: false, timelineFocused: true, deviceTakeover: false, status: "running", capabilities: proxyP0 }), false);
  assert.equal(shouldHandleSessionShortcut({ key: "r", tagName: "DIV", isContentEditable: false, timelineFocused: true, deviceTakeover: false, status: "completed", capabilities: nativeP0 }), true);
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/session-workbench.test.js && npm run test:file -- test/console-a11y.test.js`
Expected: FAIL，工作台/快捷键不存在。

- [ ] **Step 3: 实现非模态工作台**

编辑支持增删改、拖拽/按钮排序、单步和整体重生成，提交带 expectedRevision；running 禁止编辑，P0 无 paused 编辑。时间线展示当前步骤/状态/耗时和证据链接，缺截图显示“尚未采集”，不显示假实时画面。Triage 展示失败域、置信度、证据和建议；不调用 AI。轮询只更新数据岛/时间线，表单聚焦或页面隐藏时暂停。

- [ ] **Step 4: 实现能力驱动快捷键与可访问性**

快捷键由 capabilities 映射：Space 仅在 pause+resume 时、R 按 retryStep/retryCase 支持、S 仅在未来显式 skip 能力存在时启用；P0 不伪造 skip。输入框、textarea、contenteditable、按钮原生 Space、设备接管和辅助技术场景不拦截。提供 `?` 帮助、唯一 h1/main、focus-visible、窄屏和 reduced-motion。

- [ ] **Step 5: 运行工作台与全 Console 回归**

Run: `npm run test:file -- test/session-workbench.test.js && npm run test:file -- test/console-a11y.test.js && npm run test:file -- test/console-shell.test.js && npm run test:file -- test/panel-web.test.js`
Expected: PASS，内联脚本可解析，四种能力 profile 无非法按钮，旧导航快捷键不冲突。

- [ ] **Step 6: 提交**

```bash
git add src/console/session-page.ts src/console/session-shortcuts.ts src/panel/web.ts test/session-workbench.test.js test/console-a11y.test.js
git commit -m "feat: add guided session workbench"
```

### Task 11: 精简 Session CLI

**Files:**
- Create: `src/session-command.ts`
- Modify: `src/cli.ts`
- Modify: `README.md`
- Test: `test/session-command.test.js`
- Test: `test/cli-help.test.js`

**Interfaces:**
- Produces: `runSessionCommand(args, io)` / `printSessionUsage()`：
  - `session create [--tests <path> --case <id> | --goal <text>] --device <serial> [--engine auto|native|proxy] [--project <dir>] [--json]`
  - `session run --id <id> [--strict-soft-assertions] [--accept-risk insufficient-disk,unavailable] [--json]`
  - `session control --id <id> --kind stop|retry-case --command-id <uuid> [--json]`
  - `session show --id <id> [--json]`、`session export --id <id> --out <file>`。
- 不提供交互式编辑/局部重生成/接管；run 默认等待终态，exit 0 通过或默认软警告、1 测试失败/严格软门禁、2 用法或执行错误。

- [ ] **Step 1: 写 CLI 参数、输出和退出码失败测试**

```js
test("session CLI: create/run/show/export 复用 SessionService，软警告默认 0 严格 1", async () => {
  const created = await runSessionCommand(["create", "--goal", "登录", "--device", "emulator-1", "--json"], io);
  assert.equal(created.code, 0);
  assert.equal((await runSessionCommand(["run", "--id", "s-soft-default", "--json"], io)).code, 0);
  assert.equal((await runSessionCommand(["run", "--id", "s-soft-strict", "--strict-soft-assertions"], io)).code, 1);
  assert.equal(JSON.parse(io.json.at(-1)).session.id, "s-soft-default");
});

test("session CLI: --help 零副作用；proxy pause 不作为可用命令展示", async () => {
  const result = spawnSync(process.execPath, [cliPath, "session", "--help"], { cwd: tempDir });
  assert.equal(result.status, 0);
  assert.deepEqual(fs.readdirSync(tempDir), []);
  assert.ok(!result.stdout.includes("retry-step"));
});
```

- [ ] **Step 2: 运行测试确认失败**

Run: `npm run test:file -- test/session-command.test.js && npm run test:file -- test/cli-help.test.js`
Expected: FAIL，命令不存在。

- [ ] **Step 3: 实现 CLI 与 README 用法**

复用 `defaultBuildRuntime` 和 `getSessionService`，finally dispose；中文文本/`--json` 同源返回 Session snapshot。只暴露 stop/retry-case，非法参数 exit 2；README 增加 P0 本机范围、命令示例、软门禁、退出码和明确非目标，不写成跨机/step control 已实现。

- [ ] **Step 4: 运行 CLI 回归**

Run: `npm run test:file -- test/session-command.test.js && npm run test:file -- test/cli-help.test.js && npm run test:file -- test/session-service.test.js`
Expected: PASS，help 不创建文件、不启动设备/子进程。

- [ ] **Step 5: 提交**

```bash
git add src/session-command.ts src/cli.ts README.md test/session-command.test.js test/cli-help.test.js
git commit -m "feat: add guided session CLI"
```

### Task 12: P0 垂直验收与当前设计同步

**Files:**
- Modify: `DESIGN.md`
- Modify: `docs/接入指南.md`
- Test: `test/session-workbench.test.js`
- Test: `test/session-service.test.js`
- Test: `test/suite-run-manifest.test.js`

**Interfaces:**
- Consumes: Tasks 1–11 全部公开接口。
- Produces: 当前架构文档中的 Guided Session P0 契约，以及 native/iOS LLM/proxy 三条无设备垂直验收路径。

- [ ] **Step 1: 补齐三条端到端失败测试**

```js
test("P0 E2E: native Plan编辑→软警告→证据→重试仍保首次gate", async () => {
  const first = await runNativeGuidedFlow();
  assert.equal(first.verdict, "passed-with-warnings");
  assert.equal(first.gate.result, "pass");
  const retried = await retryCaseWithCleanFake();
  assert.equal(retried.verdict, "passed");
  assert.equal(retried.gate.attemptId, first.attemptId);
});

test("P0 E2E: iOS LLM 增量步骤与 proxy case-only 不混淆", async () => {
  assert.deepEqual((await runIosGuidedFlow()).events.map((e) => e.kind), ["case-start", "step", "case-finish"]);
  const proxy = await runProxyGuidedFlow();
  assert.ok(proxy.events.every((e) => e.kind !== "step" || e.realtime === false));
});
```

- [ ] **Step 2: 运行垂直测试确认失败并修正接口漂移**

Run: `npm run test:file -- test/session-workbench.test.js && npm run test:file -- test/session-service.test.js`
Expected: 若 Task 1–11 已完整实现则直接 PASS；若 FAIL，只修正契约/接线，不放宽断言、不新增 P1 功能。

- [ ] **Step 3: 同步当前文档**

`DESIGN.md` 在「真机执行」/「面板与可观测性」记录实际 Plan 编译、sidecar、P0 capabilities、软断言/attempt/gate、证据兼容和明确未闭环项；「工具面」加入 session CLI/API。`docs/接入指南.md` 增加本机 Guided Run 流程与排障，说明不需要 PG、跨机不可用、proxy 只有 case 级。不得把 P1/P2 写成已实现。

- [ ] **Step 4: 运行完整验证**

Run: `npm run build && npm test && npm run lint`
Expected: build exit 0；全部测试 pass；lint 0 error。若仍有仓库既有 warning，逐项确认本次未新增。

Run: `npm run audit:catches`
Expected: 不超过 `scripts/silent-catch-baseline.json`；新增 observation 降级不得成为无记录 silent catch。

- [ ] **Step 5: 检查变更范围并提交**

Run: `git status --short && git diff --check && git diff --submodule=short -- artemis`
Expected: 只有本计划文件/文档变更；`artemis` 不包含任何本任务新改动，无空白错误。

```bash
git add DESIGN.md docs/接入指南.md test/session-workbench.test.js test/session-service.test.js test/suite-run-manifest.test.js
git commit -m "docs: record guided session p0 contracts"
```
