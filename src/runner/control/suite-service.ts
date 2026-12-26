import fs from "node:fs";
import path from "node:path";

import type { ProjectStore, TaskEvidenceUpload } from "../../db/types.js";
import { configDirAbs } from "../../artemis/assembly.js";
import { loadProject } from "../../config/loader.js";
import { designFlowsPath } from "../../figma/design-source.js";
import {
  DataLeaseError,
  DataLeaseRegistry,
  type DataLeaseRecord,
  type DataResource,
  type DataRiskLevel
} from "../../figma/data-lease.js";
import {
  normalizeStoredSystemDialog,
  writeSystemDialog
} from "../../figma/system-dialog-store.js";
import {
  readTaskExecutionPlan,
  writeTaskExecutionPlanForTask
} from "../../figma/task-execution-plan.js";
import { readTaskJourneyPlan } from "../../figma/task-journey.js";
import { leaseTokenMatches } from "./lease-token.js";
import { errorMessage, logWarn, writeFileAtomic } from "../../util.js";
import { RunnerControlError } from "./errors.js";
import { assertLlmProject, resolveCenterLlm } from "./llm-resolver.js";
import { listAllRunners } from "../host-runners.js";
import { runnerTtlFrom, staleClaimMsFromEnv } from "../status.js";

const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_DOCUMENT_BYTES = 20 * 1024 * 1024;

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function assertProject(
  store: ProjectStore,
  rootPath: string,
  hostId: string
): Promise<void> {
  const rows = (await store.listProjects()).filter(
    (project) => project.rootPath === rootPath
  );
  if (rows.length === 0) throw new RunnerControlError("not-found", `项目未登记：${rootPath}`);
  if (rows.some((project) => project.hostId === hostId)) return;
  if (rows.length === 1 && rows[0]!.hostId === null) return;
  throw new RunnerControlError("forbidden", `项目不属于主机 ${hostId}`);
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value.trim() === "") {
    throw new RunnerControlError("invalid-state", `参数 ${key} 必须是非空字符串`);
  }
  return value;
}

function requireObject<T>(args: Record<string, unknown>, key: string): T {
  const value = asRecord(args[key]);
  if (value === null) throw new RunnerControlError("invalid-state", `参数 ${key} 必须是对象`);
  return value as T;
}

/** 控制面返回的项目视图：只给 runner 必需的定位信息，绝不回传 Figma token。 */
function sanitizeProject<T extends { figmaToken: string | null } | null>(project: T): T {
  if (project === null) return project;
  return { ...project, figmaToken: null };
}


/** suite 数据面领域服务：收口 host/project/task 校验与 store 操作，HTTP 层只做鉴权/路由。 */
export class SuiteControlService {
  constructor(
    private readonly store: ProjectStore,
    private readonly hostId: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly instanceId: string = "",
    private readonly publicBaseUrl: string = ""
  ) {}

  /** 跨主机 runner 只被授权访问中心指定的默认项目；其余仍按项目 host 校验。 */
  private async assertRunnerProject(rootPath: string, _hostId?: string): Promise<void> {
    const defaultProject = (this.env.AOS_RUNNER_DEFAULT_PROJECT ?? "").trim();
    if (
      defaultProject !== "" &&
      path.resolve(defaultProject) === path.resolve(rootPath)
    ) {
      const row = await this.projectRowForRoot(rootPath, this.hostId);
      if (row === null) {
        throw new RunnerControlError("not-found", `项目未登记：${rootPath}`);
      }
      return;
    }
    await assertProject(this.store, rootPath, this.hostId);
  }

  private async assertTaskInstance(rootPath: string, taskId: string): Promise<void> {
    const task = await this.store.getRegressionTask(rootPath, taskId);
    if (task === null) throw new RunnerControlError("not-found", `未知任务 ${taskId}`);
    this.assertTaskInstanceRecord(task);
  }

  private assertTaskInstanceRecord(task: {
    id: string;
    claimedInstanceId: string | null;
  }): void {
    const claimed = (task.claimedInstanceId ?? "").trim();
    if (claimed !== "" && claimed !== this.instanceId) {
      throw new RunnerControlError(
        "instance-mismatch",
        `任务 ${task.id} 已绑定执行实例 ${claimed}，当前实例 ${this.instanceId || "（缺失）"} 不能写入`
      );
    }
  }

  private async listProjectsSafe(): Promise<Awaited<ReturnType<ProjectStore["listProjects"]>>> {
    try {
      return await this.store.listProjects();
    } catch (error) {
      logWarn(`读取项目列表失败：${errorMessage(error)}`);
      return [];
    }
  }

  /** 主机级清扫：runner 行可能注册在别的项目，按全局 id + 心跳汇总在线集合。 */
  private async collectOnlineRunnerIds(offlineBefore: string): Promise<string[] | null> {
    try {
      const projects = await this.store.listProjects();
      const ids = new Set<string>();
      for (const project of projects) {
        const runners = await this.store
          .scopeHost(project.hostId)
          .listRunners(project.rootPath, 1000);
        for (const runner of runners) {
          if (runner.lastSeenAt > offlineBefore) ids.add(runner.id);
        }
      }
      return [...ids];
    } catch (error) {
      // 在线集合不可靠时返回 null，让存储按中心侧心跳字段自行判断（fail closed）。
      logWarn(`汇总在线 runner 失败，改用中心心跳字段：${errorMessage(error)}`);
      return null;
    }
  }

  private async assertRunnerOwnedByHost(runnerId: string, instanceId?: string): Promise<void> {
    const runner =
      (await listAllRunners(this.store)).find((entry) => entry.id === runnerId) ?? null;
    if (runner === null || runner.hostId !== this.hostId) {
      throw new RunnerControlError(
        "forbidden",
        `runner ${runnerId} 不属于主机 ${this.hostId}`
      );
    }
    if (instanceId !== undefined && runner.instanceId !== instanceId) {
      throw new RunnerControlError(
        "instance-mismatch",
        `runner ${runnerId} 实例 ${runner.instanceId ?? "（缺失）"} 与请求实例 ${instanceId || "（缺失）"} 不匹配`
      );
    }
  }

  private async isHostProject(rootPath: string): Promise<boolean> {
    return (await this.store.scopeHost(this.hostId).getProjectByPath(rootPath)) !== null;
  }

