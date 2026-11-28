import fs from "node:fs";
import path from "node:path";

import type {
  AuditEventRecord,
  DeviceLeaseRecord,
  ExcelMappingRecord,
  ExcelWritebackRecord,
  HostAddressRecord,
  HostRecord,
  HostSessionRecord,
  LegacyLedgerImportResult,
  ProjectEventRecord,
  ProjectLlmRecord,
  ProjectStore,
  RegressionTaskRecord,
  TaskStatRecord,
  UsageEventRecord,
  WebProjectRecord
} from "../db/types.js";
import { payloadBytes, payloadHash } from "../events/payload.js";
import { errorMessage } from "../util.js";

export interface LegacyLedgerSnapshot {
  usage: UsageEventRecord[];
  regressionTasks: RegressionTaskRecord[];
  tasks: TaskStatRecord[];
  auditEvents: AuditEventRecord[];
  projectEvents: ProjectEventRecord[];
  webProjects: WebProjectRecord[];
  hosts: HostRecord[];
  hostAddresses: HostAddressRecord[];
  hostSessions: HostSessionRecord[];
  deviceLeases: DeviceLeaseRecord[];
  excelMappings: ExcelMappingRecord[];
  excelWritebacks: ExcelWritebackRecord[];
  llms: ProjectLlmRecord[];
  warnings: string[];
  ledgerDir: string;
}

export interface LegacyLedgerMigrationResult {
  ok: boolean;
  dryRun: boolean;
  ledgerDir: string;
  counts: LegacyLedgerImportResult | null;
  warnings: string[];
  error?: string;
}

function readJsonLines(file: string, label: string, warnings: string[]): Record<string, unknown>[] {
  if (!fs.existsSync(file)) return [];
  const entries: Record<string, unknown>[] = [];
  const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    if (line.trim() === "") continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed !== null && typeof parsed === "object" && typeof (parsed as { id?: unknown }).id === "string") {
        entries.push(parsed as Record<string, unknown>);
      } else {
        warnings.push(`${label} 第 ${index + 1} 行缺少 id，已跳过`);
      }
    } catch {
      warnings.push(`${label} 第 ${index + 1} 行不是合法 JSON，已跳过`);
    }
  }
  return entries;
}

function readObjectLines(file: string, label: string, warnings: string[]): Record<string, unknown>[] {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf-8")
    .split(/\r?\n/)
    .flatMap((line, index) => {
      if (line.trim() === "") return [];
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
          return [parsed as Record<string, unknown>];
        }
        warnings.push(`${label} 第 ${index + 1} 行不是对象，已跳过`);
      } catch {
        warnings.push(`${label} 第 ${index + 1} 行不是合法 JSON，已跳过`);
      }
      return [];
    });
}

function dedupeById<T extends { id: string }>(entries: T[], label: string, warnings: string[]): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const entry of entries) {
    if (seen.has(entry.id)) {
      warnings.push(`${label} 存在重复 id ${entry.id}，仅保留一条`);
      continue;
    }
    seen.add(entry.id);
    kept.push(entry);
  }
  return kept;
}

function dedupeByKey<T>(
  entries: T[],
  keyOf: (entry: T) => string,
  label: string,
  warnings: string[]
): T[] {
  const seen = new Set<string>();
  const kept: T[] = [];
  for (const entry of entries) {
    const key = keyOf(entry);
    if (seen.has(key)) {
      warnings.push(`${label} 存在重复键 ${key}，仅保留一条`);
      continue;
    }
    seen.add(key);
    kept.push(entry);
  }
  return kept;
}

function stateText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stateTime(value: unknown): string | null {
  const text = stateText(value);
  return text === "" ? null : text;
}

function readState(
  rootPath: string,
  warnings: string[]
): Record<string, unknown> | null {
  const stateFile = path.join(rootPath, ".artemis", "ledger", "state.json");
  if (!fs.existsSync(stateFile)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
      state?: unknown;
    };
    if (parsed?.state !== null && typeof parsed?.state === "object") {
      return parsed.state as Record<string, unknown>;
    }
    warnings.push("state.json 缺少 state 对象，已跳过文件台账");
  } catch {
    warnings.push("state.json 无法解析，已跳过文件台账");
  }
  return null;
}

