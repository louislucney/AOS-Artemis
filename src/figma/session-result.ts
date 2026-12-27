import type {
  FailureClassification,
  FailureConfidence,
  FailureDomain
} from "../artemis/failure-taxonomy.js";
import type { ExecutionCapabilities } from "./session-control.js";
import type {
  SessionAssertionFailures,
  SessionGate,
  SessionResult,
  SessionUnverifiedCause,
  SessionVerdict
} from "./test-session.js";

export interface SessionTriageStepEvidence {
  index?: number;
  stepId?: string;
  status?: string;
  screenshotPath?: string;
  axPath?: string;
  axSummary?: string;
}

export interface SessionTriageEvidence {
  failure?: FailureClassification | null;
  traceId?: string | null;
  steps?: readonly SessionTriageStepEvidence[];
  screenshots?: readonly string[];
  ax?: readonly string[];
  logs?: readonly string[];
  crashes?: readonly string[];
  capabilities?: ExecutionCapabilities | null;
  terminal?: boolean;
  stopRequested?: boolean;
  stopObserved?: boolean;
  engine?: string | null;
  unresolvedAssertions?: number;
  unverifiedCause?: SessionUnverifiedCause | null;
}

export type SessionTriageLinkKind = "trace" | "screenshot" | "ax" | "log" | "crash";

export interface SessionTriageLink {
  kind: SessionTriageLinkKind;
  label: string;
  path?: string;
  stepId?: string;
  index?: number;
}

export type SessionTriageNextStepKind =
  | "retry-case"
  | "new-session"
  | "inspect-trace"
  | "review-crash"
  | "fix-environment"
  | "fix-data"
  | "fix-api"
  | "compare-design"
  | "review-inference"
  | "edit-plan"
  | "manual-review"
  | "none";

export interface SessionTriageNextStep {
  kind: SessionTriageNextStepKind;
  label: string;
  available: boolean;
  reason?: string;
}

export interface SessionTriage {
  schemaVersion: 1;
  generatedBy: "deterministic";
  verdict: SessionVerdict | null;
  gate: SessionGate | null;
  assertionFailures: SessionAssertionFailures;
  domain: FailureDomain | null;
  confidence: FailureConfidence | null;
  summary: string;
  reason: string;
  evidence: SessionTriageLink[];
  nextSteps: SessionTriageNextStep[];
  notes: string[];
  advisory: null;
  sideEffects: { llm: false; jira: false; flaky: false };
}

const SIDE_EFFECTS = { llm: false, jira: false, flaky: false } as const;

function unverifiedSummary(cause: SessionUnverifiedCause | null | undefined): string {
  switch (cause) {
    case "proxy-assertions-unresolved":
      return "执行完成，但代理执行无法核对已声明断言";
    case "manual-required-skipped":
      return "必需的人工步骤被跳过，无法形成可核对结论";
    case "manual-optional-skipped":
      return "可选人工步骤被跳过，执行结论未完整核对";
    case "no-executed":
      return "未执行完整用例（取消或未形成结果），无法形成可核对结论";
    case "process-restarted":
      return "执行进程重启，原运行已中断，不能记为通过";
    case "native-execution-error":
      return "原生执行器异常（设备/动作/secret 等），结果未验证";
    case "native-minimum-check-unavailable":
      return "原生最低校验不可用，无法确认应用前台或页面稳定态，结果未验证";
    default:
      return "执行结论未验证";
  }
}

function causeFromGate(gate: SessionGate | null): SessionUnverifiedCause | null {
  for (const reason of gate?.reasons ?? []) {
    if (reason === "process-restarted") return "process-restarted";
    if (reason === "native-execution-error") return "native-execution-error";
    if (reason === "native-minimum-check-unavailable") return "native-minimum-check-unavailable";
    if (reason === "no-executed" || reason === "cancelled") return "no-executed";
    if (reason === "manual-required-skipped") return "manual-required-skipped";
    if (reason === "manual-optional-skipped") return "manual-optional-skipped";
    if (reason === "proxy-assertions-unresolved") return "proxy-assertions-unresolved";
  }
  return null;
}

function addLink(links: SessionTriageLink[], link: SessionTriageLink): void {
  const key = `${link.kind}\u0000${link.path ?? ""}\u0000${link.label}`;
  if (links.some((entry) => `${entry.kind}\u0000${entry.path ?? ""}\u0000${entry.label}` === key)) {
    return;
  }
  links.push(link);
}

