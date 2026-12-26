import type { TaskExecutionPlan } from "../figma/task-execution-plan.js";
import type { JourneyPlan } from "../figma/journey.js";
import type { RunFirstCause } from "../figma/first-cause.js";
import type { StoredSystemDialog } from "../figma/system-dialog-store.js";
import type { DataLeaseRecord, DataResource, DataRiskLevel } from "../figma/data-lease.js";
import type { ResetPolicy } from "../device/reset-policy.js";

export interface ProjectRecord {
  id: string;
  hostId: string | null;
  rootPath: string;
  name: string;
  figmaToken: string | null;
  createdAt: string;
  lastSeenAt: string;
}

export type WebProjectStatus = "active" | "archived";

export interface WebProjectRecord {
  id: string;
  projectId: string | null;
  rootPath: string;
  name: string;
  normalizedName: string;
  platforms: string[];
  appPackage: string | null;
  customerName: string | null;
  owner: string | null;
  status: WebProjectStatus;
  createdAt: string;
}

export type WebAssetKind = "excel" | "materials" | "package" | "reference" | "scripts";

/** 内容寻址的项目资产（原件不改；同内容复用文件，每次上传登记新的 version 行）。 */
export interface WebAssetRecord {
  id: string;
  projectId: string | null;
  rootPath: string;
  kind: WebAssetKind;
  version: number;
  filename: string;
  sha256: string;
  size: number;
  storagePath: string;
  uploadedBy: string | null;
  createdAt: string;
  /** 归档时间；归档资产默认不出现在列表/选择器，但历史引用仍可读取。 */
  archivedAt?: string | null;
  metadata: Record<string, unknown>;
}

export interface CreateWebAssetInput {
  rootPath: string;
  kind: WebAssetKind;
  filename: string;
  sha256: string;
  size: number;
  storagePath: string;
  uploadedBy?: string | null;
  projectId?: string | null;
  metadata?: Record<string, unknown>;
  /** 生成物幂等键（如脚本集 sha256）；缺省为普通上传，允许重复版本。 */
  dedupeKey?: string | null;
  /** 历史台账回流时保留原 id；缺省生成新 UUID。 */
  id?: string | null;
  /** 历史台账回流时保留原创建时间；缺省取当前时间。 */
  createdAt?: string | null;
}

/** Excel 列映射（原件级）：`columnMap` 是规范字段 → 表头文本；同键以最新保存为准。 */
export interface ExcelMappingRecord {
  id: string;
  rootPath: string;
  assetId: string;
  sheetName: string;
  headerFingerprint: string;
  columnMap: Record<string, string>;
  createdBy: string | null;
  createdAt: string;
}

export interface SaveExcelMappingInput {
  rootPath: string;
  assetId: string;
  sheetName: string;
  headerFingerprint: string;
  columnMap: Record<string, string>;
  createdBy?: string | null;
}

/**
 * 两阶段写回日志状态：`pending`＝已声明要写该格（写盘前），`confirmed`＝已确认落盘。
 * 只有 confirmed 行参与「系统格归属」判定；pending 行由 `recoverPendingWriteback` 在写回前收尾。
 */
export type ExcelWritebackStatus = "pending" | "confirmed";

/**
 * Excel 写回日志（只追加）：每次系统写入单元格一条；读取时按 `(rootPath, assetId, cellRef)`
 * 取最后一条 confirmed 行，用于区分「系统格」（可刷新）与「人工格」（永不覆盖）。
 */
export interface ExcelWritebackRecord {
  id: string;
  projectId: string | null;
  rootPath: string;
  assetId: string;
  sheetName: string;
  jobId: string | null;
  caseId: string;
  columnKey: string;
  /** 建议带工作表名（`用例!F2`）：同一资产多表时避免地址碰撞。 */
  cellRef: string;
  value: string;
  actor: string | null;
  writtenAt: string;
  status: ExcelWritebackStatus;
}

export interface RecordExcelWritebackInput {
  rootPath: string;
  assetId: string;
  sheetName: string;
  jobId?: string | null;
  caseId: string;
  columnKey: string;
  cellRef: string;
  value: string;
  actor?: string | null;
  /** 显式写入时间（测试/导入）；缺省＝当前时间。 */
  writtenAt?: string;
  /** 缺省 `confirmed`（旧调用语义）；两阶段写回传 `pending` 后再 confirm。 */
  status?: ExcelWritebackStatus;
}

/** 未绑定 host 的 store 按 root_path 查询命中多行（跨主机同路径）时的歧义错误。 */
export class AmbiguousProjectError extends Error {
  readonly rootPath: string;
  readonly candidates: ProjectRecord[];
  constructor(rootPath: string, candidates: ProjectRecord[]) {
    super(`项目路径跨主机重复：${rootPath}（${candidates.length} 行）`);
    this.name = "AmbiguousProjectError";
    this.rootPath = rootPath;
    this.candidates = candidates;
  }
}

export type LlmPoolStatus = "active" | "disabled" | "invalid" | "pending_token";
export type LlmPoolMode = "pinned" | "auto";
export type LlmBudgetPeriod = "daily" | "monthly" | "total" | "none";
export type LlmUsageSource = "provider" | "estimated" | "partial";
export type LlmUsageOrigin = "center_proxy" | "local_chat" | "web_job" | "imported";
export type LlmUsageStatus = "ok" | "http_error" | "usage_unavailable" | "settled_estimated";