function readStateArray(
  state: Record<string, unknown> | null,
  key: string,
  warnings: string[]
): Record<string, unknown>[] {
  const rows = state?.[key];
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row, index) => {
    if (row !== null && typeof row === "object" && !Array.isArray(row)) {
      return [row as Record<string, unknown>];
    }
    warnings.push(`state.json#${key} 第 ${index + 1} 条不是对象，已跳过`);
    return [];
  });
}

function readTasks(state: Record<string, unknown> | null, warnings: string[]): TaskStatRecord[] {
  const entries = readStateArray(state, "tasks", warnings).flatMap((raw) => {
    const id = stateText(raw.id);
    const traceId = stateText(raw.traceId);
    const status = stateText(raw.status);
    const submittedAt = stateText(raw.submittedAt);
    if (id === "" || traceId === "" || status === "" || submittedAt === "") {
      warnings.push(`task_stats 记录不完整，已跳过：${id || traceId || "unknown"}`);
      return [];
    }
    return [
      {
        id,
        projectId: stateText(raw.projectId) || null,
        traceId,
        caseId: stateText(raw.caseId) || null,
        model: stateText(raw.model) || null,
        profile: stateText(raw.profile) || null,
        status,
        taskDesc: stateText(raw.taskDesc) || null,
        submittedAt,
        finishedAt: stateTime(raw.finishedAt)
      } satisfies TaskStatRecord
    ];
  });
  return dedupeById(entries, "task_stats", warnings);
}

type AuditResult = "ok" | "skipped" | "failed";

function readAuditEvents(rootPath: string, ledgerDir: string, warnings: string[]): AuditEventRecord[] {
  const entries = readJsonLines(path.join(ledgerDir, "audit.jsonl"), "audit.jsonl", warnings).flatMap(
    (raw) => {
      const id = stateText(raw.id);
      const at = stateText(raw.at);
      const domain = stateText(raw.domain);
      const action = stateText(raw.action);
      const result = stateText(raw.result) as AuditResult;
      const summary = stateText(raw.summary);
      if (
        id === "" ||
        at === "" ||
        domain === "" ||
        action === "" ||
        summary === "" ||
        (result !== "ok" && result !== "skipped" && result !== "failed")
      ) {
        warnings.push(`audit_events 记录不完整，已跳过：${id || domain || "unknown"}`);
        return [];
      }
      const refs =
        raw.refs !== null && typeof raw.refs === "object" && !Array.isArray(raw.refs)
          ? (raw.refs as Record<string, string | undefined>)
          : {};
      return [
        {
          id,
          rootPath,
          at,
          domain,
          action,
          result,
          summary,
          refs,
          actor: stateText(raw.actor) || null,
          actorHostId: stateText(raw.actorHostId) || null,
          channel: stateText(raw.channel) || null
        } satisfies AuditEventRecord
      ];
    }
  );
  return dedupeById(entries, "audit_events", warnings);
}

