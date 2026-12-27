import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { z } from "zod";

import {
  classifyIosSerial
} from "../device/ios.js";
import {
  checkAndroidBootState,
  checkAndroidDeviceStorage,
  checkHostDisk,
  checkIosDeviceStorage,
  checkIosSystemDialog,
  guidedHostGate,
  type GuidedHostCheck,
  type GuidedRiskEvent
} from "./host-preflight.js";
import { parseResetPolicy, type ResetPolicy } from "../device/reset-policy.js";
import { log, logWarn } from "../log.js";
import { makeChatForRuntime } from "../llm/pool/chat-factory.js";
import type { ChatFn } from "../llm/chat.js";
import { redactSecretValues } from "../redaction.js";
import { loadWebSecrets, type SecretEntry } from "../web/llm/secrets.js";
import type { Runtime } from "../runtime.js";
import { errorMessage, writeFileAtomic } from "../util.js";
import { defaultListDevices } from "../workflow/devices.js";
import type { GeneratedCase } from "./design-store.js";
import { loadGeneratedCases } from "./design-store.js";
import { gateIssueForTests } from "./gate.js";
import { preflightGeneratedTests } from "./preflight.js";
import { hasRealDataPolicy } from "./data-policy.js";
import type { StructuredDevice } from "../structured/device.js";
import {
  validateStepDependencies,
  validateStructuredActions
} from "./structured-actions.js";
import {
  evaluateSessionPreconditions,
  manualInstructionHash,
  type ManualConfirmation,
  type Precondition,
  type SessionPreconditionResult
} from "./session-preconditions.js";
import {
  capabilitiesForEngine,
  sessionControlRequestSchema,
  unsupportedControlReason,
  type ExecutionCapabilities,
  type SessionControlRequest
} from "./session-control.js";
import {
  buildSessionTriage,
  type SessionTriage,
  type SessionTriageEvidence,
  type SessionTriageStepEvidence
} from "./session-result.js";
import {
  executeSuiteBatch,
  type SuiteBatchIo,
  type SuiteBatchRequest,
  type SuiteBatchResult
} from "./suite-batch.js";
import type {
  SuiteCaseResult,
  SuiteRunOptions,
  SuiteRunReport
} from "./suite-runner.js";
import {
  compileNativePlan,
  compileProxyPlan,
  isNativeReadySource,
  materializeCompiledCase,
  type CompiledPlan
} from "./test-plan-compiler.js";
import {
  generateTestPlan,
  isRegenerablePlanStep,
  planFromGeneratedCase,
  regenerateTestPlanStep
} from "./test-plan-generator.js";
import {
  applyPlanEdit,
  planStepSchema,
  testPlanSchema,
  type PlanStepDraft,
  type TestIntent,
  type TestPlan
} from "./test-plan.js";
import {
  SessionStore,
  type BeginRunContext,
  type CreateSessionInput as StoreCreateSessionInput,
  type SessionAttempt,
  type SessionAttemptKind,
  type SessionAssertionFailures,
  type SessionCommandReceipt,
  type SessionEvent,
  type SessionIntervention,
  type SessionInterventionRecord,
  type SessionResult,
  type SessionSnapshot,
  type SessionSourceSnapshotRef,
  type SessionStatus,
  type SessionStepResult,
  type SessionStepStatus,
  type SessionUnverifiedCause,
  type SessionVerdict,
  type TestSession
} from "./test-session.js";
import {
  parseExecutionEvidenceStep,
  readSafeTraceSteps,
  type ExecutionEvidenceStepSummary
} from "./execution-evidence.js";
import type { FailureClassification } from "../artemis/failure-taxonomy.js";

export type SessionEngineMode = "auto" | "native" | "proxy";
export type SessionRunEngine = "native" | "proxy";

export interface CreateSessionInput {
  id?: string;
  sessionGroupId?: string;
  projectId?: string;
  taskId?: string | null;
  intent?: TestIntent;
  platform: "ios" | "android";
  deviceSerial: string;
  engine?: SessionEngineMode;
  plan?: TestPlan;
  sourceCase?: GeneratedCase;
  goal?: string;
  taskDesc?: string;
  planId?: string;
  testsPath?: string;
  caseId?: string;
  secrets?: SecretEntry[];
  manualConfirmations?: ManualConfirmation[];
  resetPolicy?: ResetPolicy | null;
  lockedAppPackage?: string | null;
  strictSoftAssertions?: boolean;
  model?: string;
}

export interface SessionStartOptions {
  commandId: string;
  acceptedWarnings?: string[];
  acceptedLossCodes?: string[];
  expectedPlanRevision?: number;
  strictSoftAssertions?: boolean;
}

export type UpdatePlanInput =
  | { expectedRevision: number; steps: PlanStepDraft[] }
  | { expectedRevision: number; plan: TestPlan };

export interface RegenerateStepInput {
  stepId: string;
  instruction: string;
  expectedRevision: number;
}

export interface RegeneratePlanInput {
  expectedRevision: number;
  goal?: string;
  taskDesc?: string;
}

export interface ResolvePreconditionInput {
  instruction: string;
  actor: string;
  at?: string;
  expectedPlanRevision?: number;
}

export type {
  SessionCommandReceipt,
  SessionSourceSnapshotRef
} from "./test-session.js";

export interface SessionRunRequest {
  sessionId: string;
  attemptId: string;
  plan: TestPlan;
  planRevision: number;
  planStepIdByIndex: Record<number, string>;
  engine: SessionRunEngine;
  platform: "ios" | "android";
  deviceSerial: string;
  testsPath: string;
  secrets: SecretEntry[];
  resetPolicy: ResetPolicy | null;
  strictSoftAssertions: boolean;
  lockedAppPackage: string | null;
  model: string | null;
  acceptedWarnings: string[];
  onCaseEvent: NonNullable<SuiteRunOptions["onCaseEvent"]>;
  onStepEvent: NonNullable<SuiteRunOptions["onStepEvent"]>;
  onTracePoll: NonNullable<SuiteRunOptions["onTracePoll"]>;
  shouldAbort: () => boolean;
}

export interface SessionRunOutcome {
  report: SuiteRunReport;
  manifestPath?: string | null;
  runId?: string | null;
}

export type SessionRunTests = (
  request: SessionRunRequest
) => Promise<SuiteRunReport | SessionRunOutcome>;

export interface SessionHostPreflight {
  checks: GuidedHostCheck[];
  devicePresent: boolean | null;
}

export type SessionHostChecks = (session: TestSession) => Promise<SessionHostPreflight>;

export type SessionBatchRunner = (
  runtime: Runtime,
  request: SuiteBatchRequest,
  io: SuiteBatchIo
) => Promise<SuiteBatchResult>;

export interface SessionServiceOptions {
  runtime?: Runtime;
  store?: SessionStore;
  ownerId?: string;
  now?: () => Date;
  newId?: () => string;
  runTests?: SessionRunTests;
  runBatch?: SessionBatchRunner;
  hostChecks?: SessionHostChecks;
  readTraceSteps?: (traceId: string) => ExecutionEvidenceStepSummary[] | null;
  secrets?: SecretEntry[] | (() => Promise<SecretEntry[]>);
  chat?: ChatFn | null;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  /** 测试注入：结构化设备边界（仍走真实 executeSuiteBatch/runGeneratedTests）。 */
  structuredDevice?: StructuredDevice;
  /** 测试注入：产物门禁求值；缺省执行真实三件套/真实数据预检。 */
  gateCheck?: (input: {
    session: TestSession;
    plan: TestPlan;
    generatedCase: GeneratedCase;
  }) => Promise<string | null>;
}

export interface SessionLiveStep {
  caseId?: string;
  stepId?: string;
  /** 引擎原始下标（native actions 0 基；trace 步骤保留其原值）。 */
  index: number;
  /** 计划步骤位置（0 基）；能映射时才写。 */
  planIndex?: number;
  phase: "start" | "finish" | "observed";
  status?: SessionStepStatus;
  severity?: "hard" | "soft";
  action?: string;
  at: string;
  durationMs?: number;
  current: boolean;
  realtime: boolean;
  screenshotPath?: string;
  axPath?: string;
  axSummary?: string;
}

export interface SessionLive {
  attemptId: string;
  engine: SessionRunEngine;
  traceId: string | null;
  startedAt: string | null;
  lastEventAt: string | null;
  currentStepId: string | null;
  currentIndex: number | null;
  currentRawIndex: number | null;
  steps: SessionLiveStep[];
}

export interface SessionHostPreflightView {
  at: string;
  checks: GuidedHostCheck[];
  devicePresent: boolean | null;
  acceptedWarnings: string[];
}

const sessionReadinessSchema = z.object({
  at: z.string(),
  planRevision: z.number().int().positive(),
  status: z.enum(["ready", "blocked"]),
  issues: z.array(z.object({ code: z.string(), message: z.string() })),
  lossCodes: z.array(z.string())
});

export type SessionReadiness = z.infer<typeof sessionReadinessSchema>;

export interface SessionExport {
  schemaVersion: 1;
  session: TestSession;
  plan: TestPlan | null;
  result: SessionResult | null;
  attempts: SessionAttempt[];
  events: SessionEvent[];
  warnings: string[];
  capabilities: ExecutionCapabilities;
  triage: SessionTriage;
  /** 运行中由服务端从 active attempt 事件投影；终态为 null，UI 不得自行推断。 */
  live: SessionLive | null;
  preflight: SessionHostPreflightView | null;
  readiness: SessionReadiness | null;
  interventions: SessionInterventionRecord[];
}

interface SessionConfig {
  engine: SessionEngineMode;
  strictSoftAssertions: boolean;
  lockedAppPackage: string | null;
  model: string | null;
  resetPolicy?: ResetPolicy | null;
  sourceTestsPath?: string | null;
}

interface ActiveRun {
  attemptId: string;
  engine: SessionRunEngine;
  abort: boolean;
  stopObserved: boolean;
  promise: Promise<void>;
}

interface RunMapping {
  status: SessionAttempt["status"];
  verdict: SessionVerdict;
  assertionFailures: SessionAssertionFailures;
  reason?: string;
  unverifiedCause?: SessionUnverifiedCause;
}

const TERMINAL_STATUSES = new Set<SessionStatus>(["completed", "cancelled", "error"]);
const EDITABLE_STATUSES = new Set<SessionStatus>(["planning", "ready", "needs-input"]);

const commandIdSchema = z.string().trim().min(1);
const positiveRevisionSchema = z.number().int().positive();

const startOptionsSchema = z.strictObject({
  commandId: commandIdSchema,
  acceptedWarnings: z.array(z.string()).optional(),
  acceptedLossCodes: z.array(z.string()).optional(),
  expectedPlanRevision: positiveRevisionSchema.optional(),
  strictSoftAssertions: z.boolean().optional()
});

const updatePlanSchema = z.union([
  z.strictObject({
    expectedRevision: positiveRevisionSchema,
    steps: z.array(planStepSchema)
  }),
  z.strictObject({
    expectedRevision: positiveRevisionSchema,
    plan: testPlanSchema
  })
]);

const regenerateStepSchema = z.strictObject({
  stepId: z.string().trim().min(1),
  instruction: z.string().trim().min(1),
  expectedRevision: positiveRevisionSchema
});

const regeneratePlanSchema = z.strictObject({
  expectedRevision: positiveRevisionSchema,
  goal: z.string().trim().min(1).optional(),
  taskDesc: z.string().trim().min(1).optional()
});

const resolvePreconditionSchema = z.strictObject({
  instruction: z.string().trim().min(1),
  actor: z.string().trim().min(1),
  at: z.string().trim().min(1).optional(),
  expectedPlanRevision: positiveRevisionSchema.optional()
});

