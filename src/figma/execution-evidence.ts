import fs from "node:fs";
import path from "node:path";

import type { ExecutionPlanView } from "./execution-plan.js";

export type ExecutionVerdict = "passed" | "passed-with-warnings" | "failed" | "unverified";

export interface ExecutionEvidenceSession {
  sessionId: string;
  attemptId: string;
  planId: string;
}

export interface ExecutionEvidenceStepSummary {
  index: number;
  action: string;
  status: string;
  resolvedBy?: string;
  stepId?: string;
  planRevision?: number;
  severity?: "hard" | "soft";
  screenshot?: string;
  axSummary?: string;
  axPath?: string;
}

export interface ExecutionEvidenceSummary {
  plan: ExecutionPlanView | null;
  stepsAvailable: boolean;
  resetOk: boolean | null;
  session: ExecutionEvidenceSession | null;
  executionVerdict: ExecutionVerdict | null;
  assertionFailures: { hard: number; soft: number } | null;
  steps: ExecutionEvidenceStepSummary[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function asInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function parseSession(record: Record<string, unknown>): ExecutionEvidenceSession | null {
  const session = asRecord(record.session);
  if (session === null) return null;
  const sessionId = asText(session.sessionId);
  const attemptId = asText(session.attemptId);
  const planId = asText(session.planId);
  return sessionId !== undefined && attemptId !== undefined && planId !== undefined
    ? { sessionId, attemptId, planId }
    : null;
}

export function parseExecutionEvidenceStep(value: unknown): ExecutionEvidenceStepSummary | null {
  const record = asRecord(value);
  if (record === null) return null;
  const index = asInt(record.index);
  const action = asText(record.action);
  const status = asText(record.status);
  if (index === undefined || action === undefined || status === undefined) return null;
  const resolvedBy = asText(record.resolvedBy);
  const stepId = asText(record.stepId);
  const planRevision = asInt(record.planRevision);
  const severity = record.severity === "hard" || record.severity === "soft" ? record.severity : undefined;
  const screenshot = asText(record.screenshot);
  const axSummary = asText(record.axSummary);
  const axPath = asText(record.axPath);
  return {
    index,
    action,
    status,
    ...(resolvedBy === undefined ? {} : { resolvedBy }),
    ...(stepId === undefined ? {} : { stepId }),
    ...(planRevision === undefined ? {} : { planRevision }),
    ...(severity === undefined ? {} : { severity }),
    ...(screenshot === undefined ? {} : { screenshot }),
    ...(axSummary === undefined ? {} : { axSummary }),
    ...(axPath === undefined ? {} : { axPath })
  };
}

function parseSteps(record: Record<string, unknown>): ExecutionEvidenceStepSummary[] {
  if (!Array.isArray(record.steps)) return [];
  const steps: ExecutionEvidenceStepSummary[] = [];
  for (const entry of record.steps) {
    const parsed = parseExecutionEvidenceStep(entry);
    if (parsed !== null) steps.push(parsed);
  }
  return steps;
}

function parseVerdict(record: Record<string, unknown>): ExecutionVerdict | null {
  return record.executionVerdict === "passed" ||
    record.executionVerdict === "passed-with-warnings" ||
    record.executionVerdict === "failed" ||
    record.executionVerdict === "unverified"
    ? record.executionVerdict
    : null;
}

function parseAssertionFailures(
  record: Record<string, unknown>
): { hard: number; soft: number } | null {
  const failures = asRecord(record.assertionFailures);
  if (failures === null) return null;
  const hard = asInt(failures.hard);
  const soft = asInt(failures.soft);
  return hard === undefined || soft === undefined ? null : { hard, soft };
}

/** 解析 `execution-evidence.json` 的安全视图；schema 不匹配时保留 reset/steps 可用性。
 * 旧证据没有 session/step 扩展字段时返回 null/空数组，不影响既有消费方。 */
export function parseExecutionEvidence(payload: unknown): ExecutionEvidenceSummary {
  const record = asRecord(payload);
  if (record === null) {
    return {
      plan: null,
      stepsAvailable: false,
      resetOk: null,
      session: null,
      executionVerdict: null,
      assertionFailures: null,
      steps: []
    };
  }
  const reset = asRecord(record.reset);
  const resetOk =
    reset === null ? null : reset.ok === true ? true : reset.ok === false ? false : null;
  const stepsAvailable = record.stepsAvailable === true;
  const session = parseSession(record);
  const executionVerdict = parseVerdict(record);
  const assertionFailures = parseAssertionFailures(record);
  const steps = parseSteps(record);
  const plan = asRecord(record.plan);
  if (plan === null) {
    return {
      plan: null,
      stepsAvailable,
      resetOk,
      session,
      executionVerdict,
      assertionFailures,
      steps
    };
  }
  const planReset = asRecord(plan.reset);
  const data = asRecord(plan.data);
  if (
    plan.schemaVersion === 1 &&
    (plan.platform === "ios" || plan.platform === "android") &&
    (plan.engine === "proxy" ||
      plan.engine === "ios-llm" ||
      plan.engine === "native-ios" ||
      plan.engine === "native-android") &&
    planReset !== null &&
    data !== null &&
    Array.isArray(data.aliases)
  ) {
    return {
      plan: plan as unknown as ExecutionPlanView,
      stepsAvailable,
      resetOk,
      session,
      executionVerdict,
      assertionFailures,
      steps
    };
  }
  return {
    plan: null,
    stepsAvailable,
    resetOk,
    session,
    executionVerdict,
    assertionFailures,
    steps
  };
}

/** 读取文件；不存在/不可解析返回 null，便于调用方继续尝试下一个候选路径。 */
export function readExecutionEvidence(file: string): ExecutionEvidenceSummary | null {
  try {
    return parseExecutionEvidence(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** 从 trace 的 `run.json` 读取安全步骤摘要：只保留 index/action/status/resolvedBy，
 * 不读 params/outcome 文本。该函数读取的是已落盘的执行记录（终态或进行中快照），
 * 返回内容不声明实时性；调用方不得据此把事后步骤伪装成实时事件。 */
export function readSafeTraceSteps(traceDir: string): ExecutionEvidenceStepSummary[] | null {
  let payload: unknown;
  try {
    payload = JSON.parse(fs.readFileSync(path.join(traceDir, "run.json"), "utf8"));
  } catch {
    return null;
  }
  const record = asRecord(payload);
  const raw = record?.steps;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const steps: ExecutionEvidenceStepSummary[] = [];
  for (let index = 0; index < raw.length && steps.length < 500; index += 1) {
    const entry = asRecord(raw[index]);
    if (entry === null) continue;
    const stepNumber =
      typeof entry.step === "number"
        ? entry.step
        : typeof entry.index === "number"
          ? entry.index
          : index + 1;
    const action = asText(entry.action) ?? "unknown";
    const explicitStatus = asText(entry.status);
    const status =
      explicitStatus ??
      (entry.outcome === "ok" ? "passed" : entry.outcome === undefined ? "recorded" : "failed");
    const resolvedBy = asText(entry.resolvedBy);
    steps.push({
      index: stepNumber,
      action,
      status,
      ...(resolvedBy === undefined ? {} : { resolvedBy })
    });
  }
  return steps.length === 0 ? null : steps;
}
