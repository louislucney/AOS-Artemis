import type { FlowScreen } from "../figma/flows.js";

export interface FigmaStructureFinding {
  kind: "missing-text";
  severity: "major";
  text: string;
}

export interface FigmaStructureResult {
  status: "consistent" | "divergent" | "inconclusive";
  expected: number;
  matched: number;
  findings: FigmaStructureFinding[];
}

export function normalizeStructureText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, "");
}

export function compareFigmaStructure(
  screen: FlowScreen,
  runtimeTexts: readonly string[]
): FigmaStructureResult {
  const expected: string[] = [];
  const seen = new Set<string>();
  for (const hint of screen.textHints ?? []) {
    if (hint.textClass === "annotation" || hint.textClass === "layer-name") continue;
    const normalized = normalizeStructureText(hint.text);
    if (normalized === "" || seen.has(normalized)) continue;
    seen.add(normalized);
    expected.push(normalized);
  }
  const runtime = runtimeTexts.map(normalizeStructureText).filter((entry) => entry !== "");
  if (expected.length === 0) {
    return { status: "inconclusive", expected: 0, matched: 0, findings: [] };
  }
  const missing: string[] = [];
  let matched = 0;
  for (const text of expected) {
    if (runtime.some((entry) => entry.includes(text))) {
      matched += 1;
    } else {
      missing.push(text);
    }
  }
  if (missing.length === 0) {
    return { status: "consistent", expected: expected.length, matched, findings: [] };
  }
  if (expected.length < 2) {
    return {
      status: "inconclusive",
      expected: expected.length,
      matched,
      findings: missing.map((text) => ({ kind: "missing-text", severity: "major", text }))
    };
  }
  return {
    status: "divergent",
    expected: expected.length,
    matched,
    findings: missing.map((text) => ({ kind: "missing-text", severity: "major", text }))
  };
}