function isTerminal(status: SessionStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function asPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function hasControlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0);
    if (code !== undefined && code < 0x20) return true;
  }
  return false;
}

function safeSegment(value: string, label: string): string {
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

export function sessionAttemptDir(
  rootPath: string,
  sessionId: string,
  attemptId: string
): string {
  return path.join(
    path.resolve(rootPath),
    ".artemis",
    "design",
    "session-attempts",
    safeSegment(sessionId, "session-id"),
    safeSegment(attemptId, "attempt-id")
  );
}

export function sessionSourceFile(rootPath: string, sessionId: string): string {
  return path.join(
    path.resolve(rootPath),
    ".artemis",
    "design",
    "session-sources",
    `${safeSegment(sessionId, "session-id")}.json`
  );
}

const provenanceSchema = z.enum([
  "explicit",
  "inferred",
  "vision-inferred",
  "runtime-observed",
  "human-confirmed",
  "legacy-unknown"
]);

const sourceCaseSnapshotSchema = z.strictObject({
  id: z.string().trim().min(1),
  name: z.string(),
  semanticId: z.string().nullable(),
  displayId: z.string().nullable(),
  preconditions: z.array(z.string()),
  taskDesc: z.string(),
  screens: z.array(z.string()),
  feature: z.string().nullable(),
  exploreSteps: z.array(
    z.strictObject({
      index: z.number().int().nonnegative(),
      screen: z.string(),
      provenance: provenanceSchema
    })
  ),
  hintScreens: z.array(
    z.strictObject({
      screen: z.string(),
      hints: z.array(z.string())
    })
  ),
  scriptProvenance: z
    .strictObject({
      asserts: z.number().int().nonnegative(),
      explores: z.number().int().nonnegative()
    })
    .nullable(),
  actions: z.array(z.unknown()),
  dependencies: z.array(z.unknown()),
  engine: z.enum(["native", "artemis", "auto"]).nullable(),
  engineReason: z.string().nullable()
});

function sourceCaseFromSnapshot(raw: unknown): GeneratedCase | null {
  const parsed = sourceCaseSnapshotSchema.safeParse(raw);
  if (!parsed.success) return null;
  const maxIndex = parsed.data.actions.reduce<number>((max, entry) => {
    const record = asRecord(entry);
    return record !== null &&
      typeof record.stepIndex === "number" &&
      Number.isInteger(record.stepIndex)
      ? Math.max(max, record.stepIndex)
      : max;
  }, -1);
  const actions = validateStructuredActions(
    parsed.data.actions,
    Math.max(maxIndex + 1, 1)
  );
  if (actions.errors.length > 0) return null;
  return {
    ...parsed.data,
    actions: actions.actions,
    dependencies: validateStepDependencies(parsed.data.dependencies)
  };
}

function writeSourceSnapshot(
  rootPath: string,
  sessionId: string,
  sourceCase: GeneratedCase
): SessionSourceSnapshotRef {
  const snapshot = sourceCaseSnapshotSchema.parse(sourceCase);
  const payload = `${JSON.stringify({ schemaVersion: 1, sourceCase: snapshot }, null, 2)}\n`;
  const file = sessionSourceFile(rootPath, sessionId);
  writeFileAtomic(file, payload);
  return {
    path: path.relative(path.resolve(rootPath), file),
    sha256: createHash("sha256").update(payload).digest("hex"),
    nativeReady:
      isNativeReadySource(sourceCase) && sourceCase.exploreSteps.length === 0
  };
}

function readSourceSnapshot(
  rootPath: string,
  sessionId: string,
  ref: SessionSourceSnapshotRef
): GeneratedCase | null {
  const expected = path.resolve(sessionSourceFile(rootPath, sessionId));
  const file = path.resolve(rootPath, ref.path);
  if (file !== expected) return null;
  try {
    const buffer = fs.readFileSync(file);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    if (sha256 !== ref.sha256) return null;
    const parsed = JSON.parse(buffer.toString("utf8")) as unknown;
    const record = asRecord(parsed);
    if (record === null || record.schemaVersion !== 1) return null;
    const sourceCase = sourceCaseFromSnapshot(record.sourceCase);
    if (sourceCase === null) return null;
    const nativeReady =
      isNativeReadySource(sourceCase) && sourceCase.exploreSteps.length === 0;
    return nativeReady === ref.nativeReady ? sourceCase : null;
  } catch {
    return null;
  }
}

function nextAttemptIdForSession(
  rootPath: string,
  sessionId: string,
  attempts: readonly SessionAttempt[]
): string {
  let number = attempts.length + 1;
  while (
    attempts.some((attempt) => attempt.attemptId === `attempt-${String(number)}`) ||
    fs.existsSync(sessionAttemptDir(rootPath, sessionId, `attempt-${String(number)}`))
  ) {
    number += 1;
  }
  return `attempt-${String(number)}`;
}

function findReceipt(
  snapshot: SessionSnapshot,
  commandId: string
): SessionCommandReceipt | null {
  for (const event of snapshot.events) {
    if (event.type !== "command.received") continue;
    const payload = asRecord(event.payload);
    if (payload === null || payload.commandId !== commandId) continue;
    const receiptId = asText(payload.receiptId);
    const kind = payload.kind;
    const acceptedAt = asText(payload.acceptedAt);
    if (
      receiptId === null ||
      acceptedAt === null ||
      (kind !== "start" && kind !== "stop" && kind !== "retry-case")
    ) {
      continue;
    }
    return {
      receiptId,
      commandId,
      sessionId: snapshot.id,
      kind,
      acceptedAt,
      ...(typeof payload.attemptId === "string" ? { attemptId: payload.attemptId } : {})
    };
  }
  return null;
}

function readConfig(snapshot: SessionSnapshot): SessionConfig {
  const event = [...snapshot.events]
    .reverse()
    .find((entry) => entry.type === "session.configured");
  const payload = asRecord(event?.payload);
  const engine = payload?.engine;
  const resetPolicy =
    payload?.resetPolicy === null
      ? null
      : parseResetPolicy(payload?.resetPolicy);
  return {
    engine: engine === "native" || engine === "proxy" ? engine : "auto",
    strictSoftAssertions: payload?.strictSoftAssertions === true,
    lockedAppPackage: asText(payload?.lockedAppPackage),
    model: asText(payload?.model),
    resetPolicy,
    sourceTestsPath: asText(payload?.sourceTestsPath)
  };
}

function readLastRunOptions(snapshot: SessionSnapshot): {
  acceptedWarnings?: string[];
  acceptedLossCodes?: string[];
  strictSoftAssertions?: boolean;
} {
  const event = [...snapshot.events]
    .reverse()
    .find((entry) => entry.type === "session.run-started");
  const payload = asRecord(event?.payload);
  return {
    ...(payload === null
      ? {}
      : {
          acceptedWarnings: asStringArray(payload.acceptedWarnings),
          acceptedLossCodes: asStringArray(payload.acceptedLossCodes)
        }),
    ...(payload !== null && typeof payload.strictSoftAssertions === "boolean"
      ? { strictSoftAssertions: payload.strictSoftAssertions }
      : {})
  };
}

function readConfirmations(snapshot: SessionSnapshot): ManualConfirmation[] {
  const out: ManualConfirmation[] = [];
  for (const event of snapshot.events) {
    if (event.type !== "precondition.confirmed") continue;
    const payload = asRecord(event.payload);
    const instruction = asText(payload?.instruction);
    const instructionHash = asText(payload?.instructionHash);
    const planRevision = asPositiveInt(payload?.planRevision);
    const actor = asText(payload?.actor);
    const at = asText(payload?.at);
    if (
      instruction === null ||
      instructionHash === null ||
      planRevision === null ||
      actor === null ||
      at === null
    ) {
      continue;
    }
    out.push({ instruction, instructionHash, planRevision, actor, at });
  }
  return out;
}

function planPreconditions(intent: TestIntent, plan: TestPlan): Precondition[] {
  const out: Precondition[] = [];
  const manualInstructions = new Set<string>();
  for (const need of intent.dataNeeds ?? []) {
    out.push(need);
    if (need.kind === "manual") manualInstructions.add(need.instruction);
  }
  for (const step of plan.steps) {
    if (step.kind !== "manual" || manualInstructions.has(step.instruction)) continue;
    out.push({ kind: "manual", instruction: step.instruction });
    manualInstructions.add(step.instruction);
  }
  return out;
}

function launchReset(plan: TestPlan): ResetPolicy | null {
  for (const step of plan.steps) {
    if (step.kind === "launch") return step.reset;
  }
  return null;
}

function planHasNativeStructuredPath(plan: TestPlan): boolean {
  return plan.steps.some(
    (step) =>
      step.kind === "assert" ||
      step.kind === "wait" ||
      (step.kind === "action" && step.action.structured !== undefined)
  );
}

function resolveEngine(
  mode: SessionEngineMode,
  plan: TestPlan | null,
  sourceNativeReady?: boolean
): SessionRunEngine {
  if (mode === "native" || mode === "proxy") return mode;
  if (sourceNativeReady === false) return "proxy";
  return plan !== null && planHasNativeStructuredPath(plan) ? "native" : "proxy";
}

function capabilitiesFor(
  mode: SessionEngineMode,
  plan: TestPlan | null,
  platform: "ios" | "android",
  sourceNativeReady?: boolean
): ExecutionCapabilities {
  const engine = resolveEngine(mode, plan, sourceNativeReady);
  return capabilitiesForEngine(
    engine === "native" ? "native" : platform === "ios" ? "ios-llm" : "proxy",
    "p0"
  );
}

function completedManualStepIds(
  plan: TestPlan,
  confirmations: readonly ManualConfirmation[],
  revision: number
): Set<string> {
  const out = new Set<string>();
  for (const step of plan.steps) {
    if (step.kind !== "manual") continue;
    const instructionHash = manualInstructionHash(step.instruction);
    const confirmed = confirmations.some(
      (entry) =>
        entry.instructionHash === instructionHash &&
        entry.planRevision === revision &&
        entry.actor.trim() !== "" &&
        Number.isFinite(Date.parse(entry.at))
    );
    if (confirmed) out.add(step.id);
  }
  return out;
}

function formatCompileFailure(issues: readonly { code: string; stepId?: string }[]): string {
  return `native-compile-failed: ${issues
    .map((issue) => (issue.stepId === undefined ? issue.code : `${issue.code}@${issue.stepId}`))
    .join(",")}`;
}

function lossWarningText(code: string, stepId?: string): string {
  return stepId === undefined ? `loss:${code}` : `loss:${code}@${stepId}`;
}

function snapshotWarnings(snapshot: SessionSnapshot): string[] {
  const warnings = new Set(snapshot.warnings);
  for (const event of snapshot.events) {
    if (event.type !== "session.warning") continue;
    const payload = asRecord(event.payload);
    const code = asText(payload?.code);
    if (code === null) continue;
    const revision = asPositiveInt(payload?.planRevision);
    if (revision !== null && revision !== snapshot.planRevision) continue;
    warnings.add(lossWarningText(code, asText(payload?.stepId) ?? undefined));
  }
  return [...warnings];
}

function readInterventions(
  snapshot: SessionSnapshot
): SessionInterventionRecord[] {
  const out: SessionInterventionRecord[] = [];
  for (const event of snapshot.events) {
    if (event.type !== "session.intervention" || event.attemptId === undefined) continue;
    const payload = asRecord(event.payload);
    const at = asText(payload?.at) ?? event.at;
    const kind = payload?.kind;
    const planRevision = asPositiveInt(payload?.planRevision);
    const stepId = asText(payload?.stepId);
    if (
      planRevision === null ||
      (kind !== "pause" &&
        kind !== "resume" &&
        kind !== "retry" &&
        kind !== "takeover" &&
        kind !== "skip" &&
        kind !== "stop")
    ) {
      continue;
    }
    out.push({
      attemptId: event.attemptId,
      at,
      kind,
      planRevision,
      ...(stepId === null ? {} : { stepId })
    });
  }
  return out;
}

function interventionsForAttempt(
  snapshot: SessionSnapshot,
  attemptId: string
): SessionIntervention[] {
  return readInterventions(snapshot)
    .filter((entry) => entry.attemptId === attemptId)
    .map(({ attemptId: _attemptId, ...entry }) => entry);
}

export function readSessionReadiness(snapshot: SessionSnapshot): SessionReadiness | null {
  const event = [...snapshot.events].reverse().find((entry) => entry.type === "session.readiness");
  const parsed = sessionReadinessSchema.safeParse(event?.payload);
  return parsed.success && parsed.data.planRevision === snapshot.planRevision
    ? parsed.data
    : null;
}

function readPreflight(snapshot: SessionSnapshot): SessionHostPreflightView | null {
  for (let index = snapshot.events.length - 1; index >= 0; index -= 1) {
    const event = snapshot.events[index]!;
    if (event.type !== "host.preflight") continue;
    const payload = asRecord(event.payload);
    if (payload === null || payload.planRevision !== snapshot.planRevision) return null;
    const checks = Array.isArray(payload.checks)
      ? payload.checks.filter(
          (entry): entry is GuidedHostCheck =>
            asRecord(entry) !== null &&
            typeof (entry as GuidedHostCheck).ok === "boolean" &&
            ((entry as GuidedHostCheck).reason === null ||
              typeof (entry as GuidedHostCheck).reason === "string") &&
            typeof (entry as GuidedHostCheck).message === "string"
        )
      : [];
    return {
      at: event.at,
      checks,
      devicePresent:
        typeof payload.devicePresent === "boolean" ? payload.devicePresent : null,
      acceptedWarnings: asStringArray(payload.acceptedWarnings)
    };
  }
  return null;
}

function planPositionFor(
  plan: TestPlan | null,
  stepId: string | null,
  rawIndex: number | null,
  mapping: Readonly<Record<number, number>>
): number | null {
  if (stepId !== null && plan !== null) {
    const position = plan.steps.findIndex((step) => step.id === stepId);
    if (position >= 0) return position;
  }
  if (rawIndex !== null && Number.isInteger(mapping[rawIndex])) {
    return mapping[rawIndex]!;
  }
  return null;
}

function buildLiveProjection(snapshot: SessionSnapshot): SessionLive | null {
  if (snapshot.status !== "running") return null;
  const runStarted = [...snapshot.events]
    .reverse()
    .find((event) => event.type === "session.run-started" && event.attemptId !== undefined);
  const attemptId = runStarted?.attemptId ?? null;
  if (attemptId === null) return null;
  const attemptStarted = [...snapshot.events]
    .reverse()
    .find((event) => event.type === "attempt.started" && event.attemptId === attemptId);
  const startedPayload = asRecord(attemptStarted?.payload);
  const runPayload = asRecord(runStarted?.payload);
  const engineValue = startedPayload?.engine ?? runPayload?.engine;
  const engine: SessionRunEngine = engineValue === "native" ? "native" : "proxy";
  const positionsRecord = asRecord(startedPayload?.planStepPositions);
  const positions: Record<number, number> = {};
  if (positionsRecord !== null) {
    for (const [key, value] of Object.entries(positionsRecord)) {
      const raw = Number.parseInt(key, 10);
      if (Number.isInteger(raw) && typeof value === "number" && Number.isInteger(value)) {
        positions[raw] = value;
      }
    }
  }
  interface LiveDraft {
    step: SessionLiveStep;
    startedAt?: string;
    finishedAt?: string;
  }
  const drafts = new Map<string, LiveDraft>();
  let traceId: string | null = null;
  let lastEventAt: string | null = null;
  for (const event of snapshot.events) {
    if (event.attemptId !== attemptId) continue;
    if (event.type === "case.start" || event.type === "case.finish") {
      lastEventAt = event.at;
      const payload = asRecord(event.payload);
      if (asText(payload?.traceId) !== null) traceId = asText(payload?.traceId);
      continue;
    }
    if (
      event.type !== "step.start" &&
      event.type !== "step.finish" &&
      event.type !== "step.observed"
    ) {
      continue;
    }
    const payload = asRecord(event.payload);
    if (payload === null) continue;
    lastEventAt = event.at;
    const stepTraceId = asText(payload.traceId);
    if (stepTraceId !== null) traceId = stepTraceId;
    const rawIndex =
      typeof payload.stepIndex === "number" && Number.isInteger(payload.stepIndex)
        ? payload.stepIndex
        : typeof payload.index === "number" && Number.isInteger(payload.index)
          ? payload.index
          : null;
    const stepId = asText(payload.stepId);
    if (rawIndex === null && stepId === null) continue;
    const key = stepId ?? `#${String(rawIndex)}`;
    const action = asText(payload.action);
    const caseId = asText(payload.caseId);
    const status =
      payload.status === undefined || payload.status === null
        ? null
        : mapStepStatus(payload.status);
    const screenshotPath = asText(payload.screenshotPath);
    const axPath = asText(payload.axPath);
    const axSummary = asText(payload.axSummary);
    const planIndex =
      typeof payload.planIndex === "number" && Number.isInteger(payload.planIndex)
        ? payload.planIndex
        : planPositionFor(snapshot.plan, stepId, rawIndex, positions);
    const planStep =
      planIndex === null ? undefined : snapshot.plan?.steps[planIndex];
    const existing = drafts.get(key);
    const base: SessionLiveStep = existing?.step ?? {
      ...(caseId === null ? {} : { caseId }),
      ...(stepId === null ? {} : { stepId }),
      index: rawIndex ?? 0,
      ...(planIndex === null ? {} : { planIndex }),
      phase: "start",
      ...(status === null ? {} : { status }),
      ...(planStep?.kind === "assert" ? { severity: planStep.severity } : {}),
      ...(action === null ? {} : { action }),
      at: event.at,
      current: false,
      realtime: true,
      ...(screenshotPath === null ? {} : { screenshotPath }),
      ...(axPath === null ? {} : { axPath }),
      ...(axSummary === null ? {} : { axSummary })
    };
    const step: SessionLiveStep = {
      ...base,
      ...(status === null ? {} : { status }),
      ...(screenshotPath === null ? {} : { screenshotPath }),
      ...(axPath === null ? {} : { axPath }),
      ...(axSummary === null ? {} : { axSummary }),
      phase: event.type === "step.observed" ? "observed" : event.type === "step.finish" ? "finish" : "start",
      at: event.type === "step.start" ? event.at : base.at,
      realtime: event.type !== "step.observed"
    };
    const startedAt = existing?.startedAt ?? (event.type === "step.start" ? event.at : undefined);
    const finishedAt =
      event.type === "step.finish" || event.type === "step.observed"
        ? event.at
        : existing?.finishedAt;
    const startMs = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
    const finishMs = finishedAt === undefined ? Number.NaN : Date.parse(finishedAt);
    if (Number.isFinite(startMs) && Number.isFinite(finishMs)) {
      step.durationMs = Math.max(0, finishMs - startMs);
    }
    drafts.set(key, {
      step,
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(finishedAt === undefined ? {} : { finishedAt })
    });
  }
  const steps = [...drafts.values()].map((draft) => draft.step);
  if (steps.length === 0 && snapshot.plan !== null && snapshot.plan.steps.length === 0) {
    return null;
  }
  const completedPositions = new Set<number>();
  let runningPosition: number | null = null;
  let runningRawIndex: number | null = null;
  for (const step of steps) {
    if (step.phase === "start") {
      if (step.planIndex !== undefined) runningPosition = step.planIndex;
      runningRawIndex = step.index;
    } else if (step.planIndex !== undefined) {
      completedPositions.add(step.planIndex);
    }
  }
  const plan = snapshot.plan;
  let currentIndex: number | null = null;
  if (plan !== null) {
    if (runningPosition !== null) currentIndex = runningPosition;
    else {
      const firstMapped = steps
        .map((step) => step.planIndex)
        .filter((value): value is number => value !== undefined)
        .sort((left, right) => left - right)[0];
      const implicitBefore = firstMapped ?? 0;
      for (let position = 0; position < plan.steps.length; position += 1) {
        if (position < implicitBefore) continue;
        if (!completedPositions.has(position)) {
          currentIndex = position;
          break;
        }
      }
      if (currentIndex === null && plan.steps.length > 0) {
        currentIndex = plan.steps.length - 1;
      }
    }
  }
  const currentRawIndex =
    runningRawIndex ??
    steps.find((step) => step.planIndex !== undefined && step.planIndex === currentIndex)?.index ??
    null;
  for (const step of steps) {
    step.current =
      (currentIndex !== null && step.planIndex === currentIndex) ||
      (currentRawIndex !== null && step.index === currentRawIndex);
  }
  const currentStepId =
    plan !== null && currentIndex !== null
      ? (plan.steps[currentIndex]?.id ?? null)
      : null;
  return {
    attemptId,
    engine,
    traceId,
    startedAt: runStarted?.at ?? attemptStarted?.at ?? null,
    lastEventAt,
    currentStepId,
    currentIndex,
    currentRawIndex,
    steps
  };
}

function invertStepIndex(stepIndexById: Readonly<Record<string, number>>): Record<number, string> {
  const out: Record<number, string> = {};
  for (const [stepId, index] of Object.entries(stepIndexById)) out[index] = stepId;
  return out;
}

function isCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function readAssertionFailures(value: unknown): SessionAssertionFailures | null {
  const record = asRecord(value);
  if (record === null) return null;
  return isCounter(record.hard) && isCounter(record.soft)
    ? { hard: record.hard, soft: record.soft }
    : null;
}

function mapStepStatus(status: unknown): SessionStepStatus {
  switch (status) {
    case "passed":
    case "ok":
      return "passed";
    case "failed":
    case "error":
      return "failed";
    case "skipped":
      return "skipped";
    case "unverified":
      return "unverified";
    default:
      return "warning";
  }
}

function inferVerdict(
  caseResult: SuiteCaseResult,
  counters: SessionAssertionFailures
): SessionVerdict {
  if (caseResult.executionVerdict !== undefined) return caseResult.executionVerdict;
  if (caseResult.status === "passed") {
    return counters.soft > 0 ? "passed-with-warnings" : "passed";
  }
  if (caseResult.status === "failed") return "failed";
  return "unverified";
}

function mapRunOutcome(
  report: SuiteRunReport,
  caseResult: SuiteCaseResult | undefined,
  engine: SessionRunEngine,
  stopRequested: boolean,
  stopObserved: boolean
): RunMapping {
  if (caseResult === undefined) {
    if (stopRequested && stopObserved) {
      return {
        status: "cancelled",
        verdict: "unverified",
        assertionFailures: { hard: 0, soft: 0 },
        reason: "执行已取消，未执行完整用例",
        unverifiedCause: "no-executed"
      };
    }
    const reason = report.error?.trim() ?? "no-executed";
    return {
      status: "error",
      verdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      reason,
      ...(reason === "no-executed" ? { unverifiedCause: "no-executed" as const } : {})
    };
  }

  const counters = readAssertionFailures(caseResult.assertionFailures);
  const unknownCounters = report.unknownAssertionCounters;
  if (counters === null || !isCounter(unknownCounters)) {
    return {
      status: "error",
      verdict: "unverified",
      assertionFailures: counters ?? { hard: 0, soft: 0 },
      reason: "assertion-counters-unknown"
    };
  }
  if (unknownCounters > 0) {
    return {
      status: "error",
      verdict: "unverified",
      assertionFailures: counters,
      reason: "assertion-counters-unknown"
    };
  }

  if (stopRequested && stopObserved && engine === "proxy" && caseResult.status !== "passed") {
    return {
      status: "cancelled",
      verdict: "unverified",
      assertionFailures: counters,
      reason: "执行已取消，当前用例未完成",
      unverifiedCause: "no-executed"
    };
  }
  if (
    stopRequested &&
    stopObserved &&
    engine === "native" &&
    report.executed === 0
  ) {
    return {
      status: "cancelled",
      verdict: "unverified",
      assertionFailures: counters,
      reason: "执行已取消，未执行完整用例",
      unverifiedCause: "no-executed"
    };
  }

  const nativeExecutionError =
    caseResult.executionError?.signal === "native-execution-error" ||
    (engine === "native" &&
      (caseResult.status === "submit-error" || caseResult.status === "timeout"));
  if (caseResult.status === "submit-error" || caseResult.status === "timeout") {
    return {
      status: "error",
      verdict: "unverified",
      assertionFailures: counters,
      reason: caseResult.error ?? `case-${caseResult.status}`,
      ...(nativeExecutionError ? { unverifiedCause: "native-execution-error" as const } : {})
    };
  }
  if (nativeExecutionError) {
    return {
      status: "error",
      verdict: "unverified",
      assertionFailures: counters,
      reason: caseResult.error ?? "native-execution-error",
      unverifiedCause: "native-execution-error"
    };
  }

  const verdict = inferVerdict(caseResult, counters);
  if (verdict === "unverified") {
    return {
      status: "completed",
      verdict: "unverified",
      assertionFailures: counters,
      reason: caseResult.error ?? "unverified",
      ...(engine === "proxy"
        ? { unverifiedCause: "proxy-assertions-unresolved" as const }
        : {}),
      ...(engine === "native" && (caseResult.testSummary?.unchecked ?? 0) > 0
        ? { unverifiedCause: "native-minimum-check-unavailable" as const }
        : {})
    };
  }
  return {
    status: "completed",
    verdict,
    assertionFailures: counters,
    ...(caseResult.error === null || caseResult.error === undefined
      ? {}
      : { reason: caseResult.error })
  };
}

function redactValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return secrets.length === 0 ? value : redactSecrets(value, secrets);
  }
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, secrets));
  const record = asRecord(value);
  if (record === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    out[key] = redactValue(entry, secrets);
  }
  return out;
}

