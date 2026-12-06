import { createHash } from "node:crypto";

import { parseResetPolicy, resolveResetPolicy, type ResetPolicy } from "../device/reset-policy.js";
import { redactSecretValues } from "../redaction.js";
import type { SecretEntry } from "../web/llm/secrets.js";

export interface HttpRequest {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}

export type Precondition =
  | { kind: "api.seed"; request: HttpRequest }
  | { kind: "deepLink"; url: string }
  | { kind: "account"; alias: string }
  | { kind: "appReset"; mode: ResetPolicy }
  | { kind: "manual"; instruction: string };

export type PreconditionIssueCode =
  | "missing-secret"
  | "manual-unconfirmed"
  | "manual-stale"
  | "unsupported-precondition"
  | "invalid-precondition"
  | "conflicting-reset-policy";

export interface PreconditionIssue {
  code: PreconditionIssueCode;
  message: string;
  kind?: Precondition["kind"];
  alias?: string;
  instruction?: string;
  instructionHash?: string;
}

/** 稳定匹配键：raw（未脱敏）trim 后 SHA-256；展示文本仍单独脱敏。 */
export function manualInstructionHash(instruction: string): string {
  return createHash("sha256").update(instruction.trim(), "utf8").digest("hex");
}

export interface ManualConfirmation {
  /** 已脱敏的展示文本；匹配不得使用本字段。 */
  instruction: string;
  /** raw instruction 的 SHA-256；唯一匹配键。 */
  instructionHash: string;
  planRevision: number;
  actor: string;
  at: string;
}

export interface SessionPreconditionInput {
  currentPlanRevision: number;
  preconditions?: readonly Precondition[];
  secrets?: readonly SecretEntry[];
  manualConfirmations?: readonly ManualConfirmation[];
  resetPolicy?: ResetPolicy | null;
  env?: NodeJS.ProcessEnv;
}

export type SessionPreconditionResult =
  | { status: "ready"; resetPolicy: ResetPolicy | null }
  | { status: "needs-input"; issues: PreconditionIssue[] };

function trimmedText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function hasSecret(secrets: readonly SecretEntry[], alias: string): boolean {
  const target = alias.toLowerCase();
  return secrets.some(
    (entry) =>
      entry !== null &&
      typeof entry === "object" &&
      typeof entry.alias === "string" &&
      entry.alias.toLowerCase() === target &&
      typeof entry.value === "string" &&
      entry.value.trim() !== ""
  );
}

function manualConfirmationIssue(
  confirmations: readonly ManualConfirmation[],
  instruction: string,
  instructionHash: string,
  currentPlanRevision: number
): PreconditionIssue | null {
  const matching = confirmations.filter(
    (entry) =>
      entry !== null &&
      typeof entry === "object" &&
      typeof entry.instructionHash === "string" &&
      entry.instructionHash === instructionHash
  );
  const unconfirmed = (message: string): PreconditionIssue => ({
    code: "manual-unconfirmed",
    kind: "manual",
    instruction,
    instructionHash,
    message
  });
  if (matching.length === 0) {
    return unconfirmed(`人工前置「${instruction}」尚未确认（需要带 actor/at 的确认记录）`);
  }
  if (!Number.isFinite(currentPlanRevision)) {
    return unconfirmed(`人工前置「${instruction}」无法确认：缺少当前计划版本`);
  }
  const revisions = matching
    .map((entry) => entry.planRevision)
    .filter((value) => Number.isFinite(value));
  if (revisions.length === 0) {
    return unconfirmed(`人工前置「${instruction}」的确认记录缺少计划版本`);
  }
  const current = matching.filter((entry) => entry.planRevision === currentPlanRevision);
  if (current.length === 0) {
    return {
      code: "manual-stale",
      kind: "manual",
      instruction,
      instructionHash,
      message: `人工前置「${instruction}」的确认记录属于旧计划版本，需在当前版本重新确认`
    };
  }
  const valid = current.some(
    (entry) =>
      trimmedText(entry.actor) !== "" &&
      Number.isFinite(Date.parse(trimmedText(entry.at)))
  );
  if (!valid) {
    return unconfirmed(`人工前置「${instruction}」尚未确认（需要带 actor/at 的确认记录）`);
  }
  return null;
}

function invalidPrecondition(
  message: string,
  kind?: Precondition["kind"]
): PreconditionIssue {
  return {
    code: "invalid-precondition",
    message,
    ...(kind === undefined ? {} : { kind })
  };
}