export interface LlmPoolTokenRecord {
  id: string;
  name: string;
  provider: string;
  baseUrl: string;
  apiKey: string | null;
  keyEnv: string | null;
  modelAllowlist: string[];
  status: LlmPoolStatus;
  priority: number;
  budgetPeriod: LlmBudgetPeriod;
  budgetLimitMicros: number | null;
  budgetLimitTokens: number | null;
  currency: string;
  maxConcurrency: number;
  supportsStreamUsage: boolean;
  lastValidatedAt: string | null;
  lastError: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LlmPriceRecord {
  id: string;
  version: number;
  provider: string;
  model: string;
  currency: string;
  fxRateToBase: number;
  inputMicrosPerMtok: number;
  outputMicrosPerMtok: number;
  cacheReadMicrosPerMtok: number | null;
  cacheWriteMicrosPerMtok: number | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  createdBy: string | null;
  note: string | null;
  createdAt: string;
}

export interface LlmUsageRecord {
  id: string;
  at: string;
  projectId: string | null;
  projectRoot: string | null;
  hostId: string | null;
  sessionId: string | null;
  taskId: string | null;
  traceId: string | null;
  poolTokenId: string | null;
  provider: string;
  model: string;
  baseInputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
  usageSource: LlmUsageSource;
  estimatedTokens: number | null;
  reservedMicros: number | null;
  reservationId: string | null;
  settledAt: string | null;
  costMicros: number | null;
  currency: string | null;
  costMicrosBase: number | null;
  baseCurrency: string;
  fxRateToBase: number | null;
  priceBookId: string | null;
  priceVersion: number | null;
  source: LlmUsageOrigin;
  requestId: string | null;
  status: LlmUsageStatus;
  errorClass: string | null;
}

export interface LlmReservationRecord {
  id: string;
  poolTokenId: string;
  periodKey: string;
  projectId: string | null;
  projectRoot: string;
  provider: string;
  model: string;
  source: LlmUsageOrigin;
  estimatedPromptTokens: number;
  estimatedOutputTokens: number;
  estimatedTokens: number;
  reservedMicros: number;
  status: "active" | "settled" | "released";
  createdAt: string;
  expiresAt: string;
  settledAt: string | null;
  hostId: string | null;
  sessionId: string | null;
  taskId: string | null;
  traceId: string | null;
  requestId: string | null;
}

export interface LlmBudgetSnapshot {
  poolTokenId: string;
  period: LlmBudgetPeriod;
  periodKey: string;
  usedTokens: number;
  usedMicros: number;
  reservedTokens: number;
  reservedMicros: number;
  limitTokens: number | null;
  limitMicros: number | null;
  activeReservations: number;
  maxConcurrency: number;
  remainingTokens: number | null;
  remainingMicros: number | null;
}

export type ReserveLlmBudgetResult =
  | { ok: true; reservation: LlmReservationRecord }
  | {
      ok: false;
      reason: "token-not-found" | "token-inactive" | "budget-exhausted" | "concurrency-limit";
      snapshot: LlmBudgetSnapshot | null;
    };

export interface NormalizedUsage {
  baseInputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface UpsertLlmPoolTokenInput {
  id?: string;
  name: string;
  provider: string;
  baseUrl: string;
  /** Undefined keeps the stored key; null clears it. */
  apiKey?: string | null;
  keyEnv?: string | null;
  modelAllowlist?: string[];
  status?: LlmPoolStatus;
  priority?: number;
  budgetPeriod?: LlmBudgetPeriod;
  budgetLimitMicros?: number | null;
  budgetLimitTokens?: number | null;
  currency?: string;
  maxConcurrency?: number;
  supportsStreamUsage?: boolean;
  lastValidatedAt?: string | null;
  lastError?: string | null;
  createdBy?: string | null;
  at?: string;
}

export interface UpsertLlmPriceInput {
  id?: string;
  provider: string;
  model: string;
  currency: string;
  fxRateToBase?: number;
  inputMicrosPerMtok: number;
  outputMicrosPerMtok: number;
  cacheReadMicrosPerMtok?: number | null;
  cacheWriteMicrosPerMtok?: number | null;
  effectiveFrom: string;
  effectiveTo?: string | null;
  createdBy?: string | null;
  note?: string | null;
}

export interface ReserveLlmBudgetInput {
  poolTokenId: string;
  projectRoot: string;
  projectId?: string | null;
  provider: string;
  model: string;
  source: LlmUsageOrigin;
  estimatedPromptTokens: number;
  estimatedOutputTokens: number;
  estimatedMicros: number;
  at?: string;
  ttlMs?: number;
  hostId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  traceId?: string | null;
  requestId?: string | null;
}

export interface SettleLlmReservationInput {
  reservationId: string;
  usage: NormalizedUsage;
  usageSource: LlmUsageSource;
  costMicros: number | null;
  currency: string | null;
  costMicrosBase: number | null;
  baseCurrency: string;
  fxRateToBase: number | null;
  priceBookId: string | null;
  priceVersion: number | null;
  status: LlmUsageStatus;
  errorClass?: string | null;
  at?: string;
}

export interface RecordLlmUsageInput {
  projectRoot: string | null;
  projectId?: string | null;
  hostId?: string | null;
  sessionId?: string | null;
  taskId?: string | null;
  traceId?: string | null;
  poolTokenId: string | null;
  provider: string;
  model: string;
  usage: NormalizedUsage;
  usageSource: LlmUsageSource;
  estimatedTokens?: number | null;
  reservedMicros?: number | null;
  reservationId?: string | null;
  settledAt?: string | null;
  costMicros: number | null;
  currency: string | null;
  costMicrosBase: number | null;
  baseCurrency: string;
  fxRateToBase: number | null;
  priceBookId: string | null;
  priceVersion: number | null;
  source: LlmUsageOrigin;
  requestId?: string | null;
  status: LlmUsageStatus;
  errorClass?: string | null;
  at?: string;
}

export interface LlmUsageQuery {
  projectRoot?: string;
  poolTokenId?: string;
  provider?: string;
  model?: string;
  since?: string;
  until?: string;
  /** Default 5000, max 50000. */
  limit?: number;
  bucket?: "hour" | "day" | "month";
  groupBy?: "project" | "model" | "token" | "none";
}

export interface ProjectLlmRecord {
  id: string;
  projectId: string;
  name: string;
  provider: string;
  baseUrl: string | null;
  model: string;
  apiKey: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  poolTokenId: string | null;
  poolMode: LlmPoolMode;
  poolModel: string | null;
}

export interface TaskStatRecord {
  id: string;
  projectId: string | null;
  traceId: string;
  caseId: string | null;
  model: string | null;
  profile: string | null;
  status: string;
  taskDesc: string | null;
  submittedAt: string;
  finishedAt: string | null;
}

export type UsageEventFamily =
  | "native"
  | "figma"
  | "pen"
  | "jira"
  | "mobile"
  | "workflow"
  | "unknown";

export type UsageErrorClass =
  | "validation"
  | "figma"
  | "artemis"
  | "timeout"
  | "internal"
  | "unknown";

export interface UsageSignal {
  code: string;
  field?: string;
}

export interface UsageEventRecord {
  id: string;
  projectId: string | null;
  at: string;
  tool: string;
  family: UsageEventFamily;
  ok: boolean;
  durationMs: number;
  errorClass: UsageErrorClass | null;
  errorSummary: string | null;
  signals: UsageSignal[];
  argKeys: string[];
  traceId: string | null;
  hostId: string | null;
  sessionId: string | null;
}

export interface RecordUsageEventInput {
  tool: string;
  family: UsageEventFamily;
  ok: boolean;
  durationMs: number;
  errorClass?: UsageErrorClass | null;
  errorSummary?: string | null;
  signals?: UsageSignal[];
  argKeys?: string[];
  traceId?: string | null;
  hostId?: string | null;
  sessionId?: string | null;
  at?: string;
}

export interface UsageEventQuery {
  tool?: string;
  status?: "ok" | "error";
  since?: string;
  until?: string;
  limit?: number;
}

export interface LegacyLedgerImportCounts {
  found: number;
  existing: number;
  inserted: number;
}

export interface LegacyLedgerImportResult {
  usage: LegacyLedgerImportCounts;
  regressionTasks: LegacyLedgerImportCounts;
  tasks: LegacyLedgerImportCounts;
  auditEvents: LegacyLedgerImportCounts;
  projectEvents: LegacyLedgerImportCounts;
  webProjects: LegacyLedgerImportCounts;
  hosts: LegacyLedgerImportCounts;
  hostAddresses: LegacyLedgerImportCounts;
  hostSessions: LegacyLedgerImportCounts;
  deviceLeases: LegacyLedgerImportCounts;
  excelMappings: LegacyLedgerImportCounts;
  excelWritebacks: LegacyLedgerImportCounts;
  llms: LegacyLedgerImportCounts;
}

/** 历史文件台账回流输入；除 usage/regressionTasks 外均为可选，旧调用方不受影响。 */
export interface LegacyLedgerImportInput {
  usage: UsageEventRecord[];
  regressionTasks: RegressionTaskRecord[];
  tasks?: TaskStatRecord[];
  auditEvents?: AuditEventRecord[];
  projectEvents?: ProjectEventRecord[];
  webProjects?: WebProjectRecord[];
  hosts?: HostRecord[];
  hostAddresses?: HostAddressRecord[];
  hostSessions?: HostSessionRecord[];
  deviceLeases?: DeviceLeaseRecord[];
  excelMappings?: ExcelMappingRecord[];
  excelWritebacks?: ExcelWritebackRecord[];
  llms?: ProjectLlmRecord[];
}

export interface LlmBudgetCounterRecord {
  poolTokenId: string;
  periodKey: string;
  usedTokens: number;
  usedMicros: number;
  reservedTokens: number;
  reservedMicros: number;
  activeReservations: number;
  updatedAt: string;
}

/** 服务级 LLM 池（llm-pool.json + llm-usage.jsonl）回流输入。 */
export interface LegacyLlmPoolImportInput {
  tokens: LlmPoolTokenRecord[];
  prices: LlmPriceRecord[];
  usage: LlmUsageRecord[];
  counters: LlmBudgetCounterRecord[];
  reservations: LlmReservationRecord[];
}

export interface LegacyLlmPoolImportResult {
  tokens: LegacyLedgerImportCounts;
  prices: LegacyLedgerImportCounts;
  usage: LegacyLedgerImportCounts;
  counters: LegacyLedgerImportCounts;
  reservations: LegacyLedgerImportCounts;
}

export interface UsagePrunePolicy {
  retentionDays?: number;
  maxEvents?: number;
}

export interface ProjectEventInput {
  eventId: string;
  type: string;
  source?: string;
  at?: string;
  runId?: string | null;
  caseId?: string | null;
  step?: number | null;
  status?: string | null;
  payload?: unknown;
}

export interface ProjectEventRecord {
  seq: number;
  id: string;
  projectId: string;
  hostId: string | null;
  eventId: string;
  type: string;
  source: string;
  runId: string | null;
  caseId: string | null;
  step: number | null;
  status: string | null;
  at: string;
  receivedAt: string;
  payload: unknown;
  payloadSha256: string;
  payloadBytes: number;
  consumedAt: string | null;
}

export interface RecordProjectEventResult {
  record: ProjectEventRecord;
  duplicate: boolean;
  payloadMismatch: boolean;
}

export interface ProjectEventQuery {
  runId?: string;
  caseId?: string;
  type?: string;
  status?: string;
  since?: string;
  /** 无丢失游标：只返回 seq 严格大于该值的事件（P1）。 */
  afterSeq?: number;
  /** P1 消费态过滤：true=已消费，false=未消费。 */
  consumed?: boolean;
  order?: "asc" | "desc";
  limit?: number;
  includePayload?: boolean;
}

export interface AuditEventInput {
  domain: string;
  action: string;
  result: "ok" | "skipped" | "failed";
  /** 已由调用方脱敏；超 300 字符截断。 */
  summary: string;
  refs?: Record<string, string | undefined>;
  /** 操作人（面板固定 `panel`；CLI/MCP 取 `AOS_ACTOR` 或系统用户名）。 */
  actor?: string | null;
  /** 操作发起宿主；本机未绑定主机时为 null。 */
  actorHostId?: string | null;
  /** 调用通道：`panel` / `cli` / `mcp` / `runner`。 */
  channel?: string | null;
  /** 显式时间（测试/导入）；缺省＝当前时间。 */
  at?: string;
}

export interface AuditEventRecord extends AuditEventInput {
  id: string;
  rootPath: string;
  at: string;
  refs: Record<string, string | undefined>;
}

export interface AuditQuery {
  domain?: string;
  result?: AuditEventInput["result"];
  since?: string;
  /** 关键词：action/actor/error/refs 任一包含。 */
  q?: string;
  limit?: number;
  /** 分页偏移（配合 limit；审计页翻页用）。 */
  offset?: number;
}

export interface ModelCacheRecord {
  id: string;
  projectId: string;
  cacheKey: string;
  baseUrl: string;
  models: string[];
  fetchedAt: string | null;
  lastError: string | null;
  updatedAt: string;
}

export interface PutModelCacheInput {
  cacheKey: string;
  baseUrl: string;
  /** Undefined keeps the stored list untouched (used for error-only updates). */
  models?: string[];
  fetchedAt?: string | null;
  lastError?: string | null;
}

export interface UpsertLlmInput {
  name: string;
  provider?: string;
  baseUrl?: string | null;
  model: string;
  apiKey?: string | null;
  makeActive?: boolean;
  poolTokenId?: string | null;
  poolMode?: LlmPoolMode;
  poolModel?: string | null;
}

export interface RecordTaskInput {
  rootPath: string;
  traceId: string;
  model?: string | null;
  profile?: string | null;
  status: string;
  taskDesc?: string | null;
  caseId?: string | null;
  finishedAt?: string | null;
}

export interface CaseSetFeatureRecord {
  key: string;
  name: string;
  caseCount: number;
  screens: string[];
  jsonPath: string;
  mdPath: string;
  xlsxPath: string;
}

export interface CaseSetRecord {
  id: string;
  projectId: string | null;
  createdAt: string;
  source: string;
  designName: string | null;
  fingerprint: string | null;
  basename: string;
  features: CaseSetFeatureRecord[];
}

export interface RecordCaseSetInput {
  rootPath: string;
  source: string;
  designName?: string | null;
  fingerprint?: string | null;
  basename: string;
  createdAt?: string;
  features: CaseSetFeatureRecord[];
}

export interface RegressionTaskRef {
  caseSetId: string;
  featureKey: string;
}

export type CancelSource = "panel" | "local-cli" | "local-mcp" | "runner" | "admin";

export type RegressionTaskStatus =
  | "pending"
  | "claimed"
  | "running"
  | "stopping"
  | "stopped"
  | "cancelled"
  | "completed"
  | "partial"
  | "failed";

export interface TaskEvidenceUpload {
  rootPath: string;
  taskId: string;
  caseId: string;
  traceId: string;
  files: Array<{ name: string; contentBase64: string }>;
}

export interface TaskProgress {
  seq: number;
  phase:
    | "preflight"
    | "app_started"
    | "observing"
    | "thinking"
    | "acting"
    | "case_finished"
    | "done"
    | "failed"
    | "stalled";
  percent: number;
  caseId?: string | null;
  traceId?: string | null;
  message?: string | null;
  errorCode?: string | null;
  at: string;
}

export type AppInstallMode = "asset" | "installed";
export type AppVersionCheck = "skipped" | "matched" | "mismatched" | "unavailable";

export interface RegressionTaskRecord {
  id: string;
  projectId: string | null;
  createdAt: string;
  createdBy: string | null;
  refs: RegressionTaskRef[];
  platforms: string[];
  baseline: "latest" | "none";
  status: RegressionTaskStatus;
  claimedBy: string | null;
  claimedAt: string | null;
  attempts: number;
  runIds: string[];
  targetHostId: string | null;
  createdHostId: string | null;
  claimedHostId: string | null;
  claimedInstanceId: string | null;
  priority: number;
  lastProgressAt: string | null;
  startedAt: string | null;
  cancelSource: CancelSource | null;
  cancelledBy: string | null;
  cancelledHostId: string | null;
  cancelledAt: string | null;
  cancelNote: string | null;
  cancelRequestedAt: string | null;
  /** Web 任务规格（JSON）；普通回归任务为 null。 */
  jobSpec: Record<string, unknown> | null;
  /** 执行面：maestro 由 web-runner 领取，llm 由中心 LLM worker 领取。 */
  executionMode: "maestro" | "llm";
  /** Web 任务预占/绑定的设备（`claimWebJob` 只命中非空行）。 */
  deviceSerial: string | null;
  /** 预占租约主键 `<hostId>:<serial>`（`device_leases` 无独立 id 列）。 */
  deviceLeaseId: string | null;
  /** 可选安装包资产 id（package）；runner 执行前下载安装，不再要求设备预装。 */
  appAssetId: string | null;
  /** 可选应用包名（Android package / iOS bundle id）；runner 用它锁定并启动被测应用。 */
  appPackage: string | null;
  /** iOS 安装方式：asset=下发 IPA，installed=使用设备已安装（TestFlight）；非 iOS 任务为 null。 */
  appInstallMode: AppInstallMode | null;
  /** 不下发 IPA 时的期望版本（CFBundleShortVersionString 或 CFBundleVersion）；空＝不校验。 */
  appVersionExpected: string | null;
  /** runner 读取到的设备已安装版本（格式 `2.0.0 (2)`）；读不到为 null。 */
  appVersionActual: string | null;
  /** 版本校验结果；null＝不适用（下发 IPA/旧任务）。 */
  appVersionCheck: AppVersionCheck | null;
  /** 版本读取/校验时间（ISO）。 */
  appVersionCheckedAt: string | null;
  /** 任务级复位策略；null＝按项目 env / RESET_URL 推导。 */
  resetPolicy: ResetPolicy | null;
  /** 测试结束时间（ISO）；runner 终态写入。 */
  finishedAt: string | null;
  /** 可选测试资料资产 id（materials，secret=true 时按 alias=value/JSON 解析为占位符）；runner 执行前下载。 */
  materialsAssetId: string | null;
  /** 可选用例过滤（重跑失败用例）：runner 仅执行这些 caseId；空＝全部。 */
  caseIds: string[];
  /** runner 主动上报的最新执行进度；旧任务为 null。 */
  progress: TaskProgress | null;
}

/** 旧 `stopped` 行对外统一读作 `cancelled`（`cancelSource=panel` 仅作历史来源标注）。 */
export function normalizeRegressionTask(record: RegressionTaskRecord): RegressionTaskRecord {
  const legacy = record.status === "stopped";
  return {
    ...record,
    status: legacy ? "cancelled" : record.status,
    cancelSource: record.cancelSource ?? (legacy ? "panel" : null),
    cancelledBy: record.cancelledBy ?? null,
    cancelledHostId: record.cancelledHostId ?? null,
    cancelledAt: record.cancelledAt ?? null,
    cancelNote: record.cancelNote ?? (legacy ? "legacy stopped" : null),
    cancelRequestedAt: record.cancelRequestedAt ?? null,
    jobSpec: record.jobSpec ?? null,
    executionMode: record.executionMode === "llm" ? "llm" : "maestro",
    deviceSerial: record.deviceSerial ?? null,
    deviceLeaseId: record.deviceLeaseId ?? null,
    appAssetId: record.appAssetId ?? null,
    appPackage: record.appPackage ?? null,
    appInstallMode:
      record.appInstallMode === "asset" || record.appInstallMode === "installed"
        ? record.appInstallMode
        : (record.platforms ?? []).includes("ios")
          ? (record.appAssetId ?? null) === null
            ? "installed"
            : "asset"
          : null,
    appVersionExpected:
      typeof record.appVersionExpected === "string" && record.appVersionExpected.trim() !== ""
        ? record.appVersionExpected.trim()
        : null,
    appVersionActual:
      typeof record.appVersionActual === "string" && record.appVersionActual.trim() !== ""
        ? record.appVersionActual.trim()
        : null,
    appVersionCheck:
      record.appVersionCheck === "skipped" ||
      record.appVersionCheck === "matched" ||
      record.appVersionCheck === "mismatched" ||
      record.appVersionCheck === "unavailable"
        ? record.appVersionCheck
        : null,
    appVersionCheckedAt:
      typeof record.appVersionCheckedAt === "string" && record.appVersionCheckedAt.trim() !== ""
        ? record.appVersionCheckedAt.trim()
        : null,
    finishedAt:
      typeof record.finishedAt === "string" && record.finishedAt.trim() !== ""
        ? record.finishedAt.trim()
        : null,
    materialsAssetId: record.materialsAssetId ?? null,
    caseIds: record.caseIds ?? [],
    progress: record.progress ?? null
  };
}

/** 能力门禁（fail-closed）：任务平台 ⊆ 本机能力（`ios` 需 `ios-simulator`/`ios-real` 之一；`android` 需 `android`）。
 * `capabilities` 缺失（历史调用方）按空集处理——任何 `ios`/`android` 任务都不通过。 */
export function capabilitiesSatisfyPlatforms(capabilities: string[], platforms: string[]): boolean {
  const has = new Set(capabilities);
  return platforms.every((platform) => {
    if (platform === "ios") return has.has("ios-simulator") || has.has("ios-real");
    if (platform === "android") return has.has("android");
    return true;
  });
}

export interface RunnerDevice {
  serial: string;
  name: string;
  /** 机型/产品名（Android `ro.product.model`、iOS 模拟器名、真机 `ProductType`）；探测失败为 null。 */
  model: string | null;
  /** 系统版本（Android release、iOS `17.2`）；探测失败为 null。 */
  osVersion: string | null;
  platform: "ios" | "android";
  kind: "device" | "emulator" | "simulator";
  state: string;
  /** 最近一次心跳的设备就绪状态；旧 runner/探测失败缺省。 */
  ready?: boolean;
  /** 设备数据卷剩余百分比；旧 runner/探测失败缺省。 */
  freeDiskPct?: number | null;
  /** 心跳时探测到的系统弹窗；未开启探测/无弹窗为缺省。 */
  systemDialog?: { title: string | null; buttons: string[] } | null;
}

export interface RunnerTools {
  adb: boolean;
  idb: boolean;
  simctl: boolean;
  ideviceId: boolean;
  appium: boolean;
  maestro: boolean;
  devicectl: boolean;
}

export interface RunnerRecord {
  id: string;
  projectId: string | null;
  name: string;
  hostname: string;
  platforms: string[];
  devices: RunnerDevice[];
  tools: RunnerTools;
  artifactBaseUrl: string | null;
  version: string | null;
  hostId: string | null;
  instanceId: string | null;
  lastSeenAt: string;
  createdAt: string;
}

export interface UpsertRunnerInput {
  rootPath: string;
  name: string;
  hostname: string;
  platforms: string[];
  devices: RunnerDevice[];
  tools: RunnerTools;
  artifactBaseUrl?: string | null;
  version?: string | null;
  hostId?: string | null;
  instanceId?: string | null;
  /** 双启保护的活跃窗口（默认 90s，与 runner 心跳 TTL 对齐）。 */
  activeWithinMs?: number;
}

/** runner 双启保护活跃窗口默认值。 */
export const RUNNER_ACTIVE_DEFAULT_MS = 90_000;

/** 优雅停机的 runner 行时间戳：置为纪元，确保下一个实例立即判定为陈旧并接管。 */
export const STOPPED_RUNNER_SEEN_AT = "1970-01-01T00:00:00.000Z";

export interface DeviceGatewayRecord {
  /** 中心侧 SSH 反向隧道暴露的 adb server（`127.0.0.1:<port>`）。 */
  adbServer: string | null;
  /** 中心侧 Appium HTTP 端点（P0 iOS 未启用）。 */
  appiumUrl: string | null;
  /** 中心侧分配/配置的隧道端口；P0 单实例。 */
  tunnelPort: number | null;
  ready: boolean;
  reportedAt: string;
}

export interface WebRunnerRecord {
  id: string;
  hostId: string;
  name: string;
  hostname: string;
  platforms: string[];
  devices: RunnerDevice[];
  tools: RunnerTools;
  artifactBaseUrl: string | null;
  version: string | null;
  instanceId: string;
  /** 设备网关能力；未配置/隧道断开为 null 或 ready=false。 */
  gateway: DeviceGatewayRecord | null;
  lastSeenAt: string;
  createdAt: string;
}

export interface UpsertWebRunnerInput
  extends Omit<WebRunnerRecord, "id" | "createdAt" | "lastSeenAt" | "gateway"> {
  gateway?: DeviceGatewayRecord | null;
  lastSeenAt?: string;
  /** 双启保护的活跃窗口（默认 `RUNNER_ACTIVE_DEFAULT_MS`；`0`＝关闭，立即允许接管）。 */
  activeWithinMs?: number;
}

export interface DeviceLeaseRecord {
  hostId: string;
  serial: string;
  taskId: string;
  projectId: string | null;
  acquiredAt: string;
  renewAt: string;
  expiresAt: string;
}

export interface AcquireDeviceLeasesInput {
  hostId: string;
  taskId: string;
  projectId?: string | null;
  serials: string[];
  ttlMs?: number;
  at?: string;
}

export type AcquireDeviceLeasesResult =
  | { ok: true; leases: DeviceLeaseRecord[] }
  | { ok: false; busy: string[] };

export interface RenewDeviceLeasesInput {
  hostId: string;
  taskId: string;
  serials: string[];
  ttlMs?: number;
  at?: string;
  /** 控制面模式：每个 serial 的显式租约令牌（直连 PG 路径忽略）。 */
  leaseTokens?: Record<string, string>;
}

/** 设备租约默认 TTL（`AOS_DEVICE_LEASE_MS`，续租周期 30s）。 */
export const DEVICE_LEASE_DEFAULT_MS = 90_000;

export function deviceLeaseTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env.AOS_DEVICE_LEASE_MS ?? "").trim();
  if (raw === "") return DEVICE_LEASE_DEFAULT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : DEVICE_LEASE_DEFAULT_MS;
}

