import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { sanitizeScreenId } from "../design/screens.js";
import { writeFileAtomic } from "../util.js";
import type { DeepLinkConfig } from "./deep-links.js";
import type { FlowEdge, FlowGraph } from "./flows.js";

export type JourneyTransitionKind = "stay" | "deep-link" | "walk" | "reset";

export interface JourneyWalkStep {
  action: "tap" | "back" | "wait";
  edgeId?: string;
  targetText?: string;
  toScreenId?: string;
}

export type JourneyTransitionStep =
  | { action: "openUrl"; url: string }
  | {
      action: "tap" | "back" | "wait";
      edgeId?: string;
      targetText?: string;
      toScreenId?: string;
    };

export interface JourneyTransition {
  fromScreenId: string | null;
  toScreenId: string | null;
  kind: JourneyTransitionKind;
  steps: JourneyTransitionStep[];
  reason: string;
}

export interface JourneyCaseInput {
  caseRef: string;
  displayId: string | null;
  name: string;
  startScreenId: string | null;
  targetScreenIds: string[];
  relatedCases?: string[];
  engine?: "native" | "proxy" | null;
  preconditions?: string;
  requiresResetBefore?: "account-switch" | "data-reset" | null;
}

export interface JourneyCase {
  index: number;
  caseRef: string;
  displayId: string | null;
  name: string;
  startScreenId: string | null;
  targetScreenIds: string[];
  relatedCases: string[];
  engine: "native" | "proxy" | null;
  requiresResetBefore: "account-switch" | "data-reset" | null;
}

export interface JourneyOverrides {
  forceReset?: string[];
  disableWalk?: string[];
}

export interface JourneyPlan {
  schemaVersion: 2;
  id: string;
  feature: string;
  structureFingerprint: string;
  visualFingerprint: string;
  entryScreenId: string | null;
  cases: JourneyCase[];
  transitions: JourneyTransition[];
  warnings: string[];
}

export const DEFAULT_IRREVERSIBLE_EDGE_PATTERN =
  /(删除|提交|支付|确认下单|登出|注销|退出登录|delete|remove|submit|pay|logout|sign\s*out)/i;

const CONFIRMED_PROVENANCE = new Set(["explicit", "human-confirmed", "runtime-observed"]);
const MAX_WALK_STEPS = 4;

function keyOf(value: string): string {
  return value.trim().toLowerCase();
}

function normalizeScreenKey(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s_\-－–—]+/g, "");
}

export function orderByRelatedCases(cases: JourneyCaseInput[]): {
  ordered: JourneyCaseInput[];
  warnings: string[];
} {
  const warnings: string[] = [];
  const keyToIndex = new Map<string, number>();
  cases.forEach((entry, index) => {
    for (const key of [entry.caseRef, entry.displayId]) {
      if (typeof key === "string" && key.trim() !== "") {
        const normalized = keyOf(key);
        if (!keyToIndex.has(normalized)) keyToIndex.set(normalized, index);
      }
    }
  });
  const dependents: number[][] = cases.map(() => []);
  const indegree: number[] = cases.map(() => 0);
  const seenEdges = new Set<string>();
  cases.forEach((entry, index) => {
    for (const rawRef of entry.relatedCases ?? []) {
      const ref = keyOf(rawRef);
      if (ref === "") continue;
      const depIndex = keyToIndex.get(ref);
      if (depIndex === undefined) {
        warnings.push(`related-missing: ${entry.caseRef} -> ${rawRef}`);
        continue;
      }
      if (depIndex === index) continue;
      const edgeKey = `${depIndex}>${index}`;
      if (seenEdges.has(edgeKey)) continue;
      seenEdges.add(edgeKey);
      dependents[depIndex]!.push(index);
      indegree[index] += 1;
    }
  });
  const available: number[] = [];
  for (let i = 0; i < cases.length; i += 1) {
    if (indegree[i] === 0) available.push(i);
  }
  const ordered: JourneyCaseInput[] = [];
  const resolved = new Set<number>();
  while (available.length > 0) {
    available.sort((left, right) => left - right);
    const current = available.shift()!;
    resolved.add(current);
    ordered.push(cases[current]!);
    for (const next of dependents[current]!) {
      indegree[next] -= 1;
      if (indegree[next] === 0) available.push(next);
    }
  }
  if (resolved.size < cases.length) {
    const remaining = cases.filter((_, index) => !resolved.has(index));
    warnings.push(
      `related-cycle: ${remaining.map((entry) => entry.caseRef).join(", ")}（保留原始顺序，请人工确认）`
    );
    for (let index = 0; index < cases.length; index += 1) {
      if (!resolved.has(index)) ordered.push(cases[index]!);
    }
  }
  return { ordered, warnings };
}

