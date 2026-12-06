import fs from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { Runtime } from "../runtime.js";
import { errorMessage, log } from "../util.js";
import {
  getSessionService,
  type CreateSessionInput,
  type RegeneratePlanInput,
  type RegenerateStepInput,
  type ResolvePreconditionInput,
  type SessionExport,
  type SessionService,
  type SessionStartOptions,
  type UpdatePlanInput
} from "../figma/session-service.js";
import {
  sessionControlRequestSchema
} from "../figma/session-control.js";
import {
  planStepSchema,
  testIntentSchema,
  testPlanSchema
} from "../figma/test-plan.js";
import {
  sessionsDir,
  type SessionEvent,
  type SessionResult,
  type SessionSnapshot,
  type TestSession
} from "../figma/test-session.js";
import type { PanelWebDeps } from "./web.js";

export type PanelSessionStatus = TestSession["status"];

export interface PanelSessionSummary {
  id: string;
  sessionGroupId: string;
  projectId: string;
  taskId: string | null;
  status: PanelSessionStatus;
  platform: TestSession["platform"];
  deviceSerial: string;
  planId: string;
  planRevision: number;
  startedAt: string | null;
  finishedAt: string | null;
  result: SessionResult | null;
  stopRequested: boolean;
  attemptCount: number;
  updatedAt: string | null;
}

export interface SessionPreconditionView {
  status: string;
  at: string;
  issues: unknown;
  resetPolicy: unknown;
}

export class PanelSessionUnavailableError extends Error {}

export class PanelSessionNotFoundError extends Error {}

export class PanelSessionPayloadError extends Error {}

const SESSION_STATUSES = new Set<PanelSessionStatus>([
  "planning",
  "ready",
  "needs-input",
  "running",
  "paused",
  "completed",
  "cancelled",
  "error"
]);

const SESSION_ACTIONS = [
  "create",
  "update-plan",
  "regenerate-step",
  "regenerate-plan",
  "start",
  "control",
  "resolve-precondition"
] as const;

type SessionAction = (typeof SESSION_ACTIONS)[number];

const SESSION_ACTION_SET = new Set<string>(SESSION_ACTIONS);

export const SESSION_API_ACTIONS: readonly SessionAction[] = SESSION_ACTIONS;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function readSummary(file: string): PanelSessionSummary | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const document = asRecord(raw);
  const session = asRecord(document?.session);
  if (document === null || session === null) return null;
  const id = asText(session.id);
  const status = asText(session.status);
  const platform = asText(session.platform);
  const planId = asText(session.planId);
  const planRevision = session.planRevision;
  const deviceSerial = asText(session.deviceSerial);
  if (
    id === null ||
    status === null ||
    !SESSION_STATUSES.has(status as PanelSessionStatus) ||
    (platform !== "ios" && platform !== "android") ||
    planId === null ||
    typeof planRevision !== "number" ||
    !Number.isInteger(planRevision) ||
    planRevision <= 0 ||
    deviceSerial === null
  ) {
    return null;
  }
  return {
    id,
    sessionGroupId: asText(session.sessionGroupId) ?? id,
    projectId: asText(session.projectId) ?? "",
    taskId: typeof session.taskId === "string" ? session.taskId : null,
    status: status as PanelSessionStatus,
    platform,
    deviceSerial,
    planId,
    planRevision,
    startedAt: asText(session.startedAt),
    finishedAt: asText(session.finishedAt),
    result: asRecord(session.result) === null ? null : (session.result as SessionResult),
    stopRequested: session.stopRequested === true,
    attemptCount: Array.isArray(document?.attempts) ? document.attempts.length : 0,
    updatedAt: asText(document?.updatedAt)
  };
}

export function listSessionSummaries(rootPath: string): PanelSessionSummary[] {
  const directory = sessionsDir(rootPath);
  if (!fs.existsSync(directory)) return [];
  const summaries: PanelSessionSummary[] = [];
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith(".json")) continue;
    const summary = readSummary(path.join(directory, name));
    if (summary !== null) summaries.push(summary);
  }
  summaries.sort((left, right) => {
    const leftAt = left.updatedAt ?? left.startedAt ?? "";
    const rightAt = right.updatedAt ?? right.startedAt ?? "";
    return rightAt.localeCompare(leftAt) || right.id.localeCompare(left.id);
  });
  return summaries.slice(0, 200);
}

