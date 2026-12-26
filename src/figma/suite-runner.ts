import fs from "node:fs";
import path from "node:path";

import { loadApiErrorCatalog, type ApiErrorObservation } from "../artemis/api-errors.js";
import { type CrashSignal, type FailureClassification } from "../artemis/failure-taxonomy.js";
import {
  blockedPageProbeEnabled,
  createAndroidBlockedPageProbe,
  type BlockedPageKind,
  type BlockedPageObservation,
  type BlockedPageProbe,
  type BlockedPageRecovery
} from "./blocked-page.js";
import { type TaskStatus } from "../artemis/task-result.js";
import { classifyIosSerial } from "../device/ios.js";
import { IosLogCollector, type IosLogWindowRequest } from "../device/ios-log.js";
import { resetIosApp } from "../device/ios-reset.js";
import { isIosTraceDir, readIosRunPayload } from "../ios/trace-store.js";
import { logWarn } from "../log.js";
import { AdbLogcatCollector, type LogcatWindowResult } from "../device/logcat.js";
import { resetApp, type AppResetOptions, type AppResetOutcome, type AppResetRequest } from "../device/reset.js";
import type { ResetPolicy } from "../device/reset-policy.js";
import { adbInstallAndroidApk } from "../device/install.js";
import { materializeAppPathUrl } from "../device/app-artifacts.js";
import type { IosDevice } from "../device/ios-actions.js";
import type { Runtime } from "../runtime.js";
import type { SecretEntry } from "../web/llm/secrets.js";
import { iosBuildFailureHint } from "../ios/appium/diagnostics.js";
import { errorMessage } from "../util.js";
import { autoCheckUi } from "../ui/auto-check.js";
import {
  summarizeUi,
  summarizeUiCoverage,
  unverifiedUi,
  type UiCoverageSummary,
  type UiScreenRef,
  type UiSummary,
  type UiVerification
} from "../ui/verification.js";
import { executeCase } from "./case-runner.js";
import { createAdbAndroidDevice } from "../device/android-actions.js";
import { crashesForTrace } from "../crash/query.js";
import { classifyProcessLoss, listTransitionCrashes } from "./journey-crash.js";
import type {
  JourneyPlan,
  JourneyTransitionStep,
  JourneyWalkStep
} from "./journey.js";
import type { StructuredDevice } from "../structured/device.js";
import { designFlowsPath } from "./design-source.js";
import { designDir, loadDesignFlowGraph, loadGeneratedCases, type GeneratedCase } from "./design-store.js";
import {
  hitsFromRunSteps,
  ingestExplorationObservations,
  applyRuntimeOnlyObservations,
  loadReconciliation,
  saveReconciliation
} from "./reconciliation.js";
import { observedLabelsFromRunSteps, observedTapsFromRunSteps, normalizeElementLabel, recordElementObservations, type ElementBounds } from "../diff/screen-map.js";

import { readAndroidTraceObservations } from "../artemis/android-trace.js";
import { preflightGeneratedTests, type PreflightReport } from "./preflight.js";

function runtimeDesignDir(runtime: Runtime): string {
  return runtime.designStateDir ?? runtime.configDirAbs;
}

const DEFAULT_POLL_INTERVAL_MS = 5_000;
const DEFAULT_POLL_TIMEOUT_MS = 3 * 60_000;

export type SuiteResetFn = (
  request: AppResetRequest,
  options?: { device?: IosDevice } & AppResetOptions
) => Promise<AppResetOutcome>;

export type SuiteExecutionVerdict =
  | "passed"
  | "passed-with-warnings"
  | "failed"
  | "unverified";

/** 只读步骤事件（Session 时间线）：只含安全字段，不含 target/input/文本/secret。 */
export interface SuiteStepEvent {
  caseId: string;
  traceId: string;
  phase: "start" | "finish";
  stepIndex: number;
  action: string;
  status?: string;
  screenshotPath?: string;
  axSummary?: string;
  axPath?: string;
}

/** Session 执行上下文：证据步骤按 planStepIdByIndex 反查 Plan step。 */
export interface SuiteSessionContext {
  sessionId: string;
  attemptId: string;
  planId: string;
  planRevision: number;
  planStepIdByIndex: Record<number, string>;
}

/** Reset strategy per target: simulator/physical UDIDs use the iOS backend
 * (physical devices get the WDA device facade injected by the suite runner). */
export function suiteResetFor(serial: string | null): SuiteResetFn {
  if (serial && classifyIosSerial(serial)) return resetIosApp as unknown as SuiteResetFn;
  return resetApp as unknown as SuiteResetFn;
}

export interface SuiteJourneyResult {
  journeyId: string;
  index: number;
  enteredFrom: "start" | "stay" | "deep-link" | "walk" | "reset";
  transitionSteps: number;
  resetReason: string | null;
  fallbackReason: string | null;
  suspectedStateDependency?: boolean;
  independentRerun?: { status: "passed" | "failed"; traceId: string | null };
  continuation?: { status: string; traceId: string | null };
  caseCrashes?: CrashSignal[];
  transitionCrashes?: CrashSignal[];
  processLoss?: "app-crash" | "process-killed" | "process-vanished-no-log";
}

export interface SuiteJourneySummary {
  id: string;
  feature: string;
  launches: number;
  stay: number;
  deepLink: number;
  walk: number;
  reset: number;
  fallbackResets: number;
  suspectedStateDependencies: number;
  caseCrashes: number;
  transitionCrashes: number;
  blockedByBootCrashLoop: string[];
  bootCrashLoopTripped?: boolean;
}

export interface SuiteCaseResult {
  caseId: string;
  name: string;
  status: "passed" | "failed" | "timeout" | "submit-error";
  journey?: SuiteJourneyResult;
  traceId: string | null;
  error: string | null;
  testSummary: TaskStatus["testSummary"];
  failure: FailureClassification | null;
  /** Design-pipeline script provenance summary (tests.json expectations;
   * null for legacy artifacts without expectations). */
  scriptProvenance: { asserts: number; explores: number } | null;
  apiErrors: ApiErrorObservation[];
  apiErrorsDegraded: string | null;
  evidence: {
    notesDir: string | null;
    stderrLog: string | null;
    stdoutLog: string | null;
  };
  reset: AppResetOutcome | null;
  /** UI 核验状态；与功能 status 分离。缺省 `unverified`，不得用功能通过冒充 UI 通过。 */
  ui?: UiVerification;
  /** 执行引擎：native-ios/native-android 直连 structured runner，proxy 走 mobile_run_task/Artemis。 */
  engine?: "native-ios" | "native-android" | "proxy";
  /** 执行结论；与人工裁决 `verdict` 完全分离。旧产物没有该字段。 */
  executionVerdict?: SuiteExecutionVerdict;
  /** 执行器级错误信号（运行环境/unsupported/secret 等），用于 Session 映射 error。 */
  executionError?: { signal: "native-execution-error" };
  /** 断言失败计数；执行错误只记 status/failure，不伪造断言失败。 */
  assertionFailures: { hard: number; soft: number };
  /** 执行期间只读检测到的阻塞页（Android proxy 轮询）；用于失败归因与人工复核，不自动处置。 */
  blockedPages?: BlockedPageObservation[];
  /** 无进展熔断命中时记录（屏幕结构持续无变化/前台持续离开应用），用于级联隔离判定。 */
  stalled?: { kind: "screen-unchanged" | "foreground-lost"; probes: number };
  /** 有限自动恢复尝试（默认关闭；仅规则声明 autoRecoverText 时），供报告/复核。 */
  blockedPageRecoveries?: BlockedPageRecovery[];
  quarantined?: boolean;
  /** Present when `--retry` re-ran this non-passed case. Diagnosis only: the
   * first-run status still decides the gate (D3 口径：重跑转绿不计首跑门禁). */
  retry?: {
    attempts: number;
    finalStatus: "passed" | "failed" | "timeout" | "submit-error";
    finalTraceId: string | null;
    flaky: boolean;
  };
}

