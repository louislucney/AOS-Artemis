import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Runtime } from "../runtime.js";
import { runBackfill } from "../tasks/backfill.js";
import { errorMessage, log } from "../util.js";
import { importLegacyWebAssets } from "./assets.js";
import { importLegacyLlmPool, resolveLegacyLlmPoolPaths } from "./llm-pool.js";
import { migrateLegacyLedger } from "./migrate.js";
import { importLegacySchedules } from "./schedules.js";

export interface LedgerAutoImportResult {
  status: "skipped" | "imported" | "error";
  reason?: string;
  usageInserted: number;
  runsInserted: number;
  caseSetsInserted: number;
  assetsInserted: number;
  schedulesInserted: number;
  schedulesUpdated: number;
  tasksInserted: number;
  auditEventsInserted: number;
  projectEventsInserted: number;
  webProjectsInserted: number;
  hostsInserted: number;
  hostAddressesInserted: number;
  hostSessionsInserted: number;
  deviceLeasesInserted: number;
  excelMappingsInserted: number;
  excelWritebacksInserted: number;
  llmsInserted: number;
  poolTokensInserted: number;
  poolPricesInserted: number;
  poolUsageInserted: number;
  poolCountersInserted: number;
  poolReservationsInserted: number;
}

const STAMP_FILE = ".pg-sync.json";
/** importer 行为变更时递增；旧 stamp 即使文件签名相同也会重跑新增回流。 */
const IMPORTER_VERSION = 3;

