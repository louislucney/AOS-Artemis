import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { traceEvidence } from "./artemis/evidence.js";
import { openCenterStore, resolveHostReference } from "./center/store.js";
import {
  API_ERRORS_ARTIFACT,
  loadApiErrorCatalog,
  matchApiErrors
} from "./artemis/api-errors.js";
import {
  buildRemoteSuiteRuntime,
  defaultBuildRuntime,
  type CliRuntimeBundle
} from "./cli-runtime.js";
import { loadProject } from "./config/loader.js";
import { isMigrationIncompleteError } from "./db/index.js";
import { hostStrictFrom } from "./host/strict.js";
import { isHostOnline, precheckTask } from "./console/dispatch.js";
import { AdbLogcatCollector, type LogcatWindowResult } from "./device/logcat.js";
import { defaultExec, resolveAdbPath } from "./device/adb.js";
import { parseSecretContent, type SecretEntry } from "./web/llm/secrets.js";
import { adbInstallAndroidApk } from "./device/install.js";
export { adbInstallAndroidApk };
import { createAdbAndroidDevice } from "./device/android-actions.js";
import { proposeFieldTargets } from "./structured/field-map.js";
import { classifyIosSerial } from "./device/ios.js";
import { iosBuildFailureHint } from "./ios/appium/diagnostics.js";
import { iosDriverPreflight } from "./ios/appium/preflight.js";
import { latestFeatureRefs, type ResolvedTaskRef } from "./tasks/feature-refs.js";
import { IosLogCollector, type IosLogWindowRequest } from "./device/ios-log.js";
import {
  compareBaseline,
  saveBaseline,
  textWeightGateFails,
  type BaselineRequest
} from "./diff/baseline.js";
import { buildGenerationFeedback } from "./figma/generation-feedback.js";
import {
  INTEGRATION_LABELS,
  integrationReadinessFromFailures,
  type IntegrationFailureInput,
  type IntegrationReadiness
} from "./figma/integration-readiness.js";
import type { VerdictExits } from "./tasks/verdict-exits.js";
import {
  designDir,
  loadDesignFlowGraph,
  loadGeneratedCases,
  readTestsDocument,
  resolveCaseSelector
} from "./figma/design-store.js";
import { designFlowsPath } from "./figma/design-source.js";
import { observeScreenFromTraceDir } from "./figma/screen-observer.js";
import { resolveJourneyForRun, writeTaskJourneyPlan } from "./figma/task-journey.js";
import { flowGraphFingerprint } from "./figma/test-gen.js";
import { buildCalibration, parseTestResults, type CalibrationReport } from "./figma/calibration.js";
import { buildFlakeReport, renderFlakeMarkdown } from "./figma/flake.js";
import { buildRetentionReport, collectRetentionEntries, formatBytes } from "./figma/retention.js";
import { gateIssueForTests, isImportedTestsFile } from "./figma/gate.js";
import { preflightGeneratedTests, renderDesignWarningLine } from "./figma/preflight.js";
import {
  checkAndroidBootState,
  checkAndroidDeviceStorage,
  checkHostDisk,
  checkIosDeviceStorage
} from "./figma/host-preflight.js";
import { readAndroidSystemDialog } from "./figma/android-system-dialog.js";
import { readIosSystemDialog } from "./figma/ios-system-dialog.js";
import {
  writeSystemDialog,
  type StoredSystemDialog
} from "./figma/system-dialog-store.js";
import {
  buildTaskExecutionPlan,
  readTaskExecutionPlan,
  validateTaskExecutionPlan,
  writeTaskExecutionPlan
} from "./figma/task-execution-plan.js";
import {
  loadReconciliation,
  reconciliationFilePath,
  reconciliationListing,
  reviewEdge,
  saveReconciliation
} from "./figma/reconciliation.js";
import {
  buildRunReport,
  buildTaskRunReport,
  updateTestsWorkbookWithResults,
  type RunReport
} from "./figma/run-report.js";
import { buildUiContract, type UiContract, type UiScreenContract } from "./ui/contract.js";
import { runUiLint } from "./ui/lint.js";
import { auditUiParity } from "./ui/parity.js";
import { evaluateTaskExecutionParity } from "./figma/execution-parity.js";
import { parseResetPolicy } from "./device/reset-policy.js";
import {
  loadUiParityBaseline,
  partitionByBaseline,
  writeUiParityBaseline,
  type UiParityBaselineEntry
} from "./ui/parity-baseline.js";
import { loadUiRuntimeSnapshot } from "./ui/parity-source.js";
import { loadUiSemantics, semanticsForScreen } from "./ui/semantics.js";
import {
  defaultContractPath,
  defaultSemanticsPath,
  initUiSemantics,
  UiSemanticsInitError
} from "./ui/semantics-init.js";
import { runTextWeightCalibration } from "./ui/text-calibrate.js";
import { runReferenceCalibration } from "./web/reference-calibrate.js";
import { compareParityDocs, readParityDoc } from "./figma/parity.js";

import { readPenTextBounds } from "./pen/bounds.js";
import type { WarningSummary } from "./design/warnings.js";
import {
  executeSuiteBatch,
  loadSuiteQuarantine,
  outcomeCasesOf,
  persistSuiteRunManifest,
  suiteRegistrationLine
} from "./figma/suite-batch.js";
import {
  buildSuiteLoopReport,
  loopPercent,
  renderSuiteLoopMarkdown,
  type SuiteLoopCheck
} from "./figma/suite-loop.js";
import type {
  TaskStatRecord,
  ProjectStore,
  RegressionTaskStatus,
  HostRecord,
  SuiteRunRecord
} from "./db/types.js";
import { deviceLeaseTtlMs } from "./db/types.js";
import { recordAuditSafe } from "./db/audit-event.js";
import {
  countSoftFailures,
  runGeneratedTests,
  type SuiteBlockedMetrics,
  type SuiteCaseResult,
  type SuiteRunOptions,
  type SuiteRunReport
} from "./figma/suite-runner.js";
import { Runtime } from "./runtime.js";
import { probeCenterLlm } from "./llm/center.js";
import { artifactPortFrom, resolveArtifactAdvertiseUrl } from "./runner/artifact-advertise.js";
import { runRunnerAgent } from "./runner/agent.js";
import { startRunnerArtifactServer, type RunnerArtifactServer } from "./runner/artifact-server.js";
import { listRunnersForHost } from "./runner/host-runners.js";
import type { HostSnapshot } from "./runner/host-snapshot.js";
import type { RunnerInventory } from "./runner/inventory.js";
import { TaskProgressReporter } from "./runner/progress.js";
import { evaluateIosVersionChecks, readIosInstalledAppVersion } from "./ios/app-version.js";
import { isRunnerOnline, runnerTtlFrom } from "./runner/status.js";
import { pruneRunnerWorkspaces } from "./runner/workspaces.js";
import { logWarn } from "./log.js";
import { errorMessage, writeFileAtomic } from "./util.js";
import {
  baselineForTask,
  platformOf,
  registerSuiteRun
} from "./tasks/run-registry.js";
import { runBackfill } from "./tasks/backfill.js";
import { compareRuns, crossPlatformDeltas, type CompareCaseInput } from "./tasks/run-compare.js";
import { resolveAppInstallPlan } from "./tasks/app-install.js";
import { buildTargetedRerunInput, TargetedRerunError } from "./tasks/rerun.js";
import { firstCauseGuidance } from "./figma/first-cause.js";

type LogcatCollector = (request: {
  serial: string | null;
  windowStartMs: number;
  windowEndMs: number | null;
}) => Promise<LogcatWindowResult>;

type IosLogCollectorFn = (request: IosLogWindowRequest) => Promise<LogcatWindowResult>;

/** 手动执行设备租约续租的时钟/调度注入缝（测试用；缺省真实时钟与 setInterval）。 */
export interface ManualLeaseTimers {
  now?: () => number;
  setInterval?: (
    callback: () => void | Promise<void>,
    ms: number
  ) => ReturnType<typeof setInterval>;
  clearInterval?: (handle: ReturnType<typeof setInterval>) => void;
}

export interface SuiteCliDeps {
  buildRuntime?: (
    projectDir: string | null
  ) => Promise<{ runtime: Runtime; dispose: () => Promise<void> }>;
  log?: (line: string) => void;
  errorLog?: (line: string) => void;
  /** 批次清单开关读取（默认 process.env；测试注入）。 */
  env?: NodeJS.ProcessEnv;
  logcatCollector?: LogcatCollector;
  iosLogCollector?: IosLogCollectorFn;
  /** Injected for tests; defaults to `readIosInstalledAppVersion`. */
  iosAppVersionReader?: typeof readIosInstalledAppVersion;
  /** Injected for tests; defaults to `readAndroidSystemDialog` / `readIosSystemDialog`. */
  androidSystemDialogReader?: typeof readAndroidSystemDialog;
  iosSystemDialogReader?: typeof readIosSystemDialog;
  /** Injected for tests; defaults to `xcrun xcresulttool get test-results tests`. */
  xcresultReader?: (xcresultPath: string) => Promise<unknown>;
  /** runner 子命令注入缝（测试）。 */
  runner?: {
    executeSuite?: (argv: string[], options?: { shouldAbort?: () => boolean }) => Promise<number | null>;
    collectInventory?: () => Promise<RunnerInventory>;
    collectHostSnapshot?: (input: {
      projectRoot: string;
      env: NodeJS.ProcessEnv;
    }) => Promise<HostSnapshot>;
    sleep?: (ms: number) => Promise<void>;
    shouldStop?: () => boolean;
  };
  /** 登记透传：suite run 的 suite_runs.runner（缺省 hostname）。 */
  runnerName?: string;
  /** 面板停止请求（runner 注入；true → 用例边界停止后续）。 */
  shouldAbort?: () => boolean;
  /** runner 内嵌调用 `suite run --task`：设备租约由 runner 生命周期持有，内层不再获取/释放。 */
  leasesHeld?: boolean;
  /** 手动执行租约续租的时钟/调度（测试注入；缺省 Date.now + setInterval）。 */
  leaseTimers?: ManualLeaseTimers;
  /** 中心模式（`suite task … --host`）：注入 store 或自建；带 `--host` 时不构建本地 Runtime。 */
  center?: {
    store?: ProjectStore;
    openStore?: () => Promise<ProjectStore>;
  };
}

interface ParsedFlags {
  positional: string[];
  get: (key: string) => string | null;
  bool: (key: string) => boolean;
  list: (key: string) => string[];
  has: (key: string) => boolean;
}

function parseFlags(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags = new Map<string, string | true | string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    let key: string;
    let value: string | true;
    if (eq >= 0) {
      key = arg.slice(2, eq);
      value = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        value = next;
        index += 1;
      } else {
        value = true;
      }
    }
    const existing = flags.get(key);
    if (existing === undefined) flags.set(key, value);
    else if (Array.isArray(existing)) existing.push(String(value));
    else flags.set(key, [String(existing), String(value)]);
  }
  return {
    positional,
    get: (key) => {
      const value = flags.get(key);
      return typeof value === "string" ? value : null;
    },
    bool: (key) => {
      const value = flags.get(key);
      return value !== undefined && value !== "false";
    },
    list: (key) => {
      const value = flags.get(key);
      if (value === undefined || value === true) return [];
      return Array.isArray(value) ? value : [value];
    },
    has: (key) => flags.has(key)
  };
}

function intOrNull(value: string | null): number | null {
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
}

function splitList(values: string[]): string[] {
  return values.flatMap((value) => value.split(",")).filter((value) => value !== "");
}

function normalizeRootPath(input: string): string {
  const trimmed = input.trim();
  if (trimmed === "" || trimmed === "/") return trimmed;
  const stripped = trimmed.replace(/\/+$/, "");
  return stripped === "" ? "/" : stripped;
}

async function knownRootPaths(store: ProjectStore, hostId: string): Promise<string[]> {
  const projects = (await store.listProjects()).filter((project) => project.hostId === hostId);
  return [...new Set(projects.map((project) => project.rootPath))].sort();
}

/** 中心项目行按 rootPath 解析；同一路径可登记在多个主机。 */
async function centerProjectRows(
  store: ProjectStore,
  rootPath: string
): Promise<Array<{ rootPath: string; hostId: string | null }>> {
  return (await store.listProjects())
    .filter((project) => project.rootPath === rootPath)
    .map((project) => ({ rootPath: project.rootPath, hostId: project.hostId }));
}

function parseIgnoreRegions(values: string[]): Array<{ x: number; y: number; width: number; height: number }> | null {
  const regions: Array<{ x: number; y: number; width: number; height: number }> = [];
  for (const value of values) {
    const parts = value.split(",").map((part) => Number(part.trim()));
    if (parts.length !== 4 || parts.some((part) => !Number.isFinite(part))) return null;
    regions.push({ x: parts[0]!, y: parts[1]!, width: parts[2]!, height: parts[3]! });
  }
  return regions;
}

function retryCountOf(flags: ParsedFlags): number {
  return Math.min(Math.max(intOrNull(flags.get("retry")) ?? 0, 0), 3);
}

function suiteRunOptions(
  flags: ParsedFlags,
  logcatCollector?: LogcatCollector,
  iosLogCollector?: IosLogCollectorFn
): SuiteRunOptions {
  return {
    testsPath: flags.get("tests") ?? undefined,
    maxCases: intOrNull(flags.get("max")) ?? undefined,
    stopOnFailure: flags.bool("stop-on-failure"),
    deviceSerial: flags.get("device") ?? undefined,
    lockedAppPackage: flags.get("app") ?? undefined,
    appPath: flags.get("app-path") ?? undefined,
    model: flags.get("model") ?? undefined,
    uiDiff: flags.bool("ui-diff"),
    uiDiffMax: intOrNull(flags.get("ui-diff-max")) ?? undefined,
    failOnUi: flags.bool("fail-on-ui"),
    failOnUiWeight: flags.bool("fail-on-ui-weight"),
    failOnUnresolved: flags.bool("fail-on-unresolved"),
    failOnSoftAssertions: flags.bool("fail-on-soft-assertions"),
    pollTimeoutMs: intOrNull(flags.get("poll-timeout")) ?? undefined,
    apiErrors: !flags.bool("no-api-errors"),
    failOnApiErrors: flags.get("fail-on") === "api-error",
    logcatCollector,
    iosLogCollector
  };
}

function attachJourneyToRunOptions(
  runtime: Runtime,
  flags: ParsedFlags,
  taskId: string | null,
  options: SuiteRunOptions,
  io: SuiteIo
): string | null {
  const resolution = resolveJourneyForRun(runtime, {
    journeyId: flags.get("journey"),
    taskId
  });
  if (resolution === null) return null;
  if ("error" in resolution) return resolution.error;
  options.journey = resolution.plan;
  options.uiDiff = true;
  if (resolution.visualUpdated) {
    io.log("警告: 设计基准已更新（视觉变化），旅程计划仍按原结构执行");
  }
  options.observeJourneyScreen = ({ previousTraceId }) => {
    if (previousTraceId === null) return null;
    const graph = loadDesignFlowGraph(runtime.configDirAbs, {
      flowsPath: designFlowsPath(runtime)
    });
    if (graph === null) return null;
    return observeScreenFromTraceDir(runtime.traceDir(previousTraceId), graph).screenId;
  };
  return null;
}

function apiReviewPendingInTests(testsPath: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(testsPath, "utf-8")) as { apiReview?: unknown };
    return (
      parsed.apiReview !== null &&
      typeof parsed.apiReview === "object" &&
      !Array.isArray(parsed.apiReview) &&
      (parsed.apiReview as { status?: unknown }).status === "pending"
    );
  } catch {
    return false;
  }
}

function pendingApiBlocked(flags: ParsedFlags, testsPath: string): boolean {
  return !flags.bool("allow-pending-api") && apiReviewPendingInTests(testsPath);
}

function resolveCaseSelectors(
  configDirAbs: string,
  testsPath: string,
  selectors: string[],
  options: { allowUnresolved?: boolean } = {}
): { ids: string[]; errors: string[] } {
  if (selectors.length === 0) return { ids: [], errors: [] };
  const cases = loadGeneratedCases(configDirAbs, { testsPath });
  if (cases === null) {
    return options.allowUnresolved === true
      ? { ids: [...selectors], errors: [] }
      : { ids: [], errors: [`无法读取用例文件：${testsPath}`] };
  }
  const ids: string[] = [];
  const errors: string[] = [];
  for (const selector of selectors) {
    const resolved = resolveCaseSelector(selector, cases);
    if (!resolved.ok) {
      if (resolved.reason === "not-found" && options.allowUnresolved === true) {
        if (!ids.includes(selector)) ids.push(selector);
        continue;
      }
      errors.push(
        resolved.reason === "ambiguous"
          ? `用例选择器歧义：${selector}（候选：${resolved.candidates.join("、")}；请改传完整 caseId）`
          : `用例不存在于 ${testsPath}: ${selector}`
      );
      continue;
    }
    if (!ids.includes(resolved.caseId)) ids.push(resolved.caseId);
  }
  return { ids, errors };
}

type SuiteIo = {
  log: (line: string) => void;
  errorLog: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  runnerName?: string | null;
  shouldAbort?: () => boolean;
  /** runner 已持有本任务设备租约（内嵌 `suite run --task` 不再重复获取/释放；缺省 CLI 自行管理）。 */
  leasesHeld?: boolean;
  leaseTimers?: ManualLeaseTimers;
  /** 测试注入：读取真机已安装版本（默认 readIosInstalledAppVersion）。 */
  iosAppVersionReader?: typeof readIosInstalledAppVersion;
  /** 测试注入：系统弹窗读取（默认 readAndroidSystemDialog / readIosSystemDialog）。 */
  androidSystemDialogReader?: typeof readAndroidSystemDialog;
  iosSystemDialogReader?: typeof readIosSystemDialog;
};

export function printSuiteUsage(log: (line: string) => void): void {
  log(`mobile-testing-mcp suite — 测试闭环（生成用例的确定性执行与取证）

Usage:
  mobile-testing-mcp suite run [options]        执行 tests.json：每例复位→提交→轮询→台账→逐例分类（批次清单自动落盘）
  mobile-testing-mcp suite check [options]      静态检查：覆盖 × 三件套（tests.xlsx）× 真实数据约束（不连设备，CI 友好）
  mobile-testing-mcp suite calibrate [options]  确定性套件（xcresult）与 MCP 台账差分校准（漏报/误报率）
  mobile-testing-mcp suite loop [options]       测试闭环：静态检查→执行(可选)→反馈→差分校准(可选)，产出闭环报告与下一步
  mobile-testing-mcp suite flake [options]      重复采样量化确定性：通过率/翻转矩阵/flaky 率（--cases × --runs）
  mobile-testing-mcp suite retention [options]  审计产物保留期只读报告（不删除；--days 默认 90、--limit 默认 20）
  mobile-testing-mcp suite field-map probe --device <serial> [--json]
                                     探测当前屏幕可编辑控件（id/label/type/bounds；不读取/输出输入值），用于生成 secret 字段映射
  mobile-testing-mcp suite evidence <traceId> [options]
                                     聚合某 trace 的失败证据包（失败项/崩溃/锚点截图/设计差异）
  mobile-testing-mcp suite api-errors <traceId> [options]
                                     按 trace 时间窗采集设备日志，匹配 error-codes.json 并落盘
  mobile-testing-mcp suite baseline save|compare [options]
                                     设备对设备基线视觉回归（last-known-good）
  mobile-testing-mcp suite report [options]     从运行台账导出 xlsx 结果页 + JUnit XML
  mobile-testing-mcp suite feedback [options]   生成改进建议与出口清单（只读）
  mobile-testing-mcp suite reconcile list|confirm|reject [options]
                                     对账资产审阅：列举差异并人工确认（human-confirmed）或驳回（rejected）
  mobile-testing-mcp suite task create|list|show|release|cancel|rerun [options]
                                     回归任务：create --ref <featureKey>… [--platform ios|android]… [--baseline latest|none] [--app-asset <id>] [--skip-ios-install --expect-version <v>] [--reset-policy fresh|app-internal-reset|reuse|none]（引用取该功能最新用例集；--app-asset 执行前安装；--skip-ios-install 使用设备已安装应用）
                                     中心模式：create|list|cancel --host <id|hostname> [--project <rootPath>]（只连 PG，不构建本机 Runtime）
                                     release <taskId> [--force]：管理侧救济，claimed/running → 待执行（默认要求执行机离线）
                                     cancel <taskId> [--note <text>]：取消任务（pending → 已取消；执行中 → 停止中，待执行机确认）
                                     rerun <taskId> --run-id <批次id> --scope first-cause|affected [--dry-run]：原批次范围内定向重跑（首因 1 条或首因+隔离跳过；新建任务，原结果保留）
  mobile-testing-mcp suite runner [options]     项目机常驻 runner：心跳/自动领取执行/产物只读服务（--once 单轮冒烟）
  mobile-testing-mcp suite queue status|pause|resume [options]
                                     主机队列：status 显示暂停状态与待执行数；pause/resume 暂停/恢复自动领取（[--note <text>] 写入审计）
                                     中心模式：--host <id|hostname>（只连 PG，不构建本机 Runtime）
  mobile-testing-mcp suite schedule add|list|show|enable|disable|remove [options]
                                     定时回归：add --ref <featureKey>… --every <minutes≥5> [--platform ios|android]… [--baseline latest|none] [--name <n>（缺省＝首个 featureKey）] [--host <id|主机名>]
  mobile-testing-mcp suite backfill [options]   从磁盘产物幂等重建登记（runs + case-sets；--dry-run 只读不写库）
  mobile-testing-mcp suite ui-contract [options] 从 flows.json + 逐屏 .pen 投影 UI 契约（token/几何/状态；--out <dir>；默认经 pen CLI 补 auto-layout 文本几何，--no-bounds 关闭）
  mobile-testing-mcp suite ui-semantics init [options] 从 ui-contract 生成 draft 语义骨架（逐屏 regions:[]；--contract/--out/--force/--json；owner 确认前 draft 不会假绿）
  mobile-testing-mcp suite ui-parity (--trace <traceId> --step <n> | --snapshot <json>) [--visual-text <json>] [--region <id>] [--screen <id|name>] [--contract/--semantics/--baseline] [--update-baseline] [--json]
                                     语义一致性：分类树/截断/IA/覆盖率/动态资产；单屏只给部分覆盖，unverified/offscreen > 0 不返回 layout-compatible（exit 0/1/2）
  mobile-testing-mcp suite ui-lint [options] 检查源码圆角/颜色/字号/字重/字体族字面量是否来自 ui-contract token；--per-screen 按 screen-map 逐屏收窄、--require-mapping 要求 extracted 屏有显式映射、--fail-on-stale-contract 契约指纹过期即失败（--contract/--allowlist/--screen-map/--changed/--require-complete/--fail-on-expiring/--expiry-warn-days <n>/--max-total-bytes <n>；--json；exit 0/1/2）
  mobile-testing-mcp suite parity --a <tests.json> --b <tests.json> [--json] 对比两端人类层用例（semanticId/步骤/预期/屏幕），忽略 taskDesc/i18n/a11y）
  mobile-testing-mcp suite parity --task <id> [--json] [--fail-on-not-comparable] [--fail-on-diff] [--fail-on-dialog-diff] [--require-dialog-evidence]
                                     只读评估该任务两端 execution-evidence 的条件可比性（默认 report-only；两个 --fail-* 为显式门禁）
  mobile-testing-mcp suite text-weight-calibrate --manifest <json> [--out <dir>] [--no-save] [--strict] [--json]
                                     离线字重校准：成对图片 → 混淆矩阵/高置信误报/delta 分布/阈值建议
  mobile-testing-mcp suite reference-calibrate --manifest <json> [--out <dir>] [--no-save] [--strict] [--json]
                                     离线 L2 参考图校准：成对图片 → 阈值网格混淆矩阵/漏报/误报/推荐值

common: [--project <dir>] [--json]
run:    [--tests <path>] [--case <caseId|semanticId|displayId>]... [--max <n>] [--stop-on-failure] [--device <serial>]
        [--app <package>] [--app-path <apk|ipa|url>] [--model Flash|Pro] [--poll-timeout <ms>]
        [--ui-diff] [--ui-diff-max <n>]（访问屏逐屏设计对比；默认关闭，单例默认最多 10 屏）
        [--fail-on-ui]（窄门禁：非隔离用例 ui.status=failed → exit 2；unverified 不阻断）
        [--fail-on-ui-weight]（窄门禁：非隔离用例高置信字重 heavier → exit 2；默认关闭，待样本校准）
        [--fail-on-unresolved]（脚本硬断言门禁：非隔离用例存在未命中的 【AOS-EXPECT】断言 → exit 2；iOS/Android OCR 同口径）
        [--fail-on-soft-assertions]（严格软门禁：非隔离用例软断言失败 → exit 1；默认只报告不计门禁）
        [--allow-pending-api]（API 说明 pending 时仍执行；默认 check/run 阻断）
        [--no-api-errors] [--fail-on api-error] [--fail-on-uncovered] [--retry <n>] [--no-quarantine] [--strict] [--no-save]
        [--task <id>（回归任务：与 --tests 互斥；--device 可重复，按端展开设备运行）]
check:  [--tests <path>] [--strict] [--allow-pending-api] [--semantics <path>]
        [--fail-on-dynamic] [--dynamic-baseline <json>] [--update-dynamic-baseline]
calibrate: [--report <json|junit.xml>|--xcresult <bundle>] [--tests <path>] [--limit <n>] [--no-sync] [--no-save] [--out <dir>] [--fail-on-miss]
loop:   [--tests <path>] [--skip-run] [--calibration <json>] [--retry <n>] [--max <n>]
        [--device <serial>] [--app <package>] [--app-path <apk|ipa|url>] [--model Flash|Pro] [--ui-diff] [--fail-on-ui] [--fail-on-ui-weight] [--fail-on-unresolved] [--fail-on-soft-assertions]
        [--allow-uncovered] [--no-quarantine] [--no-save] [--out <dir>]
flake:  --cases <caseId|semanticId|displayId,...> [--runs <n>] [--tests <path>] [--device <serial>] [--app <package>]
        [--model Flash|Pro] [--poll-timeout <ms>] [--no-api-errors] [--fail-on-flaky] [--no-save] [--out <dir>]
retention: [--days <n>] [--limit <n>]
evidence: [--full-trace] [--out <dir>] [--no-save] [--design-figma <url>|--design-pen <path>] [--node <id>]
api-errors: [--serial <s>] [--app <bundleId>] [--no-save] [--json]
baseline: --case <caseId|semanticId|displayId> --step <n> --trace <traceId> [--image post|pre] [--serial <s>] [--dpi <n>]
          [--ignore x,y,w,h]... [--screen <name|id>] [--no-save] [--fail-on new|persisting|any|text-weight（仅同平台 baseline 高置信 heavier）]
report: [--limit <n>] [--case <caseId|semanticId|displayId>]... [--out <dir>] [--stamp <s>] [--no-save] [--no-sync] [--task <id>（回归任务报告：命名 <时间>_<功能>_回归.xlsx）]
        [--update-tests [--tests-xlsx <path>]]（把结果写入 tests.xlsx 的「执行结果」sheet；默认 .artemis/design/tests.xlsx）
feedback: [--limit <n>] [--min-failures <n>]
reconcile: list|confirm|reject [--from <screen> --to <screen>] [--reviewer <name>] [--note <text>]
runner: [--name <n>] [--poll-ms <n>] [--heartbeat-ms <n>] [--artifact-port <n>（0 关闭）] [--artifact-host <h>] [--once]
        （需要中心 PG；AOS_RUNNER_* 环境变量可配，AOS_RUNNER_DEVICES 显式覆盖设备清单）
schedule: add --ref <featureKey>… --every <minutes≥5> [--platform ios|android]… [--baseline latest|none] [--name <n>]；list/show/enable/disable/remove <id>
backfill: [--dry-run] [--since <ISO>] [--project <dir>] [--json]

exit codes: 0 成功/全通过；1 用例失败或证据缺失；2 参数/执行错误或 --fail-on 命中（基线回归/未处理 API 错误/流程未覆盖或无法校验）
错误码注册表: .artemis/design/error-codes.json（未配置时 api-errors 跳过并如实标注 degraded）`);
}

function integrationFailuresOfSuite(cases: SuiteCaseResult[]): IntegrationFailureInput[] {
  return cases
    .filter((entry) => entry.status !== "passed" && entry.quarantined !== true)
    .map((entry) => ({
      caseId: entry.caseId,
      traceId: entry.traceId,
      domain: entry.failure?.domain ?? null,
      reason: entry.error ?? entry.failure?.reason ?? null,
      failedItemTexts: (entry.testSummary?.failedItems ?? []).flatMap((item) => [
        item.itemText ?? "",
        item.evidence ?? ""
      ]),
      apiErrorHandled: (entry.apiErrors ?? []).map((error) => error.handled)
    }));
}

function readinessOfSuite(report: SuiteRunReport): IntegrationReadiness {
  return integrationReadinessFromFailures(integrationFailuresOfSuite(report.cases));
}

function logIntegrationReadiness(
  readiness: IntegrationReadiness,
  log: (line: string) => void
): void {
  if (!readiness.needed) return;
  log("接入检查（按失败证据）：");
  for (const check of readiness.checks) {
    const refs = [
      check.caseIds.length > 0 ? `cases=${check.caseIds.join(",")}` : null,
      check.traceIds.length > 0 ? `traces=${check.traceIds.join(",")}` : null
    ]
      .filter(Boolean)
      .join(" ");
    log(`- [${check.code}] ${INTEGRATION_LABELS[check.code]}：${check.message}${refs ? ` （${refs}）` : ""}`);
  }
}

/** 中心下发的 case set JSON/flows 落到 runner 本地设计目录，并把 refs 指向本地文件。 */
export function materializeTaskDocuments(
  runtime: Pick<Runtime, "configDirAbs" | "project">,
  bundle: Awaited<ReturnType<NonNullable<ProjectStore["getTaskBundle"]>>> | null,
  options: { workspaceDir?: string | null } = {}
): Map<string, string> {
  const paths = new Map<string, string>();
  if (bundle === null) return paths;
  const designDirAbs =
    options.workspaceDir !== undefined && options.workspaceDir !== null
      ? options.workspaceDir
      : path.join(runtime.configDirAbs, "design");
  if (
    bundle.taskPlan !== undefined &&
    bundle.taskPlan !== null &&
    bundle.taskPlan.taskId === bundle.task.id
  ) {
    try {
      writeTaskExecutionPlan(runtime.project.rootDir, bundle.taskPlan);
    } catch {
      /* 只读/满盘项目：不阻断，suite run 会按任务重建 */
    }
  }
  if (bundle.journeyPlan !== undefined && bundle.journeyPlan !== null) {
    try {
      writeTaskJourneyPlan(runtime.project.rootDir, bundle.task.id, bundle.journeyPlan);
    } catch (error) {
      logWarn(`任务旅程旁车落盘失败（不阻断旧路径）：${errorMessage(error)}`);
    }
  }
  if (bundle.documents !== undefined && bundle.documents.length > 0) {
    const dir = path.join(designDirAbs, "case-sets");
    fs.mkdirSync(dir, { recursive: true });
    for (const document of bundle.documents) {
      const name = `${document.caseSetId}-${Buffer.from(document.featureKey, "utf8").toString("base64url")}.json`;
      const target = path.join(dir, name);
      writeFileAtomic(target, document.content);
      paths.set(`${document.caseSetId}\0${document.featureKey}`, target);
    }
  }
  if (bundle.flows !== undefined && bundle.flows !== null && bundle.flows.content !== "") {
    fs.mkdirSync(designDirAbs, { recursive: true });
    writeFileAtomic(path.join(designDirAbs, "flows.json"), bundle.flows.content);
  }
  return paths;
}

