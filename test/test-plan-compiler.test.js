import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  loadGeneratedCases,
  readTestsDocument,
  toGeneratedCase
} from "../dist/figma/design-store.js";
import { preflightGeneratedTests } from "../dist/figma/preflight.js";
import {
  compileNativePlan,
  compileProxyPlan,
  materializeCompiledCase
} from "../dist/figma/test-plan-compiler.js";
import { validateStructuredActions } from "../dist/figma/structured-actions.js";
import { planFromGeneratedCase } from "../dist/figma/test-plan-generator.js";
import { applyPlanEdit, createTestPlan } from "../dist/figma/test-plan.js";

function nativeCase(overrides = {}) {
  return {
    id: "case-login",
    name: "登录成功",
    semanticId: null,
    displayId: null,
    preconditions: [],
    taskDesc: "完成登录",
    screens: ["登录页", "首页"],
    feature: "登录",
    exploreSteps: [],
    hintScreens: [],
    scriptProvenance: { asserts: 2, explores: 0 },
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "text", value: "登录" },
        fallbackTargets: [{ kind: "resource-id", value: "btn_login" }],
        expect: {
          screen: "首页",
          hints: ["欢迎回来"],
          absent: ["登录失败"],
          timeoutMs: 2500
        },
        timeoutMs: 1500,
        optional: true,
        verify: false,
        clear: true,
        hideKeyboard: false
      },
      {
        stepIndex: 1,
        action: "type",
        target: { kind: "resource-id", value: "input_name" },
        input: { kind: "text", text: "alice" },
        expect: { hints: ["输入完成"] }
      }
    ],
    engine: "native",
    engineReason: null,
    ...overrides
  };
}

function sourceRecord(overrides = {}) {
  return {
    id: "case-source",
    name: "源用例",
    semanticId: null,
    displayId: null,
    preconditions: [],
    taskDesc: "执行源用例",
    screens: ["登录页", "首页"],
    steps: ["点击登录"],
    expectations: [{ kind: "assert", screen: "首页", hints: ["欢迎回来"] }],
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "text", value: "登录" },
        expect: { screen: "首页", hints: ["欢迎回来"] }
      }
    ],
    engine: "native",
    engineReason: null,
    feature: null,
    ...overrides
  };
}

function launchActionAssertPlan() {
  return createTestPlan({
    id: "plan-1",
    source: { intent: "登录", taskDesc: "完成登录" },
    steps: [
      { id: "s1", kind: "launch", app: "com.example.app", reset: "fresh" },
      {
        id: "s2",
        kind: "action",
        groupId: "g1",
        action: {
          instruction: "点击登录",
          structured: { action: "tap", target: { kind: "text", value: "登录" } }
        },
        confidence: 1
      },
      {
        id: "s3",
        kind: "assert",
        groupId: "g1",
        dependsOn: ["s2"],
        expectation: { screen: "首页", hints: ["欢迎回来"] },
        severity: "soft"
      }
    ]
  });
}

test("Plan compiler: assert→wait+expect，launch→reset，原子步骤下标唯一", () => {
  const plan = launchActionAssertPlan();
  const planSnapshot = structuredClone(plan);
  const compiled = compileNativePlan(plan, { sourceCase: nativeCase({ actions: [] }) });

  assert.equal(compiled.ok, true);
  assert.equal(compiled.engine, "native");
  assert.equal(compiled.lockedAppPackage, "com.example.app");
  assert.equal(compiled.resetPolicy, "fresh");
  assert.equal(compiled.generatedCase.engine, "native");
  assert.equal(
    compiled.generatedCase.actions.some(
      (action) => action.action === "tap" && action.target?.value === "launch"
    ),
    false,
    "不把 launch 伪造成 tap"
  );
  assert.equal(
    new Set(compiled.generatedCase.actions.map((action) => action.stepIndex)).size,
    compiled.generatedCase.actions.length
  );
  assert.deepEqual(compiled.dependencies, [{ stepIndex: 1, dependsOn: [0] }]);
  assert.deepEqual(compiled.stepIndexById, { s2: 0, s3: 1 });
  assert.deepEqual(compiled.generatedCase.actions[0], {
    stepIndex: 0,
    action: "tap",
    target: { kind: "text", value: "登录" }
  });
  assert.equal(compiled.generatedCase.actions[1].action, "wait");
  assert.deepEqual(compiled.generatedCase.actions[1].expect, {
    screen: "首页",
    hints: ["欢迎回来"],
    severity: "soft"
  });
  assert.deepEqual(plan, planSnapshot, "编译不得改写 Plan");
});