function redactFailure(
  failure: FailureClassification,
  secrets: readonly string[]
): FailureClassification {
  return {
    ...failure,
    reason: redactSecrets(failure.reason, secrets),
    evidence: failure.evidence.map((entry) => redactSecrets(entry, secrets))
  };
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  return redactSecretValues(text, secrets);
}

function parseFailureClassification(value: unknown): FailureClassification | null {
  const record = asRecord(value);
  if (record === null) return null;
  const domains = new Set([
    "app-defect",
    "environment",
    "api-error",
    "data-environment",
    "behavior-or-design",
    "design-inference",
    "case-defect",
    "unclassified"
  ]);
  const confidence = record.confidence;
  const domain = record.domain;
  const reason = asText(record.reason);
  if (
    typeof domain !== "string" ||
    !domains.has(domain) ||
    (confidence !== "high" && confidence !== "medium" && confidence !== "low") ||
    reason === null ||
    !Array.isArray(record.evidence)
  ) {
    return null;
  }
  return {
    domain: domain as FailureClassification["domain"],
    confidence,
    reason,
    evidence: asStringArray(record.evidence)
  };
}

async function defaultHostChecks(
  runtime: Runtime,
  session: TestSession,
  env: NodeJS.ProcessEnv
): Promise<SessionHostPreflight> {
  const checks: GuidedHostCheck[] = [];
  const disk = await checkHostDisk({ rootPath: runtime.project.rootDir, env });
  checks.push({ ok: disk.ok, reason: disk.reason, message: disk.message });
  let devices;
  try {
    devices = await defaultListDevices(runtime);
  } catch (error) {
    checks.push({
      ok: false,
      reason: null,
      message: `设备盘点失败：${errorMessage(error)}`
    });
    return { checks, devicePresent: false };
  }
  const present = devices.some((device) => device.serial === session.deviceSerial);
  if (present && session.platform === "android") {
    const storage = await checkAndroidDeviceStorage({
      serial: session.deviceSerial,
      env
    });
    checks.push({
      ok: storage.ok,
      reason: storage.reason,
      message: storage.message,
      serial: storage.serial
    });
    const boot = await checkAndroidBootState({ serial: session.deviceSerial, env });
    checks.push({
      ok: boot.ok,
      reason: boot.reason,
      message: boot.message,
      serial: boot.serial
    });
  } else if (present && classifyIosSerial(session.deviceSerial) === "device") {
    const storage = await checkIosDeviceStorage({
      serial: session.deviceSerial,
      env
    });
    checks.push({
      ok: storage.ok,
      reason: storage.reason,
      message: storage.message,
      serial: storage.serial
    });
  }
  const iosKind = present ? classifyIosSerial(session.deviceSerial) : null;
  if (iosKind !== null) {
    const dialog = await checkIosSystemDialog({
      serial: session.deviceSerial,
      kind: iosKind,
      env: runtime.iosEnvironment(),
      resolveDevice: () => runtime.iosDevice(session.deviceSerial)
    });
    if (dialog !== null) checks.push(dialog);
  }
  return { checks, devicePresent: present };
}