  private async projectRowForRoot(
    rootPath: string,
    preferHostId: string | null
  ): Promise<{ rootPath: string; hostId: string | null } | null> {
    const rows = (await this.store.listProjects()).filter(
      (project) => project.rootPath === rootPath
    );
    if (rows.length === 0) return null;
    const defaultProject = (this.env.AOS_RUNNER_DEFAULT_PROJECT ?? "").trim();
    const isDefault =
      defaultProject !== "" && path.resolve(defaultProject) === path.resolve(rootPath);
    // 默认项目由中心登记；优先最早一行，避免 runner 自己 upsert 出的重复行抢走归属。
    const hit = isDefault
      ? [...rows].sort((left, right) => left.createdAt.localeCompare(right.createdAt))[0]!
      : ((preferHostId === null
          ? undefined
          : rows.find((project) => project.hostId === preferHostId)) ?? rows[0]!);
    return { rootPath: hit.rootPath, hostId: hit.hostId };
  }

  /** 跨项目任务只能被目标主机/认领主机读取；本机项目内的无主任务除外。 */
  private async assertTaskHostScope(found: {
    rootPath: string;
    task: { targetHostId: string | null; claimedHostId: string | null };
  }): Promise<void> {
    const { task } = found;
    if (task.targetHostId === this.hostId || task.claimedHostId === this.hostId) return;
    if (task.targetHostId !== null || task.claimedHostId !== null) {
      throw new RunnerControlError(
        "forbidden",
        `任务不属于主机 ${this.hostId}（目标 ${task.targetHostId ?? "未指定"} · 认领 ${task.claimedHostId ?? "未指定"}）`
      );
    }
    if (await this.isHostProject(found.rootPath)) return;
    throw new RunnerControlError("forbidden", `任务不属于主机 ${this.hostId}`);
  }

  private async getTaskSafe(
    rootPath: string,
    taskId: string,
    hostId: string | null
  ): Promise<Awaited<ReturnType<ProjectStore["getRegressionTask"]>>> {
    try {
      return await this.store.scopeHost(hostId).getRegressionTask(rootPath, taskId);
    } catch (error) {
      logWarn(`读取任务失败（${rootPath}/${taskId}）：${errorMessage(error)}`);
      return null;
    }
  }

