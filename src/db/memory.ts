import { randomUUID } from "node:crypto";

import { parseRunFirstCause } from "../figma/first-cause.js";

import { buildAuditEvent, cloneAuditEvent, normalizeAuditLimit } from "./audit-event.js";
import {
  budgetPeriodKey,
  llmReservationTtlMs,
  llmUsageEventsLimit,
  llmUsageRetentionCutoffIso,
  llmUsageRetentionDays
} from "../llm/pool/period.js";
import {
  AmbiguousProjectError,
  capabilitiesSatisfyPlatforms,
  deviceLeaseTtlMs,
  isRunnerActive,
  normalizeRegressionTask,
  RUNNER_ACTIVE_DEFAULT_MS,
  RunnerAlreadyActiveError,
  STOPPED_RUNNER_SEEN_AT,
  WebRunnerAlreadyActiveError
} from "./types.js";
import { buildUsageEvent, normalizeUsageLimit, retentionCutoffIso } from "./usage-event.js";
import { hostSessionRetentionDaysFrom } from "../host/online.js";
import { hostStrictFrom } from "../host/strict.js";
import { normalizeSince, payloadBytes, payloadHash } from "../events/payload.js";
import { eventCutoffIso, eventRetentionPolicy } from "../events/retention.js";

import type {
  AcquireDeviceLeasesInput,
  AcquireDeviceLeasesResult,
  AuditEventInput,
  AuditEventRecord,
  AuditQuery,
  CancelSource,
  CaseSetRecord,
  CreateRegressionTaskInput,
  CreateScheduleInput,
  CreateWebAssetInput,
  DeviceLeaseRecord,
  ExcelMappingRecord,
  ExcelWritebackRecord,
  HostAddressInput,
  HostAddressRecord,
  HostRecord,
  HostSessionRecord,
  LlmBudgetSnapshot,
  LlmPoolMode,
  LlmPoolTokenRecord,
  LlmPriceRecord,
  LlmReservationRecord,
  LlmUsageQuery,
  LlmUsageRecord,
  ModelCacheRecord,
  ProjectLlmRecord,
  ProjectRecord,
  ProjectStore,
  ProjectEventInput,
  ProjectEventQuery,
  ProjectEventRecord,
  RecordProjectEventResult,
  RecordLlmUsageInput,
  PutModelCacheInput,
  RecordCaseSetInput,
  RecordExcelWritebackInput,
  RecordSuiteRunInput,
  RecordTaskInput,
  RecordUsageEventInput,
  RegressionTaskRecord,
  RegressionTaskStatus,
  RenewDeviceLeasesInput,
  ReserveLlmBudgetInput,
  ReserveLlmBudgetResult,
  RunnerRecord,
  ScheduleRecord,
  SaveExcelMappingInput,
  SetCaseIssueKeyInput,
  SettleLlmReservationInput,
  SuiteRunRecord,
  TaskStatRecord,
  UpdateCaseVerdictInput,
  UpsertHostInput,
  UpsertLlmInput,
  UpsertLlmPoolTokenInput,
  UpsertLlmPriceInput,
  UpsertRunnerInput,
  UpsertWebRunnerInput,
  UsageEventQuery,
  UsageEventRecord,
  UsagePrunePolicy,
  WebAssetKind,
  WebAssetRecord,
  WebProjectRecord,
  WebRunnerRecord
} from "./types.js";

export interface LlmBudgetCounterState {
  poolTokenId: string;
  periodKey: string;
  usedTokens: number;
  usedMicros: number;
  reservedTokens: number;
  reservedMicros: number;
  activeReservations: number;
  updatedAt: string;
}

export interface MemoryStoreState {
  projects: ProjectRecord[];
  llms: Array<{ rootPath: string; entries: ProjectLlmRecord[] }>;
  modelCaches: Array<{ key: string; record: ModelCacheRecord }>;
  tasks: TaskStatRecord[];
  usageEvents: UsageEventRecord[];
  caseSets: CaseSetRecord[];
  regressionTasks: RegressionTaskRecord[];
  suiteRuns: SuiteRunRecord[];
  runners: RunnerRecord[];
  webRunners: WebRunnerRecord[];
  schedules: ScheduleRecord[];
  auditEvents: AuditEventRecord[];
  hosts: HostRecord[];
  hostAddresses: HostAddressRecord[];
  hostSessions: HostSessionRecord[];
  deviceLeases: DeviceLeaseRecord[];
  webProjects: WebProjectRecord[];
  webAssets: WebAssetRecord[];
  excelMappings: ExcelMappingRecord[];
  excelWritebacks: ExcelWritebackRecord[];
  poolTokens: LlmPoolTokenRecord[];
  poolPrices: LlmPriceRecord[];
  poolUsage: LlmUsageRecord[];
  poolCounters: LlmBudgetCounterState[];
  poolReservations: LlmReservationRecord[];
}

/** In-session fallback when PostgreSQL is unavailable (degraded mode). */
export class MemoryStore implements ProjectStore {
  readonly kind = "memory" as const;
  private hostId: string | null;
  private projects = new Map<string, ProjectRecord>();
  private llms = new Map<string, ProjectLlmRecord[]>();
  private modelCaches = new Map<string, ModelCacheRecord>();
  private tasks: TaskStatRecord[] = [];
  private usageEvents: UsageEventRecord[] = [];
  private projectEvents: ProjectEventRecord[] = [];
  private projectEventSeq = new Map<string, number>();
  private auditEvents: AuditEventRecord[] = [];
  private caseSets: CaseSetRecord[] = [];
  private regressionTasks: RegressionTaskRecord[] = [];
  private suiteRuns: SuiteRunRecord[] = [];
  private runners: RunnerRecord[] = [];
  private webRunners: WebRunnerRecord[] = [];
  private schedules: ScheduleRecord[] = [];
  private hosts: HostRecord[] = [];
  private hostAddresses: HostAddressRecord[] = [];
  private hostSessions: HostSessionRecord[] = [];
  private deviceLeases: DeviceLeaseRecord[] = [];
  private webProjects: WebProjectRecord[] = [];
  private webAssets: WebAssetRecord[] = [];
  private webAssetDedupe = new Map<string, string>();
  private excelMappings: ExcelMappingRecord[] = [];
  private excelWritebacks: ExcelWritebackRecord[] = [];
  private poolTokens: LlmPoolTokenRecord[] = [];
  private poolPrices: LlmPriceRecord[] = [];
  private poolUsage: LlmUsageRecord[] = [];
  private poolCounters = new Map<string, LlmBudgetCounterState>();
  private poolReservations: LlmReservationRecord[] = [];

  constructor(
    hostId: string | null = null,
    private readonly env: NodeJS.ProcessEnv = process.env
  ) {
    this.hostId = hostId;
  }

  get localHostId(): string | null {
    return this.hostId;
  }

  bindHost(hostId: string): void {
    this.hostId = hostId;
  }

  scopeHost(hostId: string | null): ProjectStore {
    const view = new MemoryStore(hostId, this.env);
    view.projects = this.projects;
    view.llms = this.llms;
    view.modelCaches = this.modelCaches;
    view.tasks = this.tasks;
    view.usageEvents = this.usageEvents;
    view.projectEvents = this.projectEvents;
    view.projectEventSeq = this.projectEventSeq;
    view.auditEvents = this.auditEvents;
    view.caseSets = this.caseSets;
    view.regressionTasks = this.regressionTasks;
    view.suiteRuns = this.suiteRuns;
    view.runners = this.runners;
    view.webRunners = this.webRunners;
    view.schedules = this.schedules;
    view.hosts = this.hosts;
    view.hostAddresses = this.hostAddresses;
    view.hostSessions = this.hostSessions;
    view.deviceLeases = this.deviceLeases;
    view.webProjects = this.webProjects;
    view.webAssets = this.webAssets;
    view.webAssetDedupe = this.webAssetDedupe;
    view.excelMappings = this.excelMappings;
    view.excelWritebacks = this.excelWritebacks;
    view.poolTokens = this.poolTokens;
    view.poolPrices = this.poolPrices;
    view.poolUsage = this.poolUsage;
    view.poolCounters = this.poolCounters;
    view.poolReservations = this.poolReservations;
    return view;
  }

  async upsertProject(input: {
    rootPath: string;
    name: string;
    hostId?: string | null;
    updateName?: boolean;
  }): Promise<ProjectRecord> {
    const now = new Date().toISOString();
    const hostId = input.hostId !== undefined ? input.hostId : this.hostId;
    const key = projectKey(hostId, input.rootPath);
    const existing = this.projects.get(key);
    if (existing) {
      if (input.updateName !== false) existing.name = input.name;
      existing.lastSeenAt = now;
      return { ...existing };
    }
    const record: ProjectRecord = {
      id: randomUUID(),
      hostId,
      rootPath: input.rootPath,
      name: input.name,
      figmaToken: null,
      createdAt: now,
      lastSeenAt: now
    };
    this.projects.set(key, record);
    return { ...record };
  }

  async getProjectByPath(rootPath: string): Promise<ProjectRecord | null> {
    const found = this.getProjectRecord(rootPath);
    return found ? { ...found } : null;
  }

  private getProjectRecord(rootPath: string): ProjectRecord | null {
    if (this.hostId !== null) {
      return this.projects.get(projectKey(this.hostId, rootPath)) ?? null;
    }
    const matches = [...this.projects.values()].filter((project) => project.rootPath === rootPath);
    if (matches.length > 1) {
      throw new AmbiguousProjectError(rootPath, matches.map((project) => ({ ...project })));
    }
    return matches[0] ?? null;
  }

  async setFigmaToken(rootPath: string, token: string | null): Promise<void> {
    const project = this.getProjectRecord(rootPath);
    if (project) project.figmaToken = token;
  }

  async listLlms(rootPath: string): Promise<ProjectLlmRecord[]> {
    return (this.llms.get(rootPath) ?? []).map((entry) => ({ ...entry }));
  }

  async upsertLlm(rootPath: string, input: UpsertLlmInput): Promise<ProjectLlmRecord> {
    const project = this.getProjectRecord(rootPath);
    if (!project) throw new Error(`MemoryStore: project not registered: ${rootPath}`);
    const now = new Date().toISOString();
    const list = this.llms.get(rootPath) ?? [];
    let record = list.find((entry) => entry.name === input.name);
    if (record) {
      record.provider = input.provider ?? record.provider;
      record.baseUrl = input.baseUrl ?? record.baseUrl;
      record.model = input.model;
      record.apiKey = input.apiKey ?? record.apiKey;
      if (input.poolTokenId !== undefined) record.poolTokenId = input.poolTokenId;
      if (input.poolMode !== undefined) record.poolMode = input.poolMode;
      if (input.poolModel !== undefined) record.poolModel = input.poolModel;
      record.updatedAt = now;
    } else {
      record = {
        id: randomUUID(),
        projectId: project.id,
        name: input.name,
        provider: input.provider ?? "custom",
        baseUrl: input.baseUrl ?? null,
        model: input.model,
        apiKey: input.apiKey ?? null,
        isActive: false,
        createdAt: now,
        updatedAt: now,
        poolTokenId: input.poolTokenId ?? null,
        poolMode: input.poolMode ?? "pinned",
        poolModel: input.poolModel ?? null
      };
      list.push(record);
    }
    this.llms.set(rootPath, list);
    if (input.makeActive) await this.setActiveLlm(rootPath, input.name);
    return { ...record, isActive: this.activeName(rootPath) === input.name };
  }

  async setActiveLlm(rootPath: string, name: string): Promise<boolean> {
    const list = this.llms.get(rootPath) ?? [];
    const target = list.find((entry) => entry.name === name);
    if (!target) return false;
    for (const entry of list) entry.isActive = false;
    target.isActive = true;
    target.updatedAt = new Date().toISOString();
    return true;
  }

  async setLlmPoolBinding(input: {
    rootPath: string;
    name: string;
    poolTokenId: string | null;
    poolMode?: LlmPoolMode;
    poolModel?: string | null;
  }): Promise<boolean> {
    const list = this.llms.get(input.rootPath) ?? [];
    const target = list.find((entry) => entry.name === input.name);
    if (!target) return false;
    target.poolTokenId = input.poolTokenId;
    if (input.poolMode !== undefined) target.poolMode = input.poolMode;
    if (input.poolModel !== undefined) target.poolModel = input.poolModel;
    target.updatedAt = new Date().toISOString();
    return true;
  }

  async getModelCache(rootPath: string, cacheKey: string): Promise<ModelCacheRecord | null> {
    const found = this.modelCaches.get(`${rootPath}\u0000${cacheKey}`);
    return found ? { ...found, models: [...found.models] } : null;
  }

  async putModelCache(rootPath: string, input: PutModelCacheInput): Promise<ModelCacheRecord> {
    const project = this.getProjectRecord(rootPath);
    if (!project) throw new Error(`MemoryStore: project not registered: ${rootPath}`);
    const key = `${rootPath}\u0000${input.cacheKey}`;
    const now = new Date().toISOString();
    const existing = this.modelCaches.get(key);
    const record: ModelCacheRecord = existing
      ? {
          ...existing,
          baseUrl: input.baseUrl,
          models: input.models !== undefined ? [...input.models] : existing.models,
          fetchedAt:
            input.models !== undefined
              ? (input.fetchedAt ?? now)
              : existing.fetchedAt,
          lastError: input.lastError ?? null,
          updatedAt: now
        }
      : {
          id: randomUUID(),
          projectId: project.id,
          cacheKey: input.cacheKey,
          baseUrl: input.baseUrl,
          models: input.models ? [...input.models] : [],
          fetchedAt: input.fetchedAt ?? null,
          lastError: input.lastError ?? null,
          updatedAt: now
        };
    this.modelCaches.set(key, record);
    return { ...record, models: [...record.models] };
  }

