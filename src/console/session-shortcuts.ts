import type { ExecutionCapabilities } from "../figma/session-control.js";

/** 面板会话快捷键的输入快照：只读状态/能力，事件目标由调用方投影。 */
export interface SessionShortcutInput {
  key: string;
  tagName?: string | null;
  isContentEditable?: boolean;
  timelineFocused?: boolean;
  deviceTakeover?: boolean;
  status: string;
  capabilities: SessionShortcutCapabilities;
  isComposing?: boolean;
  assistiveTech?: boolean;
}

/** P0 能力矩阵的快捷键子集；skip 预留给未来显式能力，当前任何引擎都不置 true。 */
export type SessionShortcutCapabilities = Pick<
  ExecutionCapabilities,
  "pause" | "resume" | "retryStep" | "retryCase"
> & { skip?: boolean };

const NATIVE_CONTROL_TAGS = new Set([
  "INPUT",
  "TEXTAREA",
  "SELECT",
  "OPTION",
  "BUTTON",
  "A",
  "SUMMARY"
]);

const TERMINAL_STATUSES = new Set(["completed", "cancelled", "error"]);

const NO_HANDLE: SessionShortcutInput["capabilities"] = {
  pause: false,
  resume: false,
  retryStep: false,
  retryCase: false
};

export function shouldHandleSessionShortcut(input: SessionShortcutInput): boolean {
  if (input.assistiveTech === true || input.isComposing === true) return false;
  if (input.deviceTakeover === true) return false;
  if (input.timelineFocused !== true) return false;
  if (input.isContentEditable === true) return false;
  const tag = (input.tagName ?? "").trim().toUpperCase();
  if (NATIVE_CONTROL_TAGS.has(tag)) return false;

  const capabilities = input.capabilities ?? NO_HANDLE;
  if (input.key === " " || input.key === "Space" || input.key === "Spacebar") {
    return (
      capabilities.pause &&
      capabilities.resume &&
      (input.status === "running" || input.status === "paused")
    );
  }
  if (input.key === "r" || input.key === "R") {
    if (input.status === "running" && capabilities.retryStep) return true;
    return TERMINAL_STATUSES.has(input.status) && capabilities.retryCase;
  }
  if (input.key === "s" || input.key === "S") {
    return capabilities.skip === true && input.status === "running";
  }
  return false;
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
      label: TERMINAL_STATUSES.has(status) ? "重跑该用例" : "重跑该用例（会话结束后）"
    });
  }
  if (capabilities.skip === true) {
    hints.push({ key: "S", label: "跳过当前步骤" });
  }
  return hints;
}