export function sessionLossCodes(warnings: readonly string[]): string[] {
  const codes = new Set<string>();
  for (const warning of warnings) {
    if (!warning.startsWith("loss:")) continue;
    const raw = warning.slice("loss:".length).split("@")[0]?.trim() ?? "";
    if (raw !== "") codes.add(raw);
  }
  return [...codes];
}

export function sessionPreconditions(
  events: readonly SessionEvent[]
): SessionPreconditionView | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.type !== "precondition.evaluated") continue;
    const payload = asRecord(event.payload);
    if (payload === null) continue;
    return {
      status: asText(payload.status) ?? "unknown",
      at: event.at,
      issues: payload.issues ?? null,
      resetPolicy: payload.resetPolicy ?? null
    };
  }
  return null;
}

export function resolveSessionService(deps: PanelWebDeps, runtime: Runtime): SessionService {
  return deps.sessionServiceFor !== undefined
    ? deps.sessionServiceFor(runtime)
    : getSessionService(runtime);
}

export async function requireSessionRuntime(
  deps: PanelWebDeps,
  rootPath: string
): Promise<Runtime> {
  let runtime: Runtime | null = null;
  try {
    runtime = deps.runtimeFor ? await deps.runtimeFor(rootPath) : null;
  } catch (error) {
    throw new PanelSessionUnavailableError(
      `项目运行时不可用：${errorMessage(error)}`
    );
  }
  if (runtime === null) {
    throw new PanelSessionUnavailableError(
      "项目运行时不可用：引导会话需要项目运行时才能读取执行能力"
    );
  }
  return runtime;
}

export async function buildSessionDetail(
  deps: PanelWebDeps,
  rootPath: string,
  sessionId: string
): Promise<SessionExport> {
  const runtime = await requireSessionRuntime(deps, rootPath);
  const service = resolveSessionService(deps, runtime);
  try {
    return await service.export(sessionId);
  } catch (error) {
    if (errorMessage(error).startsWith("session-not-found")) {
      throw new PanelSessionNotFoundError(`未知会话 "${sessionId}"`);
    }
    throw error;
  }
}

const projectField = z.string().trim().min(1).optional();
const hostField = z.string().trim().min(1).optional();
const sessionRefField = z.string().trim().min(1);
const positiveRevision = z.number().int().positive();

const createActionSchema = z.strictObject({
  action: z.literal("create"),
  project: projectField,
  host: hostField,
  id: sessionRefField.optional(),
  sessionGroupId: sessionRefField.optional(),
  projectId: sessionRefField.optional(),
  taskId: sessionRefField.nullable().optional(),
  platform: z.enum(["ios", "android"]),
  deviceSerial: z.string().trim().min(1),
  engine: z.enum(["auto", "native", "proxy"]).optional(),
  plan: testPlanSchema.optional(),
  intent: testIntentSchema.optional(),
  goal: z.string().trim().min(1).optional(),
  taskDesc: z.string().trim().min(1).optional(),
  planId: z.string().trim().min(1).optional(),
  testsPath: z.string().trim().min(1).optional(),
  caseId: z.string().trim().min(1).optional(),
  strictSoftAssertions: z.boolean().optional(),
  model: z.string().trim().min(1).optional(),
  lockedAppPackage: z.string().trim().min(1).nullable().optional(),
  resetPolicy: z.enum(["fresh", "app-internal-reset", "reuse", "none"]).nullable().optional()
});

const targetFields = {
  project: projectField,
  host: hostField,
  sessionId: sessionRefField.optional(),
  id: sessionRefField.optional()
};

const updatePlanActionSchema = z.strictObject({
  action: z.literal("update-plan"),
  ...targetFields,
  expectedRevision: positiveRevision,
  steps: z.array(planStepSchema).optional(),
  plan: testPlanSchema.optional()
});

const regenerateStepActionSchema = z.strictObject({
  action: z.literal("regenerate-step"),
  ...targetFields,
  stepId: z.string().trim().min(1),
  instruction: z.string().trim().min(1),
  expectedRevision: positiveRevision
});

const regeneratePlanActionSchema = z.strictObject({
  action: z.literal("regenerate-plan"),
  ...targetFields,
  expectedRevision: positiveRevision,
  goal: z.string().trim().min(1).optional(),
  taskDesc: z.string().trim().min(1).optional()
});

const startActionSchema = z.strictObject({
  action: z.literal("start"),
  ...targetFields,
  commandId: z.string().trim().min(1),
  acceptedWarnings: z.array(z.string()).optional(),
  acceptedLossCodes: z.array(z.string()).optional(),
  expectedPlanRevision: positiveRevision.optional(),
  strictSoftAssertions: z.boolean().optional()
});

