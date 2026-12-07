import assert from "node:assert/strict";
import test from "node:test";

import {
  applyPlanEdit,
  createTestPlan,
  testIntentSchema,
  testPlanSchema
} from "../dist/figma/test-plan.js";

const assertStep = { id: "s1", kind: "assert", expectation: { screen: "首页" } };
const waitStep = {
  id: "s2",
  kind: "wait",
  condition: { timeoutMs: 5000, expect: { hints: ["已登录"] } }
};
const actionStep = {
  id: "s0",
  kind: "action",
  action: {
    instruction: "点击登录按钮",
    structured: { action: "tap", target: { kind: "text", value: "登录" } }
  },
  confidence: 0.9,
  recovery: { kind: "fallback-targets", maxAttempts: 2 }
};

function planInput(steps, overrides = {}) {
  return {
    id: "p1",
    revision: 1,
    source: { intent: "登录" },
    steps,
    ...overrides
  };
}

test("TestPlan: 缺省 hard、稳定 stepId、revision 递增", () => {
  const plan = createTestPlan({
    id: "p1",
    source: { intent: "登录" },
    steps: [assertStep]
  });
  const snapshot = structuredClone(plan);
  assert.equal(plan.revision, 1);
  assert.equal(plan.steps[0].severity, "hard");

  const edited = applyPlanEdit(plan, {
    expectedRevision: 1,
    steps: [assertStep, waitStep]
  });
  assert.equal(edited.id, "p1");
  assert.equal(edited.revision, 2);
  assert.equal(edited.steps[0].id, assertStep.id);
  assert.equal(edited.steps[0].severity, "hard");
  assert.equal(edited.steps[1].id, waitStep.id);

  assert.deepEqual(plan, snapshot);
  assert.notEqual(edited.steps[0], plan.steps[0]);

  const pruned = applyPlanEdit(edited, {
    expectedRevision: 2,
    steps: [edited.steps[1]]
  });
  assert.equal(pruned.revision, 3);
  assert.deepEqual(pruned.steps.map((step) => step.id), ["s2"]);

  const cleared = applyPlanEdit(pruned, { expectedRevision: 3, steps: [] });
  assert.equal(cleared.revision, 4);
  assert.deepEqual(cleared.steps, []);
});

test("TestPlan: 重复 id、前向依赖、环、缺失引用、非法 recovery、未知 fallback 均拒绝", () => {
  const duplicateIds = planInput([waitStep, { ...waitStep }]);
  const forwardDependency = planInput([
    { id: "s1", kind: "wait", condition: {}, dependsOn: ["s2"] },
    waitStep
  ]);
  const cyclicDependency = planInput([
    { id: "a", kind: "wait", condition: {}, dependsOn: ["b"] },
    { id: "b", kind: "wait", condition: {}, dependsOn: ["c"] },
    { id: "c", kind: "wait", condition: {}, dependsOn: ["a"] }
  ]);
  const missingDependency = planInput([
    { id: "s1", kind: "wait", condition: {}, dependsOn: ["missing"] }
  ]);
  const selfDependency = planInput([
    { id: "s1", kind: "wait", condition: {}, dependsOn: ["s1"] }
  ]);
  const attempts4 = planInput([
    { ...actionStep, recovery: { kind: "fallback-targets", maxAttempts: 4 } }
  ]);
  const llmAttempts2 = planInput([
    {
      ...actionStep,
      recovery: { kind: "llm-relocate", maxAttempts: 2, requirePostcondition: true }
    }
  ]);
  const llmUnverified = planInput([
    {
      ...actionStep,
      recovery: { kind: "llm-relocate", maxAttempts: 1, requirePostcondition: false }
    }
  ]);
  const unknownFallback = planInput([
    { ...assertStep, fallback: { kind: "skip" } }
  ]);
  const unknownRecovery = planInput([
    { ...actionStep, recovery: { kind: "fallback-targets", maxAttempts: 1, retry: true } }
  ]);

  for (const input of [
    duplicateIds,
    forwardDependency,
    cyclicDependency,
    missingDependency,
    selfDependency,
    attempts4,
    llmAttempts2,
    llmUnverified,
    unknownFallback,
    unknownRecovery
  ]) {
    assert.throws(() => testPlanSchema.parse(input));
  }

  const plan = createTestPlan({
    id: "p1",
    source: { intent: "登录" },
    steps: [assertStep]
  });
  assert.throws(
    () => applyPlanEdit(plan, { expectedRevision: 0, steps: [] }),
    /stale-plan/
  );
  assert.throws(
    () => applyPlanEdit(plan, { expectedRevision: 2, steps: [] }),
    /stale-plan/
  );
});

