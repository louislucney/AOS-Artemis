import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { ResetPolicy } from "../device/reset-policy.js";
import { writeFileAtomic } from "../util.js";
import type { GeneratedCase } from "./design-store.js";
import type {
  StructuredAction,
  StructuredActionExpect,
  StructuredStepDependency
} from "./structured-actions.js";
import { hasMeaningfulExpect, validateStructuredActions } from "./structured-actions.js";
import type {
  AssertPlanStep,
  PlanStep,
  TestPlan
} from "./test-plan.js";
import { planFromGeneratedCase } from "./test-plan-generator.js";

type ManualStepIds = ReadonlySet<string> | readonly string[];

export type PlanCompileIssueCode =
  | "native-target-unconfirmed"
  | "manual-requires-checkpoint"
  | "native-no-actions"
  | "native-invalid-action"
  | "native-assert-empty"
  | "native-explore-unsupported"
  | "native-source-incomplete"
  | "native-launch-order"
  | "dependency-unresolved"
  | "launch-context-conflict";

export interface PlanCompileIssue {
  code: PlanCompileIssueCode;
  stepId?: string;
}

export type PlanCompileLossCode =
  | "structured-action-flattened"
  | "assertion-severity-flattened"
  | "wait-timeout-flattened"
  | "dependency-flattened"
  | "manual-not-confirmed"
  | "aos-expect-stripped";

export interface PlanCompileLoss {
  code: PlanCompileLossCode;
  stepId?: string;
}

export interface PlanCompileOptions {
  sourceCase?: GeneratedCase;
  /** Plan-step IDs whose manual work was confirmed complete before start. */
  completedManualStepIds?: ManualStepIds;
  /** Alias for callers that name the set without `Step`. */
  completedManualIds?: ManualStepIds;
  lockedAppPackage?: string | null;
  resetPolicy?: ResetPolicy | null;
}

export type NativeCompileOptions = PlanCompileOptions;
export type ProxyCompileOptions = PlanCompileOptions;

interface CompiledPlanBase {
  ok: true;
  planId: string;
  planRevision: number;
  generatedCase: GeneratedCase;
  /** Human step text aligned with compiled action indices (proxy: plan-step order). */
  steps: string[];
  resetPolicy: ResetPolicy | null;
  lockedAppPackage: string | null;
}

export interface CompiledNativePlan extends CompiledPlanBase {
  engine: "native";
  dependencies: StructuredStepDependency[];
  stepIndexById: Record<string, number>;
}

export interface CompiledProxyPlan extends CompiledPlanBase {
  engine: "proxy";
  taskDesc: string;
  losses: PlanCompileLoss[];
}

export type CompiledPlan = CompiledNativePlan | CompiledProxyPlan;

export interface NativeCompileFailure {
  ok: false;
  issues: PlanCompileIssue[];
}

export type NativeCompileResult = CompiledNativePlan | NativeCompileFailure;

export interface MaterializedCompiledCase {
  testsPath: string;
}

interface LaunchContext {
  lockedAppPackage: string | null;
  resetPolicy: ResetPolicy | null;
}

interface PendingAction {
  planStepId: string;
  text: string;
  action: StructuredAction;
}

function completedManualSet(options: PlanCompileOptions): ReadonlySet<string> {
  const out = new Set<string>();
  for (const raw of [options.completedManualStepIds, options.completedManualIds]) {
    if (raw === undefined) continue;
    for (const id of raw) out.add(id);
  }
  return out;
}

function addIssue(issues: PlanCompileIssue[], issue: PlanCompileIssue): void {
  if (
    issues.some(
      (entry) => entry.code === issue.code && entry.stepId === issue.stepId
    )
  ) {
    return;
  }
  issues.push(issue);
}

function copyExpectation(expect: StructuredActionExpect): StructuredActionExpect {
  return {
    ...(expect.screen === undefined ? {} : { screen: expect.screen }),
    ...(expect.hints === undefined ? {} : { hints: [...expect.hints] }),
    ...(expect.absent === undefined ? {} : { absent: [...expect.absent] }),
    ...(expect.timeoutMs === undefined ? {} : { timeoutMs: expect.timeoutMs }),
    ...(expect.severity === undefined ? {} : { severity: expect.severity })
  };
}