function readProjectEvents(
  rootPath: string,
  ledgerDir: string,
  warnings: string[]
): ProjectEventRecord[] {
  const entries = readObjectLines(
    path.join(ledgerDir, "events.jsonl"),
    "events.jsonl",
    warnings
  ).flatMap((raw) => {
    const id = stateText(raw.id);
    const eventId = stateText(raw.eventId);
    const type = stateText(raw.type);
    const at = stateText(raw.at);
    const receivedAt = stateText(raw.receivedAt);
    if (id === "" || eventId === "" || type === "" || at === "" || receivedAt === "") {
      warnings.push(`project_events 记录不完整，已跳过：${id || eventId || "unknown"}`);
      return [];
    }
    const payload = raw.payload ?? null;
    return [
      {
        seq: typeof raw.seq === "number" && Number.isInteger(raw.seq) && raw.seq > 0 ? raw.seq : 0,
        id,
        projectId: stateText(raw.projectId),
        hostId: stateText(raw.hostId) || null,
        eventId,
        type,
        source: stateText(raw.source) || "project",
        runId: stateText(raw.runId) || null,
        caseId: stateText(raw.caseId) || null,
        step: typeof raw.step === "number" ? raw.step : null,
        status: stateText(raw.status) || null,
        at,
        receivedAt,
        payload,
        payloadSha256: stateText(raw.payloadSha256) || payloadHash(payload),
        payloadBytes:
          typeof raw.payloadBytes === "number" && Number.isFinite(raw.payloadBytes)
            ? raw.payloadBytes
            : payloadBytes(payload),
        consumedAt: stateTime(raw.consumedAt)
      } satisfies ProjectEventRecord
    ];
  });
  return dedupeById(entries, "project_events", warnings);
}

function readWebProjects(
  rootPath: string,
  state: Record<string, unknown> | null,
  warnings: string[]
): WebProjectRecord[] {
  const entries = readStateArray(state, "webProjects", warnings).flatMap((raw) => {
    const rowRoot = stateText(raw.rootPath);
    if (rowRoot !== "" && path.resolve(rowRoot) !== path.resolve(rootPath)) return [];
    const id = stateText(raw.id);
    const name = stateText(raw.name);
    const normalizedName = stateText(raw.normalizedName);
    const createdAt = stateText(raw.createdAt);
    if (id === "" || name === "" || normalizedName === "" || createdAt === "") {
      warnings.push(`web_projects 记录不完整，已跳过：${id || name || "unknown"}`);
      return [];
    }
    const platforms = Array.isArray(raw.platforms)
      ? raw.platforms.filter((platform): platform is string => typeof platform === "string")
      : [];
    return [
      {
        id,
        projectId: stateText(raw.projectId) || null,
        rootPath,
        name,
        normalizedName,
        platforms,
        appPackage: stateText(raw.appPackage) || null,
        customerName: stateText(raw.customerName) || null,
        owner: stateText(raw.owner) || null,
        status: raw.status === "archived" ? "archived" : "active",
        createdAt
      } satisfies WebProjectRecord
    ];
  });
  return dedupeById(entries, "web_projects", warnings);
}

function readHosts(
  state: Record<string, unknown> | null,
  warnings: string[]
): HostRecord[] {
  const entries = readStateArray(state, "hosts", warnings).flatMap((raw) => {
    const id = stateText(raw.id);
    const hostname = stateText(raw.hostname);
    const osPlatform = stateText(raw.osPlatform);
    const lastSeenAt = stateText(raw.lastSeenAt);
    if (id === "" || hostname === "" || osPlatform === "" || lastSeenAt === "") {
      warnings.push(`hosts 记录不完整，已跳过：${id || hostname || "unknown"}`);
      return [];
    }
    const capabilities = Array.isArray(raw.capabilities)
      ? raw.capabilities.filter((entry): entry is string => typeof entry === "string")
      : [];
    const env =
      raw.env !== null && typeof raw.env === "object" && !Array.isArray(raw.env)
        ? (raw.env as Record<string, unknown>)
        : {};
    return [
      {
        id,
        hardwareId: stateText(raw.hardwareId) || null,
        hostname,
        username: stateText(raw.username) || null,
        osPlatform,
        osVersion: stateText(raw.osVersion) || null,
        arch: stateText(raw.arch) || null,
        identitySource: stateText(raw.identitySource) || "file",
        kind: stateText(raw.kind) || "other",
        capabilities,
        env,
        envAt: stateTime(raw.envAt),
        ipPrimary: stateText(raw.ipPrimary) || null,
        label: stateText(raw.label) || null,
        owner: stateText(raw.owner) || null,
        expectedOs: stateText(raw.expectedOs) || null,
        expectedHostname: stateText(raw.expectedHostname) || null,
        registeredAt: stateTime(raw.registeredAt),
        registeredBy: stateText(raw.registeredBy) || null,
        clientSeenAt: stateTime(raw.clientSeenAt),
        runnerSeenAt: stateTime(raw.runnerSeenAt),
        lastSeenAt,
        queuePaused: raw.queuePaused === true,
        queuePausedAt: stateTime(raw.queuePausedAt),
        queuePausedBy: stateText(raw.queuePausedBy) || null,
        firstSeenAt: stateText(raw.firstSeenAt) || lastSeenAt,
        createdAt: stateText(raw.createdAt) || lastSeenAt
      } satisfies HostRecord
    ];
  });
  return dedupeById(entries, "hosts", warnings);
}