function isRunOutcome(value: SuiteRunReport | SessionRunOutcome): value is SessionRunOutcome {
  return asRecord(value) !== null && asRecord((value as SessionRunOutcome).report) !== null;
}

function stepEvidenceFromPayload(payload: unknown): SessionTriageStepEvidence | null {
  const record = asRecord(payload);
  if (record === null) return null;
  const index =
    typeof record.stepIndex === "number"
      ? record.stepIndex
      : typeof record.index === "number"
        ? record.index
        : null;
  const action = asText(record.action);
  if (index === null || action === null) return null;
  const status = asText(record.status);
  const stepId = asText(record.stepId);
  const screenshotPath = asText(record.screenshotPath);
  const axPath = asText(record.axPath);
  const axSummary = asText(record.axSummary);
  return {
    index,
    ...(stepId === null ? {} : { stepId }),
    ...(status === null ? {} : { status }),
    ...(screenshotPath === null ? {} : { screenshotPath }),
    ...(axPath === null ? {} : { axPath }),
    ...(axSummary === null ? {} : { axSummary })
  };
}

export class SessionService {
  readonly store: SessionStore;
  private readonly rootPath: string;
  private readonly runtime: Runtime | null;
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly runTestsOption: SessionRunTests | null;
  private readonly runBatchOption: SessionBatchRunner | null;
  private readonly hostChecksOption: SessionHostChecks | null;
  private readonly readTraceStepsOption:
    | ((traceId: string) => ExecutionEvidenceStepSummary[] | null)
    | null;
  private readonly secretsOption: SecretEntry[] | (() => Promise<SecretEntry[]>) | null;
  private readonly chatOption: ChatFn | null | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logLine: (line: string) => void;
  private readonly structuredDeviceOption: StructuredDevice | null;
  private readonly gateCheckOption: SessionServiceOptions["gateCheck"] | null;
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly startingSessions = new Set<string>();