/** 系统弹窗旁车：本地必写；控制面模式再同步到中心（失败不阻断预检）。 */
async function persistSystemDialog(
  runtime: Runtime,
  taskId: string,
  dialog: StoredSystemDialog
): Promise<void> {
  try {
    writeSystemDialog(runtime.project.rootDir, taskId, dialog);
  } catch (error) {
    logWarn(`系统弹窗旁车写入失败：task=${taskId} · ${errorMessage(error)}`);
  }
  const remote = runtime.store.recordSystemDialog;
  if (remote === undefined) return;
  try {
    await remote.call(runtime.store, {
      rootPath: runtime.project.rootDir,
      taskId,
      dialog
    });
  } catch (error) {
    logWarn(`系统弹窗同步中心失败：task=${taskId} · ${errorMessage(error)}`);
  }
}

function writeFileAtomicBuffer(target: string, buffer: Buffer): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.part-${process.pid}`;
  try {
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, target);
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
  }
}

function taskCaseIdsForProgress(task: { caseIds: string[] }): boolean {
  return task.caseIds.length > 0;
}

function blockedMetricsLine(metrics: SuiteBlockedMetrics): string {
  const percent = (numerator: number, denominator: number): string =>
    denominator > 0 ? `${Math.round((numerator / denominator) * 100)}%` : "—";
  const confirmed = metrics.recoveryConfirmed ?? 0;
  const blocked = metrics.recoveryBlocked ?? 0;
  const unverified = metrics.recoveryUnverified ?? Math.max(0, metrics.recoverySucceeded - confirmed - blocked);
  return (
    `阻塞页: 命中 ${metrics.blockedCases}/${metrics.executed} 例（${percent(metrics.blockedCases, metrics.executed)}）` +
    ` · 阻塞失败 ${metrics.blockedFailures}/${metrics.failed}（${percent(metrics.blockedFailures, metrics.failed)}）` +
    ` · 恢复尝试 ${metrics.recoveryAttempts} · 点击已执行 ${metrics.recoverySucceeded}` +
    ` · 已确认清除 ${confirmed} · 仍阻塞 ${blocked} · 未验证 ${unverified}`
  );
}

function validateAppAssetPlatform(
  filename: string | null,
  platforms: string[],
  io: { errorLog: (line: string) => void }
): boolean {
  if (filename === null) return true;
  const lower = filename.toLowerCase();
  if (lower.endsWith(".apk") && !platforms.includes("android")) {
    io.errorLog("所选 APK 与目标端不匹配：需要勾选 Android");
    return false;
  }
  if (lower.endsWith(".ipa") && !platforms.includes("ios")) {
    io.errorLog("所选 IPA 与目标端不匹配：需要勾选 iOS");
    return false;
  }
  return true;
}

/** 设备上已安装的 APK 是否与任务下发的 APK 完全一致（按 sha256）。
 * 只看包名会跳过旧版本/不同构建；只有哈希一致才跳过安装。 */
export async function androidInstalledApkMatches(
  env: NodeJS.ProcessEnv,
  serial: string,
  packageName: string,
  expectedSha256: string,
  exec: typeof defaultExec = defaultExec
): Promise<boolean> {
  const adb = resolveAdbPath(env, process.platform);
  if (adb.path === null) return false;
  const expected = expectedSha256.trim().toLowerCase();
  if (expected === "") return false;
  const paths = await exec(
    adb.path,
    ["-s", serial, "shell", "pm", "path", packageName],
    { timeoutMs: 10_000, env }
  );
  if (paths.code !== 0) return false;
  const apkPaths = paths.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("package:"))
    .map((line) => line.slice("package:".length));
  for (const apkPath of apkPaths) {
    const hash = await exec(
      adb.path,
      ["-s", serial, "shell", "sha256sum", apkPath],
      { timeoutMs: 15_000, env }
    );
    if (hash.code !== 0) continue;
    const actual = (hash.stdout.trim().split(/\s+/)[0] ?? "").toLowerCase();
    if (actual === expected) return true;
  }
  return false;
}

export async function materializeTaskApp(
  runtime: Runtime,
  task: { id: string; appAssetId: string | null },
  bundle: Awaited<ReturnType<NonNullable<ProjectStore["getTaskBundle"]>>> | null
): Promise<
  { ok: true; path: string | null; sha256: string | null } | { ok: false; error: string }
> {
  if (task.appAssetId === null) return { ok: true, path: null, sha256: null };
  const cacheDir = path.join(runtime.project.rootDir, ".artemis", "cache", "apps");
  const targetFor = (filename: string, sha256: string): string => {
    const ext = path.extname(filename).toLowerCase();
    const suffix = /^\.(apk|ipa)$/.test(ext) ? ext : ".apk";
    return path.join(cacheDir, `${sha256 || "app"}${suffix}`);
  };
  const appAsset = bundle?.appAsset ?? null;
  if (appAsset !== null && typeof runtime.store.downloadTaskApp === "function") {
    const expected = (appAsset.sha256 ?? "").trim();
    if (expected !== "") {
      const cached = targetFor(appAsset.filename, expected);
      if (fs.existsSync(cached)) return { ok: true, path: cached, sha256: expected };
    }
    try {
      const downloaded = await runtime.store.downloadTaskApp(
        runtime.project.rootDir,
        task.id
      );
      if (downloaded === null) return { ok: false, error: "控制面返回的安装包为空" };
      const actual = createHash("sha256").update(downloaded.buffer).digest("hex");
      if (appAsset.sha256 !== "" && actual !== appAsset.sha256) {
        return { ok: false, error: `安装包校验失败：期望 ${appAsset.sha256}，实际 ${actual}` };
      }
      fs.mkdirSync(cacheDir, { recursive: true });
      const target = targetFor(downloaded.filename, actual);
      if (!fs.existsSync(target)) writeFileAtomicBuffer(target, downloaded.buffer);
      return { ok: true, path: target, sha256: actual };
    } catch (error) {
      return { ok: false, error: `安装包下载失败：${errorMessage(error)}` };
    }
  }
  const asset = await runtime.store.getWebAsset(runtime.project.rootDir, task.appAssetId).catch(() => null);
  if (asset === null || asset.kind !== "package") {
    return { ok: false, error: `安装包资产不可用：${task.appAssetId}` };
  }
  const resolved = path.resolve(asset.storagePath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: `安装包文件不存在：${asset.filename}` };
  }
  const sha256 =
    asset.sha256.trim() === ""
      ? createHash("sha256").update(fs.readFileSync(resolved)).digest("hex")
      : asset.sha256.trim();
  return { ok: true, path: resolved, sha256 };
}

/** 任务选择的测试资料：优先本地资产，跨机 runner 走控制面下载；仅 secret=true 参与占位符。 */
async function materializeTaskMaterials(
  runtime: Runtime,
  task: { id: string; materialsAssetId: string | null },
  bundle: Awaited<ReturnType<NonNullable<ProjectStore["getTaskBundle"]>>> | null
): Promise<{ ok: true; secrets: SecretEntry[]; filename: string } | { ok: false; error: string }> {
  if (task.materialsAssetId === null) return { ok: true, secrets: [], filename: "" };
  const meta = bundle?.materialsAsset ?? null;
  let text: string | null = null;
  let filename = meta?.filename ?? "materials.txt";
  const local = await runtime.store
    .getWebAsset(runtime.project.rootDir, task.materialsAssetId)
    .catch(() => null);
  const secret = meta?.secret === true || (meta === null && local?.metadata?.secret === true);
  if (!secret) {
    return {
      ok: false,
      error: `测试资料 ${meta?.filename ?? local?.filename ?? task.materialsAssetId} 未标记 secret：不能用于 <secret:alias> 占位符`
    };
  }
  if (local !== null && local.kind === "materials") {
    try {
      text = fs.readFileSync(local.storagePath, "utf8");
      filename = local.filename;
    } catch {
      text = null;
    }
  }
  if (text === null && typeof runtime.store.downloadTaskMaterials === "function") {
    try {
      const downloaded = await runtime.store.downloadTaskMaterials(
        runtime.project.rootDir,
        task.id
      );
      if (downloaded !== null) {
        filename = downloaded.filename;
        text = downloaded.buffer.toString("utf8");
      }
    } catch (error) {
      return { ok: false, error: `测试资料下载失败：${errorMessage(error)}` };
    }
  }
  if (text === null) {
    return { ok: false, error: "测试资料不可用（资产不存在或无法读取）" };
  }
  const alias = path.basename(filename, path.extname(filename));
  const secrets = parseSecretContent(text, alias);
  if (secrets.length === 0) {
    return { ok: false, error: `测试资料 ${filename} 解析为空（需要 alias=value 或 JSON）` };
  }
  return { ok: true, secrets, filename };
}

async function suiteFieldMap(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const action = flags.positional[1] ?? "probe";
  if (action !== "probe") {
    io.errorLog("用法: suite field-map probe --device <serial> [--json]");
    return 2;
  }
  const serial = (flags.get("device") ?? "").trim();
  if (serial === "") {
    io.errorLog("用法: suite field-map probe --device <serial> [--json]");
    return 2;
  }
  try {
    const device =
      classifyIosSerial(serial) === null
        ? createAdbAndroidDevice(serial)
        : await runtime.iosDevice(serial);
    if (device === null) {
      io.errorLog(`无法解析设备：${serial}`);
      return 2;
    }
    const fields = proposeFieldTargets(await device.nodes());
    if (flags.bool("json")) {
      io.log(JSON.stringify({ device: serial, fields }, null, 2));
      return 0;
    }
    if (fields.length === 0) {
      io.log(`未发现可编辑控件（${serial}）：页面可能未就绪或控件未暴露 id/label`);
      return 0;
    }
    io.log(`可编辑控件 ${fields.length} 个（${serial}，不输出输入值）：`);
    for (const field of fields) {
      const target =
        field.target === null
          ? "(无 id/label，只能坐标)"
          : `${field.target.kind}:${field.target.value}`;
      io.log(
        `- ${target} · label=${field.label ?? "-"} · type=${field.type} · bounds=${field.bounds.x},${field.bounds.y} ${field.bounds.width}x${field.bounds.height}`
      );
    }
    return 0;
  } catch (error) {
    io.errorLog(`字段探测失败：${errorMessage(error)}`);
    return 2;
  }
}

async function suiteRunTask(
  runtime: Runtime,
  flags: ParsedFlags,
  io: SuiteIo,
  taskId: string,
  logcatCollector?: LogcatCollector,
  iosLogCollector?: IosLogCollectorFn,
  shouldAbort?: () => boolean
): Promise<number> {
  const jsonMode = flags.bool("json");
  const say = jsonMode ? (_line: string): void => {} : (line: string): void => io.log(line);
  if (flags.get("tests") !== null) {
    io.errorLog("--task 与 --tests 不能同用（task 引用用例集存档，--tests 指定单一用例文件）");
    return 2;
  }
  const bundle =
    typeof runtime.store.getTaskBundle === "function"
      ? await runtime.store.getTaskBundle(runtime.project.rootDir, taskId).catch(() => null)
      : null;
  const task = bundle?.task ?? (await runtime.store.getRegressionTask(runtime.project.rootDir, taskId));
  if (!task) {
    io.errorLog(`未找到回归任务 ${taskId}`);
    return 2;
  }
  if (task.jobSpec !== null) {
    io.errorLog(
      `任务 ${taskId} 是 Web 任务（jobSpec 非空）：项目机 runner 不执行，请在 Web 执行机运行`
    );
    return 2;
  }
  const localHostId = runtime.hostIdentity?.id ?? null;
  if (hostStrictFrom(io.env ?? process.env) && localHostId === null) {
    io.errorLog(
      "AOS_HOST_STRICT=1：本机主机身份未知，拒绝执行回归任务（先确认 MOBILE_TESTING_HOST_ID/AOS_HOST_DIR 能解析出主机身份）"
    );
    return 2;
  }
  if (task.targetHostId !== null && localHostId === null) {
    io.errorLog(`本机身份未知，拒绝执行定向任务 ${taskId}（目标主机 ${task.targetHostId}）`);
    return 2;
  }
  if (task.targetHostId !== null && task.targetHostId !== localHostId) {
    io.errorLog(`任务 ${taskId} 不属于本机（目标主机 ${task.targetHostId}），拒绝执行`);
    return 2;
  }
  if (task.claimedHostId !== null && localHostId === null) {
    io.errorLog(`本机身份未知，拒绝执行已认领任务 ${taskId}（认领主机 ${task.claimedHostId}）`);
    return 2;
  }
  if (task.claimedHostId !== null && task.claimedHostId !== localHostId) {
    io.errorLog(`任务 ${taskId} 不属于本机（认领主机 ${task.claimedHostId}），拒绝执行`);
    return 2;
  }
  if (
    task.status === "cancelled" ||
    task.status === "stopped" ||
    task.status === "stopping"
  ) {
    say("任务已取消或已请求停止：不再执行（可重新派发新任务）");
    return 2;
  }
  const devices = splitList(flags.list("device"));
  if (devices.length === 0) {
    io.errorLog("用法: suite run --task <id> --device <serial>（可重复传多个设备）");
    return 2;
  }
  const pinnedSerial = (task.deviceSerial ?? "").trim();
  if (pinnedSerial !== "") {
    if (devices.length !== 1 || devices[0] !== pinnedSerial) {
      io.errorLog(
        `任务 ${taskId} 已绑定设备 ${pinnedSerial}：只允许 --device ${pinnedSerial}（收到：${devices.join("、")}）`
      );
      return 2;
    }
    if (!task.platforms.includes(platformOf(pinnedSerial))) {
      io.errorLog(
        `任务 ${taskId} 绑定设备 ${pinnedSerial}（${platformOf(pinnedSerial)}）不在任务平台（${task.platforms.join("、")}）内，拒绝执行`
      );
      return 2;
    }
  }
  let iosAutomationClosed = false;
  const closeIosAutomation = async (): Promise<void> => {
    if (
      iosAutomationClosed ||
      !devices.some((serial) => classifyIosSerial(serial) === "device")
    ) {
      return;
    }
    iosAutomationClosed = true;
    try {
      await runtime.disposeIosWda();
    } catch (error) {
      logWarn(`关闭 iOS 自动化会话失败: ${errorMessage(error)}`);
    }
  };
  say("子集运行不做全图覆盖门禁（全图完整性由生成时 requireFullCoverage 保障）");
  if (flags.bool("fail-on-uncovered")) {
    say("注意: --fail-on-uncovered 在 task 模式忽略（子集天然不完整）");
  }

  const crossProjectRoot =
    bundle?.project?.rootPath !== undefined && bundle.project.rootPath !== null
      ? path.resolve(bundle.project.rootPath)
      : null;
  const crossProject =
    crossProjectRoot !== null &&
    crossProjectRoot !== path.resolve(runtime.project.rootDir);
  const taskWorkspaceDir = crossProject
    ? path.join(runtime.configDirAbs, "runner-workspaces", task.id)
    : null;
  const materialized = materializeTaskDocuments(
    runtime,
    bundle,
    taskWorkspaceDir === null ? {} : { workspaceDir: taskWorkspaceDir }
  );
  const taskFlowsPath =
    taskWorkspaceDir === null ? null : path.join(taskWorkspaceDir, "flows.json");
  const sets = (
    bundle?.caseSets ?? (await runtime.store.listCaseSets(runtime.project.rootDir))
  ).map((set) => ({
    ...set,
    features: set.features.map((feature) => ({
      ...feature,
      jsonPath:
        materialized.get(`${set.id}\0${feature.key}`) ?? feature.jsonPath
    }))
  }));
  const setById = new Map(sets.map((set) => [set.id, set]));
  const resolvedRefs: ResolvedTaskRef[] = [];
  for (const ref of task.refs) {
    const feature = setById
      .get(ref.caseSetId)
      ?.features.find((entry) => entry.key === ref.featureKey);
    if (!feature) {
      say(`注意: 引用用例集已不可用（跳过）：caseSet=${ref.caseSetId} feature=${ref.featureKey}`);
      continue;
    }
    resolvedRefs.push({
      caseSetId: ref.caseSetId,
      featureKey: ref.featureKey,
      featureName: feature.name,
      caseCount: feature.caseCount,
      jsonPath: feature.jsonPath
    });
  }
  if (resolvedRefs.length === 0) {
    io.errorLog(`回归任务 ${taskId} 的引用用例集均不可用（先重新生成/登记用例集）`);
    return 2;
  }
  if (!flags.bool("allow-pending-api")) {
    const pending = resolvedRefs.find((ref) => apiReviewPendingInTests(ref.jsonPath));
    if (pending) {
      io.errorLog(
        `任务 ${taskId} 的引用用例集 API 说明待补充（apiReview.status=pending）：${pending.jsonPath}；先补 apiSpec，或传 --allow-pending-api`
      );
      return 2;
    }
  }

  const devicePlatforms = new Set<string>(devices.map((device) => platformOf(device)));
  for (const platform of task.platforms) {
    if (!devicePlatforms.has(platform)) {
      say(`注意: 目标端 ${platform} 无设备（该端未执行）`);
    }
  }

  const progress = new TaskProgressReporter(runtime, task);
  await progress.report("preflight", 5, { message: "环境预检" });
  let taskPlan = readTaskExecutionPlan(runtime.project.rootDir, task.id);
  if (taskPlan === null) {
    taskPlan = buildTaskExecutionPlan({
      taskId: task.id,
      hostId: task.targetHostId,
      platforms: task.platforms,
      env: runtime.baseEnv,
      resetPolicy: task.resetPolicy ?? null,
      warnings: ["plan-rebuilt:no-sidecar"]
    });
    try {
      writeTaskExecutionPlan(runtime.project.rootDir, taskPlan);
    } catch {
      /* 旁车写入失败不阻断；本次仍用内存 plan 校验 */
    }
    say("注意: 未找到任务执行计划旁车，已按任务字段重建（legacy/跨机任务）");
  }
  const planReasons = validateTaskExecutionPlan(taskPlan, {
    platforms: task.platforms,
    targetHostId: task.targetHostId
  });
  if (planReasons.length > 0) {
    const message = `执行计划门禁未通过：${planReasons.join("、")}`;
    await progress
      .report("failed", 5, { message, errorCode: "host-state" })
      .catch(() => undefined);
    await runtime.store
      .updateRegressionTask(runtime.project.rootDir, task.id, {
        status: "failed",
        expectStatuses: ["pending", "claimed", "running"]
      })
      .catch(() => false);
    io.errorLog(`环境错误：${message}`);
    return 2;
  }
  const hostDisk = await checkHostDisk({
    rootPath: runtime.project.rootDir,
    env: runtime.baseEnv
  });
  if (!hostDisk.ok) {
    await progress
      .report("failed", 5, { message: hostDisk.message, errorCode: "host-state" })
      .catch(() => undefined);
    await runtime.store
      .updateRegressionTask(runtime.project.rootDir, task.id, {
        status: "failed",
        expectStatuses: ["pending", "claimed", "running"]
      })
      .catch(() => false);
    io.errorLog(`环境错误：${hostDisk.message}`);
    return 2;
  }
  for (const device of devices.filter((serial) => platformOf(serial) === "android")) {
    const boot = await checkAndroidBootState({
      serial: device,
      env: runtime.baseEnv
    });
    if (!boot.ok) {
      await progress
        .report("failed", 5, { message: boot.message, errorCode: "host-state" })
        .catch(() => undefined);
      await runtime.store
        .updateRegressionTask(runtime.project.rootDir, task.id, {
          status: "failed",
          expectStatuses: ["pending", "claimed", "running"]
        })
        .catch(() => false);
      io.errorLog(`环境错误：${boot.message}`);
      return 2;
    }
    const dialog = await (io.androidSystemDialogReader ?? readAndroidSystemDialog)({
      serial: device,
      env: runtime.baseEnv
    });
    if (dialog.status === "dialog") {
      await persistSystemDialog(runtime, task.id, {
        platform: "android",
        status: "dialog",
        title: dialog.dialog.title,
        message: dialog.dialog.message,
        buttons: dialog.dialog.buttons,
        at: new Date().toISOString()
      });
      const policy = (runtime.baseEnv.AOS_RUNNER_SYSTEM_DIALOG_POLICY ?? "block").trim();
      const detail = `系统弹窗：${dialog.dialog.title ?? "未命名"}${dialog.dialog.buttons.length > 0 ? `（按钮：${dialog.dialog.buttons.join(" / ")}）` : ""}`;
      if (policy !== "warn") {
        await progress
          .report("failed", 5, { message: detail, errorCode: "host-alert" })
          .catch(() => undefined);
        await runtime.store
          .updateRegressionTask(runtime.project.rootDir, task.id, {
            status: "failed",
            expectStatuses: ["pending", "claimed", "running"]
          })
          .catch(() => false);
        io.errorLog(`环境错误：${detail}`);
        return 2;
      }
      io.log(`警告：${detail}（AOS_RUNNER_SYSTEM_DIALOG_POLICY=warn）`);
    } else if (dialog.status === "none") {
      await persistSystemDialog(runtime, task.id, {
        platform: "android",
        status: "clear",
        title: null,
        message: null,
        buttons: [],
        at: new Date().toISOString()
      });
    }
    const storage = await checkAndroidDeviceStorage({
      serial: device,
      env: runtime.baseEnv
    });
    if (!storage.ok) {
      await progress
        .report("failed", 5, { message: storage.message, errorCode: "host-state" })
        .catch(() => undefined);
      await runtime.store
        .updateRegressionTask(runtime.project.rootDir, task.id, {
          status: "failed",
          expectStatuses: ["pending", "claimed", "running"]
        })
        .catch(() => false);
      io.errorLog(`环境错误：${storage.message}`);
      return 2;
    }
  }
  for (const device of devices.filter((serial) => classifyIosSerial(serial) !== null)) {
    const iosEnv = runtime.iosEnvironment();
    const dialogSetting = (iosEnv.AOS_RUNNER_IOS_SYSTEM_DIALOG_CHECK ?? "").trim();
    // 默认只在已配置 Appium 的真机上启用，避免预检为模拟器额外拉起会话。
    const serialKind = classifyIosSerial(device);
    const dialogCheckEnabled =
      dialogSetting === "1" ||
      (dialogSetting !== "0" &&
        serialKind === "device" &&
        (iosEnv.AOS_APPIUM_URL ?? "").trim() !== "") ||
      (dialogSetting !== "0" &&
        serialKind === "simulator" &&
        (iosEnv.AOS_IDB_PATH ?? "").trim() !== "");
    if (!dialogCheckEnabled) continue;
    try {
      const iosDevice = await runtime.iosDevice(device);
      if (iosDevice === null) continue;
      const dialog = await (io.iosSystemDialogReader ?? readIosSystemDialog)({
        device: iosDevice,
        env: runtime.iosEnvironment()
      });
      if (dialog.status === "dialog") {
        await persistSystemDialog(runtime, task.id, {
          platform: "ios",
          status: "dialog",
          title: dialog.dialog.title,
          message: dialog.dialog.message,
          buttons: dialog.dialog.buttons,
          at: new Date().toISOString()
        });
        const policy = (runtime.iosEnvironment().AOS_RUNNER_SYSTEM_DIALOG_POLICY ?? "block").trim();
        const detail = `iOS 系统弹窗：${dialog.dialog.title ?? "未命名"}${dialog.dialog.buttons.length > 0 ? `（按钮：${dialog.dialog.buttons.join(" / ")}）` : ""}`;
        if (policy !== "warn") {
          await progress
            .report("failed", 5, { message: detail, errorCode: "host-alert" })
            .catch(() => undefined);
          await runtime.store
            .updateRegressionTask(runtime.project.rootDir, task.id, {
              status: "failed",
              expectStatuses: ["pending", "claimed", "running"]
            })
            .catch(() => false);
          io.errorLog(`环境错误：${detail}`);
          return 2;
        }
        io.log(`警告：${detail}（AOS_RUNNER_SYSTEM_DIALOG_POLICY=warn）`);
      } else if (dialog.status === "none") {
        await persistSystemDialog(runtime, task.id, {
          platform: "ios",
          status: "clear",
          title: null,
          message: null,
          buttons: [],
          at: new Date().toISOString()
        });
      }
    } catch {
      /* 设备解析失败交给后续 Appium preflight，不在弹窗检查里重复报错 */
    }
  }
  for (const device of devices.filter((serial) => classifyIosSerial(serial) === "device")) {
    const storage = await checkIosDeviceStorage({
      serial: device,
      env: runtime.iosEnvironment()
    });
    if (!storage.ok) {
      await progress
        .report("failed", 5, { message: storage.message, errorCode: "host-state" })
        .catch(() => undefined);
      await runtime.store
        .updateRegressionTask(runtime.project.rootDir, task.id, {
          status: "failed",
          expectStatuses: ["pending", "claimed", "running"]
        })
        .catch(() => false);
      io.errorLog(`环境错误：${storage.message}`);
      return 2;
    }
  }
  const iosRealDevices = devices.filter((serial) => classifyIosSerial(serial) === "device");
  if (iosRealDevices.length > 0) {
    const detection = await runtime.iosAppiumInfo().catch(() => null);
    const blocker = iosDriverPreflight({
      devices: iosRealDevices,
      detection,
      appiumUrl: runtime.iosEnvironment().AOS_APPIUM_URL ?? null,
      env: runtime.iosEnvironment()
    });
    if (!blocker.ok) {
      await progress
        .report("failed", 5, { message: blocker.message, errorCode: blocker.code })
        .catch(() => undefined);
      await runtime.store
        .updateRegressionTask(runtime.project.rootDir, task.id, {
          status: "failed",
          expectStatuses: ["pending", "claimed", "running"]
        })
        .catch(() => false);
      io.errorLog(`环境错误：${blocker.message}`);
      return 2;
    }
  }
  try {
    await runtime.refreshCenterLlm();
  } catch (error) {
    io.errorLog(`中心 LLM 刷新失败（继续使用当前条目）：${errorMessage(error)}`);
  }
  const centerEnabled =
    ((io.env ?? process.env).AOS_LLM_FROM_CENTER ??
      runtime.project.dotenvValues.AOS_LLM_FROM_CENTER ??
      "").trim() === "1";
  if (centerEnabled) {
    const active = await runtime.activeEntry();
    const llmError =
      active === null
        ? "中心未配置 active LLM"
        : await probeCenterLlm(active, { env: runtime.baseEnv });
    if (llmError !== null) {
      await progress.report("failed", 5, {
        message: `LLM 预检失败：${llmError}`,
        errorCode: "llm-unreachable"
      });
      await runtime.store
        .updateRegressionTask(runtime.project.rootDir, task.id, {
          status: "failed",
          expectStatuses: ["pending", "claimed", "running"]
        })
        .catch(() => false);
      io.errorLog(`环境错误：LLM 预检失败：${llmError}`);
      return 2;
    }
  }
  const runnerModeEnv = { ...runtime.project.dotenvValues, ...(io.env ?? process.env) };
  const runnerMode =
    (runnerModeEnv.AOS_LLM_FROM_CENTER ?? "").trim() === "1" ||
    (runnerModeEnv.MOBILE_TESTING_RUNNER_CONTROL_URL ?? "").trim() !== "";
  const restartChildPerTask =
    (runnerModeEnv.AOS_RUNNER_RESTART_CHILD_PER_TASK ?? "1").trim() !== "0";
  if (restartChildPerTask && runnerMode) {
    try {
      await runtime.proxy.markForRestart();
      say("任务开始前已重启 Artemis 子进程（清理陈旧设备锁/孤儿队列）");
    } catch (error) {
      io.errorLog(`任务开始前重启 Artemis 子进程失败：${errorMessage(error)}`);
    }
  }
  await progress.report("app_started", 10, { message: "启动被测应用" });
  const taskApp =
    flags.get("app-path") !== null
      ? ({ ok: true, path: null, sha256: null } as const)
      : await materializeTaskApp(runtime, task, bundle);
  if (!taskApp.ok) {
    io.errorLog(taskApp.error);
    return 2;
  }
  const taskMaterials = await materializeTaskMaterials(runtime, task, bundle);
  if (!taskMaterials.ok) {
    io.errorLog(taskMaterials.error);
    await progress
      .report("failed", 8, { message: taskMaterials.error, errorCode: "materials-unavailable" })
      .catch(() => undefined);
    await runtime.store
      .updateRegressionTask(runtime.project.rootDir, task.id, {
        status: "failed",
        expectStatuses: ["pending", "claimed", "running"]
      })
      .catch(() => false);
    await closeIosAutomation();
    return 2;
  }
  const baseOptions = suiteRunOptions(flags, logcatCollector, iosLogCollector);
  baseOptions.regressionTaskId = task.id;
  baseOptions.resetPolicy = task.resetPolicy ?? null;
  const journeyError = attachJourneyToRunOptions(runtime, flags, task.id, baseOptions, io);
  if (journeyError !== null) {
    io.errorLog(journeyError);
    await closeIosAutomation();
    return 2;
  }
  if (taskMaterials.secrets.length > 0) {
    baseOptions.secrets = taskMaterials.secrets;
    say(`测试资料：${taskMaterials.filename}（secret，${taskMaterials.secrets.length} 个字段）`);
  }
  let completedCases = 0;
  let lastCaseId: string | null = null;
  let lastTraceId: string | null = null;
  const expectedCases = Math.max(
    1,
    (taskCaseIdsForProgress(task)
      ? task.caseIds.length
      : resolvedRefs.reduce((sum, ref) => sum + (ref.caseCount ?? 1), 0)) * Math.max(1, devices.length)
  );
  baseOptions.onCaseEvent = async (event) => {
    if (event.phase === "start") {
      currentCaseId = event.caseId;
      lastCaseEventAt = Date.now();
      await progress.report(
        "acting",
        15 + Math.floor((75 * completedCases) / expectedCases),
        {
          caseId: event.caseId,
          message: `正在执行 ${event.caseId}（第 ${event.index}/${event.total} 个）`
        }
      );
      return;
    }
    completedCases += 1;
    currentCaseId = null;
    lastCaseEventAt = Date.now();
    lastCaseId = event.caseId;
    lastTraceId = event.traceId;
    const passed = event.status === "passed";
    await progress.report(
      "case_finished",
      15 + Math.floor((75 * completedCases) / expectedCases),
      {
        caseId: event.caseId,
        traceId: event.traceId,
        message: passed
          ? `用例完成：${event.caseId}`
          : `用例失败：${event.caseId}${event.error === null || event.error === undefined ? "" : ` · ${event.error}`}`,
        errorCode: passed ? null : "case-failed"
      }
    );
  };
  const taskAppPackage = (task.appPackage ?? "").trim();
  const runnerEnv = { ...runtime.project.dotenvValues, ...(io.env ?? process.env) };
  const appInstallPolicy = (
    runnerEnv.AOS_APP_INSTALL_POLICY ?? "skip-if-present"
  ).trim();
  const expectedAppSha = (taskApp.sha256 ?? "").trim();
  const androidDevices = devices.filter((serial) => classifyIosSerial(serial) === null);
  const iosDeviceTargets = devices.filter((serial) => classifyIosSerial(serial) === "device");
  const iosSimulatorTargets = devices.filter(
    (serial) => classifyIosSerial(serial) === "simulator"
  );
  if ((runnerEnv.AOS_ANDROID_INSTALL_MODE ?? "").trim() === "artemis") {
    io.errorLog(
      "AOS_ANDROID_INSTALL_MODE=artemis 已停用：Android 安装统一走 runner 单次 adb install -r -t（Artemis 安装冲突时会卸载应用，等同清空 app 数据）"
    );
  }
  const installedShaMatches = async (serials: string[]): Promise<boolean[]> =>
    await Promise.all(
      serials.map((serial) =>
        androidInstalledApkMatches(runnerEnv, serial, taskAppPackage, expectedAppSha)
      )
    );
  const failAppInstall = async (message: string): Promise<number> => {
    io.errorLog(message);
    const at = new Date().toISOString();
    await progress
      .report("failed", 10, { message, errorCode: "app-install-failed" })
      .catch(() => undefined);
    await runtime.store
      .updateRegressionTask(runtime.project.rootDir, task.id, {
        status: "failed",
        startedAt: task.startedAt ?? at,
        finishedAt: at,
        expectStatuses: ["pending", "claimed", "running"]
      })
      .catch(() => false);
    await closeIosAutomation();
    return 2;
  };
  const failAppVersion = async (
    message: string,
    errorCode: "app-not-installed" | "app-version-mismatch" | "app-version-unavailable",
    actual: string | null
  ): Promise<number> => {
    io.errorLog(message);
    const at = new Date().toISOString();
    await progress
      .report("failed", 10, { message, errorCode })
      .catch(() => undefined);
    await runtime.store
      .updateRegressionTask(runtime.project.rootDir, task.id, {
        status: "failed",
        startedAt: task.startedAt ?? at,
        finishedAt: at,
        appVersionActual: actual,
        appVersionCheck: errorCode === "app-version-mismatch" ? "mismatched" : "unavailable",
        appVersionCheckedAt: at,
        expectStatuses: ["pending", "claimed", "running"]
      })
      .catch(() => false);
    await closeIosAutomation();
    return 2;
  };
  const iosInstallMode = task.appInstallMode ?? (task.appAssetId === null ? "installed" : "asset");
  const expectedIosVersion = (task.appVersionExpected ?? "").trim();
  if (iosInstallMode === "installed" && iosDeviceTargets.length > 0) {
    if (taskAppPackage === "") {
      return await failAppVersion(
        "设备已安装模式需要应用包名（bundle ID）；请在任务里填写应用包名后重跑",
        "app-not-installed",
        null
      );
    }
    await progress
      .report("app_started", 8, { message: "校验 iOS 已安装应用版本" })
      .catch(() => undefined);
    const checkedAt = new Date().toISOString();
    const readVersion = io.iosAppVersionReader ?? readIosInstalledAppVersion;
    const checks: Array<{
      serial: string;
      read: Awaited<ReturnType<typeof readIosInstalledAppVersion>>;
    }> = [];
    for (const serial of iosDeviceTargets) {
      const read = await readVersion({
        udid: serial,
        bundleId: taskAppPackage,
        env: runnerEnv
      });
      checks.push({ serial, read });
    }
    const verdict = evaluateIosVersionChecks({
      bundleId: taskAppPackage,
      expected: expectedIosVersion,
      checks
    });
    if (!verdict.ok) {
      return await failAppVersion(verdict.message, verdict.code, verdict.actual);
    }
    await runtime.store
      .updateRegressionTask(runtime.project.rootDir, task.id, {
        appVersionActual: verdict.actual,
        appVersionCheck: verdict.check,
        appVersionCheckedAt: checkedAt
      })
      .catch(() => false);
    say(
      expectedIosVersion === ""
        ? `设备已安装版本：${verdict.actual ?? "未知"}（未填期望版本，跳过校验）`
        : `设备已安装版本：${verdict.actual ?? "未知"}（期望 ${expectedIosVersion}，校验通过）`
    );
  }
  if (taskApp.path !== null) {
    let handled = false;
    if (iosInstallMode === "installed" && taskApp.path.toLowerCase().endsWith(".ipa")) {
      say("任务安装方式为设备已安装：忽略 IPA 资产（不重复安装）");
      handled = true;
    }
    if (androidDevices.length > 0 && taskApp.path.toLowerCase().endsWith(".apk")) {
      const alreadyInstalled =
        appInstallPolicy !== "always" &&
        expectedAppSha !== "" &&
        taskAppPackage !== "" &&
        (await installedShaMatches(androidDevices)).every(Boolean);
      if (alreadyInstalled) {
        say(
          `应用 ${taskAppPackage} 已安装且 APK SHA 一致（${expectedAppSha.slice(0, 12)}）：跳过重复安装（AOS_APP_INSTALL_POLICY=always 可强制）`
        );
      } else {
        for (const serial of androidDevices) {
          const installed = await adbInstallAndroidApk(runnerEnv, serial, taskApp.path);
          if (!installed.ok) {
            return await failAppInstall(`安装包安装失败（${serial}）：${installed.error}`);
          }
        }
        if (
          expectedAppSha !== "" &&
          taskAppPackage !== "" &&
          !(await installedShaMatches(androidDevices)).every(Boolean)
        ) {
          return await failAppInstall(
            `安装后 APK SHA 校验失败：期望 ${expectedAppSha.slice(0, 12)}，设备上的安装包与下发包不一致`
          );
        }
        say(
          `任务安装包：${path.basename(taskApp.path)}（adb install -r 成功${expectedAppSha === "" ? "" : "，APK SHA 校验通过"}）`
        );
      }
      handled = true;
    }
    if (
      iosDeviceTargets.length > 0 &&
      iosInstallMode === "asset" &&
      taskApp.path.toLowerCase().endsWith(".ipa")
    ) {
      await progress
        .report("app_started", 8, { message: "安装 iOS 安装包（每台设备一次）" })
        .catch(() => undefined);
      for (const serial of iosDeviceTargets) {
        const installed = await runtime.iosWda().installIpa(serial, taskApp.path);
        if (!installed.ok) {
          return await failAppInstall(
            `iOS 安装包安装失败（${serial}）：${installed.error}${iosBuildFailureHint(installed.error)}`
          );
        }
      }
      say(
        `任务安装包：${path.basename(taskApp.path)}（iOS 真机安装完成；用例内不再重复安装）`
      );
      handled = true;
    }
    if (iosSimulatorTargets.length > 0) {
      say(
        `任务安装包：${path.basename(taskApp.path)}（iOS 模拟器不支持 app_path：跳过安装，使用已安装应用）`
      );
      handled = true;
    }
    // 硬保险：Android 任务包绝不再交给 Artemis 安装——其 adbutils 在版本/签名冲突时
    // 会先 pm uninstall 再重装，等于清空 app 数据；iOS 已在套件开始安装一次。
    baseOptions.appPath = handled ? undefined : taskApp.path;
  }
  if (baseOptions.lockedAppPackage === undefined && taskAppPackage !== "") {
    baseOptions.lockedAppPackage = taskAppPackage;
    say(`任务应用包名：${taskAppPackage}（执行前锁定并启动）`);
  }
  const taskCaseIds = task.caseIds ?? [];
  if (taskCaseIds.length > 0 && flags.list("case").length === 0) {
    baseOptions.caseIds = [...taskCaseIds];
    say(`任务用例过滤：${taskCaseIds.length} 条（仅执行指定 caseId）`);
  }
  const quarantine = loadSuiteQuarantine(
    runtime,
    flags.bool("no-quarantine"),
    flags.get("tests") ?? undefined
  );
  baseOptions.quarantinedCaseIds = quarantine.ids;

  const beforeRun = await runtime.store
    .getRegressionTask(runtime.project.rootDir, task.id)
    .catch(() => null);
  if (
    beforeRun?.status === "cancelled" ||
    beforeRun?.status === "stopped" ||
    beforeRun?.status === "stopping"
  ) {
    say("任务已取消或已请求停止：不再执行（可重新派发新任务）");
    return 2;
  }

  let leaseHeld = false;
  const manualLeaseId = `manual:${task.id}`;
  let leaseTimer: ReturnType<typeof setInterval> | null = null;
  let progressTimer: ReturnType<typeof setInterval> | null = null;
  let currentCaseId: string | null = null;
  let lastCaseEventAt = Date.now();
  let clearLeaseTimer: ((handle: ReturnType<typeof setInterval>) => void) | null = null;
  if (io.leasesHeld !== true && localHostId !== null && devices.length > 0) {
    const hostId = localHostId;
    const now = io.leaseTimers?.now ?? (() => Date.now());
    const schedule =
      io.leaseTimers?.setInterval ??
      ((callback: () => void | Promise<void>, ms: number) => setInterval(callback, ms));
    const clear =
      io.leaseTimers?.clearInterval ??
      ((handle: ReturnType<typeof setInterval>) => clearInterval(handle));
    const ttlMs = deviceLeaseTtlMs(io.env ?? process.env);
    let acquired: Awaited<ReturnType<Runtime["store"]["acquireDeviceLeases"]>>;
    try {
      acquired = await runtime.store.acquireDeviceLeases({
        hostId,
        taskId: manualLeaseId,
        projectId: runtime.projectSummary()?.id ?? null,
        serials: devices,
        ttlMs,
        at: new Date(now()).toISOString()
      });
    } catch (error) {
      io.errorLog(`设备租约获取失败：${errorMessage(error)}`);
      return 2;
    }
    if (!acquired.ok) {
      io.errorLog(`设备被占用：${acquired.busy.join("、")}（先等待或释放租约）`);
      return 2;
    }
    leaseHeld = true;
    clearLeaseTimer = clear;
    leaseTimer = schedule(async () => {
      try {
        const renewed = await runtime.store.renewDeviceLeases({
          hostId,
          taskId: manualLeaseId,
          serials: devices,
          ttlMs,
          at: new Date(now()).toISOString()
        });
        if (renewed < devices.length) {
          logWarn(`手动执行设备租约续租不足（${renewed}/${devices.length}）`);
        }
      } catch (error) {
        logWarn(`手动执行设备租约续租失败: ${errorMessage(error)}`);
      }
    }, Math.max(1, Math.trunc(ttlMs / 3)));
    (leaseTimer as { unref?: () => void }).unref?.();
  }

  const previousFlowsOverride = runtime.designFlowsOverride;
  const previousDesignStateDir = runtime.designStateDir;
  runtime.designFlowsOverride = crossProject ? taskFlowsPath : previousFlowsOverride;
  runtime.designStateDir = crossProject ? taskWorkspaceDir : previousDesignStateDir;
  try {
    let markedRunning = false;
    try {
      markedRunning = await runtime.store.updateRegressionTask(runtime.project.rootDir, task.id, {
        status: "running",
        expectStatuses: ["claimed", "running"]
      });
    } catch (error) {
      logWarn(`任务状态回写失败: ${errorMessage(error)}`);
      say("注意: 任务状态回写失败（运行结果不受影响）");
    }
    if (!markedRunning) {
      const fresh = await runtime.store
        .getRegressionTask(runtime.project.rootDir, task.id)
        .catch(() => null);
      if (
        fresh?.status === "cancelled" ||
        fresh?.status === "stopped" ||
        fresh?.status === "stopping"
      ) {
        say("任务已取消或已请求停止：不再执行（可重新派发新任务）");
        return 2;
      }
      if (fresh?.status === "pending") {
        try {
          markedRunning = await runtime.store.updateRegressionTask(
            runtime.project.rootDir,
            task.id,
            { status: "running", expectStatuses: ["pending"] }
          );
        } catch (error) {
          logWarn(`任务状态回写失败: ${errorMessage(error)}`);
        }
        if (!markedRunning) {
          const again = await runtime.store
            .getRegressionTask(runtime.project.rootDir, task.id)
            .catch(() => null);
          if (
            again?.status === "cancelled" ||
            again?.status === "stopped" ||
            again?.status === "stopping"
          ) {
            say("任务已取消或已请求停止：不再执行（可重新派发新任务）");
            return 2;
          }
          say(`注意: 任务状态未能置为执行中（当前 ${again?.status ?? "未知"}），继续执行`);
        }
      } else {
        say(`注意: 任务状态为 ${fresh?.status ?? "未知"}，未改写为执行中`);
      }
    }

    progressTimer = setInterval(async () => {
      const idleMs = Date.now() - lastCaseEventAt;
      const stalled = idleMs >= 5 * 60_000;
      const percent = 15 + Math.floor((75 * completedCases) / expectedCases);
      try {
        await progress.report(stalled ? "stalled" : "acting", percent, {
          caseId: currentCaseId,
          traceId: lastTraceId,
          message: stalled
            ? `执行停滞：${currentCaseId ?? "当前用例"} 已 ${Math.round(idleMs / 60_000)} 分钟无新事件`
            : `执行中：${currentCaseId ?? "等待用例"} · ${Math.round(idleMs / 1000)}s 无新事件`
        });
      } catch {
        /* 进度上报失败不阻断设备执行 */
      }
    }, 30_000);
    (progressTimer as { unref?: () => void }).unref?.();

    const subRuns: Array<{
      device: string;
      platform: string;
      feature: string;
      total: number;
      passed: number;
      failed: number;
      fixed: number;
      regressed: number;
      runId: string | null;
    }> = [];
    const readinessFailures: IntegrationFailureInput[] = [];
    const runIds: string[] = [];
    const seenByDevice = new Map<string, Set<string>>();
    const platformCases = new Map<string, CompareCaseInput[]>();
    let anyFailure = false;
    let anyExecError = false;
    let anyExecuted = false;
    let anyUiFailure = false;
    let anyUiWeightFailure = false;
    let anySoftGateFailure = false;
    let aborted = false;

    outer: for (const device of devices) {
      const platform = platformOf(device);
      const seen = seenByDevice.get(device) ?? new Set<string>();
      seenByDevice.set(device, seen);
      for (const ref of resolvedRefs) {
        if (shouldAbort?.() === true) {
          aborted = true;
          say("任务已取消：停止后续用例集（保留已执行结果）");
          break outer;
        }
        const archive = readTestsDocument(runtime.configDirAbs, { testsPath: ref.jsonPath });
        if (!archive) {
          io.errorLog(`份不可读（跳过）：${ref.jsonPath}`);
          anyExecError = true;
          continue;
        }
        const requestedCaseIds = baseOptions.caseIds;
        const caseIds = archive.records
          .map((record) => record.id)
          .filter(
            (id) =>
              !seen.has(id) &&
              (requestedCaseIds === undefined || requestedCaseIds.includes(id))
          );
        const deduped = archive.records.length - caseIds.length;
        if (deduped > 0) {
          say(`[${platform}] ${ref.featureName}: 去重 ${deduped} 例（跨份重复 caseId 只跑一次）`);
        }
        if (caseIds.length === 0) {
          say(`[${platform}] ${ref.featureName}: 用例均已在前序份执行（去重跳过）`);
          continue;
        }
        for (const id of caseIds) seen.add(id);
        const startedAtMs = Date.now();
        const report = await runGeneratedTests(runtime, {
          ...baseOptions,
          testsPath: ref.jsonPath,
          deviceSerial: device,
          caseIds,
          ...(shouldAbort === undefined ? {} : { shouldAbort })
        });
        const abortedDuringRun = shouldAbort?.() === true;
        if (abortedDuringRun && report.executed === 0) {
          aborted = true;
          say("任务已取消：跳过未执行的用例集（不登记空批次）");
          break outer;
        }
        anyExecuted = anyExecuted || report.executed > 0;
        readinessFailures.push(...integrationFailuresOfSuite(report.cases));
        const quarantinedFailures = report.cases.filter(
          (entry) => entry.quarantined === true && entry.status !== "passed"
        ).length;
        const uiFailures = report.cases.filter(
          (entry) => entry.quarantined !== true && entry.ui?.status === "failed"
        ).length;
        const uiWeightFailures = report.cases.filter(
          (entry) =>
            entry.quarantined !== true &&
            (entry.ui?.textStyles?.highConfidenceHeavier ?? 0) > 0
        ).length;
        const uiGate =
          (baseOptions.failOnUi === true && uiFailures > 0) ||
          (baseOptions.failOnUiWeight === true && uiWeightFailures > 0);
        if (uiGate) anyUiFailure = true;
        if (baseOptions.failOnUiWeight === true && uiWeightFailures > 0) {
          anyUiWeightFailure = true;
        }
        const softCounters = countSoftFailures(report.cases);
        const softGateFailed =
          baseOptions.failOnSoftAssertions === true &&
          (softCounters.soft > 0 || softCounters.unknown > 0);
        if (softGateFailed) anySoftGateFailure = true;
        const exitCode = !report.ok
          ? 2
          : uiGate
            ? 2
            : report.failed - quarantinedFailures > 0
              ? 1
              : softGateFailed
                ? 1
                : 0;
        if (!report.ok) {
          anyExecError = true;
        } else if (exitCode !== 0) {
          anyFailure = true;
        }
        if (softCounters.soft > 0 || softCounters.unknown > 0) {
          say(
            `[${platform}] ${ref.featureName}: 软断言警告 ${softCounters.soft} 个` +
              (softCounters.unknown > 0 ? `，计数缺失/非法 ${softCounters.unknown} 例` : "") +
              (softGateFailed ? "（严格门禁未通过）" : "（默认不计门禁）")
          );
        }
        const comparison = compareRuns(
          task.baseline === "none"
            ? null
            : await baselineForTask(
                runtime,
                task.id,
                {
                  caseSetId: ref.caseSetId,
                  featureKey: ref.featureKey,
                  platform
                },
                crossProjectRoot ?? undefined
              ),
          outcomeCasesOf(report)
        );
        const manifestAbs = flags.bool("no-save")
          ? null
          : await persistSuiteRunManifest(runtime, report, io, {
              source: "suite-run",
              startedAtMs,
              exitCode,
              coverageIssue: null,
              strict: flags.bool("strict"),
              failOnUncovered: false,
              retry: retryCountOf(flags),
              options: {
                ...baseOptions,
                testsPath: ref.jsonPath,
                deviceSerial: device,
                caseIds
              },
              quarantinedCaseIds: quarantine.ids,
              registration: {
                regressionTaskId: task.id,
                caseSetId: ref.caseSetId,
                featureKey: ref.featureKey,
                featureName: ref.featureName,
                platform,
                runner: io.runnerName ?? os.hostname(),
                caseSetJsonPath: ref.jsonPath
              }
            });
        const artifactPath =
          crossProject && manifestAbs !== null
            ? path.relative(runtime.configDirAbs, manifestAbs)
            : null;
        const runId = await registerSuiteRun(runtime, {
          report,
          trigger: "cli",
          regressionTaskId: task.id,
          caseSetId: ref.caseSetId,
          featureKey: ref.featureKey,
          featureName: ref.featureName,
          platform,
          device,
          runner: io.runnerName ?? null,
          exitCode,
          startedAtMs,
          finishedAtMs: Date.now(),
          manifestPath: manifestAbs,
          ...(artifactPath === null ? {} : { artifactPath }),
          comparison
        });
        if (runId) runIds.push(runId);
        platformCases.set(platform, [
          ...(platformCases.get(platform) ?? []),
          ...outcomeCasesOf(report)
        ]);
        subRuns.push({
          device,
          platform,
          feature: ref.featureName,
          total: report.total,
          passed: report.passed,
          failed: report.failed,
          fixed: comparison.fixed,
          regressed: comparison.regressed,
          runId
        });
        say(
          `[${platform}] ${ref.featureName}: pass ${report.passed}/${report.total} · 修复${comparison.fixed} 回归${comparison.regressed}` +
            (comparison.baseline === "established" ? "（基准建立）" : "") +
            (runId ? ` · run ${runId}` : " · 未登记")
        );
        if (abortedDuringRun) {
          aborted = true;
          say("任务已取消：停止后续用例集（保留已执行结果）");
          break outer;
        }
      }
    }
    if (aborted) anyExecError = true;

    const finalStatus: "completed" | "partial" | "failed" = !anyExecuted
      ? "failed"
      : anyFailure ||
          anyExecError ||
          anyUiFailure ||
          anyUiWeightFailure ||
          anySoftGateFailure
        ? "partial"
        : "completed";
    const duringRun = await runtime.store
      .getRegressionTask(runtime.project.rootDir, task.id)
      .catch(() => null);
    const stoppedDuringRun =
      duringRun?.status === "cancelled" ||
      duringRun?.status === "stopped" ||
      duringRun?.status === "stopping";
    let finalWritten = false;
    try {
      finalWritten = await runtime.store.updateRegressionTask(runtime.project.rootDir, task.id, {
        ...(stoppedDuringRun
          ? {}
          : { status: finalStatus, expectStatuses: ["running"] satisfies RegressionTaskStatus[] }),
        runIds
      });
    } catch (error) {
      logWarn(`任务状态回写失败: ${errorMessage(error)}`);
    }
    if (!finalWritten) {
      const fresh = await runtime.store
        .getRegressionTask(runtime.project.rootDir, task.id)
        .catch(() => null);
      if (
        stoppedDuringRun ||
        fresh?.status === "cancelled" ||
        fresh?.status === "stopped" ||
        fresh?.status === "stopping"
      ) {
        say("任务已取消：保留取消状态（不回写终态、不自动重试）");
      } else {
        logWarn(`任务状态已变化（${fresh?.status ?? "未知"}），未覆盖终态`);
        say(`注意: 任务状态已变化（当前 ${fresh?.status ?? "未知"}），未覆盖终态`);
      }
    } else if (stoppedDuringRun) {
      say("任务已取消：保留取消状态（不回写终态、不自动重试）");
    }

    const deltas = crossPlatformDeltas(
      [...platformCases.entries()].map(([platform, cases]) => ({ platform, cases }))
    );
    const totalPassed = subRuns.reduce((sum, entry) => sum + entry.passed, 0);
    const totalCases = subRuns.reduce((sum, entry) => sum + entry.total, 0);
    await progress.report(finalStatus === "completed" ? "done" : "failed", 100, {
      message: `执行结束：通过 ${totalPassed}/${totalCases}`,
      errorCode: finalStatus === "completed" ? null : `suite-${finalStatus}`,
      ...(lastCaseId === null ? {} : { caseId: lastCaseId }),
      ...(lastTraceId === null ? {} : { traceId: lastTraceId })
    });
    const exitCode = !anyExecuted
      ? 2
      : anyExecError
        ? 2
        : anyUiFailure
          ? 2
          : anyUiWeightFailure
            ? 2
            : anySoftGateFailure
              ? 1
              : anyFailure
                ? 1
                : 0;
    const readiness = integrationReadinessFromFailures(readinessFailures);
    if (jsonMode) {
      io.log(
        JSON.stringify(
          {
            ok: exitCode === 0,
            taskId: task.id,
            status: finalStatus,
            runIds,
            subRuns,
            crossPlatform: deltas,
            readiness
          },
          null,
          2
        )
      );
    } else {
      if (deltas.length > 0) {
        io.log(`跨端差异 ${deltas.length} 条：`);
        for (const delta of deltas.slice(0, 10)) {
          io.log(
            `- ${delta.name}：${Object.entries(delta.results)
              .map(([platform, outcome]) => `${platform}=${outcome}`)
              .join(" ")}`
          );
        }
      }
      io.log(
        `回归任务 ${task.id}: ${finalStatus} · 设备运行 ${subRuns.length} · pass ${totalPassed}/${totalCases}`
      );
      logIntegrationReadiness(readiness, io.log);
    }
    return exitCode;
  } finally {
    runtime.designFlowsOverride = previousFlowsOverride;
    runtime.designStateDir = previousDesignStateDir;
    if (crossProject) {
      try {
        const pruned = pruneRunnerWorkspaces({
          configDirAbs: runtime.configDirAbs,
          env: runtime.baseEnv
        });
        for (const error of pruned.errors) logWarn(error);
        if (pruned.removed.length > 0) {
          say(`清理过期跨项目工作区：${pruned.removed.length} 个（保留 ${pruned.retained}）`);
        }
      } catch (error) {
        logWarn(`清理跨项目工作区失败: ${errorMessage(error)}`);
      }
    }
    if (progressTimer !== null) clearInterval(progressTimer);
    if (leaseTimer !== null && clearLeaseTimer !== null) clearLeaseTimer(leaseTimer);
    if (leaseHeld && localHostId !== null) {
      try {
        await runtime.store.releaseDeviceLeases({ hostId: localHostId, taskId: manualLeaseId });
      } catch (error) {
        logWarn(`释放设备租约失败: ${errorMessage(error)}`);
      }
    }
    // 任务结束后立即关闭 iOS 真机 Appium/WDA 会话，避免设备长期停留在
    // “Automation Running”；下一条任务会按需重新拉起。
    await closeIosAutomation();
  }
}

async function suiteRun(
  runtime: Runtime,
  flags: ParsedFlags,
  io: SuiteIo,
  logcatCollector?: LogcatCollector,
  iosLogCollector?: IosLogCollectorFn
): Promise<number> {
  const taskId = flags.get("task");
  if (taskId) {
    return await suiteRunTask(runtime, flags, io, taskId, logcatCollector, iosLogCollector, io.shouldAbort);
  }
  const runOptions = suiteRunOptions(flags, logcatCollector, iosLogCollector);
  const journeyError = attachJourneyToRunOptions(runtime, flags, null, runOptions, io);
  if (journeyError !== null) {
    io.errorLog(journeyError);
    return 2;
  }
  const configuredTests = flags.get("tests");
  const pendingPath = configuredTests
    ? path.resolve(runtime.project.rootDir, configuredTests)
    : path.join(runtime.configDirAbs, "design", "tests.json");
  if (!isImportedTestsFile(pendingPath) && pendingApiBlocked(flags, pendingPath)) {
    io.errorLog(`API 变更说明待补充（apiReview.status=pending）：先补 apiSpec，或传 --allow-pending-api；${pendingPath}`);
    return 2;
  }
  const requestedCases = splitList(flags.list("case"));
  if (requestedCases.length > 0) {
    const selected = resolveCaseSelectors(runtime.configDirAbs, pendingPath, requestedCases);
    if (selected.errors.length > 0) {
      for (const line of selected.errors) io.errorLog(line);
      return 2;
    }
    runOptions.caseIds = selected.ids;
  }
  const retryCount = retryCountOf(flags);
  const batch = await executeSuiteBatch(
    runtime,
    {
      options: runOptions,
      source: "suite-run",
      quarantine: flags.bool("no-quarantine") ? "skip" : "load",
      retry: retryCount,
      resolveCoverageIssue: (report) =>
        flags.bool("fail-on-uncovered")
          ? gateIssueForTests(report.testsPath, report.preflight, { strict: flags.bool("strict") })
          : null,
      strict: flags.bool("strict"),
      failOnUncovered: flags.bool("fail-on-uncovered"),
      registration: {
        platform: runOptions.deviceSerial ? platformOf(runOptions.deviceSerial) : null
      },
      persist: !flags.bool("no-save"),
      logRegistration: false
    },
    io
  );
  const report = batch.report;
  const coverageIssue = batch.coverageIssue;
  const readiness = readinessOfSuite(report);
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ...report, readiness }, null, 2));
  } else {
    io.log(`套件: ${report.testsPath}`);
    if (flags.bool("strict") && !flags.bool("fail-on-uncovered")) {
      io.log("注意: --strict 需与 --fail-on-uncovered 同时使用才参与门禁");
    }
    for (const message of batch.quarantineMessages) {
      io.log(message);
    }
    if (report.preflight) {
      if (!report.preflight.coverage.available) {
        io.log(`预检: 弱用例 ${report.preflight.weakCases.length} 条 · 覆盖校验不可用（缺 flows.json）`);
      } else {
        const generation = report.preflight.generation as {
          truncated?: unknown;
          entryFallback?: unknown;
        } | null;
        const notes = [
          generation?.truncated === true ? "路径截断" : null,
          generation?.entryFallback === true ? "入口回退" : null
        ].filter((note): note is string => note !== null);
        const explore = report.preflight.coverage.explore;
        io.log(
          `预检: 弱用例 ${report.preflight.weakCases.length} 条 · 未硬覆盖屏幕 ${report.preflight.coverage.uncoveredScreens.length} · 未硬覆盖边 ${report.preflight.coverage.uncoveredEdges.length}` +
            ` · 探索缺口 屏 ${explore.uncoveredScreens.length}/边 ${explore.uncoveredEdges.length}（不阻断）` +
            (notes.length > 0 ? ` · ${notes.join(" · ")}` : "")
        );
      }
    }
    if (report.apiErrorCatalog) {
      io.log(
        `错误码注册表: ${report.apiErrorCatalog.rules} 条规则${report.apiErrorCatalog.errors.length > 0 ? `（${report.apiErrorCatalog.errors.length} 条无效）` : ""}`
      );
    }
    for (const entry of report.cases) {
      const label =
        entry.status === "passed" ? "PASS" : entry.status === "failed" ? "FAIL" : entry.status.toUpperCase();
      const failure = entry.failure
        ? ` · 失败域 ${entry.failure.domain}(${entry.failure.confidence})：${entry.failure.reason}`
        : "";
      const scriptNote = entry.scriptProvenance
        ? ` · 脚本 断言${entry.scriptProvenance.asserts}/探索${entry.scriptProvenance.explores}`
        : "";
      const apiNote =
        entry.apiErrors.length > 0
          ? ` · API 错误 ${entry.apiErrors.map((error) => `${error.code}(${error.verdict})`).join("、")}`
          : "";
      const degraded = entry.apiErrorsDegraded ? ` · API 采集降级(${entry.apiErrorsDegraded})` : "";
      const quarantineNote = entry.quarantined === true ? " · 已隔离（不计门禁）" : "";
      const retryNote = entry.retry
        ? ` · 重试 ${entry.retry.attempts} 次：${entry.status} → ${entry.retry.finalStatus}${
            entry.retry.flaky ? "（flaky，不计首跑）" : ""
          }`
        : "";
      const uiNote = entry.ui
        ? entry.ui.status === "unverified"
          ? ` · UI 未验证${entry.ui.reason ? `(${entry.ui.reason})` : ""}`
          : ` · UI ${entry.ui.status.toUpperCase()}`
        : "";
      const adherence = entry.testSummary?.adherence;
      const adherenceNote =
        adherence && (adherence.checkable ?? 0) > 0
          ? ` · 脚本断言 ${adherence.satisfied ?? 0}/${adherence.checkable ?? 0}${
              adherence.unresolved > 0 ? `（未命中 ${adherence.unresolved}）` : ""
            }`
          : "";
      const engineNote = entry.engine ? ` · 引擎 ${entry.engine}` : "";
      io.log(
        `[${label}] ${entry.name} (${entry.caseId}) trace=${entry.traceId ?? "-"}${failure}${scriptNote}${adherenceNote}${engineNote}${apiNote}${degraded}${quarantineNote}${retryNote}${uiNote}`
      );
      if (entry.traceId && entry.status !== "passed") {
        io.log(`       证据: node dist/cli.js suite evidence ${entry.traceId}`);
      }
    }
    io.log(
      `结果: pass ${report.passed} / fail ${report.failed} / skipped ${report.skipped}（executed ${report.executed}）`
    );
    if (report.journey) {
      io.log(
        `旅程: ${report.journey.id} · 启动 ${report.journey.launches} · stay ${report.journey.stay} · deep-link ${report.journey.deepLink} · walk ${report.journey.walk} · reset ${report.journey.reset} · 回退 ${report.journey.fallbackResets} · 疑似状态依赖 ${report.journey.suspectedStateDependencies}`
      );
    }
    if ((report.warned ?? 0) > 0) {
      io.log(
        `软断言警告: ${report.warned} 例 passed-with-warnings（默认不计门禁；--fail-on-soft-assertions 可升级）`
      );
    }
    if ((report.unknownAssertionCounters ?? 0) > 0) {
      io.log(
        `软断言计数缺失: ${report.unknownAssertionCounters} 例（严格模式 fail closed）`
      );
    }
    if (flags.bool("fail-on-soft-assertions")) {
      const softCounters = countSoftFailures(report.cases);
      const softGateFailed = softCounters.soft > 0 || softCounters.unknown > 0;
      io.log(
        `软断言门禁: ${softGateFailed ? "未通过" : "通过"}（soft ${softCounters.soft}` +
          (softCounters.unknown > 0 ? ` / unknown ${softCounters.unknown}` : "") +
          "）"
      );
      if (softGateFailed) {
        io.errorLog(
          softCounters.soft > 0
            ? `--fail-on-soft-assertions：${softCounters.soft} 个非隔离软断言失败（soft-assertions:${softCounters.soft}）。`
            : `--fail-on-soft-assertions：${softCounters.unknown} 例断言计数缺失/非法（soft-assertions:unknown）。`
        );
      }
    }
    if (report.ui) {
      io.log(
        `UI: pass ${report.ui.passed} / fail ${report.ui.failed} / 未验证 ${report.ui.unverified}` +
          (report.ui.notApplicable > 0 ? ` / n/a ${report.ui.notApplicable}` : "")
      );
    }
    if (report.uiCoverage) {
      const coverage = report.uiCoverage;
      const missing = coverage.contractNotCompared;
      const missingText =
        missing.length === 0
          ? ""
          : ` · 契约未覆盖 ${missing.length}（${missing
              .slice(0, 8)
              .map((screen) => screen.name || screen.id)
              .join("、")}${missing.length > 8 ? "…" : ""}）`;
      io.log(
        `UI 覆盖: 契约 ${coverage.contractScreens} 屏${
          (coverage.contractStates ?? 0) > 0 ? ` + ${coverage.contractStates} 状态` : ""
        } · 已比对 ${coverage.comparedScreens.length} 屏` +
          missingText +
          ` · 请求 ${coverage.requested}/匹配 ${coverage.matched}/跳过 ${coverage.skipped}/未匹配 ${coverage.unmatched}`
      );
    }
    if (report.blockedMetrics) {
      io.log(blockedMetricsLine(report.blockedMetrics));
    }
    if (flags.bool("fail-on-ui")) {
      const uiFailures = report.cases.filter(
        (entry) => entry.quarantined !== true && entry.ui?.status === "failed"
      ).length;
      io.log(`UI 门禁: ${uiFailures > 0 ? "未通过" : "通过"}（fail ${uiFailures}；unverified 不阻断）`);
      if (uiFailures > 0) {
        io.errorLog(
          `--fail-on-ui：${uiFailures} 例 UI failed（仅 lossless PNG 的 blocker/major；unverified 不阻断）。`
        );
      }
    }
    if (flags.bool("fail-on-ui-weight")) {
      const weightFailures = report.cases.filter(
        (entry) =>
          entry.quarantined !== true &&
          (entry.ui?.textStyles?.highConfidenceHeavier ?? 0) > 0
      ).length;
      io.log(
        `UI 字重门禁: ${weightFailures > 0 ? "未通过" : "通过"}（高置信 heavier ${weightFailures} 例；unverified 不阻断）`
      );
      if (weightFailures > 0) {
        io.errorLog(
          `--fail-on-ui-weight：${weightFailures} 例命中高置信字重 heavier（confidence ≥0.7）。`
        );
      }
    }
    if (flags.bool("fail-on-unresolved")) {
      const unresolvedCases = report.cases.filter(
        (entry) =>
          entry.quarantined !== true &&
          (entry.testSummary?.adherence?.unresolved ?? 0) > 0
      ).length;
      io.log(
        `脚本硬断言门禁: ${unresolvedCases > 0 ? "未通过" : "通过"}（未命中断言 ${unresolvedCases} 例；无 adherence 的旧产物不阻断）`
      );
      if (unresolvedCases > 0) {
        io.errorLog(
          `--fail-on-unresolved：${unresolvedCases} 例存在未命中的脚本断言（【AOS-EXPECT】）。`
        );
      }
    }
    const flakyCount = report.cases.filter((entry) => entry.retry?.flaky === true).length;
    if (flakyCount > 0) {
      io.log(`重试转绿 ${flakyCount} 例（flaky，首跑结果仍为准）`);
    }
    const quarantinedFailed = report.cases.filter(
      (entry) => entry.quarantined === true && entry.status !== "passed"
    ).length;
    if (quarantinedFailed > 0) {
      io.log(`隔离 ${quarantinedFailed} 例失败（不计门禁）`);
    }
    logIntegrationReadiness(readiness, io.log);
    if (!report.ok) io.errorLog(`套件未执行: ${report.error ?? "无可提交用例"}`);
    if (coverageIssue) io.errorLog(coverageIssue);
    if (!flags.bool("no-save")) {
      io.log(
        batch.runId !== null
          ? suiteRegistrationLine({ runId: batch.runId, comparison: batch.comparison })
          : "登记降级: suite run 未入库（见日志）"
      );
    }
  }
  return batch.exitCode;
}

function flowsFingerprintStatus(
  configDirAbs: string,
  testsPath: string,
  flowsPath: string
): { declared: string | null; current: string | null; stale: boolean } {
  let declared: string | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(testsPath, "utf-8")) as { flowsFingerprint?: unknown };
    if (typeof parsed.flowsFingerprint === "string" && parsed.flowsFingerprint !== "") {
      declared = parsed.flowsFingerprint;
    }
  } catch {
    return { declared: null, current: null, stale: false };
  }
  const graph = loadDesignFlowGraph(configDirAbs, { flowsPath });
  const current = graph === null ? null : flowGraphFingerprint(graph);
  return {
    declared,
    current,
    stale: declared !== null && current !== null && declared !== current
  };
}

/** Pure static coverage check: no device, no case submission (CI pre-merge). */
async function suiteCheck(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const defaultTestsPath = path.join(runtime.configDirAbs, "design", "tests.json");
  const customTests = flags.get("tests");
  const testsPath = customTests ? path.resolve(runtime.project.rootDir, customTests) : defaultTestsPath;
  const effectiveFlowsPath = designFlowsPath(runtime);
  const semanticsFlag = flags.get("semantics");
  const semanticsPath =
    semanticsFlag !== null
      ? path.resolve(runtime.project.rootDir, semanticsFlag)
      : path.join(runtime.configDirAbs, "design", "ui-semantics.json");
  const dynamicBaselineFlag = flags.get("dynamic-baseline");
  const dynamicBaselinePath =
    dynamicBaselineFlag !== null
      ? path.resolve(runtime.project.rootDir, dynamicBaselineFlag)
      : path.join(runtime.configDirAbs, "design", "ui-dynamic-baseline.json");
  const updateDynamicBaseline = flags.bool("update-dynamic-baseline");
  const dynamicBaselineExists = fs.existsSync(dynamicBaselinePath);
  let dynamicBaseline: Awaited<ReturnType<typeof loadUiParityBaseline>>["file"] = null;
  if (
    (dynamicBaselineFlag !== null || dynamicBaselineExists) &&
    !(updateDynamicBaseline && !dynamicBaselineExists)
  ) {
    const loaded = loadUiParityBaseline(dynamicBaselinePath);
    if (loaded.errors.length > 0) {
      io.errorLog(`读取 dynamic baseline 失败: ${loaded.errors.join(" | ")}`);
      return 2;
    }
    dynamicBaseline = loaded.file;
  }
  const preflight = preflightGeneratedTests(runtime.configDirAbs, {
    testsPath,
    flowsPath: effectiveFlowsPath,
    semanticsPath,
    ...(dynamicBaseline !== null ? { dynamicBaseline } : {})
  });
  if (!preflight) {
    const message = `无法读取用例文件：${testsPath}`;
    if (flags.bool("json")) {
      io.log(JSON.stringify({ ok: false, testsPath, error: message }, null, 2));
    } else {
      io.errorLog(message);
    }
    return 2;
  }

  if (!isImportedTestsFile(testsPath) && pendingApiBlocked(flags, testsPath)) {
    io.errorLog(`API 变更说明待补充（apiReview.status=pending）：先补 apiSpec，或传 --allow-pending-api；${testsPath}`);
    return 2;
  }
  if (
    preflight.dynamicContent.semanticsError !== null &&
    (semanticsFlag !== null || fs.existsSync(semanticsPath))
  ) {
    io.errorLog(`ui-semantics 解析失败: ${preflight.dynamicContent.semanticsError}`);
    return 2;
  }
  let dynamicContent = preflight.dynamicContent;
  if (updateDynamicBaseline) {
    const entries: UiParityBaselineEntry[] = [];
    for (const entry of dynamicContent.cases) {
      for (const text of entry.texts) {
        entries.push({
          tool: "check-dynamic",
          caseId: entry.caseId,
          kind: "dynamic-content",
          text
        });
      }
    }
    try {
      writeUiParityBaseline(dynamicBaselinePath, entries);
    } catch (error) {
      io.errorLog(`写入 dynamic baseline 失败: ${errorMessage(error)}`);
      return 2;
    }
    dynamicContent = {
      ...dynamicContent,
      cases: dynamicContent.cases.map((entry) => ({ ...entry, baselined: false })),
      fresh: dynamicContent.total,
      baselined: 0
    };
  }
  const failOnDynamic = flags.bool("fail-on-dynamic");
  const coverage = preflight.coverage;
  const imported = isImportedTestsFile(testsPath);
  const flowsFingerprint = flowsFingerprintStatus(runtime.configDirAbs, testsPath, effectiveFlowsPath);
  const issue = gateIssueForTests(testsPath, preflight, { strict: flags.bool("strict") });
  const routeDrift =
    !imported && coverage.available
      ? coverage.screens.filter((screen) => !coverage.designScreens.includes(screen))
      : [];
  const generation = preflight.generation as {
    truncated?: unknown;
    entryFallback?: unknown;
  } | null;
  const notes = [
    generation?.truncated === true ? "路径截断" : null,
    generation?.entryFallback === true ? "入口回退" : null
  ].filter((note): note is string => note !== null);

  if (flags.bool("json")) {
    io.log(
      JSON.stringify(
        {
          ok: issue === null && !(failOnDynamic && dynamicContent.fresh > 0),
          testsPath,
          imported,
          cases: preflight.cases,
          weakCases: preflight.weakCases,
          coverage,
          generation: preflight.generation,
          dynamicContent,
          designWarnings: preflight.designWarnings,
          designWarningSummary: preflight.designWarningSummary,
          designWarningsSource: preflight.designWarningsSource,
          designWarningsSnapshotAt: preflight.designWarningsSnapshotAt,
          designWarningsStale: preflight.designWarningsStale,
          routeDrift,
          flowsFingerprint,
          issue
        },
        null,
        2
      )
    );
  } else {
    io.log(`静态覆盖检查: ${testsPath}`);
    if (flowsFingerprint.stale) {
      io.log("警告: flows.json 已更新（flowsFingerprint 不一致）；请重新生成用例以保持跨端同步");
    }
    io.log(`用例: ${preflight.cases} · 弱用例 ${preflight.weakCases.length}`);
    if (dynamicContent.semanticsPath === null) {
      io.log("动态内容: 未配置 ui-semantics/dynamicExamples（不检查；非穷尽）");
    } else {
      io.log(
        `动态内容: ${dynamicContent.total} 例（fresh ${dynamicContent.fresh} / baselined ${dynamicContent.baselined}）` +
          " · 仅匹配已登记 dynamicExamples/dynamicPatterns，非穷尽；新动态值需 owner 更新词表"
      );
      for (const entry of dynamicContent.cases) {
        io.log(
          `  - ${entry.caseId} ${entry.name}: ${entry.texts.join("、")}${entry.baselined ? "（baselined）" : ""}`
        );
      }
    }
    io.log(
      renderDesignWarningLine({
        designWarningSummary: preflight.designWarningSummary,
        designWarningsSource: preflight.designWarningsSource,
        designWarningsStale: preflight.designWarningsStale
      })
    );
    if (imported) {
      io.log("覆盖: n/a (imported)");
    } else if (!coverage.available) {
      io.log("覆盖: 不可用（缺 flows.json）");
    } else {
      io.log(
        `覆盖: 未硬覆盖屏幕 ${coverage.uncoveredScreens.length} · 未硬覆盖跳转 ${coverage.uncoveredEdges.length}` +
          ` · 探索缺口 屏 ${coverage.explore.uncoveredScreens.length}/边 ${coverage.explore.uncoveredEdges.length}（不阻断）` +
          (notes.length > 0 ? ` · ${notes.join(" · ")}` : "")
      );
      if (coverage.uncoveredScreens.length > 0) {
        io.log(`  未硬覆盖屏幕: ${coverage.uncoveredScreens.join("、")}`);
      }
      if (coverage.uncoveredEdges.length > 0) {
        io.log(`  未硬覆盖跳转: ${coverage.uncoveredEdges.join("、")}`);
      }
      if (coverage.explore.uncoveredScreens.length > 0 || coverage.explore.uncoveredEdges.length > 0) {
        io.log(
          `  探索未覆盖（仅报告）: 屏 ${coverage.explore.uncoveredScreens.join("、") || "-"} · 跳转 ${
            coverage.explore.uncoveredEdges.join("、") || "-"
          }`
        );
      }
    }
    if (routeDrift.length > 0) {
      io.log(`路线漂移（测试引用、设计缺失）: ${routeDrift.join("、")}（警告，不阻断）`);
    }
    if (failOnDynamic && dynamicContent.fresh > 0) {
      io.errorLog(
        `动态内容未基线化：${dynamicContent.fresh} 例把设计样例/动态值写成断言；用 --update-dynamic-baseline 固化历史或修正用例`
      );
    }
    if (issue) io.errorLog(issue);
    else if (!(failOnDynamic && dynamicContent.fresh > 0)) {
      io.log(flags.bool("strict") ? "结论: 完整（--strict 弱断言 0）" : "结论: 完整");
    }
  }
  return issue === null && !(failOnDynamic && dynamicContent.fresh > 0) ? 0 : 2;
}

async function defaultXcResultReader(xcresultPath: string): Promise<unknown> {
  const { execFile } = await import("node:child_process");
  return await new Promise((resolve, reject) => {
    execFile(
      "xcrun",
      ["xcresulttool", "get", "test-results", "tests", "--path", xcresultPath, "--format", "json"],
      { maxBuffer: 128 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          reject(new Error(`xcresulttool 读取失败: ${error.message}`));
          return;
        }
        try {
          resolve(JSON.parse(stdout));
        } catch (parseError) {
          reject(new Error(`xcresulttool 输出无法解析: ${errorMessage(parseError)}`));
        }
      }
    );
  });
}

/** Differential calibration: deterministic suite (xcresult) vs MCP ledger. */
async function suiteCalibrate(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  deps: { xcresultReader?: (xcresultPath: string) => Promise<unknown> }
): Promise<number> {
  const reportFlag = flags.get("report");
  const xcresultFlag = flags.get("xcresult");
  if (!reportFlag && !xcresultFlag) {
    io.errorLog(
      "用法: mobile-testing-mcp suite calibrate (--report <json|junit.xml>|--xcresult <bundle>) [--tests <path>] [--limit <n>] [--no-sync] [--no-save] [--out <dir>] [--fail-on-miss]"
    );
    return 2;
  }

  let xcInput: unknown;
  let xcSource: string;
  try {
    if (reportFlag) {
      xcSource = path.resolve(runtime.project.rootDir, reportFlag);
      const raw = fs.readFileSync(xcSource, "utf-8");
      xcInput = raw.trim().startsWith("<") ? raw : JSON.parse(raw);
    } else {
      xcSource = path.resolve(runtime.project.rootDir, xcresultFlag!);
      const reader = deps.xcresultReader ?? defaultXcResultReader;
      xcInput = await reader(xcSource);
    }
  } catch (error) {
    io.errorLog(`校准输入读取失败: ${errorMessage(error)}`);
    return 2;
  }
  const xcTests = parseTestResults(xcInput);
  if (xcTests.length === 0) {
    io.errorLog(`警告: 未从输入解析出任何用例（${xcSource}）`);
  }

  const defaultTestsPath = path.join(designDir(runtime.configDirAbs), "tests.json");
  const customTests = flags.get("tests");
  const testsPath = customTests ? path.resolve(runtime.project.rootDir, customTests) : defaultTestsPath;
  const testsDocument = readTestsDocument(runtime.configDirAbs, { testsPath });
  if (testsDocument === null) {
    io.errorLog(`无法读取用例文件：${testsPath}`);
    return 2;
  }
  const cases = testsDocument.records.map((record) => ({ id: record.id, name: record.name }));

  if (!flags.bool("no-sync")) {
    await runtime.syncTaskStatuses();
  }
  let tasks: TaskStatRecord[];
  try {
    tasks = await runtime.store.listTasks(runtime.project.rootDir, intOrNull(flags.get("limit")) ?? 200);
  } catch (error) {
    io.errorLog(`无法读取运行台账: ${errorMessage(error)}`);
    return 2;
  }
  const mcpOutcomes = new Map<string, "passed" | "failed" | "pending">();
  const ordered = [...tasks].sort((a, b) => Date.parse(a.submittedAt) - Date.parse(b.submittedAt));
  for (const task of ordered) {
    if (!task.caseId) continue;
    mcpOutcomes.set(
      task.caseId,
      task.status === "completed" ? "passed" : task.status === "submitted" ? "pending" : "failed"
    );
  }

  const report = buildCalibration({
    cases,
    mcpOutcomes,
    xcTests,
    generatedAt: new Date().toISOString(),
    xcSource
  });
  const payload: Record<string, unknown> = { ...report };
  if (!flags.bool("no-save")) {
    const outDir = flags.get("out")
      ? path.resolve(runtime.project.rootDir, flags.get("out")!)
      : path.join(runtime.configDirAbs, "design", "reports");
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = report.generatedAt.slice(0, 19).replace(/[-:]/g, "");
    const savedTo = path.join(outDir, `calibration-${stamp}.json`);
    writeFileAtomic(savedTo, JSON.stringify(payload, null, 2) + "\n");
    payload.savedTo = savedTo;
  }

  if (flags.bool("json")) {
    io.log(JSON.stringify(payload, null, 2));
  } else {
    io.log(`差分校准（XCTest: ${xcSource}）`);
    io.log(
      `对齐 ${report.matched} · 一致通过 ${report.agreedPass} · 一致失败 ${report.agreedFail} · MCP 漏报 ${report.mcpMiss} · MCP 误报 ${report.mcpFalseAlarm}`
    );
    io.log(
      `漏报率 ${report.missRate === null ? "-" : `${(report.missRate * 100).toFixed(1)}%`} · 误报率 ${
        report.falseAlarmRate === null ? "-" : `${(report.falseAlarmRate * 100).toFixed(1)}%`
      }`
    );
    for (const entry of report.cases) {
      if (entry.verdict === "agreed-pass" || entry.verdict === "agreed-fail") continue;
      io.log(
        `  [${entry.verdict}] ${entry.caseName} (${entry.caseId}) mcp=${entry.mcp} xctest=${entry.xctest}${
          entry.testName ? ` test=${entry.testName}` : ""
        }`
      );
    }
    if (report.unmatchedXcTests.length > 0) {
      io.log(`未对齐的 XCTest 用例（测试名未内嵌 case_id）: ${report.unmatchedXcTests.join("、")}`);
    }
    if (payload.savedTo) io.log(`已保存: ${String(payload.savedTo)}`);
  }
  if (flags.bool("fail-on-miss") && report.mcpMiss > 0) {
    return 2;
  }
  return 0;
}

/** 测试闭环（test → improve）：静态检查 → 执行(可选) → 反馈 → 差分校准(可选)，产出闭环报告与下一步动作。 */
async function suiteLoop(
  runtime: Runtime,
  flags: ParsedFlags,
  io: SuiteIo,
  deps: { logcatCollector?: LogcatCollector; iosLogCollector?: IosLogCollectorFn }
): Promise<number> {
  const defaultTestsPath = path.join(runtime.configDirAbs, "design", "tests.json");
  const customTests = flags.get("tests");
  const testsPath = customTests ? path.resolve(runtime.project.rootDir, customTests) : defaultTestsPath;

  const preflight = preflightGeneratedTests(runtime.configDirAbs, {
    testsPath,
    flowsPath: designFlowsPath(runtime)
  });
  let check: SuiteLoopCheck | null = null;
  if (preflight) {
    const issue = flags.bool("allow-uncovered") ? null : gateIssueForTests(testsPath, preflight);
    const routeDrift = preflight.coverage.available
      ? preflight.coverage.screens.filter((screen) => !preflight.coverage.designScreens.includes(screen))
      : [];
    check = {
      testsPath,
      preflight,
      issue,
      routeDrift,
      designWarnings: preflight.designWarningSummary,
      designWarningsSource: preflight.designWarningsSource
    };
  }

  const runOptions = suiteRunOptions(flags, deps.logcatCollector, deps.iosLogCollector);
  let quarantineMessages: string[] = [];
  let report: SuiteRunReport | null = null;
  if (!flags.bool("skip-run")) {
    const batch = await executeSuiteBatch(
      runtime,
      {
        options: runOptions,
        source: "suite-loop",
        quarantine: flags.bool("no-quarantine") ? "skip" : "load",
        retry: retryCountOf(flags),
        resolveCoverageIssue: () => (check && check.issue !== null ? check.issue : null),
        strict: flags.bool("strict"),
        failOnUncovered: !flags.bool("allow-uncovered"),
        registration: {
          platform: runOptions.deviceSerial ? platformOf(runOptions.deviceSerial) : null
        },
        persist: !flags.bool("no-save"),
        logRegistration: !flags.bool("json")
      },
      io
    );
    report = batch.report;
    quarantineMessages = batch.quarantineMessages;
  }

  const feedback = await buildGenerationFeedback(runtime, {
    limit: intOrNull(flags.get("limit")) ?? undefined
  });

  let calibration: CalibrationReport | null = null;
  const calibrationPath = flags.get("calibration");
  if (calibrationPath) {
    try {
      const abs = path.resolve(runtime.project.rootDir, calibrationPath);
      calibration = JSON.parse(fs.readFileSync(abs, "utf-8")) as CalibrationReport;
    } catch (error) {
      io.errorLog(`校准报告读取失败: ${errorMessage(error)}`);
      return 2;
    }
  }

  const loopReport = buildSuiteLoopReport({
    generatedAt: new Date().toISOString(),
    check,
    run: report,
    feedback: feedback.ok ? feedback : null,
    feedbackError: feedback.ok ? null : feedback.error ?? "反馈聚合失败",
    calibration
  });
  const payload: Record<string, unknown> = { ...loopReport };
  if (!flags.bool("no-save")) {
    const outDir = flags.get("out")
      ? path.resolve(runtime.project.rootDir, flags.get("out")!)
      : path.join(runtime.configDirAbs, "design", "reports");
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = loopReport.generatedAt.slice(0, 19).replace(/[-:]/g, "");
    const jsonPath = path.join(outDir, `loop-${stamp}.json`);
    const markdownPath = path.join(outDir, `loop-${stamp}.md`);
    writeFileAtomic(jsonPath, JSON.stringify(payload, null, 2) + "\n");
    writeFileAtomic(markdownPath, renderSuiteLoopMarkdown(loopReport));
    payload.savedTo = { json: jsonPath, markdown: markdownPath };
  }

  if (flags.bool("json")) {
    io.log(JSON.stringify(payload, null, 2));
  } else {
    const step = loopReport.steps;
    io.log(`测试闭环: ${testsPath}`);
    for (const message of quarantineMessages) {
      io.log(message);
    }
    io.log(
      `静态检查: ${
        step.check ? (step.check.issue ? `未通过（${step.check.issue}）` : "通过") : "不可用（无 tests.json）"
      }`
    );
    if (step.check) {
      io.log(
        renderDesignWarningLine({
          designWarningSummary: step.check.designWarnings,
          designWarningsSource: step.check.designWarningsSource,
          designWarningsStale: step.check.designWarnings.stale === true
        })
      );
    }
    io.log(
      `执行: ${
        step.run
          ? `pass ${step.run.passed} / fail ${step.run.failed} / skipped ${step.run.skipped}（flaky ${step.run.flaky}）`
          : "未执行（--skip-run）"
      }`
    );
    if (report && (report.warned ?? 0) > 0) {
      io.log(`软断言警告: ${report.warned} 例 passed-with-warnings（默认不计门禁）`);
    }
    if (report && (report.unknownAssertionCounters ?? 0) > 0) {
      io.log(
        `软断言计数缺失: ${report.unknownAssertionCounters} 例（严格模式 fail closed）`
      );
    }
    if (report?.ui) {
      io.log(
        `UI: pass ${report.ui.passed} / fail ${report.ui.failed} / 未验证 ${report.ui.unverified}` +
          (report.ui.notApplicable > 0 ? ` / n/a ${report.ui.notApplicable}` : "")
      );
    }
    if (report?.uiCoverage) {
      const coverage = report.uiCoverage;
      io.log(
        `UI 覆盖: 契约 ${coverage.contractScreens} 屏${
          (coverage.contractStates ?? 0) > 0 ? ` + ${coverage.contractStates} 状态` : ""
        } · 已比对 ${coverage.comparedScreens.length} · 契约未覆盖 ${coverage.contractNotCompared.length} · 请求 ${coverage.requested}/匹配 ${coverage.matched}/跳过 ${coverage.skipped}/未匹配 ${coverage.unmatched}`
      );
    }
    if (report?.blockedMetrics) {
      io.log(blockedMetricsLine(report.blockedMetrics));
    }
    if (report && flags.bool("fail-on-ui-weight")) {
      const weightFailures = report.cases.filter(
        (entry) =>
          entry.quarantined !== true &&
          (entry.ui?.textStyles?.highConfidenceHeavier ?? 0) > 0
      ).length;
      io.log(
        `UI 字重门禁: ${weightFailures > 0 ? "未通过" : "通过"}（高置信 heavier ${weightFailures} 例）`
      );
    }
    io.log(
      `反馈: ${
        step.feedback
          ? step.feedback.error
            ? `不可用（${step.feedback.error}）`
            : `建议 ${step.feedback.suggestions} 条`
          : "未生成"
      }`
    );
    io.log(
      `差分校准: ${
        step.calibration
          ? `漏报 ${step.calibration.mcpMiss}（${loopPercent(step.calibration.missRate)}）· 误报 ${step.calibration.mcpFalseAlarm}（${loopPercent(step.calibration.falseAlarmRate)}）`
          : "未提供"
      }`
    );
    if (loopReport.readiness.needed) {
      io.log("接入检查（按失败证据）:");
      for (const check of loopReport.readiness.checks) {
        const refs = [
          check.caseIds.length > 0 ? `cases=${check.caseIds.join(",")}` : null,
          check.traceIds.length > 0 ? `traces=${check.traceIds.join(",")}` : null
        ]
          .filter(Boolean)
          .join(" ");
        io.log(`  - [${check.code}] ${check.message}${refs ? ` （${refs}）` : ""}`);
      }
    }
    io.log("下一步:");
    loopReport.nextActions.forEach((action, index) => io.log(`  ${index + 1}) ${action}`));
    if (payload.savedTo) {
      io.log(`已保存: ${(payload.savedTo as { json: string }).json}`);
    }
  }

  if (flags.bool("skip-run")) {
    return check && check.issue === null ? 0 : 2;
  }
  if (!report || !report.ok) return 2;
  if (check && check.issue !== null) return 2;
  const quarantinedFailures = report.cases.filter(
    (entry) => entry.quarantined === true && entry.status !== "passed"
  ).length;
  const uiFailures = report.cases.filter(
    (entry) => entry.quarantined !== true && entry.ui?.status === "failed"
  ).length;
  if (flags.bool("fail-on-ui") && uiFailures > 0) {
    io.errorLog(
      `--fail-on-ui：${uiFailures} 例 UI failed（仅 lossless PNG 的 blocker/major；unverified 不阻断）。`
    );
    return 2;
  }
  const weightFailures = report.cases.filter(
    (entry) =>
      entry.quarantined !== true &&
      (entry.ui?.textStyles?.highConfidenceHeavier ?? 0) > 0
  ).length;
  if (flags.bool("fail-on-ui-weight") && weightFailures > 0) {
    io.errorLog(
      `--fail-on-ui-weight：${weightFailures} 例命中高置信字重 heavier（confidence ≥0.7）。`
    );
    return 2;
  }
  const softCounters = countSoftFailures(report.cases);
  if (
    flags.bool("fail-on-soft-assertions") &&
    (softCounters.soft > 0 || softCounters.unknown > 0)
  ) {
    io.errorLog(
      softCounters.soft > 0
        ? `--fail-on-soft-assertions：${softCounters.soft} 个非隔离软断言失败（soft-assertions:${softCounters.soft}）。`
        : `--fail-on-soft-assertions：${softCounters.unknown} 例断言计数缺失/非法（soft-assertions:unknown）。`
    );
    return 1;
  }
  return report.failed - quarantinedFailures === 0 ? 0 : 1;
}

/** 重复采样（票据 10）：量化执行确定性——通过率/翻转矩阵/flaky 率。 */
async function suiteFlake(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  deps: { logcatCollector?: LogcatCollector; iosLogCollector?: IosLogCollectorFn }
): Promise<number> {
  const requested = splitList(flags.list("cases"));
  if (requested.length === 0) {
    io.errorLog(
      "用法: mobile-testing-mcp suite flake --cases <id,id,...> [--runs <n>] [--tests <path>] [--device <serial>] [--app <package>] [--model Flash|Pro] [--fail-on-flaky] [--no-save] [--out <dir>]"
    );
    return 2;
  }
  const runs = Math.min(Math.max(intOrNull(flags.get("runs")) ?? 3, 1), 50);
  const runOptions = suiteRunOptions(flags, deps.logcatCollector, deps.iosLogCollector);
  runOptions.stopOnFailure = false;

  const defaultTestsPath = path.join(runtime.configDirAbs, "design", "tests.json");
  const testsPath = runOptions.testsPath
    ? path.resolve(runtime.project.rootDir, runOptions.testsPath)
    : defaultTestsPath;
  const flakeDocument = readTestsDocument(runtime.configDirAbs, { testsPath });
  if (flakeDocument === null) {
    io.errorLog(`无法读取用例文件：${testsPath}`);
    return 2;
  }
  const selected = resolveCaseSelectors(runtime.configDirAbs, testsPath, requested);
  if (selected.errors.length > 0) {
    for (const line of selected.errors) io.errorLog(line);
    return 2;
  }
  const selectedIds = selected.ids;
  const caseNames = new Map<string, string>();
  for (const record of flakeDocument.records) caseNames.set(record.id, record.name);
  const missingIds = selectedIds.filter((caseId) => !caseNames.has(caseId));
  if (missingIds.length > 0) {
    io.errorLog(`用例不存在于 ${testsPath}: ${missingIds.join("、")}`);
    return 2;
  }

  const rounds: SuiteRunReport["cases"][] = [];
  const blockedTotals: Required<SuiteBlockedMetrics> = {
    executed: 0,
    blockedCases: 0,
    failed: 0,
    blockedFailures: 0,
    recoveryAttempts: 0,
    recoverySucceeded: 0,
    recoveryConfirmed: 0,
    recoveryBlocked: 0,
    recoveryUnverified: 0
  };
  let blockedRounds = 0;
  for (let round = 0; round < runs; round += 1) {
    const report = await runGeneratedTests(runtime, { ...runOptions, caseIds: selectedIds });
    if (report.cases.length === 0) {
      io.errorLog(`第 ${round + 1} 轮执行失败: ${report.error ?? "无可提交用例"}`);
      return 2;
    }
    rounds.push(report.cases);
    if (report.blockedMetrics) {
      blockedRounds += 1;
      blockedTotals.executed += report.blockedMetrics.executed;
      blockedTotals.blockedCases += report.blockedMetrics.blockedCases;
      blockedTotals.failed += report.blockedMetrics.failed;
      blockedTotals.blockedFailures += report.blockedMetrics.blockedFailures;
      blockedTotals.recoveryAttempts += report.blockedMetrics.recoveryAttempts;
      blockedTotals.recoverySucceeded += report.blockedMetrics.recoverySucceeded;
      const confirmed = report.blockedMetrics.recoveryConfirmed ?? 0;
      const blocked = report.blockedMetrics.recoveryBlocked ?? 0;
      blockedTotals.recoveryConfirmed += confirmed;
      blockedTotals.recoveryBlocked += blocked;
      blockedTotals.recoveryUnverified += report.blockedMetrics.recoveryUnverified ??
        Math.max(0, report.blockedMetrics.recoverySucceeded - confirmed - blocked);
    }
  }

  const flake = buildFlakeReport({
    generatedAt: new Date().toISOString(),
    caseIds: selectedIds,
    caseNames,
    rounds
  });
  const payload: Record<string, unknown> = { ...flake };
  payload.blocked = blockedRounds > 0 ? { ...blockedTotals, rounds: blockedRounds } : null;
  if (!flags.bool("no-save")) {
    const outDir = flags.get("out")
      ? path.resolve(runtime.project.rootDir, flags.get("out")!)
      : path.join(runtime.configDirAbs, "design", "reports");
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = flake.generatedAt.slice(0, 19).replace(/[-:]/g, "");
    const jsonPath = path.join(outDir, `flake-${stamp}.json`);
    const markdownPath = path.join(outDir, `flake-${stamp}.md`);
    writeFileAtomic(jsonPath, JSON.stringify(payload, null, 2) + "\n");
    writeFileAtomic(markdownPath, renderFlakeMarkdown(flake));
    payload.savedTo = { json: jsonPath, markdown: markdownPath };
  }

  if (flags.bool("json")) {
    io.log(JSON.stringify(payload, null, 2));
  } else {
    io.log(`flake 采样: ${requested.length} 用例 × ${runs} 轮`);
    io.log(
      `轮次通过数: ${flake.rounds.map((round) => `R${round.round} ${round.passed}/${round.executed}`).join(" · ")}`
    );
    for (const entry of flake.cases) {
      io.log(
        `  [${entry.verdict}] ${entry.name ?? entry.caseId} (${entry.caseId}) ${entry.statuses.join(" → ")} · 通过率 ${(
          entry.passRate * 100
        ).toFixed(0)}% · 翻转 ${entry.flips}`
      );
    }
    io.log(
      `汇总: flaky ${flake.summary.flakyCases} · stable-pass ${flake.summary.stablePass} · stable-fail ${flake.summary.stableFail} · 未执行 ${flake.summary.untestedCases}`
    );
    if (blockedRounds > 0) {
      io.log(`${blockedMetricsLine(blockedTotals)}（${blockedRounds}/${runs} 轮采样）`);
    }
    if (payload.savedTo) io.log(`已保存: ${(payload.savedTo as { json: string }).json}`);
  }
  if (flags.bool("fail-on-flaky") && flake.summary.flakyCases > 0) return 2;
  return 0;
}

/** 审计产物保留期只读报告（不删除任何文件）。 */
async function suiteRetention(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const days = Math.min(Math.max(intOrNull(flags.get("days")) ?? 90, 1), 3650);
  const limit = Math.min(Math.max(intOrNull(flags.get("limit")) ?? 20, 1), 200);
  const entries = collectRetentionEntries(runtime.project.rootDir);
  const report = buildRetentionReport(entries, {
    days,
    nowMs: Date.now(),
    limit,
    projectRoot: runtime.project.rootDir
  });
  if (flags.bool("json")) {
    io.log(JSON.stringify(report, null, 2));
    return 0;
  }
  io.log(`保留期报告（只读，不删除；阈值 ${days} 天）`);
  for (const category of report.categories) {
    io.log(
      `  ${category.id}: 共 ${category.total} · 超期 ${category.overdue}（${formatBytes(category.overdueBytes)}）` +
        (category.oldestModifiedAt ? ` · 最旧 ${category.oldestModifiedAt.slice(0, 10)}` : "")
    );
  }
  io.log(`超期合计: ${report.overdue.count} 个文件 / ${formatBytes(report.overdue.totalBytes)}`);
  for (const item of report.items) {
    io.log(`  [${item.ageDays}d] ${item.category} ${item.path} (${formatBytes(item.sizeBytes)})`);
  }
  if (report.truncated) io.log(`（仅显示最旧 ${report.items.length} 条；--limit 可调）`);
  io.log("说明: 本命令只读；清理动作待合规口径确认后另行实现（临时默认 90d 见 DESIGN §6.10）。");
  return 0;
}

async function suiteApiErrors(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  logcatCollector?: LogcatCollector,
  iosLogCollector?: IosLogCollectorFn
): Promise<number> {
  const traceId = flags.positional[1];
  if (!traceId) {
    io.errorLog(
      "用法: mobile-testing-mcp suite api-errors <traceId> [--serial <s>] [--app <bundleId>] [--no-save] [--json]"
    );
    return 2;
  }
  const catalog = loadApiErrorCatalog(runtime.configDirAbs);
  if (catalog.rules.size === 0) {
    io.errorLog(
      `错误码注册表为空或缺失: ${catalog.file}${catalog.errors.length > 0 ? `（${catalog.errors.join("；")}）` : ""}`
    );
    return 2;
  }
  const status = await runtime.traceStatus(traceId);
  if (!status?.status) {
    io.errorLog(`未找到 trace ${traceId} 的状态，无法确定日志时间窗`);
    return 1;
  }
  if (status.startTimeMs === null) {
    io.errorLog(`trace ${traceId} 缺少开始时间，无法确定日志时间窗`);
    return 1;
  }
  const windowEndMs = status.endTimeMs ?? Date.now();
  const serial = flags.get("serial") ?? status.deviceSerial;
  const serialKind = serial !== null ? classifyIosSerial(serial) : null;
  const iosTarget = serialKind !== null;
  const appBundle = flags.get("app");
  let collected: LogcatWindowResult;
  try {
    if (iosTarget) {
      const collector = iosLogCollector ?? ((request) => new IosLogCollector().collect(request));
      collected = await collector({
        serial,
        windowStartMs: status.startTimeMs,
        windowEndMs,
        processName: appBundle ? appBundle.split(".").pop() ?? null : null
      });
    } else {
      const collector = logcatCollector ?? ((request) => new AdbLogcatCollector().collect(request));
      collected = await collector({ serial, windowStartMs: status.startTimeMs, windowEndMs });
    }
  } catch (error) {
    io.errorLog(`${iosTarget ? "iOS 日志" : "logcat"} 采集失败: ${errorMessage(error)}`);
    return 1;
  }
  if (collected.status !== "ok") {
    io.errorLog(`${iosTarget ? "iOS 日志" : "logcat"} 采集失败（${collected.reason ?? "unknown"}）`);
    return 1;
  }
  const errors = matchApiErrors(collected.text, catalog.rules);
  const artifact = {
    traceId,
    serial: collected.serial,
    window: { startMs: status.startTimeMs, endMs: windowEndMs },
    source: iosTarget
      ? serialKind === "device"
        ? ("idevicesyslog" as const)
        : ("simctl-log" as const)
      : ("logcat" as const),
    degraded: null,
    errors
  };
  if (!flags.bool("no-save")) {
    try {
      const dir = runtime.traceDir(traceId);
      fs.mkdirSync(dir, { recursive: true });
      writeFileAtomic(path.join(dir, API_ERRORS_ARTIFACT), `${JSON.stringify(artifact, null, 2)}\n`);
    } catch (error) {
      io.errorLog(`api-errors 产物写入失败: ${errorMessage(error)}`);
      return 1;
    }
  }
  if (flags.bool("json")) {
    io.log(JSON.stringify(artifact, null, 2));
  } else if (errors.length === 0) {
    io.log(`未发现注册表中的 API 错误（trace=${traceId}，serial=${collected.serial ?? "-"}）`);
  } else {
    for (const error of errors) {
      io.log(
        `- ${error.code} ${error.verdict} ×${error.count}${error.handler ? ` handler=${error.handler}` : ""}${
          error.expect ? `（${error.expect}）` : ""
        }`
      );
    }
  }
  return 0;
}

async function suiteEvidence(runtime: Runtime, flags: ParsedFlags, io: { log: (line: string) => void; errorLog: (line: string) => void }): Promise<number> {
  const traceId = flags.positional[1] ?? flags.get("trace");
  if (!traceId) {
    io.errorLog("用法: mobile-testing-mcp suite evidence <traceId> [--full-trace] [--out <dir>] [--no-save]");
    return 2;
  }
  const figmaUrl = flags.get("design-figma");
  const penPath = flags.get("design-pen");
  const bundle = await traceEvidence(runtime, {
    traceId,
    fullTrace: flags.bool("full-trace"),
    save: !flags.bool("no-save"),
    outputDir: flags.get("out") ?? undefined,
    design:
      figmaUrl || penPath
        ? {
            ...(figmaUrl ? { figmaUrl } : {}),
            ...(penPath ? { penPath } : {}),
            ...(flags.get("node") ? { nodeId: flags.get("node")! } : {})
          }
        : null
  });
  if (flags.bool("json")) {
    io.log(JSON.stringify(bundle, null, 2));
  } else {
    io.log(`trace=${bundle.traceId} status=${bundle.status ?? "-"} ok=${bundle.ok}`);
    bundle.failedItems.forEach((item, index) => {
      io.log(
        `失败项 ${index + 1}: ${[item.itemText, item.kind, item.evidence].filter(Boolean).join(" / ") || "(无描述)"}`
      );
    });
    io.log(
      `崩溃 ${bundle.crashes.length} · 锚点 ${bundle.anchor ? `step ${bundle.anchor.stepNumber}` : "-"} · 产物 ${bundle.artifacts.length} 项${bundle.dir ? ` · ${bundle.dir}` : ""}`
    );
    if (bundle.degraded.length > 0) io.log(`降级: ${bundle.degraded.join("；")}`);
    if (bundle.designDiff) {
      io.log(
        `设计差异: ${bundle.designDiff.ok ? bundle.designDiff.reportPath : `失败（${bundle.designDiff.error}）`}`
      );
    }
  }
  return bundle.ok ? 0 : 1;
}

async function suiteBaseline(runtime: Runtime, flags: ParsedFlags, io: { log: (line: string) => void; errorLog: (line: string) => void }): Promise<number> {
  const action = flags.positional[1];
  const caseId = flags.get("case");
  const stepNumber = intOrNull(flags.get("step"));
  const traceId = flags.get("trace");
  if ((action !== "save" && action !== "compare") || !caseId || stepNumber === null || !traceId) {
    io.errorLog(
      "用法: mobile-testing-mcp suite baseline save|compare --case <caseId> --step <n> --trace <traceId> [--image post|pre] [--serial <s>] [--dpi <n>] [--ignore x,y,w,h]..."
    );
    return 2;
  }
  let resolvedCaseId = caseId;
  const baselineCases = loadGeneratedCases(runtime.configDirAbs);
  if (baselineCases !== null) {
    const resolved = resolveCaseSelector(caseId, baselineCases);
    if (!resolved.ok && resolved.reason === "ambiguous") {
      io.errorLog(
        `用例选择器歧义：${caseId}（候选：${resolved.candidates.join("、")}；请改传完整 caseId）`
      );
      return 2;
    }
    if (resolved.ok) resolvedCaseId = resolved.caseId;
  }
  const image = flags.get("image") === "pre" ? "pre" : "post";
  const ignoreValues = flags.list("ignore");
  const ignoreRegions = ignoreValues.length === 0 ? [] : parseIgnoreRegions(ignoreValues);
  if (ignoreRegions === null) {
    io.errorLog("--ignore 参数格式应为 x,y,w,h（可多次）");
    return 2;
  }
  const request: BaselineRequest = {
    caseId: resolvedCaseId,
    stepNumber,
    traceId,
    image,
    serial: flags.get("serial"),
    dpi: intOrNull(flags.get("dpi")),
    ignoreRegions,
    screen: flags.get("screen")
  };
  if (action === "save") {
    const saved = await saveBaseline(runtime, request);
    if (flags.bool("json")) {
      io.log(JSON.stringify(saved, null, 2));
    } else {
      io.log(`已保存基线 serial=${saved.meta.serial} case=${resolvedCaseId} step=${stepNumber} ${image}`);
      io.log(
        `文本基线: ${saved.texts} 条（来源 ${saved.textSource}；trace 优先，缺省 design-bbox；0 表示无可用 bbox）`
      );
      io.log(`产物: ${saved.image}`);
    }
    return 0;
  }
  const report = await compareBaseline(runtime, { ...request, save: !flags.bool("no-save") });
  if (flags.bool("json")) {
    io.log(JSON.stringify(report, null, 2));
  } else if (report.status !== "ok") {
    io.log(`未比对（${report.status}）${report.reason ? `：${report.reason}` : ""}`);
  } else {
    io.log(
      `基线比较: 新出现 ${report.summary.new} · 持续 ${report.summary.persisting} · 已修复 ${report.summary.fixed}（共 ${report.summary.regions} 区域）`
    );
    for (const region of report.regions) {
      io.log(`- [${region.change}] ${region.category} @ ${region.bbox.x},${region.bbox.y} ${region.bbox.width}x${region.bbox.height}`);
    }
    if (report.textStyles) {
      io.log(
        `文本字重: ${report.textStyles.checked}/${report.textStyles.textsTotal} 已判（lighter ${report.textStyles.lighter} / similar ${report.textStyles.similar} / heavier ${report.textStyles.heavier}，高置信 heavier ${report.textStyles.highConfidenceHeavier}）· unverified ${report.textStyles.unverified}`
      );
      for (const item of report.textStyles.items) {
        const hint = item.weightHint ?? "unverified";
        io.log(
          `- [${hint}] ${item.content} @ ${item.bbox.x},${item.bbox.y} ${item.bbox.width}x${item.bbox.height}${item.reason ? `（${item.reason}）` : ""}`
        );
      }
    } else {
      io.log("文本字重: 无文本基线（保存基线时 trace 无 texts）");
    }
    if (report.saved) io.log(`差异记录: ${report.saved.lastDiff}`);
  }
  const failOn = flags.get("fail-on");
  if (textWeightGateFails(report, failOn)) return 2;
  if (failOn === "new") return report.summary.new > 0 ? 2 : 0;
  if (failOn === "persisting") return report.summary.persisting > 0 ? 2 : 0;
  if (failOn === "any") return report.summary.new + report.summary.persisting > 0 ? 2 : 0;
  return 0;
}

/** `suite report` 文本行：明确区分「未知 / 不可用 / 0 条 / N 条」，不伪造 0。 */
function renderReportDesignWarnings(summary: WarningSummary | null): string {
  if (summary === null) return "设计源警告: 未知（本次报告未读取到设计快照）";
  if (!summary.available) return "设计源警告: 不可用（缺 tests.json / flows.json 快照）";
  const codes = summary.codes.length > 0 ? `（${summary.codes.join("、")}）` : "";
  const stale = summary.stale === true ? " · stale-snapshot（tests 快照早于 flows.json）" : "";
  return `设计源警告: ${summary.total} 条${codes}${stale}`;
}

async function suiteReport(runtime: Runtime, flags: ParsedFlags, io: { log: (line: string) => void; errorLog: (line: string) => void }): Promise<number> {
  const applyTestsUpdate = async (report: RunReport): Promise<void> => {
    if (!flags.bool("update-tests")) return;
    const target = flags.get("tests-xlsx")
      ? path.resolve(runtime.project.rootDir, flags.get("tests-xlsx")!)
      : path.join(runtime.configDirAbs, "design", "tests.xlsx");
    let runs: SuiteRunRecord[] = [];
    try {
      runs = await runtime.store.listSuiteRuns(runtime.project.rootDir, {
        ...(flags.get("task") ? { taskId: flags.get("task")! } : {}),
        limit: 100
      });
    } catch (error) {
      if (!flags.bool("json")) {
        io.errorLog(`执行结果历史读取失败: ${errorMessage(error)}`);
      }
    }
    try {
      report.testsUpdated = await updateTestsWorkbookWithResults(target, report, { runs });
      if (!flags.bool("json")) {
        const history =
          report.testsUpdated.historyRows === undefined
            ? ""
            : `，跨端对比 ${report.testsUpdated.historyRows} 条`;
        io.log(
          `执行结果已回填: ${report.testsUpdated.path}（${report.testsUpdated.rows} 条${history}）`
        );
      }
    } catch (error) {
      report.testsUpdateError = errorMessage(error);
      if (!flags.bool("json")) {
        io.errorLog(`执行结果回填失败: ${errorMessage(error)}`);
      }
    }
  };
  const taskId = flags.get("task");
  if (taskId) {
    const report = await buildTaskRunReport(runtime, {
      taskId,
      outputDir: flags.get("out") ?? undefined,
      stamp: flags.get("stamp") ?? undefined,
      save: !flags.bool("no-save")
    });
    await applyTestsUpdate(report);
    if (flags.bool("json")) {
      io.log(JSON.stringify(report, null, 2));
    } else {
      io.log(
        `任务报告: 共 ${report.total} · 通过 ${report.passed} · 失败 ${report.failed} · 待定 ${report.pending}`
      );
      const firstCauses = report.firstCauses ?? [];
      if (firstCauses.length > 0) {
        io.log("首因线索（观察值，非根因定论；其他失败仍须独立复核）：");
        for (const entry of firstCauses) {
          const cause = entry.cause;
          io.log(
            `- 批次 ${entry.runId} · ${entry.platform} · 设备 ${entry.device ?? "未记录"} · ${entry.feature ?? "未记录功能"}：` +
              `${cause.caseId}（${cause.name}）· ${cause.status} · ${cause.reason}`
          );
          if (cause.blockedPage !== null) {
            io.log(
              `  阻塞页 ${cause.blockedPage.ruleId}（${cause.blockedPage.kind}）：${cause.blockedPage.summary}`
            );
          }
          if (cause.kind === "isolation" && cause.skippedCaseIds.length > 0) {
            io.log(
              `  隔离跳过（未执行）${cause.skippedCaseIds.length} 条：${cause.skippedCaseIds.join("、")}`
            );
          }
          io.log(`  建议：${firstCauseGuidance(cause)}`);
          io.log(`  验证首因：suite task rerun ${taskId} --run-id ${entry.runId} --scope first-cause`);
          if (cause.kind === "isolation" && cause.skippedCaseIds.length > 0) {
            io.log(`  重跑受影响：suite task rerun ${taskId} --run-id ${entry.runId} --scope affected`);
          }
        }
      }
      io.log(renderReportDesignWarnings(report.designWarnings));
      if (report.saved) {
        io.log(`xlsx: ${report.saved.xlsx}`);
        io.log(`junit: ${report.saved.junit}`);
      }
      if (report.error) io.errorLog(report.error);
    }
    if (!report.ok) {
      return report.error?.includes("未找到回归任务") ? 2 : 1;
    }
    return report.testsUpdateError ? 1 : 0;
  }
  if (!flags.bool("no-sync")) {
    await runtime.syncTaskStatuses();
    await runtime.flushCrashScans();
  }
  const reportSelectors = splitList(flags.list("case"));
  let reportCaseIds: string[] = [];
  if (reportSelectors.length > 0) {
    const testsPath = path.join(runtime.configDirAbs, "design", "tests.json");
    const resolved = resolveCaseSelectors(runtime.configDirAbs, testsPath, reportSelectors, {
      allowUnresolved: true
    });
    if (resolved.errors.length > 0) {
      for (const line of resolved.errors) io.errorLog(line);
      return 2;
    }
    reportCaseIds = resolved.ids;
  }
  const report = await buildRunReport(runtime, {
    limit: intOrNull(flags.get("limit")) ?? undefined,
    caseIds: reportCaseIds,
    outputDir: flags.get("out") ?? undefined,
    stamp: flags.get("stamp") ?? undefined,
    save: !flags.bool("no-save")
  });
  await applyTestsUpdate(report);
  if (flags.bool("json")) {
    io.log(JSON.stringify(report, null, 2));
  } else {
    io.log(`运行报告: 共 ${report.total} · 通过 ${report.passed} · 失败 ${report.failed} · 待定 ${report.pending}`);
    io.log(renderReportDesignWarnings(report.designWarnings));
    if (report.saved) {
      io.log(`xlsx: ${report.saved.xlsx}`);
      io.log(`junit: ${report.saved.junit}`);
    }
    if (report.error) io.errorLog(report.error);
  }
  return report.ok ? (report.testsUpdateError ? 1 : 0) : 1;
}

/** 出口清单文本面（与面板/JSON 同源）：三行 + 空态。 */
function renderVerdictExits(exits: VerdictExits, log: (line: string) => void): void {
  const { caseDefects, environment, appDefects } = exits;
  if (caseDefects.length === 0 && environment.length === 0 && appDefects.length === 0) {
    log("出口清单为空（暂无已裁决失败）。");
    return;
  }
  log("出口清单（按最新裁决）：");
  const features: string[] = [];
  for (const entry of caseDefects) {
    const name = entry.featureName ?? entry.featureKey;
    if (name !== null && name !== "" && !features.includes(name)) features.push(name);
  }
  log(
    `- 案例问题：${caseDefects.length} 条${features.length > 0 ? `（功能：${features.join("、")}）` : ""}`
  );
  const environmentTotal = environment.reduce((sum, group) => sum + group.count, 0);
  const deviceCounts = environment.map((group) => `${group.device ?? "—"}(${group.count})`);
  log(
    `- 执行偏差：${environmentTotal} 条${
      deviceCounts.length > 0 ? `（设备：${deviceCounts.join("、")}）` : ""
    }`
  );
  const created = appDefects.filter((entry) => entry.jiraKey !== null && entry.jiraKey !== "").length;
  log(`- 应用缺陷：${appDefects.length} 条${created > 0 ? `（已建单 ${created}）` : ""}`);
}

async function suiteFeedback(runtime: Runtime, flags: ParsedFlags, io: { log: (line: string) => void; errorLog: (line: string) => void }): Promise<number> {
  const feedback = await buildGenerationFeedback(runtime, {
    limit: intOrNull(flags.get("limit")) ?? undefined,
    minFailures: intOrNull(flags.get("min-failures")) ?? undefined
  });
  if (flags.bool("json")) {
    io.log(JSON.stringify(feedback, null, 2));
  } else if (!feedback.ok) {
    io.errorLog(feedback.error ?? "反馈聚合失败");
  } else {
    io.log(
      `反馈（台账 ${feedback.generatedFrom.tasks} 条 · 失败 ${feedback.generatedFrom.failed} · 基线热点 ${feedback.generatedFrom.baselines}）`
    );
    for (const suggestion of feedback.suggestions) {
      const refs = [
        suggestion.caseIds.length > 0 ? `cases=${suggestion.caseIds.join(",")}` : null,
        suggestion.traceIds.length > 0 ? `traces=${suggestion.traceIds.join(",")}` : null
      ]
        .filter(Boolean)
        .join(" ");
      io.log(`- [${suggestion.kind}] ${suggestion.message}${refs ? ` （${refs}）` : ""}`);
    }
    if (feedback.readiness.needed) {
      io.log("接入检查（按失败证据）：");
      for (const check of feedback.readiness.checks) {
        const refs = [
          check.caseIds.length > 0 ? `cases=${check.caseIds.join(",")}` : null,
          check.traceIds.length > 0 ? `traces=${check.traceIds.join(",")}` : null
        ]
          .filter(Boolean)
          .join(" ");
        io.log(`- [${check.code}] ${check.message}${refs ? ` （${refs}）` : ""}`);
      }
    }
    if (feedback.suggestions.length === 0) io.log("无改进建议（数据不足或均已满足阈值）。");
    if (feedback.exits) renderVerdictExits(feedback.exits, io.log);
  }
  return feedback.ok ? 0 : 1;
}

/** 对账审阅面：list / confirm / reject——人工只仲裁不一致；未裁决项保持待办、不升权。 */
async function suiteReconcile(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const action = flags.positional[1];
  if (!action || !["list", "confirm", "reject"].includes(action)) {
    io.errorLog(
      "用法: suite reconcile list|confirm|reject [--from <screen> --to <screen>] [--reviewer <name>] [--note <text>] [--json]"
    );
    return 2;
  }
  const from = flags.get("from")?.trim();
  const to = flags.get("to")?.trim();
  if (action !== "list" && (!from || !to)) {
    io.errorLog("confirm/reject 需要 --from 与 --to（屏幕名，与 list 输出一致）");
    return 2;
  }
  const file = reconciliationFilePath(runtime.configDirAbs);
  if (action === "list") {
    const listing = reconciliationListing(runtime.configDirAbs);
    if (flags.bool("json")) {
      io.log(
        JSON.stringify(
          {
            ok: true,
            file: listing.file,
            updatedAt: listing.updatedAt,
            counts: listing.counts,
            ...(listing.corrupt ? { corrupt: true } : {}),
            edges: listing.edges
          },
          null,
          2
        )
      );
      return 0;
    }
    if (listing.edges.length === 0) {
      io.log(
        `对账资产为空（${listing.file}）${listing.corrupt ? "；文件损坏按空资产处理" : ""}：iOS 套件运行后自动产生观测；confirm/reject 需要已有条目`
      );
      return 0;
    }
    io.log(
      `对账资产: ${listing.file}（${listing.edges.length} 条${listing.corrupt ? "；文件损坏按空资产处理" : ""}）`
    );
    for (const entry of listing.edges) {
      const review = entry.review
        ? ` · 审阅 ${entry.review.decision}${entry.review.reviewer ? ` by ${entry.review.reviewer}` : ""}${entry.review.note ? `（${entry.review.note}）` : ""}`
        : "";
      const direction = entry.direction === "runtime-only" ? " · 逆向观测（设计无此边，不参与生成）" : "";
      const history =
        entry.history.length > 0
          ? ` · 决定历史 ${entry.history.map((item) => item.decision).join("→")}`
          : "";
      const traces =
        entry.traces.length > 0
          ? `（traces: ${entry.traces.slice(-3).join(", ")}${entry.traces.length > 3 ? ", …" : ""}）`
          : "";
      const context = entry.toTextHints.length > 0 ? ` · 目标文本「${entry.toTextHints.join("」「")}」` : "";
      io.log(
        `[${entry.status}] ${entry.from} → ${entry.to} · 来源 ${entry.designProvenance}→${entry.provenance} · 命中 ${entry.hits}${traces}${context}${direction}${history}${review}`
      );
    }
    io.log(
      `汇总: pending ${listing.counts.pending} · upgraded ${listing.counts.upgraded} · confirmed ${listing.counts.confirmed} · rejected ${listing.counts.rejected}`
    );
    return 0;
  }

  const asset = loadReconciliation(runtime.configDirAbs);
  const result = reviewEdge(asset, {
    from: from!,
    to: to!,
    decision: action === "confirm" ? "confirmed" : "rejected",
    reviewer: flags.get("reviewer") ?? null,
    note: flags.get("note") ?? undefined,
    at: new Date().toISOString()
  });
  if ("error" in result) {
    io.errorLog(result.error);
    return 1;
  }
  saveReconciliation(runtime.configDirAbs, result.asset);
  const entry = result.entry;
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, file, edge: entry }, null, 2));
  } else {
    io.log(
      `已${action === "confirm" ? "确认" : "驳回"}：${entry.from} → ${entry.to}（status=${entry.status}，provenance=${entry.provenance}${entry.review?.reviewer ? `，reviewer=${entry.review.reviewer}` : ""}）`
    );
    io.log(
      action === "confirm"
        ? "下一次 figma_generate_tests 将以硬断言生成该边（human-confirmed）。"
        : "该边不再进入后续生成（rejected）。"
    );
  }
  return 0;
}

type CaseSetList = Awaited<ReturnType<ProjectStore["listCaseSets"]>>;

function resolveTaskRefsFromSets(
  sets: CaseSetList,
  keys: string[],
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): ResolvedTaskRef[] | null {
  const latest = latestFeatureRefs(sets);
  const resolved: ResolvedTaskRef[] = [];
  const missing: string[] = [];
  for (const key of keys) {
    const hit = latest.get(key);
    if (!hit) {
      missing.push(key);
      continue;
    }
    resolved.push(hit);
  }
  if (missing.length > 0) {
    const available = [...latest.keys()].sort().join("、");
    io.errorLog(`未知 feature key：${missing.join("、")}（可用：${available || "无"}）`);
    return null;
  }
  return resolved;
}

function parseTaskPriority(
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): number | null {
  const raw = (flags.get("priority") ?? "").trim();
  if (raw === "") return 0;
  if (!/^\d+$/.test(raw)) {
    io.errorLog(`非法 --priority：${raw}（须为 0–100 的整数）`);
    return null;
  }
  const value = Number.parseInt(raw, 10);
  if (value < 0 || value > 100) {
    io.errorLog(`非法 --priority：${raw}（须为 0–100 的整数）`);
    return null;
  }
  return value;
}

function parseTaskTargeting(
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): { platforms: string[]; baseline: "latest" | "none" } | null {
  const platforms =
    flags.list("platform").length > 0 ? splitList(flags.list("platform")) : ["ios", "android"];
  const invalidPlatforms = platforms.filter(
    (platform) => platform !== "ios" && platform !== "android"
  );
  if (invalidPlatforms.length > 0) {
    io.errorLog(`非法 --platform：${invalidPlatforms.join("、")}（仅支持 ios/android）`);
    return null;
  }
  const uniquePlatforms = [...new Set(platforms)];
  const rawBaseline = flags.get("baseline");
  if (rawBaseline !== null && rawBaseline !== "latest" && rawBaseline !== "none") {
    io.errorLog(`非法 --baseline：${rawBaseline}（仅支持 latest/none）`);
    return null;
  }
  return { platforms: uniquePlatforms, baseline: rawBaseline === "none" ? "none" : "latest" };
}

async function suiteTask(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  env: NodeJS.ProcessEnv
): Promise<number> {
  const action = flags.positional[1];
  if (action === "create") return await suiteTaskCreate(runtime, flags, io);
  if (action === "list") return await suiteTaskList(runtime, flags, io);
  if (action === "show") return await suiteTaskShow(runtime, flags, io);
  if (action === "release") return await suiteTaskRelease(runtime, flags, io);
  if (action === "cancel") return await suiteTaskCancel(runtime, flags, io, env);
  if (action === "rerun") return await suiteTaskRerun(runtime, flags, io, env);
  io.errorLog("用法: suite task create|list|show|release|cancel|rerun …（见 suite help）");
  return 2;
}

async function suiteTaskCreate(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const refs = splitList(flags.list("ref"));
  if (refs.length === 0) {
    io.errorLog(
      "用法: suite task create --ref <featureKey> [--ref …] [--platform ios|android]… [--baseline latest|none] [--app-asset <id>] [--app <package>] [--skip-ios-install] [--expect-version <v>] [--materials <id>] [--reset-policy fresh|app-internal-reset|reuse|none]"
    );
    return 2;
  }
  const appAssetId = (flags.get("app-asset") ?? "").trim() || null;
  let appAssetFilename: string | null = null;
  if (appAssetId !== null) {
    const asset = await runtime.store
      .getWebAsset(runtime.project.rootDir, appAssetId)
      .catch(() => null);
    if (asset === null || asset.kind !== "package" || asset.archivedAt) {
      io.errorLog(`未知安装包资产 "${appAssetId}"（需先上传 package 资产）`);
      return 2;
    }
    appAssetFilename = asset.filename;
  }
  const appPackage = (flags.get("app") ?? "").trim() || null;
  const materialsAssetId = (flags.get("materials") ?? "").trim() || null;
  if (materialsAssetId !== null) {
    const asset = await runtime.store
      .getWebAsset(runtime.project.rootDir, materialsAssetId)
      .catch(() => null);
    if (asset === null || asset.kind !== "materials" || asset.metadata?.secret !== true || asset.archivedAt) {
      io.errorLog(
        `未知/非 secret 测试资料资产 "${materialsAssetId}"（需 materials 且上传时勾选 secret）`
      );
      return 2;
    }
  }
  const resolved = resolveTaskRefsFromSets(
    await runtime.store.listCaseSets(runtime.project.rootDir),
    refs,
    io
  );
  if (resolved === null) return 2;
  const targeting = parseTaskTargeting(flags, io);
  if (targeting === null) return 2;
  const priority = parseTaskPriority(flags, io);
  if (priority === null) return 2;
  const { platforms: uniquePlatforms, baseline } = targeting;
  if (!validateAppAssetPlatform(appAssetFilename, uniquePlatforms, io)) return 2;
  const skipIosInstall = flags.bool("skip-ios-install");
  const appVersionExpected = (flags.get("expect-version") ?? "").trim() || null;
  const rawResetPolicy = (flags.get("reset-policy") ?? "").trim();
  const resetPolicy = rawResetPolicy === "" ? null : parseResetPolicy(rawResetPolicy);
  if (rawResetPolicy !== "" && resetPolicy === null) {
    io.errorLog("--reset-policy 仅支持 fresh/app-internal-reset/reuse/none");
    return 2;
  }
  const installPlan = resolveAppInstallPlan({
    platforms: uniquePlatforms,
    appAssetFilename,
    appPackage,
    skipIosInstall,
    iosInstallConfirmed: skipIosInstall,
    appVersionExpected
  });
  if (!installPlan.ok) {
    io.errorLog(installPlan.error);
    return 2;
  }
  for (const warning of installPlan.plan.warnings) io.log(`警告：${warning}`);
  const projectRecord = runtime.projectSummary();
  const localHostId = runtime.store.localHostId ?? null;
  const task = await runtime.store.createRegressionTask({
    rootPath: runtime.project.rootDir,
    refs: resolved.map((entry) => ({ caseSetId: entry.caseSetId, featureKey: entry.featureKey })),
    platforms: uniquePlatforms,
    baseline,
    createdBy: "cli",
    targetHostId: projectRecord?.hostId ?? localHostId,
    createdHostId: localHostId,
    priority,
    appAssetId,
    appPackage,
    appInstallMode: installPlan.plan.appInstallMode,
    appVersionExpected: installPlan.plan.appVersionExpected,
    appVersionCheck: installPlan.plan.appVersionCheck,
    resetPolicy,
    materialsAssetId
  });
  try {
    writeTaskExecutionPlan(
      runtime.project.rootDir,
      buildTaskExecutionPlan({
        taskId: task.id,
        hostId: task.targetHostId,
        platforms: uniquePlatforms,
        env: runtime.baseEnv,
        resetPolicy: task.resetPolicy ?? null,
        warnings: installPlan.plan.warnings
      })
    );
  } catch {
    /* plan sidecar 不阻断已创建任务 */
  }
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, task, resolved }, null, 2));
    return 0;
  }
  io.log(
    `回归任务 ${task.id}（status=${task.status} · platforms=${uniquePlatforms.join(",")} · baseline=${baseline}）`
  );
  for (const entry of resolved) {
    io.log(
      `- ${entry.featureName}（${entry.featureKey}）· caseSet=${entry.caseSetId} · 用例 ${entry.caseCount} · ${entry.jsonPath}`
    );
  }
  return 0;
}

async function suiteTaskList(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const tasks = await runtime.store.listRegressionTasks(runtime.project.rootDir, 50);
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, tasks }, null, 2));
    return 0;
  }
  if (tasks.length === 0) {
    io.log("暂无回归任务（suite task create 创建）");
    return 0;
  }
  for (const task of tasks) {
    io.log(
      `${task.id} · ${task.status} · refs ${task.refs.length} · platforms ${task.platforms.join(",")} · runs ${task.runIds.length} · ${task.createdAt}`
    );
  }
  return 0;
}

async function suiteQueuePending(
  scoped: ProjectStore,
  hostId: string,
  fallbackRootPaths: string[] = []
): Promise<number> {
  const roots = [
    ...new Set([
      ...(await scoped.listProjects())
        .filter((project) => project.hostId === hostId)
        .map((project) => project.rootPath),
      ...fallbackRootPaths
    ])
  ];
  let pending = 0;
  for (const rootPath of roots) {
    const tasks = await scoped.listRegressionTasks(rootPath, 1000);
    pending += tasks.filter((task) => task.status === "pending").length;
  }
  return pending;
}

function queueStatusLine(host: HostRecord, pending: number): string {
  const state = host.queuePaused
    ? `暂停（by=${host.queuePausedBy ?? "?"}，at=${host.queuePausedAt ?? "?"}）`
    : "运行";
  return `主机 ${host.id}（${host.hostname}）队列：${state}；待执行 ${pending} 条`;
}

function queueJson(input: {
  hostId: string;
  paused: boolean;
  pausedAt: string | null;
  pausedBy: string | null;
  pending: number;
}) {
  return {
    ok: true,
    hostId: input.hostId,
    paused: input.paused,
    pausedAt: input.pausedAt,
    pausedBy: input.pausedBy,
    pending: input.pending
  };
}

function queueJsonFromHost(host: HostRecord, pending: number) {
  return queueJson({
    hostId: host.id,
    paused: host.queuePaused,
    pausedAt: host.queuePausedAt,
    pausedBy: host.queuePausedBy,
    pending
  });
}

async function suiteQueue(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  env: NodeJS.ProcessEnv
): Promise<number> {
  const action = flags.positional[1] ?? "status";
  if (action !== "status" && action !== "pause" && action !== "resume") {
    io.errorLog("用法: suite queue status|pause|resume [--host <id|hostname>] [--json]");
    return 2;
  }
  const identity = runtime.hostIdentity;
  if (!identity) {
    io.errorLog("本机身份未知：无法确定队列所属主机（检查主机身份配置）");
    return 2;
  }
  const existing = await runtime.store.getHost(identity.id).catch(() => null);
  const actor = actorFromEnv(env);
  if (action === "status") {
    const pending = await suiteQueuePending(runtime.store, identity.id, [
      runtime.project.rootDir
    ]);
    const view = {
      hostId: identity.id,
      paused: existing?.queuePaused ?? false,
      pausedAt: existing?.queuePausedAt ?? null,
      pausedBy: existing?.queuePausedBy ?? null,
      pending
    };
    if (flags.bool("json")) {
      io.log(JSON.stringify(queueJson(view), null, 2));
      return 0;
    }
    io.log(
      existing
        ? queueStatusLine(existing, pending)
        : `主机 ${identity.id}（${identity.hostname}）队列：运行（未登记）；待执行 ${pending} 条`
    );
    return 0;
  }
  const host =
    existing ??
    (await runtime.store.upsertHost({
      id: identity.id,
      hostname: identity.hostname,
      hardwareId: identity.hardwareId,
      username: identity.username,
      osPlatform: identity.osPlatform,
      osVersion: identity.osVersion,
      arch: identity.arch,
      kind: identity.kind,
      identitySource: identity.identitySource
    }));
  const paused = action === "pause";
  const record = await runtime.store.setHostQueuePaused({
    hostId: host.id,
    paused,
    by: actor
  });
  if (!record) {
    io.errorLog(`未知主机 ${host.id}（无法${paused ? "暂停" : "恢复"}队列）`);
    return 2;
  }
  const pending = await suiteQueuePending(runtime.store, record.id, [
    runtime.project.rootDir
  ]);
  const note = flags.get("note")?.trim() ?? "";
  await recordAuditSafe(runtime.store, runtime.project.rootDir, {
    domain: "suite",
    action: paused ? "action.queue.pause" : "action.queue.resume",
    result: "ok",
    summary: `${paused ? "暂停" : "恢复"}主机 ${record.id} 队列（待执行 ${pending} 条）`,
    refs: { hostId: record.id, ...(note === "" ? {} : { note }) },
    actor,
    actorHostId: identity.id,
    channel: "cli"
  });
  if (flags.bool("json")) {
    io.log(JSON.stringify(queueJsonFromHost(record, pending), null, 2));
    return 0;
  }
  io.log(
    paused
      ? `主机 ${record.id} 队列已暂停（by=${record.queuePausedBy ?? actor}）；待执行 ${pending} 条`
      : `主机 ${record.id} 队列已恢复；待执行 ${pending} 条`
  );
  return 0;
}

async function suiteQueueOnCenterHost(
  hostReference: string,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  center: NonNullable<SuiteCliDeps["center"]>,
  env: NodeJS.ProcessEnv
): Promise<number> {
  const action = flags.positional[1] ?? "status";
  if (action !== "status" && action !== "pause" && action !== "resume") {
    io.errorLog("用法: suite queue status|pause|resume [--host <id|hostname>] [--json]");
    return 2;
  }
  let store = center.store ?? null;
  let opened = false;
  if (store === null) {
    try {
      store = center.openStore ? await center.openStore() : await openCenterStore(env);
      opened = true;
    } catch (error) {
      io.errorLog(`suite queue --host 需要中心 PG：${errorMessage(error)}`);
      return 2;
    }
  }
  try {
    const lookup = await resolveHostReference(store, hostReference);
    if (!lookup.ok) {
      if (lookup.reason === "not-found") {
        io.errorLog(`未知主机 ${hostReference}（用 host list 查看已登记主机）`);
      } else {
        io.errorLog(
          `主机名不唯一：${hostReference}（${lookup.candidates.map((host) => host.id).join("、")}）；请改用主机 id`
        );
      }
      return 2;
    }
    const scoped = store.scopeHost(lookup.host.id);
    if (action === "status") {
      const pending = await suiteQueuePending(scoped, lookup.host.id);
      if (flags.bool("json")) {
        io.log(JSON.stringify(queueJsonFromHost(lookup.host, pending), null, 2));
        return 0;
      }
      io.log(queueStatusLine(lookup.host, pending));
      return 0;
    }
    const actor = actorFromEnv(env);
    const paused = action === "pause";
    const record = await store.setHostQueuePaused({
      hostId: lookup.host.id,
      paused,
      by: actor
    });
    if (!record) {
      io.errorLog(`未知主机 ${lookup.host.id}（无法${paused ? "暂停" : "恢复"}队列）`);
      return 2;
    }
    const pending = await suiteQueuePending(scoped, record.id);
    const note = flags.get("note")?.trim() ?? "";
    const projects = (await scoped.listProjects())
      .filter((project) => project.hostId === record.id)
      .sort((left, right) => right.lastSeenAt.localeCompare(left.lastSeenAt));
    await recordAuditSafe(scoped, projects[0]?.rootPath ?? "", {
      domain: "suite",
      action: paused ? "action.queue.pause" : "action.queue.resume",
      result: "ok",
      summary: `中心${paused ? "暂停" : "恢复"}主机 ${record.id} 队列（待执行 ${pending} 条）`,
      refs: { hostId: record.id, ...(note === "" ? {} : { note }) },
      actor,
      actorHostId: null,
      channel: "cli"
    });
    if (flags.bool("json")) {
      io.log(JSON.stringify(queueJsonFromHost(record, pending), null, 2));
      return 0;
    }
    io.log(
      paused
        ? `主机 ${record.id} 队列已暂停（by=${record.queuePausedBy ?? actor}）；待执行 ${pending} 条`
        : `主机 ${record.id} 队列已恢复；待执行 ${pending} 条`
    );
    return 0;
  } catch (error) {
    io.errorLog(`suite queue --host 失败：${errorMessage(error)}`);
    return 2;
  } finally {
    if (opened && store !== null) {
      try {
        await store.close();
      } catch {
        /* best effort */
      }
    }
  }
}

async function suiteTaskOnCenterHost(
  hostReference: string,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  center: NonNullable<SuiteCliDeps["center"]>,
  env: NodeJS.ProcessEnv
): Promise<number> {
  let store = center.store ?? null;
  let opened = false;
  if (store === null) {
    try {
      store = center.openStore ? await center.openStore() : await openCenterStore(env);
      opened = true;
    } catch (error) {
      io.errorLog(`suite task --host 需要中心 PG：${errorMessage(error)}`);
      return 2;
    }
  }
  try {
    const lookup = await resolveHostReference(store, hostReference);
    if (!lookup.ok) {
      if (lookup.reason === "not-found") {
        io.errorLog(`未知主机 ${hostReference}（用 host list 查看已登记主机）`);
      } else {
        io.errorLog(
          `主机名不唯一：${hostReference}（${lookup.candidates.map((host) => host.id).join("、")}）；请改用主机 id`
        );
      }
      return 2;
    }
    const hostId = lookup.host.id;
    const scoped = store.scopeHost(hostId);
    const action = flags.positional[1];
    if (action === "create") {
      return await suiteTaskCreateOnHost(
        scoped,
        store,
        lookup.host,
        store.localHostId ?? null,
        flags,
        io,
        env
      );
    }
    if (action === "list") return await suiteTaskListOnHost(store, scoped, hostId, flags, io);
    if (action === "cancel") {
      return await suiteTaskCancelOnHost(scoped, store, hostId, flags, io, env);
    }
    io.errorLog(`suite task ${action ?? ""} 暂不支持 --host（中心模式支持 create|list|cancel）`);
    return 2;
  } catch (error) {
    io.errorLog(`suite task --host 失败：${errorMessage(error)}`);
    return 2;
  } finally {
    if (opened && store !== null) {
      try {
        await store.close();
      } catch {
        /* best effort */
      }
    }
  }
}

async function suiteTaskCreateOnHost(
  scoped: ProjectStore,
  store: ProjectStore,
  host: HostRecord,
  createdHostId: string | null,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  env: NodeJS.ProcessEnv
): Promise<number> {
  const hostId = host.id;
  const rawProject = flags.get("project");
  const rootPath = rawProject === null ? null : normalizeRootPath(rawProject);
  if (rootPath === null || rootPath === "") {
    io.errorLog(
      "用法: suite task create --host <id|hostname> --project <rootPath> --ref <featureKey> [--ref …] [--platform ios|android]… [--baseline latest|none] [--app-asset <id>] [--app <package>] [--skip-ios-install] [--expect-version <v>] [--materials <id>] [--reset-policy fresh|app-internal-reset|reuse|none]"
    );
    return 2;
  }
  const refs = splitList(flags.list("ref"));
  if (refs.length === 0) {
    io.errorLog(
      "用法: suite task create --host <id|hostname> --project <rootPath> --ref <featureKey> [--ref …] [--platform ios|android]… [--baseline latest|none] [--app-asset <id>] [--app <package>] [--skip-ios-install] [--expect-version <v>] [--materials <id>] [--reset-policy fresh|app-internal-reset|reuse|none]"
    );
    return 2;
  }
  let taskStore = scoped;
  let project = await scoped.getProjectByPath(rootPath);
  if (project === null) {
    const ownerRows = await centerProjectRows(store, rootPath);
    if (ownerRows.length > 1) {
      io.errorLog(
        `项目路径在多个主机登记：${rootPath}（${ownerRows
          .map((row) => row.hostId ?? "legacy")
          .join("、")}）；请先用 host adopt-legacy/清理重复登记后再定向下发`
      );
      return 2;
    }
    const ownerRow = ownerRows[0] ?? null;
    const owner =
      ownerRow === null
        ? null
        : await store.scopeHost(ownerRow.hostId).getProjectByPath(rootPath).catch(() => null);
    const crossHost = ownerRow !== null && ownerRow.hostId !== hostId;
    const hostRunners = crossHost ? await listRunnersForHost(store, hostId) : [];
    if (owner === null || ownerRow === null) {
      const known = await knownRootPaths(scoped, hostId);
      io.errorLog(
        `未知项目：${rootPath}（主机 ${hostId} 已登记：${known.length > 0 ? known.join("、") : "无"}；请先在目标机接入项目）`
      );
      return 2;
    }
    if (crossHost && ownerRow.hostId === null) {
      io.errorLog(
        `项目 ${rootPath} 仍是未绑定主机的 legacy 登记；先执行 host adopt-legacy 认领后再定向下发`
      );
      return 2;
    }
    if (crossHost && hostRunners.length === 0) {
      io.errorLog(
        `主机 ${hostId} 尚未在任何项目上报执行机；先启动该主机的 runner 再下发跨项目任务（项目 ${rootPath} 登记在主机 ${ownerRow.hostId ?? "unknown"}）`
      );
      return 2;
    }
    if (crossHost) {
      io.log(`提示：主机 ${hostId} 使用中心项目目录执行（跨机 runner），不要求该主机重复登记项目`);
    }
    project = owner;
    taskStore = store.scopeHost(ownerRow.hostId);
  }
  const resolved = resolveTaskRefsFromSets(await taskStore.listCaseSets(rootPath), refs, io);
  if (resolved === null) return 2;
  const targeting = parseTaskTargeting(flags, io);
  if (targeting === null) return 2;
  const priority = parseTaskPriority(flags, io);
  if (priority === null) return 2;
  const appAssetId = (flags.get("app-asset") ?? "").trim() || null;
  let appAssetFilename: string | null = null;
  if (appAssetId !== null) {
    const asset = await taskStore.getWebAsset(rootPath, appAssetId).catch(() => null);
    if (asset === null || asset.kind !== "package" || asset.archivedAt) {
      io.errorLog(`未知安装包资产 "${appAssetId}"（需先在目标项目上传 package 资产）`);
      return 2;
    }
    appAssetFilename = asset.filename;
  }
  const appPackage = (flags.get("app") ?? "").trim() || null;
  const materialsAssetId = (flags.get("materials") ?? "").trim() || null;
  if (materialsAssetId !== null) {
    const asset = await taskStore.getWebAsset(rootPath, materialsAssetId).catch(() => null);
    if (asset === null || asset.kind !== "materials" || asset.metadata?.secret !== true || asset.archivedAt) {
      io.errorLog(
        `未知/非 secret 测试资料资产 "${materialsAssetId}"（需 materials 且上传时勾选 secret）`
      );
      return 2;
    }
  }
  const precheck = precheckTask(
    {
      id: host.id,
      kind: host.kind,
      osPlatform: host.osPlatform,
      capabilities: host.capabilities,
      online: isHostOnline(host, Date.now(), env)
    },
    targeting.platforms
  );
  if (!precheck.ok) {
    io.errorLog(`目标主机无法满足所需平台：${precheck.reasons.join("；")}`);
    return 2;
  }
  for (const reason of precheck.reasons) io.log(`警告：${reason}`);
  if (!validateAppAssetPlatform(appAssetFilename, targeting.platforms, io)) return 2;
  const skipIosInstall = flags.bool("skip-ios-install");
  const appVersionExpected = (flags.get("expect-version") ?? "").trim() || null;
  const rawResetPolicy = (flags.get("reset-policy") ?? "").trim();
  const resetPolicy = rawResetPolicy === "" ? null : parseResetPolicy(rawResetPolicy);
  if (rawResetPolicy !== "" && resetPolicy === null) {
    io.errorLog("--reset-policy 仅支持 fresh/app-internal-reset/reuse/none");
    return 2;
  }
  const installPlan = resolveAppInstallPlan({
    platforms: targeting.platforms,
    appAssetFilename,
    appPackage,
    skipIosInstall,
    iosInstallConfirmed: skipIosInstall,
    appVersionExpected
  });
  if (!installPlan.ok) {
    io.errorLog(installPlan.error);
    return 2;
  }
  for (const warning of installPlan.plan.warnings) io.log(`警告：${warning}`);
  const task = await taskStore.createRegressionTask({
    rootPath,
    refs: resolved.map((entry) => ({ caseSetId: entry.caseSetId, featureKey: entry.featureKey })),
    platforms: targeting.platforms,
    baseline: targeting.baseline,
    createdBy: "cli",
    targetHostId: hostId,
    createdHostId,
    priority,
    appAssetId,
    appPackage,
    appInstallMode: installPlan.plan.appInstallMode,
    appVersionExpected: installPlan.plan.appVersionExpected,
    appVersionCheck: installPlan.plan.appVersionCheck,
    resetPolicy,
    materialsAssetId
  });
  try {
    writeTaskExecutionPlan(
      rootPath,
      buildTaskExecutionPlan({
        taskId: task.id,
        hostId: task.targetHostId,
        platforms: targeting.platforms,
        env,
        resetPolicy: task.resetPolicy ?? null,
        warnings: installPlan.plan.warnings
      })
    );
  } catch {
    /* plan sidecar 不阻断已创建任务 */
  }
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, task, resolved }, null, 2));
    return 0;
  }
  io.log(
    `回归任务 ${task.id}（host=${hostId} · status=${task.status} · platforms=${targeting.platforms.join(",")} · baseline=${targeting.baseline}）`
  );
  for (const entry of resolved) {
    io.log(
      `- ${entry.featureName}（${entry.featureKey}）· caseSet=${entry.caseSetId} · 用例 ${entry.caseCount} · ${entry.jsonPath}`
    );
  }
  return 0;
}

async function suiteTaskListOnHost(
  store: ProjectStore,
  scoped: ProjectStore,
  hostId: string,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const rawProject = flags.get("project");
  const projectArg = rawProject === null ? null : normalizeRootPath(rawProject);
  const selected: Array<{ rootPath: string; hostId: string | null; local: boolean }> = [];
  if (projectArg !== null && projectArg !== "") {
    const rows = (await store.listProjects()).filter(
      (project) => project.rootPath === projectArg
    );
    if (rows.length === 0) {
      const known = await knownRootPaths(scoped, hostId);
      io.errorLog(
        `未知项目：${projectArg}（主机 ${hostId} 已登记：${known.length > 0 ? known.join("、") : "无"}）`
      );
      return 2;
    }
    for (const row of rows) {
      selected.push({
        rootPath: row.rootPath,
        hostId: row.hostId,
        local: row.hostId === hostId
      });
    }
  } else {
    for (const project of await store.listProjects()) {
      selected.push({
        rootPath: project.rootPath,
        hostId: project.hostId,
        local: project.hostId === hostId
      });
    }
  }
  const byId = new Map<string, Awaited<ReturnType<ProjectStore["listRegressionTasks"]>>[number]>();
  for (const row of selected) {
    const scopedProject = store.scopeHost(row.hostId);
    const entries = await scopedProject.listRegressionTasks(row.rootPath, 50).catch(() => []);
    for (const task of entries) {
      if (!row.local && task.targetHostId !== hostId) continue;
      byId.set(task.id, task);
    }
  }
  const tasks = [...byId.values()];
  tasks.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, hostId, tasks }, null, 2));
    return 0;
  }
  if (tasks.length === 0) {
    io.log(`主机 ${hostId} 暂无回归任务（suite task create --host ${hostId} 创建）`);
    return 0;
  }
  for (const task of tasks) {
    io.log(
      `${task.id} · ${task.status} · refs ${task.refs.length} · platforms ${task.platforms.join(",")} · runs ${task.runIds.length} · ${task.createdAt}`
    );
  }
  return 0;
}

function actorFromEnv(env: NodeJS.ProcessEnv): string {
  const raw = (env.AOS_ACTOR ?? "").trim();
  if (raw !== "") return raw;
  try {
    return os.userInfo().username;
  } catch {
    return "unknown";
  }
}

function cancelStatusNote(status: string): string {
  if (status === "stopping") return "已请求取消（等待执行机确认）";
  if (status === "cancelled") return "已取消";
  return `当前状态 ${status}，未改动`;
}

async function suiteTaskCancel(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  env: NodeJS.ProcessEnv
): Promise<number> {
  const taskId = flags.positional[2];
  if (!taskId) {
    io.errorLog("用法: suite task cancel <taskId> [--note <text>]");
    return 2;
  }
  const rootPath = runtime.project.rootDir;
  const existing = await runtime.store.getRegressionTask(rootPath, taskId);
  if (!existing) {
    io.errorLog(`未找到回归任务 ${taskId}`);
    return 2;
  }
  const localHostId = runtime.hostIdentity?.id ?? null;
  if (hostStrictFrom(env) && localHostId === null) {
    io.errorLog(
      "AOS_HOST_STRICT=1：本机主机身份未知，拒绝取消回归任务（先确认 MOBILE_TESTING_HOST_ID/AOS_HOST_DIR 能解析出主机身份）"
    );
    return 2;
  }
  const actor = actorFromEnv(env);
  const actorHostId = runtime.hostIdentity?.id ?? null;
  const note = flags.get("note");
  const task = await runtime.store.cancelRegressionTask({
    rootPath,
    taskId,
    source: "local-cli",
    actor,
    actorHostId,
    note
  });
  if (!task) {
    io.errorLog(`未找到回归任务 ${taskId}`);
    return 2;
  }
  await recordAuditSafe(runtime.store, rootPath, {
    domain: "suite",
    action: "action.tasks.cancel",
    result: "ok",
    summary: `取消回归任务 ${taskId}（${cancelStatusNote(task.status)}）`,
    refs: {
      taskId,
      status: task.status,
      ...(actorHostId === null ? {} : { hostId: actorHostId })
    },
    actor,
    actorHostId,
    channel: "cli"
  });
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, task }, null, 2));
    return 0;
  }
  io.log(`回归任务 ${taskId}：${cancelStatusNote(task.status)}（status=${task.status}）`);
  return 0;
}

async function suiteTaskCancelOnHost(
  scoped: ProjectStore,
  store: ProjectStore,
  hostId: string,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  env: NodeJS.ProcessEnv
): Promise<number> {
  const taskId = flags.positional[2];
  const rawProject = flags.get("project");
  const rootPath = rawProject === null ? null : normalizeRootPath(rawProject);
  if (!taskId || rootPath === null || rootPath === "") {
    io.errorLog(
      "用法: suite task cancel <taskId> --host <id|hostname> --project <rootPath> [--note <text>]"
    );
    return 2;
  }
  const rows = (await store.listProjects()).filter((project) => project.rootPath === rootPath);
  if (rows.length === 0) {
    const known = await knownRootPaths(scoped, hostId);
    io.errorLog(
      `未知项目：${rootPath}（主机 ${hostId} 已登记：${known.length > 0 ? known.join("、") : "无"}；请先在目标机接入项目）`
    );
    return 2;
  }
  let hit: ProjectStore | null = null;
  let mismatch: { targetHostId: string | null; claimedHostId: string | null } | null = null;
  for (const row of rows) {
    const taskStore = store.scopeHost(row.hostId);
    const candidate = await taskStore.getRegressionTask(rootPath, taskId);
    if (candidate === null) continue;
    if (
      row.hostId === hostId ||
      candidate.targetHostId === hostId ||
      candidate.claimedHostId === hostId
    ) {
      hit = taskStore;
      break;
    }
    mismatch ??= {
      targetHostId: candidate.targetHostId,
      claimedHostId: candidate.claimedHostId
    };
  }
  if (hit === null) {
    if (mismatch !== null) {
      io.errorLog(
        `任务 ${taskId} 不属于主机 ${hostId}（目标主机 ${mismatch.targetHostId ?? "未指定"} · 认领主机 ${mismatch.claimedHostId ?? "未指定"}）`
      );
    } else {
      io.errorLog(`未找到回归任务 ${taskId}`);
    }
    return 2;
  }
  const taskStore = hit;
  const actor = actorFromEnv(env);
  const note = flags.get("note");
  const task = await taskStore.cancelRegressionTask({
    rootPath,
    taskId,
    source: "panel",
    actor,
    actorHostId: null,
    note
  });
  if (!task) {
    io.errorLog(`未找到回归任务 ${taskId}`);
    return 2;
  }
  await recordAuditSafe(taskStore, rootPath, {
    domain: "suite",
    action: "action.tasks.cancel",
    result: "ok",
    summary: `中心取消回归任务 ${taskId}（${cancelStatusNote(task.status)}）`,
    refs: { taskId, status: task.status, hostId },
    actor,
    actorHostId: null,
    channel: "cli"
  });
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, hostId, task }, null, 2));
    return 0;
  }
  io.log(`回归任务 ${taskId}（host=${hostId}）：${cancelStatusNote(task.status)}（status=${task.status}）`);
  return 0;
}

async function suiteTaskRerun(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  env: NodeJS.ProcessEnv
): Promise<number> {
  const taskId = flags.positional[2];
  const runId = (flags.get("run-id") ?? "").trim();
  const scope = (flags.get("scope") ?? "").trim();
  if (!taskId || runId === "" || (scope !== "first-cause" && scope !== "affected")) {
    io.errorLog(
      "用法: suite task rerun <taskId> --run-id <批次id> --scope first-cause|affected [--dry-run] [--json]"
    );
    return 2;
  }
  const rootPath = runtime.project.rootDir;
  const task = await runtime.store.getRegressionTask(rootPath, taskId);
  if (!task) {
    io.errorLog(`未找到回归任务 ${taskId}`);
    return 2;
  }
  const run = await runtime.store.getSuiteRun(rootPath, runId);
  if (run === null) {
    io.errorLog(`未找到批次 ${runId}（批次 id 见 suite report --task ${taskId} 或面板任务详情）`);
    return 2;
  }
  let input: ReturnType<typeof buildTargetedRerunInput>;
  try {
    input = buildTargetedRerunInput(rootPath, task, run, scope, "cli");
  } catch (error) {
    if (error instanceof TargetedRerunError) {
      io.errorLog(error.message);
      return 2;
    }
    throw error;
  }
  if (flags.bool("dry-run")) {
    if (flags.bool("json")) {
      io.log(
        JSON.stringify(
          { ok: true, dryRun: true, sourceTaskId: task.id, runId, scope, wouldCreate: input },
          null,
          2
        )
      );
    } else {
      io.log(`将创建定向重跑任务（源 ${task.id} · 批次 ${runId} · scope=${scope}）`);
      io.log(
        `- 引用 ${input.refs.map((ref) => ref.featureKey).join("、")} · 平台 ${input.platforms.join(",")} · 设备 ${input.deviceSerial ?? "未绑定"}`
      );
      io.log(`- 用例 ${(input.caseIds ?? []).join("、")}`);
      io.log("未写入（--dry-run）。");
    }
    return 0;
  }
  const created = await runtime.store.createRegressionTask(input);
  const localHostId = runtime.hostIdentity?.id ?? null;
  const actor = actorFromEnv(env);
  await recordAuditSafe(runtime.store, rootPath, {
    domain: "suite",
    action: "action.tasks.rerun",
    result: "ok",
    summary: `定向重跑回归任务 ${taskId}（scope=${scope} · 批次 ${runId}）→ ${created.id}`,
    refs: {
      taskId,
      runId,
      rerunScope: scope,
      resultTaskId: created.id,
      ...(localHostId === null ? {} : { hostId: localHostId })
    },
    actor,
    actorHostId: localHostId,
    channel: "cli"
  });
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, task: created, sourceTaskId: task.id, runId, scope }, null, 2));
    return 0;
  }
  io.log(
    `定向重跑任务 ${created.id}（源 ${task.id} · 批次 ${runId} · scope=${scope} · 设备 ${input.deviceSerial ?? "未绑定"} · 用例 ${(input.caseIds ?? []).length}）`
  );
  return 0;
}

async function suiteTaskRelease(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const taskId = flags.positional[2];
  if (!taskId) {
    io.errorLog("用法: suite task release <taskId> [--force]");
    return 2;
  }
  const rootPath = runtime.project.rootDir;
  const task = await runtime.store.getRegressionTask(rootPath, taskId);
  if (!task) {
    io.errorLog(`未找到回归任务 ${taskId}`);
    return 2;
  }
  if (task.status !== "claimed" && task.status !== "running") {
    io.errorLog(`任务 ${taskId} 状态为 ${task.status}，无需释放`);
    return 2;
  }
  if (task.claimedBy === null && !flags.bool("force")) {
    io.errorLog(`任务 ${taskId} 领取信息缺失（claimed_by 为空）；如需强制重置加 --force`);
    return 2;
  }
  if (task.claimedBy !== null && !flags.bool("force")) {
    const runners = await runtime.store.listRunners(rootPath);
    const holder = runners.find((runner) => runner.id === task.claimedBy);
    const online = holder
      ? isRunnerOnline(holder.lastSeenAt, Date.now(), runnerTtlFrom(process.env))
      : false;
    if (online) {
      io.errorLog(
        `任务 ${taskId} 由在线 runner「${holder?.name ?? task.claimedBy}」持有；如需强制重置加 --force`
      );
      return 2;
    }
  }
  let released: boolean;
  try {
    released = await runtime.store.releaseRegressionTask({
      rootPath,
      runnerId: task.claimedBy,
      taskId
    });
  } catch (error) {
    io.errorLog(`任务 ${taskId} 释放失败：${errorMessage(error)}`);
    return 2;
  }
  if (!released) {
    io.errorLog(`任务 ${taskId} 状态已变化（可能已完成回写），未释放`);
    return 2;
  }
  io.log(`任务 ${taskId} 已重置为待执行（清除领取）`);
  return 0;
}

async function suiteSchedule(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const action = flags.positional[1];
  const controlUrl = (
    runtime.baseEnv.MOBILE_TESTING_RUNNER_CONTROL_URL ??
    runtime.project.dotenvValues.MOBILE_TESTING_RUNNER_CONTROL_URL ??
    runtime.baseEnv.AOS_RUNNER_CONTROL_URL ??
    runtime.project.dotenvValues.AOS_RUNNER_CONTROL_URL ??
    ""
  ).trim();
  if (runtime.store.kind !== "postgres" && controlUrl !== "") {
    io.errorLog(
      "当前 runner 使用中心控制面（本地文件台账）；定时回归请在中心 CLI/面板管理，本地创建的计划不会生效"
    );
    return 2;
  }
  if (action === "add") return await suiteScheduleAdd(runtime, flags, io);
  if (action === "list") return await suiteScheduleList(runtime, flags, io);
  if (action === "show") return await suiteScheduleShow(runtime, flags, io);
  if (action === "enable") return await suiteScheduleSetEnabled(runtime, flags, io, true);
  if (action === "disable") return await suiteScheduleSetEnabled(runtime, flags, io, false);
  if (action === "remove") return await suiteScheduleRemove(runtime, flags, io);
  io.errorLog("用法: suite schedule add|list|show|enable|disable|remove …（见 suite help）");
  return 2;
}

async function suiteScheduleAdd(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const refs = splitList(flags.list("ref"));
  if (refs.length === 0) {
    io.errorLog(
      "用法: suite schedule add --ref <featureKey> [--ref …] --every <minutes≥5> [--platform ios|android]… [--baseline latest|none] [--name <n>（缺省＝首个 featureKey）] [--host <id|主机名>]"
    );
    return 2;
  }
  const rootPath = runtime.project.rootDir;
  const sets = await runtime.store.listCaseSets(rootPath);
  const latest = latestFeatureRefs(sets);
  const missing = refs.filter((key) => !latest.has(key));
  if (missing.length > 0) {
    const available = [...latest.keys()].sort().join("、");
    io.errorLog(`未知 feature key：${missing.join("、")}（可用：${available || "无"}）`);
    return 2;
  }
  const rawPlatforms =
    flags.list("platform").length > 0 ? splitList(flags.list("platform")) : ["ios", "android"];
  const invalidPlatforms = rawPlatforms.filter(
    (platform) => platform !== "ios" && platform !== "android"
  );
  if (invalidPlatforms.length > 0) {
    io.errorLog(`非法 --platform：${invalidPlatforms.join("、")}（仅支持 ios/android）`);
    return 2;
  }
  const platforms = [...new Set(rawPlatforms)];
  const baselineRaw = flags.get("baseline");
  if (baselineRaw !== null && baselineRaw !== "latest" && baselineRaw !== "none") {
    io.errorLog(`非法 --baseline：${baselineRaw}（仅支持 latest/none）`);
    return 2;
  }
  const baseline = baselineRaw === "none" ? "none" : "latest";
  const everyRaw = flags.get("every");
  const everyMinutes = everyRaw === null ? null : parsePositiveInt(everyRaw);
  if (everyMinutes === null || everyMinutes < 5) {
    io.errorLog("用法: --every 需为 ≥5 的整数（分钟）");
    return 2;
  }
  const name = flags.get("name")?.trim() || refs[0]!;
  const rawHost = flags.get("host")?.trim() ?? "";
  let targetHostId: string | null = null;
  if (rawHost !== "") {
    const lookup = await resolveHostReference(runtime.store, rawHost);
    if (!lookup.ok) {
      if (lookup.reason === "not-found") {
        io.errorLog(`未知主机 ${rawHost}（用 host list 查看已登记主机）`);
      } else {
        io.errorLog(
          `主机名不唯一：${rawHost}（${lookup.candidates.map((host) => host.id).join("、")}）；请改用主机 id`
        );
      }
      return 2;
    }
    targetHostId = lookup.host.id;
    if (runtime.store.kind !== "postgres") {
      io.log(`警告：当前存储为 ${runtime.store.kind}，--host 绑定只在中心 PostgreSQL 调度生效`);
    }
  }
  try {
    const schedule = await runtime.store.createSchedule({
      rootPath,
      name,
      featureKeys: refs,
      platforms,
      baseline,
      everyMinutes,
      createdBy: "cli",
      targetHostId
    });
    if (flags.bool("json")) {
      io.log(JSON.stringify({ ok: true, schedule }, null, 2));
      return 0;
    }
    io.log(
      `定时回归 ${schedule.id}（name=${schedule.name} · every=${schedule.everyMinutes}min · platforms=${schedule.platforms.join(",")} · baseline=${schedule.baseline}${
        schedule.targetHostId === null ? "" : ` · host=${schedule.targetHostId}`
      }）`
    );
    for (const key of refs) {
      const hit = latest.get(key)!;
      io.log(`- ${hit.featureName}（${key}）· caseSet=${hit.caseSetId} · 用例 ${hit.caseCount}`);
    }
    return 0;
  } catch (error) {
    io.errorLog(`创建定时回归失败：${errorMessage(error)}`);
    return 2;
  }
}

async function suiteScheduleList(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const schedules = await runtime.store.listSchedules(runtime.project.rootDir, 50);
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, schedules }, null, 2));
    return 0;
  }
  if (schedules.length === 0) {
    io.log("暂无定时回归（suite schedule add 创建）");
    return 0;
  }
  for (const schedule of schedules) {
    io.log(
      `${schedule.id} · ${schedule.name} · every ${schedule.everyMinutes}min · ${
        schedule.enabled ? "enabled" : "disabled"
      }${schedule.targetHostId === null ? "" : ` · host ${schedule.targetHostId}`} · 上次触发 ${
        schedule.lastFiredAt ?? "—"
      }${schedule.lastNote ? ` · ${schedule.lastNote}` : ""}`
    );
  }
  return 0;
}

async function suiteScheduleShow(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const id = flags.positional[2];
  if (!id) {
    io.errorLog("用法: suite schedule show <id>");
    return 2;
  }
  const schedule = await runtime.store.getSchedule(runtime.project.rootDir, id);
  if (!schedule) {
    io.errorLog(`未找到定时回归 ${id}`);
    return 2;
  }
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, schedule }, null, 2));
    return 0;
  }
  io.log(
    `${schedule.id} · ${schedule.name} · every ${schedule.everyMinutes}min · ${
      schedule.enabled ? "enabled" : "disabled"
    }`
  );
  io.log(`refs: ${schedule.featureKeys.join("、")}`);
  io.log(`platforms: ${schedule.platforms.join(",")} · baseline: ${schedule.baseline}`);
  io.log(`目标执行机: ${schedule.targetHostId ?? "—（项目内 runner 触发）"}`);
  io.log(`上次触发: ${schedule.lastFiredAt ?? "—"}${schedule.lastNote ? ` · ${schedule.lastNote}` : ""}`);
  return 0;
}

async function suiteScheduleSetEnabled(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  enabled: boolean
): Promise<number> {
  const id = flags.positional[2];
  if (!id) {
    io.errorLog(`用法: suite schedule ${enabled ? "enable" : "disable"} <id>`);
    return 2;
  }
  const rootPath = runtime.project.rootDir;
  const schedule = await runtime.store.getSchedule(rootPath, id);
  if (!schedule) {
    io.errorLog(`未找到定时回归 ${id}`);
    return 2;
  }
  if (schedule.enabled === enabled) {
    io.log(`定时回归 ${id} 已是${enabled ? "启用" : "停用"}状态`);
    return 0;
  }
  const ok = await runtime.store.updateSchedule(rootPath, id, { enabled });
  if (!ok) {
    io.errorLog(`定时回归 ${id} 更新失败`);
    return 2;
  }
  io.log(`定时回归 ${id} 已${enabled ? "启用" : "停用"}`);
  return 0;
}

async function suiteScheduleRemove(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const id = flags.positional[2];
  if (!id) {
    io.errorLog("用法: suite schedule remove <id>");
    return 2;
  }
  const ok = await runtime.store.deleteSchedule(runtime.project.rootDir, id);
  if (!ok) {
    io.errorLog(`未找到定时回归 ${id}`);
    return 2;
  }
  io.log(`定时回归 ${id} 已删除`);
  return 0;
}

function parsePositiveInt(value: string): number | null {
  const parsed = Number(value.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 产物服务配置的 env 合并：project .env 默认值，进程 env 覆盖。 */
export function runnerArtifactEnv(
  processEnv: NodeJS.ProcessEnv,
  projectEnv: Record<string, string | undefined>
): NodeJS.ProcessEnv {
  return { ...projectEnv, ...processEnv };
}

async function suiteRunnerCommand(
  runtime: Runtime,
  flags: ParsedFlags,
  io: SuiteIo,
  deps: SuiteCliDeps,
  buildRuntime: (projectDir: string | null) => Promise<CliRuntimeBundle>
): Promise<number> {
  const env = io.env ?? process.env;
  const projectEnv = runtime.project.dotenvValues;
  const controlUrl = (
    env.MOBILE_TESTING_RUNNER_CONTROL_URL ??
    projectEnv.MOBILE_TESTING_RUNNER_CONTROL_URL ??
    env.AOS_RUNNER_CONTROL_URL ??
    projectEnv.AOS_RUNNER_CONTROL_URL ??
    ""
  ).trim();
  if (runtime.store.kind !== "postgres" && controlUrl === "") {
    io.errorLog(
      "文件台账不支持多进程；runner 需要中心控制面：配置 MOBILE_TESTING_RUNNER_CONTROL_URL + MOBILE_TESTING_RUNNER_JOB_TOKEN（旧名 AOS_RUNNER_CONTROL_URL/AOS_RUNNER_JOB_TOKEN 兼容）"
    );
    return 2;
  }
  const pollRaw = flags.get("poll-ms");
  const heartbeatRaw = flags.get("heartbeat-ms");
  const pollMs = pollRaw === null ? undefined : parsePositiveInt(pollRaw);
  const heartbeatMs = heartbeatRaw === null ? undefined : parsePositiveInt(heartbeatRaw);
  if ((pollRaw !== null && pollMs === null) || (heartbeatRaw !== null && heartbeatMs === null)) {
    io.errorLog("用法: --poll-ms/--heartbeat-ms 需为正整数");
    return 2;
  }
  const resolvedPollMs = pollMs ?? undefined;
  const resolvedHeartbeatMs = heartbeatMs ?? undefined;

  // 产物服务配置：project .env 提供默认值，进程 env 覆盖（与 buildRemoteSuiteRuntime 同序）。
  const artifactEnv = runnerArtifactEnv(env, projectEnv);
  let artifactPort = artifactPortFrom(artifactEnv.AOS_RUNNER_ARTIFACT_PORT);
  const portRaw = flags.get("artifact-port");
  if (portRaw !== null) {
    const parsed = Number(portRaw.trim());
    if (!Number.isInteger(parsed) || parsed < 0) {
      io.errorLog("用法: --artifact-port 需为非负整数（0 关闭产物服务）");
      return 2;
    }
    artifactPort = parsed;
  }
  const artifactHost =
    flags.get("artifact-host")?.trim() ||
    artifactEnv.AOS_RUNNER_ARTIFACT_HOST?.trim() ||
    "0.0.0.0";

  let artifactServer: RunnerArtifactServer | null = null;
  let artifactBaseUrl: string | null = null;
  if (artifactPort !== 0) {
    try {
      artifactServer = await startRunnerArtifactServer({
        projectDir: runtime.project.rootDir,
        host: artifactHost,
        port: artifactPort,
        env
      });
      const advertised = resolveArtifactAdvertiseUrl({
        env: artifactEnv,
        interfaces: os.networkInterfaces(),
        port: artifactServer.port,
        bindHost: artifactHost
      });
      artifactBaseUrl = advertised.url;
      if (advertised.warning !== null) {
        io.log(`[runner] ${advertised.warning}`);
      }
      if (artifactBaseUrl !== null) {
        io.log(`[runner] 产物基址：${artifactBaseUrl}`);
      }
      if (artifactHost === "0.0.0.0" || artifactHost === "::") {
        io.log(
          `[runner] 注意: 产物服务监听 ${artifactHost}（无鉴权只读；范围 .artemis 含 logs/crashes）——仅限受控内网`
        );
      }
    } catch (error) {
      io.errorLog(`产物服务启动失败（继续执行，不广播产物基址）：${errorMessage(error)}`);
      artifactServer = null;
      artifactBaseUrl = null;
    }
  }

  let stopRequested = false;
  const onSignal = (): void => {
    stopRequested = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const name = flags.get("name")?.trim() || os.hostname();
    const seam = deps.runner ?? {};
    return await runRunnerAgent({
      projectDir: flags.get("project"),
      name,
      instanceId: (env.AOS_RUNNER_INSTANCE_ID ?? "").trim() || undefined,
      pollMs: resolvedPollMs,
      heartbeatMs: resolvedHeartbeatMs,
      once: flags.bool("once"),
      shouldStop: seam.shouldStop ?? ((): boolean => stopRequested),
      artifactBaseUrl,
      env,
      buildRuntime: async () => ({ runtime, dispose: async (): Promise<void> => {} }),
      executeSuite:
        seam.executeSuite ??
        ((argv, options) =>
          runSuiteCommand(argv, {
            buildRuntime:
              controlUrl === ""
                ? buildRuntime
                : async () => ({ runtime, dispose: async (): Promise<void> => {} }),
            log: io.log,
            errorLog: io.errorLog,
            env,
            runnerName: name,
            shouldAbort: options?.shouldAbort,
            leasesHeld: true
          })),
      collectInventory: seam.collectInventory,
      collectHostSnapshot: seam.collectHostSnapshot,
      io: { log: io.log, errorLog: io.errorLog },
      sleep: seam.sleep
    });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (artifactServer) await artifactServer.close();
  }
}

async function suiteTaskShow(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const id = flags.positional[2];
  if (!id) {
    io.errorLog("用法: suite task show <id>");
    return 2;
  }
  const task = await runtime.store.getRegressionTask(runtime.project.rootDir, id);
  if (!task) {
    io.errorLog(`未找到回归任务 ${id}`);
    return 2;
  }
  const sets = await runtime.store.listCaseSets(runtime.project.rootDir);
  const byId = new Map(sets.map((set) => [set.id, set]));
  const resolved = task.refs.map((ref) => {
    const set = byId.get(ref.caseSetId);
    const feature = set?.features.find((entry) => entry.key === ref.featureKey) ?? null;
    return {
      caseSetId: ref.caseSetId,
      featureKey: ref.featureKey,
      featureName: feature?.name ?? null,
      caseCount: feature?.caseCount ?? null,
      jsonPath: feature?.jsonPath ?? null,
      createdAt: set?.createdAt ?? null
    };
  });
  if (flags.bool("json")) {
    io.log(JSON.stringify({ ok: true, task, resolved }, null, 2));
    return 0;
  }
  io.log(
    `回归任务 ${task.id} · ${task.status} · platforms ${task.platforms.join(",")} · baseline ${task.baseline}` +
      (task.appPackage ? ` · app ${task.appPackage}` : "")
  );
  for (const entry of resolved) {
    io.log(
      `- ${entry.featureName ?? entry.featureKey} · caseSet=${entry.caseSetId} · 用例 ${entry.caseCount ?? "?"} · ${entry.jsonPath ?? "（份已清理）"} · ${entry.createdAt ?? ""}`
    );
  }
  if (task.runIds.length > 0) io.log(`运行: ${task.runIds.join("、")}`);
  return 0;
}

/** UI 契约：flows.json + 逐屏 .pen 的投影（不另建第二份提取管线）。 */
async function suiteUiContract(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  try {
    const out = flags.get("out");
    const built = buildUiContract(runtime, {
      ...(out !== null ? { outDir: path.resolve(runtime.project.rootDir, out) } : {}),
      ...(flags.bool("no-bounds")
        ? {}
        : { boundsProvider: (file: string) => readPenTextBounds(file) })
    });
    if (flags.bool("json")) {
      io.log(
        JSON.stringify(
          {
            ok: true,
            summary: built.contract.summary,
            counts: built.contract.counts,
            fingerprint: built.contract.source.fingerprint,
            jsonPath: built.jsonPath,
            markdownPath: built.markdownPath,
            screens: built.contract.screens.map((screen) => ({
              id: screen.id,
              name: screen.name,
              presentation: screen.presentation,
              ...(screen.parentScreenId === undefined
                ? {}
                : { parentScreenId: screen.parentScreenId }),
              status: screen.status
            }))
          },
          null,
          2
        )
      );
      return 0;
    }
    io.log(
      `UI 契约: 主屏 ${built.contract.counts?.screens ?? built.contract.screens.length} · 状态变体 ${built.contract.counts?.states ?? 0} · extracted ${built.contract.summary.extracted} / partial ${built.contract.summary.partial} / unverifiable ${built.contract.summary.unverifiable} / no-baseline ${built.contract.summary["no-baseline"]}`
    );
    io.log(`产物: ${built.jsonPath} · ${built.markdownPath}`);
    for (const warning of built.contract.warnings) io.log(`警告: ${warning}`);
    return 0;
  } catch (error) {
    io.errorLog(`UI 契约生成失败: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

