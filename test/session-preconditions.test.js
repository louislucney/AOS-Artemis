import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateSessionPreconditions,
  guidedHostGate,
  manualInstructionHash
} from "../dist/figma/session-preconditions.js";

const secrets = [{ alias: "buyer", value: "s3cr3t-value", kind: "account" }];

function confirmation(instruction, overrides = {}) {
  return {
    instruction,
    instructionHash: manualInstructionHash(instruction),
    planRevision: 2,
    actor: "alice",
    at: "2026-12-07T00:00:00Z",
    ...overrides
  };
}

test("preconditions: 缺账号 secret 时 needs-input 且不回显值", () => {
  const result = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "account", alias: "buyer" }],
    secrets: []
  });
  assert.equal(result.status, "needs-input");
  assert.equal(result.issues[0].code, "missing-secret");
  assert.equal(result.issues[0].alias, "buyer");
  assert.equal(JSON.stringify(result).includes("s3cr3t-value"), false);
});

test("preconditions: 账号 alias 大小写不敏感命中现有 secret", () => {
  const result = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "account", alias: "BUYER" }],
    secrets,
    env: {}
  });
  assert.deepEqual(result, { status: "ready", resetPolicy: null });
});

test("preconditions: manual 需要带 actor/at 且绑定当前 Plan revision", () => {
  const preconditions = [{ kind: "manual", instruction: "先完成短信验证" }];
  const base = { currentPlanRevision: 2, preconditions };

  const missing = evaluateSessionPreconditions({ ...base, manualConfirmations: [] });
  assert.equal(missing.status, "needs-input");
  assert.equal(missing.issues[0].code, "manual-unconfirmed");

  const stale = evaluateSessionPreconditions({
    ...base,
    manualConfirmations: [confirmation("先完成短信验证", { planRevision: 1 })]
  });
  assert.equal(stale.status, "needs-input");
  assert.equal(stale.issues[0].code, "manual-stale");

  const unscoped = evaluateSessionPreconditions({
    ...base,
    manualConfirmations: [
      {
        instruction: "先完成短信验证",
        instructionHash: manualInstructionHash("先完成短信验证"),
        actor: "alice",
        at: "2026-12-07T00:00:00Z"
      }
    ]
  });
  assert.equal(unscoped.status, "needs-input");
  assert.equal(unscoped.issues[0].code, "manual-unconfirmed");

  const unowned = evaluateSessionPreconditions({
    ...base,
    manualConfirmations: [confirmation("先完成短信验证", { actor: "" })]
  });
  assert.equal(unowned.status, "needs-input");
  assert.equal(unowned.issues[0].code, "manual-unconfirmed");

  const invalidAt = evaluateSessionPreconditions({
    ...base,
    manualConfirmations: [confirmation("先完成短信验证", { at: "not-a-date" })]
  });
  assert.equal(invalidAt.status, "needs-input");
  assert.equal(invalidAt.issues[0].code, "manual-unconfirmed");

  const confirmed = evaluateSessionPreconditions({
    ...base,
    manualConfirmations: [confirmation("先完成短信验证")]
  });
  assert.equal(confirmed.status, "ready");
});

test("preconditions: api.seed/deepLink 显式 unsupported，不回显请求内容", () => {
  const seed = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [
      {
        kind: "api.seed",
        request: { method: "POST", url: "https://api.example/seed", body: "token=seed-secret" }
      }
    ]
  });
  assert.equal(seed.status, "needs-input");
  assert.equal(seed.issues[0].code, "unsupported-precondition");
  assert.equal(JSON.stringify(seed).includes("seed-secret"), false);

  const deepLink = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "deepLink", url: "app://open?token=deep-secret" }]
  });
  assert.equal(deepLink.status, "needs-input");
  assert.equal(deepLink.issues[0].code, "unsupported-precondition");
  assert.equal(JSON.stringify(deepLink).includes("deep-secret"), false);
});

test("preconditions: appReset 映射 ResetPolicy，冲突/非法 fail-closed", () => {
  assert.deepEqual(
    evaluateSessionPreconditions({
      currentPlanRevision: 1,
      preconditions: [{ kind: "appReset", mode: "fresh" }],
      env: {}
    }),
    { status: "ready", resetPolicy: "fresh" }
  );

  const conflict = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [
      { kind: "appReset", mode: "fresh" },
      { kind: "appReset", mode: "reuse" }
    ],
    env: {}
  });
  assert.equal(conflict.status, "needs-input");
  assert.equal(conflict.issues[0].code, "conflicting-reset-policy");

  const invalid = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "appReset", mode: "sometimes" }],
    env: {}
  });
  assert.equal(invalid.status, "needs-input");
  assert.equal(invalid.issues[0].code, "invalid-precondition");
});