/** 级联隔离：阻塞失败后设备复位仍被阻塞，剩余用例不执行（计入 skipped，不计 failed）。 */
export interface SuiteIsolationSummary {
  /** 触发隔离的用例（其失败带阻塞证据或熔断）。 */
  caseId: string;
  /** 复位后仍命中的阻塞规则；探测降级不会触发隔离。 */
  ruleId: string;
  kind: BlockedPageKind;
  summary: string;
  deviceSerial: string | null;
  /** 未执行、被隔离跳过的用例 id。 */
  skippedCaseIds: string[];
}

/** 阻塞页度量：命中率、恢复点击及验证结果与阻塞导致的失败占比；无阻塞证据时省略。 */
export interface SuiteBlockedMetrics {
  /** 执行用例数（命中率/失败占比分母）。 */
  executed: number;
  /** 带阻塞证据（命中阻塞页/无进展熔断/自动恢复）的用例数。 */
  blockedCases: number;
  /** 失败用例数（阻塞失败占比分母）。 */
  failed: number;
  /** 失败且带阻塞证据的用例数。 */
  blockedFailures: number;
  /** 自动恢复尝试次数。 */
  recoveryAttempts: number;
  /** 保留旧含义：tap 执行成功次数，不代表阻塞已清除。 */
  recoverySucceeded: number;
  /** 成功点击的验证结果计数；仅旧持久化清单可缺失。 */
  recoveryConfirmed?: number;
  recoveryBlocked?: number;
  recoveryUnverified?: number;
}

export interface SuiteRunReport {
  ok: boolean;
  testsPath: string;
  total: number;
  executed: number;
  skipped: number;
  passed: number;
  failed: number;
  /** 带软断言警告的用例数（status 仍为 passed）。 */
  warned?: number;
  /** 断言计数缺失/非法的非隔离用例数；严格软门禁据此 fail closed。 */
  unknownAssertionCounters?: number;
  /** UI 核验计数（与功能通过/失败分开）。 */
  ui: UiSummary;
  /** 访问屏/契约屏 UI 覆盖账本；未跑 UI diff 时省略。 */
  uiCoverage?: UiCoverageSummary;
  /** 级联隔离摘要；未触发时省略。 */
  isolation?: SuiteIsolationSummary;
  /** 阻塞页度量（命中/恢复/阻塞失败）；无阻塞证据时省略。 */
  blockedMetrics?: SuiteBlockedMetrics;
  /** 连续旅程摘要；无 journey 时省略。 */
  journey?: SuiteJourneySummary;
  preflight: PreflightReport | null;
  apiErrorCatalog: { file: string; rules: number; errors: string[] } | null;
  cases: SuiteCaseResult[];
  error?: string;
}

export interface SuiteRunOptions {
  testsPath?: string;
  maxCases?: number;
  /** Only run these generated case ids (used by `--retry` diagnostics). */
  caseIds?: string[];
  /** 隔离用例集合（quarantine.json 生效项）：结果如实标注，门禁由调用方排除。 */
  quarantinedCaseIds?: Set<string>;
  stopOnFailure?: boolean;
  /** runner 进度回调：用例开始/结束（不作为断言，不阻断执行）。 */
  onCaseEvent?: (event: {
    phase: "start" | "finish";
    caseId: string;
    traceId: string | null;
    status: string;
    error?: string | null;
    index: number;
    total: number;
  }) => void | Promise<void>;
  /** 停止请求：每个用例边界检查（true → 停止后续用例，已执行结果保留；不再提交新用例）。 */
  shouldAbort?: () => boolean;
  deviceSerial?: string;
  lockedAppPackage?: string;
  /** 可选：Android APK/iOS IPA 的本地路径或 URL。
   * Android：套件开始前只安装一次（adb install -r -t），不再透传给 Artemis（其安装冲突会卸载清数据）；
   * iOS 真机：套件开始前安装一次（Appium installApp），用例内不再重复安装；
   * iOS 模拟器：不支持 app_path，跳过并告警（使用已安装应用）。 */
  appPath?: string;
  /** 测试注入：Android 安装函数；默认 adb install -r -t，失败即中止（绝不卸载/清数据）。 */
  installAndroidApp?: (
    env: NodeJS.ProcessEnv,
    serial: string,
    apkPath: string
  ) => Promise<{ ok: true; output?: string } | { ok: false; error: string }>;
  /** 测试注入：iOS 真机 IPA 安装函数；默认 Appium `mobile: installApp`。 */
  installIosApp?: (
    udid: string,
    ipaPath: string
  ) => Promise<{ ok: true } | { ok: false; error: string }>;
  /** secret 测试资料（alias→value）；用例 taskDesc/actions 中的 `<secret:alias>` 执行前替换。 */
  secrets?: SecretEntry[];
  regressionTaskId?: string | null;
  /** 任务级复位策略；缺省按项目 env / RESET_URL 推导。 */
  resetPolicy?: ResetPolicy | null;
  model?: string;
  /** Opt-in: compare screens visited by each case against per-screen design. */
  uiDiff?: boolean;
  /** Max screens per case for the opt-in UI diff (default 3). */
  uiDiffMax?: number;
  /** Opt-in narrow UI gate: non-quarantined `ui.status=failed` → batch exit 2; unverified does not block. */
  failOnUi?: boolean;
  /** Opt-in text-weight gate: non-quarantined `ui.textStyles.highConfidenceHeavier > 0` → exit 2. */
  failOnUiWeight?: boolean;
  /** Opt-in hard gate: non-quarantined cases with unresolved script assertions → exit 2. */
  failOnUnresolved?: boolean;
  /** Opt-in strict soft gate: non-quarantined soft assertion failures → exit 1. */
  failOnSoftAssertions?: boolean;
  /** 只读步骤事件（native structured）；回调异常不改变 verdict。 */
  onStepEvent?: (event: SuiteStepEvent) => void | Promise<void>;
  /** proxy/iOS LLM 轮询快照（只读）；回调异常不改变 verdict。 */
  onTracePoll?: (event: { traceId: string; status: string | null }) => void | Promise<void>;
  /** Session 证据上下文；缺省不写 session 扩展。 */
  session?: SuiteSessionContext;
  /** 测试注入：结构化设备边界（native iOS/Android 共用）；缺省按平台解析真实设备。 */
  structuredDevice?: StructuredDevice;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  scanTraceCrashes?: (input: { traceId: string; caseId: string }) => Promise<void>;
  journey?: JourneyPlan | null;
  observeJourneyScreen?: (input: {
    previousTraceId: string | null;
  }) => Promise<string | null> | string | null;
  openJourneyUrl?: (url: string) => Promise<{ ok: boolean; error?: string }>;
  executeJourneyWalk?: (
    steps: JourneyWalkStep[]
  ) => Promise<{ ok: boolean; error?: string }>;
  executeCaseImpl?: typeof executeCase;
  reset?: SuiteResetFn;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Match collected device logs against `.artemis/design/error-codes.json` (default true). */
  apiErrors?: boolean;
  /** Treat unhandled API errors as a case failure (default false: evidence only). */
  failOnApiErrors?: boolean;
  logcatCollector?: (request: {
    serial: string | null;
    windowStartMs: number;
    windowEndMs: number | null;
  }) => Promise<LogcatWindowResult>;
  iosLogCollector?: (request: IosLogWindowRequest) => Promise<LogcatWindowResult>;
  /** 测试注入：级联隔离探测（缺省按 Android 环境变量与项目规则构建；iOS 不启用）。 */
  blockedPageProbe?: BlockedPageProbe | null;
}