  async recordTask(input: RecordTaskInput): Promise<void> {
    const project = this.getProjectRecord(input.rootPath);
    this.tasks.push({
      id: randomUUID(),
      projectId: project?.id ?? null,
      traceId: input.traceId,
      caseId: input.caseId ?? null,
      model: input.model ?? null,
      profile: input.profile ?? null,
      status: input.status,
      taskDesc: input.taskDesc ?? null,
      submittedAt: new Date().toISOString(),
      finishedAt: input.finishedAt ?? null
    });
  }

  async listTasks(rootPath: string, limit = 20): Promise<TaskStatRecord[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    return this.tasks
      .filter((task) => task.projectId === project.id)
      .slice(-limit)
      .reverse()
      .map((task) => ({ ...task }));
  }

  async listPendingTasks(rootPath: string, limit = 20): Promise<TaskStatRecord[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    return this.tasks
      .filter((task) => task.projectId === project.id && task.status === "submitted")
      .slice(0, limit)
      .map((task) => ({ ...task }));
  }

  async markTaskFinished(rootPath: string, traceId: string, status: string): Promise<boolean> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return false;
    let updated = false;
    for (const task of this.tasks) {
      if (task.projectId === project.id && task.traceId === traceId) {
        task.status = status;
        task.finishedAt = new Date().toISOString();
        updated = true;
      }
    }
    return updated;
  }

  async recordCaseSet(input: RecordCaseSetInput): Promise<CaseSetRecord> {
    const project = this.getProjectRecord(input.rootPath);
    const record: CaseSetRecord = {
      id: randomUUID(),
      projectId: project?.id ?? null,
      createdAt: input.createdAt ?? new Date().toISOString(),
      source: input.source,
      designName: input.designName ?? null,
      fingerprint: input.fingerprint ?? null,
      basename: input.basename,
      features: input.features.map((feature) => ({ ...feature, screens: [...feature.screens] }))
    };
    this.caseSets.push(record);
    return cloneCaseSet(record);
  }

  async listCaseSets(rootPath: string, limit?: number): Promise<CaseSetRecord[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    const all = this.caseSets
      .filter((record) => record.projectId === project.id)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return (limit === undefined ? all : all.slice(0, limit)).map(cloneCaseSet);
  }

  async createRegressionTask(input: CreateRegressionTaskInput): Promise<RegressionTaskRecord> {
    const project = this.getProjectRecord(input.rootPath);
    const record: RegressionTaskRecord = {
      id: randomUUID(),
      projectId: project?.id ?? null,
      createdAt: new Date().toISOString(),
      createdBy: input.createdBy ?? null,
      refs: input.refs.map((ref) => ({ ...ref })),
      platforms: [...input.platforms],
      baseline: input.baseline,
      status: "pending",
      claimedBy: null,
      claimedAt: null,
      attempts: 0,
      runIds: [],
      targetHostId: input.targetHostId ?? null,
      createdHostId: input.createdHostId ?? null,
      claimedHostId: null,
      claimedInstanceId: null,
      priority: typeof input.priority === "number" ? input.priority : 0,
      lastProgressAt: null,
      startedAt: null,
      cancelSource: null,
      cancelledBy: null,
      cancelledHostId: null,
      cancelledAt: null,
      cancelNote: null,
      cancelRequestedAt: null,
      jobSpec: input.jobSpec ?? null,
      executionMode: input.executionMode === "llm" ? "llm" : "maestro",
      deviceSerial: input.deviceSerial ?? null,
      deviceLeaseId: input.deviceLeaseId ?? null,
      appAssetId: input.appAssetId ?? null,
      appPackage: input.appPackage ?? null,
      appInstallMode: input.appInstallMode ?? null,
      appVersionExpected: input.appVersionExpected ?? null,
      appVersionActual: input.appVersionActual ?? null,
      appVersionCheck: input.appVersionCheck ?? null,
      appVersionCheckedAt: input.appVersionCheckedAt ?? null,
      resetPolicy: input.resetPolicy ?? null,
      finishedAt: input.finishedAt ?? null,
      materialsAssetId: input.materialsAssetId ?? null,
      caseIds: [...(input.caseIds ?? [])],
      progress: input.progress ?? null
    };
    this.regressionTasks.push(record);
    return cloneRegressionTask(record);
  }

  async getRegressionTask(rootPath: string, id: string): Promise<RegressionTaskRecord | null> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return null;
    const found = this.regressionTasks.find(
      (task) => task.projectId === project.id && task.id === id
    );
    return found ? cloneRegressionTask(found) : null;
  }

  async listRegressionTasks(rootPath: string, limit = 50): Promise<RegressionTaskRecord[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    return this.regressionTasks
      .filter((task) => task.projectId === project.id)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .slice(0, limit)
      .map(cloneRegressionTask);
  }

  async listStoppingTasks(input: {
    rootPath: string;
    deadline?: string;
    limit?: number;
  }): Promise<RegressionTaskRecord[]> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return [];
    const deadline = input.deadline;
    return this.regressionTasks
      .filter(
        (task) =>
          task.projectId === project.id &&
          task.status === "stopping" &&
          (deadline === undefined ||
            task.cancelRequestedAt === null ||
            task.cancelRequestedAt <= deadline)
      )
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
      .slice(0, input.limit ?? 1_000)
      .map(cloneRegressionTask);
  }

  async updateRegressionTask(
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
      appInstallMode?: RegressionTaskRecord["appInstallMode"];
      appVersionExpected?: string | null;
      appVersionActual?: string | null;
      appVersionCheck?: RegressionTaskRecord["appVersionCheck"];
      appVersionCheckedAt?: string | null;
      resetPolicy?: RegressionTaskRecord["resetPolicy"];
      progress?: import("./types.js").TaskProgress | null;
      expectDeviceSerialEmpty?: boolean;
      expectStatuses?: RegressionTaskStatus[];
    }
  ): Promise<boolean> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return false;
    const task = this.regressionTasks.find(
      (entry) => entry.projectId === project.id && entry.id === id
    );
    if (!task) return false;
    if (
      patch.expectStatuses !== undefined &&
      !patch.expectStatuses.includes(task.status)
    ) {
      return false;
    }
    if (patch.expectDeviceSerialEmpty === true && task.deviceSerial !== null) return false;
    if (patch.status !== undefined) task.status = patch.status;
    if (patch.runIds !== undefined) task.runIds = [...patch.runIds];
    if (patch.claimedBy !== undefined) task.claimedBy = patch.claimedBy;
    if (patch.claimedAt !== undefined) task.claimedAt = patch.claimedAt;
    if (patch.lastProgressAt !== undefined) task.lastProgressAt = patch.lastProgressAt;
    if (patch.targetHostId !== undefined) task.targetHostId = patch.targetHostId;
    if (patch.jobSpec !== undefined) task.jobSpec = cloneJobSpec(patch.jobSpec);
    if (patch.deviceSerial !== undefined) task.deviceSerial = patch.deviceSerial;
    if (patch.deviceLeaseId !== undefined) task.deviceLeaseId = patch.deviceLeaseId;
    if (patch.claimedHostId !== undefined) task.claimedHostId = patch.claimedHostId;
    if (patch.claimedInstanceId !== undefined) task.claimedInstanceId = patch.claimedInstanceId;
    if (patch.startedAt !== undefined) task.startedAt = patch.startedAt;
    if (patch.finishedAt !== undefined) task.finishedAt = patch.finishedAt;
    if (patch.appInstallMode !== undefined) task.appInstallMode = patch.appInstallMode;
    if (patch.appVersionExpected !== undefined) task.appVersionExpected = patch.appVersionExpected;
    if (patch.appVersionActual !== undefined) task.appVersionActual = patch.appVersionActual;
    if (patch.appVersionCheck !== undefined) task.appVersionCheck = patch.appVersionCheck;
    if (patch.appVersionCheckedAt !== undefined) {
      task.appVersionCheckedAt = patch.appVersionCheckedAt;
    }
    if (patch.resetPolicy !== undefined) task.resetPolicy = patch.resetPolicy;
    if (patch.progress !== undefined) {
      const next = patch.progress;
      if (next === null || task.progress === null || next.seq >= task.progress.seq) {
        task.progress = next === null ? null : { ...next };
      }
    }
    return true;
  }

  async cancelRegressionTask(input: {
    rootPath: string;
    taskId: string;
    source: CancelSource;
    actor: string;
    actorHostId: string | null;
    note?: string | null;
    at?: string;
  }): Promise<RegressionTaskRecord | null> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return null;
    const task = this.regressionTasks.find(
      (entry) => entry.projectId === project.id && entry.id === input.taskId
    );
    if (!task) return null;
    const at = input.at ?? new Date().toISOString();
    if (task.status === "pending") {
      task.status = "cancelled";
      task.cancelSource = input.source;
      task.cancelledBy = input.actor;
      task.cancelledHostId = input.actorHostId;
      task.cancelledAt = at;
      task.cancelRequestedAt = at;
      task.cancelNote = input.note ?? null;
    } else if (task.status === "claimed" || task.status === "running") {
      task.status = "stopping";
      task.cancelSource = input.source;
      task.cancelledBy = input.actor;
      task.cancelledHostId = input.actorHostId;
      task.cancelRequestedAt = at;
      task.cancelNote = input.note ?? null;
    }
    return cloneRegressionTask(task);
  }

  async ackCancellation(input: {
    rootPath: string;
    taskId: string;
    at?: string;
  }): Promise<RegressionTaskRecord | null> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return null;
    const task = this.regressionTasks.find(
      (entry) => entry.projectId === project.id && entry.id === input.taskId
    );
    if (!task) return null;
    if (task.status === "stopping") {
      const at = input.at ?? new Date().toISOString();
      task.status = "cancelled";
      task.cancelledAt = task.cancelledAt ?? at;
      task.cancelRequestedAt = task.cancelRequestedAt ?? at;
    }
    return cloneRegressionTask(task);
  }

  async finalizeCancellation(input: {
    rootPath: string;
    taskId: string;
    at?: string;
    note?: string | null;
    source?: CancelSource | null;
  }): Promise<RegressionTaskRecord | null> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return null;
    const task = this.regressionTasks.find(
      (entry) => entry.projectId === project.id && entry.id === input.taskId
    );
    if (!task || task.status !== "stopping") return null;
    const at = input.at ?? new Date().toISOString();
    task.status = "cancelled";
    task.cancelledAt = task.cancelledAt ?? at;
    task.cancelSource = task.cancelSource ?? input.source ?? null;
    task.cancelNote = input.note ?? task.cancelNote;
    return cloneRegressionTask(task);
  }

  async claimRegressionTask(input: {
    rootPath: string;
    runnerId: string;
    platforms: string[];
    onlineBefore?: string;
    allowPartial?: boolean;
    hostId?: string;
    instanceId?: string;
    capabilities: string[];
    requireTargetHost?: boolean;
  }): Promise<RegressionTaskRecord | null> {
    if (hostStrictFrom(this.env) && input.hostId == null) return null;
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return null;
    const hostId = input.hostId ?? null;
    if (input.requireTargetHost === true && hostId === null) return null;
    if (hostId !== null) {
      const host = this.hosts.find((entry) => entry.id === hostId);
      if (host?.queuePaused === true) return null;
    }
    const capabilities = input.capabilities ?? [];
    const candidates = this.regressionTasks
      .filter(
        (task) =>
          task.projectId === project.id &&
          task.status === "pending" &&
          task.jobSpec === null &&
          (input.requireTargetHost === true
            ? task.targetHostId === hostId
            : task.targetHostId === null || task.targetHostId === hostId)
      )
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)
      );
    const fullMatch = candidates.find(
      (task) =>
        task.platforms.length > 0 &&
        task.platforms.every((platform) => input.platforms.includes(platform)) &&
        capabilitiesSatisfyPlatforms(capabilities, task.platforms)
    );
    let match = fullMatch;
    if (!match && input.allowPartial === true && input.onlineBefore !== undefined) {
      const onlineBefore = input.onlineBefore;
      const otherOnline = this.runners
        .filter(
          (runner) =>
            runner.projectId === project.id &&
            runner.id !== input.runnerId &&
            runner.lastSeenAt > onlineBefore
        )
        .map((runner) => runner.platforms);
      for (const task of candidates) {
        const intersection = task.platforms.filter((platform) =>
          input.platforms.includes(platform)
        );
        if (intersection.length === 0) continue;
        if (!capabilitiesSatisfyPlatforms(capabilities, intersection)) continue;
        const coveredByOther = otherOnline.some((platforms) =>
          task.platforms.every((platform) => platforms.includes(platform))
        );
        if (coveredByOther) continue;
        match = task;
        break;
      }
    }
    if (!match) return null;
    match.status = "claimed";
    match.claimedBy = input.runnerId;
    match.claimedAt = new Date().toISOString();
    match.claimedHostId = hostId;
    match.claimedInstanceId = input.instanceId ?? null;
    return cloneRegressionTask(match);
  }

  async beginExecution(input: {
    rootPath: string;
    taskId: string;
    runnerId: string;
    instanceId: string;
    at?: string;
  }): Promise<RegressionTaskRecord | null> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return null;
    const task = this.regressionTasks.find(
      (entry) => entry.projectId === project.id && entry.id === input.taskId
    );
    if (!task) return null;
    if (
      task.status !== "claimed" ||
      task.claimedBy !== input.runnerId ||
      task.claimedInstanceId !== input.instanceId
    ) {
      return null;
    }
    task.status = "running";
    task.attempts += 1;
    task.startedAt = input.at ?? new Date().toISOString();
    return cloneRegressionTask(task);
  }

  async releaseRegressionTasks(input: { rootPath: string; runnerId: string }): Promise<number> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return 0;
    let released = 0;
    for (const task of this.regressionTasks) {
      if (task.projectId !== project.id || task.claimedBy !== input.runnerId) continue;
      if (task.status !== "claimed" && task.status !== "running") continue;
      task.status = "pending";
      task.claimedBy = null;
      task.claimedAt = null;
      task.claimedHostId = null;
      task.claimedInstanceId = null;
      task.startedAt = null;
      released += 1;
    }
    return released;
  }

  async releaseRegressionTask(input: {
    rootPath: string;
    runnerId: string | null;
    taskId: string;
    to?: "pending" | "failed";
  }): Promise<boolean> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return false;
    const task = this.regressionTasks.find(
      (entry) =>
        entry.projectId === project.id &&
        entry.id === input.taskId &&
        (input.runnerId === null ? entry.claimedBy === null : entry.claimedBy === input.runnerId)
    );
    if (!task || (task.status !== "claimed" && task.status !== "running")) return false;
    task.status = input.to === "failed" ? "failed" : "pending";
    task.claimedBy = null;
    task.claimedAt = null;
    task.claimedHostId = null;
    task.claimedInstanceId = null;
    task.startedAt = null;
    return true;
  }

  async releaseStaleClaims(input: {
    rootPath: string;
    offlineBefore: string;
    claimedBefore: string;
    onlineRunnerIds?: string[];
    claimedHostId?: string;
  }): Promise<number> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return 0;
    const onlineRunnerIds =
      input.onlineRunnerIds !== undefined
        ? new Set(input.onlineRunnerIds)
        : new Set(
            this.runners
              .filter((runner) => runner.lastSeenAt > input.offlineBefore)
              .map((runner) => runner.id)
          );
    let released = 0;
    for (const task of this.regressionTasks) {
      if (task.projectId !== project.id) continue;
      if (task.jobSpec !== null) continue;
      if (task.status !== "claimed" && task.status !== "running") continue;
      if (task.claimedAt === null || task.claimedAt > input.claimedBefore) continue;
      if (task.claimedBy !== null && onlineRunnerIds.has(task.claimedBy)) continue;
      if (input.claimedHostId !== undefined) {
        const sameHost =
          task.claimedHostId === input.claimedHostId ||
          (task.claimedBy !== null &&
            this.runners.some(
              (runner) =>
                runner.id === task.claimedBy && runner.hostId === input.claimedHostId
            ));
        if (!sameHost) continue;
      }
      task.status = "pending";
      task.claimedBy = null;
      task.claimedAt = null;
      task.claimedHostId = null;
      task.claimedInstanceId = null;
      task.startedAt = null;
      released += 1;
    }
    return released;
  }

  async claimWebJob(input: {
    runnerId: string;
    hostId: string;
    deviceSerial: string;
    instanceId: string;
    executionMode?: "maestro" | "llm";
    nowMs?: number;
  }): Promise<{ task: RegressionTaskRecord; rootPath: string } | null> {
    const host = this.hosts.find((entry) => entry.id === input.hostId);
    if (host?.queuePaused === true) return null;
    const nowMs = input.nowMs ?? Date.now();
    const executionMode = input.executionMode ?? "maestro";
    // N2：先按「有本任务的有效租约」过滤，再排序；无租约的等待任务不能挡住后面的租约持有者。
    const hasLiveLease = (taskId: string): boolean =>
      this.deviceLeases.some(
        (entry) =>
          entry.hostId === input.hostId &&
          entry.serial === input.deviceSerial &&
          entry.taskId === taskId &&
          Date.parse(entry.expiresAt) > nowMs
      );
    const candidates = this.regressionTasks
      .filter(
        (task) =>
          task.status === "pending" &&
          task.jobSpec !== null &&
          task.executionMode === executionMode &&
          task.targetHostId === input.hostId &&
          task.deviceSerial === input.deviceSerial &&
          hasLiveLease(task.id)
      )
      .sort(
        (a, b) =>
          b.priority - a.priority ||
          (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0)
      );
    const task = candidates[0];
    if (task === undefined) return null;
    const rootPath = this.projectRootPath(task.projectId);
    if (rootPath === null) return null;
    task.status = "claimed";
    task.claimedBy = input.runnerId;
    task.claimedAt = new Date(nowMs).toISOString();
    task.claimedHostId = input.hostId;
    task.claimedInstanceId = input.instanceId;
    return { task: cloneRegressionTask(task), rootPath };
  }

  async getWebJobById(
    taskId: string
  ): Promise<{ task: RegressionTaskRecord; rootPath: string } | null> {
    const task = this.regressionTasks.find((entry) => entry.id === taskId);
    if (task === undefined) return null;
    const rootPath = this.projectRootPath(task.projectId);
    if (rootPath === null) return null;
    return { task: cloneRegressionTask(task), rootPath };
  }

  async listActiveWebJobs(): Promise<Array<{ task: RegressionTaskRecord; rootPath: string }>> {
    const out: Array<{ task: RegressionTaskRecord; rootPath: string }> = [];
    for (const task of this.regressionTasks) {
      if (task.jobSpec === null) continue;
      if (task.status !== "claimed" && task.status !== "running") continue;
      const rootPath = this.projectRootPath(task.projectId);
      if (rootPath === null) continue;
      out.push({ task: cloneRegressionTask(task), rootPath });
    }
    return out;
  }

  async listPendingWebJobs(): Promise<Array<{ task: RegressionTaskRecord; rootPath: string }>> {
    const out: Array<{ task: RegressionTaskRecord; rootPath: string }> = [];
    for (const task of this.regressionTasks) {
      if (task.status !== "pending" || task.jobSpec === null) continue;
      if (task.jobSpec.binding === true) continue;
      const rootPath = this.projectRootPath(task.projectId);
      if (rootPath === null) continue;
      out.push({ task: cloneRegressionTask(task), rootPath });
    }
    return out.sort((a, b) =>
      a.task.createdAt < b.task.createdAt ? -1 : a.task.createdAt > b.task.createdAt ? 1 : 0
    );
  }

  private projectRootPath(projectId: string | null): string | null {
    if (projectId === null) return null;
    for (const project of this.projects.values()) {
      if (project.id === projectId) return project.rootPath;
    }
    return null;
  }

  async createSchedule(input: CreateScheduleInput): Promise<ScheduleRecord> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) throw new Error(`项目未注册：${input.rootPath}`);
    const existing = this.schedules.find(
      (entry) => entry.projectId === project.id && entry.name === input.name
    );
    if (existing) {
      throw new Error(`同名定时回归已存在：${input.name}（请用 --name 指定其他名称）`);
    }
    const record: ScheduleRecord = {
      id: input.id?.trim() || randomUUID(),
      projectId: project.id,
      name: input.name,
      featureKeys: [...input.featureKeys],
      platforms: [...input.platforms],
      baseline: input.baseline,
      everyMinutes: input.everyMinutes,
      enabled: input.enabled ?? true,
      lastFiredAt: input.lastFiredAt ?? null,
      lastNote: input.lastNote ?? null,
      targetHostId: input.targetHostId ?? null,
      createdAt: input.createdAt ?? new Date().toISOString(),
      createdBy: input.createdBy ?? null
    };
    this.schedules.push(record);
    return cloneSchedule(record);
  }

  async listSchedules(rootPath: string, limit?: number): Promise<ScheduleRecord[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    const all = this.schedules
      .filter((entry) => entry.projectId === project.id)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    return (limit === undefined ? all : all.slice(0, limit)).map(cloneSchedule);
  }

  async getSchedule(rootPath: string, id: string): Promise<ScheduleRecord | null> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return null;
    const found = this.schedules.find(
      (entry) => entry.projectId === project.id && entry.id === id
    );
    return found ? cloneSchedule(found) : null;
  }

  async updateSchedule(
    rootPath: string,
    id: string,
    patch: {
      enabled?: boolean;
      everyMinutes?: number;
      lastNote?: string | null;
      lastFiredAt?: string | null;
      targetHostId?: string | null;
    }
  ): Promise<boolean> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return false;
    const schedule = this.schedules.find(
      (entry) => entry.projectId === project.id && entry.id === id
    );
    if (!schedule) return false;
    if (patch.enabled !== undefined) schedule.enabled = patch.enabled;
    if (patch.everyMinutes !== undefined) schedule.everyMinutes = patch.everyMinutes;
    if (patch.lastNote !== undefined) schedule.lastNote = patch.lastNote;
    if (patch.lastFiredAt !== undefined) schedule.lastFiredAt = patch.lastFiredAt;
    if (patch.targetHostId !== undefined) schedule.targetHostId = patch.targetHostId;
    return true;
  }

  async deleteSchedule(rootPath: string, id: string): Promise<boolean> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return false;
    const index = this.schedules.findIndex(
      (entry) => entry.projectId === project.id && entry.id === id
    );
    if (index < 0) return false;
    this.schedules.splice(index, 1);
    return true;
  }

  async claimScheduleWindow(input: {
    rootPath: string;
    scheduleId: string;
    firedAt: string;
    cutoff: string;
  }): Promise<boolean> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return false;
    const schedule = this.schedules.find(
      (entry) => entry.projectId === project.id && entry.id === input.scheduleId
    );
    if (!schedule || !schedule.enabled) return false;
    if (schedule.lastFiredAt !== null && schedule.lastFiredAt > input.cutoff) return false;
    schedule.lastFiredAt = input.firedAt;
    return true;
  }

  async recordSuiteRun(input: RecordSuiteRunInput): Promise<SuiteRunRecord> {
    const project = this.getProjectRecord(input.rootPath);
    const record: SuiteRunRecord = {
      id: randomUUID(),
      projectId: project?.id ?? null,
      createdAt: input.createdAt ?? new Date().toISOString(),
      ...input.run,
      runner: input.run.runner ?? null,
      failureDomains: { ...input.run.failureDomains },
      comparison: input.run.comparison ?? null,
      apiReview: input.run.apiReview ?? null,
      firstCause: parseRunFirstCause(input.run.firstCause),
      cases: input.cases.map((entry) => ({ ...entry, jiraIssueKey: entry.jiraIssueKey ?? null }))
    };
    this.suiteRuns.push(record);
    return cloneSuiteRun(record);
  }

  async listSuiteRuns(
    rootPath: string,
    query: {
      taskId?: string;
      caseSetId?: string;
      featureKey?: string;
      platform?: string;
      limit?: number;
    } = {}
  ): Promise<SuiteRunRecord[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    return this.suiteRuns
      .filter((run) => run.projectId === project.id)
      .filter((run) => query.taskId === undefined || run.regressionTaskId === query.taskId)
      .filter((run) => query.caseSetId === undefined || run.caseSetId === query.caseSetId)
      .filter((run) => query.featureKey === undefined || run.featureKey === query.featureKey)
      .filter((run) => query.platform === undefined || run.platform === query.platform)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .slice(0, query.limit ?? 50)
      .map(cloneSuiteRun);
  }

  async markSuiteRunFinishedByRunId(
    rootPath: string,
    runId: string,
    status: "completed" | "failed"
  ): Promise<boolean> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return false;
    let updated = false;
    for (const run of this.suiteRuns) {
      if (run.projectId === project.id && run.runId === runId) {
        run.status = status;
        updated = true;
      }
    }
    return updated;
  }

  async updateCaseVerdict(input: UpdateCaseVerdictInput): Promise<boolean> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return false;
    const run = this.suiteRuns.find(
      (entry) => entry.projectId === project.id && entry.id === input.runId
    );
    if (!run) return false;
    const target = run.cases.find((entry) => entry.caseId === input.caseId);
    if (!target) return false;
    target.verdict = input.verdict;
    target.verdictBy = input.verdictBy ?? null;
    target.verdictAt = input.verdictAt ?? new Date().toISOString();
    target.verdictNote = input.verdictNote ?? null;
    return true;
  }

  async setCaseIssueKey(input: SetCaseIssueKeyInput): Promise<boolean> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return false;
    const run = this.suiteRuns.find(
      (entry) => entry.projectId === project.id && entry.id === input.runId
    );
    if (!run) return false;
    const target = run.cases.find((entry) => entry.caseId === input.caseId);
    if (!target) return false;
    target.jiraIssueKey = input.jiraKey;
    return true;
  }

  async getSuiteRun(rootPath: string, runId: string): Promise<SuiteRunRecord | null> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return null;
    const run = this.suiteRuns.find(
      (entry) => entry.projectId === project.id && entry.id === runId
    );
    return run ? cloneSuiteRun(run) : null;
  }

  async getSuiteRunByManifestPath(
    rootPath: string,
    manifestPath: string
  ): Promise<SuiteRunRecord | null> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return null;
    const run = this.suiteRuns
      .filter((entry) => entry.projectId === project.id && entry.manifestPath === manifestPath)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))[0];
    return run ? cloneSuiteRun(run) : null;
  }

  async listRegisteredManifestPaths(rootPath: string): Promise<string[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    return this.suiteRuns.flatMap((run) =>
      run.projectId === project.id && run.manifestPath !== null ? [run.manifestPath] : []
    );
  }

  async getEarliestRegistrationCreatedAt(
    rootPath: string
  ): Promise<{ runs: string | null; caseSets: string | null }> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return { runs: null, caseSets: null };
    const runTimes = this.suiteRuns
      .filter((run) => run.projectId === project.id)
      .map((run) => run.createdAt);
    const caseSetTimes = this.caseSets
      .filter((set) => set.projectId === project.id)
      .map((set) => set.createdAt);
    return {
      runs: minIso(runTimes),
      caseSets: minIso(caseSetTimes)
    };
  }

  async upsertRunner(input: UpsertRunnerInput): Promise<RunnerRecord> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) throw new Error(`项目未注册：${input.rootPath}`);
    const now = new Date().toISOString();
    const nowMs = Date.now();
    const hostId = input.hostId ?? null;
    const instanceId = input.instanceId ?? null;
    const activeWithinMs = input.activeWithinMs ?? RUNNER_ACTIVE_DEFAULT_MS;
    const hasIdentity = hostId !== null && instanceId !== null;

    let existing = hasIdentity
      ? this.runners.find((entry) => entry.projectId === project.id && entry.hostId === hostId)
      : undefined;
    if (!existing) {
      existing = this.runners.find(
        (entry) => entry.projectId === project.id && entry.name === input.name
      );
    }

    if (!existing) {
      const record: RunnerRecord = {
        id: randomUUID(),
        projectId: project.id,
        name: input.name,
        hostname: input.hostname,
        platforms: [...input.platforms],
        devices: input.devices.map((device) => ({ ...device })),
        tools: { ...input.tools },
        artifactBaseUrl: input.artifactBaseUrl ?? null,
        version: input.version ?? null,
        hostId,
        instanceId,
        lastSeenAt: now,
        createdAt: now
      };
      this.runners.push(record);
      return cloneRunner(record);
    }

    if (hasIdentity) {
      const existingInstanceId = existing.instanceId ?? null;
      if (
        existingInstanceId !== instanceId &&
        isRunnerActive(existing.lastSeenAt, nowMs, activeWithinMs)
      ) {
        throw new RunnerAlreadyActiveError({
          projectId: project.id,
          hostId,
          existingInstanceId,
          incomingInstanceId: instanceId
        });
      }
    }

    existing.hostname = input.hostname;
    existing.platforms = [...input.platforms];
    existing.devices = input.devices.map((device) => ({ ...device }));
    existing.tools = { ...input.tools };
    existing.artifactBaseUrl = input.artifactBaseUrl ?? null;
    existing.version = input.version ?? null;
    existing.hostId = hostId;
    existing.instanceId = instanceId;
    existing.lastSeenAt = now;
    return cloneRunner(existing);
  }

  async listRunners(rootPath: string, limit = 20): Promise<RunnerRecord[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    return this.runners
      .filter((entry) => entry.projectId === project.id)
      .sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : a.lastSeenAt > b.lastSeenAt ? -1 : 0))
      .slice(0, limit)
      .map(cloneRunner);
  }

  async getRunner(rootPath: string, runnerId: string): Promise<RunnerRecord | null> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return null;
    const found = this.runners.find(
      (entry) => entry.projectId === project.id && entry.id === runnerId
    );
    return found ? cloneRunner(found) : null;
  }

  async markRunnerStopped(input: {
    rootPath: string;
    runnerId: string;
    instanceId: string;
    at?: string;
  }): Promise<boolean> {
    const project = this.getProjectRecord(input.rootPath);
    if (!project) return false;
    const runner = this.runners.find(
      (entry) =>
        entry.id === input.runnerId &&
        entry.projectId === project.id &&
        entry.instanceId === input.instanceId
    );
    if (!runner) return false;
    runner.lastSeenAt = input.at ?? STOPPED_RUNNER_SEEN_AT;
    return true;
  }

  async upsertWebRunner(input: UpsertWebRunnerInput): Promise<WebRunnerRecord> {
    const now = input.lastSeenAt ?? new Date().toISOString();
    const activeWithinMs = input.activeWithinMs ?? RUNNER_ACTIVE_DEFAULT_MS;
    const existing = this.webRunners.find((entry) => entry.hostId === input.hostId);
    if (!existing) {
      const record: WebRunnerRecord = {
        id: randomUUID(),
        hostId: input.hostId,
        name: input.name,
        hostname: input.hostname,
        platforms: [...input.platforms],
        devices: input.devices.map((device) => ({ ...device })),
        tools: { ...input.tools },
        artifactBaseUrl: input.artifactBaseUrl,
        version: input.version,
        gateway:
          input.gateway === undefined || input.gateway === null
            ? null
            : { ...input.gateway },
        instanceId: input.instanceId,
        lastSeenAt: now,
        createdAt: now
      };
      this.webRunners.push(record);
      return cloneWebRunner(record);
    }

    if (
      existing.instanceId !== input.instanceId &&
      activeWithinMs > 0 &&
      isRunnerActive(existing.lastSeenAt, Date.now(), activeWithinMs)
    ) {
      throw new WebRunnerAlreadyActiveError({
        hostId: input.hostId,
        existingInstanceId: existing.instanceId,
        incomingInstanceId: input.instanceId
      });
    }

    existing.name = input.name;
    existing.hostname = input.hostname;
    existing.platforms = [...input.platforms];
    existing.devices = input.devices.map((device) => ({ ...device }));
    existing.tools = { ...input.tools };
    existing.artifactBaseUrl = input.artifactBaseUrl;
    existing.version = input.version;
    existing.gateway =
      input.gateway === undefined || input.gateway === null ? null : { ...input.gateway };
    existing.instanceId = input.instanceId;
    existing.lastSeenAt = now;
    return cloneWebRunner(existing);
  }

  async listWebRunners(): Promise<WebRunnerRecord[]> {
    return [...this.webRunners]
      .sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : a.lastSeenAt > b.lastSeenAt ? -1 : 0))
      .map(cloneWebRunner);
  }

  async getWebRunner(hostId: string): Promise<WebRunnerRecord | null> {
    const found = this.webRunners.find((entry) => entry.hostId === hostId);
    return found ? cloneWebRunner(found) : null;
  }

  async markWebRunnerStopped(input: {
    hostId: string;
    instanceId: string;
    at?: string;
  }): Promise<boolean> {
    const runner = this.webRunners.find(
      (entry) => entry.hostId === input.hostId && entry.instanceId === input.instanceId
    );
    if (!runner) return false;
    runner.lastSeenAt = input.at ?? STOPPED_RUNNER_SEEN_AT;
    return true;
  }

  async upsertHost(input: UpsertHostInput): Promise<HostRecord> {
    const now = new Date().toISOString();
    const existing = this.hosts.find((host) => host.id === input.id);
    if (existing) {
      if (input.hostname !== undefined) existing.hostname = input.hostname;
      if (input.hardwareId !== undefined) existing.hardwareId = input.hardwareId;
      if (input.username !== undefined) existing.username = input.username;
      if (input.osPlatform !== undefined) existing.osPlatform = input.osPlatform;
      if (input.osVersion !== undefined) existing.osVersion = input.osVersion;
      if (input.arch !== undefined) existing.arch = input.arch;
      if (input.identitySource !== undefined) existing.identitySource = input.identitySource;
      if (input.kind !== undefined) existing.kind = input.kind;
      if (input.capabilities !== undefined) existing.capabilities = [...input.capabilities];
      if (input.env !== undefined) existing.env = { ...input.env };
      if (input.envAt !== undefined) existing.envAt = input.envAt;
      if (input.ipPrimary !== undefined) existing.ipPrimary = input.ipPrimary;
      if (input.clientSeenAt !== undefined) {
        existing.clientSeenAt = maxIso(existing.clientSeenAt, input.clientSeenAt);
      }
      if (input.runnerSeenAt !== undefined) {
        existing.runnerSeenAt = maxIso(existing.runnerSeenAt, input.runnerSeenAt);
      }
      existing.lastSeenAt = maxIso(existing.lastSeenAt, existing.clientSeenAt, existing.runnerSeenAt);
      return cloneHost(existing);
    }
    const record: HostRecord = {
      id: input.id,
      hardwareId: input.hardwareId ?? null,
      hostname: input.hostname ?? "",
      username: input.username ?? null,
      osPlatform: input.osPlatform ?? "other",
      osVersion: input.osVersion ?? null,
      arch: input.arch ?? null,
      identitySource: input.identitySource ?? "file",
      kind: input.kind ?? "other",
      capabilities: [...(input.capabilities ?? [])],
      env: { ...(input.env ?? {}) },
      envAt: input.envAt ?? null,
      ipPrimary: input.ipPrimary ?? null,
      label: null,
      owner: null,
      expectedOs: null,
      expectedHostname: null,
      registeredAt: null,
      registeredBy: null,
      clientSeenAt: input.clientSeenAt ?? null,
      runnerSeenAt: input.runnerSeenAt ?? null,
      lastSeenAt: input.firstSeenAt ?? now,
      queuePaused: false,
      queuePausedAt: null,
      queuePausedBy: null,
      firstSeenAt: input.firstSeenAt ?? now,
      createdAt: input.createdAt ?? now
    };
    record.lastSeenAt = maxIso(
      record.lastSeenAt,
      record.clientSeenAt,
      record.runnerSeenAt
    );
    this.hosts.push(record);
    return cloneHost(record);
  }

  async getHost(id: string): Promise<HostRecord | null> {
    const found = this.hosts.find((host) => host.id === id);
    return found ? cloneHost(found) : null;
  }

  async listHosts(): Promise<HostRecord[]> {
    return [...this.hosts]
      .sort((a, b) => (a.lastSeenAt < b.lastSeenAt ? 1 : a.lastSeenAt > b.lastSeenAt ? -1 : 0))
      .map(cloneHost);
  }

  async updateHostRegistration(input: {
    id: string;
    label?: string | null;
    owner?: string | null;
    expectedOs?: string | null;
    expectedHostname?: string | null;
    registeredBy: string;
  }): Promise<HostRecord | null> {
    const host = this.hosts.find((entry) => entry.id === input.id);
    if (!host) return null;
    if (input.label !== undefined) host.label = input.label;
    if (input.owner !== undefined) host.owner = input.owner;
    if (input.expectedOs !== undefined) host.expectedOs = input.expectedOs;
    if (input.expectedHostname !== undefined) host.expectedHostname = input.expectedHostname;
    host.registeredAt = new Date().toISOString();
    host.registeredBy = input.registeredBy;
    return cloneHost(host);
  }

  async upsertHostAddresses(input: {
    hostId: string;
    addresses: HostAddressInput[];
    at?: string;
    maxPerSource?: number;
  }): Promise<void> {
    const at = input.at ?? new Date().toISOString();
    const maxPerSource = input.maxPerSource ?? 20;
    for (const address of input.addresses) {
      const existing = this.hostAddresses.find(
        (row) =>
          row.hostId === input.hostId &&
          row.source === address.source &&
          row.iface === address.iface &&
          row.address === address.address
      );
      if (existing) {
        existing.lastSeenAt = maxIso(existing.lastSeenAt, at);
      } else {
        this.hostAddresses.push({
          hostId: input.hostId,
          source: address.source,
          iface: address.iface,
          family: address.family,
          address: address.address,
          firstSeenAt: at,
          lastSeenAt: at
        });
      }
    }
    if (maxPerSource > 0) {
      const bySource = new Map<string, HostAddressRecord[]>();
      for (const row of this.hostAddresses) {
        if (row.hostId !== input.hostId) continue;
        const bucket = bySource.get(row.source) ?? [];
        bucket.push(row);
        bySource.set(row.source, bucket);
      }
      const keep = new Set<HostAddressRecord>();
      for (const rows of bySource.values()) {
        rows.sort(
          (a, b) =>
            (a.lastSeenAt < b.lastSeenAt ? 1 : a.lastSeenAt > b.lastSeenAt ? -1 : 0) ||
            a.address.localeCompare(b.address) ||
            a.iface.localeCompare(b.iface)
        );
        for (const row of rows.slice(0, maxPerSource)) keep.add(row);
      }
      replaceInPlace(
        this.hostAddresses,
        this.hostAddresses.filter((row) => row.hostId !== input.hostId || keep.has(row))
      );
    }
  }

  async listHostAddresses(hostId: string): Promise<HostAddressRecord[]> {
    return this.hostAddresses
      .filter((row) => row.hostId === hostId)
      .sort(
        (a, b) =>
          b.lastSeenAt.localeCompare(a.lastSeenAt) || a.address.localeCompare(b.address)
      )
      .map(cloneHostAddress);
  }

  async touchHostSession(input: {
    id: string;
    hostId: string;
    projectId: string | null;
    rootPath: string;
    username: string | null;
    client: string | null;
    clientVersion: string | null;
    pid: number | null;
    at?: string;
  }): Promise<HostSessionRecord> {
    const at = input.at ?? new Date().toISOString();
    const existing = this.hostSessions.find((session) => session.id === input.id);
    if (existing) {
      existing.lastSeenAt = maxIso(existing.lastSeenAt, at);
      existing.endedAt = null;
      return cloneHostSession(existing);
    }
    const record: HostSessionRecord = {
      id: input.id,
      hostId: input.hostId,
      projectId: input.projectId,
      rootPath: input.rootPath,
      username: input.username,
      client: input.client,
      clientVersion: input.clientVersion,
      pid: input.pid,
      startedAt: at,
      lastSeenAt: at,
      endedAt: null
    };
    this.hostSessions.push(record);
    return cloneHostSession(record);
  }

  async endHostSession(id: string, at?: string): Promise<boolean> {
    const session = this.hostSessions.find((entry) => entry.id === id);
    if (!session) return false;
    session.endedAt = at ?? new Date().toISOString();
    return true;
  }

  async listHostSessions(
    hostId: string,
    options: { limit?: number; onlineWithinMs?: number; now?: number } = {}
  ): Promise<HostSessionRecord[]> {
    const nowMs = options.now ?? Date.now();
    const cutoff =
      options.onlineWithinMs === undefined
        ? null
        : new Date(nowMs - options.onlineWithinMs).toISOString();
    const rows = this.hostSessions
      .filter((session) => session.hostId === hostId && session.endedAt === null)
      .filter((session) => cutoff === null || session.lastSeenAt > cutoff)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || b.id.localeCompare(a.id));
    return (options.limit === undefined ? rows : rows.slice(0, options.limit)).map(
      cloneHostSession
    );
  }

  async pruneHostSessions(
    input: { now?: number; retentionDays?: number; hostId?: string | null } = {}
  ): Promise<number> {
    const retentionDays = input.retentionDays ?? hostSessionRetentionDaysFrom(this.env);
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    const hostId = input.hostId !== undefined ? input.hostId : this.hostId;
    const cutoff = new Date(
      (input.now ?? Date.now()) - retentionDays * 86_400_000
    ).toISOString();
    const kept = this.hostSessions.filter((session) => {
      if (session.endedAt === null) return true;
      if (hostId !== null && session.hostId !== hostId) return true;
      const lastActivity =
        session.endedAt > session.lastSeenAt ? session.endedAt : session.lastSeenAt;
      return lastActivity >= cutoff;
    });
    const removed = this.hostSessions.length - kept.length;
    if (removed > 0) replaceInPlace(this.hostSessions, kept);
    return removed;
  }

  async setHostQueuePaused(input: {
    hostId: string;
    paused: boolean;
    by: string;
    at?: string;
  }): Promise<HostRecord | null> {
    const host = this.hosts.find((entry) => entry.id === input.hostId);
    if (!host) return null;
    host.queuePaused = input.paused;
    host.queuePausedAt = input.paused ? input.at ?? new Date().toISOString() : null;
    host.queuePausedBy = input.paused ? input.by : null;
    return cloneHost(host);
  }

  async acquireDeviceLeases(input: AcquireDeviceLeasesInput): Promise<AcquireDeviceLeasesResult> {
    const ttlMs = input.ttlMs ?? deviceLeaseTtlMs();
    const at = input.at ?? new Date().toISOString();
    const nowMs = Date.parse(at);
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    const serials = [...new Set(input.serials)];
    if (serials.length === 0) return { ok: true, leases: [] };
    const busy = serials.filter((serial) => {
      const lease = this.deviceLeases.find(
        (entry) => entry.hostId === input.hostId && entry.serial === serial
      );
      if (lease === undefined || lease.taskId === input.taskId) return false;
      return Date.parse(lease.expiresAt) > nowMs;
    });
    if (busy.length > 0) return { ok: false, busy };
    replaceInPlace(
      this.deviceLeases,
      this.deviceLeases.filter(
        (entry) =>
          !(
            entry.hostId === input.hostId &&
            serials.includes(entry.serial) &&
            (entry.taskId === input.taskId || !(Date.parse(entry.expiresAt) > nowMs))
          )
      )
    );
    const leases = serials.map((serial) => ({
      hostId: input.hostId,
      serial,
      taskId: input.taskId,
      projectId: input.projectId ?? null,
      acquiredAt: at,
      renewAt: at,
      expiresAt
    }));
    this.deviceLeases.push(...leases);
    return { ok: true, leases: leases.map((lease) => ({ ...lease })) };
  }

  async renewDeviceLeases(input: RenewDeviceLeasesInput): Promise<number> {
    const ttlMs = input.ttlMs ?? deviceLeaseTtlMs();
    const at = input.at ?? new Date().toISOString();
    const expiresAt = new Date(Date.parse(at) + ttlMs).toISOString();
    const serials = new Set(input.serials);
    let renewed = 0;
    for (const lease of this.deviceLeases) {
      if (
        lease.hostId !== input.hostId ||
        lease.taskId !== input.taskId ||
        !serials.has(lease.serial)
      ) {
        continue;
      }
      lease.renewAt = at;
      lease.expiresAt = expiresAt;
      renewed += 1;
    }
    return renewed;
  }

  async releaseDeviceLeases(input: {
    hostId: string;
    taskId: string;
    serials?: string[];
  }): Promise<number> {
    const serials = input.serials === undefined ? null : new Set(input.serials);
    const before = this.deviceLeases.length;
    replaceInPlace(
      this.deviceLeases,
      this.deviceLeases.filter(
        (lease) =>
          !(
            lease.hostId === input.hostId &&
            lease.taskId === input.taskId &&
            (serials === null || serials.has(lease.serial))
          )
      )
    );
    return before - this.deviceLeases.length;
  }

  async listDeviceLeases(input: { hostId?: string } = {}): Promise<DeviceLeaseRecord[]> {
    const hostId = input.hostId ?? this.hostId;
    return this.deviceLeases
      .filter((lease) => hostId === null || lease.hostId === hostId)
      .map((lease) => ({ ...lease }));
  }

  async ping(): Promise<boolean> {
    return true;
  }

  async recordUsageEvent(
    rootPath: string,
    input: RecordUsageEventInput,
    policy: UsagePrunePolicy = {}
  ): Promise<UsageEventRecord> {
    const project = this.getProjectRecord(rootPath);
    const record = buildUsageEvent(input, project?.id ?? null);
    this.usageEvents.push(record);
    this.pruneUsageEvents(record.projectId, policy);
    return cloneUsageEvent(record);
  }

  async listUsageEvents(rootPath: string, query: UsageEventQuery = {}): Promise<UsageEventRecord[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    return this.usageEvents
      .filter((event) => event.projectId === project.id)
      .filter((event) => !query.tool || event.tool === query.tool)
      .filter((event) => !query.status || (query.status === "ok" ? event.ok : !event.ok))
      .filter((event) => !query.since || event.at >= query.since)
      .filter((event) => !query.until || event.at <= query.until)
      .sort(byNewestUsageEvent)
      .slice(0, normalizeUsageLimit(query.limit))
      .map(cloneUsageEvent);
  }

  async recordAudit(rootPath: string, input: AuditEventInput): Promise<AuditEventRecord> {
    const record = buildAuditEvent(rootPath, input);
    this.auditEvents.push(record);
    return cloneAuditEvent(record);
  }

  async recordProjectEvent(
    rootPath: string,
    input: ProjectEventInput
  ): Promise<RecordProjectEventResult> {
    const project = this.getProjectRecord(rootPath);
    if (!project) throw new Error(`MemoryStore: project not registered: ${rootPath}`);
    const hash = payloadHash(input.payload);
    const existing = this.projectEvents.find(
      (event) => event.projectId === project.id && event.eventId === input.eventId
    );
    if (existing) {
      return {
        record: cloneProjectEvent(existing),
        duplicate: true,
        payloadMismatch: existing.payloadSha256 !== hash
      };
    }
    const seq = (this.projectEventSeq.get(rootPath) ?? 0) + 1;
    this.projectEventSeq.set(rootPath, seq);
    const receivedAt = new Date().toISOString();
    const record: ProjectEventRecord = {
      seq,
      id: randomUUID(),
      projectId: project.id,
      hostId: project.hostId,
      eventId: input.eventId,
      type: input.type,
      source: input.source ?? "project",
      runId: input.runId ?? null,
      caseId: input.caseId ?? null,
      step: input.step ?? null,
      status: input.status ?? null,
      at: input.at ?? receivedAt,
      receivedAt,
      payload: input.payload ?? null,
      payloadSha256: hash,
      payloadBytes: payloadBytes(input.payload),
      consumedAt: null
    };
    this.projectEvents.push(record);
    return { record: cloneProjectEvent(record), duplicate: false, payloadMismatch: false };
  }

  async listProjectEvents(
    rootPath: string,
    query: ProjectEventQuery = {}
  ): Promise<ProjectEventRecord[]> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return [];
    const since = query.since === undefined ? null : normalizeSince(query.since);
    if (query.since !== undefined && since === null) throw new Error("invalid since");
    const afterSeq = query.afterSeq === undefined ? null : query.afterSeq;
    if (afterSeq !== null && (!Number.isInteger(afterSeq) || afterSeq < 0)) {
      throw new Error("invalid afterSeq");
    }
    const includePayload = query.includePayload === true;
    const limit = includePayload ? 50 : 200;
    const requested = query.limit ?? 50;
    const capped = Math.max(1, Math.min(Number.isFinite(requested) ? requested : 50, limit));
    const order = query.order === "asc" ? "asc" : "desc";
    return this.projectEvents
      .filter((event) => event.projectId === project.id)
      .filter((event) => !query.runId || event.runId === query.runId)
      .filter((event) => !query.caseId || event.caseId === query.caseId)
      .filter((event) => !query.type || event.type === query.type)
      .filter((event) => !query.status || event.status === query.status)
      .filter((event) => afterSeq === null || event.seq > afterSeq)
      .filter(
        (event) =>
          query.consumed === undefined || (event.consumedAt !== null) === query.consumed
      )
      .filter((event) => since === null || event.receivedAt > since)
      .sort((left, right) =>
        order === "asc"
          ? left.receivedAt.localeCompare(right.receivedAt) || left.seq - right.seq
          : right.receivedAt.localeCompare(left.receivedAt) || right.seq - left.seq
      )
      .slice(0, capped)
      .map((event) => cloneProjectEvent(event, !includePayload));
  }

  async markProjectEventsConsumed(
    rootPath: string,
    eventIds: string[],
    consumedAt: string = new Date().toISOString()
  ): Promise<number> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return 0;
    const ids = new Set(eventIds);
    let changed = 0;
    for (const event of this.projectEvents) {
      if (event.projectId !== project.id || !ids.has(event.eventId) || event.consumedAt !== null) {
        continue;
      }
      event.consumedAt = consumedAt;
      changed += 1;
    }
    return changed;
  }

  async countProjectEvents(rootPath: string): Promise<number> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return 0;
    return this.projectEvents.filter((event) => event.projectId === project.id).length;
  }

  async pruneProjectEvents(rootPath: string): Promise<number> {
    const project = this.getProjectRecord(rootPath);
    if (!project) return 0;
    const policy = eventRetentionPolicy();
    const cutoff = eventCutoffIso(policy.days);
    const before = this.projectEvents.length;
    let kept = this.projectEvents.filter(
      (event) => event.projectId !== project.id || event.receivedAt >= cutoff
    );
    const remaining = kept
      .filter((event) => event.projectId === project.id)
      .sort((left, right) => left.seq - right.seq);
    const overflow = Math.max(0, remaining.length - policy.max);
    if (overflow > 0) {
      const remove = new Set(remaining.slice(0, overflow).map((event) => event.id));
      kept = kept.filter((event) => !remove.has(event.id));
    }
    replaceInPlace(this.projectEvents, kept);
    return before - this.projectEvents.length;
  }

  async listAudit(rootPath: string, query: AuditQuery = {}): Promise<AuditEventRecord[]> {
    const offset =
      typeof query.offset === "number" && Number.isFinite(query.offset) && query.offset > 0
        ? Math.floor(query.offset)
        : 0;
    return this.auditEvents
      .filter((event) => event.rootPath === rootPath)
      .filter((event) => !query.domain || event.domain === query.domain)
      .filter((event) => !query.result || event.result === query.result)
      .filter((event) => !query.since || event.at >= query.since)
      .filter((event) => {
        if (!query.q) return true;
        const needle = query.q.toLowerCase();
        return [event.action, event.summary, event.actor ?? "", JSON.stringify(event.refs ?? {})]
          .join("\n")
          .toLowerCase()
          .includes(needle);
      })
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
      .slice(offset, offset + normalizeAuditLimit(query.limit))
      .map(cloneAuditEvent);
  }

  async listProjects(): Promise<ProjectRecord[]> {
    return [...this.projects.values()]
      .sort(
        (a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt) || a.name.localeCompare(b.name)
      )
      .map((project) => ({ ...project }));
  }

  async adoptProjectHost(input: { projectId: string; hostId: string }): Promise<boolean> {
    const entry = [...this.projects.entries()].find(([, project]) => project.id === input.projectId);
    if (!entry) return false;
    const [key, project] = entry;
    if (project.hostId !== null) return false;
    const targetKey = projectKey(input.hostId, project.rootPath);
    if (this.projects.has(targetKey)) return false;
    this.projects.delete(key);
    project.hostId = input.hostId;
    this.projects.set(targetKey, project);
    return true;
  }

  async createWebProject(input: {
    rootPath: string;
    name: string;
    normalizedName: string;
    platforms: string[];
    appPackage?: string | null;
    customerName?: string | null;
    owner?: string | null;
    projectId?: string | null;
  }): Promise<WebProjectRecord> {
    const projectId =
      input.projectId !== undefined
        ? input.projectId
        : (this.getProjectRecord(input.rootPath)?.id ?? null);
    const existing = this.webProjects.find(
      (entry) => entry.normalizedName === input.normalizedName
    );
    if (existing) {
      throw new Error(`同名 Web 项目已存在：${input.normalizedName}`);
    }
    const record: WebProjectRecord = {
      id: randomUUID(),
      projectId,
      rootPath: input.rootPath,
      name: input.name,
      normalizedName: input.normalizedName,
      platforms: [...input.platforms],
      appPackage: input.appPackage ?? null,
      customerName: input.customerName ?? null,
      owner: input.owner ?? null,
      status: "active",
      createdAt: new Date().toISOString()
    };
    this.webProjects.push(record);
    return cloneWebProject(record);
  }

  async getWebProject(rootPath: string): Promise<WebProjectRecord | null> {
    const found = this.webProjects.find((entry) => entry.rootPath === rootPath);
    return found ? cloneWebProject(found) : null;
  }

  async listWebProjects(): Promise<WebProjectRecord[]> {
    return [...this.webProjects]
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .map(cloneWebProject);
  }

  async archiveWebProject(rootPath: string, _at: string): Promise<boolean> {
    const found = this.webProjects.find((entry) => entry.rootPath === rootPath);
    if (!found) return false;
    found.status = "archived";
    return true;
  }

  async deleteWebProject(rootPath: string): Promise<boolean> {
    const index = this.webProjects.findIndex((entry) => entry.rootPath === rootPath);
    if (index < 0) return false;
    this.webProjects.splice(index, 1);
    return true;
  }

  async linkWebProjectProjectId(rootPath: string, projectId: string): Promise<boolean> {
    const found = this.webProjects.find((entry) => entry.rootPath === rootPath);
    if (!found) return false;
    found.projectId = projectId;
    return true;
  }

  async createWebAsset(input: CreateWebAssetInput): Promise<WebAssetRecord> {
    const dedupeKey =
      typeof input.dedupeKey === "string" && input.dedupeKey.trim() !== ""
        ? input.dedupeKey.trim()
        : null;
    const dedupeMapKey =
      dedupeKey === null
        ? null
        : `${this.hostId ?? ""}\u0000${input.rootPath}\u0000${input.kind}\u0000${dedupeKey}`;
    if (dedupeMapKey !== null) {
      const existingId = this.webAssetDedupe.get(dedupeMapKey);
      if (existingId !== undefined) {
        const existing = this.webAssets.find((asset) => asset.id === existingId);
        if (existing !== undefined) return cloneWebAsset(existing);
      }
    }
    const projectId =
      input.projectId !== undefined
        ? input.projectId
        : (this.getProjectRecord(input.rootPath)?.id ?? null);
    const version =
      this.webAssets
        .filter((asset) => asset.rootPath === input.rootPath && asset.kind === input.kind)
        .reduce((max, asset) => Math.max(max, asset.version), 0) + 1;
    const record: WebAssetRecord = {
      id: input.id?.trim() || randomUUID(),
      projectId,
      rootPath: input.rootPath,
      kind: input.kind,
      version,
      filename: input.filename,
      sha256: input.sha256,
      size: input.size,
      storagePath: input.storagePath,
      uploadedBy: input.uploadedBy ?? null,
      createdAt: input.createdAt ?? new Date().toISOString(),
      archivedAt: null,
      metadata: input.metadata ? cloneMetadata(input.metadata) : {}
    };
    this.webAssets.push(record);
    if (dedupeMapKey !== null) this.webAssetDedupe.set(dedupeMapKey, record.id);
    return cloneWebAsset(record);
  }

  async listWebAssets(
    rootPath: string,
    kind?: WebAssetKind,
    options: { includeArchived?: boolean } = {}
  ): Promise<WebAssetRecord[]> {
    return this.webAssets
      .filter(
        (asset) =>
          asset.rootPath === rootPath &&
          (kind === undefined || asset.kind === kind) &&
          (options.includeArchived === true || (asset.archivedAt ?? null) === null)
      )
      .sort((left, right) => right.version - left.version || right.id.localeCompare(left.id))
      .map(cloneWebAsset);
  }

  async getWebAsset(rootPath: string, id: string): Promise<WebAssetRecord | null> {
    const found = this.webAssets.find(
      (asset) => asset.rootPath === rootPath && asset.id === id
    );
    return found ? cloneWebAsset(found) : null;
  }

  async setWebAssetArchived(rootPath: string, id: string, archived: boolean): Promise<boolean> {
    const found = this.webAssets.find(
      (asset) => asset.rootPath === rootPath && asset.id === id
    );
    if (found === undefined) return false;
    found.archivedAt = archived ? (found.archivedAt ?? new Date().toISOString()) : null;
    return true;
  }

  async deleteWebAsset(rootPath: string, id: string): Promise<WebAssetRecord | null> {
    const index = this.webAssets.findIndex(
      (asset) => asset.rootPath === rootPath && asset.id === id
    );
    if (index < 0) return null;
    const [removed] = this.webAssets.splice(index, 1);
    for (const [key, value] of this.webAssetDedupe) {
      if (value === id) this.webAssetDedupe.delete(key);
    }
    return removed === undefined ? null : cloneWebAsset(removed);
  }

  async saveExcelMapping(input: SaveExcelMappingInput): Promise<ExcelMappingRecord> {
    const existing = this.excelMappings.find(
      (mapping) =>
        mapping.rootPath === input.rootPath &&
        mapping.assetId === input.assetId &&
        mapping.headerFingerprint === input.headerFingerprint
    );
    if (existing) {
      existing.sheetName = input.sheetName;
      existing.columnMap = { ...input.columnMap };
      existing.createdBy = input.createdBy ?? null;
      return cloneExcelMapping(existing);
    }
    const record: ExcelMappingRecord = {
      id: randomUUID(),
      rootPath: input.rootPath,
      assetId: input.assetId,
      sheetName: input.sheetName,
      headerFingerprint: input.headerFingerprint,
      columnMap: { ...input.columnMap },
      createdBy: input.createdBy ?? null,
      createdAt: new Date().toISOString()
    };
    this.excelMappings.push(record);
    return cloneExcelMapping(record);
  }

  async findExcelMapping(
    rootPath: string,
    assetId: string,
    headerFingerprint: string
  ): Promise<ExcelMappingRecord | null> {
    const found = this.excelMappings.find(
      (mapping) =>
        mapping.rootPath === rootPath &&
        mapping.assetId === assetId &&
        mapping.headerFingerprint === headerFingerprint
    );
    return found ? cloneExcelMapping(found) : null;
  }

  async listExcelMappings(rootPath: string, assetId?: string): Promise<ExcelMappingRecord[]> {
    return this.excelMappings
      .filter(
        (mapping) =>
          mapping.rootPath === rootPath &&
          (assetId === undefined || mapping.assetId === assetId)
      )
      .sort(
        (left, right) =>
          right.createdAt.localeCompare(left.createdAt) || right.id.localeCompare(left.id)
      )
      .map(cloneExcelMapping);
  }

  async recordExcelWriteback(input: RecordExcelWritebackInput): Promise<ExcelWritebackRecord> {
    const record: ExcelWritebackRecord = {
      id: randomUUID(),
      projectId: this.getProjectRecord(input.rootPath)?.id ?? null,
      rootPath: input.rootPath,
      assetId: input.assetId,
      sheetName: input.sheetName,
      jobId: input.jobId ?? null,
      caseId: input.caseId,
      columnKey: input.columnKey,
      cellRef: input.cellRef,
      value: input.value,
      actor: input.actor ?? null,
      writtenAt: input.writtenAt ?? new Date().toISOString(),
      status: input.status ?? "confirmed"
    };
    this.excelWritebacks.push(record);
    return cloneExcelWriteback(record);
  }

  async listPendingExcelWriteback(
    rootPath: string,
    assetId: string
  ): Promise<ExcelWritebackRecord[]> {
    return this.excelWritebacks
      .filter(
        (record) =>
          record.rootPath === rootPath &&
          record.assetId === assetId &&
          record.status === "pending"
      )
      .sort(
        (left, right) =>
          right.writtenAt.localeCompare(left.writtenAt) || right.id.localeCompare(left.id)
      )
      .map(cloneExcelWriteback);
  }

  async confirmExcelWriteback(rootPath: string, id: string): Promise<boolean> {
    const record = this.excelWritebacks.find(
      (entry) => entry.id === id && entry.rootPath === rootPath && entry.status === "pending"
    );
    if (record === undefined) return false;
    record.status = "confirmed";
    return true;
  }

  async deleteExcelWriteback(rootPath: string, id: string): Promise<boolean> {
    const index = this.excelWritebacks.findIndex(
      (entry) => entry.id === id && entry.rootPath === rootPath && entry.status === "pending"
    );
    if (index === -1) return false;
    this.excelWritebacks.splice(index, 1);
    return true;
  }

  async lastExcelWriteback(
    rootPath: string,
    assetId: string,
    cellRef: string
  ): Promise<ExcelWritebackRecord | null> {
    let latest: ExcelWritebackRecord | null = null;
    for (const record of this.excelWritebacks) {
      if (
        record.rootPath !== rootPath ||
        record.assetId !== assetId ||
        record.cellRef !== cellRef ||
        record.status !== "confirmed"
      ) {
        continue;
      }
      // 追加顺序即写入顺序，同刻（>=）后写入覆盖前一条。
      if (latest === null || record.writtenAt >= latest.writtenAt) latest = record;
    }
    return latest ? cloneExcelWriteback(latest) : null;
  }

  async lastExcelWritebackByCellKey(
    rootPath: string,
    assetId: string,
    sheetName: string,
    caseId: string,
    columnKey: string
  ): Promise<ExcelWritebackRecord | null> {
    let latest: ExcelWritebackRecord | null = null;
    for (const record of this.excelWritebacks) {
      if (
        record.rootPath !== rootPath ||
        record.assetId !== assetId ||
        record.sheetName !== sheetName ||
        record.caseId !== caseId ||
        record.columnKey !== columnKey ||
        record.status !== "confirmed"
      ) {
        continue;
      }
      if (latest === null || record.writtenAt >= latest.writtenAt) latest = record;
    }
    return latest ? cloneExcelWriteback(latest) : null;
  }

  usageEventCount(): number {
    return this.usageEvents.length;
  }

  exportState(): MemoryStoreState {
    return {
      projects: [...this.projects.values()].map((project) => ({ ...project })),
      llms: [...this.llms.entries()].map(([rootPath, entries]) => ({
        rootPath,
        entries: entries.map((entry) => ({ ...entry }))
      })),
      modelCaches: [...this.modelCaches.entries()].map(([key, record]) => ({
        key,
        record: { ...record, models: [...record.models] }
      })),
      tasks: this.tasks.map((task) => ({ ...task })),
      usageEvents: this.usageEvents.map(cloneUsageEvent),
      caseSets: this.caseSets.map(cloneCaseSet),
      regressionTasks: this.regressionTasks.map(cloneRegressionTask),
      suiteRuns: this.suiteRuns.map(cloneSuiteRun),
      runners: this.runners.map(cloneRunner),
      webRunners: this.webRunners.map(cloneWebRunner),
      schedules: this.schedules.map(cloneSchedule),
      auditEvents: this.auditEvents.map(cloneAuditEvent),
      hosts: this.hosts.map(cloneHost),
      hostAddresses: this.hostAddresses.map(cloneHostAddress),
      hostSessions: this.hostSessions.map(cloneHostSession),
      deviceLeases: this.deviceLeases.map((lease) => ({ ...lease })),
      webProjects: this.webProjects.map(cloneWebProject),
      webAssets: this.webAssets.map(cloneWebAsset),
      excelMappings: this.excelMappings.map(cloneExcelMapping),
      excelWritebacks: this.excelWritebacks.map(cloneExcelWriteback),
      poolTokens: this.poolTokens.map(clonePoolToken),
      poolPrices: this.poolPrices.map(clonePrice),
      poolUsage: this.poolUsage.map(cloneUsage),
      poolCounters: [...this.poolCounters.values()].map((counter) => ({ ...counter })),
      poolReservations: this.poolReservations.map(cloneReservation)
    };
  }

  importState(data: Partial<MemoryStoreState>): void {
    if (data.projects) {
      this.projects = new Map(
        data.projects.map((project) => [
          projectKey(project.hostId ?? null, project.rootPath),
          { ...project }
        ])
      );
    }
    if (data.llms) {
      this.llms = new Map(
        data.llms.map((bucket) => [bucket.rootPath, bucket.entries.map(cloneProjectLlm)])
      );
    }
    if (data.modelCaches) {
      this.modelCaches = new Map(
        data.modelCaches.map((entry) => [entry.key, { ...entry.record, models: [...entry.record.models] }])
      );
    }
    if (data.tasks) this.tasks = data.tasks.map((task) => ({ ...task }));
    if (data.usageEvents) this.usageEvents = data.usageEvents.map(cloneUsageEvent);
    if (data.caseSets) this.caseSets = data.caseSets.map(cloneCaseSet);
    if (data.regressionTasks) this.regressionTasks = data.regressionTasks.map(cloneRegressionTask);
    if (data.suiteRuns) this.suiteRuns = data.suiteRuns.map(cloneSuiteRun);
    if (data.runners) this.runners = data.runners.map(cloneRunner);
    if (data.webRunners) this.webRunners = data.webRunners.map(cloneWebRunner);
    if (data.schedules) this.schedules = data.schedules.map(cloneSchedule);
    if (data.auditEvents) this.auditEvents = data.auditEvents.map(cloneAuditEvent);
    if (data.hosts) this.hosts = data.hosts.map(cloneHost);
    if (data.hostAddresses) this.hostAddresses = data.hostAddresses.map(cloneHostAddress);
    if (data.hostSessions) this.hostSessions = data.hostSessions.map(cloneHostSession);
    if (data.deviceLeases) this.deviceLeases = data.deviceLeases.map((lease) => ({ ...lease }));
    if (data.webProjects) this.webProjects = data.webProjects.map(cloneWebProject);
    if (data.webAssets) this.webAssets = data.webAssets.map(cloneWebAsset);
    if (data.excelMappings) this.excelMappings = data.excelMappings.map(cloneExcelMapping);
    if (data.excelWritebacks) {
      this.excelWritebacks = data.excelWritebacks.map(cloneExcelWriteback);
    }
    if (data.poolTokens) this.poolTokens = data.poolTokens.map(clonePoolToken);
    if (data.poolPrices) this.poolPrices = data.poolPrices.map(clonePrice);
    if (data.poolUsage) this.poolUsage = data.poolUsage.map(cloneUsage);
    if (data.poolCounters) {
      this.poolCounters = new Map(
        data.poolCounters.map((counter) => [counterKey(counter.poolTokenId, counter.periodKey), { ...counter }])
      );
    }
    if (data.poolReservations) {
      this.poolReservations = data.poolReservations.map(cloneReservation);
    }
  }

  private pruneUsageEvents(projectId: string | null, policy: UsagePrunePolicy): void {
    const inBucket = (event: UsageEventRecord): boolean => event.projectId === projectId;
    const retentionDays = policy.retentionDays ?? 0;
    if (retentionDays > 0) {
      const cutoff = retentionCutoffIso(retentionDays);
      replaceInPlace(
        this.usageEvents,
        this.usageEvents.filter((event) => !inBucket(event) || event.at >= cutoff)
      );
    }
    const maxEvents = policy.maxEvents ?? 0;
    if (maxEvents > 0) {
      const keep = new Set(
        this.usageEvents
          .filter(inBucket)
          .sort(byNewestUsageEvent)
          .slice(0, maxEvents)
          .map((event) => event.id)
      );
      replaceInPlace(
        this.usageEvents,
        this.usageEvents.filter((event) => !inBucket(event) || keep.has(event.id))
      );
    }
  }

  async close(): Promise<void> {
    /* nothing to do */
  }

  async listLlmPoolTokens(): Promise<LlmPoolTokenRecord[]> {
    return [...this.poolTokens]
      .sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name))
      .map(clonePoolToken);
  }

  async getLlmPoolToken(id: string): Promise<LlmPoolTokenRecord | null> {
    const found = this.poolTokens.find((token) => token.id === id);
    return found === undefined ? null : clonePoolToken(found);
  }

  async upsertLlmPoolToken(input: UpsertLlmPoolTokenInput): Promise<LlmPoolTokenRecord> {
    const now = input.at ?? new Date().toISOString();
    let existing = input.id !== undefined ? this.poolTokens.find((t) => t.id === input.id) : undefined;
    if (existing === undefined) {
      existing = this.poolTokens.find((t) => t.name === input.name);
    }
    let record: LlmPoolTokenRecord;
    if (existing !== undefined) {
      existing.name = input.name;
      existing.provider = input.provider;
      existing.baseUrl = input.baseUrl;
      if (input.apiKey !== undefined) existing.apiKey = input.apiKey;
      if (input.keyEnv !== undefined) existing.keyEnv = input.keyEnv;
      if (input.modelAllowlist !== undefined) existing.modelAllowlist = [...input.modelAllowlist];
      if (input.status !== undefined) existing.status = input.status;
      if (input.priority !== undefined) existing.priority = input.priority;
      if (input.budgetPeriod !== undefined) existing.budgetPeriod = input.budgetPeriod;
      if (input.budgetLimitMicros !== undefined) existing.budgetLimitMicros = input.budgetLimitMicros;
      if (input.budgetLimitTokens !== undefined) existing.budgetLimitTokens = input.budgetLimitTokens;
      if (input.currency !== undefined) existing.currency = input.currency;
      if (input.maxConcurrency !== undefined) existing.maxConcurrency = input.maxConcurrency;
      if (input.supportsStreamUsage !== undefined) {
        existing.supportsStreamUsage = input.supportsStreamUsage;
      }
      if (input.lastValidatedAt !== undefined) existing.lastValidatedAt = input.lastValidatedAt;
      if (input.lastError !== undefined) existing.lastError = input.lastError;
      if (input.createdBy !== undefined) existing.createdBy = input.createdBy;
      existing.updatedAt = now;
      record = existing;
    } else {
      record = {
        id: input.id ?? randomUUID(),
        name: input.name,
        provider: input.provider,
        baseUrl: input.baseUrl,
        apiKey: input.apiKey ?? null,
        keyEnv: input.keyEnv ?? null,
        modelAllowlist: [...(input.modelAllowlist ?? [])],
        status: input.status ?? "active",
        priority: input.priority ?? 0,
        budgetPeriod: input.budgetPeriod ?? "monthly",
        budgetLimitMicros: input.budgetLimitMicros ?? null,
        budgetLimitTokens: input.budgetLimitTokens ?? null,
        currency: input.currency ?? "CNY",
        maxConcurrency: input.maxConcurrency ?? 10,
        supportsStreamUsage: input.supportsStreamUsage ?? false,
        lastValidatedAt: input.lastValidatedAt ?? null,
        lastError: input.lastError ?? null,
        createdBy: input.createdBy ?? null,
        createdAt: now,
        updatedAt: now
      };
      this.poolTokens.push(record);
    }
    return clonePoolToken(record);
  }

  async listLlmPrices(
    query: { provider?: string; model?: string; at?: string } = {}
  ): Promise<LlmPriceRecord[]> {
    return this.poolPrices
      .filter((price) => query.provider === undefined || price.provider === query.provider)
      .filter((price) => query.model === undefined || price.model === query.model)
      .filter(
        (price) =>
          query.at === undefined ||
          (price.effectiveFrom <= query.at &&
            (price.effectiveTo === null || price.effectiveTo > query.at))
      )
      .sort((a, b) => b.effectiveFrom.localeCompare(a.effectiveFrom))
      .map(clonePrice);
  }

  async upsertLlmPrice(input: UpsertLlmPriceInput): Promise<LlmPriceRecord> {
    const now = new Date().toISOString();
    const overlaps = this.poolPrices.some(
      (price) =>
        price.id !== input.id &&
        price.provider === input.provider &&
        price.model === input.model &&
        (input.effectiveTo === null || input.effectiveTo === undefined || price.effectiveFrom < input.effectiveTo) &&
        (price.effectiveTo === null || price.effectiveTo > input.effectiveFrom)
    );
    if (overlaps) throw new Error("llm-price-overlap");

    if (input.id !== undefined) {
      const existing = this.poolPrices.find((price) => price.id === input.id);
      if (existing !== undefined) {
        existing.provider = input.provider;
        existing.model = input.model;
        existing.currency = input.currency;
        existing.fxRateToBase = input.fxRateToBase ?? 1;
        existing.inputMicrosPerMtok = input.inputMicrosPerMtok;
        existing.outputMicrosPerMtok = input.outputMicrosPerMtok;
        existing.cacheReadMicrosPerMtok = input.cacheReadMicrosPerMtok ?? null;
        existing.cacheWriteMicrosPerMtok = input.cacheWriteMicrosPerMtok ?? null;
        existing.effectiveFrom = input.effectiveFrom;
        existing.effectiveTo = input.effectiveTo ?? null;
        existing.createdBy = input.createdBy ?? null;
        existing.note = input.note ?? null;
        return clonePrice(existing);
      }
    }

    const version =
      this.poolPrices
        .filter(
          (price) =>
            price.provider === input.provider &&
            price.model === input.model &&
            price.currency === input.currency
        )
        .reduce((max, price) => Math.max(max, price.version), 0) + 1;
    const record: LlmPriceRecord = {
      id: input.id ?? randomUUID(),
      version,
      provider: input.provider,
      model: input.model,
      currency: input.currency,
      fxRateToBase: input.fxRateToBase ?? 1,
      inputMicrosPerMtok: input.inputMicrosPerMtok,
      outputMicrosPerMtok: input.outputMicrosPerMtok,
      cacheReadMicrosPerMtok: input.cacheReadMicrosPerMtok ?? null,
      cacheWriteMicrosPerMtok: input.cacheWriteMicrosPerMtok ?? null,
      effectiveFrom: input.effectiveFrom,
      effectiveTo: input.effectiveTo ?? null,
      createdBy: input.createdBy ?? null,
      note: input.note ?? null,
      createdAt: now
    };
    this.poolPrices.push(record);
    return clonePrice(record);
  }

  async reserveLlmBudget(input: ReserveLlmBudgetInput): Promise<ReserveLlmBudgetResult> {
    const at = input.at ?? new Date().toISOString();
    const token = this.poolTokens.find((t) => t.id === input.poolTokenId);
    if (token === undefined) return { ok: false, reason: "token-not-found", snapshot: null };
    if (token.status !== "active") return { ok: false, reason: "token-inactive", snapshot: null };

    const periodKey = budgetPeriodKey(token.budgetPeriod, at);
    const estimatedTokens = input.estimatedPromptTokens + input.estimatedOutputTokens;
    const ttlMs = input.ttlMs ?? llmReservationTtlMs(this.env);
    const expiresAt = new Date(Date.parse(at) + ttlMs).toISOString();
    const projectId =
      input.projectId !== undefined
        ? input.projectId
        : this.resolveProjectId(input.projectRoot);

    const key = counterKey(token.id, periodKey);
    let counter = this.poolCounters.get(key);
    if (counter === undefined) {
      counter = {
        poolTokenId: token.id,
        periodKey,
        usedTokens: 0,
        usedMicros: 0,
        reservedTokens: 0,
        reservedMicros: 0,
        activeReservations: 0,
        updatedAt: at
      };
      this.poolCounters.set(key, counter);
    }
    const withinMicros =
      token.budgetLimitMicros === null ||
      counter.usedMicros + counter.reservedMicros + input.estimatedMicros <= token.budgetLimitMicros;
    const withinTokens =
      token.budgetLimitTokens === null ||
      counter.usedTokens + counter.reservedTokens + estimatedTokens <= token.budgetLimitTokens;
    const withinConcurrency = counter.activeReservations < token.maxConcurrency;
    if (!withinMicros || !withinTokens || !withinConcurrency) {
      const snapshot = memoryBuildSnapshot(token, counter);
      const reason: "budget-exhausted" | "concurrency-limit" =
        !withinConcurrency ? "concurrency-limit" : "budget-exhausted";
      return { ok: false, reason, snapshot };
    }

    counter.reservedTokens += estimatedTokens;
    counter.reservedMicros += input.estimatedMicros;
    counter.activeReservations += 1;
    counter.updatedAt = at;

    const reservation: LlmReservationRecord = {
      id: randomUUID(),
      poolTokenId: token.id,
      periodKey,
      projectId,
      projectRoot: input.projectRoot,
      provider: input.provider,
      model: input.model,
      source: input.source,
      estimatedPromptTokens: input.estimatedPromptTokens,
      estimatedOutputTokens: input.estimatedOutputTokens,
      estimatedTokens,
      reservedMicros: input.estimatedMicros,
      status: "active",
      createdAt: at,
      expiresAt,
      settledAt: null,
      hostId: input.hostId ?? null,
      sessionId: input.sessionId ?? null,
      taskId: input.taskId ?? null,
      traceId: input.traceId ?? null,
      requestId: input.requestId ?? null
    };
    this.poolReservations.push(reservation);
    return { ok: true, reservation: cloneReservation(reservation) };
  }

  async settleLlmReservation(input: SettleLlmReservationInput): Promise<LlmUsageRecord | null> {
    const at = input.at ?? new Date().toISOString();
    const reservation = this.poolReservations.find((r) => r.id === input.reservationId);
    if (reservation === undefined || reservation.status !== "active") return null;
    const counter = this.poolCounters.get(counterKey(reservation.poolTokenId, reservation.periodKey));
    const counterMicros = input.costMicrosBase ?? reservation.reservedMicros;
    if (counter !== undefined) {
      counter.reservedTokens = Math.max(0, counter.reservedTokens - reservation.estimatedTokens);
      counter.reservedMicros = Math.max(0, counter.reservedMicros - reservation.reservedMicros);
      counter.usedTokens += input.usage.totalTokens;
      counter.usedMicros += counterMicros;
      counter.activeReservations = Math.max(0, counter.activeReservations - 1);
      counter.updatedAt = at;
    }
    reservation.status = "settled";
    reservation.settledAt = at;
    const usage: LlmUsageRecord = {
      id: randomUUID(),
      at,
      projectId: reservation.projectId,
      projectRoot: reservation.projectRoot,
      hostId: reservation.hostId,
      sessionId: reservation.sessionId,
      taskId: reservation.taskId,
      traceId: reservation.traceId,
      poolTokenId: reservation.poolTokenId,
      provider: reservation.provider,
      model: reservation.model,
      baseInputTokens: input.usage.baseInputTokens,
      cacheCreationTokens: input.usage.cacheCreationTokens,
      cacheReadTokens: input.usage.cacheReadTokens,
      outputTokens: input.usage.outputTokens,
      totalTokens: input.usage.totalTokens,
      usageSource: input.usageSource,
      estimatedTokens: reservation.estimatedTokens,
      reservedMicros: reservation.reservedMicros,
      reservationId: reservation.id,
      settledAt: at,
      costMicros: input.costMicros,
      currency: input.currency,
      costMicrosBase: input.costMicrosBase,
      baseCurrency: input.baseCurrency,
      fxRateToBase: input.fxRateToBase,
      priceBookId: input.priceBookId,
      priceVersion: input.priceVersion,
      source: reservation.source,
      requestId: reservation.requestId,
      status: input.status,
      errorClass: input.errorClass ?? null
    };
    this.poolUsage.push(usage);
    this.prunePoolUsage();
    return cloneUsage(usage);
  }

  async releaseLlmReservation(input: { reservationId: string; at?: string }): Promise<boolean> {
    const at = input.at ?? new Date().toISOString();
    const reservation = this.poolReservations.find((r) => r.id === input.reservationId);
    if (reservation === undefined || reservation.status !== "active") return false;
    const counter = this.poolCounters.get(counterKey(reservation.poolTokenId, reservation.periodKey));
    if (counter !== undefined) {
      counter.reservedTokens = Math.max(0, counter.reservedTokens - reservation.estimatedTokens);
      counter.reservedMicros = Math.max(0, counter.reservedMicros - reservation.reservedMicros);
      counter.activeReservations = Math.max(0, counter.activeReservations - 1);
      counter.updatedAt = at;
    }
    reservation.status = "released";
    return true;
  }

  async reconcileLlmReservations(input: {
    at?: string;
    limit?: number;
  } = {}): Promise<{ settled: number; released: number }> {
    const at = input.at ?? new Date().toISOString();
    const limit = input.limit ?? 100;
    const expired = this.poolReservations
      .filter((r) => r.status === "active" && r.expiresAt <= at)
      .sort((a, b) => a.expiresAt.localeCompare(b.expiresAt))
      .slice(0, limit);
    let settled = 0;
    for (const reservation of expired) {
      const counter = this.poolCounters.get(
        counterKey(reservation.poolTokenId, reservation.periodKey)
      );
      if (counter !== undefined) {
        counter.reservedTokens = Math.max(0, counter.reservedTokens - reservation.estimatedTokens);
        counter.reservedMicros = Math.max(0, counter.reservedMicros - reservation.reservedMicros);
        counter.usedTokens += reservation.estimatedTokens;
        counter.usedMicros += reservation.reservedMicros;
        counter.activeReservations = Math.max(0, counter.activeReservations - 1);
        counter.updatedAt = at;
      }
      reservation.status = "settled";
      reservation.settledAt = at;
      const usage: LlmUsageRecord = {
        id: randomUUID(),
        at,
        projectId: reservation.projectId,
        projectRoot: reservation.projectRoot,
        hostId: reservation.hostId,
        sessionId: reservation.sessionId,
        taskId: reservation.taskId,
        traceId: reservation.traceId,
        poolTokenId: reservation.poolTokenId,
        provider: reservation.provider,
        model: reservation.model,
        baseInputTokens: reservation.estimatedPromptTokens,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        outputTokens: reservation.estimatedOutputTokens,
        totalTokens: reservation.estimatedTokens,
        usageSource: "estimated",
        estimatedTokens: reservation.estimatedTokens,
        reservedMicros: reservation.reservedMicros,
        reservationId: reservation.id,
        settledAt: at,
        costMicros: null,
        currency: null,
        costMicrosBase: null,
        baseCurrency: "CNY",
        fxRateToBase: null,
        priceBookId: null,
        priceVersion: null,
        source: reservation.source,
        requestId: reservation.requestId,
        status: "settled_estimated",
        errorClass: "reservation-ttl"
      };
      this.poolUsage.push(usage);
      settled += 1;
    }
    this.prunePoolUsage();
    return { settled, released: 0 };
  }

  async getLlmBudgetSnapshot(tokenId: string, at?: string): Promise<LlmBudgetSnapshot | null> {
    const token = this.poolTokens.find((t) => t.id === tokenId);
    if (token === undefined) return null;
    const periodKey = budgetPeriodKey(token.budgetPeriod, at);
    return memoryBuildSnapshot(token, this.poolCounters.get(counterKey(tokenId, periodKey)));
  }

  async recordLlmUsage(input: RecordLlmUsageInput): Promise<LlmUsageRecord> {
    const at = input.at ?? new Date().toISOString();
    const projectId =
      input.projectId !== undefined ? input.projectId : this.resolveProjectId(input.projectRoot);
    const usage: LlmUsageRecord = {
      id: randomUUID(),
      at,
      projectId,
      projectRoot: input.projectRoot,
      hostId: input.hostId ?? null,
      sessionId: input.sessionId ?? null,
      taskId: input.taskId ?? null,
      traceId: input.traceId ?? null,
      poolTokenId: input.poolTokenId,
      provider: input.provider,
      model: input.model,
      baseInputTokens: input.usage.baseInputTokens,
      cacheCreationTokens: input.usage.cacheCreationTokens,
      cacheReadTokens: input.usage.cacheReadTokens,
      outputTokens: input.usage.outputTokens,
      totalTokens: input.usage.totalTokens,
      usageSource: input.usageSource,
      estimatedTokens: input.estimatedTokens ?? null,
      reservedMicros: input.reservedMicros ?? null,
      reservationId: input.reservationId ?? null,
      settledAt: input.settledAt ?? null,
      costMicros: input.costMicros,
      currency: input.currency,
      costMicrosBase: input.costMicrosBase,
      baseCurrency: input.baseCurrency,
      fxRateToBase: input.fxRateToBase,
      priceBookId: input.priceBookId,
      priceVersion: input.priceVersion,
      source: input.source,
      requestId: input.requestId ?? null,
      status: input.status,
      errorClass: input.errorClass ?? null
    };
    this.poolUsage.push(usage);
    this.prunePoolUsage();
    return cloneUsage(usage);
  }

  async listLlmUsageEvents(query: LlmUsageQuery = {}): Promise<LlmUsageRecord[]> {
    return this.poolUsage
      .filter((event) => query.projectRoot === undefined || event.projectRoot === query.projectRoot)
      .filter((event) => query.poolTokenId === undefined || event.poolTokenId === query.poolTokenId)
      .filter((event) => query.provider === undefined || event.provider === query.provider)
      .filter((event) => query.model === undefined || event.model === query.model)
      .filter((event) => query.since === undefined || event.at >= query.since)
      .filter((event) => query.until === undefined || event.at <= query.until)
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))
      .slice(0, llmUsageEventsLimit(query.limit))
      .map(cloneUsage);
  }

  private resolveProjectId(projectRoot: string | null): string | null {
    if (projectRoot === null) return null;
    try {
      return this.getProjectRecord(projectRoot)?.id ?? null;
    } catch {
      return null;
    }
  }

  private prunePoolUsage(): void {
    const retentionDays = llmUsageRetentionDays(this.env);
    if (retentionDays <= 0) return;
    const cutoff = llmUsageRetentionCutoffIso(retentionDays);
    replaceInPlace(
      this.poolUsage,
      this.poolUsage.filter((event) => event.at >= cutoff)
    );
  }

  taskCount(): number {
    return this.tasks.length;
  }

  private activeName(rootPath: string): string | null {
    const list = this.llms.get(rootPath) ?? [];
    return list.find((entry) => entry.isActive)?.name ?? null;
  }
}

