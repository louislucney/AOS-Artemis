import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  dumpAndroidUiHierarchy,
  SYSTEM_PACKAGES,
  type AndroidUiNode
} from "./android-system-dialog.js";
import { defaultExec, resolveAdbPath, type ExecFn } from "../device/adb.js";
import { errorMessage } from "../util.js";

export type BlockedPageKind =
  | "system-dialog"
  | "permission"
  | "login-wall"
  | "interstitial"
  | "offline"
  | "app-foreground-lost";

export interface BlockedPageRule {
  id: string;
  kind: BlockedPageKind;
  /** text：按节点文本正则命中；system-dialog：系统包弹窗；foreground-lost：前台已无被测应用。 */
  matcher: "text" | "system-dialog" | "foreground-lost";
  /** 仅统计这些包名内的节点（缺省不限）。 */
  packages?: string[];
  textPattern?: string;
  requireClickable?: boolean;
  /** 登录墙额外要求屏幕上存在输入框，避免把普通登录入口误判为阻塞。 */
  requireInput?: boolean;
  enabled?: boolean;
  owner?: string;
  reason?: string;
  /** 自动恢复目标：点击匹配该正则的可点击节点（系统弹窗规则限系统包内）。
   * 只在调用方显式要求 autoRecover 时生效；缺省不处置。 */
  autoRecoverText?: string;
  /** 显式关闭该规则的自动恢复（缺省随 autoRecoverText 是否存在）。 */
  autoRecover?: boolean;
}

export interface BlockedPageObservation {
  ruleId: string;
  kind: BlockedPageKind;
  summary: string;
  package: string | null;
  matchedText: string | null;
  firstSeenMs: number;
  lastSeenMs: number;
  count: number;
}

/** 自动恢复尝试（只点击规则声明的安全目标，不做 back/滑动等通用处置）。 */
export interface BlockedPageRecovery {
  ruleId: string;
  action: "tap";
  targetText: string;
  bounds: string;
  x: number;
  y: number;
  /** 仅表示点击命令执行成功，不代表阻塞已清除。 */
  ok: boolean;
  error: string | null;
  /** confirmed 仅表示已知阻塞清除，不代表业务断言通过。 */
  verification: "confirmed" | "blocked" | "unverified";
  verificationReason: string | null;
}

export type BlockedPageProbeResult =
  | {
      status: "observed";
      observation: BlockedPageObservation | null;
      signature: string | null;
      /** 自动恢复尝试（仅当调用方要求、规则声明 autoRecoverText 且找到安全目标时返回）。 */
      recovery?: BlockedPageRecovery | null;
    }
  | { status: "unavailable"; reason: string };

/** 屏幕结构签名：只用于"连续多次无变化"的停滞判定，不参与视觉/样式断言。 */
export function uiStructureSignature(nodes: readonly AndroidUiNode[]): string {
  const material = nodes
    .map((node) => [node.package, node.className, node.text, node.desc, node.bounds].join("\u0001"))
    .join("\n");
  return createHash("sha256").update(material).digest("hex").slice(0, 16);
}

export type BlockedPageProbe = (input: {
  serial: string;
  nowMs: number;
  /** true 时对可安全处置的规则尝试一次点击恢复；缺省只检测不处置。 */
  autoRecover?: boolean;
}) => Promise<BlockedPageProbeResult>;

const LAUNCHER_PACKAGES = new Set([
  "com.android.launcher",
  "com.android.launcher3",
  "com.google.android.apps.nexuslauncher",
  "com.sec.android.app.launcher",
  "com.miui.home",
  "com.huawei.android.launcher",
  "com.oppo.launcher",
  "com.vivo.launcher"
]);

