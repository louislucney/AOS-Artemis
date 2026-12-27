import { z } from "zod";

import type { SuiteRunReport } from "./suite-runner.js";

const firstCauseSchema = z.object({
  kind: z.enum(["isolation", "first-failure"]),
  caseId: z.string().min(1),
  name: z.string(),
  status: z.enum(["failed", "timeout", "submit-error"]),
  traceId: z.string().nullable(),
  reason: z.string(),
  failureDomain: z.string().nullable(),
  failureConfidence: z.string().nullable(),
  blockedPage: z.object({
    ruleId: z.string(),
    kind: z.enum(["system-dialog", "permission", "login-wall", "interstitial", "offline", "app-foreground-lost"]),
    summary: z.string()
  }).nullable(),
  stalled: z.object({
    kind: z.enum(["screen-unchanged", "foreground-lost"]),
    probes: z.number().int().nonnegative()
  }).nullable(),
  skippedCaseIds: z.array(z.string().min(1))
});

export type RunFirstCause = z.infer<typeof firstCauseSchema>;

export function parseRunFirstCause(value: unknown): RunFirstCause | null {
  const parsed = firstCauseSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function buildRunFirstCause(report: Pick<SuiteRunReport, "cases" | "isolation">): RunFirstCause | null {
  const isolation = report.isolation;
  const entry = isolation === undefined
    ? report.cases.find((item) => item.status !== "passed")
    : report.cases.find((item) => item.caseId === isolation.caseId);
  if (entry === undefined || entry.status === "passed") return null;
  const blocked = isolation ?? entry.blockedPages?.[0];
  return {
    kind: isolation === undefined ? "first-failure" : "isolation",
    caseId: entry.caseId,
    name: entry.name,
    status: entry.status,
    traceId: entry.traceId,
    reason: entry.failure?.reason ?? entry.error ?? "缺少详细失败证据，请人工复核。",
    failureDomain: entry.failure?.domain ?? null,
    failureConfidence: entry.failure?.confidence ?? null,
    blockedPage: blocked === undefined ? null : { ruleId: blocked.ruleId, kind: blocked.kind, summary: blocked.summary },
    stalled: entry.stalled ?? null,
    skippedCaseIds: isolation === undefined ? [] : [...isolation.skippedCaseIds]
  };
}

export function firstCauseGuidance(cause: RunFirstCause): string {
  if (cause.failureDomain === "app-defect") return "先核对应用缺陷证据，修复后验证首因；其他失败仍须独立复核。";
  switch (cause.blockedPage?.kind) {
    case "login-wall":
      return "先补齐真实账号、登录态或数据前置，再验证首因；确认解除阻塞后补跑未执行用例。";
    case "offline":
      return "先确认设备网络与服务可达，再验证首因；不要把网络阻断下的失败直接当作应用缺陷。";
    case "permission":
    case "system-dialog":
    case "interstitial":
      return "先人工核对并处理阻塞弹窗，再验证首因；确认解除后补跑未执行用例。";
    case "app-foreground-lost":
      return "先确认被测应用可正常进入前台，再验证首因；不要依靠后续步骤自行恢复流程。";
    default:
      return "先复核首个异常的证据与前置条件，再定向验证；首因线索不等于已证实的根因。";
  }
}
