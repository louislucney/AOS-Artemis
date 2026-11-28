import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type {
  LegacyLlmPoolImportInput,
  LegacyLlmPoolImportResult,
  LlmBudgetCounterRecord,
  LlmPoolStatus,
  LlmPriceRecord,
  LlmReservationRecord,
  LlmUsageOrigin,
  LlmUsageRecord,
  LlmUsageSource,
  LlmUsageStatus,
  ProjectStore
} from "../db/types.js";

export interface LegacyLlmPoolReadResult {
  input: LegacyLlmPoolImportInput;
  warnings: string[];
  poolFile: string;
  usageFile: string;
}

export interface LegacyLlmPoolImportOutcome extends LegacyLlmPoolImportResult {
  ok: boolean;
  warnings: string[];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function nullableText(value: unknown): string | null {
  const valueText = text(value);
  return valueText === "" ? null : valueText;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readJsonFile(file: string, warnings: string[], label: string): Record<string, unknown> | null {
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    warnings.push(`${label} 不是对象，已跳过`);
  } catch {
    warnings.push(`${label} 解析失败，已跳过`);
  }
  return null;
}

function readJsonLines(file: string, warnings: string[], label: string): Record<string, unknown>[] {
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

function readArray(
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
    warnings.push(`llm-pool.json#${key} 第 ${index + 1} 条不是对象，已跳过`);
    return [];
  });
}

const POOL_STATUSES: ReadonlySet<string> = new Set(["active", "disabled", "invalid", "pending_token"]);
const BUDGET_PERIODS: ReadonlySet<string> = new Set(["daily", "monthly", "total", "none"]);
const USAGE_SOURCES: ReadonlySet<string> = new Set(["provider", "estimated", "partial"]);
const USAGE_ORIGINS: ReadonlySet<string> = new Set([
  "center_proxy",
  "local_chat",
  "web_job",
  "imported"
]);
const USAGE_STATUSES: ReadonlySet<string> = new Set([
  "ok",
  "http_error",
  "usage_unavailable",
  "settled_estimated"
]);

function readTokens(
  rows: Record<string, unknown>[],
  warnings: string[]
): LegacyLlmPoolImportInput["tokens"] {
  const seen = new Set<string>();
  return rows.flatMap((raw) => {
    const id = text(raw.id);
    const name = text(raw.name);
    const provider = text(raw.provider);
    const createdAt = text(raw.createdAt);
    const updatedAt = text(raw.updatedAt);
    if (id === "" || name === "" || provider === "" || createdAt === "") {
      warnings.push(`llm_pool_tokens 记录不完整，已跳过：${id || name || "unknown"}`);
      return [];
    }
    if (seen.has(id)) {
      warnings.push(`llm_pool_tokens 存在重复 id ${id}，仅保留一条`);
      return [];
    }
    seen.add(id);
    return [
      {
        id,
        name,
        provider,
        baseUrl: text(raw.baseUrl),
        apiKey: nullableText(raw.apiKey),
        keyEnv: nullableText(raw.keyEnv),
        modelAllowlist: Array.isArray(raw.modelAllowlist)
          ? raw.modelAllowlist.filter((entry): entry is string => typeof entry === "string")
          : [],
        status: (POOL_STATUSES.has(text(raw.status)) ? text(raw.status) : "active") as LlmPoolStatus,
        priority: Math.trunc(numberOr(raw.priority, 0)),
        budgetPeriod: (BUDGET_PERIODS.has(text(raw.budgetPeriod))
          ? text(raw.budgetPeriod)
          : "monthly") as LegacyLlmPoolImportInput["tokens"][number]["budgetPeriod"],
        budgetLimitMicros: nullableNumber(raw.budgetLimitMicros),
        budgetLimitTokens: nullableNumber(raw.budgetLimitTokens),
        currency: text(raw.currency) || "CNY",
        maxConcurrency: Math.max(1, Math.trunc(numberOr(raw.maxConcurrency, 10))),
        supportsStreamUsage: raw.supportsStreamUsage === true,
        lastValidatedAt: nullableText(raw.lastValidatedAt),
        lastError: nullableText(raw.lastError),
        createdBy: nullableText(raw.createdBy),
        createdAt,
        updatedAt: updatedAt === "" ? createdAt : updatedAt
      }
    ];
  });
}