function byNewestUsageEvent(a: UsageEventRecord, b: UsageEventRecord): number {
  return b.at.localeCompare(a.at) || b.id.localeCompare(a.id);
}

function replaceInPlace<T>(target: T[], next: T[]): void {
  target.length = 0;
  for (const item of next) target.push(item);
}

function projectKey(hostId: string | null, rootPath: string): string {
  return `${hostId ?? "legacy"}\u0000${rootPath}`;
}

function minIso(values: string[]): string | null {
  if (values.length === 0) return null;
  return values.reduce((a, b) => (a < b ? a : b));
}

function cloneUsageEvent(event: UsageEventRecord): UsageEventRecord {
  return {
    ...event,
    signals: event.signals.map((signal) => ({ ...signal })),
    argKeys: [...event.argKeys],
    hostId: event.hostId ?? null,
    sessionId: event.sessionId ?? null
  };
}

function cloneCaseSet(record: CaseSetRecord): CaseSetRecord {
  return {
    ...record,
    features: record.features.map((feature) => ({ ...feature, screens: [...feature.screens] }))
  };
}

function cloneRegressionTask(task: RegressionTaskRecord): RegressionTaskRecord {
  const normalized = normalizeRegressionTask(task);
  return {
    ...normalized,
    refs: normalized.refs.map((ref) => ({ ...ref })),
    platforms: [...normalized.platforms],
    runIds: [...normalized.runIds],
    targetHostId: normalized.targetHostId ?? null,
    createdHostId: normalized.createdHostId ?? null,
    claimedHostId: normalized.claimedHostId ?? null,
    claimedInstanceId: normalized.claimedInstanceId ?? null,
    priority: typeof normalized.priority === "number" ? normalized.priority : 0,
    lastProgressAt: normalized.lastProgressAt ?? null,
    startedAt: normalized.startedAt ?? null,
    jobSpec: cloneJobSpec(normalized.jobSpec),
    deviceSerial: normalized.deviceSerial ?? null,
    deviceLeaseId: normalized.deviceLeaseId ?? null
  };
}