function edgeIsUnconfirmed(edge: FlowEdge): boolean {
  return !CONFIRMED_PROVENANCE.has(edge.provenance ?? "legacy-unknown");
}

function edgeTermTexts(edge: FlowEdge): string[] {
  const values = [
    edge.element?.name ?? "",
    edge.trigger ?? "",
    ...(edge.textHints ?? []).map((hint) => hint.text ?? "")
  ];
  return values.filter((value) => value.trim() !== "");
}

export function findSafeWalkPath(
  graph: FlowGraph,
  fromScreenId: string,
  toScreenId: string,
  options: { maxSteps?: number; blockedPatterns?: readonly RegExp[] } = {}
): JourneyWalkStep[] | null {
  if (fromScreenId === toScreenId) return [];
  const maxSteps = Math.max(1, Math.trunc(options.maxSteps ?? MAX_WALK_STEPS));
  const blocked =
    options.blockedPatterns !== undefined && options.blockedPatterns.length > 0
      ? options.blockedPatterns
      : [DEFAULT_IRREVERSIBLE_EDGE_PATTERN];
  const outgoing = new Map<string, FlowEdge[]>();
  const outdegree = new Map<string, number>();
  for (const edge of graph.edges) {
    const to = edge.to?.id;
    if (!to) continue;
    outdegree.set(edge.from.id, (outdegree.get(edge.from.id) ?? 0) + 1);
    const list = outgoing.get(edge.from.id) ?? [];
    list.push(edge);
    outgoing.set(edge.from.id, list);
  }
  const usableEdges = (id: string): FlowEdge[] => {
    const list = (outgoing.get(id) ?? []).filter((edge) => {
      const to = edge.to?.id;
      if (!to) return false;
      const isBack = edge.back === true;
      if (!isBack) {
        if (edgeIsUnconfirmed(edge)) return false;
        const texts = edgeTermTexts(edge);
        if (texts.some((text) => blocked.some((pattern) => pattern.test(text)))) return false;
      }
      return true;
    });
    return list.sort((left, right) => {
      const backDiff = (left.back === true ? 0 : 1) - (right.back === true ? 0 : 1);
      if (backDiff !== 0) return backDiff;
      const hubDiff =
        (outdegree.get(right.to?.id ?? "") ?? 0) - (outdegree.get(left.to?.id ?? "") ?? 0);
      return hubDiff;
    });
  };
  const queue: Array<{ screenId: string; steps: JourneyWalkStep[] }> = [{ screenId: fromScreenId, steps: [] }];
  const visited = new Set<string>([fromScreenId]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.steps.length >= maxSteps) continue;
    for (const edge of usableEdges(current.screenId)) {
      const target = edge.to!.id;
      if (visited.has(target)) continue;
      const action: "tap" | "back" = edge.back === true ? "back" : "tap";
      const targetText =
        (edge.textHints ?? []).find((hint) => (hint.text ?? "").trim() !== "")?.text ??
        (edge.element?.name ?? "").trim() ??
        "";
      const step: JourneyWalkStep = {
        action,
        ...(edge.element?.id ? { edgeId: edge.element.id } : {}),
        ...(targetText !== "" ? { targetText } : {}),
        toScreenId: target
      };
      const steps = [...current.steps, step];
      if (target === toScreenId) return steps;
      visited.add(target);
      queue.push({ screenId: target, steps });
    }
  }
  return null;
}