const DEFAULT_RULES: BlockedPageRule[] = [
  {
    id: "android-permission",
    kind: "permission",
    matcher: "system-dialog",
    autoRecoverText:
      "^(允许|始终允许|仅在使用中允许|使用应用时允许|仅在使用时允许|Allow|Allow all the time|While using the app|Only while using the app|OK|确定|同意)$"
  },
  { id: "android-system-dialog", kind: "system-dialog", matcher: "system-dialog" },
  { id: "app-foreground-lost", kind: "app-foreground-lost", matcher: "foreground-lost" },
  {
    id: "interstitial-ad",
    kind: "interstitial",
    matcher: "text",
    textPattern: "^(跳过|跳过广告|关闭广告|Skip|Skip ad|Close ad|广告)$|秒.*跳过",
    autoRecoverText: "^(跳过|跳过广告|关闭广告|Skip|Skip ad|Close ad|广告)$|秒.*跳过",
    requireClickable: true
  },
  {
    id: "offline-error",
    kind: "offline",
    matcher: "text",
    textPattern:
      "网络连接失败|网络不可用|当前无网络|无网络连接|网络异常|请检查网络|连接超时|加载失败|Network unavailable|No network|Connection failed|Network error"
  },
  {
    id: "login-wall",
    kind: "login-wall",
    matcher: "text",
    textPattern: "^(登录|登陆|立即登录|手机号登录|Sign in|Log in|Login)$",
    requireClickable: true,
    requireInput: true
  }
];

function clipText(text: string): string {
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

function nodeText(node: AndroidUiNode): string {
  return node.text || node.desc;
}

function ruleRegex(rule: BlockedPageRule): RegExp | null {
  if (rule.textPattern === undefined) return null;
  return compilePattern(rule.textPattern);
}

function compilePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern, "i");
  } catch {
    return null;
  }
}

const BOUNDS_PATTERN = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/;

function boundsCenter(bounds: string): { x: number; y: number } | null {
  const match = BOUNDS_PATTERN.exec(bounds.trim());
  if (match === null) return null;
  const x1 = Number(match[1]);
  const y1 = Number(match[2]);
  const x2 = Number(match[3]);
  const y2 = Number(match[4]);
  if (x2 <= x1 || y2 <= y1) return null;
  return { x: Math.trunc((x1 + x2) / 2), y: Math.trunc((y1 + y2) / 2) };
}

/** 自动恢复目标：规则声明 autoRecoverText 且未显式关闭时，找可点击的安全节点。
 * 系统弹窗规则只在系统包内找按钮，避免误点应用内容。 */
function recoveryTarget(rule: BlockedPageRule, nodes: AndroidUiNode[]): AndroidUiNode | null {
  if (rule.autoRecover === false || rule.autoRecoverText === undefined) return null;
  if (rule.enabled === false) return null;
  const regex = compilePattern(rule.autoRecoverText);
  if (regex === null) return null;
  const candidates = nodes.filter((node) => {
    if (!node.clickable) return false;
    const text = nodeText(node);
    if (text === "" || text.length > 40) return false;
    if (rule.matcher === "system-dialog") return SYSTEM_PACKAGES.has(node.package);
    return rule.packages === undefined || rule.packages.includes(node.package);
  });
  return candidates.find((node) => regex.test(nodeText(node))) ?? null;
}

async function tapAndroidNode(input: {
  serial: string;
  env: NodeJS.ProcessEnv;
  exec: ExecFn;
  ruleId: string;
  targetText: string;
  bounds: string;
  x: number;
  y: number;
}): Promise<Omit<BlockedPageRecovery, "verification" | "verificationReason">> {
  const adb = resolveAdbPath(input.env, process.platform);
  if (adb.path === null) {
    return {
      ruleId: input.ruleId,
      action: "tap",
      targetText: clipText(input.targetText),
      bounds: input.bounds,
      x: input.x,
      y: input.y,
      ok: false,
      error: "adb-not-found"
    };
  }
  try {
    const tapped = await input.exec(
      adb.path,
      ["-s", input.serial, "shell", "input", "tap", String(input.x), String(input.y)],
      { timeoutMs: 10_000, env: input.env }
    );
    const ok = !tapped.error && tapped.code === 0;
    return {
      ruleId: input.ruleId,
      action: "tap",
      targetText: clipText(input.targetText),
      bounds: input.bounds,
      x: input.x,
      y: input.y,
      ok,
      error: ok ? null : tapped.error ?? `adb exit ${String(tapped.code)}`
    };
  } catch (error) {
    return {
      ruleId: input.ruleId,
      action: "tap",
      targetText: clipText(input.targetText),
      bounds: input.bounds,
      x: input.x,
      y: input.y,
      ok: false,
      error: errorMessage(error)
    };
  }
}

