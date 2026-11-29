import fs from "node:fs";
import path from "node:path";

import { errorMessage } from "../util.js";

export const RUNNER_WORKSPACE_DIR = "runner-workspaces";
export const RUNNER_WORKSPACE_RETENTION_DAYS_DEFAULT = 30;
export const RUNNER_WORKSPACE_MAX_DIRS_DEFAULT = 200;

export interface PruneRunnerWorkspacesOptions {
  /** `<项目>/.artemis` 的绝对路径。 */
  configDirAbs: string;
  /** 正在执行的任务工作区不删除。 */
  activeTaskId?: string | null;
  /** 毫秒；测试注入。 */
  now?: number;
  /** 0 关闭按时间清理；缺省读 `AOS_RUNNER_WORKSPACE_RETENTION_DAYS`（默认 30）。 */
  retentionDays?: number;
  /** 0 关闭按数量清理；缺省读 `AOS_RUNNER_WORKSPACE_MAX_DIRS`（默认 200）。 */
  maxDirs?: number;
  env?: NodeJS.ProcessEnv;
}

export interface PruneRunnerWorkspacesResult {
  scanned: number;
  removed: string[];
  retained: number;
  errors: string[];
}

function intFromEnv(value: string | undefined, fallback: number): number {
  const raw = (value ?? "").trim();
  if (raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}

function workspaceRoot(configDirAbs: string): string {
  return path.join(configDirAbs, RUNNER_WORKSPACE_DIR);
}

/** 跨项目任务工作区按 mtime 保留最近 N 个 / N 天；绝不删除当前任务。 */
export function pruneRunnerWorkspaces(
  options: PruneRunnerWorkspacesOptions
): PruneRunnerWorkspacesResult {
  const env = options.env ?? process.env;
  const retentionDays =
    options.retentionDays ??
    intFromEnv(env.AOS_RUNNER_WORKSPACE_RETENTION_DAYS, RUNNER_WORKSPACE_RETENTION_DAYS_DEFAULT);
  const maxDirs =
    options.maxDirs ??
    intFromEnv(env.AOS_RUNNER_WORKSPACE_MAX_DIRS, RUNNER_WORKSPACE_MAX_DIRS_DEFAULT);
  const now = options.now ?? Date.now();
  const activeTaskId = (options.activeTaskId ?? "").trim();
  const result: PruneRunnerWorkspacesResult = {
    scanned: 0,
    removed: [],
    retained: 0,
    errors: []
  };
  if (retentionDays === 0 && maxDirs === 0) return result;

  const root = workspaceRoot(options.configDirAbs);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return result;
  }

  const dirs: Array<{ name: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (activeTaskId !== "" && entry.name === activeTaskId) continue;
    const target = path.join(root, entry.name);
    try {
      const stat = fs.statSync(target);
      dirs.push({ name: entry.name, mtimeMs: stat.mtimeMs });
    } catch (error) {
      result.errors.push(`读取工作区失败：${target}（${errorMessage(error)}）`);
    }
  }
  result.scanned = dirs.length;
  dirs.sort((left, right) => right.mtimeMs - left.mtimeMs);

  const cutoff = retentionDays > 0 ? now - retentionDays * 24 * 60 * 60 * 1000 : null;
  const removals: Array<{ name: string; mtimeMs: number }> = [];
  for (let index = 0; index < dirs.length; index += 1) {
    const entry = dirs[index]!;
    const tooOld = cutoff !== null && entry.mtimeMs < cutoff;
    const overLimit = maxDirs > 0 && index >= maxDirs;
    if (tooOld || overLimit) removals.push(entry);
    else result.retained += 1;
  }
  removals.sort((left, right) => left.mtimeMs - right.mtimeMs);
  for (const entry of removals) {
    const target = path.join(root, entry.name);
    try {
      fs.rmSync(target, { recursive: true, force: true });
      result.removed.push(entry.name);
    } catch (error) {
      result.errors.push(`清理工作区失败：${target}（${errorMessage(error)}）`);
    }
  }
  return result;
}