export interface SoftFailureCounts {
  /** 合法 soft 计数之和（非隔离用例）。 */
  soft: number;
  /** 断言计数缺失/非法的非隔离用例数；严格门禁必须 fail closed。 */
  unknown: number;
}

function isCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/** 非隔离软断言计数：只接受非负整数；缺失/非法计入 unknown，不以缺省 0 掩盖。 */
export function countSoftFailures(cases: readonly SuiteCaseResult[]): SoftFailureCounts {
  let soft = 0;
  let unknown = 0;
  for (const entry of cases) {
    if (entry.quarantined === true) continue;
    const failures = entry.assertionFailures;
    if (
      failures === null ||
      typeof failures !== "object" ||
      Array.isArray(failures) ||
      !isCounter((failures as { hard?: unknown }).hard) ||
      !isCounter((failures as { soft?: unknown }).soft)
    ) {
      unknown += 1;
      continue;
    }
    soft += failures.soft;
  }
  return { soft, unknown };
}

function hasBlockedEvidence(entry: SuiteCaseResult): boolean {
  return (
    (Array.isArray(entry.blockedPages) && entry.blockedPages.length > 0) ||
    entry.stalled !== undefined ||
    (Array.isArray(entry.blockedPageRecoveries) && entry.blockedPageRecoveries.length > 0)
  );
}

/** 阻塞页度量：无任何阻塞证据时返回 null（报告省略该字段，不伪造 0 命中）。 */
export function summarizeBlockedMetrics(
  cases: readonly SuiteCaseResult[]
): SuiteBlockedMetrics | null {
  let blockedCases = 0;
  let failed = 0;
  let blockedFailures = 0;
  let recoveryAttempts = 0;
  let recoverySucceeded = 0;
  let recoveryConfirmed = 0;
  let recoveryBlocked = 0;
  let recoveryUnverified = 0;
  for (const entry of cases) {
    const blocked = hasBlockedEvidence(entry);
    if (blocked) blockedCases += 1;
    if (entry.status !== "passed") {
      failed += 1;
      if (blocked) blockedFailures += 1;
    }
    if (Array.isArray(entry.blockedPageRecoveries)) {
      for (const recovery of entry.blockedPageRecoveries) {
        recoveryAttempts += 1;
        if (recovery.ok !== true) continue;
        recoverySucceeded += 1;
        if (recovery.verification === "confirmed") recoveryConfirmed += 1;
        else if (recovery.verification === "blocked") recoveryBlocked += 1;
        else recoveryUnverified += 1;
      }
    }
  }
  if (blockedCases === 0) return null;
  return {
    executed: cases.length,
    blockedCases,
    failed,
    blockedFailures,
    recoveryAttempts,
    recoverySucceeded,
    recoveryConfirmed,
    recoveryBlocked,
    recoveryUnverified
  };
}

interface FlowHintMeta {
  bounds?: ElementBounds;
  hints: Map<string, { nodeId?: string; bounds?: ElementBounds }>;
}

interface DesignContext {
  meta: Map<string, FlowHintMeta>;
  /** Design edge keys (`From → To`) for reverse-observation filtering. */
  edgeKeys: Set<string>;
  /** Screen-name matchers (normalized name + runtime hint texts). */
  screenMatchers: Array<{ name: string; normalizedTexts: string[] }>;
}

/** Design-side context from flows.json: hint metadata (nodeId + bounds),
 * design edge keys and screen text matchers for enrichment, OCR matching and
 * reverse (runtime-only) observations. Null when flows.json is missing or
 * unreadable (text-only path). */
function loadDesignContext(runtime: Runtime): DesignContext | null {
  const graph = loadDesignFlowGraph(runtime.configDirAbs, {
    flowsPath: designFlowsPath(runtime)
  });
  if (!graph) return null;
  try {
    const meta = new Map<string, FlowHintMeta>();
    const screenMatchers: DesignContext["screenMatchers"] = [];
    for (const screen of graph.screens) {
      const hints = new Map<string, { nodeId?: string; bounds?: ElementBounds }>();
      const normalizedTexts = new Set<string>([normalizeElementLabel(screen.name)]);
      for (const hint of screen.textHints) {
        if (hint.textClass !== "runtime-text") continue;
        const key = normalizeElementLabel(hint.text);
        if (key !== "") normalizedTexts.add(key);
        if (!hints.has(key)) {
          hints.set(key, {
            ...(hint.nodeId ? { nodeId: hint.nodeId } : {}),
            ...(hint.bounds ? { bounds: hint.bounds } : {})
          });
        }
      }
      meta.set(screen.name, {
        ...(screen.bounds ? { bounds: screen.bounds } : {}),
        hints
      });
      screenMatchers.push({
        name: screen.name,
        normalizedTexts: [...normalizedTexts].filter((text) => text !== "")
      });
    }
    const edgeKeys = new Set<string>();
    for (const edge of graph.edges) {
      if (!edge.to || edge.from.name === edge.to.name) continue;
      edgeKeys.add(`${edge.from.name} → ${edge.to.name}`);
    }
    return { meta, edgeKeys, screenMatchers };
  } catch {
    return null;
  }
}

/** Best design screen for an observed text summary: the screen matching the
 * most of its own texts (name + runtime hints) as substrings; ties or no match
 * yield null (no guessing). */
function bestScreenForSummary(
  summary: string,
  matchers: DesignContext["screenMatchers"]
): string | null {
  const normalized = normalizeElementLabel(summary);
  if (normalized === "") return null;
  let best: { name: string; count: number } | null = null;
  let tie = false;
  for (const matcher of matchers) {
    const count = matcher.normalizedTexts.filter((text) => normalized.includes(text)).length;
    if (count === 0) continue;
    if (!best || count > best.count) {
      best = { name: matcher.name, count };
      tie = false;
    } else if (count === best.count) {
      tie = true;
    }
  }
  return best && !tie ? best.name : null;
}

