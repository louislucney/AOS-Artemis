import assert from "node:assert/strict";
import test from "node:test";

import { createTestPlan } from "../dist/figma/test-plan.js";
import {
  generateTestPlan,
  planFromGeneratedCase,
  regenerateTestPlanStep
} from "../dist/figma/test-plan-generator.js";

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
    scriptProvenance: { asserts: 1, explores: 0 },
    actions: [
      {
        stepIndex: 0,
        action: "tap",
        target: { kind: "text", value: "登录" },
        fallbackTargets: [{ kind: "resource-id", value: "btn_login" }],
        expect: {
          screen: "首页",
          hints: [" 欢迎回来 "],
          absent: [" 登录失败 "],
          timeoutMs: 2500.5
        },
        timeoutMs: 1500.5,
        optional: true,
        verify: false,
        clear: true,
        hideKeyboard: false
      },
      {
        stepIndex: 1,
        action: "type",
        target: { kind: "resource-id", value: "input_name" },
        input: { kind: "text", text: "  alice  " },
        expect: { hints: ["输入完成"] }
      }
    ],
    engine: "native",
    engineReason: null,
    ...overrides
  };
}

function editablePlan() {
  return createTestPlan({
    id: "p1",
    source: { intent: "登录" },
    steps: [
      {
        id: "s1",
        kind: "action",
        action: {
          instruction: "点击登录",
          structured: { action: "tap", target: { kind: "text", value: "登录" } }
        },
        confidence: 1
      },
      { id: "s2", kind: "manual", instruction: "输入验证码" },
      {
        id: "s3",
        kind: "assert",
        expectation: { screen: "首页" },
        dependsOn: ["s1"]
      }
    ]
  });
}

test("Plan generation: 既有 actions 确定性映射，不调用 LLM，不伪造 launch", async () => {
  let chatCalls = 0;
  const plan = await generateTestPlan(
    { sourceCase: nativeCase(), planId: "p1" },
    {
      chat: async () => {
        chatCalls += 1;
        throw new Error("不应调用 LLM");
      }
    }
  );

  assert.equal(chatCalls, 0);
  assert.equal(plan.id, "p1");
  assert.equal(plan.revision, 1);
  assert.equal(plan.source.intent, "登录成功");
  assert.equal(plan.source.taskDesc, "完成登录");
  assert.deepEqual(plan.steps.map((step) => step.kind), [
    "action",
    "assert",
    "action",
    "assert"
  ]);
  assert.equal(plan.steps.some((step) => step.kind === "launch"), false);

  const [tap, tapAssert, typed, typedAssert] = plan.steps;
  assert.equal(tap.groupId, tapAssert.groupId);
  assert.deepEqual(tapAssert.dependsOn, [tap.id]);
  assert.equal(tapAssert.severity, "hard");
  assert.deepEqual(tap.action.structured, {
    action: "tap",
    target: { kind: "text", value: "登录" },
    fallbackTargets: [{ kind: "resource-id", value: "btn_login" }],
    timeoutMs: 1500.5,
    optional: true,
    verify: false,
    clear: true,
    hideKeyboard: false
  });
  assert.deepEqual(tapAssert.expectation, {
    screen: "首页",
    hints: [" 欢迎回来 "],
    absent: [" 登录失败 "],
    timeoutMs: 2500.5
  });
  assert.equal(typed.groupId, typedAssert.groupId);
  assert.deepEqual(typedAssert.dependsOn, [typed.id]);
  assert.equal(typed.action.structured.input.text, "  alice  ");
  assert.equal(Object.hasOwn(tap.action.structured, "expect"), false);
  assert.equal(typed.action.structured.action, "type");
});

test("Plan generation: 既有 soft expect 映射为 soft assert，缺省 hard", () => {
  const plan = planFromGeneratedCase(
    nativeCase({
      actions: [
        {
          stepIndex: 0,
          action: "tap",
          target: { kind: "text", value: "登录" },
          expect: { screen: "首页", severity: "soft" }
        },
        {
          stepIndex: 1,
          action: "tap",
          target: { kind: "text", value: "首页" },
          expect: { hints: ["首页"] }
        }
      ]
    }),
    { planId: "p-soft" }
  );
  const asserts = plan.steps.filter((step) => step.kind === "assert");
  assert.equal(asserts[0].severity, "soft");
  assert.equal(asserts[0].expectation.severity, "soft");
  assert.equal(asserts[1].severity, "hard");
  assert.equal(Object.hasOwn(asserts[1].expectation, "severity"), false);
});