function readHostAddresses(
  state: Record<string, unknown> | null,
  warnings: string[]
): HostAddressRecord[] {
  const entries = readStateArray(state, "hostAddresses", warnings).flatMap((raw) => {
    const hostId = stateText(raw.hostId);
    const address = stateText(raw.address);
    const firstSeenAt = stateText(raw.firstSeenAt);
    const lastSeenAt = stateText(raw.lastSeenAt);
    if (hostId === "" || address === "" || firstSeenAt === "" || lastSeenAt === "") {
      warnings.push(`host_addresses 记录不完整，已跳过：${hostId || address || "unknown"}`);
      return [];
    }
    return [
      {
        hostId,
        source: stateText(raw.source) || "self",
        iface: stateText(raw.iface),
        family: stateText(raw.family) || "ipv4",
        address,
        firstSeenAt,
        lastSeenAt
      } satisfies HostAddressRecord
    ];
  });
  return dedupeByKey(
    entries,
    (entry) => `${entry.hostId}\u0000${entry.source}\u0000${entry.iface}\u0000${entry.address}`,
    "host_addresses",
    warnings
  );
}

function readHostSessions(
  rootPath: string,
  state: Record<string, unknown> | null,
  warnings: string[]
): HostSessionRecord[] {
  const entries = readStateArray(state, "hostSessions", warnings).flatMap((raw) => {
    const rowRoot = stateText(raw.rootPath);
    if (rowRoot !== "" && path.resolve(rowRoot) !== path.resolve(rootPath)) return [];
    const id = stateText(raw.id);
    const hostId = stateText(raw.hostId);
    const startedAt = stateText(raw.startedAt);
    const lastSeenAt = stateText(raw.lastSeenAt);
    if (id === "" || hostId === "" || startedAt === "" || lastSeenAt === "") {
      warnings.push(`host_sessions 记录不完整，已跳过：${id || hostId || "unknown"}`);
      return [];
    }
    return [
      {
        id,
        hostId,
        projectId: stateText(raw.projectId) || null,
        rootPath,
        username: stateText(raw.username) || null,
        client: stateText(raw.client) || null,
        clientVersion: stateText(raw.clientVersion) || null,
        pid: typeof raw.pid === "number" && Number.isInteger(raw.pid) ? raw.pid : null,
        startedAt,
        lastSeenAt,
        endedAt: stateTime(raw.endedAt)
      } satisfies HostSessionRecord
    ];
  });
  return dedupeById(entries, "host_sessions", warnings);
}

function readDeviceLeases(
  state: Record<string, unknown> | null,
  warnings: string[]
): DeviceLeaseRecord[] {
  const entries = readStateArray(state, "deviceLeases", warnings).flatMap((raw) => {
    const hostId = stateText(raw.hostId);
    const serial = stateText(raw.serial);
    const taskId = stateText(raw.taskId);
    const acquiredAt = stateText(raw.acquiredAt);
    const renewAt = stateText(raw.renewAt);
    const expiresAt = stateText(raw.expiresAt);
    if (
      hostId === "" ||
      serial === "" ||
      taskId === "" ||
      acquiredAt === "" ||
      renewAt === "" ||
      expiresAt === ""
    ) {
      warnings.push(`device_leases 记录不完整，已跳过：${hostId || serial || "unknown"}`);
      return [];
    }
    return [
      {
        hostId,
        serial,
        taskId,
        projectId: stateText(raw.projectId) || null,
        acquiredAt,
        renewAt,
        expiresAt
      } satisfies DeviceLeaseRecord
    ];
  });
  return dedupeByKey(
    entries,
    (entry) => `${entry.hostId}\u0000${entry.serial}`,
    "device_leases",
    warnings
  );
}