const controlActionSchema = z.strictObject({
  action: z.literal("control"),
  ...targetFields,
  commandId: z.string().trim().min(1),
  expectedPlanRevision: positiveRevision.optional(),
  command: z.unknown()
});

const resolvePreconditionActionSchema = z.strictObject({
  action: z.literal("resolve-precondition"),
  ...targetFields,
  instruction: z.string().trim().min(1),
  at: z.string().trim().min(1).optional(),
  expectedPlanRevision: positiveRevision.optional()
});

const sessionActionSchema = z.discriminatedUnion("action", [
  createActionSchema,
  updatePlanActionSchema,
  regenerateStepActionSchema,
  regeneratePlanActionSchema,
  startActionSchema,
  controlActionSchema,
  resolvePreconditionActionSchema
]);

type SessionActionPayload = z.infer<typeof sessionActionSchema>;

export interface PanelSessionActionInput {
  deps: PanelWebDeps;
  rootPath: string;
  payload: Record<string, unknown>;
  actor: string;
}

export interface PanelSessionActionOutcome {
  status: number;
  body: Record<string, unknown>;
  auditAction: string;
  refs: Record<string, string | undefined>;
}

function actionFrom(payload: Record<string, unknown>): string {
  const raw = payload.action;
  return typeof raw === "string" && SESSION_ACTION_SET.has(raw) ? raw : "invalid";
}

function targetSessionId(parsed: SessionActionPayload): string {
  const id = "sessionId" in parsed ? parsed.sessionId ?? parsed.id : undefined;
  if (typeof id !== "string" || id.trim() === "") {
    throw new PanelSessionPayloadError("缺少 sessionId");
  }
  return id;
}

function createInputFrom(parsed: z.infer<typeof createActionSchema>): CreateSessionInput {
  return {
    ...(parsed.id === undefined ? {} : { id: parsed.id }),
    ...(parsed.sessionGroupId === undefined ? {} : { sessionGroupId: parsed.sessionGroupId }),
    ...(parsed.projectId === undefined ? {} : { projectId: parsed.projectId }),
    ...(parsed.taskId === undefined ? {} : { taskId: parsed.taskId }),
    ...(parsed.intent === undefined ? {} : { intent: parsed.intent }),
    platform: parsed.platform,
    deviceSerial: parsed.deviceSerial,
    ...(parsed.engine === undefined ? {} : { engine: parsed.engine }),
    ...(parsed.plan === undefined ? {} : { plan: parsed.plan }),
    ...(parsed.goal === undefined ? {} : { goal: parsed.goal }),
    ...(parsed.taskDesc === undefined ? {} : { taskDesc: parsed.taskDesc }),
    ...(parsed.planId === undefined ? {} : { planId: parsed.planId }),
    ...(parsed.testsPath === undefined ? {} : { testsPath: parsed.testsPath }),
    ...(parsed.caseId === undefined ? {} : { caseId: parsed.caseId }),
    ...(parsed.strictSoftAssertions === undefined
      ? {}
      : { strictSoftAssertions: parsed.strictSoftAssertions }),
    ...(parsed.model === undefined ? {} : { model: parsed.model }),
    ...(parsed.lockedAppPackage === undefined
      ? {}
      : { lockedAppPackage: parsed.lockedAppPackage }),
    ...(parsed.resetPolicy === undefined ? {} : { resetPolicy: parsed.resetPolicy })
  };
}

function startOptionsFrom(parsed: z.infer<typeof startActionSchema>): SessionStartOptions {
  return {
    commandId: parsed.commandId,
    ...(parsed.acceptedWarnings === undefined
      ? {}
      : { acceptedWarnings: parsed.acceptedWarnings }),
    ...(parsed.acceptedLossCodes === undefined
      ? {}
      : { acceptedLossCodes: parsed.acceptedLossCodes }),
    ...(parsed.expectedPlanRevision === undefined
      ? {}
      : { expectedPlanRevision: parsed.expectedPlanRevision }),
    ...(parsed.strictSoftAssertions === undefined
      ? {}
      : { strictSoftAssertions: parsed.strictSoftAssertions })
  };
}

function updatePlanInputFrom(parsed: z.infer<typeof updatePlanActionSchema>): UpdatePlanInput {
  if (parsed.steps !== undefined) {
    return { expectedRevision: parsed.expectedRevision, steps: parsed.steps };
  }
  return { expectedRevision: parsed.expectedRevision, plan: parsed.plan! };
}