/** lastSeenAt 距 nowMs 仍在活跃窗口内（非法时间视为陈旧，允许接管）。 */
export function isRunnerActive(lastSeenAt: string, nowMs: number, activeWithinMs: number): boolean {
  const seen = Date.parse(lastSeenAt);
  if (!Number.isFinite(seen)) return false;
  return nowMs - seen <= activeWithinMs;
}

/** 同 host+project 已有活跃实例在心跳时，第二个进程接管被拒（双启保护）。 */
export class RunnerAlreadyActiveError extends Error {
  readonly projectId: string;
  readonly hostId: string | null;
  readonly existingInstanceId: string | null;
  readonly incomingInstanceId: string | null;
  constructor(input: {
    projectId: string;
    hostId: string | null;
    existingInstanceId: string | null;
    incomingInstanceId: string | null;
  }) {
    super(
      `runner 已在该主机活跃（host=${input.hostId ?? "<null>"}，已有实例 ${input.existingInstanceId ?? "<null>"}，拒绝 ${input.incomingInstanceId ?? "<null>"} 接管）`
    );
    this.name = "RunnerAlreadyActiveError";
    this.projectId = input.projectId;
    this.hostId = input.hostId;
    this.existingInstanceId = input.existingInstanceId;
    this.incomingInstanceId = input.incomingInstanceId;
  }
}

