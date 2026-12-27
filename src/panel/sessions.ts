import fs from "node:fs";
import path from "node:path";

import { z } from "zod";

import type { Runtime } from "../runtime.js";
import { errorMessage, log } from "../util.js";
import {
  getSessionService,
  readSessionReadiness,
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
  type SessionSnapshot,
  type SessionVerdict,
  type TestSession
} from "../figma/test-session.js";
import type { PanelWebDeps } from "./web.js";

export type PanelSessionStatus = TestSession["status"];

export interface PanelSessionResultSummary {
  verdict: SessionVerdict;
  assertionFailures: { hard: number; soft: number };
  gateResult: "pass" | "fail" | null;
}

export interface PanelSessionSummary {
  id: string;
  status: PanelSessionStatus;
  platform: TestSession["platform"];
  deviceSerial: string;
  planRevision: number;
  startedAt: string | null;
  finishedAt: string | null;
  stopRequested: boolean;
  attemptCount: number;
  updatedAt: string | null;
  result: PanelSessionResultSummary | null;
}

export interface PanelSessionList {
  sessions: PanelSessionSummary[];
  total: number;
  truncated: boolean;
}

export interface PanelSessionEventSummary {
  seq: number;
  at: string;
  type: string;
  attemptId?: string;
  kind?: string;
  message?: string;
}

export interface SessionFailure {
  status: number;
  code: string;
  message: string;
  lossCodes?: string[];
  issues?: Array<{ path: string; message: string }>;
}

export interface SessionPreconditionView {
  status: string;
  at: string;
  issues: unknown;
  resetPolicy: unknown;
}

export class PanelSessionUnavailableError extends Error {}

export class PanelSessionPayloadError extends Error {}

export class PanelSessionRequestError extends Error {
  readonly failure: SessionFailure;

  constructor(failure: SessionFailure) {
    super(failure.message);
    this.failure = failure;
  }
}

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
  "preflight",
  "start",
  "control",
  "resolve-precondition",
  "recover"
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

const SESSION_VERDICTS = new Set<SessionVerdict>([
  "passed",
  "passed-with-warnings",
  "failed",
  "unverified"
]);

function summaryResult(value: unknown): PanelSessionResultSummary | null {
  const record = asRecord(value);
  if (record === null) return null;
  const verdict = asText(record.verdict);
  const failures = asRecord(record.assertionFailures);
  const gate = asRecord(record.gate);
  const hard = failures?.hard;
  const soft = failures?.soft;
  if (
    verdict === null ||
    !SESSION_VERDICTS.has(verdict as SessionVerdict) ||
    typeof hard !== "number" ||
    !Number.isInteger(hard) ||
    hard < 0 ||
    typeof soft !== "number" ||
    !Number.isInteger(soft) ||
    soft < 0
  ) {
    return null;
  }
  const gateResult =
    gate?.result === "pass" || gate?.result === "fail" ? gate.result : null;
  return {
    verdict: verdict as SessionVerdict,
    assertionFailures: { hard, soft },
    gateResult
  };
}

function readSummary(file: string, expectedId: string): PanelSessionSummary | null {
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
  if (id === null || id !== expectedId) return null;
  const status = asText(session.status);
  const platform = asText(session.platform);
  const planId = asText(session.planId);
  const planRevision = session.planRevision;
  const deviceSerial = asText(session.deviceSerial);
  const attempts = document.attempts;
  if (
    status === null ||
    !SESSION_STATUSES.has(status as PanelSessionStatus) ||
    (platform !== "ios" && platform !== "android") ||
    planId === null ||
    typeof planRevision !== "number" ||
    !Number.isInteger(planRevision) ||
    planRevision <= 0 ||
    deviceSerial === null ||
    !Array.isArray(attempts) ||
    (session.stopRequested !== undefined && typeof session.stopRequested !== "boolean")
  ) {
    return null;
  }
  const rawResult = session.result;
  let result: PanelSessionResultSummary | null = null;
  if (rawResult !== null && rawResult !== undefined) {
    result = summaryResult(rawResult);
    if (result === null) return null;
  }
  return {
    id,
    status: status as PanelSessionStatus,
    platform,
    deviceSerial,
    planRevision,
    startedAt: asText(session.startedAt),
    finishedAt: asText(session.finishedAt),
    stopRequested: session.stopRequested === true,
    attemptCount: attempts.length,
    updatedAt: asText(document.updatedAt),
    result
  };
}

export const PANEL_SESSION_LIST_MAX = 200;