async function suiteUiSemantics(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const action = flags.positional[1];
  if (action !== "init") {
    io.errorLog(`未知 ui-semantics 动作 "${action ?? ""}"（可用：init）`);
    return 2;
  }
  const rootDir = runtime.project.rootDir;
  const contractFlag = flags.get("contract");
  const outFlag = flags.get("out");
  const contractAbs =
    contractFlag === null
      ? defaultContractPath(runtime.configDirAbs)
      : path.resolve(rootDir, contractFlag);
  const outAbs =
    outFlag === null ? defaultSemanticsPath(runtime.configDirAbs) : path.resolve(rootDir, outFlag);
  const contractRef =
    contractFlag === null
      ? path.relative(rootDir, contractAbs)
      : path.isAbsolute(contractFlag)
        ? path.relative(rootDir, contractAbs)
        : contractFlag;
  try {
    const result = initUiSemantics({
      contractPath: contractAbs,
      outPath: outAbs,
      contractRef,
      force: flags.bool("force"),
      generatedAt: new Date().toISOString()
    });
    if (flags.bool("json")) {
      io.log(JSON.stringify({ ok: true, ...result }, null, 2));
    } else {
      io.log(`UI 语义草稿: ${result.path} · 屏 ${result.screens} · draft（owner 确认前不会假绿）`);
      for (const warning of result.warnings) io.log(`警告: ${warning}`);
    }
    return 0;
  } catch (error) {
    if (error instanceof UiSemanticsInitError) {
      io.errorLog(error.message);
      return 2;
    }
    io.errorLog(`UI 语义草稿生成失败: ${errorMessage(error)}`);
    return 2;
  }
}