test("Plan compiler: 未确认 target/运行中 manual 拒绝 native，不自动 proxy", () => {
  const highLevelPlan = createTestPlan({
    id: "plan-high-level",
    source: { intent: "登录" },
    steps: [
      {
        id: "s1",
        kind: "action",
        action: { instruction: "点击登录" },
        confidence: 0.5
      }
    ]
  });
  const unconfirmed = compileNativePlan(highLevelPlan, {});
  assert.equal(unconfirmed.ok, false);
  assert.deepEqual(unconfirmed.issues, [{ code: "native-target-unconfirmed", stepId: "s1" }]);
  assert.equal("taskDesc" in unconfirmed, false, "失败不返回 proxy 输入");
  assert.equal("generatedCase" in unconfirmed, false);

  const manualPlan = createTestPlan({
    id: "plan-manual",
    source: { intent: "登录" },
    steps: [
      { id: "s1", kind: "manual", instruction: "输入验证码" },
      {
        id: "s2",
        kind: "action",
        action: {
          instruction: "点击登录",
          structured: { action: "tap", target: { kind: "text", value: "登录" } }
        },
        confidence: 1
      }
    ]
  });
  const manual = compileNativePlan(manualPlan, {});
  assert.equal(manual.ok, false);
  assert.equal(manual.issues[0].code, "manual-requires-checkpoint");
  assert.equal(manual.issues[0].stepId, "s1");

  const completed = compileNativePlan(manualPlan, { completedManualStepIds: ["s1"] });
  assert.equal(completed.ok, true);
  assert.deepEqual(completed.stepIndexById, { s2: 0 });
  assert.equal(completed.generatedCase.actions.length, 1);
});

test("Plan compiler: 未编辑既有 case 的 actions golden roundtrip 不变（含非连续 stepIndex）", () => {
  const sourceCase = nativeCase({
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "text", value: "登录" },
        expect: { screen: "首页", hints: ["欢迎回来"] }
      },
      {
        stepIndex: 2,
        action: "type",
        target: { kind: "resource-id", value: "input_name" },
        input: { kind: "text", text: "alice" },
        expect: { hints: ["输入完成"], timeoutMs: 900 }
      }
    ],
    steps: ["打开登录页", "浏览首页", "输入姓名"]
  });
  const plan = planFromGeneratedCase(sourceCase, { planId: "plan-golden" });
  const planSnapshot = structuredClone(plan);
  const sourceSnapshot = structuredClone(sourceCase);

  const compiled = compileNativePlan(plan, { sourceCase });
  assert.equal(compiled.ok, true);
  assert.deepEqual(compiled.generatedCase.actions, sourceCase.actions);
  assert.deepEqual(compiled.stepIndexById, { s1: 0, s3: 2 });
  assert.deepEqual(compiled.dependencies, []);
  assert.deepEqual(plan, planSnapshot);
  assert.deepEqual(sourceCase, sourceSnapshot);
});