function readExcelMappings(
  rootPath: string,
  state: Record<string, unknown> | null,
  warnings: string[]
): ExcelMappingRecord[] {
  const entries = readStateArray(state, "excelMappings", warnings).flatMap((raw) => {
    const rowRoot = stateText(raw.rootPath);
    if (rowRoot !== "" && path.resolve(rowRoot) !== path.resolve(rootPath)) return [];
    const id = stateText(raw.id);
    const assetId = stateText(raw.assetId);
    const sheetName = stateText(raw.sheetName);
    const headerFingerprint = stateText(raw.headerFingerprint);
    const createdAt = stateText(raw.createdAt);
    const columnMap =
      raw.columnMap !== null && typeof raw.columnMap === "object" && !Array.isArray(raw.columnMap)
        ? (raw.columnMap as Record<string, string>)
        : null;
    if (
      id === "" ||
      assetId === "" ||
      sheetName === "" ||
      headerFingerprint === "" ||
      createdAt === "" ||
      columnMap === null
    ) {
      warnings.push(`excel_mappings 记录不完整，已跳过：${id || assetId || "unknown"}`);
      return [];
    }
    return [
      {
        id,
        rootPath,
        assetId,
        sheetName,
        headerFingerprint,
        columnMap,
        createdBy: stateText(raw.createdBy) || null,
        createdAt
      } satisfies ExcelMappingRecord
    ];
  });
  return dedupeById(entries, "excel_mappings", warnings);
}

function readExcelWritebacks(
  rootPath: string,
  state: Record<string, unknown> | null,
  warnings: string[]
): ExcelWritebackRecord[] {
  const entries = readStateArray(state, "excelWritebacks", warnings).flatMap((raw) => {
    const rowRoot = stateText(raw.rootPath);
    if (rowRoot !== "" && path.resolve(rowRoot) !== path.resolve(rootPath)) return [];
    const id = stateText(raw.id);
    const assetId = stateText(raw.assetId);
    const sheetName = stateText(raw.sheetName);
    const caseId = stateText(raw.caseId);
    const columnKey = stateText(raw.columnKey);
    const cellRef = stateText(raw.cellRef);
    const writtenAt = stateText(raw.writtenAt);
    if (
      id === "" ||
      assetId === "" ||
      sheetName === "" ||
      caseId === "" ||
      columnKey === "" ||
      cellRef === "" ||
      writtenAt === ""
    ) {
      warnings.push(`excel_writebacks 记录不完整，已跳过：${id || assetId || "unknown"}`);
      return [];
    }
    return [
      {
        id,
        projectId: stateText(raw.projectId) || null,
        rootPath,
        assetId,
        sheetName,
        jobId: stateText(raw.jobId) || null,
        caseId,
        columnKey,
        cellRef,
        value: typeof raw.value === "string" ? raw.value : "",
        actor: stateText(raw.actor) || null,
        writtenAt,
        status: raw.status === "pending" ? "pending" : "confirmed"
      } satisfies ExcelWritebackRecord
    ];
  });
  return dedupeById(entries, "excel_writebacks", warnings);
}

