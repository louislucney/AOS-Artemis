import type { IosPoint } from "../device/ios-actions.js";
import type { StructuredDevice } from "../structured/device.js";
import type { IosUiNode } from "../device/ios.js";
import type {
  StructuredAction,
  StructuredActionExpect,
  StructuredStepDependency,
  StructuredTarget
} from "../figma/structured-actions.js";
import { redactSecretValues } from "../redaction.js";
import { normalizeMatchText } from "./script-plan.js";

export type StructuredIosStepStatus = "passed" | "failed" | "error" | "warning" | "skipped" | "unverified";

export interface StructuredStepEvent {
  phase: "start" | "finish";
  stepIndex: number;
  action: StructuredAction["action"];
  status?: StructuredIosStepStatus;
}

export interface StructuredIosStepResult {
  index: number;
  action: StructuredAction["action"];
  status: StructuredIosStepStatus;
  target?: StructuredTarget;
  resolvedBy?: "id" | "label" | "value" | "point" | "ancestor";
  expected?: StructuredActionExpect;
  actual?: {
    texts: string[];
    screen: { width: number; height: number } | null;
    nodes?: Array<{
      type: string;
      id: string;
      label: string;
      value: string;
      rect: { x: number; y: number; width: number; height: number };
    }>;
  };
  /** 断言严重度；有 expect 时缺省 hard。 */
  severity?: "hard" | "soft";
  /** secretRef 填写后的回读校验结果（无字段映射/密码/point 目标为 skipped）。 */
  verified?: "ok" | "skipped" | "mismatch";
  /** 依赖的步骤未通过，本步骤未执行。 */
  dependencySkipped?: boolean;
  error?: string;
}

export interface StructuredIosRunResult {
  status: "passed" | "failed" | "error" | "unverified";
  steps: StructuredIosStepResult[];
  error?: string;
  /** 软断言失败数；仅 expect mismatch 计入。 */
  softFailures: number;
  /** 硬断言失败数；target/secret/设备错误不在此列。 */
  hardFailures: number;
  /** 观察/事件回调降级，不改变 verdict。 */
  observationErrors: string[];
}

export interface StructuredSecretField {
  value: string;
  kind: "account" | "password" | "token" | "otp" | "other";
  target?: StructuredTarget;
  fallbackTargets?: StructuredTarget[];
  screen?: string;
  label?: string;
}

export interface StructuredIosRunInput {
  device: StructuredDevice;
  actions: StructuredAction[];
  /** Per-step observation timeout; default 8000ms. */
  stepTimeoutMs?: number;
  /** Poll interval while waiting for UI stability; default 150ms. */
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** 被测应用 id（包名/bundleId）；最低校验开启时，缺失则无 expect 步骤未验证。 */
  appPackage?: string | null;
  /** 无 expect 步骤的最低断言（非加载态 + 前台应用）；默认开启，false 关闭（AOS_STRUCTURED_MIN_CHECK=0）。 */
  minCheck?: boolean;
  /** 执行期 secret 解析；返回 null/undefined 时该步显式失败，不回退明文。 */
  resolveSecret?: (ref: string) => string | null | undefined;
  /** 字段映射：secretRef 未显式给 target 时按 alias 解析目标，并用于回读校验。 */
  resolveSecretField?: (ref: string) => StructuredSecretField | null | undefined;
  /** 失败证据需要完整最后观察屏 AX：默认关闭，由 case-runner 按环境开关传入。 */
  captureAx?: boolean;
  /** 步骤依赖；仅软失败/跳过会沿依赖闭包阻断后续步骤。 */
  dependencies?: StructuredStepDependency[];
  /** 只读步骤事件；回调异常记入 observationErrors，不改变 verdict。 */
  onStepEvent?: (event: StructuredStepEvent) => void | Promise<void>;
}

