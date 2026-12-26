import fs from "node:fs";
import path from "node:path";

import { figmaScreensDir, screenFileName } from "../design/screens.js";
import { designDeviceDiff } from "../diff/tool.js";
import { classifyIosSerial } from "../device/ios.js";
import {
  designDir,
  loadDesignFlowGraph,
  readFlowDocumentMeta
} from "../figma/design-store.js";
import { designFlowsPath } from "../figma/design-source.js";
import type { Runtime } from "../runtime.js";
import { errorMessage, logWarn } from "../util.js";
import { compareFigmaStructure } from "./figma-structure.js";
import {
  addUiTextStyles,
  normalizeUiTextStyles,
  unverifiedUi,
  type UiCoverage,
  type UiScreenRef,
  type UiSourceFormat,
  type UiTextStyleSummary,
  type UiVerification
} from "./verification.js";

interface TraceStep {
  step: number;
  screen: string;
  /** 执行器当步说明；页内弹层/跳转常只出现在这里，用于屏匹配。 */
  thought?: string;
}

interface ScreenMatch {
  screen: NonNullable<ReturnType<typeof loadDesignFlowGraph>>["screens"][number];
  step: TraceStep;
  /** 原始请求串（testCase.screens），用于未匹配/覆盖率账本。 */
  requested: string;
  /** 屏名只出现在 thought、不在观察文本中（弹层/瞬时页）：post 差异大时回看 pre。 */
  transient: boolean;
}

function readNativeTraceSteps(traceDir: string): TraceStep[] {
  for (const name of ["native-ios.json", "native-android.json"]) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(traceDir, name), "utf-8")) as {
        steps?: unknown;
      };
      if (!Array.isArray(parsed.steps)) continue;
      const out: TraceStep[] = [];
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

function readTraceSteps(traceDir: string): TraceStep[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(traceDir, "run.json"), "utf-8")) as {
      steps?: Array<{ step?: unknown; screen?: unknown; thought?: unknown }>;
    };
    const steps = (parsed.steps ?? [])
      .filter(
        (step): step is { step: number; screen: string; thought?: string } =>
          typeof step?.step === "number" && typeof step?.screen === "string"
      )
      .map((step) => ({
        step: step.step,
        screen: step.screen,
        ...(typeof step.thought === "string" ? { thought: step.thought } : {})
      }));
    if (steps.length > 0) return steps;
  } catch {
    return readNativeTraceSteps(traceDir);
  }
  return readNativeTraceSteps(traceDir);
}

interface CalibrationAlignment {
  insets?: { top?: number; bottom?: number; left?: number; right?: number };
  ignoreRegions?: Array<{ x: number; y: number; width: number; height: number }>;
}

interface FigmaUiCalibration {
  figmaPixelGate: "off" | "gate";
  alignment?: CalibrationAlignment;
}

function readFigmaUiCalibration(configDirAbs: string): FigmaUiCalibration {
  const fallback: FigmaUiCalibration = { figmaPixelGate: "off" };
  try {
    const parsed = JSON.parse(
      fs.readFileSync(path.join(designDir(configDirAbs), "ui-calibration.json"), "utf-8")
    ) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return fallback;
    const record = parsed as { figmaPixelGate?: unknown; alignment?: unknown };
    const figmaPixelGate = record.figmaPixelGate === "gate" ? "gate" : "off";
    let alignment: CalibrationAlignment | undefined;
    if (
      record.alignment !== null &&
      typeof record.alignment === "object" &&
      !Array.isArray(record.alignment)
    ) {
      const raw = record.alignment as { insets?: unknown; ignoreRegions?: unknown };
      const insets: { top?: number; bottom?: number; left?: number; right?: number } = {};
      if (raw.insets !== null && typeof raw.insets === "object" && !Array.isArray(raw.insets)) {
        for (const key of ["top", "bottom", "left", "right"] as const) {
          const value = (raw.insets as Record<string, unknown>)[key];
          if (typeof value === "number" && Number.isFinite(value)) insets[key] = value;
        }
      }
      const ignoreRegions: Array<{ x: number; y: number; width: number; height: number }> = [];
      if (Array.isArray(raw.ignoreRegions)) {
        for (const entry of raw.ignoreRegions) {
          if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
          const box = entry as Record<string, unknown>;
          const x = box.x;
          const y = box.y;
          const width = box.width;
          const height = box.height;
          if (
            typeof x === "number" &&
            typeof y === "number" &&
            typeof width === "number" &&
            typeof height === "number" &&
            [x, y, width, height].every((value) => Number.isFinite(value))
          ) {
            ignoreRegions.push({ x, y, width, height });
          }
        }
      }
      if (Object.keys(insets).length > 0 || ignoreRegions.length > 0) {
        alignment = {
          ...(Object.keys(insets).length > 0 ? { insets } : {}),
          ...(ignoreRegions.length > 0 ? { ignoreRegions } : {})
        };
      }
    }
    return {
      figmaPixelGate,
      ...(alignment === undefined ? {} : { alignment })
    };
  } catch {
    return fallback;
  }
}

