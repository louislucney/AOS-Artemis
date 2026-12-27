import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import { writeFileAtomic } from "../util.js";
import { withFileLock } from "../web/lock.js";
import type { TestIntent, TestPlan } from "./test-plan.js";
import { testIntentSchema, testPlanSchema } from "./test-plan.js";

export type SessionStatus =
  | "planning"
  | "ready"
  | "needs-input"
  | "running"
  | "paused"
  | "completed"
  | "cancelled"
  | "error";

export type SessionVerdict =
  | "passed"
  | "passed-with-warnings"
  | "failed"
  | "unverified";

export type SessionAttemptStatus = "completed" | "error" | "cancelled";
export type SessionAttemptKind = "initial" | "retry-case" | "retry-step";
export type SessionStepStatus = "passed" | "failed" | "skipped" | "warning" | "unverified";

export const SESSION_UNVERIFIED_CAUSES = [
  "proxy-assertions-unresolved",
  "manual-required-skipped",
  "manual-optional-skipped",
  "no-executed",
  "process-restarted",
  "native-execution-error",
  "native-minimum-check-unavailable"
] as const;

export type SessionUnverifiedCause = (typeof SESSION_UNVERIFIED_CAUSES)[number];

export type SessionInterventionKind =
  | "pause"
  | "resume"
  | "retry"
  | "takeover"
  | "skip"
  | "stop";

export interface SessionIntervention {
  at: string;
  kind: SessionInterventionKind;
  planRevision: number;
  stepId?: string;
}

export interface SessionInterventionRecord extends SessionIntervention {
  attemptId: string;
}

const TERMINAL_SESSION_STATUSES = new Set<SessionStatus>([
  "completed",
  "cancelled",
  "error"
]);

export interface SessionAssertionFailures {
  hard: number;
  soft: number;
}

export interface SessionSourceSnapshotRef {
  path: string;
  sha256: string;
  nativeReady: boolean;
}

export interface SessionGate {
  attemptId: string;
  result: "pass" | "fail";
  reasons: string[];
}

export interface SessionResult {
  attemptId: string;
  verdict: SessionVerdict;
  assertionFailures: SessionAssertionFailures;
  gate: SessionGate;
}

export interface SessionStepResult {
  stepId: string;
  index: number;
  status: SessionStepStatus;
  severity?: "hard" | "soft";
}

export interface SessionAttempt {
  attemptId: string;
  sessionId: string;
  planId: string;
  planRevision: number;
  kind: SessionAttemptKind;
  status: SessionAttemptStatus;
  verdict: SessionVerdict;
  assertionFailures: SessionAssertionFailures;
  startedAt: string;
  finishedAt: string;
  steps: SessionStepResult[];
  interventions?: SessionIntervention[];
  unverifiedCause?: SessionUnverifiedCause;
  reason?: string;
  traceId?: string | null;
  recovered?: boolean;
}

export interface TestSession {
  id: string;
  sessionGroupId: string;
  projectId: string;
  taskId: string | null;
  status: SessionStatus;
  intent: TestIntent;
  planId: string;
  planRevision: number;
  platform: "ios" | "android";
  deviceSerial: string;
  stopRequested?: boolean;
  /** 创建时持久化的 source-case 快照要求；null/缺省表示显式 plan-only。 */
  sourceSnapshot?: SessionSourceSnapshotRef | null;
  startedAt: string | null;
  finishedAt: string | null;
  result: SessionResult | null;
}

export interface SessionEventInput {
  type: string;
  at?: string;
  attemptId?: string;
  payload?: unknown;
}

export interface SessionEvent {
  seq: number;
  sessionId: string;
  at: string;
  type: string;
  attemptId?: string;
  payload?: unknown;
}

export interface SessionSnapshot extends TestSession {
  plan: TestPlan | null;
  attempts: SessionAttempt[];
  events: SessionEvent[];
  warnings: string[];
}

