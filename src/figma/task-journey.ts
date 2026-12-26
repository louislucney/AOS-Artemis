import fs from "node:fs";
import path from "node:path";

import { sanitizeScreenId } from "../design/screens.js";
import type { Runtime } from "../runtime.js";
import { writeFileAtomic } from "../util.js";
import { loadDesignFlowGraph } from "./design-store.js";
import { designFlowsPath } from "./design-source.js";
import {
  isStructureStale,
  isVisualStale,
  loadJourneyPlan,
  structureFingerprint,
  visualFingerprint,
  type JourneyPlan
} from "./journey.js";

export function taskJourneyDir(rootPath: string): string {
  return path.join(rootPath, ".artemis", "design", "task-journeys");
}

function taskJourneyFile(rootPath: string, taskId: string): string {
  return path.join(taskJourneyDir(rootPath), `${sanitizeScreenId(taskId)}.json`);
}

export function writeTaskJourneyPlan(
  rootPath: string,
  taskId: string,
  plan: JourneyPlan
): string {
  const file = taskJourneyFile(rootPath, taskId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(plan, null, 2)}\n`);
  return file;
}

export function readTaskJourneyPlan(rootPath: string, taskId: string): JourneyPlan | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(taskJourneyFile(rootPath, taskId), "utf-8")) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Partial<JourneyPlan>;
    if (
      record.schemaVersion !== 2 ||
      typeof record.id !== "string" ||
      !Array.isArray(record.cases) ||
      !Array.isArray(record.transitions)
    ) {
      return null;
    }
    return record as JourneyPlan;
  } catch {
    return null;
  }
}

export function currentFingerprints(
  runtime: Runtime
): { structure: string; visual: string } | null {
  const graph = loadDesignFlowGraph(runtime.configDirAbs, {
    flowsPath: designFlowsPath(runtime)
  });
  if (graph === null) return null;
  return {
    structure: structureFingerprint(graph),
    visual: visualFingerprint(graph)
  };
}

export function resolveJourneyForRun(
  runtime: Runtime,
  options: { journeyId?: string | null; taskId?: string | null }
): { plan: JourneyPlan; visualUpdated: boolean } | { error: string } | null {
  const journeyId = (options.journeyId ?? "").trim();
  const taskId = (options.taskId ?? "").trim();
  let plan: JourneyPlan | null = null;
  if (journeyId !== "") {
    plan = loadJourneyPlan(runtime.configDirAbs, journeyId);
    if (plan === null) return { error: `未找到旅程计划 ${journeyId}` };
  } else if (taskId !== "") {
    plan = readTaskJourneyPlan(runtime.project.rootDir, taskId);
    if (plan === null) return null;
  } else {
    return null;
  }
  const current = currentFingerprints(runtime);
  if (current === null) {
    return { error: "无法读取设计 flows.json，无法校验旅程计划指纹" };
  }
  if (isStructureStale(plan, current.structure)) {
    return { error: "旅程计划结构已变更（设计屏/边已更新），请重新生成旅程计划" };
  }
  return { plan, visualUpdated: isVisualStale(plan, current.visual) };
}
