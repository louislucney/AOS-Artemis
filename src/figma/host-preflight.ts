import { statfs } from "node:fs/promises";

import { defaultExec, resolveAdbPath, type ExecFn } from "../device/adb.js";
import type { IosDevice } from "../device/ios-actions.js";
import type { IosSerialKind } from "../device/ios.js";
import { readIosSystemDialog, type IosSystemDialogResult } from "./ios-system-dialog.js";

export interface HostPreflightResult {
  ok: boolean;
  freeBytes: number | null;
  totalBytes: number | null;
  freePercent: number | null;
  minFreePercent: number;
  reason: "insufficient-disk" | "unavailable" | null;
  message: string;
}

export interface HostPreflightOptions {
  rootPath: string;
  env?: NodeJS.ProcessEnv;
  statfsFn?: typeof statfs;
}

const DEFAULT_MIN_FREE_PERCENT = 10;
const DEFAULT_MIN_FREE_DEVICE_PERCENT = 10;

function minFreePercentFrom(env: NodeJS.ProcessEnv): number {
  const raw = Number.parseFloat(env.AOS_RUNNER_MIN_FREE_DISK_PCT ?? "");
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_MIN_FREE_PERCENT;
  return Math.min(raw, 100);
}

/** 执行机宿主磁盘门禁：只检查项目所在卷，不检查设备本身。
 * 读取失败标 unavailable 但不阻断（避免不同文件系统/容器误伤）。 */
export async function checkHostDisk(options: HostPreflightOptions): Promise<HostPreflightResult> {
  const env = options.env ?? process.env;
  const minFreePercent = minFreePercentFrom(env);
  const statfsFn = options.statfsFn ?? statfs;
  try {
    const stats = await statfsFn(options.rootPath);
    const blockSize = Number(stats.bsize);
    const blocks = Number(stats.blocks);
    const available = Number(stats.bavail);
    if (!Number.isFinite(blockSize) || !Number.isFinite(blocks) || !Number.isFinite(available) || blockSize <= 0 || blocks <= 0) {
      return {
        ok: true,
        freeBytes: null,
        totalBytes: null,
        freePercent: null,
        minFreePercent,
        reason: "unavailable",
        message: "执行机磁盘信息不可用（不阻断）"
      };
    }
    const freeBytes = available * blockSize;
    const totalBytes = blocks * blockSize;
    const freePercent = totalBytes === 0 ? null : (freeBytes / totalBytes) * 100;
    if (minFreePercent > 0 && freePercent !== null && freePercent < minFreePercent) {
      return {
        ok: false,
        freeBytes,
        totalBytes,
        freePercent,
        minFreePercent,
        reason: "insufficient-disk",
        message: `执行机磁盘不足：项目卷剩余 ${freePercent.toFixed(1)}%，低于 AOS_RUNNER_MIN_FREE_DISK_PCT=${minFreePercent}%`
      };
    }
    return {
      ok: true,
      freeBytes,
      totalBytes,
      freePercent,
      minFreePercent,
      reason: null,
      message: `执行机磁盘剩余 ${freePercent === null ? "未知" : `${freePercent.toFixed(1)}%`}`
    };
  } catch (error) {
    return {
      ok: true,
      freeBytes: null,
      totalBytes: null,
      freePercent: null,
      minFreePercent,
      reason: "unavailable",
      message: `执行机磁盘信息不可用（不阻断）：${error instanceof Error ? error.message : String(error)}`
    };
  }
}

export interface DeviceStorageResult {
  ok: boolean;
  serial: string;
  freeBytes: number | null;
  totalBytes: number | null;
  freePercent: number | null;
  minFreePercent: number;
  reason: "insufficient-device-disk" | "unavailable" | null;
  message: string;
}

function deviceThreshold(env: NodeJS.ProcessEnv): number {
  const raw = Number.parseFloat(env.AOS_RUNNER_MIN_FREE_DEVICE_PCT ?? "");
  if (!Number.isFinite(raw) || raw < 0) return DEFAULT_MIN_FREE_DEVICE_PERCENT;
  return Math.min(raw, 100);
}