export interface CreateSessionInput {
  id?: string;
  sessionGroupId?: string;
  projectId?: string;
  taskId?: string | null;
  status?: SessionStatus;
  intent: TestIntent;
  planId: string;
  planRevision?: number;
  platform: "ios" | "android";
  deviceSerial: string;
  sourceSnapshot?: SessionSourceSnapshotRef | null;
  /** 在 session 锁内写快照并返回元数据；用于保证 create 与快照同源。 */
  materializeSourceSnapshot?: () => SessionSourceSnapshotRef;
  stopRequested?: boolean;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export interface UpdateSessionPatch {
  status?: SessionStatus;
  stopRequested?: boolean;
  startedAt?: string | null;
  finishedAt?: string | null;
  taskId?: string | null;
}

export interface SavePlanInput {
  sessionId: string;
  plan: TestPlan;
  expectedRevision: number;
}

export type SessionReceiptKind = "start" | "stop" | "retry-case";

export interface SessionCommandReceipt {
  receiptId: string;
  commandId: string;
  sessionId: string;
  kind: SessionReceiptKind;
  acceptedAt: string;
  attemptId?: string;
}

export interface BeginRunContext {
  session: TestSession;
  plan: TestPlan;
  attemptId: string;
}

export interface BeginRunInput {
  sessionId: string;
  commandId: string;
  kind: "initial" | "retry-case";
  expectedPlanRevision?: number;
  /** Reserve a filesystem-safe attempt id while holding the session lock. */
  reserveAttemptId?: (attempts: readonly SessionAttempt[]) => string;
  /** Exclusive attempt materialization (tests.json) while holding the session lock. */
  materialize: (context: BeginRunContext) => void | Promise<void>;
  buildRunStartedPayload?: (context: BeginRunContext) => unknown;
  buildAttemptStartedPayload?: (context: BeginRunContext) => unknown;
}

export interface BeginRunResult {
  receipt: SessionCommandReceipt;
  duplicate: boolean;
  session: TestSession;
  plan: TestPlan | null;
  attemptId: string | null;
}

export interface RequestStopInput {
  sessionId: string;
  commandId: string;
  stop: "case-boundary" | "current-case" | "step" | "none";
}

export interface RequestStopResult {
  receipt: SessionCommandReceipt;
  duplicate: boolean;
  session: TestSession;
}

export interface MarkRunFailedInput {
  attemptId?: string;
  reason: string;
}

export interface SessionStoreOptions {
  ownerId?: string;
  now?: () => Date;
  newId?: () => string;
}

export interface SessionGateOptions {
  failOnSoftAssertions?: boolean;
}

interface StoredSessionDocument {
  schemaVersion: 1;
  ownerId: string;
  updatedAt: string;
  session: TestSession;
  attempts: SessionAttempt[];
}

const sessionStatusSchema = z.enum([
  "planning",
  "ready",
  "needs-input",
  "running",
  "paused",
  "completed",
  "cancelled",
  "error"
]);
const sessionVerdictSchema = z.enum([
  "passed",
  "passed-with-warnings",
  "failed",
  "unverified"
]);
const sessionAttemptStatusSchema = z.enum(["completed", "error", "cancelled"]);
const sessionAttemptKindSchema = z.enum(["initial", "retry-case", "retry-step"]);
const sessionStepStatusSchema = z.enum(["passed", "failed", "skipped", "warning", "unverified"]);
const sessionSeveritySchema = z.enum(["hard", "soft"]);
const sessionUnverifiedCauseSchema = z.enum(SESSION_UNVERIFIED_CAUSES);
const sessionInterventionKindSchema = z.enum([
  "pause",
  "resume",
  "retry",
  "takeover",
  "skip",
  "stop"
]);

const idSchema = z.string().trim().min(1);
const nonNegativeIntSchema = z.number().int().nonnegative();

const assertionFailuresSchema: z.ZodType<SessionAssertionFailures> =
  z.strictObject({
    hard: nonNegativeIntSchema,
    soft: nonNegativeIntSchema
  });

const sessionGateSchema: z.ZodType<SessionGate> = z.strictObject({
  attemptId: idSchema,
  result: z.enum(["pass", "fail"]),
  reasons: z.array(z.string())
});

const sessionResultSchema: z.ZodType<SessionResult> = z.strictObject({
  attemptId: idSchema,
  verdict: sessionVerdictSchema,
  assertionFailures: assertionFailuresSchema,
  gate: sessionGateSchema
});

const sessionStepResultSchema: z.ZodType<SessionStepResult> = z.strictObject({
  stepId: idSchema,
  index: nonNegativeIntSchema,
  status: sessionStepStatusSchema,
  severity: sessionSeveritySchema.optional()
});

const sourceSnapshotRefSchema: z.ZodType<SessionSourceSnapshotRef> = z.strictObject({
  path: z.string().trim().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  nativeReady: z.boolean()
});

const sessionInterventionSchema: z.ZodType<SessionIntervention> = z.strictObject({
  at: z.string().min(1),
  kind: sessionInterventionKindSchema,
  planRevision: z.number().int().positive(),
  stepId: z.string().trim().min(1).optional()
});

const testSessionSchema: z.ZodType<TestSession> = z
  .strictObject({
    id: idSchema,
    sessionGroupId: idSchema,
    projectId: z.string().min(1),
    taskId: z.string().nullable(),
    status: sessionStatusSchema,
    intent: testIntentSchema,
    planId: idSchema,
    planRevision: z.number().int().positive(),
    platform: z.enum(["ios", "android"]),
    deviceSerial: z.string(),
    stopRequested: z.boolean().optional(),
    sourceSnapshot: sourceSnapshotRefSchema.nullable().optional(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    result: sessionResultSchema.nullable()
  })
  .superRefine((session, ctx) => {
    if (TERMINAL_SESSION_STATUSES.has(session.status) && session.result === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "终态 session 必须有 result",
        path: ["result"]
      });
    }
    if (session.status === "needs-input" && session.result !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "needs-input session 不得携带 result",
        path: ["result"]
      });
    }
  });

const sessionAttemptSchema: z.ZodType<SessionAttempt> = z
  .strictObject({
    attemptId: idSchema,
    sessionId: idSchema,
    planId: idSchema,
    planRevision: z.number().int().positive(),
    kind: sessionAttemptKindSchema,
    status: sessionAttemptStatusSchema,
    verdict: sessionVerdictSchema,
    assertionFailures: assertionFailuresSchema,
    startedAt: z.string().min(1),
    finishedAt: z.string().min(1),
    steps: z.array(sessionStepResultSchema),
    interventions: z.array(sessionInterventionSchema).optional(),
    unverifiedCause: sessionUnverifiedCauseSchema.optional(),
    reason: z.string().optional(),
    traceId: z.string().nullable().optional(),
    recovered: z.boolean().optional()
  })
  .superRefine((attempt, ctx) => {
    if (attempt.status !== "completed" && attempt.verdict !== "unverified") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "error/cancelled attempt 只能是 unverified",
        path: ["verdict"]
      });
    }
    if (
      attempt.assertionFailures.hard > 0 &&
      (attempt.verdict === "passed" || attempt.verdict === "passed-with-warnings")
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "存在硬断言失败却标记通过",
        path: ["assertionFailures", "hard"]
      });
    }
  });