test("Plan compiler: 源 case 的 soft expect 经 Plan/编译/校验 round-trip 不丢失", () => {
  const sourceCase = nativeCase({
    scriptProvenance: { asserts: 1, explores: 0 },
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "text", value: "登录" },
        expect: { screen: "首页", hints: ["欢迎回来"], severity: "soft" }
      }
    ]
  });
  const plan = planFromGeneratedCase(sourceCase, { planId: "plan-soft" });
  const assertStep = plan.steps.find((step) => step.kind === "assert");
  assert.equal(assertStep.severity, "soft");
  assert.equal(assertStep.expectation.severity, "soft");

  const compiled = compileNativePlan(plan, {});
  assert.equal(compiled.ok, true);
  const compiledAssert = compiled.generatedCase.actions.find(
    (action) => action.expect !== undefined
  );
  assert.equal(compiledAssert.expect.severity, "soft");
  const validated = validateStructuredActions(
    compiled.generatedCase.actions,
    compiled.generatedCase.actions.length
  );
  assert.deepEqual(validated.errors, []);
  assert.equal(
    validated.actions.find((action) => action.expect !== undefined).expect.severity,
    "soft"
  );

  const projected = planFromGeneratedCase(compiled.generatedCase, {
    planId: "plan-soft-roundtrip"
  });
  const projectedAssert = projected.steps.find((step) => step.kind === "assert");
  assert.equal(projectedAssert.severity, "soft");
  assert.equal(projectedAssert.expectation.severity, "soft");

  const fast = compileNativePlan(plan, { sourceCase });
  assert.equal(fast.ok, true);
  assert.deepEqual(fast.generatedCase.actions, sourceCase.actions);
  assert.equal(fast.generatedCase.actions[0].expect.severity, "soft");
});

test("Plan compiler: 非 native/不完整 source 不进入 fast path，显式 native-source-incomplete", () => {
  for (const record of [
    sourceRecord({ engine: "artemis", engineReason: "explore-step" }),
    sourceRecord({ engine: "artemis", engineReason: null }),
    sourceRecord({ engine: null, engineReason: null }),
    sourceRecord({ engine: "native", engineReason: "actions-incomplete" }),
    sourceRecord({ engine: "artemis", engineReason: "prelude-unsupported" }),
    sourceRecord({
      expectations: [
        { kind: "assert", screen: "首页", hints: ["欢迎回来"] },
        { kind: "assert", screen: "首页", hints: ["欢迎回来"] }
      ]
    }),
    sourceRecord({
      actions: [
        {
          stepIndex: 0,
          action: "tap",
          target: { kind: "text", value: "登录" }
        }
      ]
    })
  ]) {
    const sourceCase = toGeneratedCase(record);
    const plan = planFromGeneratedCase(sourceCase, { planId: "plan-source-gate" });
    const compiled = compileNativePlan(plan, { sourceCase });
    assert.equal(compiled.ok, false);
    assert.ok(
      compiled.issues.some((issue) => issue.code === "native-source-incomplete"),
      `应拒绝非 native/不完整 source：${record.engineReason ?? record.engine}`
    );
  }

  const nativeSource = toGeneratedCase(
    sourceRecord({
      expectations: [
        { kind: "assert", screen: "登录页", hints: ["登录"] },
        { kind: "assert", screen: "首页", hints: ["欢迎回来"] }
      ],
      actions: [
        {
          stepIndex: 0,
          action: "tap",
          target: { kind: "text", value: "进入登录" },
          expect: { screen: "登录页", hints: ["登录"] }
        },
        {
          stepIndex: 1,
          action: "tap",
          target: { kind: "text", value: "登录" },
          expect: { screen: "首页", hints: ["欢迎回来"] }
        }
      ],
      steps: ["进入登录页", "点击登录"]
    })
  );
  const nativeCompiled = compileNativePlan(
    planFromGeneratedCase(nativeSource, { planId: "plan-source-native" }),
    { sourceCase: nativeSource }
  );
  assert.equal(nativeCompiled.ok, true);
  assert.deepEqual(nativeCompiled.generatedCase.actions, nativeSource.actions);
});