function regenerateStepInputFrom(
  parsed: z.infer<typeof regenerateStepActionSchema>
): RegenerateStepInput {
  return {
    stepId: parsed.stepId,
    instruction: parsed.instruction,
    expectedRevision: parsed.expectedRevision
  };
}

function regeneratePlanInputFrom(
  parsed: z.infer<typeof regeneratePlanActionSchema>
): RegeneratePlanInput {
  return {
    expectedRevision: parsed.expectedRevision,
    ...(parsed.goal === undefined ? {} : { goal: parsed.goal }),
    ...(parsed.taskDesc === undefined ? {} : { taskDesc: parsed.taskDesc })
  };
}

function resolvePreconditionInputFrom(
  parsed: z.infer<typeof resolvePreconditionActionSchema>,
  actor: string
): ResolvePreconditionInput {
  return {
    instruction: parsed.instruction,
    actor,
    ...(parsed.at === undefined ? {} : { at: parsed.at }),
    ...(parsed.expectedPlanRevision === undefined
      ? {}
      : { expectedPlanRevision: parsed.expectedPlanRevision })
  };
}

async function snapshotPayload(
  service: SessionService,
  sessionId: string,
  action: SessionAction
): Promise<Record<string, unknown>> {
  const payload: Record<string, unknown> = { ok: true, action };
  try {
    const snapshot: SessionSnapshot = await service.readSnapshot(sessionId);
    const warnings = Array.isArray(snapshot.warnings) ? snapshot.warnings : [];
    payload.session = snapshot;
    payload.warnings = warnings;
    payload.lossCodes = sessionLossCodes(warnings);
  } catch (error) {
    log(`面板会话快照读取失败：${sessionId} · ${errorMessage(error)}`);
  }
  try {
    payload.capabilities = await service.capabilities(sessionId);
  } catch (error) {
    log(`面板会话能力读取失败：${sessionId} · ${errorMessage(error)}`);
  }
  return payload;
}

interface FailureMapping {
  status: number;
  code: string;
  lossCodes?: string[];
}

function conflictFor(base: string): FailureMapping | null {
  if (base === "session-not-found") return { status: 404, code: "session_not_found" };
  if (base === "session-case-not-found") return { status: 404, code: "session_case_not_found" };
  if (base === "stale-plan") return { status: 409, code: "stale_plan" };
  if (base === "unsupported-control") return { status: 409, code: "unsupported_control" };
  if (base === "accepted-loss-required") {
    return { status: 409, code: "accepted_loss_required" };
  }
  if (
    base === "session-running" ||
    base === "session-owned-elsewhere" ||
    base === "session-not-ready" ||
    base === "session-not-terminal" ||
    base === "precondition-unmet" ||
    base === "precondition-not-ready" ||
    base === "plan-missing" ||
    base === "plan-id-mismatch" ||
    base === "plan-generation-invalid" ||
    base === "native-compile-failed" ||
    base === "native-target-unconfirmed" ||
    base === "native-source-not-ready" ||
    base === "source-snapshot-invalid" ||
    base === "attempt-exists" ||
    base === "attempt-plan-mismatch" ||
    base === "running-status-immutable" ||
    base === "terminal-status-requires-attempt" ||
    base === "needs-input-after-attempt"
  ) {
    return { status: 409, code: base.replaceAll("-", "_") };
  }
  if (
    base === "invalid-platform" ||
    base === "invalid-device-serial" ||
    base === "invalid-engine" ||
    base === "session-plan-required" ||
    base === "session-plan-revision"
  ) {
    return { status: 400, code: base.replaceAll("-", "_") };
  }
  return null;
}