function assertExpectation(step: AssertPlanStep): StructuredActionExpect {
  return {
    ...copyExpectation(step.expectation),
    severity: step.severity
  };
}

function describeExpectation(expect: StructuredActionExpect): string {
  const parts: string[] = [];
  if (expect.screen !== undefined) parts.push(`屏幕「${expect.screen}」`);
  const hints = expect.hints ?? [];
  if (hints.length > 0) {
    parts.push(`包含「${hints.join("」「")}」`);
  }
  const absent = expect.absent ?? [];
  if (absent.length > 0) {
    parts.push(`不包含「${absent.join("」「")}」`);
  }
  if (expect.timeoutMs !== undefined) {
    parts.push(`${String(expect.timeoutMs)}ms 内`);
  }
  return parts.join("，");
}

function stepTextForAction(action: StructuredAction): string {
  const target = action.target?.value;
  switch (action.action) {
    case "tap":
      return target === undefined ? "点击目标" : `点击「${target}」`;
    case "type":
      if (target !== undefined) return `在「${target}」输入`;
      return action.input?.kind === "secretRef" ? "填写密钥字段" : "输入文本";
    case "back":
      return "返回上一屏";
    case "swipe":
      return "滑动屏幕";
    case "wait":
      return "等待界面就绪";
  }
}

function resolveLaunchContext(
  plan: TestPlan,
  options: PlanCompileOptions,
  issues?: PlanCompileIssue[]
): LaunchContext {
  let lockedAppPackage = options.lockedAppPackage ?? null;
  let resetPolicy = options.resetPolicy ?? null;
  let launched = false;
  let executableSeen = false;
  for (const step of plan.steps) {
    if (step.kind === "launch") {
      if (!launched) {
        lockedAppPackage = step.app;
        resetPolicy = step.reset;
        launched = true;
      } else if (step.app !== lockedAppPackage || step.reset !== resetPolicy) {
        if (issues !== undefined) {
          addIssue(issues, { code: "launch-context-conflict", stepId: step.id });
        }
      }
      if (executableSeen && issues !== undefined) {
        addIssue(issues, { code: "native-launch-order", stepId: step.id });
      }
      continue;
    }
    if (step.kind === "action" || step.kind === "wait" || step.kind === "assert") {
      executableSeen = true;
    }
  }
  return { lockedAppPackage, resetPolicy };
}

function isUneditedProjection(sourceCase: GeneratedCase, plan: TestPlan): boolean {
  try {
    return isDeepStrictEqual(
      planFromGeneratedCase(sourceCase, { planId: plan.id }).steps,
      plan.steps
    );
  } catch {
    return false;
  }
}

export function isNativeReadySource(sourceCase: GeneratedCase): boolean {
  if (sourceCase.engine !== "native" && sourceCase.engine !== "auto") return false;
  if (sourceCase.engineReason != null) return false;
  if (
    sourceCase.actions.some((action) => !hasMeaningfulExpect(action.expect))
  ) {
    return false;
  }
  return (
    sourceCase.scriptProvenance == null ||
    sourceCase.scriptProvenance.asserts === sourceCase.actions.length
  );
}

function screensFor(
  sourceCase: GeneratedCase | undefined,
  steps: readonly PlanStep[],
  actions: readonly StructuredAction[]
): string[] {
  const screens: string[] = [];
  const add = (screen: string | undefined): void => {
    if (screen === undefined || screens.includes(screen)) return;
    screens.push(screen);
  };
  for (const screen of sourceCase?.screens ?? []) add(screen);
  for (const step of steps) {
    if (step.kind === "assert") add(step.expectation.screen);
    if (step.kind === "wait") add(step.condition.expect?.screen);
  }
  for (const action of actions) add(action.expect?.screen);
  return screens;
}

