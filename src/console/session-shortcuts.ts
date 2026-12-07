import type { ExecutionCapabilities } from "../figma/session-control.js";

/** 面板会话快捷键的输入快照：只读状态/能力，事件目标由调用方投影。 */
export interface SessionShortcutInput {
  key: string;
  tagName?: string | null;
  isContentEditable?: boolean;
  timelineFocused?: boolean;
  /** 实际会话接管状态（P0 恒 false）；不是能力位。 */
  takeoverActive?: boolean;
  /** @deprecated 旧调用方别名，等价 takeoverActive。 */
  deviceTakeover?: boolean;
  status: string;
  capabilities: SessionShortcutCapabilities;
  isComposing?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  currentStepId?: string;
}

/** P0 能力矩阵的快捷键子集；skip 预留给未来显式能力，当前任何引擎都不置 true。 */
export type SessionShortcutCapabilities = Pick<
  ExecutionCapabilities,
  "pause" | "resume" | "retryStep" | "retryCase"
> & { skip?: boolean };

export type SessionShortcutAction =
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "retry-step"; stepId: string }
  | { kind: "retry-case" }
  | { kind: "skip" };

/**
 * 纯决策函数：页面内联处理器序列化同一份源码，避免浏览器端复制一套分叉逻辑。
 * 不引用模块级常量，保证 `sessionShortcutAction.toString()` 可直接嵌入页面。
 */
export function sessionShortcutAction(input: SessionShortcutInput): SessionShortcutAction | null {
  const tag = (input.tagName ?? "").trim().toUpperCase();
  const interactive =
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    tag === "OPTION" ||
    tag === "BUTTON" ||
    tag === "A" ||
    tag === "SUMMARY";
  if (
    input.isComposing === true ||
    input.metaKey === true ||
    input.ctrlKey === true ||
    input.altKey === true ||
    input.isContentEditable === true ||
    input.timelineFocused !== true ||
    input.takeoverActive === true ||
    input.deviceTakeover === true ||
    interactive
  ) {
    return null;
  }
  const capabilities = input.capabilities;
  if (capabilities === undefined || capabilities === null) return null;
  if (input.key === " " || input.key === "Space" || input.key === "Spacebar") {
    if (!capabilities.pause || !capabilities.resume) return null;
    if (input.status === "running") return { kind: "pause" };
    if (input.status === "paused") return { kind: "resume" };
    return null;
  }
  if (input.key === "r" || input.key === "R") {
    if (input.status === "running" && capabilities.retryStep) {
      return { kind: "retry-step", stepId: input.currentStepId ?? "" };
    }
    if (
      (input.status === "completed" ||
        input.status === "cancelled" ||
        input.status === "error") &&
      capabilities.retryCase
    ) {
      return { kind: "retry-case" };
    }
    return null;
  }
  if (input.key === "s" || input.key === "S") {
    return capabilities.skip === true && input.status === "running"
      ? { kind: "skip" }
      : null;
  }
  return null;
}

export function shouldHandleSessionShortcut(input: SessionShortcutInput): boolean {
  return sessionShortcutAction(input) !== null;
}

export interface SessionShortcutHint {
  key: string;
  label: string;
}

export function sessionShortcutHints(
  capabilities: SessionShortcutCapabilities,
  status: string
): SessionShortcutHint[] {
  const hints: SessionShortcutHint[] = [];
  if (capabilities.pause && capabilities.resume) {
    hints.push({ key: "Space", label: "暂停 / 继续" });
  }
  if (capabilities.retryStep) {
    hints.push({ key: "R", label: "重试当前步骤" });
  } else if (capabilities.retryCase) {
    hints.push({
      key: "R",
      label:
        status === "completed" || status === "cancelled" || status === "error"
          ? "重跑该用例"
          : "重跑该用例（会话结束后）"
    });
  }
  if (capabilities.skip === true) {
    hints.push({ key: "S", label: "跳过当前步骤" });
  }
  return hints;
}