/** Android 设备 /data 剩余空间检查；探测失败不阻断，避免把远程 adb 差异误判为设备故障。 */
export async function checkAndroidDeviceStorage(input: {
  serial: string;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
}): Promise<DeviceStorageResult> {
  const env = input.env ?? process.env;
  const exec = input.exec ?? defaultExec;
  const minFreePercent = deviceThreshold(env);
  const unavailable = (message: string): DeviceStorageResult => ({
    ok: true,
    serial: input.serial,
    freeBytes: null,
    totalBytes: null,
    freePercent: null,
    minFreePercent,
    reason: "unavailable",
    message
  });
  const adb = resolveAdbPath(env, process.platform);
  if (adb.path === null) return unavailable("adb 不可用，跳过设备存储检查");
  let result;
  try {
    result = await exec(
      adb.path,
      ["-s", input.serial, "shell", "df", "-k", "/data"],
      { timeoutMs: 10_000, env }
    );
  } catch (error) {
    return unavailable(`设备存储检查失败（不阻断）：${error instanceof Error ? error.message : String(error)}`);
  }
  if (result.error || result.code !== 0) {
    return unavailable(`设备存储检查失败（不阻断）：${result.error ?? `exit ${String(result.code)}`}`);
  }
  const lines = result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const dataLine =
    [...lines].reverse().find((line) => /\s\/data$/.test(line)) ??
    (lines.length > 0 ? lines[lines.length - 1]! : "");
  const parts = dataLine.split(/\s+/);
  if (parts.length < 5) return unavailable("设备 df 输出无法解析（不阻断）");
  const blocks = Number(parts[1]);
  const available = Number(parts[3]);
  if (!Number.isFinite(blocks) || !Number.isFinite(available) || blocks <= 0 || available < 0) {
    return unavailable("设备 df 数值无法解析（不阻断）");
  }
  const totalBytes = blocks * 1024;
  const freeBytes = available * 1024;
  const freePercent = totalBytes === 0 ? null : (freeBytes / totalBytes) * 100;
  if (minFreePercent > 0 && freePercent !== null && freePercent < minFreePercent) {
    return {
      ok: false,
      serial: input.serial,
      freeBytes,
      totalBytes,
      freePercent,
      minFreePercent,
      reason: "insufficient-device-disk",
      message: `设备 ${input.serial} 存储不足：/data 剩余 ${freePercent.toFixed(1)}%，低于 AOS_RUNNER_MIN_FREE_DEVICE_PCT=${minFreePercent}%`
    };
  }
  return {
    ok: true,
    serial: input.serial,
    freeBytes,
    totalBytes,
    freePercent,
    minFreePercent,
    reason: null,
    message: `设备 ${input.serial} /data 剩余 ${freePercent === null ? "未知" : `${freePercent.toFixed(1)}%`}`
  };
}

