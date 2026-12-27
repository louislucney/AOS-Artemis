import type { CreateRegressionTaskInput, RegressionTaskRecord, SuiteRunRecord } from "../db/types.js";
import { parseRunFirstCause } from "../figma/first-cause.js";

export type TargetedRerunScope = "first-cause" | "affected";

export class TargetedRerunError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400) {
    super(message);
  }
}

export function buildTargetedRerunInput(
  rootPath: string,
  task: RegressionTaskRecord,
  run: SuiteRunRecord,
  scope: TargetedRerunScope,
  createdBy: string
): CreateRegressionTaskInput {
  if (["pending", "claimed", "running", "stopping"].includes(task.status)) {
    throw new TargetedRerunError("原任务尚未结束，请等待终态后定向重跑。", 409);
  }
  if (run.regressionTaskId !== task.id) throw new TargetedRerunError("所选批次不属于该任务，不能定向重跑。");
  const cause = parseRunFirstCause(run.firstCause);
  if (cause === null || !run.cases.some((entry) => entry.caseId === cause.caseId && ["failed", "timeout", "submit-error"].includes(entry.status))) {
    throw new TargetedRerunError("该批次缺少可核验的首因线索，请复核原始证据后重新选择用例。");
  }
  const ref = task.refs.find((entry) => entry.caseSetId === run.caseSetId && entry.featureKey === run.featureKey);
  const hostId = task.claimedHostId ?? task.targetHostId;
  if (ref === undefined || !["ios", "android"].includes(run.platform) || !task.platforms.includes(run.platform) || !run.device || !hostId) {
    throw new TargetedRerunError("该批次缺少原用例集、平台、设备或执行主机，无法安全定向重跑；请显式新建任务。");
  }
  if (scope === "affected" && (cause.kind !== "isolation" || cause.skippedCaseIds.length === 0)) {
    throw new TargetedRerunError("该批次没有已记录的级联隔离范围，不推断其它失败与首因同源。");
  }
  const caseIds = [...new Set([cause.caseId, ...(scope === "affected" ? cause.skippedCaseIds : [])])];
  if (scope === "affected" && cause.skippedCaseIds.some((id) => run.cases.some((entry) => entry.caseId === id))) {
    throw new TargetedRerunError("隔离范围与已执行用例冲突，请复核批次记录。");
  }
  return {
    rootPath,
    refs: [{ ...ref }],
    platforms: [run.platform],
    baseline: task.baseline,
    createdBy,
    targetHostId: hostId,
    createdHostId: task.createdHostId,
    deviceSerial: run.device,
    priority: task.priority,
    appAssetId: task.appAssetId,
    appPackage: task.appPackage,
    appInstallMode: task.appInstallMode,
    appVersionExpected: task.appVersionExpected,
    resetPolicy: task.resetPolicy,
    materialsAssetId: task.materialsAssetId,
    caseIds
  };
}
