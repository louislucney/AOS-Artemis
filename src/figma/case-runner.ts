import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

import {
  API_ERRORS_ARTIFACT,
  matchApiErrors,
  type ApiErrorObservation,
  type loadApiErrorCatalog
} from "../artemis/api-errors.js";
import {
  classifyFailure,
  scriptProvenanceSignal,
  type FailureClassification
} from "../artemis/failure-taxonomy.js";
import { computeAndroidScriptAdherence } from "../artemis/android-adherence.js";
import {
  blockedPageAutoRecoverEnabled,
  blockedPageAutoRecoverMax,
  blockedPageForegroundStallThreshold,
  blockedPageProbeEnabled,
  blockedPageProbeIntervalMs,
  blockedPageStallThreshold,
  createAndroidBlockedPageProbe,
  recordBlockedPageObservation,
  type BlockedPageObservation,
  type BlockedPageProbe,
  type BlockedPageRecovery
} from "./blocked-page.js";
import {
  resultPayload,
  taskStatusOf,
  traceIdOf,
  type TaskScriptAdherenceSummary,
  type TaskStatus
} from "../artemis/task-result.js";
import { crashesForTrace } from "../crash/query.js";
import { TERMINAL_TASK_STATUSES } from "../db/types.js";
import type { IosDevice } from "../device/ios-actions.js";
import { createAdbAndroidDevice } from "../device/android-actions.js";
import type { StructuredDevice } from "../structured/device.js";
import { classifyIosSerial } from "../device/ios.js";
import type { IosLogWindowRequest } from "../device/ios-log.js";
import { isIosTraceDir } from "../ios/trace-store.js";
import {
  runStructuredCase,
  type StructuredIosRunResult,
  type StructuredStepEvent
} from "../ios/structured-runner.js";
import { loadWebSecrets, resolvePlaceholders, type SecretEntry } from "../web/llm/secrets.js";
import { allocateSequencedSecrets } from "../tasks/secret-sequence.js";
import { collectEvidenceScreenshots } from "./evidence-files.js";
import { collectEvidenceAx } from "./evidence-ax.js";
import { DataLeaseError, DataLeaseRegistry, type DataResource } from "./data-lease.js";
import { readAndroidTraceObservations } from "../artemis/android-trace.js";
import type { LogcatWindowResult } from "../device/logcat.js";
import type { AppResetOutcome } from "../device/reset.js";
import type { ResetPolicy } from "../device/reset-policy.js";
import type { Runtime } from "../runtime.js";
import { log, logWarn } from "../log.js";
import { errorMessage, writeFileAtomic } from "../util.js";
import { redactSecretValues } from "../redaction.js";
import type { GeneratedCase } from "./design-store.js";
import {
  buildExecutionPlan,
  type ExecutionEngine,
  type ExecutionPlanView,
  type ExecutionPlatform
} from "./execution-plan.js";
import type {
  SuiteCaseResult,
  SuiteExecutionVerdict,
  SuiteResetFn,
  SuiteSessionContext,
  SuiteStepEvent
} from "./suite-runner.js";
import {
  readSafeTraceSteps,
  type ExecutionEvidenceStepSummary
} from "./execution-evidence.js";

/** Artemis 子进程异常退出时可能只把错误写到 stderr，status.json 仍保持 running；
 * 套件轮询必须把这个终态信号当成 failed，否则会白等完整超时。 */
