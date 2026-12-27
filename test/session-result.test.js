import assert from "node:assert/strict";
import test from "node:test";

import { capabilitiesForEngine } from "../dist/figma/session-control.js";
import { buildSessionTriage } from "../dist/figma/session-result.js";

const nativeCaps = capabilitiesForEngine("native", "p0");
const proxyCaps = capabilitiesForEngine("proxy", "p0");

function result(overrides = {}) {
  return {
    attemptId: "a1",
    verdict: "failed",
    assertionFailures: { hard: 1, soft: 0 },
    gate: { attemptId: "a1", result: "fail", reasons: ["failed:1"] },
    ...overrides
  };
}

test("triage: 应用缺陷使用确定性分类、证据链接与可重跑建议", () => {
  const triage = buildSessionTriage(result(), {
    failure: {
      domain: "app-defect",
      confidence: "high",
      reason: "检测到与 trace 关联的崩溃签名（crash:NullPointer@demo）",
      evidence: ["crash-1"]
    },
    traceId: "trace-1",
    terminal: true,
    capabilities: nativeCaps,
    steps: [
      {
        index: 0,
        stepId: "s1",
        status: "passed",
        screenshotPath: "session-steps/step-0.png",
        axSummary: "首页",
        axPath: "session-steps/step-0-ax.json"
      },
      { index: 1, stepId: "s2", status: "failed" }
    ]
  });

  assert.equal(triage.domain, "app-defect");
  assert.equal(triage.confidence, "high");
  assert.equal(triage.generatedBy, "deterministic");
  assert.equal(triage.advisory, null);
  assert.deepEqual(triage.sideEffects, { llm: false, jira: false, flaky: false });
  assert.equal(triage.gate.result, "fail");
  assert.match(triage.summary, /失败/);
  assert.match(triage.reason, /崩溃/);

  const evidenceKinds = triage.evidence.map((entry) => entry.kind);
  assert.ok(evidenceKinds.includes("trace"));
  assert.ok(evidenceKinds.includes("screenshot"));
  assert.ok(evidenceKinds.includes("ax"));
  assert.ok(evidenceKinds.includes("crash"));

  const retry = triage.nextSteps.find((step) => step.kind === "retry-case");
  assert.equal(retry.available, true);
  assert.ok(triage.nextSteps.some((step) => step.kind === "inspect-trace"));
  assert.ok(triage.nextSteps.some((step) => step.kind === "review-crash"));
  assert.equal(
    triage.nextSteps.some((step) => step.kind === "pause" || step.kind === "retry-step"),
    false
  );
});

test("triage: proxy 断言未核对不伪造应用缺陷，仍可重跑", () => {
  const triage = buildSessionTriage(
    result({
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      gate: { attemptId: "a1", result: "pass", reasons: [] }
    }),
    {
      failure: null,
      traceId: "trace-proxy",
      terminal: true,
      capabilities: proxyCaps,
      unresolvedAssertions: 2
    }
  );

  assert.equal(triage.domain, null);
  assert.equal(triage.confidence, null);
  assert.match(triage.summary, /断言/);
  assert.equal(triage.nextSteps.some((step) => step.kind === "fix-environment"), false);
  assert.equal(
    triage.nextSteps.find((step) => step.kind === "retry-case").available,
    true
  );
  assert.ok(triage.evidence.some((entry) => entry.kind === "trace"));
});

test("triage: native 最低校验不可用由显式 cause 或 gate 解释，不归应用缺陷", () => {
  const cause = "native-minimum-check-unavailable";
  for (const causeEvidence of [{ unverifiedCause: cause }, {}]) {
    const triage = buildSessionTriage(
      result({
        verdict: "unverified",
        assertionFailures: { hard: 0, soft: 0 },
        gate: { attemptId: "a1", result: "fail", reasons: [cause] }
      }),
      {
        failure: {
          domain: "environment",
          confidence: "medium",
          reason: "foreground-unavailable",
          evidence: []
        },
        traceId: "trace-native",
        terminal: true,
        capabilities: nativeCaps,
        unresolvedAssertions: 1,
        ...causeEvidence
      }
    );
    assert.equal(triage.verdict, "unverified");
    assert.equal(triage.gate.result, "fail");
    assert.equal(triage.domain, null);
    assert.equal(triage.confidence, null);
    assert.match(triage.summary, /最低校验不可用/);
    assert.match(triage.summary, /无法确认.*前台.*稳定态/);
    assert.doesNotMatch(triage.summary, /代理执行|执行器异常|应用缺陷/);
    assert.match(triage.reason, /native-minimum-check-unavailable/);
    assert.equal(triage.nextSteps.find((step) => step.kind === "retry-case").available, true);
  }
});

