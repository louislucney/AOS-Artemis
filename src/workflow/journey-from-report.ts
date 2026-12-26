import type { DeepLinkConfig } from "../figma/deep-links.js";
import type { FlowGraph } from "../figma/flows.js";
import {
  buildJourneyPlan,
  type JourneyCaseInput,
  type JourneyOverrides,
  type JourneyPlan
} from "../figma/journey.js";
import type { DesignAssistedReport } from "./design-enrich.js";

export interface JourneyRowMeta {
  preconditions?: string;
  testData?: string;
  engine?: "native" | "proxy" | null;
  relatedCases?: string[];
}

export interface JourneyFromReportResult {
  feature: string;
  plan: JourneyPlan;
  excluded: Array<{ rowNumber: number; caseId: string; status: string }>;
  warnings: string[];
}

const ACCOUNT_SWITCH_RE =
  /(切换账号|换账号|退出登录|登出|重新登录|logout|sign\s*out|登录新账号|未登录)/i;
const STATEFUL_DATA_RE =
  /(注册|register|验证码|otp|测试邮箱|手机号|邮箱|[^\s@]+@[^\s@]+\.[^\s@]+)/i;
const SECRET_ALIAS_RE = /<secret:([^>]+)>/g;

function aliasSet(meta: JourneyRowMeta | null): string[] {
  if (meta === null) return [];
  const text = `${meta.preconditions ?? ""} ${meta.testData ?? ""}`;
  const out = new Set<string>();
  for (const match of text.matchAll(SECRET_ALIAS_RE)) {
    const alias = (match[1] ?? "").trim();
    if (alias !== "") out.add(alias);
  }
  return [...out].sort();
}

export function inferResetBefore(
  prev: JourneyRowMeta | null,
  cur: JourneyRowMeta
): "account-switch" | "data-reset" | null {
  const text = `${cur.preconditions ?? ""} ${cur.testData ?? ""}`;
  if (ACCOUNT_SWITCH_RE.test(text)) return "account-switch";
  if (prev === null) return null;
  const prevAliases = aliasSet(prev);
  const curAliases = aliasSet(cur);
  if (
    curAliases.length > 0 &&
    (prevAliases.length !== curAliases.length ||
      curAliases.some((alias, index) => alias !== prevAliases[index]))
  ) {
    return "account-switch";
  }
  const prevText = `${prev.preconditions ?? ""} ${prev.testData ?? ""}`;
  if (text !== prevText && STATEFUL_DATA_RE.test(text)) return "data-reset";
  return null;
}

export function planJourneyFromReport(input: {
  report: DesignAssistedReport;
  graph: FlowGraph;
  feature?: string | null;
  id: string;
  rowMeta?: Record<number, JourneyRowMeta>;
  rowScreenOverrides?: Record<number, string>;
  deepLinks?: DeepLinkConfig;
  overrides?: JourneyOverrides;
}): JourneyFromReportResult {
  const feature =
    (input.feature ?? "").trim() || (input.report.rows[0]?.section ?? "").trim();
  const selected =
    feature === ""
      ? input.report.rows
      : input.report.rows.filter(
          (row) => row.section === feature || row.module === feature
        );
  const cases: JourneyCaseInput[] = [];
  const excluded: JourneyFromReportResult["excluded"] = [];
  let prevMeta: JourneyRowMeta | null = null;
  for (const row of selected) {
    const overrideScreenId = input.rowScreenOverrides?.[row.rowNumber];
    const overrideScreen =
      overrideScreenId === undefined
        ? undefined
        : input.graph.screens.find((screen) => screen.id === overrideScreenId);
    let exactMatches = row.screens.filter(
      (match) =>
        match.design !== null &&
        (match.status === "exact" || match.matchedBy === "human")
    );
    if (overrideScreen !== undefined) {
      exactMatches = [
        {
          screen: overrideScreen.name,
          status: "exact",
          design: { id: overrideScreen.id, name: overrideScreen.name },
          candidates: [],
          matchedBy: "human"
        }
      ];
    }
    const matched =
      overrideScreen !== undefined ||
      row.status === "matched" ||
      (row.screens.length > 0 && exactMatches.length === row.screens.length);
    if (!matched || exactMatches.length === 0) {
      excluded.push({
        rowNumber: row.rowNumber,
        caseId: row.caseId,
        status: row.status
      });
      continue;
    }
    const meta = input.rowMeta?.[row.rowNumber] ?? {};
    const targetScreenIds = [
      ...new Set(
        exactMatches
          .map((match) => match.design?.id)
          .filter((id): id is string => typeof id === "string" && id !== "")
      )
    ];
    if (targetScreenIds.length === 0) {
      excluded.push({
        rowNumber: row.rowNumber,
        caseId: row.caseId,
        status: row.status
      });
      continue;
    }
    cases.push({
      caseRef: row.caseId,
      displayId: row.caseId,
      name: row.name,
      startScreenId: targetScreenIds[0]!,
      targetScreenIds,
      relatedCases: [...(meta.relatedCases ?? [])],
      engine: meta.engine ?? null,
      ...(meta.preconditions === undefined ? {} : { preconditions: meta.preconditions }),
      requiresResetBefore: inferResetBefore(prevMeta, meta)
    });
    prevMeta = meta;
  }
  const plan = buildJourneyPlan({
    id: input.id,
    feature,
    graph: input.graph,
    cases,
    ...(input.deepLinks === undefined ? {} : { deepLinks: input.deepLinks }),
    ...(input.overrides === undefined ? {} : { overrides: input.overrides })
  });
  return {
    feature,
    plan,
    excluded,
    warnings: [...plan.warnings]
  };
}