function hintScreensFor(
  sourceCase: GeneratedCase | undefined,
  steps: readonly PlanStep[],
  actions: readonly StructuredAction[]
): Array<{ screen: string; hints: string[] }> {
  const out: Array<{ screen: string; hints: string[] }> = [];
  const add = (screen: string | undefined, hints: string[] | undefined): void => {
    if (screen === undefined || hints === undefined || hints.length === 0) return;
    if (out.some((entry) => entry.screen === screen)) return;
    out.push({ screen, hints: [...hints] });
  };
  for (const entry of sourceCase?.hintScreens ?? []) out.push({ ...entry, hints: [...entry.hints] });
  for (const step of steps) {
    if (step.kind === "assert") add(step.expectation.screen, step.expectation.hints);
    if (step.kind === "wait") add(step.condition.expect?.screen, step.condition.expect?.hints);
  }
  for (const action of actions) add(action.expect?.screen, action.expect?.hints);
  return out;
}

function dependencyIndices(
  step: PlanStep,
  stepIndexById: Readonly<Record<string, number>>
): number[] {
  const out: number[] = [];
  for (const dependency of step.dependsOn ?? []) {
    const index = stepIndexById[dependency];
    if (index === undefined || out.includes(index)) continue;
    out.push(index);
  }
  return out;
}

function compileFastPath(
  plan: TestPlan,
  sourceCase: GeneratedCase,
  context: LaunchContext,
  issues: PlanCompileIssue[]
): NativeCompileResult {
  if (!isNativeReadySource(sourceCase)) {
    addIssue(issues, { code: "native-source-incomplete" });
  }
  if (sourceCase.exploreSteps.length > 0) {
    addIssue(issues, { code: "native-explore-unsupported" });
  }
  if (issues.length > 0) {
    return { ok: false, issues };
  }
  if (sourceCase.actions.length === 0) {
    return { ok: false, issues: [{ code: "native-no-actions" }] };
  }

  const stepIndexById: Record<string, number> = {};
  let actionCursor = 0;
  for (const step of plan.steps) {
    if (step.kind !== "action") continue;
    const sourceAction = sourceCase.actions[actionCursor];
    actionCursor += 1;
    if (sourceAction !== undefined) stepIndexById[step.id] = sourceAction.stepIndex;
  }

  const taskDesc =
    plan.source.taskDesc === undefined
      ? sourceCase.taskDesc.trim() === ""
        ? plan.source.intent
        : sourceCase.taskDesc
      : plan.source.taskDesc;
  const maxIndex = sourceCase.actions.reduce(
    (max, action) => Math.max(max, action.stepIndex),
    -1
  );
  const steps: string[] = Array.from({ length: maxIndex + 1 }, () => "（无结构化动作）");
  for (const action of sourceCase.actions) {
    steps[action.stepIndex] = stepTextForAction(action);
  }
  return {
    ok: true,
    engine: "native",
    planId: plan.id,
    planRevision: plan.revision,
    generatedCase: {
      ...sourceCase,
      name: plan.source.intent,
      taskDesc,
      screens: [...sourceCase.screens],
      preconditions: [...sourceCase.preconditions],
      exploreSteps: [],
      hintScreens: sourceCase.hintScreens.map((entry) => ({
        ...entry,
        hints: [...entry.hints]
      })),
      actions: structuredClone(sourceCase.actions),
      dependencies: structuredClone(sourceCase.dependencies ?? []),
      engine: "native",
      engineReason: null
    },
    steps,
    dependencies: structuredClone(sourceCase.dependencies ?? []),
    stepIndexById,
    ...context
  };
}