export function structureFingerprint(graph: FlowGraph): string {
  const material = {
    screens: graph.screens.map((screen) => screen.id).sort(),
    edges: graph.edges
      .filter((edge) => edge.to?.id !== undefined)
      .map((edge) => `${edge.from.id}>${edge.to!.id}:${edge.back === true ? 1 : 0}`)
      .sort()
  };
  return createHash("sha256").update(JSON.stringify(material)).digest("hex");
}

export function visualFingerprint(graph: FlowGraph): string {
  const screens = [...graph.screens]
    .sort((left, right) => left.id.localeCompare(right.id))
    .map((screen) => ({
      id: screen.id,
      name: screen.name,
      suggestedRoute: screen.suggestedRoute,
      page: screen.page ?? null,
      childNames: screen.childNames,
      textHints: screen.textHints,
      bounds: screen.bounds ?? null,
      acceptance: screen.acceptance ?? null,
      elements: screen.elements ?? null,
      provenance: screen.provenance ?? null,
      confidence: screen.confidence ?? null
    }));
  const edges = graph.edges
    .map((edge) => ({
      from: edge.from,
      to: edge.to,
      element: edge.element,
      textHints: edge.textHints ?? [],
      trigger: edge.trigger ?? null,
      navigation: edge.navigation ?? null,
      actionType: edge.actionType ?? null,
      back: edge.back === true,
      state: edge.state ?? null,
      provenance: edge.provenance ?? null,
      confidence: edge.confidence ?? null
    }))
    .map((edge) => JSON.stringify(edge))
    .sort();
  return createHash("sha256").update(JSON.stringify({ screens, edges })).digest("hex");
}

function uniqueUrl(urls: readonly string[]): string | null {
  const unique = [...new Set(urls)];
  return unique.length === 1 ? unique[0]! : null;
}

function resolveDeepLinkFromConfig(
  config: DeepLinkConfig | undefined,
  graph: FlowGraph,
  screenId: string | null
): string | null {
  if (config === undefined || screenId === null) return null;
  const byId = uniqueUrl(
    config.links.filter((entry) => entry.screenId === screenId).map((entry) => entry.url)
  );
  if (byId !== null) return byId;
  const screen = graph.screens.find((entry) => entry.id === screenId);
  if (screen === undefined) return null;
  const wanted = normalizeScreenKey(screen.name);
  if (wanted === "") return null;
  return uniqueUrl(
    config.links
      .filter(
        (entry) =>
          entry.screenId === undefined &&
          entry.screenName !== undefined &&
          normalizeScreenKey(entry.screenName) === wanted
      )
      .map((entry) => entry.url)
  );
}

