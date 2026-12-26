import fs from "node:fs";
import path from "node:path";

import type { FlowScreen, FlowGraph } from "./flows.js";

export interface ObservedScreen {
  screenId: string | null;
  matchedBy: "name" | "text-hint" | "none";
  score: number;
}

const NONE: ObservedScreen = { screenId: null, matchedBy: "none", score: 0 };

export function normalizeScreenText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, "");
}

function hintsOf(screen: FlowScreen): string[] {
  const raw = screen.textHints as unknown;
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry === "string") {
      if (entry.trim() !== "") out.push(entry);
      continue;
    }
    if (entry !== null && typeof entry === "object" && !Array.isArray(entry)) {
      const text = (entry as { text?: unknown }).text;
      if (typeof text === "string" && text.trim() !== "") out.push(text);
    }
  }
  return out;
}

export function observeScreenInText(graph: FlowGraph, text: string): ObservedScreen {
  const haystack = normalizeScreenText(text);
  if (haystack === "") return NONE;
  let bestNameLength = 0;
  let nameMatches: FlowScreen[] = [];
  for (const screen of graph.screens) {
    const name = normalizeScreenText(screen.name);
    if (name === "" || !haystack.includes(name)) continue;
    if (name.length > bestNameLength) {
      bestNameLength = name.length;
      nameMatches = [screen];
    } else if (name.length === bestNameLength) {
      nameMatches.push(screen);
    }
  }
  if (nameMatches.length === 1) {
    return { screenId: nameMatches[0]!.id, matchedBy: "name", score: 1 };
  }
  if (nameMatches.length > 1) return NONE;

  let topHits = 0;
  let topScreens: string[] = [];
  for (const screen of graph.screens) {
    let hits = 0;
    for (const hint of hintsOf(screen)) {
      const normalized = normalizeScreenText(hint);
      if (normalized !== "" && haystack.includes(normalized)) hits += 1;
    }
    if (hits === 0) continue;
    if (hits > topHits) {
      topHits = hits;
      topScreens = [screen.id];
    } else if (hits === topHits) {
      topScreens.push(screen.id);
    }
  }
  if (topHits >= 1 && topScreens.length === 1) {
    return { screenId: topScreens[0]!, matchedBy: "text-hint", score: topHits };
  }
  return NONE;
}

function tryRunJson(traceDir: string, graph: FlowGraph): ObservedScreen | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(traceDir, "run.json"), "utf-8")) as {
      steps?: Array<{ screen?: unknown; thought?: unknown }>;
    };
    if (!Array.isArray(parsed.steps)) return null;
    const last = parsed.steps[parsed.steps.length - 1];
    if (last === null || typeof last !== "object" || Array.isArray(last)) return null;
    const parts: string[] = [];
    if (typeof last.screen === "string") parts.push(last.screen);
    if (typeof last.thought === "string") parts.push(last.thought);
    if (parts.length === 0) return null;
    const observed = observeScreenInText(graph, parts.join(" "));
    return observed.matchedBy === "none" ? null : observed;
  } catch {
    return null;
  }
}

export interface NativeTraceTextStep {
  step: number;
  screen: string;
  thought?: string;
}

export function readNativeTraceTextSteps(traceDir: string): NativeTraceTextStep[] {
  for (const name of ["native-ios.json", "native-android.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(traceDir, name), "utf-8")) as {
        steps?: unknown;
      };
      if (!Array.isArray(parsed.steps)) continue;
      const out: NativeTraceTextStep[] = [];
      parsed.steps.forEach((raw, index) => {
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return;
        const step = raw as {
          index?: unknown;
          actual?: { texts?: unknown };
          expected?: { hints?: unknown };
        };
        const texts = Array.isArray(step.actual?.texts)
          ? (step.actual.texts as unknown[]).filter((entry): entry is string => typeof entry === "string")
          : [];
        if (texts.length === 0) return;
        const hints = Array.isArray(step.expected?.hints)
          ? (step.expected.hints as unknown[]).filter((entry): entry is string => typeof entry === "string")
          : [];
        out.push({
          step: typeof step.index === "number" ? step.index + 1 : index + 1,
          screen: texts.join(" "),
          ...(hints.length > 0 ? { thought: hints.join(" ") } : {})
        });
      });
      if (out.length > 0) return out;
    } catch {
      continue;
    }
  }
  return [];
}

function tryNativeArtifact(traceDir: string, graph: FlowGraph): ObservedScreen | null {
  const steps = readNativeTraceTextSteps(traceDir);
  if (steps.length === 0) return null;
  const last = steps[steps.length - 1]!;
  const observed = observeScreenInText(
    graph,
    `${last.screen}${last.thought === undefined ? "" : ` ${last.thought}`}`
  );
  return observed.matchedBy === "none" ? null : observed;
}

export function observeScreenFromTraceDir(traceDir: string, graph: FlowGraph): ObservedScreen {
  return tryRunJson(traceDir, graph) ?? tryNativeArtifact(traceDir, graph) ?? NONE;
}