export function compileNativePlan(
  plan: TestPlan,
  options: PlanCompileOptions = {}
): NativeCompileResult {
  const issues: PlanCompileIssue[] = [];
  const context = resolveLaunchContext(plan, options, issues);
  const completedManual = completedManualSet(options);

  if (
    options.sourceCase !== undefined &&
    isUneditedProjection(options.sourceCase, plan)
  ) {
    return compileFastPath(plan, options.sourceCase, context, issues);
  }
  if ((options.sourceCase?.exploreSteps.length ?? 0) > 0) {
    addIssue(issues, { code: "native-explore-unsupported" });
  }

  const pending: PendingAction[] = [];
  const dependencies: StructuredStepDependency[] = [];
  const stepIndexById: Record<string, number> = {};
  const planStepIndexById = new Map(plan.steps.map((entry, index) => [entry.id, index]));

  for (const [stepIndex, step] of plan.steps.entries()) {
    for (const dependency of step.dependsOn ?? []) {
      const dependencyIndex = planStepIndexById.get(dependency);
      if (dependencyIndex === undefined || dependencyIndex >= stepIndex) {
        addIssue(issues, { code: "dependency-unresolved", stepId: step.id });
      }
    }
    if (step.kind === "launch") continue;
    if (step.kind === "manual") {
      if (!completedManual.has(step.id)) {
        addIssue(issues, { code: "manual-requires-checkpoint", stepId: step.id });
      }
      continue;
    }
    if (step.kind === "action") {
      if (step.action.structured === undefined) {
        addIssue(issues, { code: "native-target-unconfirmed", stepId: step.id });
        continue;
      }
      const index = pending.length;
      pending.push({
        planStepId: step.id,
        text: step.action.instruction,
        action: {
          stepIndex: index,
          ...structuredClone(step.action.structured)
        }
      });
      stepIndexById[step.id] = index;
    } else if (step.kind === "wait") {
      const index = pending.length;
      const expect = step.condition.expect;
      pending.push({
        planStepId: step.id,
        text:
          expect === undefined
            ? "等待界面就绪"
            : `等待界面：${describeExpectation(expect)}`,
        action: {
          stepIndex: index,
          action: "wait",
          ...(step.condition.timeoutMs === undefined
            ? {}
            : { timeoutMs: step.condition.timeoutMs }),
          ...(hasMeaningfulExpect(expect) ? { expect: copyExpectation(expect!) } : {})
        }
      });
      stepIndexById[step.id] = index;
    } else if (step.kind === "assert") {
      if (!hasMeaningfulExpect(step.expectation)) {
        addIssue(issues, { code: "native-assert-empty", stepId: step.id });
        continue;
      }
      const index = pending.length;
      pending.push({
        planStepId: step.id,
        text: `应满足：${describeExpectation(step.expectation)}`,
        action: {
          stepIndex: index,
          action: "wait",
          expect: assertExpectation(step)
        }
      });
      stepIndexById[step.id] = index;
    }

    const dependsOn = dependencyIndices(step, stepIndexById);
    if (dependsOn.length > 0) {
      dependencies.push({ stepIndex: pending.length - 1, dependsOn });
    }
  }

  if (pending.length === 0 && issues.length === 0) {
    addIssue(issues, { code: "native-no-actions" });
  }

  if (pending.length > 0) {
    const validation = validateStructuredActions(
      pending.map((entry) => entry.action),
      pending.length
    );
    for (const message of validation.errors) {
      const match = /^actions\[(\d+)\]/.exec(message);
      const index = match === null ? null : Number(match[1]);
      const stepId = index === null ? undefined : pending[index]?.planStepId;
      addIssue(issues, {
        code: "native-invalid-action",
        ...(stepId === undefined ? {} : { stepId })
      });
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }

  const actions = pending.map((entry) => entry.action);
  const taskDesc =
    plan.source.taskDesc === undefined ? plan.source.intent : plan.source.taskDesc;
  return {
    ok: true,
    engine: "native",
    planId: plan.id,
    planRevision: plan.revision,
    generatedCase: {
      id: options.sourceCase?.id ?? plan.id,
      name: plan.source.intent,
      semanticId: options.sourceCase?.semanticId ?? null,
      displayId: options.sourceCase?.displayId ?? null,
      preconditions: [...(options.sourceCase?.preconditions ?? [])],
      taskDesc,
      screens: screensFor(options.sourceCase, plan.steps, actions),
      feature: options.sourceCase?.feature ?? null,
      exploreSteps: [],
      hintScreens: hintScreensFor(options.sourceCase, plan.steps, actions),
      scriptProvenance: {
        asserts: actions.filter((action) => action.expect !== undefined).length,
        explores: 0
      },
      actions,
      dependencies: structuredClone(dependencies),
      engine: "native",
      engineReason: null
    },
    steps: pending.map((entry) => entry.text),
    dependencies,
    stepIndexById,
    ...context
  };
}

function proxyStepText(
  step: PlanStep,
  completedManual: ReadonlySet<string>,
  losses: PlanCompileLoss[]
): string {
  switch (step.kind) {
    case "launch":
      return `启动应用「${step.app}」（reset: ${step.reset}）`;
    case "action":
      if (step.action.structured !== undefined) {
        losses.push({ code: "structured-action-flattened", stepId: step.id });
      }
      return step.action.instruction;
    case "assert":
      losses.push({ code: "assertion-severity-flattened", stepId: step.id });
      return `${step.severity === "soft" ? "尽量" : "必须"}满足：${describeExpectation(
        step.expectation
      )}`;
    case "wait":
      if (step.condition.timeoutMs !== undefined) {
        losses.push({ code: "wait-timeout-flattened", stepId: step.id });
      }
      return step.condition.expect === undefined
        ? "等待界面就绪"
        : `等待界面：${describeExpectation(step.condition.expect)}`;
    case "manual": {
      const completed = completedManual.has(step.id);
      if (!completed) {
        losses.push({ code: "manual-not-confirmed", stepId: step.id });
      }
      return `${completed ? "人工步骤已完成" : "人工步骤"}：${step.instruction}`;
    }
  }
}

const AOS_EXPECT_MARKER = "【AOS-EXPECT】";

function stripAosExpectBlock(value: string): {
  taskDesc: string;
  stripped: boolean;
} {
  const lines = value.split("\n");
  const kept = lines.filter((line) => !line.includes(AOS_EXPECT_MARKER));
  if (kept.length === lines.length) return { taskDesc: value, stripped: false };
  return { taskDesc: kept.join("\n").trimEnd(), stripped: true };
}

function appendDependencyLosses(
  plan: TestPlan,
  losses: PlanCompileLoss[]
): void {
  for (const step of plan.steps) {
    if ((step.dependsOn?.length ?? 0) > 0) {
      losses.push({ code: "dependency-flattened", stepId: step.id });
    }
  }
}

function proxyTaskDesc(
  plan: TestPlan,
  lines: readonly string[],
  losses: PlanCompileLoss[]
): string {
  if (plan.steps.length === 0) {
    const raw = plan.source.taskDesc?.trim();
    if (raw === undefined || raw === "") return plan.source.intent;
    const stripped = stripAosExpectBlock(raw);
    if (stripped.stripped) losses.push({ code: "aos-expect-stripped" });
    return stripped.taskDesc.trim() === "" ? plan.source.intent : stripped.taskDesc;
  }
  const rawHeader =
    plan.source.taskDesc === undefined
      ? `测试目标：${plan.source.intent}`
      : plan.source.taskDesc;
  const strippedHeader = stripAosExpectBlock(rawHeader);
  if (strippedHeader.stripped) losses.push({ code: "aos-expect-stripped" });
  const header =
    strippedHeader.taskDesc.trim() === ""
      ? `测试目标：${plan.source.intent}`
      : strippedHeader.taskDesc;
  const rendered = plan.steps.map((step, index) => `${String(index + 1)}. ${lines[index]}`);
  return `${header}\n\n步骤：\n${rendered.join("\n")}`;
}

export function compileProxyPlan(
  plan: TestPlan,
  options: PlanCompileOptions = {}
): CompiledProxyPlan {
  const context = resolveLaunchContext(plan, options);
  const completedManual = completedManualSet(options);
  const sourceCase = options.sourceCase;

  if (
    sourceCase !== undefined &&
    isUneditedProjection(sourceCase, plan) &&
    sourceCase.taskDesc.trim() !== "" &&
    (plan.source.taskDesc === undefined ||
      plan.source.taskDesc === sourceCase.taskDesc)
  ) {
    const losses: PlanCompileLoss[] = [];
    const lines = plan.steps.map((step) =>
      proxyStepText(step, completedManual, losses)
    );
    appendDependencyLosses(plan, losses);
    return {
      ok: true,
      engine: "proxy",
      planId: plan.id,
      planRevision: plan.revision,
      taskDesc: sourceCase.taskDesc,
      losses,
      generatedCase: {
        ...sourceCase,
        taskDesc: sourceCase.taskDesc,
        screens: [...sourceCase.screens],
        preconditions: [...sourceCase.preconditions],
        exploreSteps: structuredClone(sourceCase.exploreSteps),
        hintScreens: sourceCase.hintScreens.map((entry) => ({
          ...entry,
          hints: [...entry.hints]
        })),
        actions: [],
        dependencies: [],
        engine: "artemis",
        engineReason: null
      },
      steps: lines,
      ...context
    };
  }

  const losses: PlanCompileLoss[] = [];
  const lines = plan.steps.map((step) =>
    proxyStepText(step, completedManual, losses)
  );
  appendDependencyLosses(plan, losses);
  const taskDesc = proxyTaskDesc(plan, lines, losses);
  return {
    ok: true,
    engine: "proxy",
    planId: plan.id,
    planRevision: plan.revision,
    taskDesc,
    losses,
    generatedCase: {
      id: sourceCase?.id ?? plan.id,
      name: plan.source.intent,
      semanticId: sourceCase?.semanticId ?? null,
      displayId: sourceCase?.displayId ?? null,
      preconditions: [...(sourceCase?.preconditions ?? [])],
      taskDesc,
      screens: screensFor(sourceCase, plan.steps, []),
      feature: sourceCase?.feature ?? null,
      exploreSteps: structuredClone(sourceCase?.exploreSteps ?? []),
      hintScreens: hintScreensFor(sourceCase, plan.steps, []),
      scriptProvenance: {
        asserts: plan.steps.filter((step) => step.kind === "assert").length,
        explores: sourceCase?.exploreSteps.length ?? 0
      },
      actions: [],
      dependencies: [],
      engine: "artemis",
      engineReason: null
    },
    steps: lines,
    ...context
  };
}

function flowExpectation(
  action: StructuredAction | undefined,
  exploreScreen: string | undefined
): Record<string, unknown> {
  if (action === undefined) {
    return exploreScreen === undefined
      ? { kind: "assert" }
      : { kind: "explore", screen: exploreScreen };
  }
  if (action.expect === undefined) return { kind: "assert" };
  return {
    kind: "assert",
    ...copyExpectation(action.expect)
  };
}

function materializedFlow(compiled: CompiledPlan): Record<string, unknown> {
  const generatedCase = compiled.generatedCase;
  const actions = compiled.engine === "native" ? generatedCase.actions : [];
  const maxIndex = actions.reduce(
    (max, action) => Math.max(max, action.stepIndex),
    -1
  );
  const stepCount = Math.max(compiled.steps.length, maxIndex + 1, 0);
  const actionByIndex = new Map(actions.map((action) => [action.stepIndex, action]));
  const exploreByIndex = new Map(
    generatedCase.exploreSteps.map((step) => [step.index, step.screen])
  );
  const steps: string[] = [];
  for (let index = 0; index < stepCount; index += 1) {
    const action = actionByIndex.get(index);
    steps.push(
      compiled.steps[index] ??
        (action === undefined ? "（无结构化动作）" : `步骤 ${String(index + 1)}`)
    );
  }
  const expectations =
    compiled.engine === "native"
      ? steps.map((_step, index) =>
          flowExpectation(actionByIndex.get(index), exploreByIndex.get(index))
        )
      : steps.map(() => ({ kind: "assert" }));
  return {
    id: generatedCase.id,
    name: generatedCase.name,
    semanticId: generatedCase.semanticId,
    displayId: generatedCase.displayId,
    preconditions: [...generatedCase.preconditions],
    taskDesc: generatedCase.taskDesc,
    screens: [...generatedCase.screens],
    feature: generatedCase.feature,
    steps,
    expectations,
    actions,
    ...(compiled.engine === "native"
      ? { dependencies: structuredClone(compiled.dependencies) }
      : {}),
    engine: compiled.engine === "native" ? "native" : "artemis",
    engineReason: generatedCase.engineReason
  };
}

export function materializeCompiledCase(
  compiled: CompiledPlan,
  directory: string
): MaterializedCompiledCase {
  const directoryAbs = path.resolve(directory);
  const testsPath = path.join(directoryAbs, "tests.json");
  if (fs.existsSync(testsPath)) {
    throw new Error(`attempt-tests-exists: ${testsPath}`);
  }
  const payload = {
    ok: true,
    schemaVersion: 2,
    source: "session",
    generatedAt: new Date().toISOString(),
    plan: {
      id: compiled.planId,
      revision: compiled.planRevision,
      engine: compiled.engine
    },
    counts: { flows: 1 },
    flows: [materializedFlow(compiled)]
  };
  writeFileAtomic(testsPath, `${JSON.stringify(payload, null, 2)}\n`);
  return { testsPath };
}