function readLlms(
  rootPath: string,
  state: Record<string, unknown> | null,
  warnings: string[]
): ProjectLlmRecord[] {
  const resolved = path.resolve(rootPath);
  const entries = readStateArray(state, "llms", warnings).flatMap((bucket) => {
    const bucketRoot = stateText(bucket.rootPath);
    if (bucketRoot !== "" && path.resolve(bucketRoot) !== resolved) return [];
    const rows = Array.isArray(bucket.entries) ? bucket.entries : [];
    return rows.flatMap((row) => {
      if (row === null || typeof row !== "object" || Array.isArray(row)) return [];
      const raw = row as Record<string, unknown>;
      const id = stateText(raw.id);
      const name = stateText(raw.name);
      const model = stateText(raw.model);
      const createdAt = stateText(raw.createdAt);
      const updatedAt = stateText(raw.updatedAt);
      if (id === "" || name === "" || model === "" || createdAt === "") {
        warnings.push(`project_llms 记录不完整，已跳过：${id || name || "unknown"}`);
        return [];
      }
      return [
        {
          id,
          projectId: stateText(raw.projectId),
          name,
          provider: stateText(raw.provider) || "custom",
          baseUrl: stateText(raw.baseUrl) || null,
          model,
          apiKey: null,
          isActive: raw.isActive === true,
          createdAt,
          updatedAt: updatedAt === "" ? createdAt : updatedAt,
          poolTokenId: stateText(raw.poolTokenId) || null,
          poolMode: raw.poolMode === "auto" ? "auto" : "pinned",
          poolModel: stateText(raw.poolModel) || null
        } satisfies ProjectLlmRecord
      ];
    });
  });
  return dedupeById(entries, "project_llms", warnings);
}

export function readLegacyLedger(rootPath: string): LegacyLedgerSnapshot {
  const ledgerDir = path.join(rootPath, ".artemis", "ledger");
  const warnings: string[] = [];
  const usage = dedupeById(
    readJsonLines(path.join(ledgerDir, "usage.jsonl"), "usage.jsonl", warnings) as unknown as UsageEventRecord[],
    "usage_events",
    warnings
  );
  const state = readState(rootPath, warnings);

  let regressionTasks: RegressionTaskRecord[] = [];
  const tasks = readStateArray(state, "regressionTasks", warnings).flatMap((entry) => {
    if (
      typeof entry.id !== "string" ||
      typeof entry.createdAt !== "string" ||
      typeof entry.status !== "string" ||
      typeof entry.baseline !== "string" ||
      !Array.isArray(entry.refs) ||
      !Array.isArray(entry.platforms)
    ) {
      warnings.push(
        `regression_tasks 记录不完整，已跳过：${typeof entry.id === "string" ? entry.id : "unknown"}`
      );
      return [];
    }
    return [entry as unknown as RegressionTaskRecord];
  });
  regressionTasks = dedupeById(tasks, "regression_tasks", warnings);
  if (state === null) {
    warnings.push("state.json 不存在或不可用，跳过 regression_tasks 与其余 state 记录");
  }

  return {
    usage,
    regressionTasks,
    tasks: readTasks(state, warnings),
    auditEvents: readAuditEvents(rootPath, ledgerDir, warnings),
    projectEvents: readProjectEvents(rootPath, ledgerDir, warnings),
    webProjects: readWebProjects(rootPath, state, warnings),
    hosts: readHosts(state, warnings),
    hostAddresses: readHostAddresses(state, warnings),
    hostSessions: readHostSessions(rootPath, state, warnings),
    deviceLeases: readDeviceLeases(state, warnings),
    excelMappings: readExcelMappings(rootPath, state, warnings),
    excelWritebacks: readExcelWritebacks(rootPath, state, warnings),
    llms: readLlms(rootPath, state, warnings),
    warnings,
    ledgerDir
  };
}

interface LocalAssetRef {
  id: string;
  kind: string;
  sha256: string;
}

function readLocalWebAssets(rootPath: string): LocalAssetRef[] {
  const stateFile = path.join(rootPath, ".artemis", "ledger", "state.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
      state?: { webAssets?: unknown };
    };
    const rows = parsed.state?.webAssets;
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((row) => {
      if (row === null || typeof row !== "object") return [];
      const entry = row as Record<string, unknown>;
      if (
        typeof entry.id !== "string" ||
        typeof entry.kind !== "string" ||
        typeof entry.sha256 !== "string"
      ) {
        return [];
      }
      return [{ id: entry.id, kind: entry.kind, sha256: entry.sha256 }];
    });
  } catch {
    return [];
  }
}