function evidenceLinks(evidence: SessionTriageEvidence): SessionTriageLink[] {
  const links: SessionTriageLink[] = [];
  const traceId = evidence.traceId?.trim() ?? "";
  if (traceId !== "") {
    addLink(links, { kind: "trace", label: "执行轨迹", path: traceId });
  }
  for (const step of evidence.steps ?? []) {
    if (step.screenshotPath !== undefined && step.screenshotPath !== "") {
      addLink(links, {
        kind: "screenshot",
        label: `步骤截图${step.stepId === undefined ? "" : `：${step.stepId}`}`,
        path: step.screenshotPath,
        ...(step.stepId === undefined ? {} : { stepId: step.stepId }),
        ...(step.index === undefined ? {} : { index: step.index })
      });
    }
    if (step.axPath !== undefined && step.axPath !== "") {
      addLink(links, {
        kind: "ax",
        label: `AX${step.axSummary === undefined ? "" : `：${step.axSummary.slice(0, 80)}`}`,
        path: step.axPath,
        ...(step.stepId === undefined ? {} : { stepId: step.stepId }),
        ...(step.index === undefined ? {} : { index: step.index })
      });
    } else if (step.axSummary !== undefined && step.axSummary.trim() !== "") {
      addLink(links, {
        kind: "ax",
        label: `AX：${step.axSummary.slice(0, 80)}`,
        ...(step.stepId === undefined ? {} : { stepId: step.stepId }),
        ...(step.index === undefined ? {} : { index: step.index })
      });
    }
  }
  for (const path of evidence.screenshots ?? []) {
    if (path.trim() !== "") addLink(links, { kind: "screenshot", label: "截图", path });
  }
  for (const path of evidence.ax ?? []) {
    if (path.trim() !== "") addLink(links, { kind: "ax", label: "AX 证据", path });
  }
  for (const path of evidence.logs ?? []) {
    if (path.trim() !== "") addLink(links, { kind: "log", label: "日志", path });
  }
  for (const crash of evidence.crashes ?? []) {
    if (crash.trim() !== "") addLink(links, { kind: "crash", label: `崩溃：${crash}`, path: crash });
  }
  for (const crash of crashEvidence(evidence)) {
    if (crash.trim() !== "") addLink(links, { kind: "crash", label: `崩溃：${crash}`, path: crash });
  }
  return links;
}

function crashEvidence(evidence: SessionTriageEvidence): string[] {
  if ((evidence.crashes?.length ?? 0) > 0) return [...evidence.crashes!];
  if (evidence.failure?.domain === "app-defect") return [...evidence.failure.evidence];
  return [];
}

function nextStepsFor(
  verdict: SessionVerdict | null,
  evidence: SessionTriageEvidence,
  domain: FailureDomain | null,
  crashes: readonly string[],
  unverifiedCause: SessionUnverifiedCause | null,
  firstGateFailed: boolean
): SessionTriageNextStep[] {
  if (verdict === null) {
    return [{ kind: "none", label: "尚未执行：先解决前置条件", available: false }];
  }
  const steps: SessionTriageNextStep[] = [];
  const seen = new Set<SessionTriageNextStepKind>();
  const add = (
    kind: SessionTriageNextStepKind,
    label: string,
    available = true,
    reason?: string
  ): void => {
    if (seen.has(kind)) return;
    seen.add(kind);
    steps.push({
      kind,
      label,
      available,
      ...(reason === undefined ? {} : { reason })
    });
  };
  const hasTrace = evidence.traceId !== null && evidence.traceId !== undefined && evidence.traceId.trim() !== "";
  const canRetry =
    evidence.terminal === true && evidence.capabilities?.retryCase === true;
  const retry = (): void =>
    add(
      "retry-case",
      firstGateFailed
        ? "重跑该用例（仅诊断，不能洗绿首次门禁）"
        : "重跑该用例",
      canRetry,
      canRetry ? undefined : "会话未结束或引擎不支持重跑"
    );
  const newSession = (): void =>
    add("new-session", "创建新 Session（全新门禁）", true);
  const inspect = (): void => {
    if (hasTrace) add("inspect-trace", "查看执行轨迹与证据");
  };
  if (
    firstGateFailed &&
    (verdict === "passed" || verdict === "passed-with-warnings")
  ) {
    newSession();
  }

  if (verdict === "failed") {
    switch (domain ?? "unclassified") {
      case "app-defect":
        inspect();
        if (crashes.length > 0) add("review-crash", "核对崩溃签名");
        add("manual-review", "人工复核应用行为");
        retry();
        break;
      case "environment":
        add("fix-environment", "修复设备或宿主环境后重跑");
        inspect();
        retry();
        break;
      case "api-error":
        inspect();
        add("fix-api", "核对接口错误与客户端处理");
        retry();
        break;
      case "data-environment":
        add("fix-data", "准备测试数据或账号后重跑");
        inspect();
        retry();
        break;
      case "behavior-or-design":
        add("compare-design", "对照设计确认预期行为");
        inspect();
        retry();
        break;
      case "design-inference":
        add("review-inference", "核对设计推断与对账记录");
        inspect();
        retry();
        break;
      case "case-defect":
        if (evidence.terminal === true) {
          newSession();
        } else {
          add("edit-plan", "修正测试计划后重跑");
        }
        inspect();
        retry();
        break;
      default:
        inspect();
        add("manual-review", "人工核对失败证据");
        retry();
        break;
    }
    return steps;
  }

  if (verdict === "unverified") {
    inspect();
    if (unverifiedCause === "process-restarted") {
      add("fix-environment", "确认执行机稳定性后重跑");
    }
    retry();
    return steps;
  }

  inspect();
  retry();
  if (steps.length === 0) {
    add("none", "无需处理", false);
  }
  return steps;
}