test("Plan generation: input.text 前后空格与小数 timeout 原样保留", () => {
  const plan = planFromGeneratedCase(nativeCase(), { planId: "p1" });
  const actions = plan.steps.filter((step) => step.kind === "action");
  const typed = actions.find((step) => step.action.structured?.action === "type");

  assert.equal(typed.action.structured.input.text, "  alice  ");
  assert.equal(actions[0].action.structured.timeoutMs, 1500.5);
  const assertStep = plan.steps.find((step) => step.kind === "assert");
  assert.equal(assertStep.expectation.timeoutMs, 2500.5);
  assert.deepEqual(assertStep.expectation.hints, [" 欢迎回来 "]);
  assert.deepEqual(assertStep.expectation.absent, [" 登录失败 "]);

  const whitespace = planFromGeneratedCase(
    nativeCase({
      actions: [
        {
          stepIndex: 0,
          action: "type",
          target: { kind: "resource-id", value: "input_name" },
          input: { kind: "text", text: "   " }
        }
      ]
    }),
    { planId: "p2" }
  );
  assert.equal(whitespace.steps[0].action.structured.input.text, "   ");
});

test("Plan generation: 无 actions 的既有用例不伪造步骤", () => {
  const plan = planFromGeneratedCase(
    nativeCase({ actions: [], taskDesc: "" }),
    { planId: "p1" }
  );
  assert.deepEqual(plan.steps, []);
  assert.equal(plan.source.intent, "登录成功");
  assert.equal(plan.source.taskDesc, undefined);
});

test("Plan generation: 任意 goal 只产生高层步骤，selector/postcondition 一律拒绝", async () => {
  const prompts = [];
  const chat = async (messages) => {
    prompts.push(messages);
    return JSON.stringify({
      steps: [
        { kind: "action", instruction: "打开登录页" },
        { kind: "manual", instruction: "人工输入验证码" }
      ]
    });
  };

  const plan = await generateTestPlan(
    { goal: " 登录 ", taskDesc: " 使用测试账号 " },
    { chat }
  );

  assert.match(plan.id, /^plan-[0-9a-f]{12}$/);
  assert.equal(plan.revision, 1);
  assert.equal(plan.source.intent, "登录");
  assert.equal(plan.source.taskDesc, "使用测试账号");
  assert.deepEqual(plan.steps.map((step) => step.kind), ["action", "manual"]);
  assert.deepEqual(plan.steps[0].action, { instruction: "打开登录页" });
  assert.equal(plan.steps[0].confidence, 0.5);
  assert.equal(plan.steps[0].action.structured, undefined);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0][0].content, /只输出 JSON/);
  assert.match(prompts[0][1].content, /登录/);
  assert.match(prompts[0][1].content, /使用测试账号/);

  for (const forged of [
    {
      steps: [
        {
          kind: "action",
          instruction: "点击登录",
          structured: {
            action: "tap",
            target: { kind: "text", value: "登录" }
          }
        }
      ]
    },
    { steps: [{ kind: "action", instruction: "点击登录", postcondition: "进入首页" }] },
    { steps: [{ kind: "assert", instruction: "看到首页" }] }
  ]) {
    await assert.rejects(
      generateTestPlan(
        { goal: "登录", planId: "p-forged" },
        { chat: async () => JSON.stringify(forged) }
      ),
      /plan-generation-invalid/
    );
  }
});

test("Plan generation: 坏 JSON/空步骤/未知结构返回 plan-generation-invalid", async () => {
  for (const raw of [
    "bad-json",
    "{}",
    '{"steps":[]}',
    '{"steps":"nope"}',
    '{"steps":[{"kind":"wait","instruction":"等一秒"}]}'
  ]) {
    await assert.rejects(
      generateTestPlan({ goal: "登录", planId: "p1" }, { chat: async () => raw }),
      /plan-generation-invalid/
    );
  }
});

test("Plan generation: chat 缺失或调用失败返回 plan-generation-unavailable", async () => {
  await assert.rejects(
    generateTestPlan({ goal: "登录", planId: "p1" }, {}),
    /plan-generation-unavailable/
  );
  await assert.rejects(
    generateTestPlan(
      { goal: "登录", planId: "p1" },
      {
        chat: async () => {
          throw new Error("network down");
        }
      }
    ),
    /plan-generation-unavailable/
  );
});