test("preconditions: 显式 resetPolicy 的优先级与校验", () => {
  assert.deepEqual(
    evaluateSessionPreconditions({
      currentPlanRevision: 1,
      preconditions: [{ kind: "appReset", mode: "fresh" }],
      resetPolicy: "fresh",
      env: { AOS_RESET_POLICY: "reuse" }
    }),
    { status: "ready", resetPolicy: "fresh" }
  );

  const conflict = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "appReset", mode: "fresh" }],
    resetPolicy: "reuse",
    env: {}
  });
  assert.equal(conflict.status, "needs-input");
  assert.equal(conflict.issues[0].code, "conflicting-reset-policy");

  assert.deepEqual(
    evaluateSessionPreconditions({
      currentPlanRevision: 1,
      resetPolicy: "fresh",
      env: { AOS_RESET_POLICY: "reuse" }
    }),
    { status: "ready", resetPolicy: "fresh" }
  );

  const invalid = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    resetPolicy: "invalid",
    env: {}
  });
  assert.equal(invalid.status, "needs-input");
  assert.equal(invalid.issues[0].code, "invalid-precondition");
});

test("preconditions: manual 指令中的 secret 脱敏后仍可匹配且不回显", () => {
  const instruction = "输入 s3cr3t-value 后确认";
  const missing = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "manual", instruction }],
    secrets,
    manualConfirmations: []
  });
  assert.equal(missing.status, "needs-input");
  const message = missing.issues[0].message;
  assert.ok(!message.includes("s3cr3t-value"), "issue 不回显 secret");
  assert.match(message, /输入 \*\*\* 后确认/);

  const ready = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "manual", instruction }],
    secrets,
    manualConfirmations: [confirmation(instruction, { planRevision: 1 })]
  });
  assert.deepEqual(ready, { status: "ready", resetPolicy: null });
});

test("preconditions: 不同 secret 的 manual 指令 hash 不同，确认一条不能代偿另一条", () => {
  const first = "输入 alpha-secret 后确认";
  const second = "输入 beta-secret 后确认";
  const secretsBoth = [
    { alias: "a", value: "alpha-secret", kind: "account" },
    { alias: "b", value: "beta-secret", kind: "account" }
  ];
  assert.notEqual(manualInstructionHash(first), manualInstructionHash(second));

  const base = {
    currentPlanRevision: 1,
    preconditions: [
      { kind: "manual", instruction: first },
      { kind: "manual", instruction: second }
    ],
    secrets: secretsBoth
  };
  const onlyFirst = evaluateSessionPreconditions({
    ...base,
    manualConfirmations: [confirmation(first, { planRevision: 1 })]
  });
  assert.equal(onlyFirst.status, "needs-input");
  assert.equal(onlyFirst.issues.length, 1, "两条展示都为 *** 但 hash 不同，第二条仍缺");
  assert.equal(onlyFirst.issues[0].instructionHash, manualInstructionHash(second));
  assert.ok(!JSON.stringify(onlyFirst).includes("beta-secret"));

  const both = evaluateSessionPreconditions({
    ...base,
    manualConfirmations: [
      confirmation(first, { planRevision: 1 }),
      confirmation(second, { planRevision: 1 })
    ]
  });
  assert.deepEqual(both, { status: "ready", resetPolicy: null });
});

test("preconditions: 未声明 appReset 时沿用项目复位策略", () => {
  assert.deepEqual(
    evaluateSessionPreconditions({
      currentPlanRevision: 1,
      env: { AOS_RESET_POLICY: "reuse" }
    }),
    { status: "ready", resetPolicy: "reuse" }
  );
  assert.equal(
    evaluateSessionPreconditions({
      currentPlanRevision: 1,
      env: { AOS_RESET_POLICY: "bogus" }
    }).status,
    "ready"
  );
});

test("preconditions: 未知或字段缺失的前置条件 invalid-precondition", () => {
  const unknown = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "launchApp" }]
  });
  assert.equal(unknown.status, "needs-input");
  assert.equal(unknown.issues[0].code, "invalid-precondition");

  const missingAlias = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "account" }]
  });
  assert.equal(missingAlias.issues[0].code, "invalid-precondition");

  const missingInstruction = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [{ kind: "manual" }]
  });
  assert.equal(missingInstruction.issues[0].code, "invalid-precondition");
});

test("preconditions: 多前置按输入顺序汇总全部 issues", () => {
  const result = evaluateSessionPreconditions({
    currentPlanRevision: 1,
    preconditions: [
      { kind: "account", alias: "buyer" },
      { kind: "manual", instruction: "验证手机号" },
      { kind: "deepLink", url: "app://x" }
    ],
    secrets: []
  });
  assert.equal(result.status, "needs-input");
  assert.deepEqual(
    result.issues.map((issue) => issue.code),
    ["missing-secret", "manual-unconfirmed", "unsupported-precondition"]
  );
});

test("preconditions: guided host gate 从同一入口可用", () => {
  assert.equal(typeof guidedHostGate, "function");
});
