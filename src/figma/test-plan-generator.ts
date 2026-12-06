import { createHash } from "node:crypto";

import { z } from "zod";

import { describeChatError, type ChatFn, type ChatMessage } from "../llm/chat.js";
import type { GeneratedCase } from "./design-store.js";
import type {
  ActionPlanStep,
  ManualPlanStep,
  PlanStep,
  PlanStepDraft,
  TestPlan
} from "./test-plan.js";
import { applyPlanEdit, createTestPlan } from "./test-plan.js";
import type { StructuredAction } from "./structured-actions.js";

export type PlanGenerationErrorCode =
  | "plan-generation-invalid"
  | "plan-generation-unavailable";

export class PlanGenerationError extends Error {
  readonly code: PlanGenerationErrorCode;

  constructor(code: PlanGenerationErrorCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = "PlanGenerationError";
    this.code = code;
  }
}

export interface PlanGenerationDeps {
  chat?: ChatFn | null;
}

export interface PlanFromGeneratedCaseOptions {
  planId: string;
}

export type GenerateTestPlanInput =
  | { sourceCase: GeneratedCase; planId?: string }
  | { goal: string; taskDesc?: string; planId?: string };

export interface RegenerateTestPlanStepRequest {
  stepId: string;
  instruction: string;
  expectedRevision: number;
}

const trimmedText = z.string().trim().min(1);

const highLevelStepSchema = z.strictObject({
  kind: z.enum(["action", "manual"]),
  instruction: trimmedText
});

const highLevelPlanSchema = z.strictObject({
  steps: z.array(highLevelStepSchema).min(1)
});

const stepInstructionSchema = z.strictObject({
  instruction: trimmedText
});

const HIGH_LEVEL_SYSTEM_PROMPT = [
  "你是移动应用测试计划助手。把测试目标拆成高层步骤。",
  '只输出 JSON：{"steps":[{"kind":"action","instruction":"..."},{"kind":"manual","instruction":"..."}]}',
  "action 表示可由执行器完成的用户操作，manual 表示需要人工准备或确认的步骤。",
  "禁止输出 selector、坐标、structured、postcondition 或任何 native 定位信息；每步用一句中文描述。"
].join("\n");

const STEP_SYSTEM_PROMPT = [
  "你是测试计划步骤编辑助手。根据用户要求改写指定步骤的说明。",
  '只输出 JSON：{"instruction":"..."}',
  "禁止输出 selector、坐标、structured、postcondition 或任何 native 定位信息。"
].join("\n");

function invalid(detail: string): PlanGenerationError {
  return new PlanGenerationError("plan-generation-invalid", detail);
}

function unavailable(detail: string): PlanGenerationError {
  return new PlanGenerationError("plan-generation-unavailable", detail);
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
    .join("；");
}

function parseJsonPayload(raw: unknown): unknown {
  if (typeof raw !== "string") return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const body = (fenced?.[1] ?? raw).trim();
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1)) as unknown;
  } catch {
    return null;
  }
}

async function callChat(
  chat: ChatFn | null | undefined,
  messages: ChatMessage[]
): Promise<string> {
  if (chat === undefined || chat === null) {
    throw unavailable("未配置可用 LLM");
  }
  try {
    return await chat(messages);
  } catch (error) {
    throw unavailable(`LLM 调用失败（${describeChatError(error)}）`);
  }
}

function parseHighLevelPlan(raw: string): z.infer<typeof highLevelPlanSchema> {
  const payload = parseJsonPayload(raw);
  if (payload === null) {
    throw invalid("LLM 输出不是合法 JSON");
  }
  const parsed = highLevelPlanSchema.safeParse(payload);
  if (!parsed.success) {
    throw invalid(`LLM 输出不符合计划约束（${formatIssues(parsed.error)}）`);
  }
  return parsed.data;
}

function parseStepInstruction(raw: string): string {
  const payload = parseJsonPayload(raw);
  if (payload === null) {
    throw invalid("LLM 输出不是合法 JSON");
  }
  const parsed = stepInstructionSchema.safeParse(payload);
  if (!parsed.success) {
    throw invalid(`LLM 输出不符合步骤约束（${formatIssues(parsed.error)}）`);
  }
  return parsed.data.instruction;
}

function instructionFor(action: StructuredAction): string {
  const target = action.target?.value.trim();
  switch (action.action) {
    case "tap":
      return target === undefined || target === "" ? "点击目标" : `点击「${target}」`;
    case "type":
      if (target !== undefined && target !== "") return `在「${target}」输入`;
      return action.input?.kind === "secretRef" ? "填写密钥字段" : "输入文本";
    case "back":
      return "返回上一屏";
    case "swipe":
      return "滑动屏幕";
    case "wait":
      return "等待界面就绪";
  }
}

function structuredOf(
  action: StructuredAction
): Omit<StructuredAction, "stepIndex" | "expect"> {
  const { stepIndex: _stepIndex, expect: _expect, ...structured } = action;
  return structured;
}

function planIdForGoal(goal: string, taskDesc: string | undefined): string {
  const digest = createHash("sha256")
    .update(`${goal}\u0000${taskDesc ?? ""}`)
    .digest("hex")
    .slice(0, 12);
  return `plan-${digest}`;
}

function summarizeStep(step: PlanStep): string {
  switch (step.kind) {
    case "action":
      return `${step.id} [action] ${step.action.instruction}`;
    case "manual":
      return `${step.id} [manual] ${step.instruction}`;
    case "assert":
      return `${step.id} [assert]`;
    case "wait":
      return `${step.id} [wait]`;
    case "launch":
      return `${step.id} [launch]`;
  }
}