test("triage: native 执行异常仍使用独立摘要与阻断原因", () => {
  const triage = buildSessionTriage(result({
    verdict: "unverified",
    assertionFailures: { hard: 0, soft: 0 },
    gate: { attemptId: "a1", result: "fail", reasons: ["native-execution-error"] }
  }));
  assert.match(triage.summary, /原生执行器异常/);
  assert.doesNotMatch(triage.summary, /最低校验不可用|代理执行/);
  assert.equal(triage.domain, null);
  assert.equal(triage.gate.result, "fail");
});

test("triage: 取消与执行异常不冒充通过，缺少轨迹时明确降级", () => {
  const cancelled = buildSessionTriage(
    result({
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      gate: { attemptId: "a1", result: "fail", reasons: ["no-executed"] }
    }),
    {
      failure: null,
      traceId: null,
      terminal: true,
      capabilities: nativeCaps
    }
  );
  assert.equal(cancelled.domain, null);
  assert.match(cancelled.summary, /取消|未执行/);
  assert.equal(
    cancelled.nextSteps.some((step) => step.kind === "inspect-trace"),
    false
  );
  assert.equal(
    cancelled.nextSteps.find((step) => step.kind === "retry-case").available,
    true
  );

  const error = buildSessionTriage(
    result({
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      gate: { attemptId: "a1", result: "fail", reasons: ["device-offline"] }
    }),
    {
      failure: null,
      traceId: null,
      terminal: true,
      capabilities: null
    }
  );
  assert.match(error.summary, /异常|未验证/);
  assert.equal(
    error.nextSteps.find((step) => step.kind === "retry-case").available,
    false
  );
});

test("triage: 软警告保留计数与首次 gate，结果确定性可重复", () => {
  const input = result({
    verdict: "passed-with-warnings",
    assertionFailures: { hard: 0, soft: 2 },
    gate: { attemptId: "a1", result: "pass", reasons: [] }
  });
  const evidence = {
    failure: null,
    traceId: "trace-1",
    terminal: true,
    stopRequested: true,
    capabilities: nativeCaps
  };
  const first = buildSessionTriage(input, evidence);
  const second = buildSessionTriage(input, evidence);
  assert.deepEqual(first, second);
  assert.match(first.summary, /2/);
  assert.deepEqual(first.assertionFailures, { hard: 0, soft: 2 });
  assert.ok(first.notes.some((note) => /停止/.test(note)));
  assert.equal(first.nextSteps.find((step) => step.kind === "retry-case").available, true);
});

test("triage: 首次完整 attempt gate 失败时不被最新重试洗绿", () => {
  const triage = buildSessionTriage(
    result({
      attemptId: "a2",
      verdict: "passed-with-warnings",
      assertionFailures: { hard: 0, soft: 1 },
      gate: { attemptId: "a1", result: "fail", reasons: ["soft-assertions:1"] }
    }),
    {
      failure: null,
      traceId: "trace-1",
      terminal: true,
      capabilities: nativeCaps
    }
  );
  assert.match(triage.summary, /首次完整 attempt 门禁失败/);
  assert.equal(triage.gate.result, "fail");
  assert.deepEqual(triage.gate.reasons, ["soft-assertions:1"]);
  assert.ok(triage.notes.some((note) => /新 Session/.test(note)));
  assert.ok(
    triage.nextSteps.some(
      (step) => step.kind === "new-session" && step.available === true
    )
  );
  assert.equal(
    triage.nextSteps.find((step) => step.kind === "retry-case").label.includes(
      "诊断"
    ),
    true
  );
  assert.equal(triage.summary.includes("全部断言通过"), false);
});

test("triage: 终态 case-defect 建议创建新 Session，不再提示编辑当前会话", () => {
  const triage = buildSessionTriage(
    result({
      verdict: "failed",
      assertionFailures: { hard: 1, soft: 0 }
    }),
    {
      failure: {
        domain: "case-defect",
        confidence: "medium",
        reason: "计划中的步骤无法执行",
        evidence: []
      },
      traceId: "trace-1",
      terminal: true,
      capabilities: nativeCaps
    }
  );
  assert.equal(triage.domain, "case-defect");
  assert.equal(triage.nextSteps.some((step) => step.kind === "edit-plan"), false);
  assert.ok(triage.nextSteps.some((step) => step.kind === "new-session"));
});

test("triage: 未执行时没有 gate，不生成虚假重跑", () => {
  const triage = buildSessionTriage(null, {
    failure: null,
    traceId: null,
    terminal: false,
    capabilities: proxyCaps
  });
  assert.equal(triage.verdict, null);
  assert.equal(triage.gate, null);
  assert.match(triage.summary, /尚未执行/);
  assert.equal(triage.nextSteps.length, 1);
  assert.equal(triage.nextSteps[0].kind, "none");
  assert.equal(triage.nextSteps[0].available, false);
});