test("Plan compiler: 未编辑 source 的 dependencies 在 fast path 与物化中保留", () => {
  const dependencies = [{ stepIndex: 1, dependsOn: [0] }];
  const sourceCase = toGeneratedCase(
    sourceRecord({
      expectations: [
        { kind: "assert", screen: "登录页", hints: ["登录"] },
        { kind: "assert", screen: "首页", hints: ["欢迎回来"] }
      ],
      actions: [
        {
          stepIndex: 0,
          action: "tap",
          target: { kind: "text", value: "进入登录" },
          expect: { screen: "登录页", hints: ["登录"] }
        },
        {
          stepIndex: 1,
          action: "tap",
          target: { kind: "text", value: "登录" },
          expect: { screen: "首页", hints: ["欢迎回来"] }
        }
      ],
      steps: ["进入登录页", "点击登录"],
      dependencies
    })
  );
  assert.deepEqual(sourceCase.dependencies, dependencies);
  const compiled = compileNativePlan(
    planFromGeneratedCase(sourceCase, { planId: "plan-source-deps" }),
    { sourceCase }
  );
  assert.equal(compiled.ok, true);
  assert.deepEqual(compiled.dependencies, dependencies);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aos-test-plan-deps-"));
  try {
    materializeCompiledCase(compiled, path.join(tmp, "design"));
    const loaded = loadGeneratedCases(tmp);
    assert.ok(loaded);
    assert.deepEqual(loaded[0].dependencies, dependencies);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Plan compiler: 绕过 schema 的未知/前向依赖 ID 显式拒绝，不静默丢弃", () => {
  const missing = structuredClone(launchActionAssertPlan());
  missing.steps[2].dependsOn = ["missing-step"];
  const unresolved = compileNativePlan(missing, {});
  assert.equal(unresolved.ok, false);
  assert.deepEqual(unresolved.issues, [
    { code: "dependency-unresolved", stepId: "s3" }
  ]);

  const forward = structuredClone(launchActionAssertPlan());
  forward.steps[1].dependsOn = ["s3"];
  const forwardResult = compileNativePlan(forward, {});
  assert.equal(forwardResult.ok, false);
  assert.deepEqual(forwardResult.issues, [
    { code: "dependency-unresolved", stepId: "s2" }
  ]);
});

test("Plan compiler: 组内 assert 各占唯一下标并显式生成依赖", () => {
  const sourceCase = nativeCase();
  const plan = planFromGeneratedCase(sourceCase, { planId: "plan-projected" });
  const compiled = compileNativePlan(plan, {});

  assert.equal(compiled.ok, true);
  assert.deepEqual(
    compiled.generatedCase.actions.map((action) => action.action),
    ["tap", "wait", "type", "wait"]
  );
  assert.deepEqual(compiled.dependencies, [
    { stepIndex: 1, dependsOn: [0] },
    { stepIndex: 3, dependsOn: [2] }
  ]);
  assert.deepEqual(compiled.stepIndexById, { s1: 0, s2: 1, s3: 2, s4: 3 });
  assert.equal(compiled.generatedCase.actions[1].expect.severity, "hard");
  assert.equal(compiled.generatedCase.actions[1].expect.screen, "首页");
});

test("Plan compiler: 非法 structured/空断言 fail-closed", () => {
  const invalidTap = createTestPlan({
    id: "plan-invalid-tap",
    source: { intent: "登录" },
    steps: [
      {
        id: "s1",
        kind: "action",
        action: { instruction: "点击登录", structured: { action: "tap" } },
        confidence: 1
      }
    ]
  });
  const invalid = compileNativePlan(invalidTap, {});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.issues[0].code, "native-invalid-action");
  assert.equal(invalid.issues[0].stepId, "s1");

  const emptyAssert = createTestPlan({
    id: "plan-empty-assert",
    source: { intent: "登录" },
    steps: [{ id: "s1", kind: "assert", expectation: {} }]
  });
  const empty = compileNativePlan(emptyAssert, {});
  assert.equal(empty.ok, false);
  assert.deepEqual(empty.issues, [{ code: "native-assert-empty", stepId: "s1" }]);
});

