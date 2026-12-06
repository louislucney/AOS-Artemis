import { z } from "zod";

import type { ResetPolicy } from "../device/reset-policy.js";
import type {
  StructuredAction,
  StructuredActionExpect
} from "./structured-actions.js";

export type ResetMode = ResetPolicy;

export type IntentPlatform = "ios" | "android";
export type IntentRisk = "low" | "normal" | "high";
export type AssertionSeverity = "hard" | "soft";

export type DataRequirement =
  | { kind: "account"; alias: string }
  | { kind: "appReset"; mode: ResetMode }
  | { kind: "manual"; instruction: string };

export interface TestIntent {
  goal: string;
  platforms: IntentPlatform[];
  appVersion?: string;
  dataNeeds?: DataRequirement[];
  risk?: IntentRisk;
  assertions?: string[];
}

export interface TestPlanSource {
  intent: string;
  taskDesc?: string;
}

export type RecoveryPolicy =
  | { kind: "fallback-targets"; maxAttempts: 1 | 2 | 3 }
  | { kind: "llm-relocate"; maxAttempts: 1; requirePostcondition: true }
  | { kind: "manual" };

export interface AppAction {
  instruction: string;
  structured?: Omit<StructuredAction, "stepIndex" | "expect">;
}

export interface WaitCondition {
  timeoutMs?: number;
  expect?: StructuredActionExpect;
}

export interface PlanStepBase {
  id: string;
  groupId?: string;
  dependsOn?: string[];
}

export interface LaunchPlanStep extends PlanStepBase {
  kind: "launch";
  app: string;
  reset: ResetMode;
}

export interface ActionPlanStep extends PlanStepBase {
  kind: "action";
  action: AppAction;
  confidence: number;
  recovery?: RecoveryPolicy;
}

export interface AssertPlanStep extends PlanStepBase {
  kind: "assert";
  expectation: StructuredActionExpect;
  severity: AssertionSeverity;
}

export interface WaitPlanStep extends PlanStepBase {
  kind: "wait";
  condition: WaitCondition;
}

export interface ManualPlanStep extends PlanStepBase {
  kind: "manual";
  instruction: string;
}

export type PlanStep =
  | LaunchPlanStep
  | ActionPlanStep
  | AssertPlanStep
  | WaitPlanStep
  | ManualPlanStep;

export interface TestPlan {
  id: string;
  revision: number;
  source: TestPlanSource;
  steps: PlanStep[];
}

export type AssertPlanStepDraft = Omit<AssertPlanStep, "severity"> & {
  severity?: AssertionSeverity;
};

export type PlanStepDraft =
  | LaunchPlanStep
  | ActionPlanStep
  | AssertPlanStepDraft
  | WaitPlanStep
  | ManualPlanStep;

export interface TestPlanDraft {
  id: string;
  source: TestPlanSource;
  steps: PlanStepDraft[];
}

export interface PlanEdit {
  expectedRevision: number;
  steps: PlanStepDraft[];
}

const text = z.string().trim().min(1);
const exactText = z.string().min(1);
const preservedText = z.string().refine((value) => value.trim() !== "", "文本不能为空白");
const timeoutMsSchema = z.number().finite().positive();

const resetModeSchema = z.enum(["fresh", "app-internal-reset", "reuse", "none"]);
const severitySchema = z.enum(["hard", "soft"]);

const dataRequirementSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("account"), alias: text }),
  z.strictObject({ kind: z.literal("appReset"), mode: resetModeSchema }),
  z.strictObject({ kind: z.literal("manual"), instruction: text })
]);

export const testIntentSchema: z.ZodType<TestIntent> = z.strictObject({
  goal: text,
  platforms: z.array(z.enum(["ios", "android"])).min(1),
  appVersion: text.optional(),
  dataNeeds: z.array(dataRequirementSchema).optional(),
  risk: z.enum(["low", "normal", "high"]).optional(),
  assertions: z.array(text).optional()
});

const structuredTargetSchema = z.strictObject({
  kind: z.enum([
    "resource-id",
    "view-tag",
    "content-desc",
    "semantics-label",
    "text",
    "point"
  ]),
  value: text
});

const structuredActionInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: exactText }),
  z.strictObject({ kind: z.literal("secretRef"), ref: text })
]);

const structuredActionSchema: z.ZodType<
  Omit<StructuredAction, "stepIndex" | "expect">