function observedSummariesFromRunSteps(run: unknown): string[] {
  if (!run || typeof run !== "object" || Array.isArray(run)) return [];
  const steps = (run as { steps?: unknown }).steps;
  if (!Array.isArray(steps)) return [];
  const summaries: string[] = [];
  for (const step of steps) {
    if (!step || typeof step !== "object" || Array.isArray(step)) continue;
    const screen = (step as { screen?: unknown }).screen;
    if (typeof screen === "string" && screen.trim() !== "") summaries.push(screen);
  }
  return summaries;
}

function adjacentTransitions(summaries: string[]): Array<{ from: string; to: string }> {
  const compressed: string[] = [];
  for (const summary of summaries) {
    const last = compressed[compressed.length - 1];
    if (last === undefined || normalizeElementLabel(last) !== normalizeElementLabel(summary)) {
      compressed.push(summary);
    }
  }
  const transitions: Array<{ from: string; to: string }> = [];
  for (let index = 1; index < compressed.length; index += 1) {
    transitions.push({ from: compressed[index - 1]!, to: compressed[index]! });
  }
  return transitions;
}

/** Record transitions with no design counterpart (evidence-only, never fed to
 * generation; idempotent per trace). */
function ingestRuntimeOnly(
  runtime: Runtime,
  traceId: string,
  at: string,
  design: DesignContext | null,
  transitions: Array<{ from: string; to: string }>
): void {
  if (!design || transitions.length === 0) return;
  const seen = new Set<string>();
  const observations: Array<{ from: string; to: string; traceId: string }> = [];
  for (const transition of transitions) {
    const from = bestScreenForSummary(transition.from, design.screenMatchers);
    const to = bestScreenForSummary(transition.to, design.screenMatchers);
    if (!from || !to || from === to) continue;
    const key = `${from} → ${to}`;
    if (seen.has(key) || design.edgeKeys.has(key)) continue;
    seen.add(key);
    observations.push({ from, to, traceId });
  }
  if (observations.length === 0) return;
  const asset = loadReconciliation(runtimeDesignDir(runtime));
  const result = applyRuntimeOnlyObservations(asset, observations, at);
  if (result.applied > 0) saveReconciliation(runtimeDesignDir(runtime), result.asset);
}

interface ElementDesignHintLike {
  text: string;
  nodeId?: string;
  bounds?: ElementBounds;
}

/** Shared design-side enrichment for element discovery (iOS + Android paths). */
function buildElementDesigns(
  hintScreens: Array<{ screen: string; hints: string[] }>,
  hintMeta: Map<string, FlowHintMeta> | null
): Array<{ screen: string; bounds?: ElementBounds; hints: Array<string | ElementDesignHintLike> }> {
  return hintScreens.map(({ screen, hints }) => {
    const meta = hintMeta?.get(screen);
    return {
      screen,
      ...(meta?.bounds ? { bounds: meta.bounds } : {}),
      hints: hints.map((text) => {
        const info = meta?.hints.get(normalizeElementLabel(text));
        return info ? { text, ...info } : text;
      })
    };
  });
}

/** Android/Linux traces: read `data_engine.db` OCR labels + normalized taps and
 * feed the same reconciliation/element discovery as the iOS path. Exploration
 * hits are derived deterministically: a target screen counts as reached when
 * any of its design runtime texts (flows.json) or its name appears as an OCR
 * label; observed transitions without a design counterpart become
 * runtime-only reconciliation entries. Best-effort: missing DB or Node < 22.5
 * (`node:sqlite`) degrades to no discovery. */
async function ingestAndroidObservations(
  runtime: Runtime,
  traceId: string,
  testCase: GeneratedCase,
  at: string
): Promise<void> {
  const observations = await readAndroidTraceObservations(
    path.join(path.dirname(runtime.traceDir(traceId)), "data_engine.db"),
    traceId
  );
  if (!observations) return;
  const design = loadDesignContext(runtime);
  const hintMeta = design?.meta ?? null;
  if (testCase.exploreSteps.length > 0) {
    const normalizedLabels = new Set(observations.labels.map((label) => normalizeElementLabel(label)));
    const hitIndexes = testCase.exploreSteps
      .filter((step) => {
        const meta = hintMeta?.get(step.screen);
        const designTexts = meta ? [...meta.hints.keys()] : [];
        return (
          designTexts.some((text) => normalizedLabels.has(text)) ||
          normalizedLabels.has(normalizeElementLabel(step.screen))
        );
      })
      .map((step) => step.index);
    if (hitIndexes.length > 0) {
      ingestExplorationObservations({
        configDirAbs: runtimeDesignDir(runtime),
        traceId,
        at,
        screens: testCase.screens,
        exploreSteps: testCase.exploreSteps,
        hitIndexes
      });
    }
  }
  if (testCase.hintScreens.length > 0) {
    recordElementObservations(
      runtimeDesignDir(runtime),
      {
        designs: buildElementDesigns(testCase.hintScreens, hintMeta),
        observedLabels: observations.labels,
        observedTaps: observations.taps
      },
      at,
      traceId
    );
  }
  ingestRuntimeOnly(
    runtime,
    traceId,
    at,
    design,
    observations.transitions.map((transition) => ({
      from: transition.fromLabels.join(" | "),
      to: transition.toLabels.join(" | ")
    }))
  );
}

/** 对账摄取（iOS 经 run.json / Android 经 data_engine.db）：终端且用例含探索/提示屏时调用。 */
async function ingestTraceObservations(
  runtime: Runtime,
  testCase: GeneratedCase,
  traceId: string,
  at: string
): Promise<void> {
  if (isIosTraceDir(runtime.traceDir(traceId), traceId)) {
    try {
      const run = readIosRunPayload(runtime.traceDir(traceId));
      if (!run) throw new Error("run.json 不可读");
      const design = loadDesignContext(runtime);
      if (testCase.exploreSteps.length > 0) {
        ingestExplorationObservations({
          configDirAbs: runtimeDesignDir(runtime),
          traceId,
          at,
          screens: testCase.screens,
          exploreSteps: testCase.exploreSteps,
          hitIndexes: hitsFromRunSteps(run)
        });
      }
      if (testCase.hintScreens.length > 0) {
        recordElementObservations(
          runtimeDesignDir(runtime),
          {
            designs: buildElementDesigns(testCase.hintScreens, design?.meta ?? null),
            observedLabels: observedLabelsFromRunSteps(run),
            observedTaps: observedTapsFromRunSteps(run, runtime.traceDir(traceId))
          },
          at,
          traceId
        );
      }
      ingestRuntimeOnly(
        runtime,
        traceId,
        at,
        design,
        adjacentTransitions(observedSummariesFromRunSteps(run))
      );
    } catch (error) {
      logWarn(`对账摄取失败（${traceId}）：${errorMessage(error)}`);
    }
  } else {
    try {
      await ingestAndroidObservations(runtime, traceId, testCase, at);
    } catch (error) {
      logWarn(`对账摄取失败（${traceId}）：${errorMessage(error)}`);
    }
  }
}