test("Plan compiler: proxy 复用未编辑 case 的 taskDesc，编辑后显式记录丢失", () => {
  const sourceCase = nativeCase({ taskDesc: "打开登录页并确认进入首页" });
  const projected = planFromGeneratedCase(sourceCase, { planId: "plan-proxy-source" });
  const reused = compileProxyPlan(projected, { sourceCase });
  assert.equal(reused.ok, true);
  assert.equal(reused.engine, "proxy");
  assert.equal(reused.taskDesc, sourceCase.taskDesc);
  assert.ok(
    reused.losses.some(
      (loss) => loss.code === "structured-action-flattened" && loss.stepId === "s1"
    )
  );
  assert.ok(
    reused.losses.some(
      (loss) => loss.code === "assertion-severity-flattened" && loss.stepId === "s2"
    )
  );
  assert.ok(
    reused.losses.some((loss) => loss.code === "dependency-flattened" && loss.stepId === "s2")
  );
  assert.ok(reused.losses.some((loss) => loss.code === "manual-not-confirmed") === false);
  assert.deepEqual(reused.generatedCase.actions, []);
  assert.equal(reused.generatedCase.engine, "artemis");

  const edited = compileProxyPlan(launchActionAssertPlan(), {});
  assert.equal(edited.ok, true);
  assert.match(edited.taskDesc, /完成登录/);
  assert.match(edited.taskDesc, /启动应用「com\.example\.app」/);
  assert.match(edited.taskDesc, /点击登录/);
  assert.match(edited.taskDesc, /尽量满足/);
  assert.ok(
    edited.losses.some(
      (loss) => loss.code === "structured-action-flattened" && loss.stepId === "s2"
    )
  );
  assert.ok(
    edited.losses.some(
      (loss) => loss.code === "assertion-severity-flattened" && loss.stepId === "s3"
    )
  );
  assert.ok(
    edited.losses.some((loss) => loss.code === "dependency-flattened" && loss.stepId === "s3")
  );
  assert.equal(
    edited.losses.some((loss) => loss.code === "manual-not-confirmed"),
    false
  );
});

test("Plan compiler: proxy 重建编辑计划时剥离陈旧 AOS-EXPECT 并登记 loss", () => {
  const aosExpect =
    '脚本断言（供 iOS 执行器自动核对，执行时无需处理）：【AOS-EXPECT】{"start":{"screen":"登录页","hints":["登录"]},"steps":[{"index":1,"screen":"首页","hints":["欢迎回来"],"kind":"assert"}]}';
  const sourceCase = nativeCase({
    taskDesc: `【设计流程端到端验证】登录成功\n开始前：打开应用并停留在「登录页」页。\n${aosExpect}`
  });
  const plan = planFromGeneratedCase(sourceCase, { planId: "plan-aos-expect" });
  const edited = applyPlanEdit(plan, {
    expectedRevision: 1,
    steps: plan.steps.map((step, index) =>
      index === 0 && step.kind === "action"
        ? { ...step, action: { ...step.action, instruction: "点击登录按钮" } }
        : step
    )
  });

  const compiled = compileProxyPlan(edited, { sourceCase });
  assert.equal(compiled.taskDesc.includes("【AOS-EXPECT】"), false);
  assert.match(compiled.taskDesc, /【设计流程端到端验证】登录成功/);
  assert.match(compiled.taskDesc, /点击登录按钮/);
  assert.ok(compiled.losses.some((loss) => loss.code === "aos-expect-stripped"));
});

