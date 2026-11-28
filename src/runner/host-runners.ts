import type { ProjectStore, RunnerRecord } from "../db/types.js";

/** 全部项目的 runner（按 id 去重）：跨项目任务/证据解析用。 */
export async function listAllRunners(store: ProjectStore): Promise<RunnerRecord[]> {
  const projects = await store.listProjects().catch(() => []);
  const seen = new Set<string>();
  const runners: RunnerRecord[] = [];
  for (const project of projects) {
    // 同一路径可能在多主机登记；按项目行所属主机取 runner，避免 AmbiguousProjectError。
    const records = await store
      .scopeHost(project.hostId)
      .listRunners(project.rootPath, 1000)
      .catch(() => []);
    for (const runner of records) {
      if (seen.has(runner.id)) continue;
      seen.add(runner.id);
      runners.push(runner);
    }
  }
  return runners;
}

/**
 * 执行机按主机聚合：同一台电脑的 runner 不因注册在哪个项目而丢失。
 * 返回该 host 下所有项目的 runner 行（按 id 去重）。
 */
export async function listRunnersForHost(
  store: ProjectStore,
  hostId: string
): Promise<RunnerRecord[]> {
  return (await listAllRunners(store)).filter((runner) => runner.hostId === hostId);
}

/** 按 id 或 name 查找 runner（跨项目）；用于任务 claimed_by 的旧记录/名称回退。 */
export async function findRunnerByIdOrName(
  store: ProjectStore,
  idOrName: string
): Promise<RunnerRecord | null> {
  const needle = idOrName.trim();
  if (needle === "") return null;
  return (
    (await listAllRunners(store)).find(
      (runner) => runner.id === needle || runner.name === needle
    ) ?? null
  );
}

export function newestRunner(runners: RunnerRecord[]): RunnerRecord | null {
  return (
    runners
      .slice()
      .sort((left, right) =>
        left.lastSeenAt === right.lastSeenAt
          ? 0
          : left.lastSeenAt < right.lastSeenAt
            ? 1
            : -1
      )[0] ?? null
  );
}