> = z.strictObject({
  action: z.enum(["tap", "type", "back", "swipe", "wait"]),
  target: structuredTargetSchema.optional(),
  fallbackTargets: z.array(structuredTargetSchema).optional(),
  input: structuredActionInputSchema.optional(),
  timeoutMs: timeoutMsSchema.optional(),
  optional: z.boolean().optional(),
  verify: z.boolean().optional(),
  clear: z.boolean().optional(),
  hideKeyboard: z.boolean().optional()
});

export const appActionSchema: z.ZodType<AppAction> = z.strictObject({
  instruction: text,
  structured: structuredActionSchema.optional()
});

const structuredExpectSchema: z.ZodType<StructuredActionExpect> = z.strictObject({
  screen: text.optional(),
  hints: z.array(preservedText).optional(),
  absent: z.array(preservedText).optional(),
  timeoutMs: timeoutMsSchema.optional(),
  severity: severitySchema.optional()
});

const waitConditionSchema: z.ZodType<WaitCondition> = z.strictObject({
  timeoutMs: timeoutMsSchema.optional(),
  expect: structuredExpectSchema.optional()
});

const recoveryPolicySchema: z.ZodType<RecoveryPolicy> = z.discriminatedUnion(
  "kind",
  [
    z.strictObject({
      kind: z.literal("fallback-targets"),
      maxAttempts: z.union([z.literal(1), z.literal(2), z.literal(3)])
    }),
    z.strictObject({
      kind: z.literal("llm-relocate"),
      maxAttempts: z.literal(1),
      requirePostcondition: z.literal(true)
    }),
    z.strictObject({ kind: z.literal("manual") })
  ]
);

const stepBaseFields = {
  id: text,
  groupId: text.optional(),
  dependsOn: z.array(text).optional()
};

export const planStepSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...stepBaseFields,
    kind: z.literal("launch"),
    app: text,
    reset: resetModeSchema
  }),
  z.strictObject({
    ...stepBaseFields,
    kind: z.literal("action"),
    action: appActionSchema,
    confidence: z.number().min(0).max(1),
    recovery: recoveryPolicySchema.optional()
  }),
  z.strictObject({
    ...stepBaseFields,
    kind: z.literal("assert"),
    expectation: structuredExpectSchema,
    severity: severitySchema.default("hard")
  }),
  z.strictObject({
    ...stepBaseFields,
    kind: z.literal("wait"),
    condition: waitConditionSchema
  }),
  z.strictObject({
    ...stepBaseFields,
    kind: z.literal("manual"),
    instruction: text
  })
]);

function addDependencyIssues(
  steps: ReadonlyArray<{ id: string; dependsOn?: string[] }>,
  ctx: z.RefinementCtx
): void {
  const firstIndex = new Map<string, number>();
  steps.forEach((step, index) => {
    if (firstIndex.has(step.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `步骤 id 重复：${step.id}`,
        path: ["steps", index, "id"]
      });
      return;
    }
    firstIndex.set(step.id, index);
  });
  steps.forEach((step, index) => {
    (step.dependsOn ?? []).forEach((dependency, dependencyIndex) => {
      const dependencyStepIndex = firstIndex.get(dependency);
      if (dependencyStepIndex === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `依赖引用缺失：${dependency}`,
          path: ["steps", index, "dependsOn", dependencyIndex]
        });
        return;
      }
      if (dependencyStepIndex >= index) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `依赖只能指向之前步骤：${dependency}`,
          path: ["steps", index, "dependsOn", dependencyIndex]
        });
      }
    });
  });
}

const testPlanSourceSchema = z.strictObject({
  intent: text,
  taskDesc: text.optional()
});

export const testPlanSchema = z
  .strictObject({
    id: text,
    revision: z.number().int().positive(),
    source: testPlanSourceSchema,
    steps: z.array(planStepSchema)
  })
  .superRefine((plan, ctx) => addDependencyIssues(plan.steps, ctx));

export function createTestPlan(input: TestPlanDraft): TestPlan {
  const plan: TestPlan = testPlanSchema.parse({ ...input, revision: 1 });
  return plan;
}

export function applyPlanEdit(plan: TestPlan, edit: PlanEdit): TestPlan {
  if (edit.expectedRevision !== plan.revision) {
    throw new Error(
      `stale-plan: 期望 revision ${String(edit.expectedRevision)}，当前 ${String(plan.revision)}`
    );
  }
  const current: TestPlan = testPlanSchema.parse(plan);
  const next: TestPlan = testPlanSchema.parse({
    id: current.id,
    revision: current.revision + 1,
    source: current.source,
    steps: edit.steps
  });
  return next;
}