const sessionEventSchema: z.ZodType<SessionEvent> = z.strictObject({
  seq: z.number().int().positive(),
  sessionId: idSchema,
  at: z.string().min(1),
  type: z.string().trim().min(1),
  attemptId: idSchema.optional(),
  payload: z.unknown().optional()
});

const storedSessionDocumentSchema: z.ZodType<StoredSessionDocument> =
  z.strictObject({
    schemaVersion: z.literal(1),
    ownerId: z.string().min(1),
    updatedAt: z.string().min(1),
    session: testSessionSchema,
    attempts: z.array(sessionAttemptSchema)
  });

const SESSION_DIR = "sessions";
const SESSION_PLAN_DIR = "session-plans";

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code !== undefined && code < 0x20) return true;
  }
  return false;
}

function assertSegment(value: string, label: string): string {
  if (
    value.trim() === "" ||
    value !== value.trim() ||
    value === "." ||
    value === ".." ||
    hasControlCharacter(value) ||
    /[\\/:*?"<>|]/.test(value)
  ) {
    throw new Error(`invalid-${label}: ${value}`);
  }
  return value;
}

function designRoot(rootPath: string): string {
  return path.join(rootPath, ".artemis", "design");
}

export function sessionsDir(rootPath: string): string {
  return path.join(designRoot(rootPath), SESSION_DIR);
}

export function sessionFile(rootPath: string, sessionId: string): string {
  return path.join(sessionsDir(rootPath), `${assertSegment(sessionId, "session-id")}.json`);
}

export function sessionEventsFile(rootPath: string, sessionId: string): string {
  return path.join(
    sessionsDir(rootPath),
    `${assertSegment(sessionId, "session-id")}.events.jsonl`
  );
}

export function sessionPlansDir(rootPath: string, planId: string): string {
  return path.join(designRoot(rootPath), SESSION_PLAN_DIR, assertSegment(planId, "plan-id"));
}

export function sessionPlanFile(
  rootPath: string,
  planId: string,
  revision: number
): string {
  if (!Number.isInteger(revision) || revision <= 0) {
    throw new Error(`invalid-plan-revision: ${String(revision)}`);
  }
  return path.join(sessionPlansDir(rootPath, planId), `${String(revision)}.json`);
}

function isCompleteAttempt(attempt: SessionAttempt): boolean {
  return attempt.kind !== "retry-step";
}

/** recordAttempt 不再用缺省 0 补计数：缺失/非法 kind、steps 或断言计数一律 fail closed。 */
function requireAttemptPayload(attempt: SessionAttempt): SessionAttempt {
  const candidate = attempt as Partial<SessionAttempt>;
  if (
    candidate.kind !== "initial" &&
    candidate.kind !== "retry-case" &&
    candidate.kind !== "retry-step"
  ) {
    throw new Error(`attempt-invalid:kind:${String(candidate.kind)}`);
  }
  if (!Array.isArray(candidate.steps)) {
    throw new Error("attempt-invalid:steps");
  }
  const failures = candidate.assertionFailures as unknown;
  if (failures === null || typeof failures !== "object" || Array.isArray(failures)) {
    throw new Error("attempt-invalid:assertion-failures");
  }
  const record = failures as { hard?: unknown; soft?: unknown };
  for (const [label, value] of [
    ["hard", record.hard],
    ["soft", record.soft]
  ] as const) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw new Error(`attempt-invalid:assertion-failures:${label}`);
    }
  }
  return attempt;
}

function firstCompleteAttempt(
  attempts: readonly SessionAttempt[]
): SessionAttempt | null {
  return attempts.find(isCompleteAttempt) ?? null;
}

function uniqueAttemptId(
  base: string,
  attempts: readonly SessionAttempt[]
): string {
  const taken = new Set(attempts.map((attempt) => attempt.attemptId));
  if (!taken.has(base)) return base;
  let suffix = 2;
  while (taken.has(`${base}-${String(suffix)}`)) suffix += 1;
  return `${base}-${String(suffix)}`;
}

function nextRunAttemptId(attempts: readonly SessionAttempt[]): string {
  let number = attempts.length + 1;
  while (attempts.some((attempt) => attempt.attemptId === `attempt-${String(number)}`)) {
    number += 1;
  }
  return `attempt-${String(number)}`;
}

function receiptFor(
  sessionId: string,
  commandId: string,
  kind: SessionReceiptKind,
  acceptedAt: string,
  attemptId?: string
): SessionCommandReceipt {
  return {
    receiptId: `receipt-${commandId}`,
    commandId,
    sessionId,
    kind,
    acceptedAt,
    ...(attemptId === undefined ? {} : { attemptId })
  };
}