function uiContractScreens(runtime: Runtime): UiScreenRef[] {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(designDir(runtimeDesignDir(runtime)), "ui-contract.json"), "utf-8")
    ) as {
      screens?: Array<{
        id?: unknown;
        name?: unknown;
        presentation?: unknown;
        parentScreenId?: unknown;
      }>;
    };
    if (!Array.isArray(parsed.screens)) return [];
    return parsed.screens
      .filter(
        (screen): screen is {
          id: string;
          name: string;
          presentation?: unknown;
          parentScreenId?: unknown;
        } =>
          typeof screen?.id === "string" &&
          screen.id !== "" &&
          typeof screen?.name === "string"
      )
      .map((screen) => ({
        id: screen.id,
        name: screen.name,
        presentation: screen.presentation === "state" ? "state" : "screen",
        ...(typeof screen.parentScreenId === "string"
          ? { parentScreenId: screen.parentScreenId }
          : {})
      }));
  } catch {
    return [];
  }
}

function emptySuiteReport(testsPath: string, error: string): SuiteRunReport {
  return {
    ok: false,
    testsPath,
    total: 0,
    executed: 0,
    skipped: 0,
    passed: 0,
    failed: 0,
    warned: 0,
    unknownAssertionCounters: 0,
    ui: { passed: 0, failed: 0, unverified: 0, notApplicable: 0 },
    preflight: null,
    apiErrorCatalog: null,
    cases: [],
    error
  };
}

interface BlockedRecoveryHit {
  ruleId: string;
  kind: BlockedPageKind;
  summary: string;
}

/** 阻塞失败后先复位一次再探测：仍命中阻塞页才返回命中信息（级联隔离依据）；
 * 恢复或探测降级返回 null（不基于降级信号判设备不可用）。 */
async function probeAfterBlockedFailure(input: {
  resetFn: SuiteResetFn;
  device: IosDevice | null;
  serial: string;
  appPackage: string | null;
  probe: BlockedPageProbe;
  env: NodeJS.ProcessEnv;
  resetPolicy: ResetPolicy | null;
  now: () => number;
}): Promise<BlockedRecoveryHit | null> {
  if (input.appPackage !== null) {
    try {
      await input.resetFn(
        { packageName: input.appPackage, serial: input.serial },
        {
          ...(input.device !== null ? { device: input.device } : {}),
          env: {
            ...input.env,
            ...(input.resetPolicy === null ? {} : { AOS_RESET_POLICY: input.resetPolicy })
          }
        }
      );
    } catch (error) {
      logWarn(`级联隔离复位失败：${errorMessage(error)}`);
    }
  }
  let probed: Awaited<ReturnType<BlockedPageProbe>>;
  try {
    probed = await input.probe({ serial: input.serial, nowMs: input.now() });
  } catch (error) {
    logWarn(`级联隔离探测失败：${errorMessage(error)}`);
    return null;
  }
  if (probed.status === "unavailable") {
    logWarn(`级联隔离探测降级：${probed.reason}`);
    return null;
  }
  if (probed.observation === null) return null;
  return {
    ruleId: probed.observation.ruleId,
    kind: probed.observation.kind,
    summary: probed.observation.summary
  };
}

function traceHasNoSuccessfulSteps(runtime: Runtime, traceId: string | null): boolean {
  if (traceId === null) return false;
  const dir = runtime.traceDir(traceId);
  for (const name of ["run.json", "native-ios.json", "native-android.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, name), "utf-8")) as {
        steps?: unknown;
      };
      if (!Array.isArray(parsed.steps)) continue;
      const successful = parsed.steps.filter((raw) => {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
        const status = (raw as { status?: unknown }).status;
        return (
          status === undefined ||
          status === "passed" ||
          status === "completed" ||
          status === "warning"
        );
      }).length;
      return successful === 0;
    } catch {
      continue;
    }
  }
  return false;
}

async function defaultJourneyWalk(
  device: StructuredDevice,
  steps: JourneyWalkStep[]
): Promise<{ ok: boolean; error?: string }> {
  for (const step of steps) {
    if (step.action === "wait") continue;
    if (step.action === "back") return { ok: false, error: "back-unsupported" };
    const target = (step.targetText ?? "").trim().toLowerCase().replace(/\s+/g, "");
    if (target === "") return { ok: false, error: "target-missing" };
    const nodes = await device.nodes();
    const match = nodes.find((node) => {
      const values = [node.label ?? "", node.value ?? ""].map((value) =>
        value.trim().toLowerCase().replace(/\s+/g, "")
      );
      return values.some((value) => value !== "" && (value === target || value.includes(target)));
    });
    if (match === undefined) {
      return { ok: false, error: `target-not-found:${step.targetText ?? ""}` };
    }
    const rect = match.rect;
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return { ok: false, error: "target-bounds-invalid" };
    }
    await device.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
  }
  return { ok: true };
}

function journeyCaseMatches(
  planCase: { caseRef: string; displayId: string | null },
  testCase: { id: string; displayId?: string | null; semanticId?: string | null }
): boolean {
  const keys = new Set(
    [testCase.id, testCase.displayId ?? "", testCase.semanticId ?? ""]
      .map((value) => value.trim().toLowerCase())
      .filter((value) => value !== "")
  );
  return [planCase.caseRef, planCase.displayId ?? ""]
    .map((value) => value.trim().toLowerCase())
    .some((value) => value !== "" && keys.has(value));
}

function findJourneyCaseIndex(
  plan: JourneyPlan,
  testCase: { id: string; displayId?: string | null; semanticId?: string | null }
): number {
  return plan.cases.findIndex((entry) => journeyCaseMatches(entry, testCase));
}

