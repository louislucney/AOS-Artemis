import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyProcessLoss,
  transitionCrashesFromRecords
} from "../dist/figma/journey-crash.js";

const rec = (id, serial, occurredAt) => ({
  id,
  kind: "java",
  package: "com.app",
  attribution: "process-line",
  exceptionClass: "E",
  message: "",
  rootCauseClass: "E",
  topFrame: "",
  signatureBasis: "",
  source: "crash-buffer",
  deviceSerial: serial,
  occurredAt,
  capturedAt: occurredAt,
  occurrences: 1,
  outcomeCounts: {},
  firstSeenAt: occurredAt,
  lastSeenAt: occurredAt,
  traceIds: []
});

test("transition crashes 按设备与时间窗过滤", () => {
  const out = transitionCrashesFromRecords(
    [
      rec("c1", "S1", "2026-12-26T10:00:01.000Z"),
      rec("c2", "S2", "2026-12-26T10:00:01.000Z"),
      rec("c3", "S1", "2026-12-26T10:05:00.000Z"),
      rec("c4", "S1", null)
    ],
    {
      deviceSerial: "S1",
      startMs: Date.parse("2026-12-26T10:00:00.000Z"),
      endMs: Date.parse("2026-12-26T10:01:00.000Z")
    }
  );
  assert.deepEqual(
    out.map((entry) => entry.id),
    ["c1"]
  );
  assert.equal(out[0].exceptionClass, "E");
});

test("classifyProcessLoss: 区分 App 崩溃 / 进程被杀 / 无日志消失", () => {
  assert.equal(
    classifyProcessLoss({ crashSignals: [], foregroundLost: true }),
    "process-vanished-no-log"
  );
  assert.equal(
    classifyProcessLoss({
      crashSignals: [{ id: "x", kind: "process-killed", package: "com.app", exceptionClass: "LMK" }],
      foregroundLost: true
    }),
    "process-killed"
  );
  assert.equal(
    classifyProcessLoss({
      crashSignals: [{ id: "y", kind: "java", package: "com.app", exceptionClass: "E" }],
      foregroundLost: true
    }),
    "app-crash"
  );
  assert.equal(classifyProcessLoss({ crashSignals: [], foregroundLost: false }), null);
});

test("classifyFailure: process-killed 归环境域而非 app-defect", async () => {
  const { classifyFailure } = await import("../dist/artemis/failure-taxonomy.js");
  const killed = classifyFailure({
    status: null,
    crashes: [{ id: "k1", kind: "process-killed", package: "com.app", exceptionClass: "LMK" }]
  });
  assert.equal(killed.domain, "environment");
  assert.notEqual(killed.domain, "app-defect");
  const appCrash = classifyFailure({
    status: null,
    crashes: [{ id: "c1", kind: "java", package: "com.app", exceptionClass: "Boom" }]
  });
  assert.equal(appCrash.domain, "app-defect");
});