function cloneJobSpec(
  spec: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  return spec === null || spec === undefined ? null : JSON.parse(JSON.stringify(spec));
}

function cloneSuiteRun(run: SuiteRunRecord): SuiteRunRecord {
  return {
    ...run,
    failureDomains: { ...run.failureDomains },
    apiReview: run.apiReview ?? null,
    firstCause: parseRunFirstCause(run.firstCause),
    cases: run.cases.map((entry) => ({ ...entry, jiraIssueKey: entry.jiraIssueKey ?? null }))
  };
}

function cloneProjectLlm(record: ProjectLlmRecord): ProjectLlmRecord {
  return {
    ...record,
    poolTokenId: record.poolTokenId ?? null,
    poolMode: record.poolMode ?? "pinned",
    poolModel: record.poolModel ?? null
  };
}

function cloneRunner(record: RunnerRecord): RunnerRecord {
  return {
    ...record,
    platforms: [...record.platforms],
    devices: record.devices.map((device) => ({ ...device })),
    tools: { ...record.tools },
    hostId: record.hostId ?? null,
    instanceId: record.instanceId ?? null
  };
}

function cloneWebRunner(record: WebRunnerRecord): WebRunnerRecord {
  return {
    ...record,
    platforms: [...record.platforms],
    devices: record.devices.map((device) => ({ ...device })),
    tools: { ...record.tools },
    gateway: record.gateway === null ? null : { ...record.gateway }
  };
}