function resolveContractScreen(
  contract: UiContract,
  query: string
): { screen: UiScreenContract } | { error: string } {
  const normalized = query.trim().toLowerCase();
  const exact = contract.screens.filter((screen) => screen.id === query);
  if (exact.length === 1) return { screen: exact[0]! };
  if (exact.length > 1) return { error: `屏幕 "${query}" 匹配到多个 contract id` };
  const byId = contract.screens.filter((screen) => screen.id.toLowerCase() === normalized);
  if (byId.length === 1) return { screen: byId[0]! };
  if (byId.length > 1) return { error: `屏幕 "${query}" 匹配到多个 contract id` };
  const byName = contract.screens.filter(
    (screen) => typeof screen.name === "string" && screen.name.trim().toLowerCase() === normalized
  );
  if (byName.length === 1) return { screen: byName[0]! };
  if (byName.length > 1) return { error: `屏幕 "${query}" 匹配到多个 contract name` };
  return { error: `未知屏幕 "${query}"（contract 屏：${contract.screens.map((screen) => screen.id).join(", ")}）` };
}

async function suiteUiParity(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const rootDir = runtime.project.rootDir;
  const design = designDir(runtime.configDirAbs);
  const contractFlag = flags.get("contract");
  const semanticsFlag = flags.get("semantics");
  const baselineFlag = flags.get("baseline");
  const contractPath =
    contractFlag === null ? path.join(design, "ui-contract.json") : path.resolve(rootDir, contractFlag);
  const semanticsPath =
    semanticsFlag === null ? path.join(design, "ui-semantics.json") : path.resolve(rootDir, semanticsFlag);
  const baselinePath =
    baselineFlag === null ? path.join(design, "ui-parity-baseline.json") : path.resolve(rootDir, baselineFlag);

  let contract: UiContract;
  try {
    contract = JSON.parse(fs.readFileSync(contractPath, "utf-8")) as UiContract;
  } catch (error) {
    io.errorLog(`读取 ui-contract 失败: ${errorMessage(error)}`);
    return 2;
  }
  if (!contract || !Array.isArray(contract.screens)) {
    io.errorLog("ui-contract 格式错误：缺少 screens[]");
    return 2;
  }

  const semanticsLoaded = loadUiSemantics(runtime.configDirAbs, { path: semanticsPath });
  if (semanticsLoaded.errors.length > 0) {
    io.errorLog(`读取 ui-semantics 失败: ${semanticsLoaded.errors.join(" | ")}`);
    return 2;
  }
  if (semanticsLoaded.file === null) {
    io.errorLog(
      `缺少 ui-semantics：${semanticsPath}；先运行 "suite ui-semantics init" 并由 owner 填写 invariant/taxonomy`
    );
    return 2;
  }
  const contractIds = new Set(contract.screens.map((screen) => screen.id));
  for (const screen of semanticsLoaded.file.screens) {
    if (!contractIds.has(screen.screenId)) {
      io.errorLog(`semantics 死屏：${screen.screenId} 不在 contract 中`);
      return 2;
    }
  }
  const semanticsIds = new Set(semanticsLoaded.file.screens.map((screen) => screen.screenId));
  const missingSemantics = contract.screens.filter((screen) => !semanticsIds.has(screen.id));
  const warnings: string[] = [];
  if (missingSemantics.length > 0) {
    warnings.push(
      `contract 有 ${missingSemantics.length} 屏没有 semantics（会 insufficient-data）：${missingSemantics
        .slice(0, 10)
        .map((screen) => screen.id)
        .join("、")}${missingSemantics.length > 10 ? "…" : ""}`
    );
  }
  const contractFingerprint =
    contract && typeof contract.source?.fingerprint === "string" ? contract.source.fingerprint : null;
  const semanticsFingerprint = semanticsLoaded.file.source?.contractFingerprint ?? null;
  if (
    contractFingerprint !== null &&
    semanticsFingerprint !== null &&
    contractFingerprint !== semanticsFingerprint
  ) {
    warnings.push(
      `semantics-stale：source.contractFingerprint=${semanticsFingerprint} 与当前 contract ${contractFingerprint} 不一致`
    );
  }

  const traceId = flags.get("trace") ?? undefined;
  const snapshotPath = flags.get("snapshot") ?? undefined;
  const visualText = flags.get("visual-text") ?? undefined;
  const stepRaw = flags.get("step");
  const stepNumber = stepRaw === null ? undefined : intOrNull(stepRaw);
  if (traceId !== undefined && snapshotPath !== undefined) {
    io.errorLog("--trace 与 --snapshot 二选一");
    return 2;
  }
  if (traceId !== undefined && (stepNumber === undefined || stepNumber === null || stepNumber <= 0)) {
    io.errorLog("--trace 需要正整数 --step <n>");
    return 2;
  }
  if (traceId === undefined && snapshotPath === undefined) {
    io.errorLog("需要 --trace <traceId> --step <n> 或 --snapshot <json>");
    return 2;
  }

  let snapshot: ReturnType<typeof loadUiRuntimeSnapshot>;
  try {
    snapshot = loadUiRuntimeSnapshot(runtime, {
      ...(traceId !== undefined ? { traceId } : {}),
      ...(stepNumber !== undefined && stepNumber !== null ? { stepNumber } : {}),
      ...(snapshotPath !== undefined ? { snapshotPath } : {}),
      ...(visualText !== undefined ? { visualTextPath: visualText } : {})
    });
  } catch (error) {
    io.errorLog(`读取运行时快照失败: ${errorMessage(error)}`);
    return 2;
  }

  let screenQuery =
    flags.get("screen") ??
    snapshot.screen ??
    (semanticsLoaded.file.screens.length === 1 ? semanticsLoaded.file.screens[0]!.screenId : null) ??
    (contract.screens.length === 1 ? contract.screens[0]!.id : null);
  if (screenQuery === null && snapshot.screenText !== undefined) {
    const text = snapshot.screenText.toLowerCase();
    const candidates = contract.screens.filter((screen) => {
      const name = screen.name.trim().toLowerCase();
      const base = name.split(/[_\s]/u)[0] ?? name;
      return name !== "" && (text.includes(name) || (base.length >= 2 && text.includes(base)));
    });
    if (candidates.length === 1) screenQuery = candidates[0]!.id;
  }
  if (screenQuery === null) {
    io.errorLog("无法确定屏幕；请用 --screen <id|name> 指定（trace screen 摘要无法唯一匹配 contract 屏名）");
    return 2;
  }
  const resolved = resolveContractScreen(contract, screenQuery);
  if ("error" in resolved) {
    io.errorLog(resolved.error);
    return 2;
  }
  const screen = resolved.screen;
  const semanticsScreen =
    semanticsForScreen(semanticsLoaded.file, screen.id) ?? semanticsForScreen(semanticsLoaded.file, screen.name);
  if (semanticsScreen === null) {
    warnings.push(`contract 屏 ${screen.id} 没有 semantics；该屏会 insufficient-data`);
  }
  const regionId = flags.get("region") ?? undefined;
  if (regionId !== undefined && semanticsScreen !== null && !semanticsScreen.regions.some((region) => region.id === regionId)) {
    io.errorLog(`未知 region "${regionId}"（可用：${semanticsScreen.regions.map((region) => region.id).join(", ")}）`);
    return 2;
  }

  const report = auditUiParity({
    screen,
    semantics: semanticsScreen,
    ...(semanticsLoaded.file.draft === true ? { draft: true } : {}),
    runtime: {
      ...(snapshot.screen !== undefined ? { screen: snapshot.screen } : {}),
      ...(snapshot.viewport !== undefined ? { viewport: snapshot.viewport } : {}),
      texts: snapshot.texts,
      ...(snapshot.assets !== undefined ? { assets: snapshot.assets } : {}),
      space: snapshot.space,
      ...(snapshot.source === "trace" ? { coverageComplete: true } : {}),
      ...(regionId !== undefined ? { regionId } : {})
    }
  });

  let findings = report.findings;
  let baselined = 0;
  const explicitBaseline = baselineFlag !== null;
  const baselineExists = fs.existsSync(baselinePath);
  const updateBaseline = flags.bool("update-baseline");
  let baseline = null;
  if (explicitBaseline && !(updateBaseline && !baselineExists)) {
    const loadedBaseline = loadUiParityBaseline(baselinePath);
    if (loadedBaseline.errors.length > 0) {
      io.errorLog(`读取 parity baseline 失败: ${loadedBaseline.errors.join(" | ")}`);
      return 2;
    }
    baseline = loadedBaseline.file;
  }
  if (updateBaseline) {
    const entries: UiParityBaselineEntry[] = report.findings
      .filter((finding) => finding.severity !== "info")
      .map((finding) => ({
        tool: "ui-parity",
        screenId: screen.id,
        kind: finding.kind,
        text: finding.designText ?? finding.text,
        ...(finding.role !== undefined ? { role: finding.role } : {})
      }));
    try {
      writeUiParityBaseline(baselinePath, entries);
    } catch (error) {
      io.errorLog(`写入 parity baseline 失败: ${errorMessage(error)}`);
      return 2;
    }
    baseline = null;
  } else if (baseline !== null) {
    const partition = partitionByBaseline(report.findings, baseline, {
      screenId: screen.id,
      tool: "ui-parity"
    });
    findings = [...partition.fresh, ...partition.baselined];
    baselined = partition.baselined.length;
  }

  const baselineCovers =
    baseline !== null &&
    findings.length > 0 &&
    findings.every((finding) => finding.baselined === true || finding.severity === "info") &&
    report.verdict !== "no-invariants" &&
    report.verdict !== "insufficient-data";
  const freshBlocking = findings.filter(
    (finding) => finding.baselined !== true && finding.severity === "error"
  ).length;
  const coverageIncomplete = report.counts.unverified + report.counts.offscreen > 0;
  const blockingVerdict =
    report.verdict === "no-invariants" ||
    report.verdict === "truncated-labels" ||
    report.verdict === "ia-mismatch" ||
    report.verdict === "insufficient-coverage" ||
    report.verdict === "insufficient-data";
  const exitCode =
    report.verdict === "insufficient-data"
      ? 2
      : blockingVerdict && !(baselineCovers && freshBlocking === 0 && !coverageIncomplete)
        ? 1
        : 0;

  if (flags.bool("json")) {
    io.log(
      JSON.stringify(
        {
          ok: exitCode === 0,
          verdict: report.verdict,
          screenId: report.screenId,
          counts: report.counts,
          findings,
          warnings: [...new Set([...report.warnings, ...warnings])],
          snapshot: {
            source: snapshot.source,
            space: snapshot.space,
            step: snapshot.step ?? null,
            viewport: snapshot.viewport ?? null
          },
          baseline: {
            path: baselinePath,
            baselined,
            fresh: findings.filter((finding) => finding.baselined !== true).length
          }
        },
        null,
        2
      )
    );
  } else {
    io.log(
      `UI 一致性: ${screen.id} · ${report.verdict} · invariant ${report.counts.matched}/${report.counts.invariant} · visible ${report.counts.visible} · truncated ${report.counts.truncated} · unverified ${report.counts.unverified} · offscreen ${report.counts.offscreen} · taxonomy ${report.counts.taxonomyMatched}/${report.counts.taxonomyExpected} · assets ${report.counts.assetsPresent}/${report.counts.assetsExpected} · baselined ${baselined}`
    );
    for (const warning of new Set([...report.warnings, ...warnings])) io.log(`警告: ${warning}`);
    for (const finding of findings) {
      const suffix = [
        finding.role ? `role=${finding.role}` : null,
        finding.designText ? `design=${finding.designText}` : null,
        finding.runtimeText ? `runtime=${finding.runtimeText}` : null,
        finding.baselined ? "baselined" : null
      ]
        .filter((entry): entry is string => entry !== null)
        .join(" ");
      io.log(`- [${finding.severity}] ${finding.kind} ${finding.text}${suffix ? `（${suffix}）` : ""}`);
    }
    if (updateBaseline) io.log(`baseline 已更新: ${baselinePath}`);
  }
  return exitCode;
}