function attemptReason(attempt: SessionAttempt, fallback: string): string {
  const reason = attempt.reason?.trim();
  return reason === undefined || reason === "" ? fallback : reason;
}

export function evaluateSessionGate(
  attempt: SessionAttempt,
  options: SessionGateOptions = {}
): SessionGate {
  if (attempt.status === "error") {
    return {
      attemptId: attempt.attemptId,
      result: "fail",
      reasons: [attempt.unverifiedCause ?? attemptReason(attempt, "error")]
    };
  }
  if (attempt.status === "cancelled") {
    return {
      attemptId: attempt.attemptId,
      result: "fail",
      reasons: [attempt.unverifiedCause ?? attemptReason(attempt, "cancelled")]
    };
  }
  if (attempt.verdict === "failed") {
    return {
      attemptId: attempt.attemptId,
      result: "fail",
      reasons: [
        attempt.assertionFailures.hard > 0
          ? `failed:${String(attempt.assertionFailures.hard)}`
          : attemptReason(attempt, "failed")
      ]
    };
  }
  if (
    attempt.verdict === "passed-with-warnings" &&
    options.failOnSoftAssertions === true &&
    attempt.assertionFailures.soft > 0
  ) {
    return {
      attemptId: attempt.attemptId,
      result: "fail",
      reasons: [`soft-assertions:${String(attempt.assertionFailures.soft)}`]
    };
  }
  if (attempt.verdict === "unverified") {
    switch (attempt.unverifiedCause) {
      case "proxy-assertions-unresolved":
      case "manual-optional-skipped":
        return { attemptId: attempt.attemptId, result: "pass", reasons: [] };
      case "manual-required-skipped":
      case "no-executed":
      case "process-restarted":
      case "native-execution-error":
      case "native-minimum-check-unavailable":
        return {
          attemptId: attempt.attemptId,
          result: "fail",
          reasons: [attempt.unverifiedCause]
        };
      case undefined:
        return {
          attemptId: attempt.attemptId,
          result: "fail",
          reasons: ["unverified-cause-missing"]
        };
      default:
        return {
          attemptId: attempt.attemptId,
          result: "fail",
          reasons: ["unverified-cause-invalid"]
        };
    }
  }
  return { attemptId: attempt.attemptId, result: "pass", reasons: [] };
}

interface EventScan {
  events: SessionEvent[];
  warnings: string[];
}

const PROCESS_OWNER_ID = `session-store:${String(process.pid)}:${randomUUID()}`;