function normalize(value: string): string {
  return value.replace(/\s+/g, "").toLowerCase();
}

function matchScreens(
  screens: string[],
  flows: NonNullable<ReturnType<typeof loadDesignFlowGraph>>,
  steps: TraceStep[]
): ScreenMatch[] {
  const matches: ScreenMatch[] = [];
  for (const requested of screens) {
    const wanted = normalize(requested);
    if (wanted === "") continue;
    const screen =
      flows.screens.find((entry) => normalize(entry.name) === wanted) ??
      flows.screens.find(
        (entry) => normalize(entry.name).includes(wanted) || wanted.includes(normalize(entry.name))
      );
    if (!screen) continue;
    let best: { step: TraceStep; score: number; transient: boolean } | null = null;
    const screenName = normalize(screen.name);
    for (const step of steps) {
      const screenText = normalize(step.screen);
      const thoughtText = normalize(step.thought ?? "");
      const haystack = `${screenText} ${thoughtText}`;
      let score = haystack.includes(screenName) ? 4 : 0;
      for (const hint of screen.textHints ?? []) {
        if (hint.text && haystack.includes(normalize(hint.text))) score += 1;
      }
      if (score > 0 && (best === null || score >= best.score)) {
        best = {
          step,
          score,
          transient: thoughtText.includes(screenName) && !screenText.includes(screenName)
        };
      }
    }
    if (best !== null) {
      matches.push({
        screen,
        step: best.step,
        requested,
        transient: best.transient
      });
    }
  }
  return matches;
}