function lossCodesFrom(message: string): string[] {
  const rest = message.slice(message.indexOf(":") + 1);
  return rest
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function failureOutcome(
  error: unknown,
  auditAction: string
): PanelSessionActionOutcome {
  if (error instanceof z.ZodError) {
    return {
      status: 400,
      body: {
        ok: false,
        error: "请求参数不合法",
        code: "invalid_payload",
        issues: error.issues.map((issue) => ({
          path: issue.path.join("."),
          message: issue.message
        }))
      },
      auditAction,
      refs: {}
    };
  }
  if (error instanceof PanelSessionPayloadError) {
    return {
      status: 400,
      body: { ok: false, error: error.message, code: "invalid_payload" },
      auditAction,
      refs: {}
    };
  }
  if (error instanceof PanelSessionUnavailableError) {
    return {
      status: 503,
      body: {
        ok: false,
        error: error.message,
        code: "session_unavailable"
      },
      auditAction,
      refs: {}
    };
  }
  if (error instanceof PanelSessionNotFoundError) {
    return {
      status: 404,
      body: { ok: false, error: error.message, code: "session_not_found" },
      auditAction,
      refs: {}
    };
  }
  const message = errorMessage(error);
  const base = message.split(":")[0]?.trim() ?? "";
  const mapping = conflictFor(base);
  if (mapping !== null) {
    const lossCodes =
      mapping.code === "accepted_loss_required" ? lossCodesFrom(message) : undefined;
    return {
      status: mapping.status,
      body: {
        ok: false,
        error: message,
        code: mapping.code,
        ...(lossCodes === undefined ? {} : { lossCodes })
      },
      auditAction,
      refs: {}
    };
  }
  log(`面板会话动作失败：${message}`);
  return {
    status: 500,
    body: {
      ok: false,
      error: "服务内部错误（已写日志）",
      code: "session_action_failed"
    },
    auditAction,
    refs: {}
  };
}

export async function runPanelSessionAction(
  input: PanelSessionActionInput
): Promise<PanelSessionActionOutcome> {
  const actionName = actionFrom(input.payload);
  const auditAction = `session.${actionName}`;
  try {
    const parsed = sessionActionSchema.parse(input.payload);
    const runtime = await requireSessionRuntime(input.deps, input.rootPath);
    const service = resolveSessionService(input.deps, runtime);
    switch (parsed.action) {
      case "create": {
        const snapshot = await service.createSession(createInputFrom(parsed));
        return {
          status: 200,
          body: await snapshotPayload(service, snapshot.id, "create"),
          auditAction,
          refs: { sessionId: snapshot.id }
        };
      }
      case "update-plan": {
        const sessionId = targetSessionId(parsed);
        if ((parsed.steps === undefined) === (parsed.plan === undefined)) {
          throw new PanelSessionPayloadError("steps 与 plan 必须二选一");
        }
        await service.updatePlan(sessionId, updatePlanInputFrom(parsed));
        return {
          status: 200,
          body: await snapshotPayload(service, sessionId, "update-plan"),
          auditAction,
          refs: { sessionId }
        };
      }
      case "regenerate-step": {
        const sessionId = targetSessionId(parsed);
        await service.regenerateStep(sessionId, regenerateStepInputFrom(parsed));
        return {
          status: 200,
          body: await snapshotPayload(service, sessionId, "regenerate-step"),
          auditAction,
          refs: { sessionId }
        };
      }
      case "regenerate-plan": {
        const sessionId = targetSessionId(parsed);
        await service.regeneratePlan(sessionId, regeneratePlanInputFrom(parsed));
        return {
          status: 200,
          body: await snapshotPayload(service, sessionId, "regenerate-plan"),
          auditAction,
          refs: { sessionId }
        };
      }
      case "start": {
        const sessionId = targetSessionId(parsed);
        const receipt = await service.start(sessionId, startOptionsFrom(parsed));
        return {
          status: 200,
          body: {
            ...(await snapshotPayload(service, sessionId, "start")),
            receipt
          },
          auditAction,
          refs: { sessionId }
        };
      }
      case "control": {
        const sessionId = targetSessionId(parsed);
        const request = sessionControlRequestSchema.parse({
          commandId: parsed.commandId,
          ...(parsed.expectedPlanRevision === undefined
            ? {}
            : { expectedPlanRevision: parsed.expectedPlanRevision }),
          command: parsed.command
        });
        const receipt = await service.control(sessionId, request);
        return {
          status: 200,
          body: {
            ...(await snapshotPayload(service, sessionId, "control")),
            receipt
          },
          auditAction,
          refs: { sessionId }
        };
      }
      case "resolve-precondition": {
        const sessionId = targetSessionId(parsed);
        await service.resolvePrecondition(
          sessionId,
          resolvePreconditionInputFrom(parsed, input.actor)
        );
        return {
          status: 200,
          body: await snapshotPayload(service, sessionId, "resolve-precondition"),
          auditAction,
          refs: { sessionId }
        };
      }
    }
    throw new PanelSessionPayloadError("未知会话动作");
  } catch (error) {
    return failureOutcome(error, auditAction);
  }
}