function statSignature(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return `${path.basename(file)}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null;
  }
}

function dirSignature(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => statSignature(path.join(dir, entry.name)))
      .filter((entry): entry is string => entry !== null)
      .sort();
  } catch {
    return [];
  }
}

function emptyResult(): LedgerAutoImportResult {
  return {
    status: "skipped",
    usageInserted: 0,
    runsInserted: 0,
    caseSetsInserted: 0,
    assetsInserted: 0,
    schedulesInserted: 0,
    schedulesUpdated: 0,
    tasksInserted: 0,
    auditEventsInserted: 0,
    projectEventsInserted: 0,
    webProjectsInserted: 0,
    hostsInserted: 0,
    hostAddressesInserted: 0,
    hostSessionsInserted: 0,
    deviceLeasesInserted: 0,
    excelMappingsInserted: 0,
    excelWritebacksInserted: 0,
    llmsInserted: 0,
    poolTokensInserted: 0,
    poolPricesInserted: 0,
    poolUsageInserted: 0,
    poolCountersInserted: 0,
    poolReservationsInserted: 0
  };
}

/** Cheap change detector for the local ledger + suite artifacts + LLM pool files. */
function localSignature(rootPath: string, env: NodeJS.ProcessEnv): string {
  const ledgerDir = path.join(rootPath, ".artemis", "ledger");
  const designDir = path.join(rootPath, ".artemis", "design");
  const poolPaths = resolveLegacyLlmPoolPaths(rootPath, env);
  const parts = [
    `importer:${IMPORTER_VERSION}`,
    statSignature(path.join(ledgerDir, "usage.jsonl")),
    statSignature(path.join(ledgerDir, "state.json")),
    statSignature(path.join(ledgerDir, "audit.jsonl")),
    statSignature(path.join(ledgerDir, "events.jsonl")),
    statSignature(poolPaths.poolFile),
    statSignature(poolPaths.usageFile),
    ...dirSignature(path.join(designDir, "runs")),
    ...dirSignature(path.join(designDir, "case-sets"))
  ].filter((entry): entry is string => entry !== null);
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

function readStamp(file: string): { signature: string; importerVersion: number | null } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf-8")) as {
      signature?: unknown;
      importerVersion?: unknown;
    };
    if (typeof parsed.signature !== "string") return null;
    return {
      signature: parsed.signature,
      importerVersion:
        typeof parsed.importerVersion === "number" ? parsed.importerVersion : null
    };
  } catch {
    return null;
  }
}

function writeStamp(file: string, input: LedgerAutoImportResult, signature: string): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify(
        { signature, importerVersion: IMPORTER_VERSION, syncedAt: new Date().toISOString(), ...input },
        null,
        2
      ),
      "utf-8"
    );
  } catch {
    /* best effort */
  }
}

/** Bring a project's local file ledger/artifacts into the central PostgreSQL
 * ledger when the configured store is PG. Idempotent: IDs are preserved and
 * suite backfill only registers missing artifacts. Runs at startup so a project
 * switching from file storage to PG does not silently keep history local. */
export async function autoImportLocalLedger(
  runtime: Runtime,
  options: { env?: NodeJS.ProcessEnv } = {}
): Promise<LedgerAutoImportResult> {
  const env = options.env ?? process.env;
  const skipped = emptyResult();
  const mode = (env.AOS_LEDGER_AUTO_IMPORT ?? "").trim();
  if (mode === "0") return { ...skipped, reason: "disabled" };
  if (runtime.store.kind !== "postgres") return { ...skipped, reason: "non-postgres" };

  const rootPath = runtime.project.rootDir;
  if (mode === "assets") {
    const assets = await importLegacyWebAssets(runtime.store, rootPath);
    const schedules = await importLegacySchedules(runtime.store, rootPath);
    if (assets.inserted > 0) {
      log(`本地 web 资产已回流中心 PG：assets=${assets.inserted}`);
    }
    const ok = assets.ok && schedules.ok;
    if (!ok) {
      return {
        ...skipped,
        status: "error",
        reason: "partial-import",
        assetsInserted: assets.inserted,
        schedulesInserted: schedules.inserted,
        schedulesUpdated: schedules.updated
      };
    }
    return assets.inserted + schedules.inserted + schedules.updated > 0
      ? {
          ...skipped,
          status: "imported",
          assetsInserted: assets.inserted,
          schedulesInserted: schedules.inserted,
          schedulesUpdated: schedules.updated
        }
      : { ...skipped, reason: "up-to-date" };
  }
  const ledgerDir = path.join(rootPath, ".artemis", "ledger");
  const usageFile = path.join(ledgerDir, "usage.jsonl");
  const stateFile = path.join(ledgerDir, "state.json");
  const auditFile = path.join(ledgerDir, "audit.jsonl");
  const eventsFile = path.join(ledgerDir, "events.jsonl");
  const runsDir = path.join(rootPath, ".artemis", "design", "runs");
  const caseSetsDir = path.join(rootPath, ".artemis", "design", "case-sets");
  const poolPaths = resolveLegacyLlmPoolPaths(rootPath, env);
  const hasUsage =
    fs.existsSync(usageFile) ||
    fs.existsSync(stateFile) ||
    fs.existsSync(auditFile) ||
    fs.existsSync(eventsFile) ||
    fs.existsSync(poolPaths.poolFile) ||
    fs.existsSync(poolPaths.usageFile);
  const hasSuiteArtifacts = fs.existsSync(runsDir) || fs.existsSync(caseSetsDir);
  if (!hasUsage && !hasSuiteArtifacts) return { ...skipped, reason: "no-local-data" };

  const signature = localSignature(rootPath, env);
  const stampFile = path.join(ledgerDir, STAMP_FILE);
  const stamp = readStamp(stampFile);
  if (stamp !== null && stamp.signature === signature && stamp.importerVersion === IMPORTER_VERSION) {
    return { ...skipped, reason: "up-to-date" };
  }

  const result: LedgerAutoImportResult = { ...emptyResult(), status: "imported" };
  let stageOk = true;
  try {
    if (hasUsage) {
      // 资产先回流，任务导入才能把旧 assetId 映射到既有/新导入的 PG 资产。
      const assets = await importLegacyWebAssets(runtime.store, rootPath);
      result.assetsInserted = assets.inserted;
      if (!assets.ok) stageOk = false;
      if (assets.warnings.length > 0) {
        log(`本地资产回流告警：${assets.warnings.slice(0, 3).join("；")}`);
      }
      const schedules = await importLegacySchedules(runtime.store, rootPath);
      result.schedulesInserted = schedules.inserted;
      result.schedulesUpdated = schedules.updated;
      if (!schedules.ok) stageOk = false;
      if (schedules.warnings.length > 0) {
        log(`定时回归回流告警：${schedules.warnings.slice(0, 3).join("；")}`);
      }
      const migrated = await migrateLegacyLedger(runtime.store, rootPath, { dryRun: false });
      if (!migrated.ok) {
        return {
          ...result,
          status: "error",
          reason: migrated.error ?? "ledger-migrate failed"
        };
      }
      if (migrated.warnings.length > 0) {
        log(`本地台账回流告警：${migrated.warnings.slice(0, 3).join("；")}`);
      }
      result.usageInserted = migrated.counts?.usage.inserted ?? 0;
      result.tasksInserted = migrated.counts?.tasks.inserted ?? 0;
      result.auditEventsInserted = migrated.counts?.auditEvents.inserted ?? 0;
      result.projectEventsInserted = migrated.counts?.projectEvents.inserted ?? 0;
      result.webProjectsInserted = migrated.counts?.webProjects.inserted ?? 0;
      result.hostsInserted = migrated.counts?.hosts.inserted ?? 0;
      result.hostAddressesInserted = migrated.counts?.hostAddresses.inserted ?? 0;
      result.hostSessionsInserted = migrated.counts?.hostSessions.inserted ?? 0;
      result.deviceLeasesInserted = migrated.counts?.deviceLeases.inserted ?? 0;
      result.excelMappingsInserted = migrated.counts?.excelMappings.inserted ?? 0;
      result.excelWritebacksInserted = migrated.counts?.excelWritebacks.inserted ?? 0;
      result.llmsInserted = migrated.counts?.llms.inserted ?? 0;

      const pool = await importLegacyLlmPool(runtime.store, rootPath, { env, dryRun: false });
      result.poolTokensInserted = pool.tokens.inserted;
      result.poolPricesInserted = pool.prices.inserted;
      result.poolUsageInserted = pool.usage.inserted;
      result.poolCountersInserted = pool.counters.inserted;
      result.poolReservationsInserted = pool.reservations.inserted;
      if (!pool.ok) stageOk = false;
      if (pool.warnings.length > 0) {
        log(`LLM 池回流告警：${pool.warnings.slice(0, 3).join("；")}`);
      }
    }
    if (hasSuiteArtifacts) {
      const backfill = await runBackfill(runtime, { dryRun: false });
      result.runsInserted = backfill.registered.runs;
      result.caseSetsInserted = backfill.registered.caseSets;
    }
    if (!stageOk) {
      return {
        ...result,
        status: "error",
        reason: "partial-import"
      };
    }
    writeStamp(stampFile, result, signature);
    if (
      result.usageInserted +
        result.runsInserted +
        result.caseSetsInserted +
        result.assetsInserted +
        result.schedulesInserted +
        result.schedulesUpdated +
        result.tasksInserted +
        result.auditEventsInserted +
        result.projectEventsInserted +
        result.webProjectsInserted +
        result.hostsInserted +
        result.hostAddressesInserted +
        result.hostSessionsInserted +
        result.deviceLeasesInserted +
        result.excelMappingsInserted +
        result.excelWritebacksInserted +
        result.llmsInserted +
        result.poolTokensInserted +
        result.poolPricesInserted +
        result.poolUsageInserted +
        result.poolCountersInserted +
        result.poolReservationsInserted >
      0
    ) {
      log(
        `本地台账已回流中心 PG：usage=${result.usageInserted} runs=${result.runsInserted} caseSets=${result.caseSetsInserted} assets=${result.assetsInserted} schedules=${result.schedulesInserted}/${result.schedulesUpdated} tasks=${result.tasksInserted} audit=${result.auditEventsInserted} events=${result.projectEventsInserted} webProjects=${result.webProjectsInserted} hosts=${result.hostsInserted}/${result.hostAddressesInserted}/${result.hostSessionsInserted}/${result.deviceLeasesInserted} excel=${result.excelMappingsInserted}/${result.excelWritebacksInserted} llms=${result.llmsInserted} pool=${result.poolTokensInserted}/${result.poolPricesInserted}/${result.poolUsageInserted}/${result.poolCountersInserted}/${result.poolReservationsInserted}`
      );
    }
    return result;
  } catch (error) {
    return {
      ...result,
      status: "error",
      reason: errorMessage(error)
    };
  }
}
