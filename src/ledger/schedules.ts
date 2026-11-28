import fs from "node:fs";
import path from "node:path";

import type { ProjectStore, ScheduleRecord } from "../db/types.js";
import { errorMessage } from "../util.js";

export interface LegacyScheduleImportResult {
  ok: boolean;
  inserted: number;
  updated: number;
  skipped: number;
  warnings: string[];
}

const PLATFORMS = new Set(["ios", "android"]);

function localText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function readLocalSchedules(rootPath: string): Record<string, unknown>[] {
  const stateFile = path.join(rootPath, ".artemis", "ledger", "state.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, "utf-8")) as {
      state?: { schedules?: unknown };
    };
    return Array.isArray(parsed.state?.schedules)
      ? parsed.state.schedules.filter(
          (entry): entry is Record<string, unknown> =>
            entry !== null && typeof entry === "object" && !Array.isArray(entry)
        )
      : [];
  } catch {
    return [];
  }
}

function validSchedule(
  raw: Record<string, unknown>
): raw is Record<string, unknown> & { name: string; featureKeys: string[]; platforms: string[] } {
  const name = localText(raw.name);
  const featureKeys = Array.isArray(raw.featureKeys)
    ? raw.featureKeys.filter((key): key is string => typeof key === "string" && key !== "")
    : [];
  const platforms = Array.isArray(raw.platforms)
    ? raw.platforms.filter((platform): platform is string => typeof platform === "string")
    : [];
  const everyMinutes = typeof raw.everyMinutes === "number" ? raw.everyMinutes : 0;
  return (
    name !== null &&
    featureKeys.length > 0 &&
    platforms.length > 0 &&
    platforms.every((platform) => PLATFORMS.has(platform)) &&
    Number.isFinite(everyMinutes) &&
    everyMinutes > 0 &&
    (raw.baseline === "latest" || raw.baseline === "none")
  );
}

/** 本地文件台账 `state.json#schedules` → 中心 PG；按 id/name 幂等 upsert。 */
export async function importLegacySchedules(
  store: ProjectStore,
  rootPath: string
): Promise<LegacyScheduleImportResult> {
  const result: LegacyScheduleImportResult = {
    ok: true,
    inserted: 0,
    updated: 0,
    skipped: 0,
    warnings: []
  };
  const local = readLocalSchedules(rootPath);
  if (local.length === 0) return result;

  let existing: ScheduleRecord[] = [];
  try {
    existing = await store.listSchedules(rootPath, 1000);
  } catch (error) {
    result.ok = false;
    result.warnings.push(`读取定时回归失败：${errorMessage(error)}`);
    return result;
  }
  const byId = new Map(existing.map((entry) => [entry.id, entry]));
  const byName = new Map(existing.map((entry) => [entry.name, entry]));

  for (const raw of local) {
    if (!validSchedule(raw)) {
      result.skipped += 1;
      result.warnings.push(`定时回归字段非法，已跳过：${String(raw.name ?? raw.id ?? "?")}`);
      continue;
    }
    const id = localText(raw.id);
    const name = raw.name.trim();
    const featureKeys = raw.featureKeys.filter(
      (key): key is string => typeof key === "string" && key !== ""
    );
    const platforms = raw.platforms.filter((platform): platform is string => PLATFORMS.has(platform));
    const baseline = raw.baseline === "none" ? "none" : "latest";
    const everyMinutes = Math.trunc(raw.everyMinutes as number);
    const enabled = raw.enabled !== false;
    const lastNote = localText(raw.lastNote);
    const lastFiredAt = localText(raw.lastFiredAt);
    const createdBy = localText(raw.createdBy);
    const createdAt = localText(raw.createdAt);
    const targetHostId = localText(raw.targetHostId);
    const hit = (id === null ? undefined : byId.get(id)) ?? byName.get(name);
    try {
      if (hit !== undefined) {
        const newerFiredAt =
          lastFiredAt !== null && (hit.lastFiredAt === null || lastFiredAt > hit.lastFiredAt)
            ? lastFiredAt
            : undefined;
        const patch: {
          lastNote?: string;
          lastFiredAt?: string;
          targetHostId?: string | null;
        } = {};
        if (lastNote !== null && (hit.lastNote === null || hit.lastNote === "")) {
          patch.lastNote = lastNote;
        }
        if (newerFiredAt !== undefined) patch.lastFiredAt = newerFiredAt;
        if (hit.targetHostId === null && targetHostId !== null) {
          patch.targetHostId = targetHostId;
        }
        // PG 侧的操作（停用/改间隔/解绑）优先于本地旧快照；回流只补空缺。
        if (Object.keys(patch).length === 0) {
          result.skipped += 1;
          continue;
        }
        await store.updateSchedule(rootPath, hit.id, patch);
        result.updated += 1;
        continue;
      }
      const schedule = await store.createSchedule({
        rootPath,
        name,
        featureKeys,
        platforms,
        baseline,
        everyMinutes,
        createdBy,
        ...(id === null ? {} : { id }),
        enabled,
        lastFiredAt,
        lastNote,
        targetHostId,
        ...(createdAt === null ? {} : { createdAt })
      });
      byId.set(schedule.id, schedule);
      byName.set(schedule.name, schedule);
      result.inserted += 1;
    } catch (error) {
      result.ok = false;
      result.skipped += 1;
      result.warnings.push(`定时回归回流失败（${name}）：${errorMessage(error)}`);
    }
  }
  return result;
}