test("TestPlan: assert expectation 接受可选 severity 且与步骤 severity 独立", () => {
  const plan = createTestPlan({
    id: "p1",
    source: { intent: "登录" },
    steps: [
      {
        id: "s1",
        kind: "assert",
        expectation: { screen: "首页", severity: "soft" },
        severity: "soft"
      }
    ]
  });
  assert.equal(plan.steps[0].severity, "soft");
  assert.equal(plan.steps[0].expectation.severity, "soft");
});

test("TestPlan: 五种步骤、groupId 与引用之前步骤可通过", () => {
  const plan = testPlanSchema.parse(
    planInput(
      [
        {
          id: "launch",
          kind: "launch",
          app: "com.example.app",
          reset: "app-internal-reset"
        },
        actionStep,
        {
          id: "s1",
          kind: "assert",
          expectation: { hints: ["下单成功"], absent: ["失败"] },
          severity: "soft",
          groupId: "g1",
          dependsOn: ["launch", "s0"]
        },
        waitStep,
        { id: "manual", kind: "manual", instruction: "人工确认支付结果" }
      ],
      { revision: 3, source: { intent: "下单", taskDesc: "完成一次下单" } }
    )
  );

  assert.deepEqual(plan.steps.map((step) => step.kind), [
    "launch",
    "action",
    "assert",
    "wait",
    "manual"
  ]);
  assert.equal(plan.revision, 3);
  assert.equal(plan.source.taskDesc, "完成一次下单");
  assert.equal(plan.steps[1].action.structured.target.value, "登录");
  assert.equal(plan.steps[1].recovery.maxAttempts, 2);
  assert.equal(plan.steps[2].severity, "soft");
  assert.equal(plan.steps[2].groupId, "g1");
  assert.deepEqual(plan.steps[2].dependsOn, ["launch", "s0"]);
  assert.equal(plan.steps[3].condition.expect.hints[0], "已登录");
});

test("TestPlan: 未知字段（含 structured.expect）严格拒绝", () => {
  assert.throws(() =>
    testPlanSchema.parse(planInput([{ ...waitStep, unexpected: true }]))
  );
  assert.throws(() =>
    testPlanSchema.parse(
      planInput([
        {
          ...actionStep,
          action: {
            instruction: "点击登录按钮",
            structured: {
              action: "tap",
              target: { kind: "text", value: "登录" },
              expect: { screen: "首页" }
            }
          }
        }
      ])
    )
  );
  assert.throws(() =>
    testPlanSchema.parse({
      ...planInput([waitStep]),
      extra: "unknown"
    })
  );
  assert.throws(() =>
    testPlanSchema.parse(
      planInput([waitStep], { source: { intent: "登录", extra: true } })
    )
  );
  assert.throws(() =>
    createTestPlan({
      id: "p1",
      source: { intent: "登录" },
      steps: [waitStep],
      fallback: { kind: "skip" }
    })
  );
});

test("TestIntent: 平台必填、dataNeeds 可判别、未知风险拒绝", () => {
  const intent = testIntentSchema.parse({
    goal: "登录",
    platforms: ["android", "ios"],
    dataNeeds: [
      { kind: "account", alias: "login" },
      { kind: "appReset", mode: "fresh" },
      { kind: "manual", instruction: "准备验证码" }
    ],
    risk: "high",
    assertions: ["登录后进入首页"]
  });
  assert.deepEqual(intent.platforms, ["android", "ios"]);
  assert.equal(intent.dataNeeds.length, 3);

  assert.throws(() => testIntentSchema.parse({ goal: "登录" }));
  assert.throws(() => testIntentSchema.parse({ goal: "登录", platforms: [] }));
  assert.throws(() =>
    testIntentSchema.parse({ goal: "登录", platforms: ["web"] })
  );
  assert.throws(() =>
    testIntentSchema.parse({ goal: "登录", platforms: ["android"], risk: "urgent" })
  );
  assert.throws(() =>
    testIntentSchema.parse({
      goal: "登录",
      platforms: ["android"],
      dataNeeds: [{ kind: "api.seed", request: {} }]
    })
  );
});