function systemDialogNode(nodes: AndroidUiNode[]): AndroidUiNode | null {
  const system = nodes.filter((node) => SYSTEM_PACKAGES.has(node.package));
  if (system.length === 0) return null;
  const dialogish = system.find((node) => /dialog|alert|modal|popup/i.test(node.className));
  if (dialogish !== undefined) return dialogish;
  const button = system.find(
    (node) => node.clickable && /button/i.test(node.className) && nodeText(node) !== ""
  );
  return button ?? null;
}

/** 纯函数：从一次 UI dump 判定是否命中阻塞页。只读，不做任何处置。 */
export function detectBlockedPage(
  nodes: AndroidUiNode[],
  input: { appPackage: string | null; rules: BlockedPageRule[]; nowMs: number }
): BlockedPageObservation | null {
  for (const rule of input.rules) {
    if (rule.enabled === false) continue;
    const scoped =
      rule.packages === undefined
        ? nodes
        : nodes.filter((node) => rule.packages!.includes(node.package));
    if (rule.matcher === "system-dialog") {
      const hit = systemDialogNode(scoped);
      if (hit === null) continue;
      const isPermission = /permissioncontroller/i.test(hit.package);
      if (rule.kind === "permission" && !isPermission) continue;
      if (rule.kind === "system-dialog" && isPermission) continue;
      return observation(rule, hit.package, nodeText(hit) || hit.className, input.nowMs);
    }
    if (rule.matcher === "foreground-lost") {
      if (input.appPackage === null || nodes.length === 0) continue;
      if (nodes.some((node) => node.package === input.appPackage)) continue;
      const foreground = nodes.find(
        (node) => LAUNCHER_PACKAGES.has(node.package) || SYSTEM_PACKAGES.has(node.package)
      );
      if (foreground === undefined) continue;
      return observation(rule, foreground.package, `前台已离开被测应用 ${input.appPackage}`, input.nowMs);
    }
    const regex = ruleRegex(rule);
    if (regex === null) continue;
    if (rule.requireInput === true && !nodes.some((node) => /edittext|textfield/i.test(node.className))) {
      continue;
    }
    const hit = scoped.find((node) => {
      const text = nodeText(node);
      if (text === "" || text.length > 40) return false;
      if (rule.requireClickable === true && !node.clickable) return false;
      return regex.test(text);
    });
    if (hit === undefined) continue;
    return observation(rule, hit.package, nodeText(hit), input.nowMs);
  }
  return null;
}

function observation(
  rule: BlockedPageRule,
  pkg: string,
  text: string,
  nowMs: number
): BlockedPageObservation {
  return {
    ruleId: rule.id,
    kind: rule.kind,
    summary: clipText(text === "" ? rule.id : text),
    package: pkg === "" ? null : pkg,
    matchedText: text === "" ? null : clipText(text),
    firstSeenMs: nowMs,
    lastSeenMs: nowMs,
    count: 1
  };
}

/** 同一规则连续命中只聚合计数与时间窗，避免长任务里证据无限增长。 */
export function recordBlockedPageObservation(
  list: BlockedPageObservation[],
  next: BlockedPageObservation
): BlockedPageObservation[] {
  const existing = list.find((entry) => entry.ruleId === next.ruleId);
  if (existing === undefined) return [...list, next];
  return list.map((entry) =>
    entry.ruleId === next.ruleId
      ? {
          ...entry,
          lastSeenMs: next.lastSeenMs,
          count: entry.count + 1,
          summary: next.summary,
          matchedText: next.matchedText,
          package: next.package
        }
      : entry
  );
}

export interface BlockedPageRuleSet {
  rules: BlockedPageRule[];
  warnings: string[];
  file: string;
}

/** 项目级规则：`.artemis/design/blockers.json` 可禁用内置规则或追加自定义文本规则。
 * 文件缺失/非法一律回退内置规则并显式 warning，不让配置错误静默改变归因口径。 */