export async function runGeneratedTests(
  runtime: Runtime,
  options: SuiteRunOptions = {}
): Promise<SuiteRunReport> {
  const defaultTestsPath = path.join(designDir(runtime.configDirAbs), "tests.json");
  const testsPath = options.testsPath
    ? path.resolve(runtime.project.rootDir, options.testsPath)
    : defaultTestsPath;
  let cases = loadGeneratedCases(runtime.configDirAbs, {
    testsPath,
    ...(options.maxCases !== undefined ? { maxCases: options.maxCases } : {})
  });
  if (!cases) {
    return emptySuiteReport(testsPath, `无法读取用例文件：${testsPath}`);
  }
  if (options.caseIds && options.caseIds.length > 0) {
    const wanted = new Set(options.caseIds);
    cases = cases.filter((testCase) => wanted.has(testCase.id));
  }
  if (options.journey !== undefined && options.journey !== null) {
    const remaining = [...cases];
    const ordered: typeof cases = [];
    for (const planCase of options.journey.cases) {
      const index = remaining.findIndex((testCase) =>
        journeyCaseMatches(planCase, testCase as unknown as {
          id: string;
          displayId?: string | null;
          semanticId?: string | null;
        })
      );
      if (index >= 0) ordered.push(...remaining.splice(index, 1));
    }
    ordered.push(...remaining);
    cases = ordered;
  }

  const preflight = preflightGeneratedTests(runtime.configDirAbs, {
    testsPath,
    flowsPath: designFlowsPath(runtime)
  });
  const serial = options.deviceSerial ?? null;
  const serialKind = serial !== null ? classifyIosSerial(serial) : null;
  const resetFn = options.reset ?? suiteResetFor(serial);
  const runEnv =
    typeof runtime.iosEnvironment === "function" ? runtime.iosEnvironment() : process.env;
  const cascadeIsolationEnabled = (runEnv.AOS_CASCADE_ISOLATION ?? "1").trim() !== "0";
  const blockedPageProbe: BlockedPageProbe | null =
    options.blockedPageProbe !== undefined
      ? options.blockedPageProbe
      : serial !== null && serialKind === null && blockedPageProbeEnabled(runEnv)
        ? createAndroidBlockedPageProbe({
            rootDir: runtime.project.rootDir,
            appPackage: options.lockedAppPackage ?? null,
            env: runEnv,
            onWarning: (message) => logWarn(`阻塞页规则：${message}`)
          })
        : null;
  let iosDeviceWda: IosDevice | null = null;
  if (serialKind === "device" && options.reset === undefined) {
    try {
      iosDeviceWda = await runtime.iosDevice(serial!);
    } catch {
      iosDeviceWda = null;
    }
  }
  let journeyDevicePromise: Promise<StructuredDevice | null> | null = null;
  const journeyDevice = (): Promise<StructuredDevice | null> => {
    if (journeyDevicePromise !== null) return journeyDevicePromise;
    journeyDevicePromise = (async () => {
      if (options.structuredDevice !== undefined && options.structuredDevice !== null) {
        return options.structuredDevice;
      }
      if (serial === null) return null;
      if (serialKind !== null) {
        if (iosDeviceWda !== null) return iosDeviceWda as unknown as StructuredDevice;
        try {
          return (await runtime.iosDevice(serial)) as unknown as StructuredDevice;
        } catch {
          return null;
        }
      }
      try {
        return createAdbAndroidDevice(serial, { env: runEnv });
      } catch {
        return null;
      }
    })();
    return journeyDevicePromise;
  };
  const defaultOpenJourneyUrl = async (
    url: string
  ): Promise<{ ok: boolean; error?: string }> => {
    const device = await journeyDevice();
    if (device === null) return { ok: false, error: "journey-device-unavailable" };
    try {
      await device.openUrl(url);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  };
  const defaultExecuteJourneyWalk = async (
    steps: JourneyWalkStep[]
  ): Promise<{ ok: boolean; error?: string }> => {
    const device = await journeyDevice();
    if (device === null) return { ok: false, error: "journey-device-unavailable" };
    return await defaultJourneyWalk(device, steps);
  };
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const pollTimeoutMs =
    options.pollTimeoutMs ??
    (() => {
      const raw = Number((process.env.AOS_SUITE_CASE_TIMEOUT_MS ?? "").trim());
      return Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : DEFAULT_POLL_TIMEOUT_MS;
    })();
  const apiCatalog = options.apiErrors === false ? null : loadApiErrorCatalog(runtimeDesignDir(runtime));
  const collectLogcat =
    options.logcatCollector ?? ((request) => new AdbLogcatCollector().collect(request));
  const collectIosLogs =
    options.iosLogCollector ?? ((request) => new IosLogCollector().collect(request));

  // Android 只在这里安装一次：Artemis 的 adbutils 在版本/签名冲突时会先卸载再装，
  // 等同清空 app 数据；套件内任何用例都不再携带 app_path。
  let caseAppPath = options.appPath ?? null;
  if (caseAppPath !== null && serial !== null && serialKind === null) {
    let localPath = caseAppPath;
    if (/^https?:\/\//i.test(localPath)) {
      const materialized = await materializeAppPathUrl({
        appPath: localPath,
        cacheDir: path.join(runtime.project.rootDir, ".artemis", "cache", "apps")
      });
      if (!materialized.ok) {
        return emptySuiteReport(
          testsPath,
          `Android app_path 下载失败（不会回退到 Artemis 安装）：${materialized.error}`
        );
      }
      localPath = materialized.path;
    }
    const install = options.installAndroidApp ?? adbInstallAndroidApk;
    const installed = await install(process.env, serial, localPath);
    if (!installed.ok) {
      return emptySuiteReport(
        testsPath,
        `Android 安装失败（不会卸载/清空应用数据）：${installed.error}`
      );
    }
    caseAppPath = null;
  }

  // iOS 真机：IPA 只在套件开始前安装一次；逐例重新安装 76MB 级 IPA 会让套件不可用。
  if (caseAppPath !== null && serial !== null && serialKind === "device") {
    const install =
      options.installIosApp ?? ((udid: string, ipa: string) => runtime.iosWda().installIpa(udid, ipa));
    const installed = await install(serial, caseAppPath);
    if (!installed.ok) {
      return emptySuiteReport(
        testsPath,
        `iOS 安装失败（${serial}）：${installed.error}${iosBuildFailureHint(installed.error)}`
      );
    }
    caseAppPath = null;
  }
  // iOS 模拟器不支持 app_path（tool-entry 会拒绝）；按已安装应用执行。
  if (caseAppPath !== null && serialKind === "simulator") {
    logWarn(`iOS 模拟器不支持 app_path，已跳过安装：${caseAppPath}`);
    caseAppPath = null;
  }

  const results: SuiteCaseResult[] = [];
  let submitted = 0;
  let firstSubmitError: string | null = null;
  let isolation: SuiteIsolationSummary | null = null;
  const journey = options.journey ?? null;
  const runCase = options.executeCaseImpl ?? executeCase;
  let degraded = false;
  let consecutiveBootCrashes = 0;
  const blockedByBootCrashLoop: string[] = [];
  let bootCrashLoopTripped = false;

  for (const [index, testCase] of cases.entries()) {
    if (options.shouldAbort?.() === true) break;
    if (isolation !== null) break;
    if (bootCrashLoopTripped) break;
    const quarantined = options.quarantinedCaseIds?.has(testCase.id) === true;
    await options.onCaseEvent?.({
      phase: "start",
      caseId: testCase.id,
      traceId: null,
      status: "running",
      index: index + 1,
      total: cases.length
    });

    const jIndex =
      journey === null
        ? -1
        : findJourneyCaseIndex(journey, testCase as unknown as {
            id: string;
            displayId?: string | null;
            semanticId?: string | null;
          });
    const journeyActive = journey !== null && jIndex >= 0;
    const planCase = journeyActive ? journey!.cases[jIndex]! : null;
    const transition = journeyActive ? (journey!.transitions[jIndex] ?? null) : null;
    let enteredFrom: SuiteJourneyResult["enteredFrom"] = "reset";
    let skipReset = false;
    let resetReason: string | null = null;
    let fallbackReason: string | null = null;
    let transitionWindow: { startMs: number; endMs: number } | null = null;
    if (journeyActive) {
      const observe = async (): Promise<string | null> => {
        if (options.observeJourneyScreen === undefined) return null;
        try {
          return await options.observeJourneyScreen({
            previousTraceId: results.at(-1)?.traceId ?? null
          });
        } catch {
          return null;
        }
      };
      if (jIndex === 0) {
        enteredFrom = "start";
        resetReason = transition?.reason ?? "initial-launch";
      } else if (degraded) {
        enteredFrom = "reset";
        resetReason = "degraded-after-unplanned-reset";
      } else if (transition === null) {
        enteredFrom = "reset";
        resetReason = "missing-transition";
      } else if (transition.kind === "reset") {
        enteredFrom = "reset";
        resetReason = transition.reason;
      } else if (transition.kind === "stay") {
        const windowStart = now();
        const observed = await observe();
        transitionWindow = { startMs: windowStart, endMs: now() };
        if (observed !== null && transition.toScreenId !== null && observed === transition.toScreenId) {
          enteredFrom = "stay";
          skipReset = true;
        } else {
          enteredFrom = "reset";
          resetReason = "screen-drift";
          fallbackReason = observed === null ? "screen-unrecognized" : "screen-mismatch";
          degraded = true;
        }
      } else if (transition.kind === "deep-link") {
        const urlStep = transition.steps.find(
          (step): step is Extract<JourneyTransitionStep, { action: "openUrl" }> =>
            step.action === "openUrl"
        );
        const windowStart = now();
        if (urlStep === undefined) {
          enteredFrom = "reset";
          resetReason = "deep-link-failed";
          fallbackReason = "open-url-unavailable";
          degraded = true;
        } else {
          let opened: { ok: boolean; error?: string };
          try {
            opened = await (options.openJourneyUrl ?? defaultOpenJourneyUrl)(urlStep.url);
          } catch (error) {
            opened = { ok: false, error: errorMessage(error) };
          }
          transitionWindow = { startMs: windowStart, endMs: now() };
          if (!opened.ok) {
            enteredFrom = "reset";
            resetReason = "deep-link-failed";
            fallbackReason = opened.error ?? null;
            degraded = true;
          } else {
            const observed = await observe();
            if (
              observed !== null &&
              transition.toScreenId !== null &&
              observed === transition.toScreenId
            ) {
              enteredFrom = "deep-link";
              skipReset = true;
            } else {
              enteredFrom = "reset";
              resetReason = "deep-link-unverified";
              fallbackReason = observed === null ? "screen-unrecognized" : "screen-mismatch";
              degraded = true;
            }
          }
        }
      } else if (transition.kind === "walk") {
        const windowStart = now();
        const actualEngine =
          (testCase as unknown as { engine?: string | null }).engine ?? planCase?.engine ?? null;
        if (planCase?.engine !== "native" || (actualEngine !== undefined && actualEngine !== null && actualEngine !== "native")) {
          enteredFrom = "reset";
          resetReason = "walk-unsupported";
          degraded = true;
        } else {
          const walkSteps = transition.steps.flatMap((step): JourneyWalkStep[] => {
            if (step.action === "openUrl") return [];
            return [
              {
                action: step.action,
                ...(step.edgeId === undefined ? {} : { edgeId: step.edgeId }),
                ...(step.targetText === undefined ? {} : { targetText: step.targetText }),
                ...(step.toScreenId === undefined ? {} : { toScreenId: step.toScreenId })
              }
            ];
          });
          let walked: { ok: boolean; error?: string };
          try {
            walked = await (options.executeJourneyWalk ?? defaultExecuteJourneyWalk)(walkSteps);
          } catch (error) {
            walked = { ok: false, error: errorMessage(error) };
          }
          transitionWindow = { startMs: windowStart, endMs: now() };
          if (!walked.ok) {
            enteredFrom = "reset";
            resetReason = "walk-failed";
            fallbackReason = walked.error ?? null;
            degraded = true;
          } else {
            const observed = await observe();
            if (
              observed !== null &&
              transition.toScreenId !== null &&
              observed === transition.toScreenId
            ) {
              enteredFrom = "walk";
              skipReset = true;
            } else {
              enteredFrom = "reset";
              resetReason = "walk-unverified";
              fallbackReason = observed === null ? "screen-unrecognized" : "screen-mismatch";
              degraded = true;
            }
          }
        }
      }
    }

    const caseContext = {
      runtime,
      model: options.model ?? null,
      deviceSerial: options.deviceSerial ?? null,
      lockedAppPackage: options.lockedAppPackage ?? null,
      appPath: caseAppPath,
      secrets: options.secrets,
      regressionTaskId: options.regressionTaskId ?? null,
      resetPolicy: options.resetPolicy ?? null,
      quarantined,
      failOnApiErrors: options.failOnApiErrors === true,
      apiCatalog,
      resetFn,
      iosDeviceWda,
      sleep,
      now,
      pollIntervalMs,
      pollTimeoutMs,
      shouldAbort: options.shouldAbort,
      collectLogcat,
      collectIosLogs,
      ...(blockedPageProbe === null && options.blockedPageProbe === undefined
        ? {}
        : { blockedPageProbe }),
      ...(options.onStepEvent === undefined ? {} : { onStepEvent: options.onStepEvent }),
      ...(options.onTracePoll === undefined ? {} : { onTracePoll: options.onTracePoll }),
      ...(options.session === undefined ? {} : { session: options.session }),
      ...(options.structuredDevice === undefined
        ? {}
        : { structuredDevice: options.structuredDevice }),
      ...(options.scanTraceCrashes === undefined
        ? {}
        : { scanTraceCrashes: options.scanTraceCrashes }),
      ...(journeyActive ? { skipReset } : {})
    };

    let outcome = await runCase(testCase, caseContext);
    let independentRerun: SuiteJourneyResult["independentRerun"];
    let suspectedStateDependency = false;
    let continuation: SuiteJourneyResult["continuation"];
    if (
      journeyActive &&
      (enteredFrom === "stay" || enteredFrom === "deep-link" || enteredFrom === "walk") &&
      outcome.result.status !== "passed"
    ) {
      continuation = {
        status: outcome.result.status,
        traceId: outcome.result.traceId ?? null
      };
      let rerunOutcome: typeof outcome;
      try {
        rerunOutcome = await runCase(testCase, { ...caseContext, skipReset: false });
      } catch (error) {
        const message = errorMessage(error);
        rerunOutcome = {
          result: {
            ...outcome.result,
            status: "submit-error",
            error: message,
            traceId: null
          },
          submitted: false,
          submitError: message,
          terminal: true
        };
      }
      const rerunPassed = rerunOutcome.result.status === "passed";
      independentRerun = {
        status: rerunPassed ? "passed" : "failed",
        traceId: rerunOutcome.result.traceId ?? null
      };
      suspectedStateDependency = rerunPassed;
      outcome = rerunOutcome;
    }

    if (journeyActive && journey !== null && planCase !== null) {
      const traceId = outcome.result.traceId ?? null;
      const caseCrashes = traceId === null ? [] : crashesForTrace(runtime, traceId);
      const foregroundLost = outcome.result.stalled?.kind === "foreground-lost";
      const processLoss = classifyProcessLoss({
        crashSignals: caseCrashes,
        foregroundLost
      });
      const transitionCrashes =
        transitionWindow === null
          ? []
          : listTransitionCrashes(runtime, {
              deviceSerial: options.deviceSerial ?? null,
              startMs: transitionWindow.startMs,
              endMs: transitionWindow.endMs
            });
      const journeyResult: SuiteJourneyResult = {
        journeyId: journey.id,
        index: jIndex,
        enteredFrom,
        transitionSteps: transition?.steps.length ?? 0,
        resetReason,
        fallbackReason,
        ...(suspectedStateDependency ? { suspectedStateDependency: true } : {}),
        ...(independentRerun === undefined ? {} : { independentRerun }),
        ...(continuation === undefined ? {} : { continuation }),
        ...(caseCrashes.length > 0 ? { caseCrashes } : {}),
        ...(transitionCrashes.length > 0 ? { transitionCrashes } : {}),
        ...(processLoss === null ? {} : { processLoss })
      };
      outcome.result.journey = journeyResult;
      const unexpectedLoss =
        caseCrashes.length > 0 ||
        transitionCrashes.length > 0 ||
        (outcome.result.blockedPages?.length ?? 0) > 0 ||
        outcome.result.stalled !== undefined ||
        processLoss !== null;
      if (
        (enteredFrom === "stay" || enteredFrom === "deep-link" || enteredFrom === "walk") &&
        (unexpectedLoss || independentRerun !== undefined)
      ) {
        degraded = true;
      }
      if (
        (enteredFrom === "reset" || enteredFrom === "start") &&
        outcome.result.status !== "passed" &&
        caseCrashes.length > 0 &&
        (outcome.result.assertionFailures?.hard ?? 0) === 0 &&
        (outcome.result.assertionFailures?.soft ?? 0) === 0 &&
        (transition?.steps.length ?? 0) === 0 &&
        traceHasNoSuccessfulSteps(runtime, outcome.result.traceId ?? null)
      ) {
        consecutiveBootCrashes += 1;
      } else {
        consecutiveBootCrashes = 0;
      }
      if (consecutiveBootCrashes >= 3) {
        bootCrashLoopTripped = true;
        if (index + 1 < cases.length) {
          blockedByBootCrashLoop.push(...cases.slice(index + 1).map((entry) => entry.id));
        }
      }
    }

    if (outcome.submitted) submitted += 1;
    if (outcome.submitError && !firstSubmitError) firstSubmitError = outcome.submitError;
    await options.onCaseEvent?.({
      phase: "finish",
      caseId: testCase.id,
      traceId: outcome.result.traceId ?? null,
      status: outcome.result.status,
      error: outcome.result.error ?? outcome.submitError ?? null,
      index: index + 1,
      total: cases.length
    });
    if (!outcome.result.ui && options.uiDiff === true && outcome.result.traceId) {
      try {
        outcome.result.ui = await autoCheckUi(runtime, {
          traceId: outcome.result.traceId,
          screens: testCase.screens,
          deviceSerial: options.deviceSerial ?? null,
          maxScreens: options.uiDiffMax
        });
      } catch (error) {
        logWarn(`UI 自动比对失败（${testCase.id}）: ${errorMessage(error)}`);
      }
    }
    if (!outcome.result.ui) {
      const hasContract = fs.existsSync(
        path.join(designDir(runtimeDesignDir(runtime)), "ui-contract.json")
      );
      outcome.result.ui = unverifiedUi(hasContract ? "ui-check-not-run" : "no-ui-contract");
    }
    results.push(outcome.result);
    if (
      isolation === null &&
      cascadeIsolationEnabled &&
      blockedPageProbe !== null &&
      serial !== null &&
      index + 1 < cases.length &&
      outcome.result.status !== "passed" &&
      ((outcome.result.blockedPages?.length ?? 0) > 0 || outcome.result.stalled !== undefined)
    ) {
      const hit = await probeAfterBlockedFailure({
        resetFn,
        device: iosDeviceWda,
        serial,
        appPackage: options.lockedAppPackage ?? null,
        probe: blockedPageProbe,
        env: runEnv,
        resetPolicy: options.resetPolicy ?? null,
        now
      });
      if (hit !== null) {
        isolation = {
          caseId: testCase.id,
          ruleId: hit.ruleId,
          kind: hit.kind,
          summary: hit.summary,
          deviceSerial: serial,
          skippedCaseIds: cases.slice(index + 1).map((entry) => entry.id)
        };
        logWarn(
          `级联隔离：用例 ${testCase.id} 阻塞失败且复位后仍命中阻塞页（${hit.ruleId}：${hit.summary}），跳过剩余 ${isolation.skippedCaseIds.length} 条用例`
        );
      }
    }
    if (
      outcome.terminal &&
      outcome.result.traceId !== null &&
      (testCase.exploreSteps.length > 0 || testCase.hintScreens.length > 0)
    ) {
      const at = new Date(now()).toISOString();
      await ingestTraceObservations(runtime, testCase, outcome.result.traceId, at);
    }
    if (bootCrashLoopTripped) break;
    if (options.stopOnFailure && outcome.result.status !== "passed") break;
  }

  const journeySummary =
    journey === null
      ? undefined
      : (() => {
          const summary: SuiteJourneySummary = {
            id: journey.id,
            feature: journey.feature,
            launches: 0,
            stay: 0,
            deepLink: 0,
            walk: 0,
            reset: 0,
            fallbackResets: 0,
            suspectedStateDependencies: 0,
            caseCrashes: 0,
            transitionCrashes: 0,
            blockedByBootCrashLoop: [...blockedByBootCrashLoop],
            ...(bootCrashLoopTripped ? { bootCrashLoopTripped: true } : {})
          };
          const fallbackReasons = new Set([
            "screen-drift",
            "deep-link-failed",
            "deep-link-unverified",
            "walk-failed",
            "walk-unverified"
          ]);
          for (const entry of results) {
            const value = entry.journey;
            if (value === undefined) continue;
            if (value.enteredFrom === "start" || value.enteredFrom === "reset") {
              summary.launches += 1;
            }
            if (value.enteredFrom === "stay") summary.stay += 1;
            else if (value.enteredFrom === "deep-link") summary.deepLink += 1;
            else if (value.enteredFrom === "walk") summary.walk += 1;
            else if (value.enteredFrom === "reset") summary.reset += 1;
            if (value.resetReason !== null && fallbackReasons.has(value.resetReason)) {
              summary.fallbackResets += 1;
            }
            if (value.suspectedStateDependency === true) {
              summary.suspectedStateDependencies += 1;
            }
            summary.caseCrashes += value.caseCrashes?.length ?? 0;
            summary.transitionCrashes += value.transitionCrashes?.length ?? 0;
          }
          return summary;
        })();

  const passed = results.filter((entry) => entry.status === "passed").length;
  const failed = results.length - passed;
  const warned = results.filter(
    (entry) => entry.executionVerdict === "passed-with-warnings"
  ).length;
  const softCounters = countSoftFailures(results);
  const ok = submitted > 0;
  const uiCoverage = summarizeUiCoverage(results, uiContractScreens(runtime));
  const blockedMetrics = summarizeBlockedMetrics(results);
  const report: SuiteRunReport = {
    ok,
    testsPath,
    total: cases.length,
    executed: results.length,
    skipped: cases.length - results.length,
    passed,
    failed,
    warned,
    unknownAssertionCounters: softCounters.unknown,
    ui: summarizeUi(results),
    ...(uiCoverage === null ? {} : { uiCoverage }),
    ...(isolation === null ? {} : { isolation }),
    ...(blockedMetrics === null ? {} : { blockedMetrics }),
    ...(journeySummary === undefined ? {} : { journey: journeySummary }),
    preflight,
    apiErrorCatalog: apiCatalog
      ? { file: apiCatalog.file, rules: apiCatalog.rules.size, errors: apiCatalog.errors }
      : null,
    cases: results
  };
  if (!ok && firstSubmitError) report.error = firstSubmitError;
  return report;
}