  /** 主机级任务解析：runner 的本地 rootPath 可能属于别的项目；任务以 ID 为准。 */
  private async findTaskAnywhere(
    rootPath: string,
    taskId: string
  ): Promise<{
    rootPath: string;
    hostId: string | null;
    task: NonNullable<Awaited<ReturnType<ProjectStore["getRegressionTask"]>>>;
  } | null> {
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row !== null) {
      const direct = await this.getTaskSafe(row.rootPath, taskId, row.hostId);
      if (direct !== null) return { ...row, task: direct };
    }
    const projects = await this.listProjectsSafe();
    for (const project of projects) {
      if (row !== null && path.resolve(project.rootPath) === path.resolve(row.rootPath)) {
        continue;
      }
      const task = await this.getTaskSafe(project.rootPath, taskId, project.hostId);
      if (task !== null) {
        return { rootPath: project.rootPath, hostId: project.hostId, task };
      }
    }
    return null;
  }

  private async findTaskById(taskId: string): Promise<{
    rootPath: string;
    hostId: string | null;
    task: NonNullable<Awaited<ReturnType<ProjectStore["getRegressionTask"]>>>;
  } | null> {
    const projects = await this.listProjectsSafe();
    for (const project of projects) {
      const task = await this.getTaskSafe(project.rootPath, taskId, project.hostId);
      if (task !== null) {
        return { rootPath: project.rootPath, hostId: project.hostId, task };
      }
    }
    return null;
  }

  private async resolveTaskForRunner(
    rootPath: string,
    taskId: string
  ): Promise<{
    rootPath: string;
    hostId: string | null;
    task: NonNullable<Awaited<ReturnType<ProjectStore["getRegressionTask"]>>>;
  }> {
    const found = await this.findTaskAnywhere(rootPath, taskId);
    if (found === null) {
      throw new RunnerControlError("not-found", `未知任务 ${taskId}`);
    }
    const task = found.task;
    const foreign = path.resolve(found.rootPath) !== path.resolve(rootPath);
    if (
      (task.targetHostId !== null && task.targetHostId !== this.hostId) ||
      (task.claimedHostId !== null && task.claimedHostId !== this.hostId) ||
      (foreign && task.targetHostId !== this.hostId)
    ) {
      throw new RunnerControlError("forbidden", `任务 ${taskId} 不属于主机 ${this.hostId}`);
    }
    return { rootPath: found.rootPath, hostId: found.hostId, task };
  }

  async getTaskBundle(args: Record<string, unknown>): Promise<unknown> {
    const requestedRoot = requireString(args, "rootPath");
    const taskId = requireString(args, "taskId");
    const resolved = await this.resolveTaskForRunner(requestedRoot, taskId);
    const rootPath = resolved.rootPath;
    const task = resolved.task;
    const projectStore = this.store.scopeHost(resolved.hostId);
    const [project, caseSets] = await Promise.all([
      projectStore.getProjectByPath(rootPath),
      projectStore.listCaseSets(rootPath)
    ]);
    const wanted = new Set(task.refs.map((ref) => ref.caseSetId));
    const selected = caseSets.filter((set) => wanted.has(set.id));
    const documents: Array<{
      caseSetId: string;
      featureKey: string;
      jsonPath: string;
      content: string;
    }> = [];
    let totalBytes = 0;
    for (const set of selected) {
      for (const feature of set.features) {
        try {
          const stat = fs.statSync(feature.jsonPath);
          if (stat.size > MAX_DOCUMENT_BYTES || totalBytes + stat.size > MAX_TOTAL_DOCUMENT_BYTES) {
            continue;
          }
          documents.push({
            caseSetId: set.id,
            featureKey: feature.key,
            jsonPath: feature.jsonPath,
            content: fs.readFileSync(feature.jsonPath, "utf8")
          });
          totalBytes += stat.size;
        } catch {
          /* 缺失份由 runner 在执行时如实报“份不可读”，不阻断 bundle。 */
        }
      }
    }
    let flows: { path: string; content: string } | null = null;
    try {
      const loaded = loadProject({
        env: { ...this.env, AOS_PROJECT_DIR: rootPath, AOS_CONFIG: "" }
      });
      const flowsPath = designFlowsPath(
        { configDirAbs: configDirAbs(loaded.config, loaded.rootDir), project: loaded },
        this.env
      );
      const stat = fs.statSync(flowsPath);
      if (stat.size <= MAX_DOCUMENT_BYTES) {
        flows = { path: flowsPath, content: fs.readFileSync(flowsPath, "utf8") };
      }
    } catch {
      flows = null;
    }
    let appAsset: { id: string; filename: string; sha256: string; size: number } | null = null;
    if (task.appAssetId !== null) {
      const asset = await projectStore.getWebAsset(rootPath, task.appAssetId).catch(() => null);
      if (asset !== null && asset.kind === "package") {
        appAsset = {
          id: asset.id,
          filename: asset.filename,
          sha256: asset.sha256,
          size: asset.size
        };
      }
    }
    let materialsAsset: {
      id: string;
      filename: string;
      sha256: string;
      size: number;
      secret: boolean;
    } | null = null;
    if (task.materialsAssetId !== null) {
      const asset = await projectStore
        .getWebAsset(rootPath, task.materialsAssetId)
        .catch(() => null);
      if (asset !== null && asset.kind === "materials") {
        materialsAsset = {
          id: asset.id,
          filename: asset.filename,
          sha256: asset.sha256,
          size: asset.size,
          secret: asset.metadata?.secret === true
        };
      }
    }
    return {
      task,
      project: sanitizeProject(project),
      caseSets: selected,
      documents,
      flows,
      taskPlan: readTaskExecutionPlan(rootPath, taskId),
      journeyPlan: readTaskJourneyPlan(rootPath, taskId),
      appAsset,
      materialsAsset
    };
  }

  async getTask(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    const taskId = requireString(args, "taskId");
    return (await this.resolveTaskForRunner(rootPath, taskId)).task;
  }

  async getTaskApp(args: Record<string, unknown>): Promise<{
    filename: string;
    sha256: string;
    size: number;
    filePath: string;
  }> {
    return await this.taskAssetFile(args, "package");
  }

  async getTaskMaterials(args: Record<string, unknown>): Promise<{
    filename: string;
    sha256: string;
    size: number;
    filePath: string;
  }> {
    return await this.taskAssetFile(args, "materials");
  }

  private async taskAssetFile(
    args: Record<string, unknown>,
    kind: "package" | "materials"
  ): Promise<{ filename: string; sha256: string; size: number; filePath: string }> {
    const requestedRoot = requireString(args, "rootPath");
    const taskId = requireString(args, "taskId");
    const resolved = await this.resolveTaskForRunner(requestedRoot, taskId);
    const rootPath = resolved.rootPath;
    const task = resolved.task;
    const assetId = kind === "package" ? task.appAssetId : task.materialsAssetId;
    if (assetId === null || assetId === undefined) {
      throw new RunnerControlError(
        "not-found",
        `任务 ${taskId} 未选择${kind === "package" ? "安装包" : "测试资料"}`
      );
    }
    const asset = await this.store.getWebAsset(rootPath, assetId);
    if (asset === null || asset.kind !== kind) {
      throw new RunnerControlError(
        "not-found",
        `${kind === "package" ? "安装包" : "测试资料"}资产 ${assetId} 不可用`
      );
    }
    const assetsRoot = path.join(path.resolve(rootPath), ".artemis", "web", "assets");
    let realRoot: string;
    let realFile: string;
    try {
      realRoot = fs.realpathSync(assetsRoot);
      realFile = fs.realpathSync(path.resolve(asset.storagePath));
    } catch {
      throw new RunnerControlError("not-found", `资产文件不可用：${asset.filename}`);
    }
    if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
      throw new RunnerControlError("forbidden", `资产路径越界：${asset.filename}`);
    }
    const stat = fs.statSync(realFile);
    return { filename: asset.filename, sha256: asset.sha256, size: stat.size, filePath: realFile };
  }

  async updateTask(args: Record<string, unknown>): Promise<unknown> {
    const requestedRoot = requireString(args, "rootPath");
    const taskId = requireString(args, "taskId");
    const resolved = await this.resolveTaskForRunner(requestedRoot, taskId);
    this.assertTaskInstanceRecord(resolved.task);
    const patch = requireObject<Parameters<ProjectStore["updateRegressionTask"]>[2]>(args, "patch");
    return await this.store.scopeHost(resolved.hostId).updateRegressionTask(resolved.rootPath, taskId, patch);
  }

  async uploadEvidence(
    args: Record<string, unknown>
  ): Promise<{ saved: string[]; skipped: string[] }> {
    const input = requireObject<TaskEvidenceUpload>(args, "input");
    const resolved = await this.resolveTaskForRunner(input.rootPath, input.taskId);
    if (!/^[A-Za-z0-9._-]+$/.test(input.taskId)) {
      throw new RunnerControlError("invalid-state", "taskId 含非法字符");
    }
    if (!/^[A-Za-z0-9._-]+$/.test(input.traceId)) {
      throw new RunnerControlError("invalid-state", "traceId 含非法字符");
    }
    const allowed = new Set([
      "status.json",
      "stderr.log",
      "stdout.log",
      "error.txt",
      "native-ios.json",
      "native-android.json",
      "execution-evidence.json",
      "evidence-ax.json",
      "ax-final.json"
    ]);
    const screenshotName = /^evidence-shot-\d+\.(png|jpe?g)$/i;
    const dir = path.join(
      resolved.rootPath,
      ".artemis",
      "remote-evidence",
      input.taskId,
      input.traceId
    );
    fs.mkdirSync(dir, { recursive: true });
    const priority = (name: string): number =>
      name === "execution-evidence.json"
        ? 0
        : name === "ax-final.json"
          ? 1
          : screenshotName.test(name)
            ? 3
            : 2;
    const ordered = [...input.files].sort((a, b) => priority(a.name) - priority(b.name));
    const saved: string[] = [];
    const skipped: string[] = [];
    let total = 0;
    for (const file of ordered) {
      if (!allowed.has(file.name) && !screenshotName.test(file.name)) {
        throw new RunnerControlError("invalid-state", `不允许上传证据文件：${file.name}`);
      }
      const buffer = Buffer.from(file.contentBase64, "base64");
      if (buffer.length > 256 * 1024) {
        throw new RunnerControlError("invalid-state", `证据文件超过 256KB：${file.name}`);
      }
      if (total + buffer.length > 1024 * 1024) {
        skipped.push(file.name);
        continue;
      }
      total += buffer.length;
      const target = path.join(dir, file.name);
      writeFileAtomic(target, buffer);
      saved.push(path.relative(resolved.rootPath, target));
    }
    return { saved, skipped };
  }

  private dataLeaseFile(rootPath: string): string {
    const configured = (this.env.AOS_DATA_LEASE_FILE ?? "").trim();
    if (configured !== "") {
      return path.isAbsolute(configured) ? configured : path.join(rootPath, configured);
    }
    return path.join(rootPath, ".artemis", "design", "data-leases.json");
  }

  private dataLeaseLockTimeout(): number {
    const parsed = Number.parseInt(this.env.AOS_DATA_LEASE_LOCK_TIMEOUT_MS ?? "", 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : 5_000;
  }

  private dataLeaseTtl(): number | undefined {
    const parsed = Number.parseInt(this.env.AOS_DATA_LEASE_TTL_MS ?? "", 10);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }

  private leaseError(error: DataLeaseError): RunnerControlError {
    return new RunnerControlError(
      `data-lease-${error.code}` as
        | "data-lease-busy"
        | "data-lease-cooldown"
        | "data-lease-not-found"
        | "data-lease-already-released",
      error.message
    );
  }

  async allocateDataLease(args: Record<string, unknown>): Promise<DataLeaseRecord> {
    const input = requireObject<{
      rootPath: string;
      taskId: string;
      resource: string;
      value: string;
      provider?: string;
      riskLevel?: string;
      cooldownMs?: number;
    }>(args, "input");
    const resolved = await this.resolveTaskForRunner(input.rootPath, input.taskId);
    this.assertTaskInstanceRecord(resolved.task);
    const resources: DataResource[] = ["email", "phone", "otp", "card", "account"];
    if (!resources.includes(input.resource as DataResource)) {
      throw new RunnerControlError("invalid-state", `未知数据资源：${input.resource}`);
    }
    if (input.value.trim() === "") {
      throw new RunnerControlError("invalid-state", "数据值为空");
    }
    const risks: DataRiskLevel[] = ["low", "medium", "high"];
    const riskLevel = risks.includes(input.riskLevel as DataRiskLevel)
      ? (input.riskLevel as DataRiskLevel)
      : undefined;
    const registry = new DataLeaseRegistry({
      file: this.dataLeaseFile(resolved.rootPath),
      lockTimeoutMs: this.dataLeaseLockTimeout(),
      ...(this.dataLeaseTtl() === undefined ? {} : { leaseTtlMs: this.dataLeaseTtl() })
    });
    try {
      return registry.allocate({
        resource: input.resource as DataResource,
        value: input.value,
        taskId: input.taskId,
        ...(input.provider === undefined ? {} : { provider: input.provider }),
        ...(riskLevel === undefined ? {} : { riskLevel }),
        ...(input.cooldownMs === undefined ? {} : { cooldownMs: input.cooldownMs })
      });
    } catch (error) {
      if (error instanceof DataLeaseError) throw this.leaseError(error);
      throw error;
    }
  }

  async releaseDataLease(args: Record<string, unknown>): Promise<DataLeaseRecord> {
    const input = requireObject<{
      rootPath: string;
      taskId: string;
      leaseId: string;
    }>(args, "input");
    const resolved = await this.resolveTaskForRunner(input.rootPath, input.taskId);
    this.assertTaskInstanceRecord(resolved.task);
    const registry = new DataLeaseRegistry({
      file: this.dataLeaseFile(resolved.rootPath),
      lockTimeoutMs: this.dataLeaseLockTimeout(),
      ...(this.dataLeaseTtl() === undefined ? {} : { leaseTtlMs: this.dataLeaseTtl() })
    });
    const lease = registry.get(input.leaseId);
    if (lease === null) {
      throw new RunnerControlError("data-lease-not-found", `未知租约：${input.leaseId}`);
    }
    if (lease.taskId !== undefined && lease.taskId !== input.taskId) {
      throw new RunnerControlError("forbidden", "租约不属于该任务");
    }
    try {
      return registry.release(input.leaseId);
    } catch (error) {
      if (error instanceof DataLeaseError) throw this.leaseError(error);
      throw error;
    }
  }

  async recordSystemDialog(args: Record<string, unknown>): Promise<{ saved: boolean }> {
    const input = requireObject<{
      rootPath: string;
      taskId: string;
      dialog: unknown;
    }>(args, "input");
    const resolved = await this.resolveTaskForRunner(input.rootPath, input.taskId);
    const task = resolved.task;
    this.assertTaskInstanceRecord(task);
    const dialog = normalizeStoredSystemDialog(input.dialog);
    if (dialog === null) {
      throw new RunnerControlError("invalid-state", "系统弹窗记录格式非法");
    }
    if (!task.platforms.includes(dialog.platform)) {
      throw new RunnerControlError(
        "invalid-state",
        `系统弹窗平台 ${dialog.platform} 不在任务目标端`
      );
    }
    return { saved: writeSystemDialog(resolved.rootPath, input.taskId, dialog) };
  }

  async listCaseSets(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    await this.assertRunnerProject(rootPath, this.hostId);
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row === null) return [];
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    return await this.store.scopeHost(row.hostId).listCaseSets(row.rootPath, limit);
  }

  async listTasks(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    await this.assertRunnerProject(rootPath, this.hostId);
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row === null) return [];
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    return await this.store.scopeHost(row.hostId).listRegressionTasks(row.rootPath, limit);
  }

  async recordCaseSet(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["recordCaseSet"]>[0]>(args, "input");
    await this.assertRunnerProject(input.rootPath, this.hostId);
    const row = await this.projectRowForRoot(input.rootPath, this.hostId);
    if (row === null) throw new RunnerControlError("not-found", `项目未登记：${input.rootPath}`);
    return await this.store
      .scopeHost(row.hostId)
      .recordCaseSet({ ...input, rootPath: row.rootPath });
  }

  async listRegisteredManifestPaths(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    await this.assertRunnerProject(rootPath, this.hostId);
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row === null) return [];
    return await this.store.scopeHost(row.hostId).listRegisteredManifestPaths(row.rootPath);
  }

  async getRunByManifestPath(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    const manifestPath = requireString(args, "manifestPath");
    await this.assertRunnerProject(rootPath, this.hostId);
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row === null) return null;
    return await this.store
      .scopeHost(row.hostId)
      .getSuiteRunByManifestPath(row.rootPath, manifestPath);
  }

  async updateCaseVerdict(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["updateCaseVerdict"]>[0]>(
      args,
      "input"
    );
    await this.assertRunnerProject(input.rootPath, this.hostId);
    const row = await this.projectRowForRoot(input.rootPath, this.hostId);
    if (row === null) return false;
    return await this.store
      .scopeHost(row.hostId)
      .updateCaseVerdict({ ...input, rootPath: row.rootPath });
  }

  async setCaseIssueKey(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["setCaseIssueKey"]>[0]>(args, "input");
    await this.assertRunnerProject(input.rootPath, this.hostId);
    const row = await this.projectRowForRoot(input.rootPath, this.hostId);
    if (row === null) return false;
    return await this.store
      .scopeHost(row.hostId)
      .setCaseIssueKey({ ...input, rootPath: row.rootPath });
  }

  async getEarliestRegistration(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    await this.assertRunnerProject(rootPath, this.hostId);
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row === null) return { runs: null, caseSets: null };
    return await this.store
      .scopeHost(row.hostId)
      .getEarliestRegistrationCreatedAt(row.rootPath);
  }

  async recordRun(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["recordSuiteRun"]>[0]>(args, "input");
    const taskId = input.run.regressionTaskId;
    if (taskId !== null && taskId !== "") {
      const resolved = await this.resolveTaskForRunner(input.rootPath, taskId);
      this.assertTaskInstanceRecord(resolved.task);
      return await this.store
        .scopeHost(resolved.hostId)
        .recordSuiteRun({ ...input, rootPath: resolved.rootPath });
    }
    await this.assertRunnerProject(input.rootPath, this.hostId);
    return await this.store.recordSuiteRun(input);
  }

  async listRuns(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    await this.assertRunnerProject(rootPath, this.hostId);
    const rawQuery = args.query;
    const query =
      rawQuery === undefined || rawQuery === null
        ? undefined
        : (asRecord(rawQuery) as Parameters<ProjectStore["listSuiteRuns"]>[1]);
    if (query?.taskId) {
      const found = await this.findTaskById(query.taskId);
      if (found === null) return [];
      await this.assertTaskHostScope(found);
      return await this.store
        .scopeHost(found.hostId)
        .listSuiteRuns(found.rootPath, query);
    }
    return await this.store.listSuiteRuns(rootPath, query);
  }

  async getRun(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    const runId = requireString(args, "runId");
    await this.assertRunnerProject(rootPath, this.hostId);
    return await this.store.getSuiteRun(rootPath, runId);
  }

  /** 跨项目任务的基线：按 taskId 解析任务所属项目，返回最近一条同 ref 运行的 cases。 */
  async getTaskBaseline(args: Record<string, unknown>): Promise<unknown> {
    const taskId = requireString(args, "taskId");
    const found = await this.findTaskById(taskId);
    if (found === null) throw new RunnerControlError("not-found", `未知任务 ${taskId}`);
    await this.assertTaskHostScope(found);
    const caseSetId =
      typeof args.caseSetId === "string" && args.caseSetId.trim() !== ""
        ? args.caseSetId.trim()
        : null;
    const featureKey =
      typeof args.featureKey === "string" && args.featureKey.trim() !== ""
        ? args.featureKey.trim()
        : null;
    const platform = requireString(args, "platform");
    const limit = typeof args.limit === "number" ? Math.max(1, Math.trunc(args.limit)) : 20;
    const runs = await this.store.scopeHost(found.hostId).listSuiteRuns(found.rootPath, {
      ...(caseSetId === null ? {} : { caseSetId }),
      ...(featureKey === null ? {} : { featureKey }),
      platform,
      limit
    });
    const prior = runs.find((run) => run.cases.length > 0);
    return prior === null || prior === undefined ? null : prior.cases;
  }

  /** 跨项目任务的审计：写到任务所属项目，而不是 runner 本地项目。 */
  async recordAuditForTask(args: Record<string, unknown>): Promise<unknown> {
    const taskId = requireString(args, "taskId");
    const rootPath = typeof args.rootPath === "string" ? args.rootPath.trim() : "";
    const found =
      rootPath === ""
        ? await this.findTaskById(taskId)
        : await this.findTaskAnywhere(rootPath, taskId);
    if (found === null || found.task === null) {
      throw new RunnerControlError("not-found", `未知任务 ${taskId}`);
    }
    await this.assertTaskHostScope({ rootPath: found.rootPath, task: found.task });
    const input = requireObject<Parameters<ProjectStore["recordAudit"]>[1]>(args, "input");
    return await this.store.scopeHost(found.hostId).recordAudit(found.rootPath, input);
  }

  async upsertProject(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["upsertProject"]>[0]>(args, "input");
    const defaultProject = (this.env.AOS_RUNNER_DEFAULT_PROJECT ?? "").trim();
    if (
      defaultProject !== "" &&
      path.resolve(defaultProject) === path.resolve(input.rootPath)
    ) {
      const row = await this.projectRowForRoot(input.rootPath, null);
      if (row === null) throw new RunnerControlError("not-found", `项目未登记：${input.rootPath}`);
      return sanitizeProject(
        await this.store.scopeHost(row.hostId).getProjectByPath(row.rootPath)
      );
    }
    const rows = (await this.store.listProjects()).filter(
      (project) => project.rootPath === input.rootPath
    );
    const own = rows.find((project) => project.hostId === this.hostId) ?? null;
    const projectStore = this.store.scopeHost(this.hostId);
    const project = await projectStore.upsertProject({
      ...input,
      name: own?.name ?? input.name,
      hostId: this.hostId,
      updateName: false
    });
    return sanitizeProject(project);
  }

  async getProject(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    await this.assertRunnerProject(rootPath, this.hostId);
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row === null) return null;
    return sanitizeProject(
      await this.store.scopeHost(row.hostId).getProjectByPath(row.rootPath)
    );
  }

  /** 中心分配给 runner 的默认项目；runner 用它作为控制面 rootPath，不需要用户填路径。 */
  async getDefaultProject(): Promise<unknown> {
    const rootPath = (this.env.AOS_RUNNER_DEFAULT_PROJECT ?? "").trim();
    if (rootPath === "") return { found: false };
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row === null) return { found: false };
    const project = await this.store.scopeHost(row.hostId).getProjectByPath(row.rootPath);
    if (project === null) return { found: false };
    return { found: true, rootPath, name: project.name };
  }

  /** Runner 从中心取 LLM 访问方式：返回中心代理 URL（runner token 作为 key），
   * 真实 provider key 不出中心。仅经 runner token + host 校验后返回。 */
  async getLlm(args: Record<string, unknown>): Promise<unknown> {
    const requested = typeof args.rootPath === "string" ? args.rootPath.trim() : "";
    const rootPath =
      requested || (this.env.AOS_RUNNER_DEFAULT_PROJECT ?? "").trim();
    if (rootPath === "") {
      throw new RunnerControlError(
        "invalid-state",
        "中心未配置 AOS_RUNNER_DEFAULT_PROJECT，runner 请求也未带项目"
      );
    }
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    const llmStore = row === null ? this.store : this.store.scopeHost(row.hostId);
    await assertLlmProject(llmStore, this.env, this.hostId, rootPath);
    const active = await resolveCenterLlm(llmStore, this.env, rootPath);
    if (active === null) return { found: false };
    if (active.provider === "google") {
      throw new RunnerControlError(
        "invalid-state",
        "中心 LLM 代理暂不支持 Google provider；请把项目 active LLM 切到 OpenAI 兼容 provider"
      );
    }
    const base = this.publicBaseUrl.trim().replace(/\/+$/, "");
    if (base === "") {
      throw new RunnerControlError("invalid-state", "中心缺少 public base URL，无法生成 LLM 代理地址");
    }
    return {
      found: true,
      entry: {
        name: active.name,
        provider: "custom",
        model: active.model,
        baseUrl: `${base}/panel/api/runners/suite/llm/proxy/${Buffer.from(rootPath, "utf8").toString("base64url")}`,
        apiKey: null
      }
    };
  }

  async upsertHost(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["upsertHost"]>[0]>(args, "input");
    return await this.store.upsertHost({ ...input, id: this.hostId });
  }

  async upsertHostAddresses(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["upsertHostAddresses"]>[0]>(
      args,
      "input"
    );
    return await this.store.upsertHostAddresses({ ...input, hostId: this.hostId });
  }

  async upsertRunner(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["upsertRunner"]>[0]>(args, "input");
    await this.assertRunnerProject(input.rootPath, this.hostId);
    const row = await this.projectRowForRoot(input.rootPath, this.hostId);
    if (row === null) throw new RunnerControlError("not-found", `项目未登记：${input.rootPath}`);
    return await this.store
      .scopeHost(row.hostId)
      .upsertRunner({ ...input, rootPath: row.rootPath, hostId: this.hostId });
  }

  async markStopped(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["markRunnerStopped"]>[0]>(args, "input");
    await this.assertRunnerProject(input.rootPath, this.hostId);
    await this.assertRunnerOwnedByHost(input.runnerId, input.instanceId);
    return await this.store.markRunnerStopped(input);
  }

  async claimTask(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["claimRegressionTask"]>[0]>(args, "input");
    await this.assertRunnerProject(input.rootPath, this.hostId);
    const ownRow = await this.projectRowForRoot(input.rootPath, this.hostId);
    if (ownRow === null) return null;
    const own = await this.store.scopeHost(ownRow.hostId).claimRegressionTask({
      ...input,
      rootPath: ownRow.rootPath,
      hostId: this.hostId
    });
    if (own !== null) return own;
    // 主机级队列：同一台电脑可以领取其它项目里定向到该主机的任务。
    const projects = await this.listProjectsSafe();
    for (const project of projects) {
      if (path.resolve(project.rootPath) === path.resolve(input.rootPath)) continue;
      try {
        const task = await this.store.scopeHost(project.hostId).claimRegressionTask({
          ...input,
          rootPath: project.rootPath,
          hostId: this.hostId,
          requireTargetHost: true
        });
        if (task !== null) return task;
      } catch (error) {
        logWarn(`跨项目领取失败（${project.rootPath}）：${errorMessage(error)}`);
      }
    }
    return null;
  }

  async beginTask(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["beginExecution"]>[0]>(args, "input");
    const resolved = await this.resolveTaskForRunner(input.rootPath, input.taskId);
    this.assertTaskInstanceRecord(resolved.task);
    return await this.store
      .scopeHost(resolved.hostId)
      .beginExecution({ ...input, rootPath: resolved.rootPath });
  }

  async releaseTasks(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["releaseRegressionTasks"]>[0]>(
      args,
      "input"
    );
    await this.assertRunnerProject(input.rootPath, this.hostId);
    await this.assertRunnerOwnedByHost(input.runnerId);
    const ownRow = await this.projectRowForRoot(input.rootPath, this.hostId);
    if (ownRow === null) return 0;
    let released = await this.store
      .scopeHost(ownRow.hostId)
      .releaseRegressionTasks({ ...input, rootPath: ownRow.rootPath });
    const projects = await this.listProjectsSafe();
    for (const project of projects) {
      if (path.resolve(project.rootPath) === path.resolve(input.rootPath)) continue;
      try {
        released += await this.store.scopeHost(project.hostId).releaseRegressionTasks({
          ...input,
          rootPath: project.rootPath
        });
      } catch (error) {
        logWarn(`跨项目释放任务失败（${project.rootPath}）：${errorMessage(error)}`);
      }
    }
    return released;
  }

  async releaseTask(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["releaseRegressionTask"]>[0]>(args, "input");
    if (input.runnerId !== null) await this.assertRunnerOwnedByHost(input.runnerId);
    const resolved = await this.resolveTaskForRunner(input.rootPath, input.taskId);
    await this.assertTaskHostScope(resolved);
    return await this.store.scopeHost(resolved.hostId).releaseRegressionTask({
      ...input,
      rootPath: resolved.rootPath
    });
  }

  async listStopping(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["listStoppingTasks"]>[0]>(args, "input");
    await this.assertRunnerProject(input.rootPath, this.hostId);
    const ownRow = await this.projectRowForRoot(input.rootPath, this.hostId);
    if (ownRow === null) return [];
    const ownProject = ownRow.hostId === this.hostId;
    const keepOwn = (task: { targetHostId: string | null; claimedHostId: string | null }): boolean =>
      task.targetHostId === this.hostId ||
      task.claimedHostId === this.hostId ||
      (ownProject && task.targetHostId === null && task.claimedHostId === null);
    const keepForeign = (task: { targetHostId: string | null; claimedHostId: string | null }): boolean =>
      task.targetHostId === this.hostId || task.claimedHostId === this.hostId;
    const tasks = (await this.store
      .scopeHost(ownRow.hostId)
      .listStoppingTasks({ ...input, rootPath: ownRow.rootPath })).filter(keepOwn);
    const projects = await this.listProjectsSafe();
    for (const project of projects) {
      if (path.resolve(project.rootPath) === path.resolve(input.rootPath)) continue;
      try {
        const more = await this.store.scopeHost(project.hostId).listStoppingTasks({
          ...input,
          rootPath: project.rootPath
        });
        tasks.push(...more.filter(keepForeign));
      } catch (error) {
        logWarn(`跨项目读取取消任务失败（${project.rootPath}）：${errorMessage(error)}`);
      }
    }
    return tasks;
  }

  async finalizeCancellation(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["finalizeCancellation"]>[0]>(
      args,
      "input"
    );
    const resolved = await this.resolveTaskForRunner(input.rootPath, input.taskId);
    return await this.store
      .scopeHost(resolved.hostId)
      .finalizeCancellation({ ...input, rootPath: resolved.rootPath });
  }

  async ackCancellation(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["ackCancellation"]>[0]>(args, "input");
    const resolved = await this.resolveTaskForRunner(input.rootPath, input.taskId);
    return await this.store
      .scopeHost(resolved.hostId)
      .ackCancellation({ ...input, rootPath: resolved.rootPath });
  }

  async cancelTask(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["cancelRegressionTask"]>[0]>(
      args,
      "input"
    );
    const resolved = await this.resolveTaskForRunner(input.rootPath, input.taskId);
    return await this.store.scopeHost(resolved.hostId).cancelRegressionTask({
      ...input,
      rootPath: resolved.rootPath,
      actorHostId: this.hostId
    });
  }

  async releaseStale(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["releaseStaleClaims"]>[0]>(
      args,
      "input"
    );
    await this.assertRunnerProject(input.rootPath, this.hostId);
    const now = Date.now();
    const offlineBefore = new Date(now - runnerTtlFrom(this.env)).toISOString();
    const claimedBefore = new Date(now - staleClaimMsFromEnv(this.env)).toISOString();
    const onlineRunnerIds = await this.collectOnlineRunnerIds(offlineBefore);
    const scopedInput: Parameters<ProjectStore["releaseStaleClaims"]>[0] = {
      ...input,
      offlineBefore,
      claimedBefore,
      claimedHostId: this.hostId,
      ...(onlineRunnerIds === null ? {} : { onlineRunnerIds })
    };
    const ownRow = await this.projectRowForRoot(input.rootPath, this.hostId);
    let released =
      ownRow === null
        ? 0
        : await this.store
            .scopeHost(ownRow.hostId)
            .releaseStaleClaims({ ...scopedInput, rootPath: ownRow.rootPath });
    const projects = await this.listProjectsSafe();
    for (const project of projects) {
      if (path.resolve(project.rootPath) === path.resolve(input.rootPath)) continue;
      try {
        released += await this.store.scopeHost(project.hostId).releaseStaleClaims({
          ...scopedInput,
          rootPath: project.rootPath
        });
      } catch (error) {
        logWarn(`跨项目回收失联领取失败（${project.rootPath}）：${errorMessage(error)}`);
      }
    }
    return released;
  }

  async acquireLeases(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["acquireDeviceLeases"]>[0]>(
      args,
      "input"
    );
    const manualPrefix = "manual:";
    const manualTaskId = input.taskId.startsWith(manualPrefix)
      ? input.taskId.slice(manualPrefix.length)
      : null;
    const found = await this.findTaskById(manualTaskId ?? input.taskId);
    if (found === null) throw new RunnerControlError("not-found", `未知任务 ${input.taskId}`);
    if (manualTaskId === null) {
      if (
        (found.task.targetHostId !== null && found.task.targetHostId !== this.hostId) ||
        (found.task.claimedHostId !== null && found.task.claimedHostId !== this.hostId)
      ) {
        throw new RunnerControlError("forbidden", `任务 ${input.taskId} 不属于主机 ${this.hostId}`);
      }
    } else {
      await this.assertTaskHostScope(found);
    }
    return await this.store.acquireDeviceLeases({
      ...input,
      hostId: this.hostId,
      projectId: found.task.projectId
    });
  }

  async renewLeases(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["renewDeviceLeases"]>[0]>(args, "input");
    const tokens = asRecord((input as { leaseTokens?: unknown }).leaseTokens);
    if (tokens === null) {
      throw new RunnerControlError("forbidden", "suite 租约续租缺少 leaseTokens");
    }
    for (const serial of input.serials) {
      const token = typeof tokens[serial] === "string" ? tokens[serial] : "";
      if (!leaseTokenMatches(this.env, this.hostId, input.taskId, serial, token)) {
        throw new RunnerControlError("forbidden", `suite 设备租约令牌无效（${serial}）`);
      }
    }
    return await this.store.renewDeviceLeases({ ...input, hostId: this.hostId });
  }

  async listSchedules(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    await this.assertRunnerProject(rootPath, this.hostId);
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row === null) return [];
    const limit = typeof args.limit === "number" ? args.limit : undefined;
    return await this.store.scopeHost(row.hostId).listSchedules(row.rootPath, limit);
  }

  async claimSchedule(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["claimScheduleWindow"]>[0]>(
      args,
      "input"
    );
    await this.assertRunnerProject(input.rootPath, this.hostId);
    const row = await this.projectRowForRoot(input.rootPath, this.hostId);
    if (row === null) {
      throw new RunnerControlError("not-found", `项目未登记：${input.rootPath}`);
    }
    const projectStore = this.store.scopeHost(row.hostId);
    const schedule = await projectStore.getSchedule(row.rootPath, input.scheduleId);
    if (schedule === null) {
      throw new RunnerControlError("not-found", `未知定时回归 ${input.scheduleId}`);
    }
    const now = Date.now();
    return await projectStore.claimScheduleWindow({
      rootPath: row.rootPath,
      scheduleId: input.scheduleId,
      firedAt: new Date(now).toISOString(),
      cutoff: new Date(now - schedule.everyMinutes * 60_000).toISOString()
    });
  }

  async updateSchedule(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    const scheduleId = requireString(args, "scheduleId");
    await this.assertRunnerProject(rootPath, this.hostId);
    const row = await this.projectRowForRoot(rootPath, this.hostId);
    if (row === null) return false;
    const patch = requireObject<Parameters<ProjectStore["updateSchedule"]>[2]>(args, "patch");
    return await this.store.scopeHost(row.hostId).updateSchedule(row.rootPath, scheduleId, patch);
  }

  async createTask(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["createRegressionTask"]>[0]>(
      args,
      "input"
    );
    await this.assertRunnerProject(input.rootPath, this.hostId);
    const row = await this.projectRowForRoot(input.rootPath, this.hostId);
    if (row === null) throw new RunnerControlError("not-found", `项目未登记：${input.rootPath}`);
    const task = await this.store.scopeHost(row.hostId).createRegressionTask({
      ...input,
      rootPath: row.rootPath,
      createdHostId: this.hostId
    });
    try {
      writeTaskExecutionPlanForTask(input.rootPath, task, { env: this.env });
    } catch {
      /* plan sidecar 不阻断已创建任务 */
    }
    return task;
  }

  async recordAudit(args: Record<string, unknown>): Promise<unknown> {
    const rootPath = requireString(args, "rootPath");
    await this.assertRunnerProject(rootPath, this.hostId);
    const input = requireObject<Parameters<ProjectStore["recordAudit"]>[1]>(args, "input");
    return await this.store.recordAudit(rootPath, input);
  }

  async releaseLeases(args: Record<string, unknown>): Promise<unknown> {
    const input = requireObject<Parameters<ProjectStore["releaseDeviceLeases"]>[0]>(
      args,
      "input"
    );
    const serials = input.serials ?? [];
    const tokens = asRecord((input as { leaseTokens?: unknown }).leaseTokens);
    if (tokens === null) {
      throw new RunnerControlError("forbidden", "suite 租约释放缺少 leaseTokens");
    }
    for (const serial of serials) {
      const token = typeof tokens[serial] === "string" ? tokens[serial] : "";
      if (!leaseTokenMatches(this.env, this.hostId, input.taskId, serial, token)) {
        throw new RunnerControlError("forbidden", `suite 设备租约令牌无效（${serial}）`);
      }
    }
    return await this.store.releaseDeviceLeases({ ...input, hostId: this.hostId });
  }

  async execute(op: string, args: Record<string, unknown>): Promise<unknown> {
    switch (op) {
      case "getTaskBundle":
        return await this.getTaskBundle(args);
      case "getTask":
        return await this.getTask(args);
      case "getTaskApp":
        return await this.getTaskApp(args);
      case "getTaskMaterials":
        return await this.getTaskMaterials(args);
      case "updateTask":
        return await this.updateTask(args);
      case "uploadEvidence":
        return await this.uploadEvidence(args);
      case "recordSystemDialog":
        return await this.recordSystemDialog(args);
      case "allocateDataLease":
        return await this.allocateDataLease(args);
      case "releaseDataLease":
        return await this.releaseDataLease(args);
      case "listCaseSets":
        return await this.listCaseSets(args);
      case "listTasks":
        return await this.listTasks(args);
      case "recordCaseSet":
        return await this.recordCaseSet(args);
      case "listRegisteredManifestPaths":
        return await this.listRegisteredManifestPaths(args);
      case "getRunByManifestPath":
        return await this.getRunByManifestPath(args);
      case "updateCaseVerdict":
        return await this.updateCaseVerdict(args);
      case "setCaseIssueKey":
        return await this.setCaseIssueKey(args);
      case "getEarliestRegistration":
        return await this.getEarliestRegistration(args);
      case "recordRun":
        return await this.recordRun(args);
      case "listRuns":
        return await this.listRuns(args);
      case "getRun":
        return await this.getRun(args);
      case "getTaskBaseline":
        return await this.getTaskBaseline(args);
      case "recordAuditForTask":
        return await this.recordAuditForTask(args);
      case "upsertProject":
        return await this.upsertProject(args);
      case "getProject":
        return await this.getProject(args);
      case "getDefaultProject":
        return await this.getDefaultProject();
      case "getLlm":
        return await this.getLlm(args);
      case "upsertHost":
        return await this.upsertHost(args);
      case "upsertHostAddresses":
        return await this.upsertHostAddresses(args);
      case "upsertRunner":
        return await this.upsertRunner(args);
      case "markStopped":
        return await this.markStopped(args);
      case "claimTask":
        return await this.claimTask(args);
      case "beginTask":
        return await this.beginTask(args);
      case "releaseTasks":
        return await this.releaseTasks(args);
      case "releaseTask":
        return await this.releaseTask(args);
      case "listStopping":
        return await this.listStopping(args);
      case "finalizeCancellation":
        return await this.finalizeCancellation(args);
      case "ackCancellation":
        return await this.ackCancellation(args);
      case "cancelTask":
        return await this.cancelTask(args);
      case "releaseStale":
        return await this.releaseStale(args);
      case "acquireLeases":
        return await this.acquireLeases(args);
      case "renewLeases":
        return await this.renewLeases(args);
      case "listSchedules":
        return await this.listSchedules(args);
      case "claimSchedule":
        return await this.claimSchedule(args);
      case "updateSchedule":
        return await this.updateSchedule(args);
      case "createTask":
        return await this.createTask(args);
      case "recordAudit":
        return await this.recordAudit(args);
      case "releaseLeases":
        return await this.releaseLeases(args);
      default:
        throw new RunnerControlError("not-found", `未知 suite 数据操作 ${op}`);
    }
  }
}
