import type { CrashSignal } from "../artemis/failure-taxonomy.js";
import type { CrashSummary } from "../crash/types.js";
import type { Runtime } from "../runtime.js";

export interface JourneyCrashWindow {
  deviceSerial: string | null;
  startMs: number;
  endMs: number;
}

export function transitionCrashesFromRecords(
  records: readonly CrashSummary[],
  window: JourneyCrashWindow
): CrashSignal[] {
  const out: CrashSignal[] = [];
  const seen = new Set<string>();
  for (const record of records) {
    if (window.deviceSerial !== null && record.deviceSerial !== window.deviceSerial) continue;
    const raw = record.occurredAt ?? record.capturedAt;
    const occurredMs = raw === null ? Number.NaN : Date.parse(raw);
    if (!Number.isFinite(occurredMs)) continue;
    if (occurredMs < window.startMs || occurredMs > window.endMs) continue;
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    out.push({
      id: record.id,
      kind: record.kind,
      package: record.package,
      exceptionClass: record.exceptionClass
    });
  }
  return out;
}

export function listTransitionCrashes(
  runtime: Runtime,
  window: JourneyCrashWindow
): CrashSignal[] {
  try {
    const listed = runtime.crashStore.list({ limit: 100 });
    return transitionCrashesFromRecords(listed.records, window);
  } catch {
    return [];
  }
}

export function classifyProcessLoss(input: {
  crashSignals: readonly CrashSignal[];
  foregroundLost: boolean;
}): "app-crash" | "process-killed" | "process-vanished-no-log" | null {
  if (input.crashSignals.length > 0) {
    return input.crashSignals.some((signal) => signal.kind !== "process-killed")
      ? "app-crash"
      : "process-killed";
  }
  return input.foregroundLost ? "process-vanished-no-log" : null;
}