async function suiteUiLint(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  try {
    const rootDir = runtime.project.rootDir;
    const contract = flags.get("contract");
    const allowlist = flags.get("allowlist");
    const screenMap = flags.get("screen-map");
    const maxTotalRaw = flags.get("max-total-bytes");
    const maxTotalBytes = maxTotalRaw === null ? null : intOrNull(maxTotalRaw);
    if (maxTotalRaw !== null && (maxTotalBytes === null || maxTotalBytes <= 0)) {
      io.errorLog("--max-total-bytes 需要正整数");
      return 2;
    }
    const expiryRaw = flags.get("expiry-warn-days");
    const expiryWarnDays = expiryRaw === null ? 7 : intOrNull(expiryRaw);
    if (expiryWarnDays === null || expiryWarnDays < 0) {
      io.errorLog("--expiry-warn-days 需要非负整数");
      return 2;
    }
    const report = runUiLint({
      rootDir,
      contractPath: path.resolve(
        rootDir,
        contract ?? path.join(designDir(runtime.configDirAbs), "ui-contract.json")
      ),
      allowlistPath: path.resolve(
        rootDir,
        allowlist ?? path.join(designDir(runtime.configDirAbs), "ui-lint-allowlist.json")
      ),
      screenMapPath: path.resolve(
        rootDir,
        screenMap ?? path.join(designDir(runtime.configDirAbs), "screen-map.json")
      ),
      ...(maxTotalBytes === null ? {} : { maxTotalBytes }),
      expiryWarnDays,
      ...(flags.bool("changed") ? { changed: true } : {}),
      ...(flags.bool("require-complete") ? { requireComplete: true } : {}),
      ...(flags.bool("fail-on-expiring") ? { failOnExpiring: true } : {}),
      ...(flags.bool("per-screen") ? { perScreen: true } : {}),
      ...(flags.bool("require-mapping") ? { requireMapping: true } : {}),
      ...(flags.bool("fail-on-stale-contract") ? { failOnStaleContract: true } : {})
    });
    if (flags.bool("json")) {
      io.log(JSON.stringify(report, null, 2));
      return report.ok ? 0 : 1;
    }
    const ruleLabel = (rule: string): string =>
      rule === "radius"
        ? "圆角"
        : rule === "color"
          ? "颜色"
          : rule === "font-size"
            ? "字号"
            : rule === "font-weight"
              ? "字重"
              : "字体族";
    const allowedText = (allowed: Array<number | string>): string => {
      const shown = allowed.slice(0, 10).join("/");
      return allowed.length > 10 ? `${shown}…（共 ${allowed.length}）` : shown;
    };
    io.log(
      `UI lint: 契约 ${report.contract.screens} 屏（未完成 ${report.contract.incomplete.length}）· 指纹 ${report.contract.fingerprintStatus} · 允许 圆角 ${report.contract.radii.join(", ") || "—"} / 颜色 ${report.contract.colors.length} / 字号 ${report.contract.fontSizes.join(", ") || "—"} / 字重 ${report.contract.fontWeights.join(", ") || "—"} / 字体族 ${report.contract.fontFamilies.length} · 扫描 ${report.scanned.files} 文件 · 命中 ${report.findings.length}（allowlist ${report.allowlisted}）· allowlist ${report.allowlist.entries} 条（即将到期 ${report.allowlist.expiring.length}）`
    );
    io.log(
      `逐屏映射: screen-map ${report.mapping.screenMapPath} · 屏 ${report.mapping.screens.mapped}/${report.mapping.screens.total} · 文件逐屏可用 ${report.mapping.files.scoped} / 显式 ${report.mapping.files.explicit} / 启发式 ${report.mapping.files.heuristic} / 全局回退 ${report.mapping.files.globalFallback}${flags.bool("per-screen") ? " · per-screen 已启用" : ""}`
    );
    for (const finding of report.findings) {
      const suffix = finding.allowlisted
        ? ` [allowlist ${finding.allowlist?.owner ?? ""}：${finding.allowlist?.reason ?? ""}]`
        : "";
      const scope =
        finding.scope === "screen"
          ? `逐屏 ${(finding.screens ?? []).join("/")}；`
          : "";
      io.log(
        `  ${finding.file}:${finding.line}:${finding.column} ${finding.stack} ${ruleLabel(finding.rule)} ${finding.value}（${scope}允许 ${allowedText(finding.allowed)}）${suffix}`
      );
      if (finding.snippet !== "") io.log(`    ${finding.snippet}`);
    }
    for (const warning of report.warnings) io.log(`警告: ${warning}`);
    if (report.ok) {
      io.log(
        report.findings.length === 0
          ? "通过：未发现未登记字面量。"
          : "通过：未登记字面量均在 allowlist 内。"
      );
      return 0;
    }
    const unregistered = report.findings.filter((finding) => !finding.allowlisted);
    if (unregistered.length > 0) {
      const counts = {
        radius: 0,
        color: 0,
        "font-size": 0,
        "font-weight": 0,
        "font-family": 0
      };
      for (const finding of unregistered) counts[finding.rule] += 1;
      io.errorLog(
        `未登记字面量 ${unregistered.length} 处（圆角 ${counts.radius} / 颜色 ${counts.color} / 字号 ${counts["font-size"]} / 字重 ${counts["font-weight"]} / 字体族 ${counts["font-family"]}）；请改用契约 token 或登记 ui-lint-allowlist.json（rule?/owner/reason/expiresAt）。`
      );
    }
    if (report.contract.incomplete.length > 0) {
      io.errorLog(
        `契约未完成 ${report.contract.incomplete.length} 屏（no-baseline/partial/unverifiable/unknown）；先补设计或契约，或去掉 --require-complete。`
      );
    }
    if (flags.bool("require-mapping")) {
      const missing = report.mapping.screens.unmapped.filter(
        (screen) => screen.status === "extracted"
      );
      if (missing.length > 0) {
        io.errorLog(
          `--require-mapping：${missing.length} 个 extracted 屏缺少高置信显式映射（${missing
            .map((screen) => screen.name || screen.id)
            .join("、")}）；请在 screen-map.json 补 code.file/component，或去掉该开关。`
        );
      }
    }
    if (
      flags.bool("fail-on-stale-contract") &&
      report.contract.fingerprintStatus !== "current"
    ) {
      io.errorLog(
        `--fail-on-stale-contract：契约指纹 ${report.contract.fingerprintStatus}（契约 ${report.contract.fingerprint?.slice(0, 12) ?? "—"}…，当前 ${report.contract.fingerprintNow?.slice(0, 12) ?? "—"}…）；请重新运行 suite ui-contract 或去掉该开关。`
      );
    }
    if (flags.bool("fail-on-expiring") && report.allowlist.expiring.length > 0) {
      io.errorLog(
        `allowlist 有 ${report.allowlist.expiring.length} 条将在 ${expiryWarnDays} 天内到期（--fail-on-expiring）；请续期或清理。`
      );
    }
    return 1;
  } catch (error) {
    io.errorLog(`UI lint 失败: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}

async function suiteReferenceCalibrate(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const manifest = flags.get("manifest");
  if (manifest === null) {
    io.errorLog("L2 参考图校准需要 --manifest <json>");
    return 2;
  }
  const out = flags.get("out");
  const report = await runReferenceCalibration({
    manifestPath: path.resolve(runtime.project.rootDir, manifest),
    rootPath: runtime.project.rootDir,
    outputDir: out
      ? path.resolve(runtime.project.rootDir, out)
      : path.join(designDir(runtime.configDirAbs), "reports"),
    save: !flags.bool("no-save"),
    strict: flags.bool("strict")
  });
  const exitCode = report.ok ? 0 : report.checked === 0 ? 2 : 1;
  if (flags.bool("json")) {
    io.log(JSON.stringify(report, null, 2));
    return exitCode;
  }
  const metric = (entry: {
    pixelThreshold: number;
    minAreaRatio: number;
    systemBandRatio: number;
    caught: number;
    missed: number;
    clean: number;
    falseAlarm: number;
    balancedAccuracy: number;
  }): string =>
    `pixel=${entry.pixelThreshold} area=${entry.minAreaRatio} band=${entry.systemBandRatio} · caught=${entry.caught} missed=${entry.missed} clean=${entry.clean} falseAlarm=${entry.falseAlarm} · balanced=${entry.balancedAccuracy.toFixed(3)}`;
  io.log(
    `L2 参考图校准: 共 ${report.total} 对 · 可读 ${report.checked} · 跳过 ${report.skipped} · passed ${report.expected.passed} / failed ${report.expected.failed}`
  );
  if (report.current !== null) io.log(`  当前: ${metric(report.current)}`);
  if (report.best !== null) {
    io.log(`  推荐: ${metric(report.best)}`);
    for (const [key, value] of Object.entries(report.recommendedEnv ?? {})) {
      io.log(`  ${key}=${value}`);
    }
  } else {
    io.errorLog("没有推荐阈值：样本需同时包含 expected=passed 与 expected=failed");
  }
  for (const error of report.errors) io.errorLog(`错误: ${error}`);
  if (report.saved) io.log(`报告: ${report.saved}`);
  return exitCode;
}

async function suiteTextWeightCalibrate(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const manifest = flags.get("manifest");
  if (manifest === null) {
    io.errorLog("字重校准需要 --manifest <json>");
    return 2;
  }
  const out = flags.get("out");
  const report = await runTextWeightCalibration({
    manifestPath: path.resolve(runtime.project.rootDir, manifest),
    outputDir: out
      ? path.resolve(runtime.project.rootDir, out)
      : path.join(designDir(runtime.configDirAbs), "reports"),
    save: !flags.bool("no-save"),
    strict: flags.bool("strict")
  });
  if (flags.bool("json")) {
    io.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : report.total === 0 ? 2 : 1;
  }
  io.log(
    `字重校准: 共 ${report.total} 对 · labeled ${report.labeled} · checked ${report.checked} · unverified ${report.unverified} · 高置信误报 ${report.highConfidenceMismatches.length}（false-heavier ${report.highConfidenceFalseHeavier}）· labeled 不一致 ${report.labeledMismatches}`
  );
  for (const [expected, counts] of Object.entries(report.confusion)) {
    io.log(
      `  expected ${expected}: lighter ${counts.lighter ?? 0} / similar ${counts.similar ?? 0} / heavier ${counts.heavier ?? 0} / unverified ${counts.unverified ?? 0}`
    );
  }
  for (const stats of report.deltaStats) {
    io.log(
      `  delta ${stats.expected}: n=${stats.count} mean=${stats.mean} sd=${stats.stddev} min=${stats.min} max=${stats.max}`
    );
  }
  if (report.thresholdHint.separated !== null) {
    io.log(
      `  阈值建议: min(heavier)=${report.thresholdHint.minHeavierDelta ?? "—"} · max(non-heavier)=${report.thresholdHint.maxNonHeavierDelta ?? "—"} · separated=${report.thresholdHint.separated}${report.thresholdHint.suggestedHeavierDelta !== null ? ` · suggested=${report.thresholdHint.suggestedHeavierDelta}` : ""}`
    );
  }
  for (const mismatch of report.highConfidenceMismatches) {
    io.errorLog(
      `高置信不一致: ${mismatch.name} expected=${mismatch.expected} actual=${mismatch.actual} delta=${mismatch.delta ?? "—"} conf=${mismatch.confidence}`
    );
  }
  for (const error of report.errors) io.errorLog(`错误: ${error}`);
  if (report.saved) io.log(`报告: ${report.saved}`);
  return report.ok ? 0 : report.total === 0 ? 2 : 1;
}


async function suiteExecutionParity(
  runtime: Runtime,
  taskId: string,
  io: { log: (line: string) => void; errorLog: (line: string) => void },
  options: {
    json: boolean;
    failOnNotComparable: boolean;
    failOnDiff: boolean;
    failOnDialogDiff: boolean;
    requireDialogEvidence: boolean;
  }
): Promise<number> {
  const task = await runtime.store.getRegressionTask(runtime.project.rootDir, taskId).catch(() => null);
  if (task === null) {
    io.errorLog(`未知回归任务：${taskId}`);
    return 2;
  }
  const runs = await runtime.store
    .listSuiteRuns(runtime.project.rootDir, { taskId, limit: 200 })
    .catch(() => []);
  if (runs.length === 0) {
    io.errorLog(`任务 ${taskId} 没有已登记批次`);
    return 2;
  }
  const { cases: results, systemDialog } = evaluateTaskExecutionParity(
    runtime,
    taskId,
    runs
  );
  const comparable = results.filter((entry) => entry.comparable).length;
  const notComparable = results.length - comparable;
  const differing = results.filter(
    (entry) =>
      entry.comparable &&
      entry.platforms.ios !== undefined &&
      entry.platforms.android !== undefined &&
      entry.platforms.ios.status !== entry.platforms.android.status
  ).length;
  const dialogMismatch = systemDialog.reasons.some(
    (reason) => reason === "dialog-content-mismatch" || reason === "dialog-presence-mismatch"
  );
  const dialogEvidenceMissing = systemDialog.reasons.some(
    (reason) => reason === "no-dialog-evidence" || reason.startsWith("missing-dialog")
  );
  const failed =
    (options.failOnNotComparable && notComparable > 0) ||
    (options.failOnDiff && differing > 0) ||
    (options.failOnDialogDiff && dialogMismatch) ||
    (options.requireDialogEvidence && dialogEvidenceMissing);
  if (options.json) {
    io.log(
      JSON.stringify(
        { taskId, comparable, notComparable, differing, systemDialog, failed, cases: results },
        null,
        2
      )
    );
    return failed ? 1 : 0;
  }
  io.log(`执行一致性: 用例 ${results.length} · comparable ${comparable} · not-comparable ${notComparable} · 结果不同 ${differing}`);
  const dialogSummary = systemDialog.comparable
    ? "一致"
    : systemDialog.reasons.some(
          (reason) => reason === "no-dialog-evidence" || reason.startsWith("missing-dialog")
        )
      ? `未捕获/缺端（${systemDialog.reasons.join(",")}），不判定一致`
      : `不一致（${systemDialog.reasons.join(",")}）`;
  io.log(`弹窗一致性: ${dialogSummary}`);
  for (const entry of results) {
    const platforms = ["ios", "android"]
      .filter((platform) => entry.platforms[platform as "ios" | "android"] !== undefined)
      .map((platform) => `${platform}:${entry.platforms[platform as "ios" | "android"]!.status}`)
      .join(" / ");
    const caveat =
      entry.limitations.length > 0 ? ` · 受限：${entry.limitations.join(",")}` : "";
    io.log(`  ${entry.caseId} · ${platforms || "无平台"} · ${entry.comparable ? "comparable" : "not-comparable"}${caveat}${entry.reasons.length > 0 ? ` · ${entry.reasons.join(",")}` : ""}`);
  }
  return failed ? 1 : 0;
}

async function suiteParity(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  const taskId = flags.get("task");
  if (taskId !== null) {
    return await suiteExecutionParity(runtime, taskId, io, {
      json: flags.bool("json"),
      failOnNotComparable: flags.bool("fail-on-not-comparable"),
      failOnDiff: flags.bool("fail-on-diff"),
      failOnDialogDiff: flags.bool("fail-on-dialog-diff"),
      requireDialogEvidence: flags.bool("require-dialog-evidence")
    });
  }
  const a = flags.get("a");
  const b = flags.get("b");
  if (a === null || b === null) {
    io.errorLog("parity 需要 --a <tests.json> 与 --b <tests.json>");
    return 2;
  }
  try {
    const report = compareParityDocs(
      readParityDoc(path.resolve(runtime.project.rootDir, a)),
      readParityDoc(path.resolve(runtime.project.rootDir, b))
    );
    if (flags.bool("json")) {
      io.log(JSON.stringify(report, null, 2));
      return report.ok ? 0 : 1;
    }
    io.log(
      `Parity: A ${report.a.cases} 条 · B ${report.b.cases} 条 · 差异 ${report.diffs.length}`
    );
    for (const diff of report.diffs) {
      if (diff.kind === "field") {
        io.log(`  [${diff.field}] ${diff.message}`);
        io.log(`    A=${JSON.stringify(diff.a)}`);
        io.log(`    B=${JSON.stringify(diff.b)}`);
      } else {
        io.log(`  [${diff.kind}] ${diff.message}`);
      }
    }
    for (const warning of report.warnings) io.log(`警告: ${warning}`);
    return report.ok ? 0 : 1;
  } catch (error) {
    io.errorLog(`parity 失败: ${errorMessage(error)}`);
    return 2;
  }
}

/** 回填扫描（只读产物 → 幂等重建登记）：PG 守卫 + 下界 + 报告输出。 */
async function suiteBackfill(
  runtime: Runtime,
  flags: ParsedFlags,
  io: { log: (line: string) => void; errorLog: (line: string) => void }
): Promise<number> {
  if (runtime.store.kind === "memory") {
    io.errorLog("backfill 需要持久台账（当前为会话内存）；请配置 MOBILE_TESTING_DATABASE_URL 或使用项目文件台账");
    return 2;
  }
  const sinceRaw = flags.get("since");
  if (sinceRaw !== null && Number.isNaN(Date.parse(sinceRaw))) {
    io.errorLog("--since 非法（须为可解析的 ISO 时间）");
    return 2;
  }
  try {
    const report = await runBackfill(runtime, {
      dryRun: flags.bool("dry-run"),
      since: sinceRaw ?? undefined
    });
    if (flags.bool("json")) {
      io.log(JSON.stringify(report, null, 2));
      return 0;
    }
    io.log(
      `回填: 扫描 runs ${report.scanned.runs} · caseSets ${report.scanned.caseSets} · ` +
        `登记 runs ${report.registered.runs} · caseSets ${report.registered.caseSets} · ` +
        `skipped ${report.skipped} · invalid ${report.invalid} · beforeSince ${report.beforeSince}`
    );
    if (report.dryRun) {
      io.log(
        `将登记: runs ${report.wouldRegister.runs} · caseSets ${report.wouldRegister.caseSets}（dry-run 未写库）`
      );
    }
    for (const warning of report.warnings) io.log(`警告: ${warning}`);
    return 0;
  } catch (error) {
    io.errorLog(`backfill 失败: ${errorMessage(error)}`);
    return 1;
  }
}

export async function runSuiteCommand(argv: string[], deps: SuiteCliDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const errorLog = deps.errorLog ?? ((line: string) => console.error(line));
  const flags = parseFlags(argv);
  if (argv.includes("-h") || argv.includes("--help")) {
    printSuiteUsage(log);
    return 0;
  }
  const sub = flags.positional[0];
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    printSuiteUsage(log);
    return sub ? 0 : 2;
  }
  if (
    !["run", "check", "calibrate", "loop", "flake", "retention", "evidence", "api-errors", "baseline", "report", "feedback", "reconcile", "task", "queue", "runner", "schedule", "backfill", "ui-contract", "ui-semantics", "ui-parity", "ui-lint", "parity", "text-weight-calibrate", "reference-calibrate", "field-map"].includes(sub)
  ) {
    errorLog(`未知 suite 子命令 "${sub}"`);
    printSuiteUsage(log);
    return 2;
  }

  const baseEnv = deps.env ?? process.env;
  const runtimeEnv =
    sub === "runner"
      ? {
          ...baseEnv,
          AOS_RUNNER_INSTANCE_ID:
            (baseEnv.AOS_RUNNER_INSTANCE_ID ?? "").trim() || randomUUID()
        }
      : baseEnv;
  const projectDirArg = flags.get("project");
  let projectDotenv: Record<string, string> = {};
  if (projectDirArg !== null) {
    try {
      projectDotenv = loadProject({
        env: { ...runtimeEnv, AOS_PROJECT_DIR: projectDirArg, AOS_CONFIG: "" }
      }).dotenvValues;
    } catch {
      /* buildRuntime later surfaces config errors with context */
    }
  }
  const controlUrl = (
    runtimeEnv.MOBILE_TESTING_RUNNER_CONTROL_URL ??
    projectDotenv.MOBILE_TESTING_RUNNER_CONTROL_URL ??
    runtimeEnv.AOS_RUNNER_CONTROL_URL ??
    projectDotenv.AOS_RUNNER_CONTROL_URL ??
    ""
  ).trim();
  const buildRuntime =
    deps.buildRuntime ??
    (controlUrl === ""
      ? defaultBuildRuntime
      : (projectDir: string | null) =>
          buildRemoteSuiteRuntime(projectDir, runtimeEnv));
  if (sub === "queue" && flags.has("host")) {
    const hostReference = flags.get("host");
    if (hostReference === null || hostReference.trim() === "") {
      errorLog("--host 需要主机 id 或 hostname（用 host list 查看已登记主机）");
      return 2;
    }
    return await suiteQueueOnCenterHost(
      hostReference,
      flags,
      { log, errorLog },
      deps.center ?? {},
      deps.env ?? process.env
    );
  }
  if (sub === "task" && flags.has("host")) {
    const hostReference = flags.get("host");
    if (hostReference === null || hostReference.trim() === "") {
      errorLog("--host 需要主机 id 或 hostname（用 host list 查看已登记主机）");
      return 2;
    }
    return await suiteTaskOnCenterHost(
      hostReference,
      flags,
      { log, errorLog },
      deps.center ?? {},
      deps.env ?? process.env
    );
  }
  let built: Awaited<ReturnType<typeof defaultBuildRuntime>> | null = null;
  try {
    built = await buildRuntime(flags.get("project"));
    if (sub === "run") {
      return await suiteRun(
        built.runtime,
        flags,
        {
          log,
          errorLog,
          env: deps.env ?? process.env,
          runnerName: deps.runnerName ?? null,
          shouldAbort: deps.shouldAbort,
          leasesHeld: deps.leasesHeld === true,
          leaseTimers: deps.leaseTimers,
          iosAppVersionReader: deps.iosAppVersionReader,
          androidSystemDialogReader: deps.androidSystemDialogReader,
          iosSystemDialogReader: deps.iosSystemDialogReader
        },
        deps.logcatCollector,
        deps.iosLogCollector
      );
    }
    if (sub === "check") return await suiteCheck(built.runtime, flags, { log, errorLog });
    if (sub === "calibrate") {
      return await suiteCalibrate(built.runtime, flags, { log, errorLog }, { xcresultReader: deps.xcresultReader });
    }
    if (sub === "loop") {
      return await suiteLoop(built.runtime, flags, { log, errorLog, env: deps.env ?? process.env, runnerName: deps.runnerName ?? null }, {
        logcatCollector: deps.logcatCollector,
        iosLogCollector: deps.iosLogCollector
      });
    }
    if (sub === "flake") {
      return await suiteFlake(built.runtime, flags, { log, errorLog }, {
        logcatCollector: deps.logcatCollector,
        iosLogCollector: deps.iosLogCollector
      });
    }
    if (sub === "retention") return await suiteRetention(built.runtime, flags, { log, errorLog });
    if (sub === "evidence") return await suiteEvidence(built.runtime, flags, { log, errorLog });
    if (sub === "api-errors") {
      return await suiteApiErrors(
        built.runtime,
        flags,
        { log, errorLog },
        deps.logcatCollector,
        deps.iosLogCollector
      );
    }
    if (sub === "baseline") return await suiteBaseline(built.runtime, flags, { log, errorLog });
    if (sub === "report") return await suiteReport(built.runtime, flags, { log, errorLog });
    if (sub === "reconcile") return await suiteReconcile(built.runtime, flags, { log, errorLog });
    if (sub === "task") return await suiteTask(built.runtime, flags, { log, errorLog }, deps.env ?? process.env);
    if (sub === "field-map") return await suiteFieldMap(built.runtime, flags, { log, errorLog });
    if (sub === "queue") {
      return await suiteQueue(built.runtime, flags, { log, errorLog }, deps.env ?? process.env);
    }
    if (sub === "schedule") return await suiteSchedule(built.runtime, flags, { log, errorLog });
    if (sub === "backfill") return await suiteBackfill(built.runtime, flags, { log, errorLog });
    if (sub === "ui-contract") return await suiteUiContract(built.runtime, flags, { log, errorLog });
    if (sub === "ui-semantics") return await suiteUiSemantics(built.runtime, flags, { log, errorLog });
    if (sub === "ui-parity") return await suiteUiParity(built.runtime, flags, { log, errorLog });
    if (sub === "ui-lint") return await suiteUiLint(built.runtime, flags, { log, errorLog });
    if (sub === "text-weight-calibrate") {
      return await suiteTextWeightCalibrate(built.runtime, flags, { log, errorLog });
    }
    if (sub === "reference-calibrate") {
      return await suiteReferenceCalibrate(built.runtime, flags, { log, errorLog });
    }
    if (sub === "parity") return await suiteParity(built.runtime, flags, { log, errorLog });
    if (sub === "runner") {
      return await suiteRunnerCommand(
        built.runtime,
        flags,
        { log, errorLog, env: runtimeEnv },
        deps,
        buildRuntime
      );
    }
    return await suiteFeedback(built.runtime, flags, { log, errorLog });
  } catch (error) {
    if (isMigrationIncompleteError(error)) {
      errorLog(errorMessage(error));
      return 2;
    }
    errorLog(`suite ${sub} 失败: ${errorMessage(error)}`);
    return 1;
  } finally {
    if (built) await built.dispose();
  }
}