export function loadBlockedPageRules(
  rootDir: string,
  env: NodeJS.ProcessEnv = process.env
): BlockedPageRuleSet {
  const override = env.AOS_BLOCKED_PAGE_RULES?.trim();
  const file = override !== undefined && override !== ""
    ? path.resolve(override)
    : path.join(rootDir, ".artemis", "design", "blockers.json");
  if (!fs.existsSync(file)) return { rules: DEFAULT_RULES, warnings: [], file };
  const warnings: string[] = [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { rules: DEFAULT_RULES, warnings: ["blockers.json 不是对象，已回退内置规则"], file };
    }
    const record = parsed as Record<string, unknown>;
    const disabled = new Set(
      Array.isArray(record.disabled)
        ? record.disabled.filter((entry): entry is string => typeof entry === "string")
        : []
    );
    let rules = DEFAULT_RULES.map((rule) =>
      disabled.has(rule.id) ? { ...rule, enabled: false } : rule
    );
    if (Array.isArray(record.rules)) {
      for (const entry of record.rules) {
        const rule = parseCustomRule(entry, warnings);
        if (rule !== null) rules = [...rules.filter((existing) => existing.id !== rule.id), rule];
      }
    }
    return { rules, warnings, file };
  } catch (error) {
    warnings.push(`blockers.json 读取失败：${error instanceof Error ? error.message : String(error)}`);
    return { rules: DEFAULT_RULES, warnings, file };
  }
}

function parseCustomRule(entry: unknown, warnings: string[]): BlockedPageRule | null {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    warnings.push("blockers.json 含非对象规则，已跳过");
    return null;
  }
  const record = entry as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id.trim() : "";
  const kind = record.kind;
  const matcher = record.matcher ?? "text";
  if (id === "" || typeof kind !== "string") {
    warnings.push("blockers.json 规则缺 id/kind，已跳过");
    return null;
  }
  if (matcher !== "text" && matcher !== "system-dialog" && matcher !== "foreground-lost") {
    warnings.push(`规则 ${id} matcher 非法，已跳过`);
    return null;
  }
  if (matcher === "text") {
    if (typeof record.textPattern !== "string" || record.textPattern === "") {
      warnings.push(`规则 ${id} 缺 textPattern，已跳过`);
      return null;
    }
    if (ruleRegex({ textPattern: record.textPattern } as BlockedPageRule) === null) {
      warnings.push(`规则 ${id} textPattern 不是合法正则，已跳过`);
      return null;
    }
  }
  if (
    typeof record.autoRecoverText === "string" &&
    record.autoRecoverText !== "" &&
    compilePattern(record.autoRecoverText) === null
  ) {
    warnings.push(`规则 ${id} autoRecoverText 不是合法正则，已忽略自动恢复`);
  }
  return {
    id,
    kind: kind as BlockedPageKind,
    matcher,
    ...(Array.isArray(record.packages)
      ? { packages: record.packages.filter((pkg): pkg is string => typeof pkg === "string") }
      : {}),
    ...(typeof record.textPattern === "string" ? { textPattern: record.textPattern } : {}),
    ...(typeof record.autoRecoverText === "string" &&
    record.autoRecoverText !== "" &&
    compilePattern(record.autoRecoverText) !== null
      ? { autoRecoverText: record.autoRecoverText }
      : {}),
    ...(record.autoRecover === false ? { autoRecover: false } : {}),
    ...(record.requireClickable === true ? { requireClickable: true } : {}),
    ...(record.requireInput === true ? { requireInput: true } : {}),
    ...(record.enabled === false ? { enabled: false } : {}),
    ...(typeof record.owner === "string" ? { owner: record.owner } : {}),
    ...(typeof record.reason === "string" ? { reason: record.reason } : {})
  };
}

export function blockedPageProbeEnabled(env: NodeJS.ProcessEnv): boolean {
  return (env.AOS_BLOCKED_PAGE_PROBE ?? "1").trim() !== "0";
}

export function blockedPageProbeIntervalMs(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.AOS_BLOCKED_PAGE_PROBE_INTERVAL_MS ?? 20_000);
  return Number.isFinite(raw) && raw >= 1000 ? raw : 20_000;
}

/** 同一屏幕签名连续命中多少次（探针次数）触发停滞熔断；0 关闭。 */
export function blockedPageStallThreshold(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.AOS_BLOCKED_PAGE_STALL_PROBES ?? 5);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 5;
}