function numericField(text: string, key: string): number | null {
  const match = new RegExp(`(?:^|\\n)\\s*${key}\\s*:\\s*([0-9]+)`, "i").exec(text);
  if (match === null) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** iOS 真机 /data 容器剩余空间：best-effort 走 ideviceinfo 的 disk_usage 域；
 * 工具缺失/输出不识别时不阻断（模拟器由宿主磁盘检查覆盖）。 */
export async function checkIosDeviceStorage(input: {
  serial: string;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
}): Promise<DeviceStorageResult> {
  const env = input.env ?? process.env;
  const exec = input.exec ?? defaultExec;
  const minFreePercent = deviceThreshold(env);
  const unavailable = (message: string): DeviceStorageResult => ({
    ok: true,
    serial: input.serial,
    freeBytes: null,
    totalBytes: null,
    freePercent: null,
    minFreePercent,
    reason: "unavailable",
    message
  });
  const tool = (env.AOS_IDEVICEINFO_PATH ?? "ideviceinfo").trim() || "ideviceinfo";
  let result;
  try {
    result = await exec(tool, ["-u", input.serial, "-q", "com.apple.disk_usage"], {
      timeoutMs: 10_000,
      env
    });
  } catch (error) {
    return unavailable(`iOS 设备存储检查失败（不阻断）：${error instanceof Error ? error.message : String(error)}`);
  }
  if (result.error || result.code !== 0) {
    return unavailable(`iOS 设备存储检查失败（不阻断）：${result.error ?? `exit ${String(result.code)}`}`);
  }
  const freeBytes = numericField(result.stdout, "TotalDataAvailable");
  const totalBytes = numericField(result.stdout, "TotalDataCapacity");
  if (freeBytes === null || totalBytes === null || totalBytes <= 0) {
    return unavailable("iOS disk_usage 输出无法解析（不阻断）");
  }
  const freePercent = (freeBytes / totalBytes) * 100;
  if (minFreePercent > 0 && freePercent < minFreePercent) {
    return {
      ok: false,
      serial: input.serial,
      freeBytes,
      totalBytes,
      freePercent,
      minFreePercent,
      reason: "insufficient-device-disk",
      message: `iOS 设备 ${input.serial} 存储不足：数据卷剩余 ${freePercent.toFixed(1)}%，低于 AOS_RUNNER_MIN_FREE_DEVICE_PCT=${minFreePercent}%`
    };
  }
  return {
    ok: true,
    serial: input.serial,
    freeBytes,
    totalBytes,
    freePercent,
    minFreePercent,
    reason: null,
    message: `iOS 设备 ${input.serial} 数据卷剩余 ${freePercent.toFixed(1)}%`
  };
}

export interface DeviceBootResult {
  ok: boolean;
  serial: string;
  reason: "device-not-booted" | "unavailable" | null;
  message: string;
}

/** Android 设备启动完成检查：未 boot_completed 时不进入安装/用例执行。 */
export async function checkAndroidBootState(input: {
  serial: string;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
}): Promise<DeviceBootResult> {
  const env = input.env ?? process.env;
  const exec = input.exec ?? defaultExec;
  const adb = resolveAdbPath(env, process.platform);
  if (adb.path === null) {
    return { ok: true, serial: input.serial, reason: "unavailable", message: "adb 不可用，跳过启动状态检查" };
  }
  try {
    const result = await exec(
      adb.path,
      ["-s", input.serial, "shell", "getprop", "sys.boot_completed"],
      { timeoutMs: 5_000, env }
    );
    if (result.error || result.code !== 0) {
      return { ok: true, serial: input.serial, reason: "unavailable", message: "设备启动状态读取失败（不阻断）" };
    }
    if (result.stdout.trim() === "1") {
      return { ok: true, serial: input.serial, reason: null, message: "设备已启动完成" };
    }
    return {
      ok: false,
      serial: input.serial,
      reason: "device-not-booted",
      message: `设备 ${input.serial} 尚未完成启动（sys.boot_completed!=1）`
    };
  } catch (error) {
    return {
      ok: true,
      serial: input.serial,
      reason: "unavailable",
      message: `设备启动状态读取失败（不阻断）：${error instanceof Error ? error.message : String(error)}`
    };
  }
}

export type GuidedHostWarningCode = "insufficient-disk" | "unavailable";

/** Guided Session 启动前 iOS 系统弹窗预检的启用条件（与 suite/runner 预检一致）：
 * `AOS_RUNNER_IOS_SYSTEM_DIALOG_CHECK=1` 强制启用、`=0` 关闭；其余情况仅在
 * 真机已配置 AOS_APPIUM_URL 或模拟器已配置 AOS_IDB_PATH 时启用，
 * 避免预检为设备额外拉起 Appium 会话。 */
export function iosSystemDialogCheckEnabled(
  env: NodeJS.ProcessEnv,
  kind: IosSerialKind | null
): boolean {
  const setting = (env.AOS_RUNNER_IOS_SYSTEM_DIALOG_CHECK ?? "").trim();
  if (setting === "0") return false;
  if (setting === "1") return true;
  if (kind === "device") return (env.AOS_APPIUM_URL ?? "").trim() !== "";
  if (kind === "simulator") return (env.AOS_IDB_PATH ?? "").trim() !== "";
  return false;
}

/** 条件式 iOS 系统弹窗预检：只在启用条件满足且读到 Alert 时给出检查项。
 * 弹窗缺省阻断（`AOS_RUNNER_SYSTEM_DIALOG_POLICY=warn` 降级为不阻断警告）；
 * 设备解析失败/不可读一律返回 null（交给后续 Appium 预检，不重复报错）。 */
export async function checkIosSystemDialog(input: {
  serial: string;
  kind: IosSerialKind | null;
  env: NodeJS.ProcessEnv;
  resolveDevice: () => Promise<IosDevice | null>;
  reader?: (input: { device: IosDevice; env?: NodeJS.ProcessEnv }) => Promise<IosSystemDialogResult>;
}): Promise<GuidedHostCheck | null> {
  if (input.kind === null || !iosSystemDialogCheckEnabled(input.env, input.kind)) return null;
  let device: IosDevice | null;
  try {
    device = await input.resolveDevice();
  } catch {
    return null;
  }
  if (device === null) return null;
  const reader = input.reader ?? readIosSystemDialog;
  let dialog: IosSystemDialogResult;
  try {
    dialog = await reader({ device, env: input.env });
  } catch {
    return null;
  }
  if (dialog.status !== "dialog") return null;
  const detail = `iOS 系统弹窗：${dialog.dialog.title ?? "未命名"}${
    dialog.dialog.buttons.length > 0 ? `（按钮：${dialog.dialog.buttons.join(" / ")}）` : ""
  }`;
  const policy = (input.env.AOS_RUNNER_SYSTEM_DIALOG_POLICY ?? "block").trim();
  if (policy === "warn") {
    return { ok: true, reason: null, message: `警告（不阻断）：${detail}`, serial: input.serial };
  }
  return {
    ok: false,
    reason: "system-dialog",
    message: `${detail}；请先在设备上关闭该弹窗后重试启动`,
    serial: input.serial
  };
}

export type GuidedHostCheckReason =
  | HostPreflightResult["reason"]
  | DeviceStorageResult["reason"]
  | DeviceBootResult["reason"]
  | "system-dialog";

export interface GuidedHostCheck {
  ok: boolean;
  reason: GuidedHostCheckReason;
  message: string;
  serial?: string;
  source?: string;
}

export interface GuidedHostGateIssue {
  code: Exclude<GuidedHostCheckReason, null> | "unknown-failure" | "device-missing";
  message: string;
  serial?: string;
  source?: string;
}

export interface GuidedRiskEvent {
  type: "host-risk-accepted";
  code: GuidedHostWarningCode;
  message: string;
  serial?: string;
  source?: string;
}

export interface GuidedHostGateResult {
  ok: boolean;
  blocked: GuidedHostGateIssue[];
  riskEvents: GuidedRiskEvent[];
}

export interface GuidedHostGateOptions {
  /** false 为显式缺设备（硬失败）；true 或 null/未知不凭空制造失败。 */
  devicePresent?: boolean | null;
}

function isGuidedHostWarning(reason: GuidedHostCheckReason): reason is GuidedHostWarningCode {
  return reason === "insufficient-disk" || reason === "unavailable";
}

function checkedTarget(result: GuidedHostCheck): { serial?: string; source?: string } {
  return {
    ...(result.serial === undefined ? {} : { serial: result.serial }),
    ...(result.source === undefined ? {} : { source: result.source })
  };
}

/** Guided Session 的宿主门禁：只有显式列名接受的 insufficient-disk/unavailable
 * 可以风险继续；device-missing 与其余 reason（含 device-not-booted）始终阻断。 */
export function guidedHostGate(
  results: readonly GuidedHostCheck[],
  acceptedWarnings: readonly string[] = [],
  options: GuidedHostGateOptions = {}
): GuidedHostGateResult {
  const accepted = new Set<GuidedHostWarningCode>();
  for (const code of acceptedWarnings) {
    if (isGuidedHostWarning(code as GuidedHostCheckReason)) {
      accepted.add(code as GuidedHostWarningCode);
    }
  }
  const blocked: GuidedHostGateIssue[] = [];
  const riskEvents: GuidedRiskEvent[] = [];
  if (options.devicePresent === false) {
    blocked.push({
      code: "device-missing",
      message: "没有可用设备：Guided Session 不能在没有设备时启动"
    });
  }
  for (const result of results) {
    const target = checkedTarget(result);
    if (isGuidedHostWarning(result.reason)) {
      if (accepted.has(result.reason)) {
        riskEvents.push({
          type: "host-risk-accepted",
          code: result.reason,
          message: result.message,
          ...target
        });
      } else {
        blocked.push({ code: result.reason, message: result.message, ...target });
      }
      continue;
    }
    if (result.reason === null && result.ok) continue;
    blocked.push({
      code: result.reason ?? "unknown-failure",
      message: result.message,
      ...target
    });
  }
  return { ok: blocked.length === 0, blocked, riskEvents };
}