export class SessionStore {
  private readonly rootPath: string;
  readonly ownerId: string;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(rootPath: string, options: SessionStoreOptions = {}) {
    this.rootPath = path.resolve(rootPath);
    this.ownerId = options.ownerId ?? PROCESS_OWNER_ID;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => `sess-${randomUUID()}`);
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private readDocument(sessionId: string): StoredSessionDocument | null {
    const file = sessionFile(this.rootPath, sessionId);
    if (!fs.existsSync(file)) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      throw new Error(`session-corrupt:${sessionId}`);
    }
    const parsed = storedSessionDocumentSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`session-corrupt:${sessionId}`);
    return parsed.data;
  }

  private requireDocument(sessionId: string): StoredSessionDocument {
    const document = this.readDocument(sessionId);
    if (document === null) throw new Error(`session-not-found:${sessionId}`);
    return document;
  }

  private writeDocument(document: StoredSessionDocument): void {
    writeFileAtomic(
      sessionFile(this.rootPath, document.session.id),
      `${JSON.stringify(document, null, 2)}\n`
    );
  }

  private sessionLockFile(sessionId: string): string {
    return path.join(
      sessionsDir(this.rootPath),
      `${assertSegment(sessionId, "session-id")}.lock`
    );
  }

  private withSessionLock<T>(
    sessionId: string,
    fn: () => Promise<T>
  ): Promise<T> {
    return withFileLock(this.sessionLockFile(sessionId), fn);
  }

  private scanEvents(sessionId: string): EventScan {
    const file = sessionEventsFile(this.rootPath, sessionId);
    if (!fs.existsSync(file)) return { events: [], warnings: [] };
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    const events: SessionEvent[] = [];
    const warnings: string[] = [];
    lines.forEach((line, index) => {
      if (line.trim() === "") return;
      const lineNumber = index + 1;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        warnings.push(`event-line:${String(lineNumber)}:invalid-json`);
        return;
      }
      const parsed = sessionEventSchema.safeParse(raw);
      if (!parsed.success) {
        warnings.push(`event-line:${String(lineNumber)}:invalid-event`);
        return;
      }
      if (parsed.data.sessionId !== sessionId) {
        warnings.push(`event-line:${String(lineNumber)}:session-mismatch`);
        return;
      }
      events.push(parsed.data);
    });
    return { events, warnings };
  }

  private findReceiptLocked(
    sessionId: string,
    commandId: string
  ): SessionCommandReceipt | null {
    for (const event of this.scanEvents(sessionId).events) {
      if (event.type !== "command.received") continue;
      const payload =
        event.payload !== null &&
        typeof event.payload === "object" &&
        !Array.isArray(event.payload)
          ? (event.payload as Record<string, unknown>)
          : null;
      if (payload === null || payload.commandId !== commandId) continue;
      const kind = payload.kind;
      if (
        typeof payload.receiptId !== "string" ||
        typeof payload.acceptedAt !== "string" ||
        (kind !== "start" && kind !== "stop" && kind !== "retry-case")
      ) {
        continue;
      }
      return {
        receiptId: payload.receiptId,
        commandId,
        sessionId,
        kind,
        acceptedAt: payload.acceptedAt,
        ...(typeof payload.attemptId === "string" ? { attemptId: payload.attemptId } : {})
      };
    }
    return null;
  }

  private readPlanSnapshot(
    session: TestSession
  ): { plan: TestPlan | null; warning: string | null } {
    const file = sessionPlanFile(
      this.rootPath,
      session.planId,
      session.planRevision
    );
    if (!fs.existsSync(file)) {
      return {
        plan: null,
        warning: `plan-missing:${session.planId}@${String(session.planRevision)}`
      };
    }
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      return {
        plan: null,
        warning: `plan-corrupt:${session.planId}@${String(session.planRevision)}`
      };
    }
    const parsed = testPlanSchema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.id !== session.planId ||
      parsed.data.revision !== session.planRevision
    ) {
      return {
        plan: null,
        warning: `plan-corrupt:${session.planId}@${String(session.planRevision)}`
      };
    }
    return { plan: parsed.data, warning: null };
  }

  async create(input: CreateSessionInput): Promise<TestSession> {
    const id = input.id ?? this.newId();
    assertSegment(id, "session-id");
    assertSegment(input.planId, "plan-id");
    if (input.status !== undefined && TERMINAL_SESSION_STATUSES.has(input.status)) {
      throw new Error(`terminal-status-requires-attempt:${input.status}`);
    }
    return this.withSessionLock(id, async () => {
      if (this.readDocument(id) !== null) {
        throw new Error(`session-exists:${id}`);
      }
      const sourceSnapshot =
        input.materializeSourceSnapshot?.() ?? input.sourceSnapshot;
      const session = testSessionSchema.parse({
        id,
        sessionGroupId: input.sessionGroupId ?? id,
        projectId:
          input.projectId === undefined || input.projectId.trim() === ""
            ? path.basename(this.rootPath) || "project"
            : input.projectId,
        taskId: input.taskId ?? null,
        status: input.status ?? "planning",
        intent: input.intent,
        planId: input.planId,
        planRevision: input.planRevision ?? 1,
        platform: input.platform,
        deviceSerial: input.deviceSerial,
        ...(input.stopRequested === undefined
          ? {}
          : { stopRequested: input.stopRequested }),
        ...(sourceSnapshot === undefined ? {} : { sourceSnapshot }),
        startedAt: input.startedAt ?? null,
        finishedAt: input.finishedAt ?? null,
        result: null
      });
      this.writeDocument({
        schemaVersion: 1,
        ownerId: this.ownerId,
        updatedAt: this.nowIso(),
        session,
        attempts: []
      });
      this.appendEventLocked(id, {
        type: "session.created",
        payload: { status: session.status }
      });
      return structuredClone(session);
    });
  }

  async get(sessionId: string): Promise<TestSession | null> {
    const document = this.readDocument(sessionId);
    return document === null ? null : structuredClone(document.session);
  }

  async savePlan(input: SavePlanInput): Promise<TestPlan> {
    return this.withSessionLock(input.sessionId, async () => {
      const document = this.requireDocument(input.sessionId);
      if (document.session.status === "running") {
        throw new Error("session-running:running");
      }
      if (document.session.status === "paused") {
        throw new Error("session-not-editable:paused");
      }
      if (TERMINAL_SESSION_STATUSES.has(document.session.status)) {
        throw new Error(`session-terminal:${document.session.status}`);
      }
      if (input.expectedRevision !== document.session.planRevision) {
        throw new Error(
          `stale-plan: 期望 revision ${String(input.expectedRevision)}，当前 ${String(document.session.planRevision)}`
        );
      }
      const plan = testPlanSchema.parse(input.plan);
      assertSegment(plan.id, "plan-id");
      if (plan.id !== document.session.planId) {
        throw new Error(`plan-id-mismatch: ${plan.id}`);
      }
      const currentRevision = document.session.planRevision;
      const file = sessionPlanFile(this.rootPath, plan.id, plan.revision);
      if (fs.existsSync(file)) {
        let existing: TestPlan | null = null;
        try {
          const parsed = testPlanSchema.safeParse(
            JSON.parse(fs.readFileSync(file, "utf8"))
          );
          existing = parsed.success ? parsed.data : null;
        } catch {
          existing = null;
        }
        if (existing === null || !isDeepStrictEqual(existing, plan)) {
          throw new Error(
            `plan-revision-immutable:${plan.id}@${String(plan.revision)}`
          );
        }
        if (plan.revision === currentRevision) {
          return structuredClone(plan);
        }
        if (plan.revision === currentRevision + 1) {
          document.session.planRevision = plan.revision;
          document.updatedAt = this.nowIso();
          this.writeDocument(document);
          this.appendEventLocked(input.sessionId, {
            type: "plan.saved",
            payload: {
              planId: plan.id,
              revision: plan.revision,
              recovered: true
            }
          });
          return structuredClone(plan);
        }
        throw new Error(
          `plan-revision-gap: 当前 ${String(currentRevision)}，提交 ${String(plan.revision)}`
        );
      }
      if (
        plan.revision !== currentRevision &&
        plan.revision !== currentRevision + 1
      ) {
        throw new Error(
          `plan-revision-gap: 当前 ${String(currentRevision)}，提交 ${String(plan.revision)}`
        );
      }
      writeFileAtomic(file, `${JSON.stringify(plan, null, 2)}\n`);
      document.session.planRevision = plan.revision;
      document.updatedAt = this.nowIso();
      this.writeDocument(document);
      this.appendEventLocked(input.sessionId, {
        type: "plan.saved",
        payload: { planId: plan.id, revision: plan.revision }
      });
      return structuredClone(plan);
    });
  }

  async beginRun(input: BeginRunInput): Promise<BeginRunResult> {
    return this.withSessionLock(input.sessionId, async () => {
      const document = this.requireDocument(input.sessionId);
      const existing = this.findReceiptLocked(input.sessionId, input.commandId);
      if (existing !== null) {
        const planRead = this.readPlanSnapshot(document.session);
        return {
          receipt: existing,
          duplicate: true,
          session: structuredClone(document.session),
          plan: planRead.plan === null ? null : structuredClone(planRead.plan),
          attemptId: existing.attemptId ?? null
        };
      }
      if (
        input.expectedPlanRevision !== undefined &&
        input.expectedPlanRevision !== document.session.planRevision
      ) {
        throw new Error(
          `stale-plan: 期望 revision ${String(input.expectedPlanRevision)}，当前 ${String(document.session.planRevision)}`
        );
      }
      if (input.kind === "retry-case") {
        if (!TERMINAL_SESSION_STATUSES.has(document.session.status)) {
          throw new Error(`session-not-terminal:${document.session.status}`);
        }
      } else if (TERMINAL_SESSION_STATUSES.has(document.session.status)) {
        throw new Error(`session-terminal:${document.session.status}`);
      } else if (
        document.session.status !== "ready" &&
        document.session.status !== "needs-input"
      ) {
        throw new Error(`session-not-ready:${document.session.status}`);
      }
      const planRead = this.readPlanSnapshot(document.session);
      if (planRead.plan === null) {
        throw new Error(
          `plan-missing:${document.session.planId}@${String(document.session.planRevision)}`
        );
      }
      const attemptId = input.reserveAttemptId
        ? input.reserveAttemptId(document.attempts)
        : nextRunAttemptId(document.attempts);
      assertSegment(attemptId, "attempt-id");
      const context: BeginRunContext = {
        session: structuredClone(document.session),
        plan: structuredClone(planRead.plan),
        attemptId
      };
      const runStartedPayload = input.buildRunStartedPayload?.(context);
      const attemptStartedPayload = input.buildAttemptStartedPayload?.(context);
      await input.materialize(context);

      const acceptedAt = this.nowIso();
      const receipt = receiptFor(
        input.sessionId,
        input.commandId,
        input.kind === "initial" ? "start" : "retry-case",
        acceptedAt,
        attemptId
      );
      const session = testSessionSchema.parse({
        ...document.session,
        status: "running",
        stopRequested: false,
        startedAt: document.session.startedAt ?? acceptedAt,
        finishedAt: null
      });
      document.session = session;
      document.updatedAt = acceptedAt;
      this.writeDocument(document);
      this.appendEventLocked(input.sessionId, {
        type: "session.updated",
        payload: { status: "running" }
      });
      this.appendEventLocked(input.sessionId, {
        type: "command.received",
        payload: receipt
      });
      this.appendEventLocked(input.sessionId, {
        type: "session.run-started",
        attemptId,
        payload: runStartedPayload ?? {}
      });
      this.appendEventLocked(input.sessionId, {
        type: "attempt.started",
        attemptId,
        payload: attemptStartedPayload ?? {}
      });
      return {
        receipt,
        duplicate: false,
        session: structuredClone(session),
        plan: structuredClone(planRead.plan),
        attemptId
      };
    });
  }

  async requestStop(input: RequestStopInput): Promise<RequestStopResult> {
    return this.withSessionLock(input.sessionId, async () => {
      const document = this.requireDocument(input.sessionId);
      const existing = this.findReceiptLocked(input.sessionId, input.commandId);
      if (existing !== null) {
        return {
          receipt: existing,
          duplicate: true,
          session: structuredClone(document.session)
        };
      }
      if (TERMINAL_SESSION_STATUSES.has(document.session.status)) {
        throw new Error(`session-terminal:${document.session.status}`);
      }
      if (document.session.status !== "running") {
        throw new Error(`session-not-running:${document.session.status}`);
      }
      const acceptedAt = this.nowIso();
      const receipt = receiptFor(
        input.sessionId,
        input.commandId,
        "stop",
        acceptedAt
      );
      const session = testSessionSchema.parse({
        ...document.session,
        stopRequested: true
      });
      document.session = session;
      document.updatedAt = acceptedAt;
      this.writeDocument(document);
      this.appendEventLocked(input.sessionId, {
        type: "session.updated",
        payload: { status: session.status }
      });
      this.appendEventLocked(input.sessionId, {
        type: "command.received",
        payload: receipt
      });
      this.appendEventLocked(input.sessionId, {
        type: "control.stop",
        payload: { commandId: input.commandId, stop: input.stop }
      });
      return {
        receipt,
        duplicate: false,
        session: structuredClone(session)
      };
    });
  }

  async markRunFailed(
    sessionId: string,
    input: MarkRunFailedInput
  ): Promise<SessionSnapshot> {
    return this.withSessionLock(sessionId, async () => {
      const document = this.requireDocument(sessionId);
      if (TERMINAL_SESSION_STATUSES.has(document.session.status)) {
        return this.readSnapshotLocked(sessionId);
      }
      const at = this.nowIso();
      const existingFirst = firstCompleteAttempt(document.attempts);
      const requestedId = input.attemptId?.trim();
      const attemptId =
        requestedId !== undefined &&
        requestedId !== "" &&
        !document.attempts.some((attempt) => attempt.attemptId === requestedId)
          ? requestedId
          : uniqueAttemptId(`recovered-${sessionId}`, document.attempts);
      const attempt = sessionAttemptSchema.parse({
        attemptId,
        sessionId,
        planId: document.session.planId,
        planRevision: document.session.planRevision,
        kind: existingFirst === null ? "initial" : "retry-case",
        status: "error",
        verdict: "unverified",
        assertionFailures: { hard: 0, soft: 0 },
        startedAt: document.session.startedAt ?? at,
        finishedAt: at,
        steps: [],
        reason: input.reason,
        recovered: true
      });
      const storedGate = document.session.result?.gate;
      const first = existingFirst ?? attempt;
      const gate =
        existingFirst === null
          ? evaluateSessionGate(first)
          : storedGate?.attemptId === existingFirst.attemptId
            ? storedGate
            : evaluateSessionGate(existingFirst);
      document.attempts.push(attempt);
      document.session.status = "error";
      document.session.finishedAt = at;
      document.session.result = {
        attemptId,
        verdict: "unverified",
        assertionFailures: { hard: 0, soft: 0 },
        gate: structuredClone(gate)
      };
      document.updatedAt = at;
      this.writeDocument(document);
      this.appendEventLocked(sessionId, {
        type: "session.record-failed",
        attemptId,
        payload: { reason: input.reason }
      });
      this.appendEventLocked(sessionId, {
        type: "attempt.recorded",
        attemptId,
        payload: { kind: attempt.kind, status: attempt.status, verdict: attempt.verdict }
      });
      return this.readSnapshotLocked(sessionId);
    });
  }

  private appendEventLocked(
    sessionId: string,
    input: SessionEventInput
  ): SessionEvent {
    this.requireDocument(sessionId);
    const { events } = this.scanEvents(sessionId);
    const seq = events.reduce((max, event) => Math.max(max, event.seq), 0) + 1;
    const event = sessionEventSchema.parse({
      seq,
      sessionId,
      at: input.at ?? this.nowIso(),
      type: input.type,
      ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
      ...(input.payload === undefined ? {} : { payload: input.payload })
    });
    const file = sessionEventsFile(this.rootPath, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(event)}\n`, "utf8");
    return structuredClone(event);
  }

  async appendEvent(
    sessionId: string,
    input: SessionEventInput,
    expectedPlanRevision?: number
  ): Promise<SessionEvent> {
    return this.withSessionLock(sessionId, async () => {
      const document = this.requireDocument(sessionId);
      if (expectedPlanRevision !== undefined && document.session.planRevision !== expectedPlanRevision) {
        throw new Error(`stale-plan: 期望 revision ${String(expectedPlanRevision)}，当前 ${String(document.session.planRevision)}`);
      }
      return this.appendEventLocked(sessionId, input);
    });
  }

  async updateSession(
    sessionId: string,
    patch: UpdateSessionPatch,
    options: { expectedPlanRevision?: number; events?: readonly SessionEventInput[] } = {}
  ): Promise<TestSession> {
    if (patch.status !== undefined && TERMINAL_SESSION_STATUSES.has(patch.status)) {
      throw new Error(`terminal-status-requires-attempt:${patch.status}`);
    }
    return this.withSessionLock(sessionId, async () => {
      const document = this.requireDocument(sessionId);
      const { expectedPlanRevision } = options;
      if (expectedPlanRevision !== undefined && document.session.planRevision !== expectedPlanRevision) {
        throw new Error(`stale-plan: 期望 revision ${String(expectedPlanRevision)}，当前 ${String(document.session.planRevision)}`);
      }
      if (
        patch.status === "needs-input" &&
        (document.attempts.length > 0 || document.session.result !== null)
      ) {
        throw new Error(`needs-input-after-attempt:${sessionId}`);
      }
      if (TERMINAL_SESSION_STATUSES.has(document.session.status)) {
        if (
          patch.status !== undefined ||
          patch.stopRequested !== undefined ||
          patch.startedAt !== undefined ||
          patch.finishedAt !== undefined
        ) {
          throw new Error(`session-terminal-immutable:${document.session.status}`);
        }
        return structuredClone(document.session);
      }
      if (
        document.session.status === "running" &&
        patch.status !== undefined &&
        patch.status !== "running"
      ) {
        throw new Error(`running-status-immutable:${patch.status}`);
      }
      const session = testSessionSchema.parse({
        ...document.session,
        ...(patch.status === undefined ? {} : { status: patch.status }),
        ...(patch.stopRequested === undefined
          ? {}
          : { stopRequested: patch.stopRequested }),
        ...(patch.startedAt === undefined ? {} : { startedAt: patch.startedAt }),
        ...(patch.finishedAt === undefined ? {} : { finishedAt: patch.finishedAt }),
        ...(patch.taskId === undefined ? {} : { taskId: patch.taskId })
      });
      document.session = session;
      document.updatedAt = this.nowIso();
      this.writeDocument(document);
      this.appendEventLocked(sessionId, {
        type: "session.updated",
        payload: { status: session.status }
      });
      for (const event of options.events ?? []) this.appendEventLocked(sessionId, event);
      return structuredClone(session);
    });
  }

  async recordAttempt(
    attempt: SessionAttempt,
    options: SessionGateOptions = {}
  ): Promise<SessionSnapshot> {
    const normalized = sessionAttemptSchema.parse(requireAttemptPayload(attempt));
    return this.withSessionLock(normalized.sessionId, async () => {
      const document = this.requireDocument(normalized.sessionId);
      if (
        document.attempts.some(
          (entry) => entry.attemptId === normalized.attemptId
        )
      ) {
        throw new Error(`attempt-exists:${normalized.attemptId}`);
      }
      if (normalized.planId !== document.session.planId) {
        throw new Error(`attempt-plan-mismatch:${normalized.planId}`);
      }

      const session = document.session;
      if (isCompleteAttempt(normalized)) {
        const existingFirst = firstCompleteAttempt(document.attempts);
        const first = existingFirst ?? normalized;
        const gate =
          session.result?.gate ?? evaluateSessionGate(first, options);
        session.status = normalized.status;
        session.startedAt = session.startedAt ?? normalized.startedAt;
        session.finishedAt = normalized.finishedAt;
        session.result = {
          attemptId: normalized.attemptId,
          verdict: normalized.verdict,
          assertionFailures: { ...normalized.assertionFailures },
          gate: structuredClone(gate)
        };
      }
      document.attempts.push(normalized);
      document.updatedAt = this.nowIso();
      this.writeDocument(document);
      this.appendEventLocked(normalized.sessionId, {
        type: "attempt.recorded",
        attemptId: normalized.attemptId,
        payload: {
          kind: normalized.kind,
          status: normalized.status,
          verdict: normalized.verdict
        }
      });
      return this.readSnapshotLocked(normalized.sessionId);
    });
  }

  private readSnapshotLocked(sessionId: string): SessionSnapshot {
    const document = this.requireDocument(sessionId);
    const eventScan = this.scanEvents(sessionId);
    const planRead = this.readPlanSnapshot(document.session);
    return {
      ...structuredClone(document.session),
      plan: planRead.plan === null ? null : structuredClone(planRead.plan),
      attempts: structuredClone(document.attempts),
      events: eventScan.events,
      warnings: [
        ...eventScan.warnings,
        ...(planRead.warning === null ? [] : [planRead.warning])
      ]
    };
  }

  async readSnapshot(sessionId: string): Promise<SessionSnapshot> {
    return this.withSessionLock(sessionId, async () =>
      this.readSnapshotLocked(sessionId)
    );
  }

  async recoverInterrupted(ownerId: string): Promise<TestSession[]> {
    if (ownerId.trim() === "") throw new Error("session-owner-required");
    const directory = sessionsDir(this.rootPath);
    if (!fs.existsSync(directory)) return [];
    const sessionIds = fs
      .readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .sort();
    const recovered: TestSession[] = [];
    for (const sessionId of sessionIds) {
      const session = await this.withSessionLock(sessionId, async () => {
        const document = this.readDocument(sessionId);
        if (document === null) return null;
        if (
          document.session.status !== "running" &&
          document.session.status !== "paused"
        ) {
          return null;
        }
        if (document.ownerId === ownerId) return null;

        const at = this.nowIso();
        const existingFirst = firstCompleteAttempt(document.attempts);
        const recoveryAttempt = sessionAttemptSchema.parse({
          attemptId: uniqueAttemptId(`recovered-${sessionId}`, document.attempts),
          sessionId,
          planId: document.session.planId,
          planRevision: document.session.planRevision,
          kind: existingFirst === null ? "initial" : "retry-case",
          status: "error",
          verdict: "unverified",
          assertionFailures: { hard: 0, soft: 0 },
          startedAt: document.session.startedAt ?? at,
          finishedAt: at,
          steps: [],
          unverifiedCause: "process-restarted",
          recovered: true
        });
        const storedGate = document.session.result?.gate;
        const gate =
          existingFirst === null
            ? evaluateSessionGate(recoveryAttempt)
            : storedGate?.attemptId === existingFirst.attemptId
              ? storedGate
              : evaluateSessionGate(existingFirst);
        document.attempts.push(recoveryAttempt);
        document.session.status = "error";
        document.session.finishedAt = at;
        document.session.result = {
          attemptId: recoveryAttempt.attemptId,
          verdict: "unverified",
          assertionFailures: { hard: 0, soft: 0 },
          gate: structuredClone(gate)
        };
        document.updatedAt = at;
        this.writeDocument(document);
        this.appendEventLocked(sessionId, {
          type: "session.recovered",
          attemptId: recoveryAttempt.attemptId,
          payload: {
            reason: "process-restarted",
            unverifiedCause: recoveryAttempt.unverifiedCause
          }
        });
        return structuredClone(document.session);
      });
      if (session !== null) recovered.push(session);
    }
    return recovered;
  }
}