export function traceTerminalError(traceDir: string): string | null {
  for (const name of ["stderr.log", "stdout.log"]) {
    try {
      const filePath = path.join(traceDir, name);
      const stat = fs.statSync(filePath);
      if (stat.size === 0) continue;
      const start = Math.max(0, stat.size - 8192);
      const fd = fs.openSync(filePath, "r");
      try {
        const buffer = Buffer.alloc(stat.size - start);
        fs.readSync(fd, buffer, 0, buffer.length, start);
        const text = buffer.toString("utf-8");
        const critical = /CRITICAL ERROR during task execution:\s*([^\r\n]+)/i.exec(text);
        if (critical) return `Artemis 执行失败：${critical[1].trim()}`;
        const llm = /((?:LLMExhaustedError|openai\.APIConnectionError):[^\r\n]+)/i.exec(text);
        if (llm) return `Artemis 执行失败：${llm[1].trim()}`;
        const retries = (text.match(/Retrying request to \/chat\/completions/g) ?? []).length;
        if (retries >= 3) {
          return "Artemis LLM 请求持续重试：检查中心代理地址与 NO_PROXY（公司代理不能代理 192.168.x）";
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      /* trace 尚未落盘或不可读：继续轮询 */
    }
  }
  return null;
}

/** 套件执行核心（DESIGN §13.85）：一例 = 一次深调用——reset → 提交 → 轮询 →
 * api-errors 采集与产物 → 结果组装。编排（加载/筛选/聚合/对账摄取）留在 suite-runner。 */

export type ApiCatalog = ReturnType<typeof loadApiErrorCatalog> | null;

/** iOS 执行器的确定性断言块只对 AOS iOS 执行器有意义；Android/ARTEMIS 提交前剔除，避免噪声。 */
export function stripIosExpectation(taskDesc: string): string {
  return taskDesc
    .split("\n")
    .filter((line) => !line.includes("【AOS-EXPECT】"))
    .join("\n");
}

/** AOS iOS 执行器（模拟器/真机）保留确定性断言块；Android/ARTEMIS 提交前剔除。 */
export function taskDescForTarget(taskDesc: string, deviceSerial: string | null): string {
  const iosTarget = deviceSerial !== null && classifyIosSerial(deviceSerial) !== null;
  return iosTarget ? taskDesc : stripIosExpectation(taskDesc);
}

function isTerminal(status: string | null | undefined): boolean {
  return (
    typeof status === "string" &&
    (TERMINAL_TASK_STATUSES as readonly string[]).includes(status)
  );
}

function resetFailure(error: unknown, serial: string | null): AppResetOutcome {
  const ios = serial !== null && classifyIosSerial(serial) !== null;
  return {
    ok: false,
    reason: ios ? "launch-failed" : "force-stop-failed",
    message: errorMessage(error),
    serial,
    adb: { path: null, source: "missing" },
    commands: [],
    supported: false,
    degraded: false
  };
}

function emptyEvidence(): SuiteCaseResult["evidence"] {
  return { notesDir: null, stderrLog: null, stdoutLog: null };
}

const SECRET_PLACEHOLDER = /<secret:([^>]+)>/g;

/** 返回仍未解析的 `<secret:alias>` 别名（去重）。 */
function unresolvedSecretAliases(text: string): string[] {
  const aliases = new Set<string>();
  for (const match of text.matchAll(SECRET_PLACEHOLDER)) {
    const alias = (match[1] ?? "").trim();
    if (alias !== "") aliases.add(alias);
  }
  return [...aliases];
}

/** 自动把任务级测试资料带进执行 taskDesc：用例不需要预先写占位符。
 * 已显式引用过的 alias 不重复追加；台账仍保存模板，只有执行 prompt 会拿到解析后的值。 */
export function secretContextBlock(taskDesc: string, secrets: SecretEntry[]): string {
  if (secrets.length === 0) return "";
  const mentioned = new Set(unresolvedSecretAliases(taskDesc).map((alias) => alias.toLowerCase()));
  const lines: string[] = [];
  for (const entry of secrets) {
    const alias = entry.alias.trim();
    if (alias === "" || mentioned.has(alias.toLowerCase())) continue;
    const label = entry.label?.trim() || alias;
    const screen = entry.screen?.trim();
    lines.push(
      `- ${label}（${alias}${screen === undefined ? "" : `；screen: ${screen}`}）：<secret:${alias}>`
    );
  }
  if (lines.length === 0) return "";
  return `\n\n【任务测试资料】（已由任务下发，填写对应字段时直接使用，不要编造）\n${lines.join("\n")}`;
}

function missingSecretsOutcome(
  testCase: GeneratedCase,
  context: CaseRunContext,
  reset: AppResetOutcome | null,
  aliases: string[]
): CaseRunOutcome {
  return {
    submitted: false,
    submitError: null,
    terminal: true,
    result: {
      caseId: testCase.id,
      name: testCase.name,
      status: "failed",
      ...(context.quarantined ? { quarantined: true } : {}),
      traceId: null,
      engine: "proxy",
      executionVerdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      error: `测试资料缺少字段：${aliases.join("、")}`,
      testSummary: null,
      scriptProvenance: testCase.scriptProvenance,
      failure: {
        domain: "data-environment",
        confidence: "high",
        reason: "测试资料占位符无法解析（缺少 alias 或资料未标记 secret）",
        evidence: aliases.map((alias) => `secret:${alias}`)
      },
      apiErrors: [],
      apiErrorsDegraded: null,
      evidence: emptyEvidence(),
      reset
    }
  };
}

export interface CaseRunContext {
  runtime: Runtime;
  model: string | null;
  deviceSerial: string | null;
  lockedAppPackage: string | null;
  /** 可选 APK/IPA 路径或 URL；透传 mobile_run_task.app_path（由 Artemis 安装）。 */
  appPath?: string | null;
  /** 任务选择的 secret 测试资料（alias→value）；缺省由本地 secret materials 兜底（旧行为）。 */
  secrets?: SecretEntry[];
  /** 回归任务 id；用于失败证据上传，手动 suite run 可为空。 */
  regressionTaskId?: string | null;
  /** 任务级复位策略；缺省按项目 env / RESET_URL 推导。 */
  resetPolicy?: ResetPolicy | null;
  /** 连续旅程续跑（stay/deep-link/walk）时跳过本用例前的复位。 */
  skipReset?: boolean;
  quarantined: boolean;
  failOnApiErrors: boolean;
  apiCatalog: ApiCatalog;
  resetFn: SuiteResetFn;
  iosDeviceWda: IosDevice | null;
  /** 测试注入：Android 原生结构化 runner 的设备适配器。 */
  androidDevice?: StructuredDevice | null;
  /** 测试注入：native iOS/Android 共用的结构化设备边界。 */
  structuredDevice?: StructuredDevice | null;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  pollIntervalMs: number;
  pollTimeoutMs: number;
  /** 停止请求：轮询期间检查，命中即停止等待并尝试终止 Artemis 子进程。 */
  shouldAbort?: () => boolean;
  /** 只读步骤事件（native structured）；回调异常只记观察降级。 */
  onStepEvent?: (event: SuiteStepEvent) => void | Promise<void>;
  /** proxy/iOS LLM 轮询快照；回调异常只记日志。 */
  onTracePoll?: (event: { traceId: string; status: string | null }) => void | Promise<void>;
  /** 只读阻塞页探针（Android proxy 轮询）；缺省按项目规则创建，`null` 显式关闭。 */
  blockedPageProbe?: BlockedPageProbe | null;
  /** Session 证据上下文（截图/AX/stepId/planRevision）。 */
  session?: SuiteSessionContext;
  collectLogcat: (request: {
    serial: string | null;
    windowStartMs: number;
    windowEndMs: number | null;
  }) => Promise<LogcatWindowResult>;
  collectIosLogs: (request: IosLogWindowRequest) => Promise<LogcatWindowResult>;
  scanTraceCrashes?: (input: { traceId: string; caseId: string }) => Promise<void>;
}

async function scanCaseCrashes(
  context: CaseRunContext,
  traceId: string,
  caseId: string
): Promise<void> {
  try {
    if (context.scanTraceCrashes !== undefined) {
      await context.scanTraceCrashes({ traceId, caseId });
    } else if (typeof context.runtime.scanTraceForCrashes === "function") {
      await context.runtime.scanTraceForCrashes({ traceId, force: true });
    }
  } catch (error) {
    logWarn(`按用例 Crash 扫描失败（${caseId} / ${traceId}）: ${errorMessage(error)}`);
  }
}

export interface CaseRunOutcome {
  result: SuiteCaseResult;
  submitted: boolean;
  /** 提交失败消息（调用方取首个作为报告 error）。 */
  submitError: string | null;
  terminal: boolean;
}

/** 取消/中断时把仍为 running 的 trace 落成终态，避免中心/报告里留下“永远运行中”的证据。 */
function markTraceCancelled(traceDir: string, traceId: string, message: string): void {
  const statusFile = path.join(traceDir, "status.json");
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    /* trace 可能已被执行机清理；仍尝试写终态 */
  }
  try {
    writeFileAtomic(
      statusFile,
      `${JSON.stringify(
        {
          ...payload,
          trace_id: traceId,
          status: "cancelled",
          error: message,
          message: "任务已取消",
          end_time: Date.now() / 1000
        },
        null,
        2
      )}\n`
    );
  } catch (error) {
    logWarn(`写入取消 trace 终态失败：${traceId} · ${errorMessage(error)}`);
  }
}

const EXECUTION_EVIDENCE_FILE = "execution-evidence.json";

interface ExecutionEvidenceInput {
  traceDir: string;
  traceId: string;
  taskId: string | null;
  caseId: string;
  caseName: string;
  platform: "ios" | "android";
  engine: ExecutionEngine;
  status: SuiteCaseResult["status"];
  testSummary: SuiteCaseResult["testSummary"];
  failure: FailureClassification | null;
  reset: AppResetOutcome | null;
  aliases: string[];
  /** 结构化执行器的安全步骤摘要；LLM/proxy 目前没有同构步骤，明确写 null。 */
  steps: ExecutionEvidenceStepSummary[] | null;
  plan: ExecutionPlanView;
  executionVerdict?: SuiteExecutionVerdict;
  assertionFailures?: { hard: number; soft: number };
  observationErrors?: string[];
  session?: SuiteSessionContext | null;
  /** 只读阻塞页观察（Android proxy 轮询）；无观察时缺省。 */
  blockedPages?: BlockedPageObservation[];
}

/** Android proxy 的 data_engine.db 有完整 ui_tree 时，把最后失败屏落成同构 AX。 */
async function writeAndroidProxyAxFinal(
  context: CaseRunContext,
  traceDir: string,
  traceId: string
): Promise<boolean> {
  const dbPath = path.join(path.dirname(traceDir), "data_engine.db");
  const observations = await readAndroidTraceObservations(dbPath, traceId).catch(() => null);
  if (observations === null) return false;
  const last = [...observations.steps].reverse().find((step) => (step.postTree?.length ?? 0) > 0);
  if (last?.postTree === undefined) return false;
  const secretValues = (context.secrets ?? []).map((entry) => entry.value);
  const nodes = last.postTree.slice(0, 500).map((node) => ({
    type: node.type,
    id: redactSecretValues(node.id, secretValues),
    label: redactSecretValues(node.label, secretValues),
    value: redactSecretValues(node.value, secretValues),
    rect: node.rect
  }));
  writeFileAtomic(
    path.join(traceDir, "ax-final.json"),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        traceId,
        platform: "android",
        source: "data_engine.db:ui_tree",
        step: last.stepNumber,
        nodes
      },
      null,
      2
    )}\n`
  );
  return true;
}

function failedStepOf(run: StructuredIosRunResult): StructuredIosRunResult["steps"][number] | null {
  return (
    run.steps.find((step) => step.status === "failed" || step.status === "error") ??
    run.steps[run.steps.length - 1] ??
    null
  );
}

function runtimeEnv(runtime: Runtime): NodeJS.ProcessEnv {
  return typeof runtime.iosEnvironment === "function" ? runtime.iosEnvironment() : process.env;
}

interface NativeStepArtifact {
  screenshot?: string;
  axSummary?: string;
  axPath?: string;
}

function axSummaryOf(nodes: ReadonlyArray<{ label: string; value: string }>): string {
  const texts: string[] = [];
  for (const node of nodes.slice(0, 80)) {
    for (const raw of [node.label, node.value]) {
      const text = raw.trim();
      if (text !== "" && !texts.includes(text)) texts.push(text);
      if (texts.length >= 20) break;
    }
    if (texts.length >= 20) break;
  }
  return texts.join(" | ").slice(0, 500);
}

/** Session 步骤证据：截图写 trace/session-steps，AX 只写脱敏摘要。失败只记观察降级。 */
async function captureNativeStepArtifact(input: {
  device: StructuredDevice;
  traceDir: string;
  traceId: string;
  stepIndex: number;
  secrets: readonly SecretEntry[];
}): Promise<{ artifact: NativeStepArtifact; errors: string[] }> {
  const artifact: NativeStepArtifact = {};
  const errors: string[] = [];
  const dir = path.join(input.traceDir, "session-steps");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    return { artifact, errors: [`step ${input.stepIndex}: screenshot-dir-failed: ${errorMessage(error)}`] };
  }
  try {
    const screenshot = await input.device.screenshot();
    if (screenshot.length === 0) {
      errors.push(`step ${input.stepIndex}: screenshot-empty`);
    } else {
      const relative = path.posix.join("session-steps", `step-${input.stepIndex}.png`);
      fs.writeFileSync(path.join(input.traceDir, relative), screenshot);
      artifact.screenshot = relative;
    }
  } catch (error) {
    errors.push(`step ${input.stepIndex}: screenshot-failed: ${errorMessage(error)}`);
  }
  try {
    const nodes = await input.device.nodes();
    const secretValues = input.secrets.map((entry) => entry.value);
    const safeNodes = nodes.slice(0, 500).map((node) => ({
      type: node.type,
      id: redactSecretValues(node.id, secretValues),
      label: redactSecretValues(node.label, secretValues),
      value: redactSecretValues(node.value, secretValues),
      rect: node.rect
    }));
    artifact.axSummary = axSummaryOf(safeNodes);
    const relative = path.posix.join("session-steps", `step-${input.stepIndex}-ax.json`);
    writeFileAtomic(
      path.join(input.traceDir, relative),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          traceId: input.traceId,
          step: input.stepIndex,
          nodes: safeNodes
        },
        null,
        2
      )}\n`
    );
    artifact.axPath = relative;
  } catch (error) {
    errors.push(`step ${input.stepIndex}: ax-failed: ${errorMessage(error)}`);
  }
  return { artifact, errors };
}