function readPrices(
  rows: Record<string, unknown>[],
  warnings: string[]
): LlmPriceRecord[] {
  const seen = new Set<string>();
  return rows.flatMap((raw) => {
    const id = text(raw.id);
    const provider = text(raw.provider);
    const model = text(raw.model);
    const currency = text(raw.currency);
    const effectiveFrom = text(raw.effectiveFrom);
    const createdAt = text(raw.createdAt);
    if (
      id === "" ||
      provider === "" ||
      model === "" ||
      currency === "" ||
      effectiveFrom === "" ||
      createdAt === ""
    ) {
      warnings.push(`llm_price_book 记录不完整，已跳过：${id || provider || "unknown"}`);
      return [];
    }
    if (seen.has(id)) {
      warnings.push(`llm_price_book 存在重复 id ${id}，仅保留一条`);
      return [];
    }
    seen.add(id);
    return [
      {
        id,
        version: Math.max(1, Math.trunc(numberOr(raw.version, 1))),
        provider,
        model,
        currency,
        fxRateToBase: numberOr(raw.fxRateToBase, 1),
        inputMicrosPerMtok: Math.trunc(numberOr(raw.inputMicrosPerMtok, 0)),
        outputMicrosPerMtok: Math.trunc(numberOr(raw.outputMicrosPerMtok, 0)),
        cacheReadMicrosPerMtok: nullableNumber(raw.cacheReadMicrosPerMtok),
        cacheWriteMicrosPerMtok: nullableNumber(raw.cacheWriteMicrosPerMtok),
        effectiveFrom,
        effectiveTo: nullableText(raw.effectiveTo),
        createdBy: nullableText(raw.createdBy),
        note: nullableText(raw.note),
        createdAt
      }
    ];
  });
}

function readCounters(
  rows: Record<string, unknown>[],
  warnings: string[]
): LlmBudgetCounterRecord[] {
  const seen = new Set<string>();
  return rows.flatMap((raw) => {
    const poolTokenId = text(raw.poolTokenId);
    const periodKey = text(raw.periodKey);
    const updatedAt = text(raw.updatedAt);
    if (poolTokenId === "" || periodKey === "" || updatedAt === "") {
      warnings.push(`llm_budget_counters 记录不完整，已跳过：${poolTokenId || periodKey || "unknown"}`);
      return [];
    }
    const key = `${poolTokenId}\u0000${periodKey}`;
    if (seen.has(key)) {
      warnings.push(`llm_budget_counters 存在重复键 ${key}，仅保留一条`);
      return [];
    }
    seen.add(key);
    return [
      {
        poolTokenId,
        periodKey,
        usedTokens: Math.trunc(numberOr(raw.usedTokens, 0)),
        usedMicros: Math.trunc(numberOr(raw.usedMicros, 0)),
        reservedTokens: Math.trunc(numberOr(raw.reservedTokens, 0)),
        reservedMicros: Math.trunc(numberOr(raw.reservedMicros, 0)),
        activeReservations: Math.trunc(numberOr(raw.activeReservations, 0)),
        updatedAt
      }
    ];
  });
}