test("Plan 局部重生成: 只替换目标步骤内容并保留 stepId、其他步骤与 revision 契约", async () => {
  const plan = editablePlan();
  const snapshot = structuredClone(plan);
  let chatCalls = 0;

  const regenerated = await regenerateTestPlanStep(
    plan,
    { stepId: "s2", instruction: "改写", expectedRevision: 1 },
    {
      chat: async (messages) => {
        chatCalls += 1;
        assert.match(messages.at(-1).content, /s2/);
        return JSON.stringify({ instruction: "手动输入短信验证码" });
      }
    }
  );

  assert.equal(chatCalls, 1);
  assert.equal(regenerated.id, "p1");
  assert.equal(regenerated.revision, 2);
  assert.equal(regenerated.steps[1].id, "s2");
  assert.equal(regenerated.steps[1].kind, "manual");
  assert.equal(regenerated.steps[1].instruction, "手动输入短信验证码");
  assert.deepEqual(regenerated.steps[0], plan.steps[0]);
  assert.deepEqual(regenerated.steps[2], plan.steps[2]);
  assert.deepEqual(plan, snapshot);
});

test("Plan 局部重生成: action 的 structured 与 confidence 不被 LLM 改写", async () => {
  const plan = editablePlan();
  const regenerated = await regenerateTestPlanStep(
    plan,
    { stepId: "s1", instruction: "描述更准确", expectedRevision: 1 },
    { chat: async () => JSON.stringify({ instruction: "点击页面上的登录按钮" }) }
  );

  const step = regenerated.steps[0];
  assert.equal(step.id, "s1");
  assert.equal(step.kind, "action");
  assert.equal(step.action.instruction, "点击页面上的登录按钮");
  assert.deepEqual(step.action.structured, plan.steps[0].action.structured);
  assert.equal(step.confidence, plan.steps[0].confidence);
  assert.equal(regenerated.revision, 2);
  assert.deepEqual(regenerated.steps.slice(1), plan.steps.slice(1));
  assert.deepEqual(plan, editablePlan());
});

test("Plan 局部重生成: 坏 JSON/伪造 selector/chat 失败均不产生新 Plan", async () => {
  const plan = editablePlan();
  const snapshot = structuredClone(plan);

  await assert.rejects(
    regenerateTestPlanStep(
      plan,
      { stepId: "s2", instruction: "改写", expectedRevision: 1 },
      { chat: async () => "bad-json" }
    ),
    /plan-generation-invalid/
  );
  await assert.rejects(
    regenerateTestPlanStep(
      plan,
      { stepId: "s2", instruction: "改写", expectedRevision: 1 },
      {
        chat: async () =>
          JSON.stringify({
            instruction: "输入验证码",
            structured: { action: "type", target: { kind: "text", value: "验证码" } }
          })
      }
    ),
    /plan-generation-invalid/
  );
  await assert.rejects(
    regenerateTestPlanStep(
      plan,
      { stepId: "s2", instruction: "改写", expectedRevision: 1 },
      {
        chat: async () => {
          throw new Error("offline");
        }
      }
    ),
    /plan-generation-unavailable/
  );

  assert.deepEqual(plan, snapshot);
});

test("Plan 局部重生成: stale revision、未知步骤与不可改写类型在调用 LLM 前拒绝", async () => {
  const plan = editablePlan();
  let chatCalls = 0;
  const chat = async () => {
    chatCalls += 1;
    return JSON.stringify({ instruction: "不应到达" });
  };

  await assert.rejects(
    regenerateTestPlanStep(
      plan,
      { stepId: "s2", instruction: "改写", expectedRevision: 0 },
      { chat }
    ),
    /stale-plan/
  );
  await assert.rejects(
    regenerateTestPlanStep(
      plan,
      { stepId: "missing", instruction: "改写", expectedRevision: 1 },
      { chat }
    ),
    /plan-generation-invalid/
  );
  await assert.rejects(
    regenerateTestPlanStep(
      plan,
      { stepId: "s3", instruction: "改写", expectedRevision: 1 },
      { chat }
    ),
    /plan-generation-invalid/
  );
  await assert.rejects(
    regenerateTestPlanStep(
      plan,
      { stepId: "s2", instruction: "   ", expectedRevision: 1 },
      { chat }
    ),
    /plan-generation-invalid/
  );
  assert.equal(chatCalls, 0);
  assert.equal(plan.revision, 1);
});