/** 跨端可比的安全证据：只写标识/状态/计数/别名，不写 taskDesc、输入值或 secret。
 * 目标引擎（iOS/Android）都能产出同名文件，供中心证据页和 parity 读取。 */
function writeExecutionEvidence(input: ExecutionEvidenceInput): void {
  const summary = input.testSummary;
  const session = input.session ?? null;
  const steps =
    input.steps === null
      ? null
      : input.steps.map((step) => {
          if (session === null) return step;
          const stepId = session.planStepIdByIndex[step.index];
          return {
            ...step,
            ...(stepId === undefined ? {} : { stepId }),
            planRevision: session.planRevision
          };
        });
  try {
    writeFileAtomic(
      path.join(input.traceDir, EXECUTION_EVIDENCE_FILE),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          recordedAt: new Date().toISOString(),
          traceId: input.traceId,
          taskId: input.taskId,
          caseId: input.caseId,
          caseName: input.caseName,
          platform: input.platform,
          engine: input.engine,
          status: input.status,
          ...(input.executionVerdict === undefined
            ? {}
            : { executionVerdict: input.executionVerdict }),
          ...(input.assertionFailures === undefined
            ? {}
            : { assertionFailures: input.assertionFailures }),
          failure: input.failure === null ? null : {
            domain: input.failure.domain,
            confidence: input.failure.confidence
          },
          reset: input.reset === null ? null : {
            ok: input.reset.ok,
            reason: input.reset.reason ?? null,
            mode: input.reset.mode ?? null,
            capability: input.reset.capability ?? null,
            supported: input.reset.supported ?? null,
            degraded: input.reset.degraded ?? null
          },
          ...(session === null
            ? {}
            : {
                session: {
                  sessionId: session.sessionId,
                  attemptId: session.attemptId,
                  planId: session.planId
                }
              }),
          ...(input.observationErrors !== undefined && input.observationErrors.length > 0
            ? { observationErrors: input.observationErrors }
            : {}),
          ...(input.blockedPages !== undefined && input.blockedPages.length > 0
            ? {
                blockedPages: input.blockedPages.map((entry) => ({
                  ruleId: entry.ruleId,
                  kind: entry.kind,
                  count: entry.count,
                  firstSeenMs: entry.firstSeenMs,
                  lastSeenMs: entry.lastSeenMs
                }))
              }
            : {}),
          data: { aliases: input.aliases },
          plan: input.plan,
          stepsAvailable: steps !== null,
          stepCount: steps === null ? null : steps.length,
          steps,
          outcome: summary === null ? null : {
            taskStatus: summary.taskStatus,
            passed: summary.passed,
            failed: summary.failed,
            inconclusive: summary.inconclusive,
            unchecked: summary.unchecked,
            synthesized: summary.synthesized
          }
        },
        null,
        2
      )}\n`
    );
  } catch (error) {
    logWarn(`写入跨端证据失败：trace=${input.traceId} · ${errorMessage(error)}`);
  }
}

async function uploadCaseEvidence(
  context: CaseRunContext,
  caseId: string,
  traceId: string,
  full: boolean
): Promise<void> {
  const taskId = context.regressionTaskId ?? null;
  const upload = context.runtime.store?.uploadTaskEvidence;
  if (taskId === null || upload === undefined) return;
  const files: Array<{ name: string; contentBase64: string }> = [];
  const names = full
    ? [
        EXECUTION_EVIDENCE_FILE,
        "ax-final.json",
        "status.json",
        "stderr.log",
        "stdout.log",
        "native-ios.json",
        "native-android.json"
      ]
    : [EXECUTION_EVIDENCE_FILE];
  for (const name of names) {
    try {
      const buffer = fs.readFileSync(path.join(context.runtime.traceDir(traceId), name));
      if (buffer.length <= 256 * 1024) {
        files.push({ name, contentBase64: buffer.toString("base64") });
      } else {
        logWarn(`证据文件超过 256KB，已跳过：trace=${traceId} · ${name}`);
      }
    } catch {
      /* 缺文件不阻断 */
    }
  }
  if (full) {
    const env = runtimeEnv(context.runtime);
    const traceDir = context.runtime.traceDir(traceId);
    files.push(...collectEvidenceScreenshots(traceDir, env));
    const ax = collectEvidenceAx(traceDir, context.secrets ?? [], env);
    if (ax !== null) {
      files.push({
        name: "evidence-ax.json",
        contentBase64: Buffer.from(ax, "utf8").toString("base64")
      });
    }
  }
  if (files.length === 0) return;
  try {
    const result = await upload.call(context.runtime.store, {
      rootPath: context.runtime.project.rootDir,
      taskId,
      caseId,
      traceId,
      files
    });
    if ((result?.skipped?.length ?? 0) > 0) {
      logWarn(`证据包超预算，已跳过：trace=${traceId} · ${result?.skipped?.join(",")}`);
    }
  } catch (error) {
    const message = errorMessage(error);
    logWarn(`证据上传失败：trace=${traceId} · ${message}`);
    try {
      if (typeof context.runtime.store.recordAudit === "function") {
        void context.runtime.store
          .recordAudit(context.runtime.project.rootDir, {
            domain: "evidence",
            action: "upload-failed",
            result: "failed",
            summary: `证据上传失败：trace=${traceId} · ${message}`.slice(0, 300),
            refs: { taskId, traceId, caseId },
            channel: "runner"
          })
          .catch(() => undefined);
      }
    } catch {
      /* 审计写入失败不阻断用例结果 */
    }
  }
}

function nativeFailure(
  result: StructuredIosRunResult,
  platform: "ios" | "android"
): FailureClassification {
  const label = platform === "ios" ? "iOS" : "Android";
  const error = result.error ?? `native-${platform}-failed`;
  if (result.status === "unverified") {
    return {
      domain: "environment",
      confidence: "medium",
      reason: `${label} 最低校验不可用，结果未验证：${error}`,
      evidence: [error]
    };
  }
  if (
    result.status === "error" &&
    /(idb|adb|appium|wda|device|timeout|socket|connect|simulator|offline|unauthorized)/i.test(
      error
    )
  ) {
    return {
      domain: "environment",
      confidence: "high",
      reason: `${label} 原生执行环境失败：${error}`,
      evidence: [error]
    };
  }
  if (
    /(target-not-found|target-ambiguous|unsupported-action|unsupported-secret-ref|input-unsupported)/.test(
      error
    )
  ) {
    return {
      domain: "case-defect",
      confidence: "medium",
      reason: `结构化动作无法执行：${error}`,
      evidence: [error]
    };
  }
  if (/(?:^|:\s)(loading-state|foreground-lost):/.test(error)) {
    // 无 expect 步骤的最低断言命中：页面停在加载态或前台已离开被测应用，
    // 属于阻塞/环境信号，不按行为缺陷计。
    return {
      domain: "environment",
      confidence: "medium",
      reason: `原生步骤检出阻塞态：${error}`,
      evidence: [error]
    };
  }
  return {
    domain: "behavior-or-design",
    confidence: "high",
    reason: `原生断言未通过：${error}`,
    evidence: [error]
  };
}

function nativeSubmitError(
  testCase: GeneratedCase,
  context: CaseRunContext,
  message: string,
  reset: AppResetOutcome | null,
  engine: "native-ios" | "native-android" = "native-ios"
): CaseRunOutcome {
  void context.runtime.recordTaskSubmission({
    traceId: null,
    model: context.model,
    status: "failed",
    taskDesc: testCase.taskDesc,
    caseId: testCase.id,
    lockedAppPackage: context.lockedAppPackage
  });
  return {
    submitted: false,
    submitError: message,
    terminal: false,
    result: {
      caseId: testCase.id,
      name: testCase.name,
      status: "submit-error",
      ...(context.quarantined ? { quarantined: true } : {}),
      traceId: null,
      engine,
      executionVerdict: "unverified",
      executionError: { signal: "native-execution-error" },
      assertionFailures: { hard: 0, soft: 0 },
      error: message,
      testSummary: null,
      scriptProvenance: testCase.scriptProvenance,
      failure: classifyFailure({
        submitError: message,
        reset,
        preconditions: testCase.preconditions
      }),
      apiErrors: [],
      apiErrorsDegraded: null,
      evidence: emptyEvidence(),
      reset
    }
  };
}

async function executeNativeCase(
  testCase: GeneratedCase,
  context: CaseRunContext,
  reset: AppResetOutcome | null,
  platform: "ios" | "android"
): Promise<CaseRunOutcome> {
  const engine = platform === "ios" ? "native-ios" : "native-android";
  const serial = context.deviceSerial;
  if (serial === null) {
    return nativeSubmitError(testCase, context, `${engine} 缺少 device_serial`, reset, engine);
  }
  let device: StructuredDevice | null;
  if (context.structuredDevice !== null && context.structuredDevice !== undefined) {
    device = context.structuredDevice;
  } else if (platform === "ios") {
    device = context.iosDeviceWda;
    if (device === null) {
      try {
        device = await context.runtime.iosDevice(serial);
      } catch (error) {
        return nativeSubmitError(
          testCase,
          context,
          `${engine} 设备解析失败：${errorMessage(error)}`,
          reset,
          engine
        );
      }
    }
  } else {
    device = context.androidDevice ?? null;
    if (device === null) {
      try {
        device = createAdbAndroidDevice(serial);
      } catch (error) {
        return nativeSubmitError(
          testCase,
          context,
          `${engine} 设备解析失败：${errorMessage(error)}`,
          reset,
          engine
        );
      }
    }
  }
  if (device === null) {
    return nativeSubmitError(testCase, context, `${engine} 设备不可用：${serial}`, reset, engine);
  }

  const traceId = randomUUID();
  const traceDir = context.runtime.traceDir(traceId);
  fs.mkdirSync(traceDir, { recursive: true });
  const startedAt = context.now();
  const secrets = context.secrets ?? await loadWebSecrets({
    store: context.runtime.store,
    rootPath: context.runtime.project.rootDir,
    env: process.env
  }).catch(() => []);
  const resolveSecret = (ref: string): string | null =>
    secrets.find((entry) => entry.alias.toLowerCase() === ref.toLowerCase())?.value ?? null;
  const resolveSecretField = (ref: string) => {
    const entry = secrets.find((item) => item.alias.toLowerCase() === ref.toLowerCase());
    if (entry === undefined) return null;
    return {
      value: entry.value,
      kind: entry.kind,
      ...(entry.target === undefined ? {} : { target: entry.target }),
      ...(entry.fallbackTargets === undefined
        ? {}
        : { fallbackTargets: entry.fallbackTargets }),
      ...(entry.screen === undefined ? {} : { screen: entry.screen }),
      ...(entry.label === undefined ? {} : { label: entry.label })
    };
  };
  const runEnv = runtimeEnv(context.runtime);
  const stepArtifacts = new Map<number, NativeStepArtifact>();
  const wrapperObservationErrors: string[] = [];
  const emitStepEvent = async (event: StructuredStepEvent): Promise<void> => {
    const base: SuiteStepEvent = {
      caseId: testCase.id,
      traceId,
      phase: event.phase,
      stepIndex: event.stepIndex,
      action: event.action,
      ...(event.status === undefined ? {} : { status: event.status })
    };
    let artifact: NativeStepArtifact = {};
    if (event.phase === "finish" && context.session !== undefined) {
      const captured = await captureNativeStepArtifact({
        device,
        traceDir,
        traceId,
        stepIndex: event.stepIndex,
        secrets
      });
      artifact = captured.artifact;
      wrapperObservationErrors.push(...captured.errors);
      if (artifact.screenshot !== undefined || artifact.axSummary !== undefined) {
        stepArtifacts.set(event.stepIndex, artifact);
      }
    }
    if (context.onStepEvent === undefined) return;
    try {
      await context.onStepEvent({
        ...base,
        ...(artifact.screenshot === undefined ? {} : { screenshotPath: artifact.screenshot }),
        ...(artifact.axSummary === undefined ? {} : { axSummary: artifact.axSummary }),
        ...(artifact.axPath === undefined ? {} : { axPath: artifact.axPath })
      });
    } catch (error) {
      wrapperObservationErrors.push(
        `step ${event.stepIndex} ${event.phase}: ${errorMessage(error)}`
      );
    }
  };
  let run: StructuredIosRunResult;
  try {
    run = await runStructuredCase({
      device,
      actions: testCase.actions,
      resolveSecret,
      resolveSecretField,
      captureAx: (runEnv.AOS_RUNNER_EVIDENCE_AX ?? "1").trim() !== "0",
      appPackage: context.lockedAppPackage,
      minCheck: (runEnv.AOS_STRUCTURED_MIN_CHECK ?? "1").trim() !== "0",
      dependencies: testCase.dependencies,
      onStepEvent: emitStepEvent,
      ...(context.pollTimeoutMs > 0 ? { stepTimeoutMs: context.pollTimeoutMs } : {})
    });
  } catch (error) {
    run = {
      status: "error",
      steps: [],
      error: errorMessage(error),
      softFailures: 0,
      hardFailures: 0,
      observationErrors: []
    };
  }
  run = {
    ...run,
    observationErrors: [...run.observationErrors, ...wrapperObservationErrors]
  };
  const finishedAt = context.now();
  const passed = run.status === "passed";
  const failedSteps = run.steps.filter(
    (step) => step.status === "failed" || step.status === "error"
  );
  const passedSteps = run.steps.filter((step) => step.status === "passed").length;
  const inconclusiveSteps = run.steps.filter(
    (step) => step.status === "warning" || step.status === "skipped"
  ).length;
  const statusPayload = {
    trace_id: traceId,
    status: passed ? "completed" : "failed",
    device_serial: serial,
    error: passed ? null : (run.error ?? `native-${platform}-failed`),
    message: `engine=${engine}`,
    test_summary: {
      task_status: passed ? "completed" : "failed",
      passed: passedSteps,
      failed: passed || run.status === "unverified" ? 0 : Math.max(1, failedSteps.length),
      inconclusive: inconclusiveSteps,
      unchecked:
        run.steps.filter((step) => step.status === "unverified").length +
        Math.max(0, testCase.actions.length - run.steps.length),
      synthesized: false,
      failed_items: failedSteps.map((step) => ({
        item_text: step.error ?? `step ${step.index}`,
        kind: engine,
        evidence: step.action
      }))
    },
    start_time: startedAt / 1000,
    end_time: finishedAt / 1000
  };
  writeFileAtomic(
    path.join(traceDir, "status.json"),
    `${JSON.stringify(statusPayload, null, 2)}\n`
  );
  writeFileAtomic(
    path.join(traceDir, `${engine}.json`),
    `${JSON.stringify({ traceId, caseId: testCase.id, engine, ...run }, null, 2)}\n`
  );
  const status = taskStatusOf(statusPayload);
  await context.runtime.recordTaskSubmission({
    traceId,
    model: context.model,
    status: passed ? "completed" : "failed",
    taskDesc: testCase.taskDesc,
    caseId: testCase.id,
    lockedAppPackage: context.lockedAppPackage
  });
  await context.runtime.recordTaskResult({
    isError: !passed,
    traceId,
    model: context.model,
    taskDesc: testCase.taskDesc,
    lockedAppPackage: context.lockedAppPackage
  });

  const executionVerdict: SuiteExecutionVerdict = passed
    ? run.softFailures > 0
      ? "passed-with-warnings"
      : "passed"
    : run.status === "error" || run.status === "unverified"
      ? "unverified"
      : "failed";
  await scanCaseCrashes(context, traceId, testCase.id);
  const result: SuiteCaseResult = {
    caseId: testCase.id,
    name: testCase.name,
    status: passed ? "passed" : "failed",
    ...(context.quarantined ? { quarantined: true } : {}),
    traceId,
    engine,
    executionVerdict,
    assertionFailures: { hard: run.hardFailures, soft: run.softFailures },
    ...(run.status === "error"
      ? { executionError: { signal: "native-execution-error" as const } }
      : {}),
    error: passed ? null : (run.error ?? `native-${platform}-failed`),
    testSummary: status?.testSummary ?? null,
    scriptProvenance: testCase.scriptProvenance,
    failure: passed ? null : nativeFailure(run, platform),
    apiErrors: [],
    apiErrorsDegraded: null,
    evidence: emptyEvidence(),
    reset
  };
  if (!passed) {
    const failedStep = failedStepOf(run);
    const nodes = failedStep?.actual?.nodes;
    if (nodes !== undefined && nodes.length > 0) {
      try {
        writeFileAtomic(
          path.join(traceDir, "ax-final.json"),
          `${JSON.stringify(
            {
              schemaVersion: 1,
              traceId,
              platform,
              step: failedStep?.index ?? null,
              screen: failedStep?.actual?.screen ?? null,
              nodes
            },
            null,
            2
          )}\n`
        );
      } catch (error) {
        logWarn(`写入 native AX 失败：${traceId} · ${errorMessage(error)}`);
      }
    }
  }
  writeExecutionEvidence({
    traceDir,
    traceId,
    taskId: context.regressionTaskId ?? null,
    caseId: testCase.id,
    caseName: testCase.name,
    platform,
    engine,
    status: result.status,
    executionVerdict: result.executionVerdict,
    assertionFailures: result.assertionFailures,
    observationErrors: run.observationErrors,
    session: context.session ?? null,
    testSummary: result.testSummary,
    failure: result.failure,
    reset,
    aliases: (context.secrets ?? []).map((entry) => entry.alias),
    plan: buildExecutionPlan({
      platform: platform satisfies ExecutionPlatform,
      engine: engine satisfies ExecutionEngine,
      aliases: (context.secrets ?? []).map((entry) => entry.alias),
      env: runtimeEnv(context.runtime),
      screenshots: (runtimeEnv(context.runtime).AOS_RUNNER_EVIDENCE_SCREENSHOTS ?? "1").trim() !== "0"
    }),
    steps: run.steps.map((step) => {
      const artifact = stepArtifacts.get(step.index);
      return {
        index: step.index,
        action: step.action,
        status: step.status,
        ...(step.resolvedBy === undefined ? {} : { resolvedBy: step.resolvedBy }),
        ...(step.severity === undefined ? {} : { severity: step.severity }),
        ...(artifact?.screenshot === undefined ? {} : { screenshot: artifact.screenshot }),
        ...(artifact?.axSummary === undefined ? {} : { axSummary: artifact.axSummary }),
        ...(artifact?.axPath === undefined ? {} : { axPath: artifact.axPath })
      };
    })
  });
  await uploadCaseEvidence(context, testCase.id, traceId, !passed);
  return { result, submitted: true, submitError: null, terminal: true };
}

function executeNativeIosCase(
  testCase: GeneratedCase,
  context: CaseRunContext,
  reset: AppResetOutcome | null
): Promise<CaseRunOutcome> {
  return executeNativeCase(testCase, context, reset, "ios");
}

function executeNativeAndroidCase(
  testCase: GeneratedCase,
  context: CaseRunContext,
  reset: AppResetOutcome | null
): Promise<CaseRunOutcome> {
  return executeNativeCase(testCase, context, reset, "android");
}

async function executeCaseInner(
  testCase: GeneratedCase,
  context: CaseRunContext
): Promise<CaseRunOutcome> {
  const { runtime, sleep, now } = context;
  let reset: AppResetOutcome | null = null;
  if (context.skipReset !== true && context.lockedAppPackage) {
    try {
      reset = await context.resetFn(
        { packageName: context.lockedAppPackage, serial: context.deviceSerial },
        {
          ...(context.iosDeviceWda !== null ? { device: context.iosDeviceWda } : {}),
          env: {
            ...runtimeEnv(context.runtime),
            ...(context.resetPolicy === null || context.resetPolicy === undefined
              ? {}
              : { AOS_RESET_POLICY: context.resetPolicy })
          }
        }
      );
    } catch (error) {
      reset = resetFailure(error, context.deviceSerial);
    }
  }

  const templatedTaskDesc = taskDescForTarget(testCase.taskDesc, context.deviceSerial);
  const nativeTargetKind =
    context.deviceSerial === null ? null : classifyIosSerial(context.deviceSerial);
  const wantsNative =
    testCase.engine === "native" ||
    (testCase.engine === "auto" && testCase.actions.length > 0);
  if (wantsNative) {
    if (testCase.actions.length === 0) {
      return nativeSubmitError(testCase, context, "native 用例缺少 actions", reset);
    }
    if (context.deviceSerial === null) {
      return nativeSubmitError(testCase, context, "native 用例缺少 device_serial", reset);
    }
    if (nativeTargetKind !== null) {
      return await executeNativeIosCase(testCase, context, reset);
    }
    return await executeNativeAndroidCase(testCase, context, reset);
  }
  const taskDesc = resolvePlaceholders(
    `${templatedTaskDesc}${secretContextBlock(templatedTaskDesc, context.secrets ?? [])}`,
    context.secrets ?? []
  );
  const adherenceTaskDesc = resolvePlaceholders(testCase.taskDesc, context.secrets ?? []);
  const missingAliases = unresolvedSecretAliases(taskDesc);
  if (missingAliases.length > 0) {
    await runtime.recordTaskSubmission({
      traceId: null,
      model: context.model,
      status: "failed",
      taskDesc: templatedTaskDesc,
      caseId: testCase.id,
      lockedAppPackage: context.lockedAppPackage
    });
    return missingSecretsOutcome(testCase, context, reset, missingAliases);
  }
  const submitArgs: Record<string, unknown> = { task_desc: taskDesc };
  if (context.model) submitArgs.model = context.model;
  if (context.deviceSerial) submitArgs.device_serial = context.deviceSerial;
  if (context.lockedAppPackage) submitArgs.locked_app_package = context.lockedAppPackage;
  if (context.appPath) submitArgs.app_path = context.appPath;

  let result: import("@modelcontextprotocol/sdk/types.js").CallToolResult;
  try {
    result = await runtime.proxy.callTool("mobile_run_task", submitArgs);
  } catch (error) {
    const message = errorMessage(error);
    await runtime.recordTaskSubmission({
      traceId: null,
      model: context.model,
      status: "failed",
      taskDesc: templatedTaskDesc,
      caseId: testCase.id,
      lockedAppPackage: context.lockedAppPackage
    });
    return {
      submitted: false,
      submitError: message,
      terminal: false,
      result: {
        caseId: testCase.id,
        name: testCase.name,
        status: "submit-error",
        ...(context.quarantined ? { quarantined: true } : {}),
        traceId: null,
        engine: "proxy",
        executionVerdict: "unverified",
        assertionFailures: { hard: 0, soft: 0 },
        error: message,
        testSummary: null,
        scriptProvenance: testCase.scriptProvenance,
        failure: classifyFailure({
          submitError: message,
          reset,
          preconditions: testCase.preconditions
        }),
        apiErrors: [],
        apiErrorsDegraded: null,
        evidence: emptyEvidence(),
        reset
      }
    };
  }

  const traceId = result.isError === true ? null : traceIdOf(result);
  const submitStatus = taskStatusOf(resultPayload(result));
  if (!traceId) {
    const message =
      result.isError === true
        ? submitStatus?.error ?? submitStatus?.message ?? "上游拒绝了任务提交"
        : "mobile_run_task 未返回 trace_id";
    await runtime.recordTaskSubmission({
      traceId: null,
      model: context.model,
      status: "failed",
      taskDesc: templatedTaskDesc,
      caseId: testCase.id,
      lockedAppPackage: context.lockedAppPackage
    });
    return {
      submitted: false,
      submitError: message,
      terminal: false,
      result: {
        caseId: testCase.id,
        name: testCase.name,
        status: "submit-error",
        ...(context.quarantined ? { quarantined: true } : {}),
        traceId: null,
        engine: "proxy",
        executionVerdict: "unverified",
        assertionFailures: { hard: 0, soft: 0 },
        error: message,
        testSummary: null,
        scriptProvenance: testCase.scriptProvenance,
        failure: classifyFailure({
          submitError: message,
          reset,
          preconditions: testCase.preconditions
        }),
        apiErrors: [],
        apiErrorsDegraded: null,
        evidence: emptyEvidence(),
        reset
      }
    };
  }

  if (!isIosTraceDir(runtime.traceDir(traceId), traceId)) {
    await runtime.recordTaskSubmission({
      traceId,
      model: context.model,
      taskDesc: templatedTaskDesc,
      caseId: testCase.id,
      lockedAppPackage: context.lockedAppPackage
    });
  }

  const deadline = now() + context.pollTimeoutMs;
  const traceDir = runtime.traceDir(traceId);
  let aborted = false;
  let status = await runtime.traceStatus(traceId);
  const probeSerial = context.deviceSerial ?? status?.deviceSerial ?? null;
  const probeEnv = runtimeEnv(runtime);
  const probeIsIos = probeSerial !== null && classifyIosSerial(probeSerial) !== null;
  const blockedPageProbe =
    context.blockedPageProbe !== undefined
      ? context.blockedPageProbe
      : probeSerial !== null && !probeIsIos && blockedPageProbeEnabled(probeEnv)
        ? createAndroidBlockedPageProbe({
            rootDir: runtime.project.rootDir,
            appPackage: context.lockedAppPackage,
            env: probeEnv,
            onWarning: (message) => logWarn(`阻塞页规则：${message}`)
          })
        : null;
  const probeIntervalMs = blockedPageProbeIntervalMs(probeEnv);
  const stallThreshold = blockedPageStallThreshold(probeEnv);
  const foregroundStallThreshold = blockedPageForegroundStallThreshold(probeEnv);
  const autoRecoverEnabled = blockedPageAutoRecoverEnabled(probeEnv);
  const autoRecoverMax = blockedPageAutoRecoverMax(probeEnv);
  let blockedPages: BlockedPageObservation[] = [];
  let recoveries: BlockedPageRecovery[] = [];
  let lastBlockedProbeMs = Number.NEGATIVE_INFINITY;
  let blockedProbeDegraded: string | null = null;
  let lastProbeSignature: string | null = null;
  let sameSignatureCount = 0;
  let foregroundLostCount = 0;
  let stalled: { kind: "screen-unchanged" | "foreground-lost"; probes: number } | null = null;
  let fusedReason: string | null = null;
  const probeBlockedPage = async (): Promise<void> => {
    if (blockedPageProbe === null || probeSerial === null) return;
    const atMs = now();
    if (atMs - lastBlockedProbeMs < probeIntervalMs) return;
    lastBlockedProbeMs = atMs;
    try {
      const probed = await blockedPageProbe({
        serial: probeSerial,
        nowMs: atMs,
        autoRecover:
          autoRecoverEnabled && autoRecoverMax > 0 && recoveries.length < autoRecoverMax
      });
      if (probed.status === "unavailable") {
        blockedProbeDegraded = probed.reason;
        return;
      }
      if (probed.observation !== null) {
        blockedPages = recordBlockedPageObservation(blockedPages, probed.observation);
        if (probed.observation.ruleId === "app-foreground-lost") foregroundLostCount += 1;
        else foregroundLostCount = 0;
      } else {
        foregroundLostCount = 0;
      }
      if (probed.signature !== null) {
        if (probed.signature === lastProbeSignature) sameSignatureCount += 1;
        else {
          lastProbeSignature = probed.signature;
          sameSignatureCount = 1;
        }
      }
      let recoveryAttempted = false;
      if (probed.recovery !== undefined && probed.recovery !== null) {
        recoveryAttempted = true;
        recoveries = [...recoveries, probed.recovery];
        if (probed.recovery.ok) {
          const verification = probed.recovery.verification === "confirmed"
            ? "已确认清除已知阻塞"
            : probed.recovery.verification === "blocked" ? "仍有阻塞" : "恢复未验证";
          log(`阻塞页恢复点击已执行：「${probed.recovery.targetText}」（${probed.recovery.ruleId}）· ${verification}`);
        } else {
          logWarn(
            `阻塞页自动恢复失败：${probed.recovery.ruleId} · ${probed.recovery.error ?? "unknown"}`
          );
        }
        // 给恢复动作一个生效窗口：本轮不计入停滞，下一轮按新屏幕重新累计。
        sameSignatureCount = 0;
        lastProbeSignature = probed.signature;
      }
      if (fusedReason !== null) return;
      if (!recoveryAttempted) {
        if (foregroundStallThreshold > 0 && foregroundLostCount >= foregroundStallThreshold) {
          stalled = { kind: "foreground-lost", probes: foregroundLostCount };
          fusedReason = `阻塞页熔断：前台连续 ${foregroundLostCount} 次离开被测应用`;
        } else if (stallThreshold > 0 && sameSignatureCount >= stallThreshold) {
          stalled = { kind: "screen-unchanged", probes: sameSignatureCount };
          fusedReason = `阻塞页熔断：屏幕结构连续 ${sameSignatureCount} 次探测无变化`;
        }
      }
      if (fusedReason !== null) {
        logWarn(`${fusedReason}（trace=${traceId}），停止当前任务`);
        await context.runtime.proxy
          .callTool("mobile_manage_task", { action: "stop", trace_id: traceId })
          .catch((error) => {
            logWarn(`熔断停止任务失败：trace=${traceId} · ${errorMessage(error)}`);
          });
      }
    } catch (error) {
      blockedProbeDegraded = errorMessage(error);
    }
  };
  const pollTrace = async (): Promise<void> => {
    if (context.onTracePoll === undefined) return;
    try {
      await context.onTracePoll({ traceId, status: status?.status ?? null });
    } catch (error) {
      logWarn(`trace 轮询回调失败：trace=${traceId} · ${errorMessage(error)}`);
    }
  };
  await pollTrace();
  await probeBlockedPage();
  let terminalError =
    fusedReason ??
    (isTerminal(status?.status) === true
      ? null
      : status?.error?.trim() || traceTerminalError(traceDir));
  while (!isTerminal(status?.status) && terminalError === null && now() < deadline) {
    if (context.shouldAbort?.() === true) {
      terminalError = "任务已取消，停止等待 Artemis 终态";
      aborted = true;
      await context.runtime.proxy
        .callTool("mobile_manage_task", { action: "stop", trace_id: traceId })
        .catch((error) => {
          logWarn(`取消任务时停止 Artemis 失败：trace=${traceId} · ${errorMessage(error)}`);
        });
      break;
    }
    await sleep(context.pollIntervalMs);
    status = await runtime.traceStatus(traceId);
    await pollTrace();
    await probeBlockedPage();
    if (fusedReason !== null && terminalError === null) {
      terminalError = fusedReason;
      break;
    }
    if (!isTerminal(status?.status)) {
      terminalError = status?.error?.trim() || traceTerminalError(traceDir);
    }
  }
  if (terminalError !== null) {
    status = {
      ...(status ?? {
        traceId,
        status: null,
        deviceSerial: context.deviceSerial,
        error: null,
        message: null,
        testSummary: null,
        notesDir: null,
        stderrLog: null,
        stdoutLog: null,
        startTimeMs: null,
        endTimeMs: null
      }),
      status: "failed",
      error: terminalError
    } satisfies TaskStatus;
  }
  if (aborted) {
    markTraceCancelled(traceDir, traceId, terminalError ?? "任务已取消");
    status = {
      traceId: status?.traceId ?? traceId,
      status: "cancelled",
      deviceSerial: status?.deviceSerial ?? context.deviceSerial,
      error: terminalError ?? "任务已取消",
      message: status?.message ?? null,
      testSummary: status?.testSummary ?? null,
      notesDir: status?.notesDir ?? null,
      stderrLog: status?.stderrLog ?? null,
      stdoutLog: status?.stdoutLog ?? null,
      startTimeMs: status?.startTimeMs ?? null,
      endTimeMs: status?.endTimeMs ?? Date.now()
    } satisfies TaskStatus;
  }
  await pollTrace();
  await runtime.syncTaskStatuses();
  await runtime.flushCrashScans();

  const terminal = isTerminal(status?.status);
  if (!terminal && traceId !== null) {
    await runtime.proxy
      .callTool("mobile_manage_task", { action: "stop", trace_id: traceId })
      .catch((error) => {
        logWarn(`停止超时任务失败：trace=${traceId} · ${errorMessage(error)}`);
      });
  }
  const windowStartMs = status?.startTimeMs ?? null;
  const windowEndMs = status?.endTimeMs ?? (terminal ? now() : null);
  const traceSerial = context.deviceSerial ?? status?.deviceSerial ?? null;
  const serialKind = traceSerial !== null ? classifyIosSerial(traceSerial) : null;
  const iosTarget = serialKind !== null;
  let apiErrors: ApiErrorObservation[] = [];
  let apiErrorsDegraded: string | null = null;
  if (terminal && context.apiCatalog) {
    if (context.apiCatalog.rules.size === 0) {
      apiErrorsDegraded = fs.existsSync(context.apiCatalog.file) ? "registry-empty" : "registry-missing";
    } else if (windowStartMs === null) {
      apiErrorsDegraded = "no-window";
    } else if (iosTarget) {
      const processName = context.lockedAppPackage
        ? context.lockedAppPackage.split(".").pop() ?? null
        : null;
      try {
        const collected = await context.collectIosLogs({
          serial: traceSerial,
          windowStartMs,
          windowEndMs: windowEndMs ?? now(),
          processName
        });
        if (collected.status === "ok") {
          apiErrors = matchApiErrors(collected.text, context.apiCatalog.rules);
        } else {
          apiErrorsDegraded = collected.reason ?? "ios-log-unsupported";
        }
      } catch (error) {
        apiErrorsDegraded = `collector-error: ${errorMessage(error)}`;
      }
    } else {
      try {
        const collected = await context.collectLogcat({
          serial: traceSerial,
          windowStartMs,
          windowEndMs: windowEndMs ?? now()
        });
        if (collected.status === "ok") {
          apiErrors = matchApiErrors(collected.text, context.apiCatalog.rules);
        } else {
          apiErrorsDegraded = collected.reason ?? "collect-failed";
        }
      } catch (error) {
        apiErrorsDegraded = `collector-error: ${errorMessage(error)}`;
      }
    }
    try {
      const artifactDir = runtime.traceDir(traceId);
      fs.mkdirSync(artifactDir, { recursive: true });
      writeFileAtomic(
        path.join(artifactDir, API_ERRORS_ARTIFACT),
        `${JSON.stringify(
          {
            traceId,
            serial: traceSerial,
            window:
              windowStartMs === null
                ? null
                : { startMs: windowStartMs, endMs: windowEndMs ?? now() },
            source:
              apiErrorsDegraded !== null
                ? "none"
                : iosTarget
                  ? serialKind === "device"
                    ? "idevicesyslog"
                    : "simctl-log"
                  : "logcat",
            degraded: apiErrorsDegraded,
            errors: apiErrors
          },
          null,
          2
        )}\n`
      );
    } catch {
      apiErrorsDegraded = [apiErrorsDegraded, "artifact-write-failed"]
        .filter((value): value is string => value !== null)
        .join("；");
    }
  }

  if (
    terminal &&
    traceId !== null &&
    !iosTarget &&
    status !== null &&
    status.testSummary?.adherence == null
  ) {
    const adherence = await computeAndroidScriptAdherence({
      dbPath: path.join(path.dirname(runtime.traceDir(traceId)), "data_engine.db"),
      traceId,
      taskDesc: adherenceTaskDesc
    });
    if (adherence !== null) {
      const summary: TaskScriptAdherenceSummary = {
        unresolved: adherence.adherence.unresolved.length,
        deferredTotal: adherence.adherence.deferred.total,
        deferredReached: adherence.adherence.deferred.reached,
        checkable: adherence.adherence.checkable,
        satisfied: adherence.adherence.satisfied,
        unchecked: adherence.adherence.unchecked
      };
      status = {
        ...status,
        testSummary: {
          ...(status.testSummary ?? {
            taskStatus: status.status,
            passed: null,
            failed: null,
            inconclusive: null,
            unchecked: null,
            synthesized: false,
            failedItems: []
          }),
          adherence: summary
        }
      };
      try {
        writeFileAtomic(
          path.join(runtime.traceDir(traceId), "android-adherence.json"),
          `${JSON.stringify({ traceId, ...adherence }, null, 2)}\n`
        );
      } catch {
        /* best effort: classification still uses the in-memory summary */
      }
    }
  }

  if (blockedPages.length > 0 || stalled !== null) {
    try {
      writeFileAtomic(
        path.join(traceDir, "blocked-pages.json"),
        `${JSON.stringify(
          {
            schemaVersion: 1,
            traceId,
            serial: probeSerial,
            appPackage: context.lockedAppPackage,
            degraded: blockedProbeDegraded,
            fused: fusedReason !== null,
            stall: stalled,
            recoveries,
            observations: blockedPages
          },
          null,
          2
        )}\n`
      );
    } catch (error) {
      logWarn(`阻塞页证据落盘失败：${traceId} · ${errorMessage(error)}`);
    }
  }

  if (typeof traceId === "string" && traceId !== "") {
    await scanCaseCrashes(context, traceId, testCase.id);
  }
  const unhandledApiErrors = apiErrors.filter((entry) => entry.handled === false);
  let caseStatus: SuiteCaseResult["status"] = !terminal
    ? "timeout"
    : status!.status === "completed"
      ? "passed"
      : "failed";
  let forcedError: string | null = null;
  if (context.failOnApiErrors && unhandledApiErrors.length > 0 && caseStatus === "passed") {
    caseStatus = "failed";
    forcedError = `检测到未处理的 API 错误：${unhandledApiErrors.map((entry) => entry.code).join("、")}`;
  }
  const unresolvedAssertions = status?.testSummary?.adherence?.unresolved ?? 0;
  const executionVerdict: SuiteExecutionVerdict =
    caseStatus === "passed"
      ? unresolvedAssertions > 0
        ? "unverified"
        : "passed"
      : caseStatus === "failed"
        ? "failed"
        : "unverified";
  const caseResult: SuiteCaseResult = {
    caseId: testCase.id,
    name: testCase.name,
    status: caseStatus,
    ...(context.quarantined ? { quarantined: true } : {}),
    traceId,
    engine: "proxy",
    executionVerdict,
    assertionFailures: { hard: 0, soft: 0 },
    error: forcedError ?? status?.error ?? (terminal ? null : "等待任务终态超时"),
    testSummary: status?.testSummary ?? null,
    scriptProvenance: testCase.scriptProvenance,
    failure:
      caseStatus === "passed"
        ? null
        : classifyFailure({
            status,
            crashes: crashesForTrace(runtime, traceId),
            reset,
            preconditions: testCase.preconditions,
            timedOut: !terminal,
            apiErrors: apiErrors.map((entry) => ({ code: entry.code, handled: entry.handled })),
            scriptProvenance: scriptProvenanceSignal(
              testCase.scriptProvenance,
              status?.testSummary?.adherence ?? null
            ),
            blockedPages,
            appPackage: context.lockedAppPackage,
            stalled
          }),
    ...(blockedPages.length > 0 ? { blockedPages } : {}),
    ...(stalled !== null ? { stalled } : {}),
    ...(recoveries.length > 0 ? { blockedPageRecoveries: recoveries } : {}),
    apiErrors,
    apiErrorsDegraded,
    evidence: {
      notesDir: status?.notesDir ?? null,
      stderrLog: status?.stderrLog ?? null,
      stdoutLog: status?.stdoutLog ?? null
    },
    reset
  };

  if (!iosTarget && caseResult.status !== "passed") {
    await writeAndroidProxyAxFinal(context, traceDir, traceId).catch((error) => {
      logWarn(`写入 Android proxy AX 失败：${traceId} · ${errorMessage(error)}`);
    });
  }
  writeExecutionEvidence({
    traceDir,
    traceId,
    taskId: context.regressionTaskId ?? null,
    caseId: testCase.id,
    caseName: testCase.name,
    platform: iosTarget ? "ios" : "android",
    engine: iosTarget ? "ios-llm" : "proxy",
    status: caseResult.status,
    executionVerdict: caseResult.executionVerdict,
    assertionFailures: caseResult.assertionFailures,
    session: context.session ?? null,
    testSummary: caseResult.testSummary,
    failure: caseResult.failure,
    reset,
    aliases: (context.secrets ?? []).map((entry) => entry.alias),
    plan: buildExecutionPlan({
      platform: (iosTarget ? "ios" : "android") satisfies ExecutionPlatform,
      engine: (iosTarget ? "ios-llm" : "proxy") satisfies ExecutionEngine,
      aliases: (context.secrets ?? []).map((entry) => entry.alias),
      env: runtimeEnv(context.runtime),
      screenshots: (runtimeEnv(context.runtime).AOS_RUNNER_EVIDENCE_SCREENSHOTS ?? "1").trim() !== "0"
    }),
    ...(blockedPages.length > 0 ? { blockedPages } : {}),
    steps: readSafeTraceSteps(traceDir)
  });
  await uploadCaseEvidence(context, testCase.id, traceId, caseResult.status !== "passed");
  return { result: caseResult, submitted: true, submitError: null, terminal };
}

function dataLeaseFailure(
  testCase: GeneratedCase,
  context: CaseRunContext,
  error: DataLeaseError
): CaseRunOutcome {
  return {
    submitted: false,
    submitError: null,
    terminal: false,
    result: {
      caseId: testCase.id,
      name: testCase.name,
      status: "failed",
      traceId: null,
      engine: "proxy",
      executionVerdict: "unverified",
      assertionFailures: { hard: 0, soft: 0 },
      error: error.message,
      testSummary: null,
      scriptProvenance: testCase.scriptProvenance,
      failure: {
        domain: "data-environment",
        confidence: "high",
        reason: `数据租约不可用：${error.message}`,
        evidence: [`data-lease:${error.code}`]
      },
      apiErrors: [],
      apiErrorsDegraded: null,
      evidence: emptyEvidence(),
      reset: null
    }
  };
}

function leaseResourceOf(entry: SecretEntry): DataResource | null {
  if (entry.value.trim() === "") return null;
  if (entry.kind === "otp") return "otp";
  if (entry.kind !== "account") return null;
  if (entry.value.includes("@")) return "email";
  if (/card/i.test(entry.alias) || /card/i.test(entry.label ?? "")) return "card";
  if (/^\d{6,20}$/.test(entry.value.replace(/\s+/g, ""))) return "phone";
  return "account";
}

/** 可选数据租约门禁：只有显式配置 AOS_DATA_LEASE_FILE 才启用。
 * 任务材料中的 email/phone/otp/card 在 case 开始前租用、结束后释放；冷却期由
 * AOS_DATA_LEASE_COOLDOWN_MS 控制（默认 0）。 */
export async function executeCase(
  testCase: GeneratedCase,
  context: CaseRunContext
): Promise<CaseRunOutcome> {
  const caseSecrets =
    context.secrets === undefined
      ? undefined
      : allocateSequencedSecrets({
          secrets: context.secrets,
          stateFile: path.join(context.runtime.configDirAbs, "secret-sequences.json")
        });
  const innerContext =
    caseSecrets === undefined ? context : { ...context, secrets: caseSecrets };
  const env = runtimeEnv(context.runtime);
  const cooldownMs = Math.max(
    0,
    Number.parseInt(env.AOS_DATA_LEASE_COOLDOWN_MS ?? "", 10) || 0
  );
  const taskId = context.regressionTaskId ?? null;
  const centerAllocate = context.runtime.store?.allocateDataLease;
  const centerRelease = context.runtime.store?.releaseDataLease;
  if (centerAllocate !== undefined && centerRelease !== undefined && taskId !== null) {
    const leases: string[] = [];
    const leasedValues = new Set<string>();
    try {
      for (const entry of innerContext.secrets ?? []) {
        const resource = leaseResourceOf(entry);
        if (resource === null) continue;
        const value = entry.value.trim();
        if (leasedValues.has(value)) continue;
        leasedValues.add(value);
        try {
          const lease = await centerAllocate.call(context.runtime.store, {
            rootPath: context.runtime.project.rootDir,
            taskId,
            resource,
            value,
            cooldownMs
          });
          leases.push(lease.id);
        } catch (error) {
          if (error instanceof DataLeaseError) return dataLeaseFailure(testCase, context, error);
          throw error;
        }
      }
      return await executeCaseInner(testCase, innerContext);
    } finally {
      for (const id of leases) {
        try {
          await centerRelease.call(context.runtime.store, {
            rootPath: context.runtime.project.rootDir,
            taskId,
            leaseId: id
          });
        } catch (error) {
          logWarn(`释放中心数据租约失败：lease=${id} · ${errorMessage(error)}`);
        }
      }
    }
  }
  const file = (env.AOS_DATA_LEASE_FILE ?? "").trim();
  if (file === "") return await executeCaseInner(testCase, innerContext);
  const absolute = path.isAbsolute(file) ? file : path.join(context.runtime.project.rootDir, file);
  const rawLockTimeout = Number.parseInt(env.AOS_DATA_LEASE_LOCK_TIMEOUT_MS ?? "", 10);
  const rawTtl = Number.parseInt(env.AOS_DATA_LEASE_TTL_MS ?? "", 10);
  const registry = new DataLeaseRegistry({
    file: absolute,
    ...(Number.isInteger(rawLockTimeout) && rawLockTimeout >= 0
      ? { lockTimeoutMs: rawLockTimeout }
      : {}),
    ...(Number.isInteger(rawTtl) && rawTtl >= 0 ? { leaseTtlMs: rawTtl } : {})
  });
  const leases: string[] = [];
  const leasedValues = new Set<string>();
  try {
    for (const entry of innerContext.secrets ?? []) {
      const resource = leaseResourceOf(entry);
      if (resource === null) continue;
      const value = entry.value.trim();
      if (leasedValues.has(value)) continue;
      leasedValues.add(value);
      try {
        leases.push(registry.allocate({ resource, value, cooldownMs }).id);
      } catch (error) {
        if (error instanceof DataLeaseError) return dataLeaseFailure(testCase, context, error);
        throw error;
      }
    }
    return await executeCaseInner(testCase, innerContext);
  } finally {
    for (const id of leases) {
      try {
        registry.release(id);
      } catch {
        /* already released / persistence best effort */
      }
    }
  }
}
