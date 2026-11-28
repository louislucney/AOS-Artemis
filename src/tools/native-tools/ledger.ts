import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { importLegacyWebAssets } from "../../ledger/assets.js";
import { importLegacyLlmPool } from "../../ledger/llm-pool.js";
import { migrateLegacyLedger } from "../../ledger/migrate.js";
import { importLegacySchedules } from "../../ledger/schedules.js";
import type { NativeToolDefinition } from "./types.js";

function jsonResult(payload: unknown, isError = false): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {})
  };
}

export const LEDGER_NATIVE_TOOLS: NativeToolDefinition[] = [
  {
    name: "aos_ledger_migrate",
    description:
      "把当前项目文件台账（.artemis/ledger/usage.jsonl + state.json + audit.jsonl + events.jsonl：usage_events / regression_tasks / task_stats / 审计 / 项目事件 / web_projects / hosts（含地址/会话/设备租约）/ Excel 列映射与写回 / 项目 LLM）以及服务级 LLM 池（llm-pool.json + llm-usage.jsonl）幂等补进中心 PostgreSQL（保留原 id）。写库模式（write:true）与启动回流同源：先回流 web 资产与 schedules，再导台账与池；不负责 suite_runs/case_sets（用 suite backfill）与 `.pg-sync.json` 签名。默认 dryRun 只统计台账/池不写库（资产/schedules 不预演）；仅当前存储为 PostgreSQL 时可用。不做任意路径/DB URL 参数。",
    schema: z.object({
      dryRun: z.boolean().optional().describe("只统计 found/existing/inserted，不写库，默认 true"),
      write: z.boolean().optional().describe("显式写库（等价 dryRun:false）；默认 false")
    }),
    handler: async (runtime, args) => {
      const dryRun = args.write === true ? false : args.dryRun !== false;
      const assets = dryRun ? null : await importLegacyWebAssets(runtime.store, runtime.project.rootDir);
      const schedules = dryRun ? null : await importLegacySchedules(runtime.store, runtime.project.rootDir);
      const migrated = await migrateLegacyLedger(runtime.store, runtime.project.rootDir, { dryRun });
      const pool = await importLegacyLlmPool(runtime.store, runtime.project.rootDir, { dryRun });
      const result = { ...migrated, assets, schedules, pool };
      try {
        await runtime.store.recordAudit(runtime.project.rootDir, {
          domain: "ledger-migrate",
          action: dryRun ? "preview" : "import",
          result: migrated.ok ? "ok" : "failed",
          summary: migrated.counts
            ? `usage=${migrated.counts.usage.inserted}/${migrated.counts.usage.found} regression=${migrated.counts.regressionTasks.inserted}/${migrated.counts.regressionTasks.found} tasks=${migrated.counts.tasks.inserted}/${migrated.counts.tasks.found} audit=${migrated.counts.auditEvents.inserted}/${migrated.counts.auditEvents.found} events=${migrated.counts.projectEvents.inserted}/${migrated.counts.projectEvents.found} hosts=${migrated.counts.hosts.inserted}/${migrated.counts.hosts.found} excel=${migrated.counts.excelMappings.inserted + migrated.counts.excelWritebacks.inserted}/${migrated.counts.excelMappings.found + migrated.counts.excelWritebacks.found} pool=${pool.tokens.inserted}/${pool.tokens.found} dryRun=${dryRun}`
            : (migrated.error ?? "ledger migrate failed").slice(0, 300)
        });
      } catch {
        /* audit is best-effort */
      }
      return jsonResult(result, !migrated.ok);
    }
  }
];
