import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateSessionPreconditions,
  guidedHostGate
} from "../dist/figma/session-preconditions.js";

const secrets = [{ alias: "buyer", value: "s3cr3t-value", kind: "account" }];

test("preconditions: 缺账号 secret 时 needs-input 且不回显值", () => {
  const result = evaluateSessionPreconditions({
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
    preconditions: [{ kind: "account", alias: "BUYER" }],
    secrets,
    env: {}
  });
  assert.deepEqual(result, { status: "ready", resetPolicy: null });
});

test("preconditions: manual 需要带 actor/at 的确认记录", () => {
  const preconditions = [{ kind: "manual", instruction: "先完成短信验证" }];
  const missing = evaluateSessionPreconditions({ preconditions, manualConfirmations: [] });
  assert.equal(missing.status, "needs-input");
  assert.equal(missing.issues[0].code, "manual-unconfirmed");

  const unowned = evaluateSessionPreconditions({
    preconditions,
    manualConfirmations: [
      { instruction: "先完成短信验证", actor: "", at: "2026-12-07T00:00:00Z" }
    ]
  });
  assert.equal(unowned.status, "needs-input");

  const confirmed = evaluateSessionPreconditions({
    preconditions,
    manualConfirmations: [
      { instruction: "先完成短信验证", actor: "alice", at: "2026-12-07T00:00:00Z" }
    ]
  });
  assert.equal(confirmed.status, "ready");
});

test("preconditions: api.seed/deepLink 显式 unsupported，不回显请求内容", () => {
  const seed = evaluateSessionPreconditions({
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
    preconditions: [{ kind: "deepLink", url: "app://open?token=deep-secret" }]
  });
  assert.equal(deepLink.status, "needs-input");
  assert.equal(deepLink.issues[0].code, "unsupported-precondition");
  assert.equal(JSON.stringify(deepLink).includes("deep-secret"), false);
});

test("preconditions: appReset 映射 ResetPolicy，冲突/非法 fail-closed", () => {
  assert.deepEqual(
    evaluateSessionPreconditions({
      preconditions: [{ kind: "appReset", mode: "fresh" }],
      env: {}
    }),
    { status: "ready", resetPolicy: "fresh" }
  );

  const conflict = evaluateSessionPreconditions({
    preconditions: [
      { kind: "appReset", mode: "fresh" },
      { kind: "appReset", mode: "reuse" }
    ],
    env: {}
  });
  assert.equal(conflict.status, "needs-input");
  assert.equal(conflict.issues[0].code, "conflicting-reset-policy");

  const invalid = evaluateSessionPreconditions({
    preconditions: [{ kind: "appReset", mode: "sometimes" }],
    env: {}
  });
  assert.equal(invalid.status, "needs-input");
  assert.equal(invalid.issues[0].code, "invalid-precondition");
});

test("preconditions: 未声明 appReset 时沿用项目复位策略", () => {
  assert.deepEqual(
    evaluateSessionPreconditions({ env: { AOS_RESET_POLICY: "reuse" } }),
    { status: "ready", resetPolicy: "reuse" }
  );
  assert.equal(
    evaluateSessionPreconditions({ env: { AOS_RESET_POLICY: "bogus" } }).status,
    "ready"
  );
});

test("preconditions: 未知或字段缺失的前置条件 invalid-precondition", () => {
  const unknown = evaluateSessionPreconditions({
    preconditions: [{ kind: "launchApp" }]
  });
  assert.equal(unknown.status, "needs-input");
  assert.equal(unknown.issues[0].code, "invalid-precondition");

  const missingAlias = evaluateSessionPreconditions({
    preconditions: [{ kind: "account" }]
  });
  assert.equal(missingAlias.issues[0].code, "invalid-precondition");

  const missingInstruction = evaluateSessionPreconditions({
    preconditions: [{ kind: "manual" }]
  });
  assert.equal(missingInstruction.issues[0].code, "invalid-precondition");
});

test("preconditions: 多前置按输入顺序汇总全部 issues", () => {
  const result = evaluateSessionPreconditions({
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