/** web runner 双启保护：同 host 已有活跃实例时拒绝新实例接管（无项目维度）。 */
export class WebRunnerAlreadyActiveError extends RunnerAlreadyActiveError {
  constructor(input: {
    hostId: string;
    existingInstanceId: string | null;
    incomingInstanceId: string;
  }) {
    super({
      projectId: "",
      hostId: input.hostId,
      existingInstanceId: input.existingInstanceId,
      incomingInstanceId: input.incomingInstanceId
    });
    this.name = "WebRunnerAlreadyActiveError";
    this.message = `web runner 已在该主机活跃（host=${input.hostId}，已有实例 ${input.existingInstanceId ?? "<null>"}，拒绝 ${input.incomingInstanceId} 接管）`;
  }
}

export type HostAddressSource = "self" | "observed-pg" | "observed-http";
export type HostAddressFamily = "ipv4" | "ipv6";

export interface HostAddressInput {
  source: HostAddressSource;
  iface: string;
  family: HostAddressFamily;
  address: string;
}

export interface HostAddressRecord {
  hostId: string;
  source: string;
  iface: string;
  family: string;
  address: string;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface HostRecord {
  id: string;
  hardwareId: string | null;
  hostname: string;
  username: string | null;
  osPlatform: string;
  osVersion: string | null;
  arch: string | null;
  identitySource: string;
  kind: string;
  capabilities: string[];
  env: Record<string, unknown>;
  envAt: string | null;
  ipPrimary: string | null;
  label: string | null;
  owner: string | null;
  expectedOs: string | null;
  expectedHostname: string | null;
  registeredAt: string | null;
  registeredBy: string | null;
  clientSeenAt: string | null;
  runnerSeenAt: string | null;
  lastSeenAt: string;
  queuePaused: boolean;
  queuePausedAt: string | null;
  queuePausedBy: string | null;
  firstSeenAt: string;
  createdAt: string;
}

export interface UpsertHostInput {
  id: string;
  hostname?: string;
  hardwareId?: string | null;
  username?: string | null;
  osPlatform?: string;
  osVersion?: string | null;
  arch?: string | null;
  identitySource?: string;
  kind?: string;
  capabilities?: string[];
  env?: Record<string, unknown>;
  envAt?: string | null;
  ipPrimary?: string | null;
  clientSeenAt?: string | null;
  runnerSeenAt?: string | null;
  firstSeenAt?: string | null;
  createdAt?: string | null;
}

export interface HostSessionRecord {
  id: string;
  hostId: string;
  projectId: string | null;
  rootPath: string;
  username: string | null;
  client: string | null;
  clientVersion: string | null;
  pid: number | null;
  startedAt: string;
  lastSeenAt: string;
  endedAt: string | null;
}

export interface ScheduleRecord {
  id: string;
  projectId: string | null;
  name: string;
  featureKeys: string[];
  platforms: string[];
  baseline: "latest" | "none";
  everyMinutes: number;
  enabled: boolean;
  lastFiredAt: string | null;
  lastNote: string | null;
  /** 目标执行机；非空时中心调度也会触发，不依赖项目内 runner。 */
  targetHostId: string | null;
  createdAt: string;
  createdBy: string | null;
}

export interface CreateScheduleInput {
  rootPath: string;
  name: string;
  featureKeys: string[];
  platforms: string[];
  baseline: "latest" | "none";
  everyMinutes: number;
  createdBy?: string | null;
  /** 历史台账回流时保留原 id；缺省生成新 UUID。 */
  id?: string | null;
  enabled?: boolean;
  lastFiredAt?: string | null;
  lastNote?: string | null;
  createdAt?: string | null;
  /** 目标执行机；缺省 null 表示只在项目内 runner 触发。 */
  targetHostId?: string | null;
}

export interface SuiteRunCaseRecord {
  caseId: string;
  name: string;
  featureKey: string | null;
  platform: string;
  status: string;
  traceId: string | null;
  failureDomain: string | null;
  failureConfidence: string | null;
  failureReason: string | null;
  durationMs: number | null;
  quarantined: boolean;
  flaky: boolean;
  verdict: string | null;
  verdictBy: string | null;
  verdictAt: string | null;
  verdictNote: string | null;
  jiraIssueKey: string | null;
}

/** 批次 API 说明的冻结快照（清单/台账共用；旧记录为 null）。 */
export interface ApiReviewSnapshot {
  change: string;
  status: string;
  specSha256: string | null;
  designFingerprint: string | null;
  carriedForward: boolean;
  designChanged: boolean;
}

export interface SuiteRunRecord {
  id: string;
  projectId: string | null;
  createdAt: string;
  /** 批次清单 runId（`run-<stamp>-<suffix>`）；用于项目事件回写。 */
  runId: string | null;
  trigger: string;
  regressionTaskId: string | null;
  caseSetId: string | null;
  featureKey: string | null;
  featureName: string | null;
  platform: string;
  device: string | null;
  appVersion: string | null;
  runner: string | null;
  status: string;
  startedAt: string;
  finishedAt: string;
  total: number;
  passed: number;
  failed: number;
  flaky: number;
  quarantined: number;
  failureDomains: Record<string, number>;
  gateResult: string | null;
  exitCode: number;
  manifestPath: string | null;
  comparison: unknown;
  /** 运行期 API 说明快照（与批次清单同源；旧记录为 null）。 */
  apiReview: ApiReviewSnapshot | null;
  /** 观察到的首个异常或隔离触发线索，不代表已证实根因；旧记录为 null。 */
  firstCause?: RunFirstCause | null;
  cases: SuiteRunCaseRecord[];
}

export interface RecordSuiteRunInput {
  rootPath: string;
  run: Omit<SuiteRunRecord, "id" | "projectId" | "cases" | "createdAt">;
  cases: SuiteRunCaseRecord[];
  createdAt?: string;
}

export type CaseVerdict = "case-defect" | "execution-deviation" | "app-defect" | "uncertain";

export interface UpdateCaseVerdictInput {
  rootPath: string;
  runId: string;
  caseId: string;
  verdict: CaseVerdict;
  verdictBy?: string | null;
  /** 保留历史裁决时间（迁移/补录）；缺省取当前时间。 */
  verdictAt?: string | null;
  verdictNote?: string | null;
}

export interface SetCaseIssueKeyInput {
  rootPath: string;
  runId: string;
  caseId: string;
  jiraKey: string | null;
}

export interface CreateRegressionTaskInput {
  rootPath: string;
  refs: RegressionTaskRef[];
  platforms: string[];
  baseline: "latest" | "none";
  createdBy?: string | null;
  targetHostId?: string | null;
  priority?: number;
  createdHostId?: string | null;
  jobSpec?: Record<string, unknown> | null;
  executionMode?: "maestro" | "llm";
  deviceSerial?: string | null;
  deviceLeaseId?: string | null;
  appAssetId?: string | null;
  appPackage?: string | null;
  appInstallMode?: AppInstallMode | null;
  appVersionExpected?: string | null;
  appVersionActual?: string | null;
  appVersionCheck?: AppVersionCheck | null;
  appVersionCheckedAt?: string | null;
  resetPolicy?: ResetPolicy | null;
  finishedAt?: string | null;
  materialsAssetId?: string | null;
  caseIds?: string[];
  progress?: TaskProgress | null;
}

/** Project-scoped persistence for LLM associations, Figma token, and task stats. */
export interface ProjectStore {
  readonly kind: "postgres" | "file" | "memory";
  /** 绑定到本机 host（若无显式 hostId，写入/查询都以它作用域）；未绑定＝legacy NULL。 */
  readonly localHostId: string | null;
  /** 就地绑定本 store 到 host（下一个写入/查询生效；对同一实例生效）。 */
  bindHost(hostId: string): void;
  /** 返回共享同一底层存储但绑定到 hostId 的新视图（不改动父 store 的 hostId；null＝未绑定）。 */
  scopeHost(hostId: string | null): ProjectStore;
  /** `updateName: false` keeps an existing display name (used by incidental
   * records such as model-cache writes that only know the directory basename). */
  upsertProject(input: {
    rootPath: string;
    name: string;
    hostId?: string | null;
    updateName?: boolean;
  }): Promise<ProjectRecord>;
  getProjectByPath(rootPath: string): Promise<ProjectRecord | null>;
  setFigmaToken(rootPath: string, token: string | null): Promise<void>;
  listLlms(rootPath: string): Promise<ProjectLlmRecord[]>;
  upsertLlm(rootPath: string, input: UpsertLlmInput): Promise<ProjectLlmRecord>;
  setActiveLlm(rootPath: string, name: string): Promise<boolean>;
  setLlmPoolBinding(input: {
    rootPath: string;
    name: string;
    poolTokenId: string | null;
    poolMode?: LlmPoolMode;
    poolModel?: string | null;
  }): Promise<boolean>;
  listLlmPoolTokens(): Promise<LlmPoolTokenRecord[]>;
  getLlmPoolToken(id: string): Promise<LlmPoolTokenRecord | null>;
  upsertLlmPoolToken(input: UpsertLlmPoolTokenInput): Promise<LlmPoolTokenRecord>;
  listLlmPrices(query?: { provider?: string; model?: string; at?: string }): Promise<LlmPriceRecord[]>;
  upsertLlmPrice(input: UpsertLlmPriceInput): Promise<LlmPriceRecord>;
  reserveLlmBudget(input: ReserveLlmBudgetInput): Promise<ReserveLlmBudgetResult>;
  settleLlmReservation(input: SettleLlmReservationInput): Promise<LlmUsageRecord | null>;
  releaseLlmReservation(input: { reservationId: string; at?: string }): Promise<boolean>;
  reconcileLlmReservations(input?: {
    at?: string;
    limit?: number;
  }): Promise<{ settled: number; released: number }>;
  getLlmBudgetSnapshot(tokenId: string, at?: string): Promise<LlmBudgetSnapshot | null>;
  recordLlmUsage(input: RecordLlmUsageInput): Promise<LlmUsageRecord>;
  listLlmUsageEvents(query?: LlmUsageQuery): Promise<LlmUsageRecord[]>;
  getModelCache(rootPath: string, cacheKey: string): Promise<ModelCacheRecord | null>;
  putModelCache(rootPath: string, input: PutModelCacheInput): Promise<ModelCacheRecord>;
  recordTask(input: RecordTaskInput): Promise<void>;
  listTasks(rootPath: string, limit?: number): Promise<TaskStatRecord[]>;
  listPendingTasks(rootPath: string, limit?: number): Promise<TaskStatRecord[]>;
  markTaskFinished(rootPath: string, traceId: string, status: string): Promise<boolean>;
  recordCaseSet(input: RecordCaseSetInput): Promise<CaseSetRecord>;
  /** 返回 createdAt 新→旧；`limit` 缺省＝全量（**口径：正确性/触发路径按全量读取，展示路径显式分页**）。 */
  listCaseSets(rootPath: string, limit?: number): Promise<CaseSetRecord[]>;
  createRegressionTask(input: CreateRegressionTaskInput): Promise<RegressionTaskRecord>;
  getRegressionTask(rootPath: string, id: string): Promise<RegressionTaskRecord | null>;
  /** 控制面优化的任务包：任务 + 项目 + 任务引用的 case set（普通 store 可不实现）。 */
  getTaskBundle?(
    rootPath: string,
    id: string
  ): Promise<{
    task: RegressionTaskRecord;
    project: ProjectRecord | null;
    caseSets: CaseSetRecord[];
    /** 控制面下发给 runner 的 tests.json 内容（路径仍是中心路径，runner 负责落盘到本地）。 */
    documents?: Array<{
      caseSetId: string;
      featureKey: string;
      jsonPath: string;
      content: string;
    }>;
    /** flows.json 内容（可选；runner 用于设计上下文/UI diff）。 */
    flows?: { path: string; content: string } | null;
    /** 中心生成的任务执行计划旁车；runner 落盘后由 suite run 执行前门禁读取。 */
    taskPlan?: TaskExecutionPlan | null;
    /** 任务携带的连续旅程计划旁车；runner 落盘后由 suite run 读取。 */
    journeyPlan?: JourneyPlan | null;
    /** 任务选择的安装包元数据（runner 通过控制面下载；不含中心路径）。 */
    appAsset?: { id: string; filename: string; sha256: string; size: number } | null;
    /** 任务选择的测试资料元数据（runner 通过控制面下载；secret 决定是否解析占位符）。 */
    materialsAsset?: {
      id: string;
      filename: string;
      sha256: string;
      size: number;
      secret: boolean;
    } | null;
  }>;
  /** runner 控制面：下载任务选择的安装包（仅远程 client 实现）。 */
  downloadTaskApp?(
    rootPath: string,
    id: string
  ): Promise<{ filename: string; sha256: string; size: number; buffer: Buffer } | null>;
  /** runner 控制面：下载任务选择的测试资料（仅远程 client 实现）。 */
  downloadTaskMaterials?(
    rootPath: string,
    id: string
  ): Promise<{ filename: string; sha256: string; size: number; buffer: Buffer } | null>;
  listRegressionTasks(rootPath: string, limit?: number): Promise<RegressionTaskRecord[]>;
  /** 只取 `stopping`（可选 deadline：`cancel_requested_at <= deadline OR IS NULL`）；
   * `limit` 缺省 1000。后台清扫专用，避免全表读取。 */
  listStoppingTasks(input: {
    rootPath: string;
    deadline?: string;
    limit?: number;
  }): Promise<RegressionTaskRecord[]>;
  /** 取消任务（先写先赢）：`pending` → `cancelled`（同时写 `cancelledAt`）；`claimed`/`running` →
   * `stopping`（只写请求时间，等执行机 `ackCancellation`）；`stopping`/`cancelled`/终态保持原状。
   * 未知任务 → null。 */
  cancelRegressionTask(input: {
    rootPath: string;
    taskId: string;
    source: CancelSource;
    actor: string;
    actorHostId: string | null;
    note?: string | null;
    at?: string;
  }): Promise<RegressionTaskRecord | null>;
  /** 执行机确认停止请求：`stopping` → `cancelled`（保留取消元数据，补 `cancelledAt`；幂等）。 */
  ackCancellation(input: {
    rootPath: string;
    taskId: string;
    at?: string;
  }): Promise<RegressionTaskRecord | null>;
  /** 后台清扫的 CAS 终结：仅 `stopping` → `cancelled`；`cancelledAt`/`cancelSource` 缺失才补，
   * `cancelNote` 由调用方传合并后的文案（传值即覆盖、缺省保留原值；清扫器追加标记）。
   * 任务不存在或已非 `stopping`（竞争失败/已终结）→ null。 */
  finalizeCancellation(input: {
    rootPath: string;
    taskId: string;
    at?: string;
    note?: string | null;
    source?: CancelSource | null;
  }): Promise<RegressionTaskRecord | null>;
  updateRegressionTask(
    rootPath: string,
    id: string,
    patch: {
      status?: RegressionTaskRecord["status"];
      runIds?: string[];
      claimedBy?: string | null;
      claimedAt?: string | null;
      lastProgressAt?: string | null;
      targetHostId?: string | null;
      jobSpec?: Record<string, unknown> | null;
      deviceSerial?: string | null;
      deviceLeaseId?: string | null;
      claimedHostId?: string | null;
      claimedInstanceId?: string | null;
      startedAt?: string | null;
      finishedAt?: string | null;
      appInstallMode?: AppInstallMode | null;
      appVersionExpected?: string | null;
      appVersionActual?: string | null;
      appVersionCheck?: AppVersionCheck | null;
      appVersionCheckedAt?: string | null;
      progress?: TaskProgress | null;
      /** CAS 守卫：仅当 `device_serial IS NULL` 时写入（自动选机防重复绑定）。 */
      expectDeviceSerialEmpty?: boolean;
      /** CAS 守卫：仅当当前状态在此列表内才写入（空数组＝永不命中）；不满足返回 false。 */
      expectStatuses?: RegressionTaskStatus[];
    }
  ): Promise<boolean>;
  /** runner 主动上传失败证据（status/stderr/stdout 小文件）；缺省 store 不支持。 */
  uploadTaskEvidence?(input: TaskEvidenceUpload): Promise<{ saved: string[]; skipped?: string[] }>;
  /** runner 控制面：把预检系统弹窗旁车同步到中心（仅远程 client 实现）。 */
  recordSystemDialog?(input: {
    rootPath: string;
    taskId: string;
    dialog: StoredSystemDialog;
  }): Promise<{ saved: boolean }>;
  /** runner 控制面：中心原子数据租约（仅远程 client 实现）。 */
  allocateDataLease?(input: {
    rootPath: string;
    taskId: string;
    resource: DataResource;
    value: string;
    provider?: string;
    riskLevel?: DataRiskLevel;
    cooldownMs?: number;
  }): Promise<DataLeaseRecord>;
  releaseDataLease?(input: {
    rootPath: string;
    taskId: string;
    leaseId: string;
  }): Promise<DataLeaseRecord>;
  /** 原子领取：任务端 ⊆ runner 端且 status='pending' 的最旧任务 → claimed（竞争失败 → null）。
   * `allowPartial === true && onlineBefore 提供` 时，无完全覆盖候选则按交集≥1 部分领取
   * （仅当无他者在线 runner 完全覆盖该任务端时）；否则严格旧行为。
   * 定向任务仅目标主机可领（`targetHostId`）；`capabilities` 再做 OS/工具门禁（fail-closed）。 */
  claimRegressionTask(input: {
    rootPath: string;
    runnerId: string;
    platforms: string[];
    onlineBefore?: string;
    allowPartial?: boolean;
    hostId?: string;
    instanceId?: string;
    capabilities: string[];
    /** 主机级跨项目领取：只命中显式定向到该 host 的任务，不领无主任务。 */
    requireTargetHost?: boolean;
  }): Promise<RegressionTaskRecord | null>;
  /** 领取 → 执行开始：`claimed` 且 `claimed_by`/`claimed_instance_id` 相符才 CAS 置 `running`、`attempts+1`、写 `started_at`；失败 → null。 */
  beginExecution(input: {
    rootPath: string;
    taskId: string;
    runnerId: string;
    instanceId: string;
    at?: string;
  }): Promise<RegressionTaskRecord | null>;
  /** 释放本 runner 的全部未完成领取（claimed/running）→ pending；返回条数。 */
  releaseRegressionTasks(input: { rootPath: string; runnerId: string }): Promise<number>;
  /** 单任务释放（执行异常救济；守卫 claimed_by 与状态，已终态不覆盖）。
   * `to:"failed"`＝达重试上限时直接置 failed；`runnerId:null`＝仅命中 claimed_by 为空的数据异常行（强制救济）。 */
  releaseRegressionTask(input: {
    rootPath: string;
    runnerId: string | null;
    taskId: string;
    to?: "pending" | "failed";
  }): Promise<boolean>;
  /** 失联领取回收：claimed/running 且 claimed_at 超龄、且（claimed_by 为空或指向的 runner 已离线）→ pending；返回回收条数。 */
  releaseStaleClaims(input: {
    rootPath: string;
    offlineBefore: string;
    claimedBefore: string;
    /** 主机级清扫时由调用方汇总的在线 runner id（跨项目）；缺省按本存储可见的 runner 判断。 */
    onlineRunnerIds?: string[];
    /** 只回收该主机发起的领取（跨项目 runner 的失联回收边界）。 */
    claimedHostId?: string;
  }): Promise<number>;
  /** 全局原子领取 Web 任务：只命中 pending + job_spec 非空 + target_host_id/device_serial 精确匹配，
   * 且该任务在 device_leases 有未过期租约。`nowMs` 用于租约过期判定（缺省 Date.now）。 */
  claimWebJob(input: {
    runnerId: string;
    hostId: string;
    deviceSerial: string;
    instanceId: string;
    executionMode?: "maestro" | "llm";
    nowMs?: number;
  }): Promise<{ task: RegressionTaskRecord; rootPath: string } | null>;
  /** 全局只读 pending web job 列表（回池/面板用），带项目根路径。 */
  listPendingWebJobs(): Promise<Array<{ task: RegressionTaskRecord; rootPath: string }>>;
  /** 全局只读 claimed/running web job 列表（失联领取回收用），带项目根路径。 */
  listActiveWebJobs(): Promise<Array<{ task: RegressionTaskRecord; rootPath: string }>>;
  /** 全局按任务 id 取 web job（含已领取/执行中；runner 下载规格用），带项目根路径；未知 → null。 */
  getWebJobById(taskId: string): Promise<{ task: RegressionTaskRecord; rootPath: string } | null>;
  createSchedule(input: CreateScheduleInput): Promise<ScheduleRecord>;
  /** 返回 createdAt 新→旧；`limit` 缺省＝全量（firing 用；面板/CLI 显式传分页值）。 */
  listSchedules(rootPath: string, limit?: number): Promise<ScheduleRecord[]>;
  getSchedule(rootPath: string, id: string): Promise<ScheduleRecord | null>;
  updateSchedule(
    rootPath: string,
    id: string,
    patch: {
      enabled?: boolean;
      everyMinutes?: number;
      lastNote?: string | null;
      lastFiredAt?: string | null;
      targetHostId?: string | null;
    }
  ): Promise<boolean>;
  deleteSchedule(rootPath: string, id: string): Promise<boolean>;
  /** 窗口 CAS：仅当 enabled 且（从未触发或 last_fired_at <= cutoff）时推进 last_fired_at=firedAt。 */
  claimScheduleWindow(input: {
    rootPath: string;
    scheduleId: string;
    firedAt: string;
    cutoff: string;
  }): Promise<boolean>;
  recordSuiteRun(input: RecordSuiteRunInput): Promise<SuiteRunRecord>;
  /** 返回按 createdAt 新→旧（内存与 PG 实现均保证；调用方可依赖该序取「最新」）。 */
  listSuiteRuns(
    rootPath: string,
    query?: {
      taskId?: string;
      caseSetId?: string;
      featureKey?: string;
      platform?: string;
      limit?: number;
    }
  ): Promise<SuiteRunRecord[]>;
  /** 项目事件回写（P2）：按批次清单 runId 更新终态；未命中 → false。 */
  markSuiteRunFinishedByRunId(
    rootPath: string,
    runId: string,
    status: "completed" | "failed"
  ): Promise<boolean>;
  updateCaseVerdict(input: UpdateCaseVerdictInput): Promise<boolean>;
  setCaseIssueKey(input: SetCaseIssueKeyInput): Promise<boolean>;
  getSuiteRun(rootPath: string, runId: string): Promise<SuiteRunRecord | null>;
  /** 按批次清单路径取台账行（面板清单清理后的降级读取；未命中 → null）。 */
  getSuiteRunByManifestPath(
    rootPath: string,
    manifestPath: string
  ): Promise<SuiteRunRecord | null>;
  /** 已登记清单路径（仅非 null）；未注册项目 → []。 */
  listRegisteredManifestPaths(rootPath: string): Promise<string[]>;
  /** 最早登记时间：suite_runs 与 case_sets 各自的 MIN(created_at)；无行/未注册项目 → null。 */
  getEarliestRegistrationCreatedAt(
    rootPath: string
  ): Promise<{ runs: string | null; caseSets: string | null }>;
  upsertRunner(input: UpsertRunnerInput): Promise<RunnerRecord>;
  listRunners(rootPath: string, limit?: number): Promise<RunnerRecord[]>;
  /** 按 id 精确取执行机行（清扫器等只需单行的场景，避免全量扫描）；未命中/未注册项目 → null。 */
  getRunner(rootPath: string, runnerId: string): Promise<RunnerRecord | null>;
  /** 优雅停机：把本实例的 runner 行标记为陈旧（last_seen_at 置早），下一个实例可立即接管。 */
  markRunnerStopped(input: {
    rootPath: string;
    runnerId: string;
    instanceId: string;
    at?: string;
  }): Promise<boolean>;
  /** host 级 web runner 注册表（无项目维度，一行一 host；同 host 心跳覆盖）。 */
  upsertWebRunner(input: UpsertWebRunnerInput): Promise<WebRunnerRecord>;
  /** 新→旧（lastSeenAt DESC）。 */
  listWebRunners(): Promise<WebRunnerRecord[]>;
  /** 按 host id 精确取；未命中 → null。 */
  getWebRunner(hostId: string): Promise<WebRunnerRecord | null>;
  /** 优雅停机：把该 host 本实例的行标记为陈旧（幂等；host+instance 不匹配 → false）。 */
  markWebRunnerStopped(input: { hostId: string; instanceId: string; at?: string }): Promise<boolean>;
  upsertHost(input: UpsertHostInput): Promise<HostRecord>;
  getHost(id: string): Promise<HostRecord | null>;
  listHosts(): Promise<HostRecord[]>;
  updateHostRegistration(input: {
    id: string;
    label?: string | null;
    owner?: string | null;
    expectedOs?: string | null;
    expectedHostname?: string | null;
    registeredBy: string;
  }): Promise<HostRecord | null>;
  upsertHostAddresses(input: {
    hostId: string;
    addresses: HostAddressInput[];
    at?: string;
    maxPerSource?: number;
  }): Promise<void>;
  listHostAddresses(hostId: string): Promise<HostAddressRecord[]>;
  touchHostSession(input: {
    id: string;
    hostId: string;
    projectId: string | null;
    rootPath: string;
    username: string | null;
    client: string | null;
    clientVersion: string | null;
    pid: number | null;
    at?: string;
  }): Promise<HostSessionRecord>;
  endHostSession(id: string, at?: string): Promise<boolean>;
  listHostSessions(
    hostId: string,
    options?: { limit?: number; onlineWithinMs?: number; now?: number }
  ): Promise<HostSessionRecord[]>;
  /** 清理已结束且 `max(last_seen_at, ended_at)` 早于保留期的会话；进行中会话永不删除。
   * `hostId` 缺省用本 store 作用域；未绑定（null）= 全中心台账。 */
  pruneHostSessions(input?: {
    now?: number;
    retentionDays?: number;
    hostId?: string | null;
  }): Promise<number>;
  setHostQueuePaused(input: {
    hostId: string;
    paused: boolean;
    by: string;
    at?: string;
  }): Promise<HostRecord | null>;
  /** 设备租约（host+serial 唯一）：全有或全无；`expires_at <= at` 视为可抢占。 */
  acquireDeviceLeases(input: AcquireDeviceLeasesInput): Promise<AcquireDeviceLeasesResult>;
  /** 仅续租本任务持有的 serial，返回续租条数。 */
  renewDeviceLeases(input: RenewDeviceLeasesInput): Promise<number>;
  /** 释放本任务在该 host 的全部租约，返回释放条数。 */
  releaseDeviceLeases(input: {
    hostId: string;
    taskId: string;
    serials?: string[];
    /** 控制面模式：每个 serial 的显式租约令牌（直连 PG 路径忽略）。 */
    leaseTokens?: Record<string, string>;
  }): Promise<number>;
  /** 读取设备租约（只读，面板机队视图）；缺省按 store 主机作用域。 */
  listDeviceLeases(input?: { hostId?: string }): Promise<DeviceLeaseRecord[]>;
  recordUsageEvent(
    rootPath: string,
    input: RecordUsageEventInput,
    policy?: UsagePrunePolicy
  ): Promise<UsageEventRecord>;
  /** P1 历史文件台账迁移（仅中心 PG 实现；保留原 id 幂等插入）。 */
  importLegacyLedger?(
    rootPath: string,
    input: LegacyLedgerImportInput,
    dryRun?: boolean
  ): Promise<LegacyLedgerImportResult>;
  /** 服务级 LLM 池本地文件回流（仅中心 PG 实现；保留原 id 幂等插入）。 */
  importLegacyLlmPool?(
    input: LegacyLlmPoolImportInput,
    dryRun?: boolean
  ): Promise<LegacyLlmPoolImportResult>;
  recordProjectEvent(rootPath: string, input: ProjectEventInput): Promise<RecordProjectEventResult>;
  listProjectEvents(rootPath: string, query?: ProjectEventQuery): Promise<ProjectEventRecord[]>;
  markProjectEventsConsumed(
    rootPath: string,
    eventIds: string[],
    consumedAt?: string
  ): Promise<number>;
  countProjectEvents(rootPath: string): Promise<number>;
  pruneProjectEvents(rootPath: string): Promise<number>;
  listUsageEvents(rootPath: string, query?: UsageEventQuery): Promise<UsageEventRecord[]>;
  recordAudit(rootPath: string, input: AuditEventInput): Promise<AuditEventRecord>;
  /** 控制面：按任务所属项目取基线（跨项目 runner 用）；本机存储不实现。 */
  getTaskBaseline?(input: {
    taskId: string;
    caseSetId: string | null;
    featureKey: string | null;
    platform: string;
    limit?: number;
  }): Promise<SuiteRunCaseRecord[] | null>;
  /** 控制面：把审计写到任务所属项目；本机存储不实现。 */
  recordAuditForTask?(input: {
    rootPath: string;
    taskId: string;
    input: AuditEventInput;
  }): Promise<AuditEventRecord>;
  /** 新→旧（at DESC, id DESC）；`limit` 缺省＝200。 */
  listAudit(rootPath: string, query?: AuditQuery): Promise<AuditEventRecord[]>;
  listProjects(): Promise<ProjectRecord[]>;
  /** 把 legacy（host_id 为空）项目行认领到 hostId；目标 host 已有同路径行时不重复创建（返回 false）。 */
  adoptProjectHost(input: { projectId: string; hostId: string }): Promise<boolean>;
  /** `normalizedName` 已由调用方归一（Task 2）；store 仅按它强制唯一。 */
  createWebProject(input: {
    rootPath: string;
    name: string;
    normalizedName: string;
    platforms: string[];
    appPackage?: string | null;
    customerName?: string | null;
    owner?: string | null;
    projectId?: string | null;
  }): Promise<WebProjectRecord>;
  getWebProject(rootPath: string): Promise<WebProjectRecord | null>;
  listWebProjects(): Promise<WebProjectRecord[]>;
  archiveWebProject(rootPath: string, at: string): Promise<boolean>;
  /** 硬删除 Web 项目行（回滚/清理用；区别于 archive，删除后同名可重新创建）。 */
  deleteWebProject(rootPath: string): Promise<boolean>;
  /** 创建流程补链：web 行先于 project 行建立时回填 `project_id`。 */
  linkWebProjectProjectId(rootPath: string, projectId: string): Promise<boolean>;
  /** 登记 Web 资产；version＝同 rootPath+kind 最大 version+1（同内容也递增，文件由调用方复用）。 */
  createWebAsset(input: CreateWebAssetInput): Promise<WebAssetRecord>;
  /** 新→旧（version DESC, id DESC）；`kind` 缺省为全部；默认排除已归档。 */
  listWebAssets(
    rootPath: string,
    kind?: WebAssetKind,
    options?: { includeArchived?: boolean }
  ): Promise<WebAssetRecord[]>;
  getWebAsset(rootPath: string, id: string): Promise<WebAssetRecord | null>;
  /** 归档/恢复（归档后默认不出现在列表与选择器；历史引用仍可读取）。 */
  setWebAssetArchived(rootPath: string, id: string, archived: boolean): Promise<boolean>;
  /** 彻底删除资产记录（文件由调用方按引用/共享判断后清理）。 */
  deleteWebAsset(rootPath: string, id: string): Promise<WebAssetRecord | null>;
  /** 按 `(rootPath, assetId, headerFingerprint)` 幂等 upsert：同键覆盖 columnMap，保留 id/createdAt。 */
  saveExcelMapping(input: SaveExcelMappingInput): Promise<ExcelMappingRecord>;
  findExcelMapping(
    rootPath: string,
    assetId: string,
    headerFingerprint: string
  ): Promise<ExcelMappingRecord | null>;
  /** 新→旧（createdAt DESC, id DESC）；`assetId` 缺省＝该项目全部映射。 */
  listExcelMappings(rootPath: string, assetId?: string): Promise<ExcelMappingRecord[]>;
  /** 追加一条写回日志（保留历史；同格多次写入留多条）。缺省状态 `confirmed`。 */
  recordExcelWriteback(input: RecordExcelWritebackInput): Promise<ExcelWritebackRecord>;
  /** 某资产下所有 `pending` 行（写回前恢复用）；新→旧。 */
  listPendingExcelWriteback(
    rootPath: string,
    assetId: string
  ): Promise<ExcelWritebackRecord[]>;
  /** `pending` → `confirmed`；行不存在/不属于该 rootPath/已确认 → false。 */
  confirmExcelWriteback(rootPath: string, id: string): Promise<boolean>;
  /** 删除一条 `pending` 行（恢复时确认不了的系统声明）；非 pending/不存在 → false。 */
  deleteExcelWriteback(rootPath: string, id: string): Promise<boolean>;
  /** 取 `(rootPath, assetId, cellRef)` 的最后一条 confirmed 系统写入（`writtenAt` 最新，同刻取后写入）。 */
  lastExcelWriteback(
    rootPath: string,
    assetId: string,
    cellRef: string
  ): Promise<ExcelWritebackRecord | null>;
  /**
   * 取 `(rootPath, assetId, sheetName, caseId, columnKey)` 的最后一条 confirmed 系统写入。
   * 单元格物理地址会随插入/删除行漂移，归属判断必须按可变的「用例编号 + 列」定位。
   */
  lastExcelWritebackByCellKey(
    rootPath: string,
    assetId: string,
    sheetName: string,
    caseId: string,
    columnKey: string
  ): Promise<ExcelWritebackRecord | null>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export const TERMINAL_TASK_STATUSES = ["completed", "failed", "cancelled", "orphaned"] as const;