test("Plan compiler: 物化写入 attempt 目录，源 tests.json 保持不变", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aos-test-plan-compiler-"));
  try {
    const sourceDir = path.join(tmp, "source", "design");
    fs.mkdirSync(sourceDir, { recursive: true });
    const sourceTests = path.join(sourceDir, "tests.json");
    const sourceBody = '{"source":"untouched"}\n';
    fs.writeFileSync(sourceTests, sourceBody);

    const compiled = compileNativePlan(planFromGeneratedCase(nativeCase(), { planId: "plan-materialize" }), {});
    assert.equal(compiled.ok, true);
    const attemptConfigDir = path.join(tmp, "attempts", "a1");
    const materialized = materializeCompiledCase(compiled, path.join(attemptConfigDir, "design"));
    assert.equal(materialized.testsPath, path.join(attemptConfigDir, "design", "tests.json"));
    assert.equal(fs.readFileSync(sourceTests, "utf8"), sourceBody, "源 tests.json 不被修改");

    const document = readTestsDocument(attemptConfigDir);
    assert.ok(document);
    assert.equal(document.records.length, 1);
    const record = document.records[0];
    assert.equal(record.engine, "native");
    assert.equal(record.taskDesc, "完成登录");
    assert.deepEqual(record.actions, compiled.generatedCase.actions);
    assert.deepEqual(record.dependencies, compiled.dependencies);
    assert.equal(record.steps.length, record.expectations.length);
    assert.equal(record.steps.length, compiled.generatedCase.actions.length);
    assert.deepEqual(record.expectations[0], { kind: "assert" });
    assert.equal(record.expectations[1].kind, "assert");
    assert.equal(record.expectations[1].screen, "首页");
    const loaded = loadGeneratedCases(attemptConfigDir);
    assert.ok(loaded);
    assert.deepEqual(loaded[0].dependencies, compiled.dependencies);

    assert.throws(
      () => materializeCompiledCase(compiled, path.join(attemptConfigDir, "design")),
      /attempt-tests-exists/
    );
    assert.equal(fs.readFileSync(sourceTests, "utf8"), sourceBody, "重复物化也不触碰源文件");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Plan compiler: 编辑后的 native Plan 物化后通过 preflight 结构化动作门禁", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aos-test-plan-preflight-"));
  try {
    const sourceCase = nativeCase();
    const projected = planFromGeneratedCase(sourceCase, { planId: "plan-edited-preflight" });
    const edited = applyPlanEdit(projected, {
      expectedRevision: 1,
      steps: projected.steps.map((step, index) =>
        index === 0 && step.kind === "action"
          ? { ...step, action: { ...step.action, instruction: "点击页面上的登录按钮" } }
          : step
      )
    });
    const compiled = compileNativePlan(edited, { sourceCase });
    assert.equal(compiled.ok, true);
    assert.deepEqual(
      compiled.generatedCase.actions.map((action) => action.action),
      ["tap", "wait", "type", "wait"]
    );

    const configDir = path.join(tmp, "attempt", "a1");
    materializeCompiledCase(compiled, path.join(configDir, "design"));
    const report = preflightGeneratedTests(configDir);
    assert.ok(report);
    assert.deepEqual(report.structuredActions.errors, []);
    assert.equal(report.structuredActions.native, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Plan compiler: proxy 物化只写 taskDesc 与 artemis 引擎", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aos-test-plan-compiler-proxy-"));
  try {
    const compiled = compileProxyPlan(launchActionAssertPlan(), {});
    const configDir = path.join(tmp, "attempt", "a1");
    const materialized = materializeCompiledCase(compiled, path.join(configDir, "design"));
    const document = readTestsDocument(configDir);
    assert.ok(document);
    const record = document.records[0];
    assert.equal(record.engine, "artemis");
    assert.match(record.taskDesc ?? "", /点击登录/);
    assert.deepEqual(record.actions, []);
    assert.equal(document.rawFlows[0].dependencies, undefined);
    assert.equal(fs.existsSync(materialized.testsPath), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