export function listSessionSummaries(
  rootPath: string,
  limit = PANEL_SESSION_LIST_MAX
): PanelSessionList {
  const directory = sessionsDir(rootPath);
  if (!fs.existsSync(directory)) return { sessions: [], total: 0, truncated: false };
  const byId = new Map<string, PanelSessionSummary>();
  for (const name of fs.readdirSync(directory)) {
    if (!name.endsWith(".json")) continue;
    const sessionId = name.slice(0, -".json".length);
    const summary = readSummary(path.join(directory, name), sessionId);
    if (summary === null || byId.has(summary.id)) continue;
    byId.set(summary.id, summary);
  }
  const all = [...byId.values()].sort((left, right) => {
    const leftAt = left.updatedAt ?? left.startedAt ?? "";
    const rightAt = right.updatedAt ?? right.startedAt ?? "";
    return rightAt.localeCompare(leftAt) || right.id.localeCompare(left.id);
  });
  const cap = Number.isInteger(limit) && limit > 0 ? limit : PANEL_SESSION_LIST_MAX;
  return {
    sessions: all.slice(0, cap),
    total: all.length,
    truncated: all.length > cap
  };
}

export function projectSessionEvents(
  events: readonly SessionEvent[]
): PanelSessionEventSummary[] {
  return events.map((event) => {
    const payload = asRecord(event.payload);
    const kind = asText(payload?.kind);
    const message = asText(payload?.message);
    return {
      seq: event.seq,
      at: event.at,
      type: event.type,
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      ...(kind === null ? {} : { kind }),
      ...(message === null ? {} : { message })
    };
  });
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
  try {
    const runtime = await requireSessionRuntime(deps, rootPath);
    const service = resolveSessionService(deps, runtime);
    return await service.export(sessionId);
  } catch (error) {
    throw new PanelSessionRequestError(classifySessionFailure(error));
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

const preflightActionSchema = z.strictObject({
  action: z.literal("preflight"),
  ...targetFields,
  expectedPlanRevision: positiveRevision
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

const recoverActionSchema = z.strictObject({
  action: z.literal("recover"),
  project: projectField,
  host: hostField
});

const sessionActionSchema = z.discriminatedUnion("action", [
  createActionSchema,
  updatePlanActionSchema,
  regenerateStepActionSchema,
  regeneratePlanActionSchema,
  preflightActionSchema,
  startActionSchema,
  controlActionSchema,
  resolvePreconditionActionSchema,
  recoverActionSchema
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
  if (parsed.goal !== undefined && (parsed.testsPath !== undefined || parsed.caseId !== undefined)) {
    throw new PanelSessionPayloadError("目标草稿与已有用例必须二选一，请勿同时填写 goal 和 testsPath/caseId");
  }
  if ((parsed.testsPath === undefined) !== (parsed.caseId === undefined)) {
    throw new PanelSessionPayloadError("testsPath 与 caseId 必须同时提供");
  }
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

function projectArtemisTestsPath(rootPath: string, testsPath: string): string {
  const resolvedRoot = path.resolve(rootPath);
  const resolved = path.resolve(resolvedRoot, testsPath);
  const artemisRoot = path.join(resolvedRoot, ".artemis");
  if (!(resolved === artemisRoot || resolved.startsWith(artemisRoot + path.sep))) {
    throw new PanelSessionPayloadError("testsPath 必须是项目 .artemis 范围内的 tests.json");
  }
  return resolved;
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
    payload.readiness = readSessionReadiness(snapshot);
    payload.lossCodes = [...new Set([
      ...sessionLossCodes(warnings),
      ...(readSessionReadiness(snapshot)?.lossCodes ?? [])
    ])];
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

const CONFLICT_BASES = new Set([
  "stale-plan",
  "unsupported-control",
  "accepted-loss-required",
  "session-running",
  "session-owned-elsewhere",
  "session-not-ready",
  "session-terminal",
  "session-not-terminal",
  "session-not-editable",
  "session-not-running",
  "session-exists",
  "running-status-immutable",
  "terminal-status-requires-attempt",
  "session-terminal-immutable",
  "needs-input-after-attempt",
  "precondition-unmet",
  "precondition-not-ready",
  "artifact-gate",
  "plan-missing",
  "plan-id-mismatch",
  "plan-revision-gap",
  "plan-revision-immutable",
  "native-compile-failed",
  "native-target-unconfirmed",
  "native-source-not-ready",
  "source-snapshot-invalid",
  "host-preflight-blocked",
  "attempt-exists",
  "attempt-plan-mismatch"
]);

const BAD_REQUEST_BASES = new Set([
  "session-plan-required",
  "session-plan-revision",
  "plan-generation-invalid",
  "attempt-invalid"
]);

const NOT_FOUND_BASES = new Set(["session-not-found", "session-case-not-found"]);

const UNAVAILABLE_BASES = new Set([
  "session-runtime-required",
  "session-host-checks-required"
]);

function lossCodesFrom(message: string): string[] {
  const rest = message.slice(message.indexOf(":") + 1);
  return rest
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

function loggedFailure(failure: SessionFailure, detail: string): SessionFailure {
  log(`面板会话失败（${String(failure.status)} ${failure.code}）：${detail}`);
  return failure;
}

export function classifySessionFailure(error: unknown): SessionFailure {
  if (error instanceof z.ZodError) {
    return {
      status: 400,
      code: "invalid_payload",
      message: "请求参数不合法",
      issues: error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message
      }))
    };
  }
  if (error instanceof PanelSessionPayloadError) {
    return { status: 400, code: "invalid_payload", message: error.message };
  }
  if (error instanceof PanelSessionRequestError) return error.failure;
  if (error instanceof PanelSessionUnavailableError) {
    return loggedFailure(
      { status: 503, code: "session_unavailable", message: "会话服务不可用" },
      error.message
    );
  }
  const message = errorMessage(error);
  const base = message.split(":")[0]?.trim() ?? "";
  if (base === "session-corrupt") {
    return loggedFailure(
      { status: 500, code: "session_corrupt", message: "会话数据损坏或不可读" },
      message
    );
  }
  if (NOT_FOUND_BASES.has(base)) {
    return {
      status: 404,
      code: base.replaceAll("-", "_"),
      message: base === "session-not-found" ? "未知会话" : "未知用例"
    };
  }
  if (base.startsWith("invalid-")) {
    return { status: 400, code: base.replaceAll("-", "_"), message: "会话或计划标识非法" };
  }
  if (base === "plan-generation-unavailable") {
    return {
      status: 503,
      code: "plan_generation_unavailable",
      message: "计划生成需要可用 LLM：请先配置 active LLM，或改用 tests.json + caseId"
    };
  }
  if (BAD_REQUEST_BASES.has(base)) {
    const simple =
      base === "session-plan-required"
        ? "缺少测试目标或计划"
        : base === "session-plan-revision"
          ? "计划版本非法"
          : base === "attempt-invalid"
            ? "执行记录不合法"
            : message;
    return { status: 400, code: base.replaceAll("-", "_"), message: simple };
  }
  if (CONFLICT_BASES.has(base)) {
    const lossCodes =
      base === "accepted-loss-required" ? lossCodesFrom(message) : undefined;
    return {
      status: 409,
      code: base.replaceAll("-", "_"),
      message,
      ...(lossCodes === undefined ? {} : { lossCodes })
    };
  }
  if (UNAVAILABLE_BASES.has(base)) {
    return loggedFailure(
      { status: 503, code: "session_unavailable", message: "会话服务不可用" },
      message
    );
  }
  return loggedFailure(
    {
      status: 500,
      code: "session_action_failed",
      message: "服务内部错误（已写日志）"
    },
    message
  );
}

function failureOutcome(
  error: unknown,
  auditAction: string
): PanelSessionActionOutcome {
  const failure = classifySessionFailure(error);
  return {
    status: failure.status,
    body: {
      ok: false,
      error: failure.message,
      code: failure.code,
      ...(failure.lossCodes === undefined ? {} : { lossCodes: failure.lossCodes }),
      ...(failure.issues === undefined ? {} : { issues: failure.issues })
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
        const createInput = createInputFrom(parsed);
        if (createInput.testsPath !== undefined) {
          createInput.testsPath = projectArtemisTestsPath(
            input.rootPath,
            createInput.testsPath
          );
        }
        const snapshot = await service.createSession(createInput);
        try {
          await service.preflight(snapshot.id);
        } catch (error) {
          log(`面板会话创建后宿主预检失败：${snapshot.id} · ${errorMessage(error)}`);
        }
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
      case "preflight": {
        const sessionId = targetSessionId(parsed);
        const preflight = await service.preflight(sessionId, parsed.expectedPlanRevision);
        return {
          status: 200,
          body: { ...(await snapshotPayload(service, sessionId, "preflight")), preflight },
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
      case "recover": {
        const recovered = await service.recoverInterrupted();
        return {
          status: 200,
          body: {
            ok: true,
            action: "recover",
            recovered: recovered.map((session) => session.id)
          },
          auditAction,
          refs: {}
        };
      }
    }
    throw new PanelSessionPayloadError("未知会话动作");
  } catch (error) {
    return failureOutcome(error, auditAction);
  }
}