/** 前台离开被测应用连续命中多少次触发熔断；0 关闭。默认比屏幕签名更敏感。 */
export function blockedPageForegroundStallThreshold(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.AOS_BLOCKED_PAGE_FOREGROUND_STALL_PROBES ?? 2);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 2;
}

/** 有限自动恢复（灰度，默认关闭）：=1/true 时对声明 autoRecoverText 的规则点击安全目标。 */
export function blockedPageAutoRecoverEnabled(env: NodeJS.ProcessEnv): boolean {
  const raw = (env.AOS_BLOCKED_PAGE_AUTO_RECOVER ?? "0").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

/** 单用例最多自动恢复次数，默认 3；0 关闭（等同未开启）。 */
export function blockedPageAutoRecoverMax(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.AOS_BLOCKED_PAGE_AUTO_RECOVER_MAX ?? 3);
  return Number.isFinite(raw) && raw >= 0 ? Math.trunc(raw) : 3;
}

async function verifyBlockedPageRecovery(input: {
  serial: string;
  appPackage: string | null;
  env: NodeJS.ProcessEnv;
  exec?: ExecFn;
  rules: BlockedPageRule[];
  nowMs: number;
}): Promise<Pick<BlockedPageRecovery, "verification" | "verificationReason">> {
  const dumped = await dumpAndroidUiHierarchy(input);
  if (dumped.status === "unavailable") {
    return { verification: "unverified", verificationReason: `dump-unavailable:${dumped.reason}` };
  }
  if (dumped.nodes.length === 0) {
    return { verification: "unverified", verificationReason: "empty-nodes" };
  }
  const blocked = detectBlockedPage(dumped.nodes, input);
  if (blocked !== null) {
    return { verification: "blocked", verificationReason: `blocked:${blocked.ruleId}` };
  }
  if (input.appPackage === null || input.appPackage.trim() === "") {
    return { verification: "unverified", verificationReason: "app-package-unknown" };
  }
  if (!dumped.nodes.some((node) => node.package === input.appPackage)) {
    return { verification: "unverified", verificationReason: "app-not-visible" };
  }
  return { verification: "confirmed", verificationReason: null };
}

/** Android 轮询探针：复用系统弹窗同一条 uiautomator dump 通道，失败只降级不阻断执行。 */
export function createAndroidBlockedPageProbe(input: {
  rootDir: string;
  appPackage: string | null;
  env?: NodeJS.ProcessEnv;
  exec?: ExecFn;
  onWarning?: (message: string) => void;
}): BlockedPageProbe {
  const env = input.env ?? process.env;
  const ruleSet = loadBlockedPageRules(input.rootDir, env);
  for (const warning of ruleSet.warnings) input.onWarning?.(warning);
  return async ({ serial, nowMs, autoRecover }) => {
    const dumped = await dumpAndroidUiHierarchy({ serial, env, exec: input.exec });
    if (dumped.status === "unavailable") return { status: "unavailable", reason: dumped.reason };
    const observation = detectBlockedPage(dumped.nodes, {
      appPackage: input.appPackage,
      rules: ruleSet.rules,
      nowMs
    });
    const result = {
      status: "observed" as const,
      observation,
      signature: uiStructureSignature(dumped.nodes)
    };
    if (autoRecover !== true || observation === null) return result;
    const rule = ruleSet.rules.find((entry) => entry.id === observation.ruleId);
    if (rule === undefined) return result;
    const target = recoveryTarget(rule, dumped.nodes);
    if (target === null) return result;
    const center = boundsCenter(target.bounds);
    if (center === null) return result;
    const recovery = await tapAndroidNode({
      serial,
      env,
      exec: input.exec ?? defaultExec,
      ruleId: rule.id,
      targetText: nodeText(target),
      bounds: target.bounds,
      x: center.x,
      y: center.y
    });
    const verification = recovery.ok
      ? await verifyBlockedPageRecovery({
          serial,
          appPackage: input.appPackage,
          env,
          exec: input.exec,
          rules: ruleSet.rules,
          nowMs
        })
      : { verification: "unverified" as const, verificationReason: "tap-failed" };
    return { ...result, recovery: { ...recovery, ...verification } };
  };
}