function pointOfTarget(target: StructuredTarget): IosPoint | null {
  if (target.kind !== "point") return null;
  const match = /^(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(target.value.trim());
  if (!match) return null;
  const x = Number(match[1]);
  const y = Number(match[2]);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function targetMatches(node: IosUiNode, target: StructuredTarget): boolean {
  if (target.kind === "resource-id" || target.kind === "view-tag") {
    return node.id === target.value;
  }
  if (
    target.kind === "content-desc" ||
    target.kind === "semantics-label" ||
    target.kind === "text"
  ) {
    const wanted = normalizeMatchText(target.value);
    return (
      normalizeMatchText(node.label) === wanted || normalizeMatchText(node.value) === wanted
    );
  }
  return false;
}

function visibleNodes(
  nodes: IosUiNode[],
  screen: { width: number; height: number } | null
): IosUiNode[] {
  return nodes.filter((node) => {
    if (!Number.isFinite(node.rect.width) || !Number.isFinite(node.rect.height)) return false;
    if (node.rect.width <= 0 || node.rect.height <= 0) return false;
    if (screen === null) return true;
    return (
      node.rect.x < screen.width &&
      node.rect.y < screen.height &&
      node.rect.x + node.rect.width > 0 &&
      node.rect.y + node.rect.height > 0
    );
  });
}

function resolveTarget(
  nodes: IosUiNode[],
  action: StructuredAction,
  options: { preferEditable?: boolean } = {}
): { point: IosPoint; node?: IosUiNode; target: StructuredTarget; resolvedBy: StructuredIosStepResult["resolvedBy"] } | { error: string } {
  const targets = [action.target, ...(action.fallbackTargets ?? [])].filter(
    (target): target is StructuredTarget => target !== undefined
  );
  for (const target of targets) {
    const point = pointOfTarget(target);
    if (point !== null) {
      return { point, target, resolvedBy: "point" };
    }
    let matches = nodes.filter((node) => targetMatches(node, target));
    if (options.preferEditable === true && matches.length > 1) {
      const editable = matches.filter((node) => /textfield|edittext|securetextfield/i.test(node.type));
      if (editable.length > 0) matches = editable;
    }
    if (matches.length > 1) return { error: `target-ambiguous:${target.kind}:${target.value}` };
    if (matches.length === 1) {
      const node = matches[0]!;
      return {
        point: {
          x: node.rect.x + node.rect.width / 2,
          y: node.rect.y + node.rect.height / 2
        },
        node,
        target,
        resolvedBy:
          target.kind === "resource-id" || target.kind === "view-tag"
            ? "id"
            : target.kind === "text"
              ? "value"
              : "label"
      };
    }
  }
  return { error: "target-not-found" };
}

function textsOf(nodes: IosUiNode[]): string[] {
  const out: string[] = [];
  for (const node of nodes) {
    for (const value of [node.label, node.value]) {
      const text = value.trim();
      if (text !== "") out.push(text);
    }
  }
  return [...new Set(out)];
}

function expectError(
  expect: StructuredActionExpect | undefined,
  nodes: IosUiNode[]
): string | null {
  if (expect === undefined) return null;
  const texts = textsOf(nodes);
  const normalized = texts.map(normalizeMatchText);
  const all = normalized.join(" | ");
  if (expect.screen !== undefined) {
    const wanted = normalizeMatchText(expect.screen);
    if (!normalized.includes(wanted)) return `screen-mismatch:${expect.screen}`;
  }
  for (const hint of expect.hints ?? []) {
    const wanted = normalizeMatchText(hint);
    if (!all.includes(wanted)) return `hint-missing:${hint}`;
  }
  for (const absent of expect.absent ?? []) {
    const wanted = normalizeMatchText(absent);
    if (all.includes(wanted)) return `unexpected-text:${absent}`;
  }
  return null;
}

function sameFieldValue(expected: string, actual: string): boolean {
  if (normalizeMatchText(expected) === normalizeMatchText(actual)) return true;
  const canonical = (text: string): string => text.replace(/[^0-9a-z]/gi, "").toLowerCase();
  const wanted = canonical(expected);
  return wanted !== "" && canonical(actual) === wanted;
}

/** secretRef 填写后的回读：按同一 target 找到控件，比较 value/label。 */
async function verifySecretField(input: {
  device: StructuredDevice;
  screen: { width: number; height: number } | null;
  action: StructuredAction;
  expected: string;
  timeoutMs: number;
  pollMs: number;
  sleep: (ms: number) => Promise<void>;
}): Promise<"ok" | "skipped" | "mismatch"> {
  if (input.action.target === undefined || input.action.target.kind === "point") return "skipped";
  const deadline = Date.now() + Math.min(input.timeoutMs, 2000);
  for (;;) {
    const nodes = visibleNodes(await input.device.nodes(), input.screen);
    const resolved = resolveTarget(nodes, input.action, { preferEditable: true });
    if (!("error" in resolved) && resolved.node !== undefined) {
      const actual =
        resolved.node.value.trim() !== "" ? resolved.node.value : resolved.node.label;
      if (sameFieldValue(input.expected, actual)) return "ok";
    }
    if (Date.now() >= deadline) return "mismatch";
    await input.sleep(Math.max(input.pollMs, 100));
  }
}

const LOADING_TYPE = /activityindicator|progressindicator|progressview|progressbar|loading/i;
const LOADING_TEXT = /^(?:loading|加载中|正在加载|正在载入|載入中|載入|请稍候|請稍候|稍候)[.…。!！\s]*$/i;

/** 加载指示器判定：类型（ActivityIndicator/ProgressBar）或整段文本只是加载提示。
 * 静态 spinner 的 AX 签名两次观测不变，不得据此当作稳定页证据。 */
function loadingNode(nodes: IosUiNode[]): IosUiNode | null {
  return (
    nodes.find((node) => {
      if (LOADING_TYPE.test(node.type)) return true;
      const text = (node.label || node.value).trim();
      return text !== "" && LOADING_TEXT.test(text);
    }) ?? null
  );
}

async function observeStable(
  device: StructuredDevice,
  screen: { width: number; height: number } | null,
  timeoutMs: number,
  pollMs: number,
  sleep: (ms: number) => Promise<void>
): Promise<{ nodes: IosUiNode[]; loading: boolean }> {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  let latest: IosUiNode[] = [];
  let loading = false;
  for (;;) {
    const nodes = visibleNodes(await device.nodes(), screen);
    const signature = nodes
      .map((node) => `${node.id}\u0000${node.label}\u0000${node.value}\u0000${node.rect.x},${node.rect.y},${node.rect.width},${node.rect.height}`)
      .join("\n");
    latest = nodes;
    loading = loadingNode(nodes) !== null;
    if (!loading && signature === last) return { nodes, loading: false };
    last = signature;
    if (Date.now() >= deadline) return { nodes: latest, loading };
    await sleep(pollMs);
  }
}

/** Minimal deterministic iOS runner for Phase 1 `actions[]`.
 * No LLM: target resolution + action + stable AX observation + expect checks.
 * Supports tap/type/wait; back/swipe are explicitly unsupported on iOS. */
export async function runStructuredIosCase(
  input: StructuredIosRunInput
): Promise<StructuredIosRunResult> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const stepTimeoutMs = input.stepTimeoutMs ?? 8000;
  const pollMs = input.pollMs ?? 150;
  const results: StructuredIosStepResult[] = [];
  const secretValues = new Set<string>();
  const observationErrors: string[] = [];
  let softFailures = 0;
  let hardFailures = 0;
  let screen: { width: number; height: number } | null = null;
  try {
    screen = await input.device.size();
  } catch {
    screen = null;
  }

  const dependents = new Map<number, number[]>();
  for (const dependency of input.dependencies ?? []) {
    for (const parent of dependency.dependsOn) {
      const children = dependents.get(parent);
      if (children === undefined) dependents.set(parent, [dependency.stepIndex]);
      else children.push(dependency.stepIndex);
    }
  }
  const blockedBy = new Map<number, number>();
  const blockDependents = (root: number): void => {
    const queue = [root];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const dependent of dependents.get(current) ?? []) {
        if (blockedBy.has(dependent)) continue;
        blockedBy.set(dependent, root);
        queue.push(dependent);
      }
    }
  };
  const emit = async (event: StructuredStepEvent): Promise<void> => {
    if (input.onStepEvent === undefined) return;
    try {
      await input.onStepEvent(event);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      observationErrors.push(`step ${event.stepIndex} ${event.phase}: ${message}`);
    }
  };
  const finishStep = async (step: StructuredIosStepResult): Promise<void> => {
    results.push(step);
    await emit({
      phase: "finish",
      stepIndex: step.index,
      action: step.action,
      status: step.status
    });
  };
  const resultOf = (
    status: StructuredIosRunResult["status"],
    error?: string
  ): StructuredIosRunResult => ({
    status,
    steps: results,
    ...(error === undefined ? {} : { error }),
    softFailures,
    hardFailures,
    observationErrors: [...observationErrors]
  });

  for (const action of [...input.actions].sort((left, right) => left.stepIndex - right.stepIndex)) {
    const base: StructuredIosStepResult = {
      index: action.stepIndex,
      action: action.action,
      status: "error",
      ...(action.target === undefined ? {} : { target: action.target }),
      ...(action.expect === undefined
        ? {}
        : { expected: action.expect, severity: action.expect.severity ?? "hard" })
    };
    await emit({ phase: "start", stepIndex: action.stepIndex, action: action.action });
    const blockedReason = blockedBy.get(action.stepIndex);
    if (blockedReason !== undefined) {
      await finishStep({
        ...base,
        status: "skipped",
        dependencySkipped: true,
        error: `dependency-skipped:${blockedReason}`
      });
      continue;
    }
    if (action.action === "back" || action.action === "swipe") {
      await finishStep({ ...base, error: "unsupported-action" });
      return resultOf("error", `step ${action.stepIndex}: unsupported-action`);
    }

    try {
      if (action.action === "tap" || action.action === "type") {
        let secretRef: string | null = null;
        let secretField: StructuredSecretField | null = null;
        if (
          action.action === "type" &&
          action.input?.kind === "secretRef" &&
          typeof action.input.ref === "string" &&
          action.input.ref !== ""
        ) {
          secretRef = action.input.ref;
          secretField = input.resolveSecretField?.(secretRef) ?? null;
        }
        const effectiveAction: StructuredAction =
          action.target === undefined && secretField?.target !== undefined
            ? {
                ...action,
                target: secretField.target,
                ...(secretField.fallbackTargets === undefined
                  ? {}
                  : { fallbackTargets: secretField.fallbackTargets })
              }
            : action;
        if (effectiveAction.target !== undefined) base.target = effectiveAction.target;
        if (secretField?.screen !== undefined) {
          const screenNodes = visibleNodes(await input.device.nodes(), screen);
          const wanted = normalizeMatchText(secretField.screen);
          const all = textsOf(screenNodes).map(normalizeMatchText).join(" | ");
          if (!all.includes(wanted)) {
            const error = `field-screen-mismatch:${secretField.screen}`;
            await finishStep({ ...base, error });
            return resultOf("failed", `step ${action.stepIndex}: ${error}`);
          }
        }
        const resolved = resolveTarget(
          visibleNodes(await input.device.nodes(), screen),
          effectiveAction,
          { preferEditable: action.action === "type" }
        );
        if ("error" in resolved) {
          await finishStep({ ...base, error: resolved.error });
          return resultOf("failed", `step ${action.stepIndex}: ${resolved.error}`);
        }
        base.resolvedBy = resolved.resolvedBy;
        await input.device.tap(resolved.point.x, resolved.point.y);
        if (action.action === "type") {
          if (action.input === undefined) {
            await finishStep({ ...base, error: "type-input-missing" });
            return resultOf("error", `step ${action.stepIndex}: type-input-missing`);
          }
          let typeText: string;
          if (action.input.kind === "text" && typeof action.input.text === "string") {
            typeText = action.input.text;
          } else if (action.input.kind === "secretRef") {
            const ref = action.input.ref;
            if (typeof ref !== "string" || ref === "") {
              await finishStep({ ...base, error: "type-input-missing" });
              return resultOf("error", `step ${action.stepIndex}: type-input-missing`);
            }
            const resolvedSecret =
              secretField !== null ? secretField.value : input.resolveSecret?.(ref);
            if (
              resolvedSecret === undefined ||
              resolvedSecret === null ||
              resolvedSecret === ""
            ) {
              const error = `secret-unresolved:${ref}`;
              await finishStep({ ...base, error });
              return resultOf("error", `step ${action.stepIndex}: ${error}`);
            }
            typeText = resolvedSecret;
            secretValues.add(resolvedSecret);
          } else {
            await finishStep({ ...base, error: "type-input-missing" });
            return resultOf("error", `step ${action.stepIndex}: type-input-missing`);
          }
          await sleep(120);
          const shouldClear =
            action.clear === true ||
            (action.clear !== false && action.input.kind === "secretRef");
          if (shouldClear && input.device.clearText !== undefined) {
            const knownLength = resolved.node?.value.trim().length ?? 0;
            const clearLength =
              knownLength > 0 ? knownLength : action.input.kind === "secretRef" ? 100 : 0;
            if (clearLength > 0) {
              await input.device.clearText(Math.min(clearLength, 200));
            }
          }
          await input.device.inputText(typeText, resolved.point);
          if (action.hideKeyboard !== false && input.device.hideKeyboard !== undefined) {
            await input.device.hideKeyboard().catch(() => undefined);
          }
          if (secretRef !== null) {
            const verifiable =
              action.verify !== false &&
              secretField?.kind !== "password" &&
              effectiveAction.target !== undefined &&
              effectiveAction.target.kind !== "point";
            if (!verifiable) {
              base.verified = "skipped";
            } else {
              const verified = await verifySecretField({
                device: input.device,
                screen,
                action: effectiveAction,
                expected: typeText,
                timeoutMs: action.expect?.timeoutMs ?? action.timeoutMs ?? stepTimeoutMs,
                pollMs,
                sleep
              });
              base.verified = verified;
              if (verified === "mismatch") {
                const error = `field-mismatch:${secretRef}`;
                await finishStep({ ...base, status: "failed", error });
                return resultOf("failed", `step ${action.stepIndex}: ${error}`);
              }
            }
          }
        }
      } else if (action.action === "wait") {
        await sleep(action.timeoutMs ?? Math.min(stepTimeoutMs, 1000));
      }
      const observed = await observeStable(
        input.device,
        screen,
        action.expect?.timeoutMs ?? action.timeoutMs ?? stepTimeoutMs,
        pollMs,
        sleep
      );
      base.actual = {
        texts: textsOf(observed.nodes)
          .map((text) => redactSecretValues(text, secretValues))
          .slice(0, 30),
        screen,
        ...(input.captureAx === true
          ? {
              nodes: observed.nodes.slice(0, 500).map((node) => ({
                type: node.type,
                id: redactSecretValues(node.id, secretValues),
                label: redactSecretValues(node.label, secretValues),
                value: redactSecretValues(node.value, secretValues),
                rect: node.rect
              }))
            }
          : {})
      };
      const mismatch = expectError(action.expect, observed.nodes);
      if (mismatch !== null) {
        const severity = action.expect?.severity ?? "hard";
        if (severity === "soft") {
          softFailures += 1;
          await finishStep({ ...base, status: "warning", error: mismatch, severity });
          blockDependents(action.stepIndex);
          continue;
        }
        hardFailures += 1;
        await finishStep({ ...base, status: "failed", error: mismatch, severity });
        return resultOf("failed", `step ${action.stepIndex}: ${mismatch}`);
      }
      if (action.expect === undefined && input.minCheck !== false) {
        let violation: string | null = null;
        let unavailable: string | null = null;
        const expectedApp = input.appPackage?.trim();
        if (observed.loading) {
          violation = "loading-state:still-loading";
        } else if (observed.nodes.length === 0) {
          unavailable = "observation-empty";
        } else if (!expectedApp) {
          unavailable = "foreground-app-unspecified";
        } else if (input.device.foregroundApp === undefined) {
          unavailable = "foreground-unsupported";
        } else {
          try {
            const actual = (await input.device.foregroundApp())?.trim();
            if (!actual) unavailable = "foreground-unavailable";
            else if (actual !== expectedApp) violation = `foreground-lost:${actual}`;
          } catch {
            unavailable = "foreground-unavailable";
          }
        }
        if (violation !== null) {
          hardFailures += 1;
          await finishStep({ ...base, status: "failed", error: violation, severity: "hard" });
          return resultOf("failed", `step ${action.stepIndex}: ${violation}`);
        }
        if (unavailable !== null) {
          await finishStep({ ...base, status: "unverified", error: unavailable });
          return resultOf("unverified", `step ${action.stepIndex}: ${unavailable}`);
        }
      }
      await finishStep({ ...base, status: "passed" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await finishStep({ ...base, error: message });
      return resultOf("error", `step ${action.stepIndex}: ${message}`);
    }
  }
  return resultOf("passed");
}

/** Platform-neutral alias: the runner only depends on `StructuredDevice`. */
export const runStructuredCase = runStructuredIosCase;