export function evaluateSessionPreconditions(
  input: SessionPreconditionInput
): SessionPreconditionResult {
  const issues: PreconditionIssue[] = [];
  const preconditions = Array.isArray(input.preconditions) ? input.preconditions : [];
  if (input.preconditions !== undefined && !Array.isArray(input.preconditions)) {
    issues.push(invalidPrecondition("preconditions 必须是数组"));
  }
  const secrets = Array.isArray(input.secrets) ? input.secrets : [];
  const secretValues = secrets
    .filter(
      (entry): entry is SecretEntry =>
        entry !== null &&
        typeof entry === "object" &&
        typeof entry.value === "string" &&
        entry.value !== ""
    )
    .map((entry) => entry.value);
  const confirmations = Array.isArray(input.manualConfirmations)
    ? input.manualConfirmations
    : [];
  const missingAliases = new Set<string>();
  const reportedManual = new Set<string>();
  const resetModes: ResetPolicy[] = [];

  for (const raw of preconditions) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      issues.push(invalidPrecondition("前置条件必须是对象"));
      continue;
    }
    const kind = (raw as { kind?: unknown }).kind;
    switch (kind) {
      case "account": {
        const alias = trimmedText((raw as { alias?: unknown }).alias);
        if (alias === "") {
          issues.push(invalidPrecondition("account 前置条件缺少 alias", "account"));
          break;
        }
        const key = alias.toLowerCase();
        if (!hasSecret(secrets, alias) && !missingAliases.has(key)) {
          missingAliases.add(key);
          issues.push({
            code: "missing-secret",
            kind: "account",
            alias,
            message: `缺少测试账号 secret：alias=「${alias}」`
          });
        }
        break;
      }
      case "manual": {
        const rawInstruction = trimmedText((raw as { instruction?: unknown }).instruction);
        const instructionHash = manualInstructionHash(rawInstruction);
        const instruction = redactSecretValues(rawInstruction, secretValues);
        if (rawInstruction === "") {
          issues.push(invalidPrecondition("manual 前置条件缺少 instruction", "manual"));
          break;
        }
        if (!reportedManual.has(instructionHash)) {
          const issue = manualConfirmationIssue(
            confirmations,
            instruction,
            instructionHash,
            input.currentPlanRevision
          );
          if (issue !== null) {
            reportedManual.add(instructionHash);
            issues.push(issue);
          }
        }
        break;
      }
      case "appReset": {
        const mode = parseResetPolicy((raw as { mode?: unknown }).mode);
        if (mode === null) {
          issues.push(invalidPrecondition("appReset 前置条件的 mode 无效", "appReset"));
        } else if (!resetModes.includes(mode)) {
          resetModes.push(mode);
        }
        break;
      }
      case "api.seed":
      case "deepLink":
        issues.push({
          code: "unsupported-precondition",
          kind,
          message: `P0 不支持 ${kind} 前置条件，需在 P1 接入`
        });
        break;
      default:
        issues.push(invalidPrecondition("前置条件缺少可识别的 kind"));
    }
  }

  if (resetModes.length > 1) {
    issues.push({
      code: "conflicting-reset-policy",
      kind: "appReset",
      message: `appReset 前置条件互相冲突：${resetModes.join(" / ")}`
    });
  }

  let explicitReset: ResetPolicy | null = null;
  if (input.resetPolicy !== undefined && input.resetPolicy !== null) {
    explicitReset = parseResetPolicy(input.resetPolicy);
    if (explicitReset === null) {
      issues.push(invalidPrecondition("启动复位策略无效"));
    }
  }
  if (
    explicitReset !== null &&
    resetModes.length === 1 &&
    resetModes[0] !== explicitReset
  ) {
    issues.push({
      code: "conflicting-reset-policy",
      kind: "appReset",
      message: `appReset 前置条件「${resetModes[0]}」与启动复位策略「${explicitReset}」冲突`
    });
  }

  if (issues.length > 0) return { status: "needs-input", issues };
  return {
    status: "ready",
    resetPolicy: resetModes[0] ?? explicitReset ?? resolveResetPolicy(input.env ?? process.env)
  };
}

export {
  guidedHostGate,
  type GuidedHostCheck,
  type GuidedHostGateIssue,
  type GuidedHostGateOptions,
  type GuidedHostGateResult,
  type GuidedHostWarningCode,
  type GuidedRiskEvent
} from "./host-preflight.js";