/** Guided Session 的确定性 Triage：只消费现有 FailureClassification、证据链接与
 * 能力矩阵，不调用 LLM、不写 Jira/flaky；重跑只是建议，实际执行仍由控制命令触发。 */
export function buildSessionTriage(
  result: SessionResult | null,
  evidence: SessionTriageEvidence = {}
): SessionTriage {
  const verdict = result?.verdict ?? null;
  const gate = result?.gate ?? null;
  const assertionFailures = result?.assertionFailures ?? { hard: 0, soft: 0 };
  const failure = verdict === "failed" ? (evidence.failure ?? null) : null;
  const domain: FailureDomain | null =
    verdict === "failed" ? (failure?.domain ?? "unclassified") : null;
  const confidence: FailureConfidence | null =
    verdict === "failed" ? (failure?.confidence ?? "low") : null;
  const unverifiedCause =
    evidence.unverifiedCause ??
    (verdict === "unverified" ? causeFromGate(gate) : null) ??
    (verdict === "unverified" && (evidence.unresolvedAssertions ?? 0) > 0
      ? "proxy-assertions-unresolved"
      : null);
  const notes: string[] = [];
  if (evidence.stopRequested === true) {
    if (evidence.stopObserved === false) {
      notes.push("已请求停止，但该次结果未被停止中断");
    } else {
      notes.push(
        verdict === "unverified"
          ? "停止已生效：当前用例未完成，结果未验证"
          : "已请求停止：该次尝试保留了实际执行结果"
      );
    }
  }
  if ((evidence.unresolvedAssertions ?? 0) > 0) {
    notes.push(`未核对断言 ${String(evidence.unresolvedAssertions)} 条`);
  }

  let summary: string;
  let reason: string;
  switch (verdict) {
    case "passed":
      summary = "执行完成，全部断言通过";
      reason = summary;
      break;
    case "passed-with-warnings":
      summary = `执行完成，存在 ${String(assertionFailures.soft)} 条软断言警告`;
      reason = summary;
      break;
    case "failed": {
      const detail =
        failure?.reason ??
        (assertionFailures.hard > 0
          ? `存在 ${String(assertionFailures.hard)} 条硬断言失败`
          : "执行失败");
      summary = `执行失败：${detail}`;
      reason = detail;
      break;
    }
    case "unverified":
      summary = unverifiedSummary(unverifiedCause);
      reason = gate === null ? summary : `门禁结果 ${gate.result}：${gate.reasons.join("、") || "无原因"}`;
      break;
    default:
      summary = "尚未执行";
      reason = "尚未执行";
      break;
  }

  const crashes = crashEvidence(evidence);
  const firstGateFailed =
    gate?.result === "fail" && evidence.terminal !== false;
  if (
    firstGateFailed &&
    (verdict === "passed" || verdict === "passed-with-warnings")
  ) {
    summary = `最新执行已通过，但首次完整 attempt 门禁失败：${
      gate?.reasons.join("、") || "未提供原因"
    }`;
    reason = "首次门禁是发布授权；重试只用于诊断，不能洗绿首次失败。";
    notes.push("首次门禁不可被重试洗绿；需要干净门禁请创建新 Session。");
  }
  return {
    schemaVersion: 1,
    generatedBy: "deterministic",
    verdict,
    gate: gate === null ? null : { ...gate, reasons: [...gate.reasons] },
    assertionFailures: { ...assertionFailures },
    domain,
    confidence,
    summary,
    reason,
    evidence: evidenceLinks(evidence),
    nextSteps: nextStepsFor(
      verdict,
      evidence,
      domain,
      crashes,
      unverifiedCause,
      firstGateFailed
    ),
    notes,
    advisory: null,
    sideEffects: { ...SIDE_EFFECTS }
  };
}