function readReservations(
  rows: Record<string, unknown>[],
  warnings: string[]
): LlmReservationRecord[] {
  const seen = new Set<string>();
  return rows.flatMap((raw) => {
    const id = text(raw.id);
    const poolTokenId = text(raw.poolTokenId);
    const periodKey = text(raw.periodKey);
    const projectRoot = text(raw.projectRoot);
    const provider = text(raw.provider);
    const model = text(raw.model);
    const createdAt = text(raw.createdAt);
    const expiresAt = text(raw.expiresAt);
    if (
      id === "" ||
      poolTokenId === "" ||
      periodKey === "" ||
      projectRoot === "" ||
      provider === "" ||
      model === "" ||
      createdAt === "" ||
      expiresAt === ""
    ) {
      warnings.push(`llm_reservations 记录不完整，已跳过：${id || poolTokenId || "unknown"}`);
      return [];
    }
    if (seen.has(id)) {
      warnings.push(`llm_reservations 存在重复 id ${id}，仅保留一条`);
      return [];
    }
    seen.add(id);
    const status = text(raw.status);
    return [
      {
        id,
        poolTokenId,
        periodKey,
        projectId: nullableText(raw.projectId),
        projectRoot,
        provider,
        model,
        source: (USAGE_ORIGINS.has(text(raw.source))
          ? text(raw.source)
          : "imported") as LlmUsageOrigin,
        estimatedPromptTokens: Math.trunc(numberOr(raw.estimatedPromptTokens, 0)),
        estimatedOutputTokens: Math.trunc(numberOr(raw.estimatedOutputTokens, 0)),
        estimatedTokens: Math.trunc(numberOr(raw.estimatedTokens, 0)),
        reservedMicros: Math.trunc(numberOr(raw.reservedMicros, 0)),
        status:
          status === "settled" || status === "released"
            ? (status as "settled" | "released")
            : "active",
        createdAt,
        expiresAt,
        settledAt: nullableText(raw.settledAt),
        hostId: nullableText(raw.hostId),
        sessionId: nullableText(raw.sessionId),
        taskId: nullableText(raw.taskId),
        traceId: nullableText(raw.traceId),
        requestId: nullableText(raw.requestId)
      }
    ];
  });
}

function readUsage(
  rows: Record<string, unknown>[],
  warnings: string[]
): LlmUsageRecord[] {
  const seen = new Set<string>();
  return rows.flatMap((raw) => {
    const id = text(raw.id);
    const at = text(raw.at);
    const provider = text(raw.provider);
    const model = text(raw.model);
    const baseCurrency = text(raw.baseCurrency);
    if (id === "" || at === "" || provider === "" || model === "" || baseCurrency === "") {
      warnings.push(`llm_usage_events 记录不完整，已跳过：${id || provider || "unknown"}`);
      return [];
    }
    if (seen.has(id)) {
      warnings.push(`llm_usage_events 存在重复 id ${id}，仅保留一条`);
      return [];
    }
    seen.add(id);
    const source = text(raw.source);
    const status = text(raw.status);
    return [
      {
        id,
        at,
        projectId: nullableText(raw.projectId),
        projectRoot: nullableText(raw.projectRoot),
        hostId: nullableText(raw.hostId),
        sessionId: nullableText(raw.sessionId),
        taskId: nullableText(raw.taskId),
        traceId: nullableText(raw.traceId),
        poolTokenId: nullableText(raw.poolTokenId),
        provider,
        model,
        baseInputTokens: Math.trunc(numberOr(raw.baseInputTokens, 0)),
        cacheCreationTokens: Math.trunc(numberOr(raw.cacheCreationTokens, 0)),
        cacheReadTokens: Math.trunc(numberOr(raw.cacheReadTokens, 0)),
        outputTokens: Math.trunc(numberOr(raw.outputTokens, 0)),
        totalTokens: Math.trunc(numberOr(raw.totalTokens, 0)),
        usageSource: (USAGE_SOURCES.has(text(raw.usageSource))
          ? text(raw.usageSource)
          : "estimated") as LlmUsageSource,
        estimatedTokens: nullableNumber(raw.estimatedTokens),
        reservedMicros: nullableNumber(raw.reservedMicros),
        reservationId: nullableText(raw.reservationId),
        settledAt: nullableText(raw.settledAt),
        costMicros: nullableNumber(raw.costMicros),
        currency: nullableText(raw.currency),
        costMicrosBase: nullableNumber(raw.costMicrosBase),
        baseCurrency,
        fxRateToBase: nullableNumber(raw.fxRateToBase),
        priceBookId: nullableText(raw.priceBookId),
        priceVersion: nullableNumber(raw.priceVersion),
        source: (USAGE_ORIGINS.has(source) ? source : "imported") as LlmUsageOrigin,
        requestId: nullableText(raw.requestId),
        status: (USAGE_STATUSES.has(status) ? status : "usage_unavailable") as LlmUsageStatus,
        errorClass: nullableText(raw.errorClass)
      }
    ];
  });
}