export function buildJourneyPlan(input: {
  id: string;
  feature: string;
  graph: FlowGraph;
  cases: JourneyCaseInput[];
  deepLinks?: DeepLinkConfig;
  overrides?: JourneyOverrides;
}): JourneyPlan {
  const { ordered, warnings } = orderByRelatedCases(input.cases);
  const cases: JourneyCase[] = ordered.map((entry, index) => ({
    index,
    caseRef: entry.caseRef,
    displayId: entry.displayId ?? null,
    name: entry.name,
    startScreenId: entry.startScreenId,
    targetScreenIds: [...entry.targetScreenIds],
    relatedCases: [...(entry.relatedCases ?? [])],
    engine: entry.engine ?? null,
    requiresResetBefore: entry.requiresResetBefore ?? null
  }));
  const forceReset = new Set(input.overrides?.forceReset ?? []);
  const disableWalk = new Set(input.overrides?.disableWalk ?? []);
  const transitions: JourneyTransition[] = [];
  cases.forEach((current, index) => {
    if (index === 0) {
      transitions.push({
        fromScreenId: null,
        toScreenId: current.startScreenId,
        kind: "reset",
        steps: [],
        reason: "initial-launch"
      });
      return;
    }
    const previous = cases[index - 1]!;
    const prevEnd =
      previous.targetScreenIds.length > 0
        ? previous.targetScreenIds[previous.targetScreenIds.length - 1]!
        : previous.startScreenId;
    const base = {
      fromScreenId: prevEnd,
      toScreenId: current.startScreenId
    };
    if (current.requiresResetBefore !== null) {
      transitions.push({ ...base, kind: "reset", steps: [], reason: current.requiresResetBefore });
      return;
    }
    if (forceReset.has(current.caseRef)) {
      transitions.push({ ...base, kind: "reset", steps: [], reason: "override-force-reset" });
      return;
    }
    if (current.startScreenId !== null && prevEnd === current.startScreenId) {
      transitions.push({
        ...base,
        kind: "stay",
        steps: [],
        reason: "already-on-start-screen"
      });
      return;
    }
    const deepLinkUrl = resolveDeepLinkFromConfig(
      input.deepLinks,
      input.graph,
      current.startScreenId
    );
    if (deepLinkUrl !== null) {
      transitions.push({
        ...base,
        kind: "deep-link",
        steps: [{ action: "openUrl", url: deepLinkUrl }],
        reason: "deep-link"
      });
      return;
    }
    if (current.startScreenId === null) {
      transitions.push({ ...base, kind: "reset", steps: [], reason: "unknown-start-screen" });
      return;
    }
    if (current.engine !== "native") {
      transitions.push({ ...base, kind: "reset", steps: [], reason: "walk-unsupported" });
      return;
    }
    if (disableWalk.has(current.caseRef)) {
      transitions.push({ ...base, kind: "reset", steps: [], reason: "walk-disabled" });
      return;
    }
    const walk =
      prevEnd === null
        ? null
        : findSafeWalkPath(input.graph, prevEnd, current.startScreenId);
    if (walk !== null && walk.length > 0) {
      transitions.push({
        ...base,
        kind: "walk",
        steps: walk.map((step) => ({
          action: step.action,
          ...(step.edgeId === undefined ? {} : { edgeId: step.edgeId }),
          ...(step.targetText === undefined ? {} : { targetText: step.targetText }),
          ...(step.toScreenId === undefined ? {} : { toScreenId: step.toScreenId })
        })),
        reason: "flow-walk"
      });
      return;
    }
    transitions.push({ ...base, kind: "reset", steps: [], reason: "unreachable" });
  });
  return {
    schemaVersion: 2,
    id: input.id,
    feature: input.feature,
    structureFingerprint: structureFingerprint(input.graph),
    visualFingerprint: visualFingerprint(input.graph),
    entryScreenId: input.graph.entryScreens[0] ?? null,
    cases,
    transitions,
    warnings
  };
}

export function journeyPlanPath(configDirAbs: string, id: string): string {
  return path.join(configDirAbs, "design", "journeys", `${sanitizeScreenId(id)}.json`);
}

export function writeJourneyPlan(configDirAbs: string, plan: JourneyPlan): string {
  const file = journeyPlanPath(configDirAbs, plan.id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify(plan, null, 2)}\n`);
  return file;
}

export function loadJourneyPlan(configDirAbs: string, id: string): JourneyPlan | null {
  try {
    const parsed = JSON.parse(
      fs.readFileSync(journeyPlanPath(configDirAbs, id), "utf-8")
    ) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const record = parsed as Partial<JourneyPlan>;
    if (
      record.schemaVersion !== 2 ||
      typeof record.id !== "string" ||
      !Array.isArray(record.cases) ||
      !Array.isArray(record.transitions)
    ) {
      return null;
    }
    return record as JourneyPlan;
  } catch {
    return null;
  }
}

export function isStructureStale(plan: JourneyPlan, current: string): boolean {
  return plan.structureFingerprint !== current;
}

export function isVisualStale(plan: JourneyPlan, current: string): boolean {
  return plan.visualFingerprint !== current;
}