  constructor(rootPath: string, options: SessionServiceOptions = {}) {
    this.rootPath = path.resolve(rootPath);
    this.runtime = options.runtime ?? null;
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => `sess-${String(Date.now())}-${String(Math.random()).slice(2)}`);
    this.store =
      options.store ??
      new SessionStore(this.rootPath, {
        ...(options.ownerId === undefined ? {} : { ownerId: options.ownerId }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.newId === undefined ? {} : { newId: options.newId })
      });
    this.runTestsOption = options.runTests ?? null;
    this.runBatchOption = options.runBatch ?? null;
    this.hostChecksOption = options.hostChecks ?? null;
    this.readTraceStepsOption = options.readTraceSteps ?? null;
    this.secretsOption = options.secrets ?? null;
    this.chatOption = options.chat;
    this.env = options.env ?? process.env;
    this.logLine = options.log ?? ((line) => log(line));
    this.structuredDeviceOption = options.structuredDevice ?? null;
    this.gateCheckOption = options.gateCheck ?? null;
  }

  get ownerId(): string {
    return this.store.ownerId;
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private async resolveChat(): Promise<ChatFn | null> {
    if (this.chatOption !== undefined) return this.chatOption;
    const runtime = this.runtime;
    if (runtime === null) return null;
    const entry = await runtime.activeEntry().catch(() => null);
    if (entry === null || !entry.model) return null;
    if (!entry.poolTokenId && (!entry.baseUrl || !entry.apiKey)) return null;
    try {
      return await makeChatForRuntime({
        store: runtime.store,
        projectRoot: runtime.project.rootDir,
        env: { ...(runtime.project.dotenvValues ?? {}), ...this.env },
        entry
      });
    } catch (error) {
      logWarn(`Guided Session LLM 不可用：${errorMessage(error)}`);
      return null;
    }
  }

  private async loadSecrets(override?: SecretEntry[]): Promise<SecretEntry[]> {
    if (override !== undefined) return override;
    if (this.secretsOption !== null) {
      return typeof this.secretsOption === "function"
        ? this.secretsOption()
        : this.secretsOption;
    }
    if (this.runtime === null) return [];
    return loadWebSecrets({
      store: this.runtime.store,
      rootPath: this.rootPath,
      env: this.env
    }).catch(() => []);
  }

  private resolveSourceCase(input: CreateSessionInput): GeneratedCase | null {
    if (input.sourceCase !== undefined) return input.sourceCase;
    if (input.testsPath === undefined && input.caseId === undefined) return null;
    if (this.runtime === null) throw new Error("session-runtime-required");
    const cases = loadGeneratedCases(this.runtime.configDirAbs, {
      ...(input.testsPath === undefined ? {} : { testsPath: input.testsPath })
    });
    const found = cases?.find((entry) => entry.id === input.caseId);
    if (found === undefined) {
      throw new Error(`session-case-not-found:${input.caseId ?? ""}`);
    }
    return found;
  }

  private async buildPlan(
    input: CreateSessionInput,
    sessionId: string,
    sourceCase: GeneratedCase | null
  ): Promise<TestPlan> {
    if (input.plan !== undefined) {
      const plan = testPlanSchema.parse(input.plan);
      if (plan.revision !== 1) {
        throw new Error(`session-plan-revision:${String(plan.revision)}`);
      }
      return plan;
    }
    if (sourceCase !== null) {
      return planFromGeneratedCase(sourceCase, {
        planId: input.planId ?? `plan-${sessionId}`
      });
    }
    const goal = input.goal?.trim() ?? "";
    if (goal === "") throw new Error("session-plan-required");
    const chat = await this.resolveChat();
    return generateTestPlan(
      {
        goal,
        ...(input.taskDesc === undefined ? {} : { taskDesc: input.taskDesc }),
        planId: input.planId ?? `plan-${sessionId}`
      },
      { chat }
    );
  }

  private evaluatePreconditions(
    session: TestSession,
    plan: TestPlan,
    secrets: readonly SecretEntry[],
    confirmations: readonly ManualConfirmation[],
    config: SessionConfig
  ): SessionPreconditionResult {
    return evaluateSessionPreconditions({
      currentPlanRevision: plan.revision,
      preconditions: planPreconditions(session.intent, plan),
      secrets,
      manualConfirmations: confirmations,
      resetPolicy: config.resetPolicy ?? launchReset(plan),
      env: this.env
    });
  }

  private async recordPreconditionEvaluation(
    sessionId: string,
    evaluation: SessionPreconditionResult
  ): Promise<void> {
    await this.store.appendEvent(sessionId, {
      type: "precondition.evaluated",
      payload:
        evaluation.status === "ready"
          ? { status: "ready", resetPolicy: evaluation.resetPolicy }
          : { status: "needs-input", issues: evaluation.issues }
    });
  }

  private compileSessionPlan(
    session: TestSession,
    plan: TestPlan,
    config: SessionConfig,
    confirmations: readonly ManualConfirmation[]
  ): CompiledPlan {
    const sourceRef = session.sourceSnapshot ?? null;
    const sourceCase = sourceRef === null
      ? null
      : readSourceSnapshot(this.rootPath, session.id, sourceRef);
    if (sourceRef !== null && sourceCase === null) {
      throw new Error(`source-snapshot-invalid:${session.id}`);
    }
    const engine = resolveEngine(config.engine, plan, sourceRef?.nativeReady);
    if (
      engine === "native" && sourceCase !== null &&
      (!isNativeReadySource(sourceCase) || sourceCase.exploreSteps.length > 0)
    ) {
      throw new Error("native-source-not-ready:source");
    }
    const compileOptions = {
      ...(sourceCase === null ? {} : { sourceCase }),
      completedManualStepIds: completedManualStepIds(plan, confirmations, plan.revision),
      lockedAppPackage: config.lockedAppPackage,
      resetPolicy: config.resetPolicy ?? launchReset(plan)
    };
    if (engine === "proxy") return compileProxyPlan(plan, compileOptions);
    const compiled = compileNativePlan(plan, compileOptions);
    if (!compiled.ok) throw new Error(formatCompileFailure(compiled.issues));
    return compiled;
  }

  private async applyReadiness(
    session: TestSession,
    plan: TestPlan,
    config: SessionConfig,
    secrets: readonly SecretEntry[],
    confirmations: readonly ManualConfirmation[],
    preflight?: SessionHostPreflight
  ): Promise<SessionReadiness> {
    const evaluation = this.evaluatePreconditions(session, plan, secrets, confirmations, config);
    const secretValues = secrets.map((entry) => entry.value).filter((value) => value !== "");
    const issues: SessionReadiness["issues"] = evaluation.status === "ready"
      ? []
      : evaluation.issues.map(({ code, message }) => ({
          code,
          message: redactSecretValues(message, secretValues)
        }));
    let compiled: CompiledPlan | null = null;
    try {
      compiled = this.compileSessionPlan(session, plan, config, confirmations);
    } catch (error) {
      issues.push({
        code: "plan-compile",
        message: `计划无法编译，请修正步骤或执行引擎：${redactSecretValues(errorMessage(error), secretValues)}`
      });
    }
    if (compiled !== null) {
      try {
        const gate = await this.evaluateArtifactGate(session, plan, compiled.generatedCase, config);
        if (gate !== null) issues.push({ code: "artifact-gate", message: redactSecretValues(gate, secretValues) });
      } catch (error) {
        issues.push({
          code: "artifact-gate",
          message: `执行产物无法核验，请检查源用例并重新检查：${redactSecretValues(errorMessage(error), secretValues)}`
        });
      }
    }
    const readiness: SessionReadiness = {
      at: this.nowIso(),
      planRevision: plan.revision,
      status: issues.length === 0 ? "ready" : "blocked",
      issues,
      lossCodes: compiled?.engine === "proxy" ? [...new Set(compiled.losses.map((loss) => loss.code))] : []
    };
    try {
      await this.store.updateSession(session.id, {
        status: readiness.status === "ready" ? "ready" : "needs-input"
      }, {
        expectedPlanRevision: plan.revision,
        events: [
          { type: "precondition.evaluated", payload: evaluation },
          { type: "session.readiness", payload: readiness },
          ...(preflight === undefined ? [] : [{
            type: "host.preflight",
            payload: {
              planRevision: plan.revision,
              checks: preflight.checks,
              devicePresent: preflight.devicePresent,
              acceptedWarnings: []
            }
          }])
        ]
      });
    } catch (error) {
      if (errorMessage(error).startsWith("running-status-immutable:")) {
        throw new Error("session-running:concurrent-start");
      }
      throw error;
    }
    return readiness;
  }

  private async appendConfirmation(
    sessionId: string,
    confirmation: ManualConfirmation,
    secrets: readonly string[]
  ): Promise<void> {
    await this.store.appendEvent(sessionId, {
      type: "precondition.confirmed",
      payload: {
        instruction: redactSecretValues(confirmation.instruction, secrets),
        instructionHash: manualInstructionHash(confirmation.instruction),
        planRevision: confirmation.planRevision,
        actor: confirmation.actor,
        at: confirmation.at
      }
    });
  }

  async createSession(input: CreateSessionInput): Promise<SessionSnapshot> {
    if (input.platform !== "ios" && input.platform !== "android") {
      throw new Error(`invalid-platform:${String(input.platform)}`);
    }
    if (input.deviceSerial.trim() === "") {
      throw new Error("invalid-device-serial");
    }
    const engine = input.engine ?? "auto";
    if (engine !== "auto" && engine !== "native" && engine !== "proxy") {
      throw new Error(`invalid-engine:${String(engine)}`);
    }
    const sessionId = input.id ?? this.newId();
    const sourceCase = this.resolveSourceCase(input);
    if (sourceCase !== null) sourceCaseSnapshotSchema.parse(sourceCase);
    const plan = await this.buildPlan(input, sessionId, sourceCase);
    const intent: TestIntent = input.intent ?? {
      goal: plan.source.intent,
      platforms: [input.platform]
    };
    const createInput: StoreCreateSessionInput = {
      id: sessionId,
      ...(input.sessionGroupId === undefined ? {} : { sessionGroupId: input.sessionGroupId }),
      ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      taskId: input.taskId ?? null,
      status: "planning",
      intent,
      planId: plan.id,
      planRevision: 1,
      platform: input.platform,
      deviceSerial: input.deviceSerial,
      ...(sourceCase === null
        ? { sourceSnapshot: null }
        : {
            materializeSourceSnapshot: () =>
              writeSourceSnapshot(this.rootPath, sessionId, sourceCase)
          })
    };
    await this.store.create(createInput);
    await this.store.savePlan({ sessionId, plan, expectedRevision: 1 });
    const secrets = await this.loadSecrets(input.secrets);
    const secretValues = secrets.map((entry) => entry.value).filter((value) => value !== "");
    for (const confirmation of input.manualConfirmations ?? []) {
      await this.appendConfirmation(sessionId, confirmation, secretValues);
    }
    const config: SessionConfig = {
      engine,
      strictSoftAssertions: input.strictSoftAssertions === true,
      lockedAppPackage: input.lockedAppPackage ?? null,
      model: input.model ?? null,
      ...(input.resetPolicy === undefined ? {} : { resetPolicy: input.resetPolicy }),
      sourceTestsPath:
        input.testsPath === undefined ? null : path.resolve(input.testsPath)
    };
    await this.store.appendEvent(sessionId, {
      type: "session.configured",
      payload: config
    });
    const session = await this.store.get(sessionId);
    if (session === null) throw new Error(`session-not-found:${sessionId}`);
    const confirmations = readConfirmations(await this.store.readSnapshot(sessionId));
    await this.applyReadiness(session, plan, config, secrets, confirmations);
    return this.readSnapshot(sessionId);
  }

  async updatePlan(sessionId: string, input: UpdatePlanInput): Promise<SessionSnapshot> {
    const parsed = updatePlanSchema.parse(input);
    const snapshot = await this.requireEditable(sessionId);
    const plan = snapshot.plan;
    if (plan === null) throw new Error(`plan-missing:${snapshot.planId}@${String(snapshot.planRevision)}`);
    let next: TestPlan;
    if ("steps" in parsed) {
      next = applyPlanEdit(plan, {
        expectedRevision: parsed.expectedRevision,
        steps: parsed.steps
      });
    } else {
      if (parsed.plan.id !== plan.id) throw new Error(`plan-id-mismatch:${parsed.plan.id}`);
      if (parsed.plan.revision !== parsed.expectedRevision) {
        throw new Error(
          `stale-plan: 提交计划 revision ${String(parsed.plan.revision)} 与期望 ${String(
            parsed.expectedRevision
          )} 不一致`
        );
      }
      next = testPlanSchema.parse({
        ...parsed.plan,
        revision: parsed.expectedRevision + 1
      });
    }
    await this.store.savePlan({
      sessionId,
      plan: next,
      expectedRevision: parsed.expectedRevision
    });
    const refreshed = await this.store.readSnapshot(sessionId);
    const config = readConfig(refreshed);
    await this.applyReadiness(
      refreshed,
      next,
      config,
      await this.loadSecrets(),
      readConfirmations(refreshed)
    );
    await this.store.appendEvent(sessionId, {
      type: "plan.updated",
      payload: { planId: next.id, revision: next.revision }
    });
    return this.readSnapshot(sessionId);
  }

  async regenerateStep(
    sessionId: string,
    input: RegenerateStepInput
  ): Promise<SessionSnapshot> {
    const parsed = regenerateStepSchema.parse(input);
    const snapshot = await this.requireEditable(sessionId);
    if (parsed.expectedRevision !== snapshot.planRevision) {
      throw new Error(
        `stale-plan: 期望 revision ${String(parsed.expectedRevision)}，当前 ${String(
          snapshot.planRevision
        )}`
      );
    }
    const plan = snapshot.plan;
    if (plan === null) throw new Error(`plan-missing:${snapshot.planId}@${String(snapshot.planRevision)}`);
    const target = plan.steps.find((step) => step.id === parsed.stepId);
    if (target === undefined) {
      throw new Error(`plan-generation-invalid: 未找到步骤 ${parsed.stepId}`);
    }
    if (!isRegenerablePlanStep(target)) {
      throw new Error(
        `plan-generation-invalid: 步骤 ${target.id}（${target.kind}）不支持局部重生成`
      );
    }
    const chat = await this.resolveChat();
    const next = await regenerateTestPlanStep(
      plan,
      {
        stepId: parsed.stepId,
        instruction: parsed.instruction,
        expectedRevision: parsed.expectedRevision
      },
      { chat }
    );
    await this.store.savePlan({
      sessionId,
      plan: next,
      expectedRevision: parsed.expectedRevision
    });
    const refreshed = await this.store.readSnapshot(sessionId);
    const config = readConfig(refreshed);
    await this.applyReadiness(
      refreshed,
      next,
      config,
      await this.loadSecrets(),
      readConfirmations(refreshed)
    );
    await this.store.appendEvent(sessionId, {
      type: "plan.updated",
      payload: { planId: next.id, revision: next.revision, stepId: parsed.stepId }
    });
    return this.readSnapshot(sessionId);
  }

  async regeneratePlan(
    sessionId: string,
    input: RegeneratePlanInput
  ): Promise<SessionSnapshot> {
    const parsed = regeneratePlanSchema.parse(input);
    const snapshot = await this.requireEditable(sessionId);
    if (parsed.expectedRevision !== snapshot.planRevision) {
      throw new Error(
        `stale-plan: 期望 revision ${String(parsed.expectedRevision)}，当前 ${String(
          snapshot.planRevision
        )}`
      );
    }
    const plan = snapshot.plan;
    if (plan === null) throw new Error(`plan-missing:${snapshot.planId}@${String(snapshot.planRevision)}`);
    const goal = parsed.goal ?? plan.source.intent;
    const taskDesc = parsed.taskDesc ?? plan.source.taskDesc;
    const chat = await this.resolveChat();
    const generated = await generateTestPlan(
      {
        goal,
        ...(taskDesc === undefined ? {} : { taskDesc })
      },
      { chat }
    );
    const next = testPlanSchema.parse({
      ...generated,
      id: plan.id,
      revision: parsed.expectedRevision + 1
    });
    await this.store.savePlan({
      sessionId,
      plan: next,
      expectedRevision: parsed.expectedRevision
    });
    const refreshed = await this.store.readSnapshot(sessionId);
    const config = readConfig(refreshed);
    await this.applyReadiness(
      refreshed,
      next,
      config,
      await this.loadSecrets(),
      readConfirmations(refreshed)
    );
    await this.store.appendEvent(sessionId, {
      type: "plan.regenerated",
      payload: { planId: next.id, revision: next.revision }
    });
    return this.readSnapshot(sessionId);
  }

  async resolvePrecondition(
    sessionId: string,
    input: ResolvePreconditionInput
  ): Promise<SessionSnapshot> {
    const parsed = resolvePreconditionSchema.parse(input);
    const snapshot = await this.requireEditable(sessionId);
    if (
      parsed.expectedPlanRevision !== undefined &&
      parsed.expectedPlanRevision !== snapshot.planRevision
    ) {
      throw new Error(
        `stale-plan: 期望 revision ${String(parsed.expectedPlanRevision)}，当前 ${String(snapshot.planRevision)}`
      );
    }
    const plan = snapshot.plan;
    if (plan === null) throw new Error(`plan-missing:${snapshot.planId}@${String(snapshot.planRevision)}`);
    const secrets = await this.loadSecrets();
    const secretValues = secrets.map((entry) => entry.value).filter((value) => value !== "");
    await this.appendConfirmation(
      sessionId,
      {
        instruction: parsed.instruction,
        instructionHash: manualInstructionHash(parsed.instruction),
        planRevision: snapshot.planRevision,
        actor: parsed.actor,
        at: parsed.at ?? this.nowIso()
      },
      secretValues
    );
    const refreshed = await this.store.readSnapshot(sessionId);
    const config = readConfig(refreshed);
    await this.applyReadiness(
      refreshed,
      plan,
      config,
      secrets,
      readConfirmations(refreshed)
    );
    return this.readSnapshot(sessionId);
  }

  async start(
    sessionId: string,
    options: SessionStartOptions
  ): Promise<SessionCommandReceipt> {
    const parsed = startOptionsSchema.parse(options);
    return this.startAttempt(sessionId, parsed, "initial");
  }

  private async startAttempt(
    sessionId: string,
    options: SessionStartOptions,
    kind: "initial" | "retry-case"
  ): Promise<SessionCommandReceipt> {
    if (this.startingSessions.has(sessionId)) {
      throw new Error("session-running:starting");
    }
    this.startingSessions.add(sessionId);
    try {
      return await this.startAttemptUnlocked(sessionId, options, kind);
    } finally {
      this.startingSessions.delete(sessionId);
    }
  }

  private async startAttemptUnlocked(
    sessionId: string,
    options: SessionStartOptions,
    kind: "initial" | "retry-case"
  ): Promise<SessionCommandReceipt> {
    const snapshot = await this.store.readSnapshot(sessionId);
    const duplicate = findReceipt(snapshot, options.commandId);
    if (duplicate !== null) return duplicate;
    if (
      options.expectedPlanRevision !== undefined &&
      options.expectedPlanRevision !== snapshot.planRevision
    ) {
      throw new Error(
        `stale-plan: 期望 revision ${String(options.expectedPlanRevision)}，当前 ${String(snapshot.planRevision)}`
      );
    }
    if (kind === "retry-case") {
      if (!isTerminal(snapshot.status)) {
        throw new Error(`session-not-terminal:${snapshot.status}`);
      }
    } else if (isTerminal(snapshot.status)) {
      throw new Error(`session-terminal:${snapshot.status}`);
    } else if (snapshot.status !== "ready" && snapshot.status !== "needs-input") {
      throw new Error(`session-running:${snapshot.status}`);
    }
    const plan = snapshot.plan;
    if (plan === null) {
      throw new Error(`plan-missing:${snapshot.planId}@${String(snapshot.planRevision)}`);
    }
    const config = readConfig(snapshot);
    const secrets = await this.loadSecrets();
    const confirmations = readConfirmations(snapshot);
    const compiled = this.compileSessionPlan(snapshot, plan, config, confirmations);
    const engine = compiled.engine;

    const artifactGate = await this.evaluateArtifactGate(
      snapshot,
      plan,
      compiled.generatedCase,
      config
    );
    if (artifactGate !== null) throw new Error(artifactGate);

    const preflight = await this.runHostChecks(snapshot);
    await this.store.appendEvent(sessionId, {
      type: "host.preflight",
      payload: {
        planRevision: plan.revision,
        checks: preflight.checks,
        devicePresent: preflight.devicePresent,
        acceptedWarnings: options.acceptedWarnings ?? []
      }
    }, plan.revision);
    const gate = guidedHostGate(
      preflight.checks,
      options.acceptedWarnings ?? [],
      { devicePresent: preflight.devicePresent }
    );
    if (!gate.ok) {
      throw new Error(
        `host-preflight-blocked:${gate.blocked.map((issue) => issue.code).join(",")}`
      );
    }

    const evaluation = this.evaluatePreconditions(
      snapshot,
      plan,
      secrets,
      confirmations,
      config
    );
    await this.recordPreconditionEvaluation(sessionId, evaluation);
    if (evaluation.status !== "ready") {
      if (snapshot.status !== "needs-input") {
        try {
          await this.store.updateSession(sessionId, { status: "needs-input" });
        } catch (error) {
          if (errorMessage(error).startsWith("running-status-immutable:")) {
            throw new Error("session-running:concurrent-start");
          }
          throw error;
        }
      }
      throw new Error(
        `precondition-unmet:${evaluation.issues.map((issue) => issue.code).join(",")}`
      );
    }
    const losses = compiled.engine === "proxy" ? compiled.losses : [];
    const lossCodes = [...new Set(losses.map((loss) => loss.code))];
    if (lossCodes.length > 0) {
      const existing = new Set(
        snapshot.events
          .filter((event) => event.type === "session.warning")
          .map((event) => {
            const payload = asRecord(event.payload);
            const code = asText(payload?.code);
            const stepId = asText(payload?.stepId);
            const revision = asPositiveInt(payload?.planRevision);
            return code === null
              ? null
              : `${code}\u0000${stepId ?? ""}\u0000${String(revision ?? "")}`;
          })
          .filter((key): key is string => key !== null)
      );
      for (const loss of losses) {
        const key = `${loss.code}\u0000${loss.stepId ?? ""}\u0000${String(plan.revision)}`;
        if (existing.has(key)) continue;
        await this.store.appendEvent(sessionId, {
          type: "session.warning",
          payload: {
            code: loss.code,
            ...(loss.stepId === undefined ? {} : { stepId: loss.stepId }),
            planRevision: plan.revision
          }
        });
      }
      const acceptedLosses = new Set(options.acceptedLossCodes ?? []);
      const missing = lossCodes.filter((code) => !acceptedLosses.has(code));
      if (missing.length > 0) {
        throw new Error(`accepted-loss-required:${missing.join(",")}`);
      }
      await this.store.appendEvent(sessionId, {
        type: "session.warning-accepted",
        payload: { codes: lossCodes, planRevision: plan.revision }
      });
    }
    for (const risk of gate.riskEvents) {
      await this.store.appendEvent(sessionId, {
        type: "host.risk-accepted",
        payload: risk satisfies GuidedRiskEvent
      });
    }

    const strictSoftAssertions =
      options.strictSoftAssertions ?? config.strictSoftAssertions;
    const acceptedWarnings = options.acceptedWarnings ?? [];
    const acceptedLossCodes = lossCodes.filter((code) =>
      (options.acceptedLossCodes ?? []).includes(code)
    );
    let testsPath: string | null = null;
    const begun = await this.store.beginRun({
      sessionId,
      commandId: options.commandId,
      kind,
      expectedPlanRevision: snapshot.planRevision,
      reserveAttemptId: (attempts) =>
        nextAttemptIdForSession(this.rootPath, sessionId, attempts),
      materialize: (context) => {
        testsPath = materializeCompiledCase(
          compiled,
          sessionAttemptDir(this.rootPath, sessionId, context.attemptId)
        ).testsPath;
      },
      buildRunStartedPayload: (context: BeginRunContext) => ({
        engine,
        planRevision: plan.revision,
        strictSoftAssertions,
        acceptedWarnings,
        acceptedLossCodes,
        receiptId: `receipt-${options.commandId}`,
        attemptId: context.attemptId
      }),
      buildAttemptStartedPayload: () => {
        const planStepPositions: Record<number, number> = {};
        if (engine === "native" && compiled.engine === "native") {
          for (const [stepId, raw] of Object.entries(compiled.stepIndexById)) {
            if (!Number.isInteger(raw)) continue;
            if (planStepPositions[raw] !== undefined) continue;
            const position = plan.steps.findIndex((step) => step.id === stepId);
            if (position >= 0) planStepPositions[raw] = position;
          }
        } else {
          for (let position = 0; position < plan.steps.length; position += 1) {
            planStepPositions[position + 1] = position;
          }
        }
        return {
          kind,
          engine,
          planRevision: plan.revision,
          commandId: options.commandId,
          planStepPositions
        };
      }
    });
    if (begun.duplicate) return begun.receipt;
    if (begun.attemptId === null || testsPath === null) {
      throw new Error(`session-start-incomplete:${sessionId}`);
    }
    if (kind === "retry-case") {
      await this.store.appendEvent(sessionId, {
        type: "session.intervention",
        attemptId: begun.attemptId,
        payload: {
          at: begun.receipt.acceptedAt,
          kind: "retry",
          planRevision: plan.revision
        }
      });
    }

    const state: ActiveRun = {
      attemptId: begun.attemptId,
      engine,
      abort: false,
      stopObserved: false,
      promise: Promise.resolve()
    };
    this.activeRuns.set(sessionId, state);
    state.promise = this.runAttempt({
      session: begun.session,
      plan: begun.plan ?? plan,
      attemptId: begun.attemptId,
      kind,
      engine,
      compiled,
      testsPath,
      secrets,
      resetPolicy: evaluation.resetPolicy,
      lockedAppPackage: compiled.lockedAppPackage,
      config,
      strictSoftAssertions,
      acceptedWarnings,
      state
    })
      .catch((error) => {
        const label = error instanceof Error ? error.name : "unknown";
        logWarn(`Guided Session 后台执行异常：${sessionId} · ${label}`);
      })
      .finally(() => {
        if (this.activeRuns.get(sessionId) === state) {
          this.activeRuns.delete(sessionId);
        }
      });
    return begun.receipt;
  }

  async wait(sessionId: string): Promise<SessionSnapshot> {
    const active = this.activeRuns.get(sessionId);
    if (active !== undefined) {
      await active.promise.catch(() => undefined);
    }
    return this.readSnapshot(sessionId);
  }

  async control(
    sessionId: string,
    request: SessionControlRequest
  ): Promise<SessionCommandReceipt> {
    const parsed = sessionControlRequestSchema.parse(request);
    const snapshot = await this.store.readSnapshot(sessionId);
    const duplicate = findReceipt(snapshot, parsed.commandId);
    if (duplicate !== null) return duplicate;
    if (
      parsed.expectedPlanRevision !== undefined &&
      parsed.expectedPlanRevision !== snapshot.planRevision
    ) {
      throw new Error(
        `stale-plan: 期望 revision ${String(parsed.expectedPlanRevision)}，当前 ${String(snapshot.planRevision)}`
      );
    }
    const sessionConfig = readConfig(snapshot);
    const capabilities = capabilitiesFor(
      sessionConfig.engine,
      snapshot.plan,
      snapshot.platform,
      snapshot.sourceSnapshot?.nativeReady
    );
    const unsupported = unsupportedControlReason(capabilities, parsed.command);
    if (unsupported !== null) throw new Error(unsupported);

    if (parsed.command.kind === "stop") {
      const stopped = await this.store.requestStop({
        sessionId,
        commandId: parsed.commandId,
        stop: capabilities.stop
      });
      const attemptId = [...snapshot.events]
        .reverse()
        .find((event) => event.type === "attempt.started" && event.attemptId !== undefined)
        ?.attemptId;
      if (attemptId !== undefined) {
        await this.store.appendEvent(sessionId, {
          type: "session.intervention",
          attemptId,
          payload: {
            at: stopped.receipt.acceptedAt,
            kind: "stop",
            planRevision: snapshot.planRevision
          }
        });
      }
      const active = this.activeRuns.get(sessionId);
      if (active !== undefined) active.abort = true;
      return stopped.receipt;
    }

    if (parsed.command.kind === "retry-case") {
      if (!isTerminal(snapshot.status)) {
        throw new Error(`session-not-terminal:${snapshot.status}`);
      }
      const previous = readLastRunOptions(snapshot);
      return this.startAttempt(
        sessionId,
        {
          commandId: parsed.commandId,
          ...(parsed.expectedPlanRevision === undefined
            ? {}
            : { expectedPlanRevision: parsed.expectedPlanRevision }),
          ...(previous.acceptedWarnings === undefined
            ? {}
            : { acceptedWarnings: previous.acceptedWarnings }),
          ...(previous.acceptedLossCodes === undefined
            ? {}
            : { acceptedLossCodes: previous.acceptedLossCodes }),
          ...(previous.strictSoftAssertions === undefined
            ? {}
            : { strictSoftAssertions: previous.strictSoftAssertions })
        },
        "retry-case"
      );
    }

    throw new Error(`unsupported-control:${parsed.command.kind}`);
  }

  async capabilities(sessionId: string): Promise<ExecutionCapabilities> {
    const snapshot = await this.store.readSnapshot(sessionId);
    const config = readConfig(snapshot);
    return capabilitiesFor(
      config.engine,
      snapshot.plan,
      snapshot.platform,
      snapshot.sourceSnapshot?.nativeReady
    );
  }

  async preflight(
    sessionId: string,
    expectedPlanRevision?: number
  ): Promise<SessionHostPreflight & { readiness: SessionReadiness }> {
    const snapshot = await this.requireEditable(sessionId);
    const revision = expectedPlanRevision ?? snapshot.planRevision;
    if (revision !== snapshot.planRevision) {
      throw new Error(`stale-plan: 期望 revision ${String(revision)}，当前 ${String(snapshot.planRevision)}`);
    }
    const plan = snapshot.plan;
    if (plan === null) throw new Error(`plan-missing:${snapshot.planId}@${String(revision)}`);
    let preflight: SessionHostPreflight;
    try {
      preflight = await this.runHostChecks(snapshot);
    } catch {
      preflight = {
        checks: [{ ok: false, reason: null, message: "宿主预检失败，无法确认设备状态；请检查设备连接与宿主服务后重新检查。" }],
        devicePresent: null
      };
    }
    const current = await this.requireEditable(sessionId);
    if (current.planRevision !== revision) {
      throw new Error(`stale-plan: 期望 revision ${String(revision)}，当前 ${String(current.planRevision)}`);
    }
    const readiness = await this.applyReadiness(
      current, plan, readConfig(current), await this.loadSecrets(), readConfirmations(current), preflight
    );
    return { ...preflight, readiness };
  }

  async readSnapshot(sessionId: string): Promise<SessionSnapshot> {
    const snapshot = await this.store.readSnapshot(sessionId);
    return { ...snapshot, warnings: snapshotWarnings(snapshot) };
  }

  async recoverInterrupted(): Promise<TestSession[]> {
    const recovered = await this.store.recoverInterrupted(this.store.ownerId);
    for (const session of recovered) {
      this.activeRuns.delete(session.id);
    }
    return recovered;
  }

  async export(sessionId: string): Promise<SessionExport> {
    const snapshot = await this.store.readSnapshot(sessionId);
    const latest = [...snapshot.attempts].reverse()[0] ?? null;
    const resultEvent = latest
      ? [...snapshot.events]
          .reverse()
          .find(
            (event) =>
              event.type === "attempt.result" && event.attemptId === latest.attemptId
          )
      : undefined;
    const payload = asRecord(resultEvent?.payload);
    const failure = parseFailureClassification(payload?.failure);
    const stepsByIndex = new Map<number, SessionTriageStepEvidence>();
    if (latest !== null) {
      for (const event of snapshot.events) {
        if (
          event.attemptId !== latest.attemptId ||
          (event.type !== "step.finish" && event.type !== "step.observed")
        ) {
          continue;
        }
        const step = stepEvidenceFromPayload(event.payload);
        if (step === null || step.index === undefined) continue;
        const current = stepsByIndex.get(step.index);
        stepsByIndex.set(step.index, {
          ...(current ?? {}),
          ...step,
          ...(step.screenshotPath === undefined && current?.screenshotPath !== undefined
            ? { screenshotPath: current.screenshotPath }
            : {}),
          ...(step.axPath === undefined && current?.axPath !== undefined
            ? { axPath: current.axPath }
            : {})
        });
      }
      for (const raw of Array.isArray(payload?.traceSteps) ? payload.traceSteps : []) {
        const parsedStep = parseExecutionEvidenceStep(raw);
        if (parsedStep === null) continue;
        const index = parsedStep.index;
        const current = stepsByIndex.get(index);
        if (current === undefined) {
          stepsByIndex.set(index, {
            index,
            status: parsedStep.status,
            stepId: parsedStep.stepId,
            ...(parsedStep.screenshot === undefined
              ? {}
              : { screenshotPath: parsedStep.screenshot }),
            ...(parsedStep.axPath === undefined ? {} : { axPath: parsedStep.axPath }),
            ...(parsedStep.axSummary === undefined
              ? {}
              : { axSummary: parsedStep.axSummary })
          });
        }
      }
    }
    const sessionConfig = readConfig(snapshot);
    const capabilities = capabilitiesFor(
      sessionConfig.engine,
      snapshot.plan,
      snapshot.platform,
      snapshot.sourceSnapshot?.nativeReady
    );
    const evidence: SessionTriageEvidence = {
      failure,
      traceId: latest?.traceId ?? null,
      steps: [...stepsByIndex.values()].sort(
        (left, right) => (left.index ?? 0) - (right.index ?? 0)
      ),
      logs: asStringArray(payload?.logs),
      capabilities,
      terminal: isTerminal(snapshot.status),
      stopRequested: snapshot.stopRequested === true,
      stopObserved: payload?.stopObserved === true,
      engine: asText(payload?.engine),
      ...(typeof payload?.unresolvedAssertions === "number"
        ? { unresolvedAssertions: payload.unresolvedAssertions }
        : {}),
      unverifiedCause: latest?.unverifiedCause ?? null
    };
    const {
      plan: _plan,
      attempts: _attempts,
      events: _events,
      warnings: _warnings,
      ...session
    } = snapshot;
    return {
      schemaVersion: 1,
      session,
      plan: snapshot.plan,
      result: snapshot.result,
      attempts: snapshot.attempts,
      events: snapshot.events,
      warnings: snapshotWarnings(snapshot),
      capabilities,
      triage: buildSessionTriage(snapshot.result, evidence),
      live: buildLiveProjection(snapshot),
      preflight: readPreflight(snapshot),
      readiness: readSessionReadiness(snapshot),
      interventions: readInterventions(snapshot)
    };
  }

  private async requireEditable(sessionId: string): Promise<SessionSnapshot> {
    if (this.startingSessions.has(sessionId)) {
      throw new Error("session-running:starting");
    }
    const snapshot = await this.store.readSnapshot(sessionId);
    if (snapshot.status === "running" || snapshot.status === "paused") {
      throw new Error(`session-running:${snapshot.status}`);
    }
    if (isTerminal(snapshot.status)) {
      throw new Error(`session-terminal:${snapshot.status}`);
    }
    if (!EDITABLE_STATUSES.has(snapshot.status)) {
      throw new Error(`session-not-editable:${snapshot.status}`);
    }
    return snapshot;
  }

  private async runHostChecks(session: TestSession): Promise<SessionHostPreflight> {
    if (this.hostChecksOption === null && this.runtime === null) {
      throw new Error("session-host-checks-required");
    }
    const result = this.hostChecksOption !== null
      ? await this.hostChecksOption(session)
      : await defaultHostChecks(this.runtime!, session, this.env);
    if (result.devicePresent !== null) return result;
    return {
      ...result,
      checks: [...result.checks, { ok: false, reason: null, message: "设备状态尚未确认，请检查连接后重新检查。" }]
    };
  }

  private async evaluateArtifactGate(
    session: TestSession,
    plan: TestPlan,
    generatedCase: GeneratedCase,
    config: SessionConfig
  ): Promise<string | null> {
    if (this.gateCheckOption !== null && this.gateCheckOption !== undefined) {
      return this.gateCheckOption({ session, plan, generatedCase });
    }
    if (this.runtime === null) {
      return "artifact-gate: 缺少项目运行时，无法核验 tests.json/tests.xlsx/【真实数据】";
    }
    const sourceTestsPath = config.sourceTestsPath ?? null;
    if (sourceTestsPath === null) {
      return (
        "artifact-gate: Goal/手写计划会话没有可核验的源 tests.json；" +
        "Guided Session 不豁免三件套与【真实数据】，请用 --tests/--case 或面板选择已生成用例"
      );
    }
    if (!fs.existsSync(sourceTestsPath)) {
      return `artifact-gate: 源 tests.json 不存在：${sourceTestsPath}`;
    }
    if (!hasRealDataPolicy(generatedCase.taskDesc)) {
      return "artifact-gate: 物化用例 taskDesc 缺少【真实数据】约束（禁止伪造页面/假数据）";
    }
    const preflight = preflightGeneratedTests(this.runtime.configDirAbs, {
      testsPath: sourceTestsPath
    });
    const issue = gateIssueForTests(sourceTestsPath, preflight);
    return issue === null ? null : `artifact-gate: ${issue}`;
  }

  private async runTests(request: SessionRunRequest): Promise<SuiteRunReport | SessionRunOutcome> {
    if (this.runTestsOption !== null) return this.runTestsOption(request);
    if (this.runtime === null) throw new Error("session-runtime-required");
    const runBatch = this.runBatchOption ?? executeSuiteBatch;
    const result = await runBatch(
      this.runtime,
      {
        options: {
          testsPath: request.testsPath,
          deviceSerial: request.deviceSerial,
          secrets: request.secrets,
          resetPolicy: request.resetPolicy,
          failOnSoftAssertions: request.strictSoftAssertions,
          onCaseEvent: request.onCaseEvent,
          onStepEvent: request.onStepEvent,
          onTracePoll: request.onTracePoll,
          shouldAbort: request.shouldAbort,
          session: {
            sessionId: request.sessionId,
            attemptId: request.attemptId,
            planId: request.plan.id,
            planRevision: request.planRevision,
            planStepIdByIndex: request.planStepIdByIndex
          },
          ...(request.model === null ? {} : { model: request.model }),
          ...(request.lockedAppPackage === null
            ? {}
            : { lockedAppPackage: request.lockedAppPackage }),
          ...(this.structuredDeviceOption === null
            ? {}
            : { structuredDevice: this.structuredDeviceOption })
        },
        source: "session",
        registration: {
          sessionId: request.sessionId,
          attemptId: request.attemptId,
          testsPath: request.testsPath
        },
        retry: 0,
        quarantine: "skip",
        logRegistration: false,
        trigger: "session"
      },
      { log: this.logLine, env: this.env }
    );
    return {
      report: result.report,
      manifestPath: result.manifestPath,
      runId: result.runId
    };
  }

  private readTraceSteps(traceId: string): ExecutionEvidenceStepSummary[] | null {
    if (this.readTraceStepsOption !== null) return this.readTraceStepsOption(traceId);
    if (this.runtime === null) return null;
    return readSafeTraceSteps(this.runtime.traceDir(traceId));
  }

  private async writeEvidenceInterventions(
    traceId: string | null,
    interventions: readonly SessionIntervention[]
  ): Promise<void> {
    if (traceId === null || this.runtime === null || interventions.length === 0) return;
    const file = path.join(this.runtime.traceDir(traceId), "execution-evidence.json");
    try {
      if (!fs.existsSync(file)) return;
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
      const record = asRecord(raw);
      if (record === null) return;
      const session = asRecord(record.session);
      if (session === null) return;
      writeFileAtomic(
        file,
        `${JSON.stringify(
          { ...record, session: { ...session, interventions: [...interventions] } },
          null,
          2
        )}\n`
      );
    } catch (error) {
      logWarn(`Guided Session 写入证据干预失败：${traceId} · ${errorMessage(error)}`);
    }
  }

  private async attemptInterventions(
    sessionId: string,
    attemptId: string
  ): Promise<SessionIntervention[]> {
    const snapshot = await this.store.readSnapshot(sessionId);
    return interventionsForAttempt(snapshot, attemptId);
  }

  private async runAttempt(input: {
    session: TestSession;
    plan: TestPlan;
    attemptId: string;
    kind: SessionAttemptKind;
    engine: SessionRunEngine;
    compiled: CompiledPlan;
    testsPath: string;
    secrets: SecretEntry[];
    resetPolicy: ResetPolicy | null;
    lockedAppPackage: string | null;
    config: SessionConfig;
    strictSoftAssertions: boolean;
    acceptedWarnings: string[];
    state: ActiveRun;
  }): Promise<void> {
    const secretValues = input.secrets
      .map((entry) => entry.value)
      .filter((value) => value !== "");
    const startedAt = this.nowIso();
    const steps = new Map<number, SessionStepResult>();
    const planStepIdByIndex =
      input.compiled.engine === "native"
        ? invertStepIndex(input.compiled.stepIndexById)
        : {};
    const planStepById = new Map(input.plan.steps.map((step) => [step.id, step]));
    let traceId: string | null = null;
    let observedTraceStatus = new Map<number, string>();

    const observeStop = async (): Promise<void> => {
      if (input.state.abort) {
        input.state.stopObserved = true;
        return;
      }
      const current = await this.store.get(input.session.id);
      if (current?.stopRequested === true) {
        input.state.abort = true;
        input.state.stopObserved = true;
      }
    };

    const recordStep = (
      index: number,
      status: unknown,
      mappedStepId?: string
    ): string => {
      const planStepId = mappedStepId ?? planStepIdByIndex[index];
      const stepId = planStepId ?? `trace-step-${String(index)}`;
      const planStep = planStepId === undefined ? undefined : planStepById.get(planStepId);
      steps.set(index, {
        stepId,
        index,
        status: mapStepStatus(status),
        ...(planStep?.kind === "assert" ? { severity: planStep.severity } : {})
      });
      return stepId;
    };

    const onCaseEvent: NonNullable<SuiteRunOptions["onCaseEvent"]> = async (event) => {
      await observeStop();
      if (event.traceId !== null) traceId = event.traceId;
      await this.store.appendEvent(input.session.id, {
        type: event.phase === "start" ? "case.start" : "case.finish",
        attemptId: input.attemptId,
        payload: redactValue(
          {
            caseId: event.caseId,
            traceId: event.traceId,
            status: event.status,
            error: event.error ?? null,
            index: event.index,
            total: event.total
          },
          secretValues
        )
      });
    };

    const onStepEvent: NonNullable<SuiteRunOptions["onStepEvent"]> = async (event) => {
      traceId = event.traceId;
      const eventStepId =
        event.phase === "finish"
          ? recordStep(event.stepIndex, event.status)
          : planStepIdByIndex[event.stepIndex];
      await this.store.appendEvent(input.session.id, {
        type: event.phase === "start" ? "step.start" : "step.finish",
        attemptId: input.attemptId,
        payload: redactValue(
          {
            caseId: event.caseId,
            traceId: event.traceId,
            phase: event.phase,
            stepIndex: event.stepIndex,
            action: event.action,
            status: event.status ?? null,
            screenshotPath: event.screenshotPath ?? null,
            axSummary: event.axSummary ?? null,
            axPath: event.axPath ?? null,
            stepId: eventStepId ?? null,
            realtime: true
          },
          secretValues
        )
      });
    };

    const onTracePoll: NonNullable<SuiteRunOptions["onTracePoll"]> = async (event) => {
      await observeStop();
      traceId = event.traceId;
      if (input.session.platform !== "ios") return;
      const observed = this.readTraceSteps(event.traceId);
      if (observed === null) return;
      for (const step of observed) {
        const previous = observedTraceStatus.get(step.index);
        if (previous === step.status) continue;
        observedTraceStatus = new Map(observedTraceStatus).set(step.index, step.status);
        recordStep(step.index, step.status);
        await this.store.appendEvent(input.session.id, {
          type: "step.observed",
          attemptId: input.attemptId,
          payload: redactValue(
            {
              traceId: event.traceId,
              stepIndex: step.index,
              action: step.action,
              status: step.status,
              realtime: false,
              source: "trace-poll"
            },
            secretValues
          )
        });
      }
    };

    try {
      await observeStop();
      const runValue = await this.runTests({
        sessionId: input.session.id,
        attemptId: input.attemptId,
        plan: input.plan,
        planRevision: input.plan.revision,
        planStepIdByIndex,
        engine: input.engine,
        platform: input.session.platform,
        deviceSerial: input.session.deviceSerial,
        testsPath: input.testsPath,
        secrets: input.secrets,
        resetPolicy: input.resetPolicy,
        strictSoftAssertions: input.strictSoftAssertions,
        lockedAppPackage: input.lockedAppPackage,
        model: input.config.model,
        acceptedWarnings: input.acceptedWarnings,
        onCaseEvent,
        onStepEvent,
        onTracePoll,
        shouldAbort: () => {
          if (input.state.abort) input.state.stopObserved = true;
          return input.state.abort;
        }
      });
      const outcome = isRunOutcome(runValue)
        ? runValue
        : { report: runValue as SuiteRunReport };
      const report = outcome.report;
      const caseResult = Array.isArray(report.cases) ? report.cases[0] : undefined;

      let finalTrace: ExecutionEvidenceStepSummary[] | null = null;
      if (traceId !== null) {
        try {
          finalTrace = this.readTraceSteps(traceId);
        } catch (error) {
          logWarn(`Guided Session 读取 trace 步骤失败：${errorMessage(error)}`);
        }
      }
      if (finalTrace !== null) {
        if (input.engine === "proxy" || steps.size === 0) {
          for (const step of finalTrace) {
            recordStep(step.index, step.status);
          }
        }
      }

      const latest = await this.store.get(input.session.id);
      const stopRequested =
        input.state.abort || latest?.stopRequested === true;
      const stopObserved = input.state.stopObserved;
      const mapping = mapRunOutcome(
        report,
        caseResult,
        input.engine,
        stopRequested,
        stopObserved
      );
      const failure =
        caseResult?.failure === null || caseResult?.failure === undefined
          ? null
          : redactFailure(caseResult.failure, secretValues);
      const logs = [
        caseResult?.evidence?.notesDir ?? null,
        caseResult?.evidence?.stderrLog ?? null,
        caseResult?.evidence?.stdoutLog ?? null
      ].filter((entry): entry is string => entry !== null);
      const unresolvedAssertions =
        caseResult?.testSummary?.adherence?.unresolved ?? 0;
      const reason =
        mapping.reason === undefined ? undefined : redactSecrets(mapping.reason, secretValues);
      const attemptTraceId = caseResult?.traceId ?? traceId;
      await this.store.appendEvent(input.session.id, {
        type: "attempt.result",
        attemptId: input.attemptId,
        payload: redactValue(
          {
            status: mapping.status,
            verdict: mapping.verdict,
            assertionFailures: mapping.assertionFailures,
            reason: reason ?? null,
            unverifiedCause: mapping.unverifiedCause ?? null,
            traceId: attemptTraceId,
            failure,
            manifestPath: outcome.manifestPath ?? null,
            runId: outcome.runId ?? null,
            engine: input.engine,
            stopRequested,
            stopObserved,
            realtime: false,
            traceSteps: finalTrace ?? [],
            logs,
            unresolvedAssertions
          },
          secretValues
        )
      });
      await this.recordAttempt({
        attemptId: input.attemptId,
        sessionId: input.session.id,
        planId: input.plan.id,
        planRevision: input.plan.revision,
        kind: input.kind,
        status: mapping.status,
        verdict: mapping.verdict,
        assertionFailures: mapping.assertionFailures,
        startedAt,
        finishedAt: this.nowIso(),
        steps: [...steps.values()].sort((left, right) => left.index - right.index),
        interventions: await this.attemptInterventions(input.session.id, input.attemptId),
        ...(mapping.unverifiedCause === undefined
          ? {}
          : { unverifiedCause: mapping.unverifiedCause }),
        ...(reason === undefined ? {} : { reason }),
        traceId: attemptTraceId
      }, { failOnSoftAssertions: input.strictSoftAssertions });
      await this.writeEvidenceInterventions(
        attemptTraceId,
        interventionsForAttempt(
          await this.store.readSnapshot(input.session.id),
          input.attemptId
        )
      );
    } catch (error) {
      const reason = redactSecrets(errorMessage(error), secretValues);
      const attemptInterventions = await this.attemptInterventions(
        input.session.id,
        input.attemptId
      );
      await this.store.appendEvent(input.session.id, {
        type: "attempt.result",
        attemptId: input.attemptId,
        payload: {
          status: "error",
          verdict: "unverified",
          assertionFailures: { hard: 0, soft: 0 },
          reason,
          traceId,
          failure: null,
          engine: input.engine,
          stopRequested: input.state.abort,
          stopObserved: input.state.stopObserved,
          realtime: false,
          traceSteps: []
        }
      });
      await this.recordAttempt({
        attemptId: input.attemptId,
        sessionId: input.session.id,
        planId: input.plan.id,
        planRevision: input.plan.revision,
        kind: input.kind,
        status: "error",
        verdict: "unverified",
        assertionFailures: { hard: 0, soft: 0 },
        startedAt,
        finishedAt: this.nowIso(),
        steps: [...steps.values()].sort((left, right) => left.index - right.index),
        interventions: attemptInterventions,
        reason,
        ...(input.engine === "native"
          ? { unverifiedCause: "native-execution-error" as const }
          : {}),
        traceId
      });
      await this.writeEvidenceInterventions(traceId, attemptInterventions);
    }
  }

  private async recordAttempt(
    attempt: SessionAttempt,
    options: { failOnSoftAssertions?: boolean } = {}
  ): Promise<void> {
    try {
      await this.store.recordAttempt(attempt, options);
    } catch (error) {
      logWarn(
        `Guided Session attempt 写入失败：${attempt.sessionId}/${attempt.attemptId} · ${errorMessage(error)}`
      );
      try {
        await this.store.markRunFailed(attempt.sessionId, {
          attemptId: attempt.attemptId,
          reason: `record-attempt-failed: ${errorMessage(error)}`
        });
      } catch (markError) {
        logWarn(
          `Guided Session 失败会话收尾失败：${attempt.sessionId}/${attempt.attemptId} · ${errorMessage(markError)}`
        );
      }
    }
  }
}

const sessionServices = new WeakMap<Runtime, SessionService>();

export function getSessionService(runtime: Runtime): SessionService {
  const existing = sessionServices.get(runtime);
  if (existing !== undefined) return existing;
  const service = new SessionService(runtime.project.rootDir, { runtime });
  sessionServices.set(runtime, service);
  return service;
}