function cloneSchedule(record: ScheduleRecord): ScheduleRecord {
  return {
    ...record,
    featureKeys: [...record.featureKeys],
    platforms: [...record.platforms]
  };
}

function cloneHost(record: HostRecord): HostRecord {
  return {
    ...record,
    capabilities: [...record.capabilities],
    env: { ...record.env }
  };
}

function cloneHostAddress(record: HostAddressRecord): HostAddressRecord {
  return { ...record };
}

function cloneHostSession(record: HostSessionRecord): HostSessionRecord {
  return { ...record };
}

function cloneWebProject(record: WebProjectRecord): WebProjectRecord {
  return { ...record, platforms: [...record.platforms] };
}

function cloneWebAsset(record: WebAssetRecord): WebAssetRecord {
  return {
    ...record,
    archivedAt: record.archivedAt ?? null,
    metadata: cloneMetadata(record.metadata)
  };
}

function cloneExcelMapping(record: ExcelMappingRecord): ExcelMappingRecord {
  return { ...record, columnMap: { ...record.columnMap } };
}

function cloneExcelWriteback(record: ExcelWritebackRecord): ExcelWritebackRecord {
  return { ...record, status: record.status === "pending" ? "pending" : "confirmed" };
}

function counterKey(poolTokenId: string, periodKey: string): string {
  return `${poolTokenId}\u0000${periodKey}`;
}