/** 本地资产在 PG 里换成新 id 时，引用它的记录要跟着重映射，避免断链。 */
async function legacyAssetIdMap(
  store: ProjectStore,
  rootPath: string
): Promise<Map<string, string>> {
  const local = readLocalWebAssets(rootPath);
  if (local.length === 0) return new Map();
  const assets = await store
    .listWebAssets(rootPath, undefined, { includeArchived: true })
    .catch(() => []);
  const byKey = new Map<string, string>();
  for (const asset of [...assets].sort((left, right) => left.version - right.version)) {
    byKey.set(`${asset.kind}\u0000${asset.sha256}`, asset.id);
  }
  const idMap = new Map<string, string>();
  for (const asset of local) {
    const pgId = byKey.get(`${asset.kind}\u0000${asset.sha256}`);
    if (pgId !== undefined && pgId !== asset.id) idMap.set(asset.id, pgId);
  }
  return idMap;
}

function remapDeep(value: unknown, idMap: Map<string, string>): unknown {
  if (typeof value === "string") return idMap.get(value) ?? value;
  if (Array.isArray(value)) return value.map((entry) => remapDeep(entry, idMap));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        remapDeep(entry, idMap)
      ])
    );
  }
  return value;
}

function remapTaskAssets(
  tasks: RegressionTaskRecord[],
  idMap: Map<string, string>
): RegressionTaskRecord[] {
  if (idMap.size === 0) return tasks;
  const remapId = (value: string | null): string | null =>
    value === null ? null : (idMap.get(value) ?? value);
  return tasks.map((task) => ({
    ...task,
    appAssetId: remapId(task.appAssetId ?? null),
    materialsAssetId: remapId(task.materialsAssetId ?? null),
    ...(task.jobSpec === null
      ? {}
      : { jobSpec: remapDeep(task.jobSpec, idMap) as Record<string, unknown> })
  }));
}

export async function migrateLegacyLedger(
  store: ProjectStore,
  rootPath: string,
  options: { dryRun?: boolean } = {}
): Promise<LegacyLedgerMigrationResult> {
  const dryRun = options.dryRun !== false;
  const snapshot = readLegacyLedger(rootPath);
  const base = {
    dryRun,
    ledgerDir: snapshot.ledgerDir,
    warnings: snapshot.warnings
  };
  if (typeof store.importLegacyLedger !== "function") {
    return {
      ...base,
      ok: false,
      counts: null,
      error: "历史台账迁移需要中心 PostgreSQL（当前存储为 " + store.kind + "）"
    };
  }
  try {
    const idMap = await legacyAssetIdMap(store, rootPath);
    const remapAssetId = (value: string): string => idMap.get(value) ?? value;
    const counts = await store.importLegacyLedger(
      rootPath,
      {
        usage: snapshot.usage,
        regressionTasks: remapTaskAssets(snapshot.regressionTasks, idMap),
        tasks: snapshot.tasks,
        auditEvents: snapshot.auditEvents,
        projectEvents: snapshot.projectEvents,
        webProjects: snapshot.webProjects,
        hosts: snapshot.hosts,
        hostAddresses: snapshot.hostAddresses,
        hostSessions: snapshot.hostSessions,
        deviceLeases: snapshot.deviceLeases,
        excelMappings: snapshot.excelMappings.map((mapping) => ({
          ...mapping,
          assetId: remapAssetId(mapping.assetId)
        })),
        excelWritebacks: snapshot.excelWritebacks.map((writeback) => ({
          ...writeback,
          assetId: remapAssetId(writeback.assetId)
        })),
        llms: snapshot.llms
      },
      dryRun
    );
    return { ...base, ok: true, counts };
  } catch (error) {
    return { ...base, ok: false, counts: null, error: errorMessage(error) };
  }
}