/** P0 局部重生成只改写动作/人工说明，不重写断言、等待或启动语义。 */
export function isRegenerablePlanStep(
  step: PlanStep
): step is ActionPlanStep | ManualPlanStep {
  return step.kind === "action" || step.kind === "manual";
}

async function requestHighLevelPlan(
  goal: string,
  taskDesc: string | undefined,
  chat: ChatFn | null | undefined
): Promise<z.infer<typeof highLevelPlanSchema>> {
  const user =
    taskDesc === undefined
      ? `测试目标：${goal}`
      : `测试目标：${goal}\n补充说明：${taskDesc}`;
  const raw = await callChat(chat, [
    { role: "system", content: HIGH_LEVEL_SYSTEM_PROMPT },
    { role: "user", content: user }
  ]);
  return parseHighLevelPlan(raw);
}

async function requestStepInstruction(
  plan: TestPlan,
  target: PlanStep,
  instruction: string,
  chat: ChatFn | null | undefined
): Promise<string> {
  const lines = [
    `计划目标：${plan.source.intent}`,
    ...(plan.source.taskDesc === undefined
      ? []
      : [`任务描述：${plan.source.taskDesc}`]),
    "步骤：",
    ...plan.steps.map((step) => summarizeStep(step)),
    `当前步骤：${target.id}`,
    `改写要求：${instruction}`
  ];
  const raw = await callChat(chat, [
    { role: "system", content: STEP_SYSTEM_PROMPT },
    { role: "user", content: lines.join("\n") }
  ]);
  return parseStepInstruction(raw);
}

export function planFromGeneratedCase(
  generatedCase: GeneratedCase,
  options: PlanFromGeneratedCaseOptions
): TestPlan {
  const steps: PlanStepDraft[] = [];
  let stepNumber = 0;
  let groupNumber = 0;

  for (const action of generatedCase.actions) {
    groupNumber += 1;
    stepNumber += 1;
    const actionId = `s${stepNumber}`;
    const groupId = `g${groupNumber}`;
    steps.push({
      id: actionId,
      groupId,
      kind: "action",
      action: {
        instruction: instructionFor(action),
        structured: structuredOf(action)
      },
      confidence: 1
    });
    if (action.expect !== undefined) {
      stepNumber += 1;
      steps.push({
        id: `s${stepNumber}`,
        groupId,
        dependsOn: [actionId],
        kind: "assert",
        expectation: action.expect,
        severity: action.expect.severity ?? "hard"
      });
    }
  }

  const trimmedTaskDesc = generatedCase.taskDesc.trim();
  const taskDesc = trimmedTaskDesc === "" ? undefined : generatedCase.taskDesc;
  const intent =
    generatedCase.name.trim() !== ""
      ? generatedCase.name
      : taskDesc ?? generatedCase.id;

  return createTestPlan({
    id: options.planId,
    source: {
      intent,
      ...(taskDesc === undefined ? {} : { taskDesc })
    },
    steps
  });
}

export async function generateTestPlan(
  input: GenerateTestPlanInput,
  deps: PlanGenerationDeps = {}
): Promise<TestPlan> {
  if ("sourceCase" in input) {
    const planId = input.planId?.trim();
    return planFromGeneratedCase(input.sourceCase, {
      planId:
        planId === undefined || planId === ""
          ? `plan-${input.sourceCase.id}`
          : planId
    });
  }

  const goal = input.goal.trim();
  if (goal === "") {
    throw invalid("测试目标为空");
  }
  const rawTaskDesc = input.taskDesc?.trim();
  const taskDesc =
    rawTaskDesc === undefined || rawTaskDesc === ""
      ? undefined
      : rawTaskDesc;
  const highLevel = await requestHighLevelPlan(goal, taskDesc, deps.chat);
  const explicitPlanId = input.planId?.trim();

  return createTestPlan({
    id:
      explicitPlanId === undefined || explicitPlanId === ""
        ? planIdForGoal(goal, taskDesc)
        : explicitPlanId,
    source: {
      intent: goal,
      ...(taskDesc === undefined ? {} : { taskDesc })
    },
    steps: highLevel.steps.map((step, index): PlanStepDraft => {
      const id = `s${index + 1}`;
      if (step.kind === "manual") {
        return { id, kind: "manual", instruction: step.instruction };
      }
      return {
        id,
        kind: "action",
        action: { instruction: step.instruction },
        confidence: 0.5
      };
    })
  });
}

export async function regenerateTestPlanStep(
  plan: TestPlan,
  request: RegenerateTestPlanStepRequest,
  deps: PlanGenerationDeps = {}
): Promise<TestPlan> {
  const stepIndex = plan.steps.findIndex((step) => step.id === request.stepId);
  if (stepIndex === -1) {
    throw invalid(`未找到步骤：${request.stepId}`);
  }
  const target = plan.steps[stepIndex];
  if (!isRegenerablePlanStep(target)) {
    throw invalid(`步骤 ${target.id}（${target.kind}）不支持局部重生成`);
  }
  if (request.expectedRevision !== plan.revision) {
    throw new Error(
      `stale-plan: 期望 revision ${String(request.expectedRevision)}，当前 ${String(plan.revision)}`
    );
  }
  const instruction = request.instruction.trim();
  if (instruction === "") {
    throw invalid("重生成指令为空");
  }

  const rewritten = await requestStepInstruction(
    plan,
    target,
    instruction,
    deps.chat
  );
  const replacement: PlanStep =
    target.kind === "action"
      ? { ...target, action: { ...target.action, instruction: rewritten } }
      : { ...target, instruction: rewritten };
  const steps = plan.steps.map((step, index) =>
    index === stepIndex ? replacement : step
  );
  return applyPlanEdit(plan, {
    expectedRevision: request.expectedRevision,
    steps
  });
}