function clonePoolToken(record: LlmPoolTokenRecord): LlmPoolTokenRecord {
  return { ...record, modelAllowlist: [...record.modelAllowlist] };
}

function clonePrice(record: LlmPriceRecord): LlmPriceRecord {
  return { ...record };
}

function cloneUsage(record: LlmUsageRecord): LlmUsageRecord {
  return { ...record };
}

function cloneReservation(record: LlmReservationRecord): LlmReservationRecord {
  return { ...record };
}

function memoryBuildSnapshot(
  token: LlmPoolTokenRecord,
  counter: LlmBudgetCounterState | undefined,
  periodKey: string = budgetPeriodKey(token.budgetPeriod)
): LlmBudgetSnapshot {
  const usedTokens = counter?.usedTokens ?? 0;
  const usedMicros = counter?.usedMicros ?? 0;
  const reservedTokens = counter?.reservedTokens ?? 0;
  const reservedMicros = counter?.reservedMicros ?? 0;
  const activeReservations = counter?.activeReservations ?? 0;
  return {
    poolTokenId: token.id,
    period: token.budgetPeriod,
    periodKey: counter?.periodKey ?? periodKey,
    usedTokens,
    usedMicros,
    reservedTokens,
    reservedMicros,
    limitTokens: token.budgetLimitTokens,
    limitMicros: token.budgetLimitMicros,
    activeReservations,
    maxConcurrency: token.maxConcurrency,
    remainingTokens:
      token.budgetLimitTokens === null
        ? null
        : Math.max(0, token.budgetLimitTokens - usedTokens - reservedTokens),
    remainingMicros:
      token.budgetLimitMicros === null
        ? null
        : Math.max(0, token.budgetLimitMicros - usedMicros - reservedMicros)
  };
}

function cloneMetadata(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (metadata === undefined) return {};
  return JSON.parse(JSON.stringify(metadata)) as Record<string, unknown>;
}

function maxIso(...values: Array<string | null | undefined>): string {
  let best = "";
  for (const value of values) {
    if (typeof value === "string" && value > best) best = value;
  }
  return best;
}

function cloneProjectEvent(record: ProjectEventRecord, omitPayload = false): ProjectEventRecord {
  return {
    ...record,
    hostId: record.hostId ?? null,
    payload: omitPayload ? undefined : record.payload
  };
}