function parseResult(result: Awaited<ReturnType<typeof designDeviceDiff>>): Record<string, unknown> | null {
  const text = (result.content ?? [])
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sourceOf(payload: Record<string, unknown>): {
  format: UiSourceFormat;
  lossless: boolean;
} {
  const detail = payload.detail as { deviceSource?: { format?: unknown; lossless?: unknown } } | undefined;
  const unit = payload.unit as
    | { device?: { sourceFormat?: unknown; lossless?: unknown } }
    | undefined;
  const source = (detail?.deviceSource ?? unit?.device) as Record<string, unknown> | undefined;
  const rawFormat = source?.format ?? source?.sourceFormat;
  const format =
    rawFormat === "png" || rawFormat === "jpeg" || rawFormat === "unknown" ? rawFormat : "unknown";
  /** PNG 本身即无损；步骤截图未带 lossless 标记时不应据此降级为“不可核验”。 */
  const lossless = format === "png" ? true : source?.lossless === true;
  return { format, lossless };
}

function buildCoverage(input: {
  requested: string[];
  matchedRequests: Set<string>;
  compared: UiScreenRef[];
  skipped: UiScreenRef[];
}): UiCoverage {
  const unmatchedScreens = input.requested.filter((screen) => !input.matchedRequests.has(screen));
  const matched = input.requested.length - unmatchedScreens.length;
  return {
    requested: input.requested.length,
    matched,
    compared: input.compared.length,
    skipped: input.skipped.length,
    unmatched: unmatchedScreens.length,
    comparedScreens: [...input.compared],
    skippedScreens: [...input.skipped],
    unmatchedScreens
  };
}

function attachCoverage(ui: UiVerification, coverage: UiCoverage): UiVerification {
  return { ...ui, coverage };
}

/** Auto UI check for screens actually visited by the case. First version only
 * compares screens with a per-screen `.pen` and a matching trace step; other
 * screens stay `unverified` (coverage gap, never a fake pass). */
export async function autoCheckUi(
  runtime: Runtime,
  input: {
    traceId: string;
    screens: string[];
    deviceSerial?: string | null;
    maxScreens?: number;
  },
  deps: { designDeviceDiff?: typeof designDeviceDiff } = {}
): Promise<UiVerification> {
  const diff = deps.designDeviceDiff ?? designDeviceDiff;
  const requested = input.screens;
  const noMatchCoverage = (): UiCoverage =>
    buildCoverage({
      requested,
      matchedRequests: new Set<string>(),
      compared: [],
      skipped: []
    });
  const contractPath = path.join(designDir(runtime.configDirAbs), "ui-contract.json");
  if (!fs.existsSync(contractPath)) {
    return attachCoverage(unverifiedUi("no-ui-contract"), noMatchCoverage());
  }
  const flows = loadDesignFlowGraph(runtime.configDirAbs, {
    flowsPath: designFlowsPath(runtime)
  });
  if (flows === null) return attachCoverage(unverifiedUi("no-flows"), noMatchCoverage());
  const flowMeta = readFlowDocumentMeta(runtime.configDirAbs, {
    flowsPath: designFlowsPath(runtime)
  });
  const calibration = readFigmaUiCalibration(runtime.configDirAbs);

  const steps = readTraceSteps(runtime.traceDir(input.traceId));
  if (steps.length === 0) {
    return attachCoverage(unverifiedUi("no-trace-steps"), noMatchCoverage());
  }
  const matches = matchScreens(requested, flows, steps).slice(
    0,
    Math.max(1, Math.trunc(input.maxScreens ?? 10))
  );
  if (matches.length === 0) {
    return attachCoverage(unverifiedUi("no-screen-match"), noMatchCoverage());
  }

  const platform = classifyIosSerial(input.deviceSerial ?? "") === null ? "android" : "ios";
  const evidence: string[] = [];
  let failed = 0;
  let structureFailed = 0;
  let structurePassed = 0;
  let regions = 0;
  let sourceFormat: UiSourceFormat = "unknown";
  let lossless = false;
  let textStyles: UiTextStyleSummary | undefined;
  const comparedScreens: UiScreenRef[] = [];
  const skippedScreens: UiScreenRef[] = [];
  const matchedRequests = new Set(matches.map((match) => match.requested));
  const coverageNow = (): UiCoverage =>
    buildCoverage({
      requested,
      matchedRequests,
      compared: comparedScreens,
      skipped: skippedScreens
    });
  const finish = (ui: UiVerification): UiVerification => {
    const withCoverage = attachCoverage(ui, coverageNow());
    return textStyles === undefined ? withCoverage : { ...withCoverage, textStyles };
  };

  for (const match of matches) {
    const penPath = path.join(
      designDir(runtime.configDirAbs),
      "pen",
      "screens",
      `${match.screen.id}.pen`
    );
    const hasPen = fs.existsSync(penPath);
    const figmaPngPath =
      flowMeta?.fileKey !== null && flowMeta?.fileKey !== undefined
        ? path.join(figmaScreensDir(runtime.configDirAbs, flowMeta.fileKey), screenFileName(match.screen.id))
        : null;
    let designSource:
      | { source: "pen"; penPath: string }
      | { source: "image"; imagePath: string };
    if (hasPen) {
      designSource = { source: "pen", penPath };
    } else if (figmaPngPath !== null && fs.existsSync(figmaPngPath)) {
      const structure = compareFigmaStructure(match.screen, [
        match.step.screen,
        match.step.thought ?? ""
      ]);
      if (structure.status === "consistent") {
        structurePassed += 1;
        comparedScreens.push({ id: match.screen.id, name: match.screen.name });
        continue;
      }
      if (structure.status === "divergent") {
        structureFailed += 1;
        comparedScreens.push({ id: match.screen.id, name: match.screen.name });
        continue;
      }
      if (calibration.figmaPixelGate !== "gate") {
        skippedScreens.push({ id: match.screen.id, name: match.screen.name });
        continue;
      }
      designSource = { source: "image", imagePath: figmaPngPath };
    } else {
      skippedScreens.push({ id: match.screen.id, name: match.screen.name });
      continue;
    }
    try {
      const runDiff = async (
        image: "post" | "pre"
      ): Promise<{ payload: Record<string, unknown>; major: number; regions: number } | null> => {
        const result = await diff(runtime, {
          design: designSource,
          device: {
            mode: "step",
            platform,
            ...(input.deviceSerial ? { serial: input.deviceSerial } : {}),
            traceId: input.traceId,
            stepNumber: match.step.step,
            image
          },
          regions: "auto",
          zoom: 2,
          returnCrops: 0,
          ...(designSource.source === "image" && calibration.alignment !== undefined
            ? { alignment: calibration.alignment }
            : {})
        });
        if (result.isError === true) return null;
        const payload = parseResult(result);
        if (payload === null || payload.ok !== true) return null;
        const summary = payload.summary as
          | { regions?: unknown; bySeverity?: Record<string, unknown> }
          | undefined;
        const bySeverity = summary?.bySeverity ?? {};
        const major = Number(bySeverity.blocker ?? 0) + Number(bySeverity.major ?? 0);
        const regionCount = typeof summary?.regions === "number" ? summary.regions : 0;
        return { payload, major, regions: regionCount };
      };
      let chosen = await runDiff("post");
      if (chosen === null) {
        skippedScreens.push({ id: match.screen.id, name: match.screen.name });
        continue;
      }
      if (match.transient && chosen.major > 0) {
        const pre = await runDiff("pre");
        if (
          pre !== null &&
          (pre.major < chosen.major || (pre.major === chosen.major && pre.regions < chosen.regions))
        ) {
          chosen = pre;
        }
      }
      const payload = chosen.payload;
      const source = sourceOf(payload);
      sourceFormat = source.format;
      lossless = source.lossless;
      const textStyleValue = (
        payload as { detail?: { textStyles?: unknown } }
      ).detail?.textStyles;
      const textStyle = normalizeUiTextStyles(textStyleValue);
      if (textStyle !== null) textStyles = addUiTextStyles(textStyles, textStyle);
      regions += chosen.regions;
      const saved = payload.saved as { dir?: unknown } | undefined;
      if (typeof saved?.dir === "string") evidence.push(saved.dir);
      comparedScreens.push({ id: match.screen.id, name: match.screen.name });
      if (chosen.major > 0) failed += 1;
    } catch (error) {
      logWarn(`UI 自动比对失败（${match.screen.name} / ${input.traceId}）: ${errorMessage(error)}`);
      skippedScreens.push({ id: match.screen.id, name: match.screen.name });
    }
  }

  if (comparedScreens.length === 0) {
    return finish(
      unverifiedUi(skippedScreens.length > 0 ? "no-comparable-screen" : "no-screen-match")
    );
  }
  if (structureFailed > 0) {
    return finish({
      status: "failed",
      reason: "auto-diff",
      sourceFormat,
      lossless,
      regions,
      evidence
    });
  }
  if (sourceFormat !== "png" || !lossless) {
    if (structurePassed > 0 && failed === 0) {
      return finish({
        status: "passed",
        reason: "figma-structure",
        sourceFormat,
        lossless,
        regions,
        evidence
      });
    }
    return finish({
      status: "unverified",
      reason: "lossy-source",
      sourceFormat,
      lossless,
      regions,
      ...(evidence.length > 0 ? { evidence } : {})
    });
  }
  if (failed > 0) {
    return finish({
      status: "failed",
      reason: "auto-diff",
      sourceFormat,
      lossless,
      regions,
      evidence
    });
  }
  if (skippedScreens.length > 0) {
    return finish({
      status: "unverified",
      reason: "partial-screen-coverage",
      sourceFormat,
      lossless,
      regions,
      evidence
    });
  }
  return finish({
    status: "passed",
    reason: "auto-diff",
    sourceFormat,
    lossless,
    regions,
    evidence
  });
}