export function resolveLegacyLlmPoolPaths(
  rootPath: string,
  env: NodeJS.ProcessEnv = process.env
): { poolFile: string; usageFile: string } {
  const poolFile = (env.AOS_LLM_POOL_FILE ?? "").trim();
  const usageFile = (env.AOS_LLM_USAGE_FILE ?? "").trim();
  const ledgerDir = (env.AOS_LEDGER_DIR ?? "").trim();
  return {
    poolFile:
      poolFile === ""
        ? path.join(os.homedir(), ".aos", "ledger", "llm-pool.json")
        : path.resolve(poolFile),
    usageFile:
      usageFile === ""
        ? path.join(path.resolve(ledgerDir === "" ? path.join(rootPath, ".artemis", "ledger") : ledgerDir), "llm-usage.jsonl")
        : path.resolve(usageFile)
  };
}

export function readLegacyLlmPool(
  rootPath: string,
  options: { env?: NodeJS.ProcessEnv } = {}
): LegacyLlmPoolReadResult {
  const env = options.env ?? process.env;
  const { poolFile, usageFile } = resolveLegacyLlmPoolPaths(rootPath, env);
  const warnings: string[] = [];
  const parsed = readJsonFile(poolFile, warnings, "llm-pool.json");
  const state =
    parsed?.state !== null && typeof parsed?.state === "object"
      ? (parsed.state as Record<string, unknown>)
      : null;
  return {
    input: {
      tokens: readTokens(readArray(state, "poolTokens", warnings), warnings),
      prices: readPrices(readArray(state, "poolPrices", warnings), warnings),
      counters: readCounters(readArray(state, "poolCounters", warnings), warnings),
      reservations: readReservations(readArray(state, "poolReservations", warnings), warnings),
      usage: readUsage(readJsonLines(usageFile, warnings, "llm-usage.jsonl"), warnings)
    },
    warnings,
    poolFile,
    usageFile
  };
}

/** 本地服务级 LLM 池（llm-pool.json + llm-usage.jsonl）→ 中心 PG；按原 id 幂等插入。 */
export async function importLegacyLlmPool(
  store: ProjectStore,
  rootPath: string,
  options: { env?: NodeJS.ProcessEnv; dryRun?: boolean } = {}
): Promise<LegacyLlmPoolImportOutcome> {
  const dryRun = options.dryRun !== false;
  const { input, warnings } = readLegacyLlmPool(rootPath, options);
  if (typeof store.importLegacyLlmPool !== "function") {
    return {
      ok: false,
      tokens: { found: input.tokens.length, existing: 0, inserted: 0 },
      prices: { found: input.prices.length, existing: 0, inserted: 0 },
      usage: { found: input.usage.length, existing: 0, inserted: 0 },
      counters: { found: input.counters.length, existing: 0, inserted: 0 },
      reservations: { found: input.reservations.length, existing: 0, inserted: 0 },
      warnings: [...warnings, "LLM 池回流需要中心 PostgreSQL（当前存储不支持）"]
    };
  }
  try {
    const result = await store.importLegacyLlmPool(input, dryRun);
    return { ...result, ok: true, warnings };
  } catch (error) {
    return {
      ok: false,
      tokens: { found: input.tokens.length, existing: 0, inserted: 0 },
      prices: { found: input.prices.length, existing: 0, inserted: 0 },
      usage: { found: input.usage.length, existing: 0, inserted: 0 },
      counters: { found: input.counters.length, existing: 0, inserted: 0 },
      reservations: { found: input.reservations.length, existing: 0, inserted: 0 },
      warnings: [...warnings, `LLM 池回流失败：${error instanceof Error ? error.message : String(error)}`]
    };
  }
}
