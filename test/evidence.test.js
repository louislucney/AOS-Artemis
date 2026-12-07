import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { traceEvidence } from "../dist/artemis/evidence.js";
import {
  parseExecutionEvidence,
  readSafeTraceSteps
} from "../dist/figma/execution-evidence.js";
import { baseConfig, loadTestRuntime, makeTempDir, makeTempProject } from "./helpers.js";

function textJson(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload) }] };
}

function pngBytes() {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

class EvidenceProxy {
  constructor({ statusPayload = {}, searchResults = "", screenshots = {}, running = true } = {}) {
    this.statusPayload = statusPayload;
    this.searchResults = searchResults;
    this.screenshots = screenshots;
    this.running = running;
    this.calls = [];
  }

  isRunning() {
    return this.running;
  }

  async ensureStarted() {
    this.running = true;
  }

  async listTools() {
    return [];
  }

  async callTool(name, args) {
    this.calls.push({ name, args });
    if (name === "mobile_manage_task") return textJson(this.statusPayload);
    if (name === "mobile_inspect_trace" && args.action === "search") {
      return textJson({ results: this.searchResults });
    }
    if (name === "mobile_inspect_trace" && args.action === "view_step_screenshots") {
      const entry = this.screenshots[args.step_number];
      if (!entry) return textJson({ error: "no screenshots" });
      return textJson({
        after_screenshot: entry.post ?? null,
        before_screenshot: entry.pre ?? null
      });
    }
    return textJson({ ok: true });
  }

  status() {
    return {
      running: this.running,
      pid: this.running ? 1 : null,
      restarts: 0,
      lastError: null,
      stderrTail: [],
      fingerprint: null
    };
  }

  async markForRestart() {
    this.running = false;
  }

  async dispose() {
    this.running = false;
  }

  disposeSync() {
    this.running = false;
  }
}

function failedStatus() {
  return {
    trace_id: "trace-1",
    status: "failed",
    error: "boom",
    stderr_log: "/logs/1/err.log",
    test_summary: {
      task_status: "failed",
      failed_items: [
        { item_text: "tap CTA", kind: "assert", evidence: "CTA not found" },
        { item_text: "assert two", kind: "assert", evidence: "second mismatch" }
      ]
    }
  };
}

function crashSummary() {
  return {
    id: "sig-1",
    kind: "java",
    package: "com.example.app",
    attribution: "package",
    exceptionClass: "java.lang.NullPointerException",
    message: "NPE",
    rootCauseClass: "java.lang.NullPointerException",
    topFrame: "com.example.Main.onCreate",
    signatureBasis: "basis",
    source: "crash-buffer",
    deviceSerial: null,
    occurredAt: null,
    capturedAt: "2026-10-01T00:00:00.000Z",
    occurrences: 2,
    outcomeCounts: { failed: 2 },
    firstSeenAt: "2026-10-01T00:00:00.000Z",
    lastSeenAt: "2026-10-01T00:00:00.000Z",
    traceIds: ["trace-1"]
  };
}

function seedCrash(runtime, crash) {
  fs.mkdirSync(runtime.crashStore.dirPath, { recursive: true });
  fs.writeFileSync(
    path.join(runtime.crashStore.dirPath, "index.json"),
    JSON.stringify({ version: 1, records: [crash] })
  );
}

test("traceEvidence: aggregates status, crashes, anchor and copies anchored screenshots", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const shots = path.join(dir, "shots");
  fs.mkdirSync(shots, { recursive: true });
  const pre = path.join(shots, "pre.png");
  const post = path.join(shots, "post.png");
  fs.writeFileSync(pre, pngBytes());
  fs.writeFileSync(post, pngBytes());

  const proxy = new EvidenceProxy({
    statusPayload: failedStatus(),
    searchResults: "[Step 3] tap CTA\n[Step 5] other",
    screenshots: { 3: { pre, post } }
  });
  const { runtime } = await loadTestRuntime(dir, { proxy });
  seedCrash(runtime, crashSummary());
  fs.mkdirSync(runtime.traceDir("trace-1"), { recursive: true });
  const adherencePath = path.join(runtime.traceDir("trace-1"), "android-adherence.json");
  fs.writeFileSync(adherencePath, JSON.stringify({ traceId: "trace-1", degraded: null }));
  const nativeIosPath = path.join(runtime.traceDir("trace-1"), "native-ios.json");
  fs.writeFileSync(nativeIosPath, JSON.stringify({ traceId: "trace-1", engine: "native-ios" }));
  const executionEvidencePath = path.join(runtime.traceDir("trace-1"), "execution-evidence.json");
  fs.writeFileSync(executionEvidencePath, JSON.stringify({ schemaVersion: 1, platform: "ios" }));

  const bundle = await traceEvidence(runtime, { traceId: "trace-1" });
  assert.equal(bundle.ok, true);
  assert.equal(bundle.status, "failed");
  assert.equal(bundle.error, "boom");
  assert.equal(bundle.failedItems.length, 2);
  assert.equal(bundle.failedItems[1].evidence, "second mismatch");
  assert.equal(bundle.crashes.length, 1);
  assert.equal(bundle.crashes[0].id, "sig-1");
  assert.equal(bundle.anchor.stepNumber, 3);
  assert.ok(!bundle.degraded.some((entry) => entry.startsWith("no-run-outcome")));
  assert.ok(!bundle.degraded.some((entry) => entry.startsWith("anchor-")));

  const copied = bundle.artifacts.filter((artifact) => artifact.copied);
  assert.equal(copied.length, 2);
  assert.ok(copied.every((artifact) => fs.existsSync(artifact.path)));

  const references = bundle.artifacts.filter((artifact) => !artifact.copied);
  assert.ok(
    references.some(
      (artifact) => artifact.kind === "android-adherence" && artifact.path === adherencePath
    )
  );
  assert.ok(
    references.some(
      (artifact) => artifact.kind === "native-ios" && artifact.path === nativeIosPath
    )
  );
  assert.ok(
    references.some(
      (artifact) =>
        artifact.kind === "execution-evidence" && artifact.path === executionEvidencePath
    )
  );
  assert.ok(references.some((artifact) => artifact.path === "/logs/1/err.log"));
  assert.ok(fs.existsSync(path.join(bundle.dir, "manifest.json")));
});

test("traceEvidence: Flash-style task without run outcome degrades explicitly", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const proxy = new EvidenceProxy({ statusPayload: { trace_id: "trace-1", status: "running" } });
  const { runtime } = await loadTestRuntime(dir, { proxy });

  const bundle = await traceEvidence(runtime, { traceId: "trace-1" });
  assert.equal(bundle.ok, true);
  assert.deepEqual(bundle.failedItems, []);
  assert.equal(bundle.anchor, null);
  assert.ok(bundle.degraded.includes("no-run-outcome"));
  assert.ok(bundle.degraded.includes("anchor-skipped"));
});

test("traceEvidence: missing trace and offline proxy degrade without throwing", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const proxy = new EvidenceProxy({ running: false });
  const { runtime } = await loadTestRuntime(dir, { proxy });

  const bundle = await traceEvidence(runtime, { traceId: "ghost" });
  assert.equal(bundle.ok, false);
  assert.ok(bundle.degraded.includes("trace-status-missing"));
  assert.equal(bundle.dir, null);
});

test("traceEvidence: optional design diff reference succeeds or degrades", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const proxy = new EvidenceProxy({
    statusPayload: { trace_id: "trace-1", status: "failed", test_summary: { failed_items: [{ evidence: "x" }] } },
    searchResults: "[Step 1] x",
    screenshots: {}
  });
  const { runtime } = await loadTestRuntime(dir, { proxy });

  const okRunner = async () => textJson({ ok: true, saved: { report: "/tmp/diff/report.json" } });
  const okBundle = await traceEvidence(runtime, {
    traceId: "trace-1",
    design: { figmaUrl: "https://www.figma.com/design/abc/File" },
    diffRunner: okRunner
  });
  assert.equal(okBundle.designDiff.ok, true);
  assert.equal(okBundle.designDiff.reportPath, "/tmp/diff/report.json");
  assert.ok(
    okBundle.artifacts.some(
      (artifact) => artifact.kind === "design-diff" && artifact.path === "/tmp/diff/report.json"
    )
  );

  const failingRunner = async () => ({
    content: [{ type: "text", text: JSON.stringify({ ok: false, error: "diff blew up" }) }],
    isError: true
  });
  const failedBundle = await traceEvidence(runtime, {
    traceId: "trace-1",
    design: { figmaUrl: "https://www.figma.com/design/abc/File" },
    diffRunner: failingRunner
  });
  assert.equal(failedBundle.designDiff.ok, false);
  assert.ok(failedBundle.degraded.includes("design-diff-failed"));
});

test("traceEvidence: fullTrace copies every anchor candidate step", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const shots = path.join(dir, "shots");
  fs.mkdirSync(shots, { recursive: true });
  const files = {
    3: {
      pre: path.join(shots, "3-pre.png"),
      post: path.join(shots, "3-post.png")
    },
    5: {
      pre: path.join(shots, "5-pre.png"),
      post: path.join(shots, "5-post.png")
    }
  };
  for (const entry of Object.values(files)) {
    fs.writeFileSync(entry.pre, pngBytes());
    fs.writeFileSync(entry.post, pngBytes());
  }

  const proxy = new EvidenceProxy({
    statusPayload: failedStatus(),
    searchResults: "[Step 3] tap CTA\n[Step 5] other",
    screenshots: files
  });
  const { runtime } = await loadTestRuntime(dir, { proxy });

  const bundle = await traceEvidence(runtime, { traceId: "trace-1", fullTrace: true });
  const copied = bundle.artifacts.filter((artifact) => artifact.copied);
  assert.equal(copied.length, 4);
  assert.ok(copied.some((artifact) => artifact.path.endsWith("step-5-post.png")));
});

test("execution evidence: session/step 扩展可读，旧证据无字段保持兼容", () => {
  const plan = {
    schemaVersion: 1,
    platform: "ios",
    engine: "native-ios",
    reset: { mode: "reuse" },
    data: { aliases: [] }
  };
  const old = parseExecutionEvidence({
    schemaVersion: 1,
    stepsAvailable: true,
    plan,
    steps: [{ index: 0, action: "tap", status: "passed" }]
  });
  assert.notEqual(old.plan, null);
  assert.equal(old.session, null);
  assert.deepEqual(old.steps, [{ index: 0, action: "tap", status: "passed" }]);

  const extended = parseExecutionEvidence({
    schemaVersion: 1,
    stepsAvailable: true,
    plan,
    session: { sessionId: "sess-1", attemptId: "attempt-1", planId: "plan-1" },
    executionVerdict: "passed-with-warnings",
    assertionFailures: { hard: 0, soft: 1 },
    steps: [
      {
        index: 0,
        action: "tap",
        status: "warning",
        stepId: "step-login",
        planRevision: 2,
        severity: "soft",
        screenshot: "session-steps/step-0.png",
        axSummary: "首页",
        axPath: "session-steps/step-0-ax.json",
        secretInput: "must-not-escape"
      }
    ]
  });
  assert.deepEqual(extended.session, {
    sessionId: "sess-1",
    attemptId: "attempt-1",
    planId: "plan-1"
  });
  assert.equal(extended.executionVerdict, "passed-with-warnings");
  assert.deepEqual(extended.assertionFailures, { hard: 0, soft: 1 });
  assert.deepEqual(extended.steps, [
    {
      index: 0,
      action: "tap",
      status: "warning",
      stepId: "step-login",
      planRevision: 2,
      severity: "soft",
      screenshot: "session-steps/step-0.png",
      axSummary: "首页",
      axPath: "session-steps/step-0-ax.json"
    }
  ]);
  assert.equal(JSON.stringify(extended).includes("must-not-escape"), false);
});

test("execution evidence: 安全 trace 步骤只读 index/action/status/resolvedBy", () => {
  const dir = makeTempDir("aos-safe-trace-");
  fs.writeFileSync(
    path.join(dir, "run.json"),
    JSON.stringify({
      steps: [
        {
          step: 1,
          action: "type",
          status: "passed",
          resolvedBy: "label",
          input: { text: "SecretPass123" },
          outcome: "typed SecretPass123",
          params: { foo: "bar" }
        }
      ]
    })
  );
  const steps = readSafeTraceSteps(dir);
  assert.deepEqual(steps, [
    { index: 1, action: "type", status: "passed", resolvedBy: "label" }
  ]);
  assert.equal(JSON.stringify(steps).includes("SecretPass123"), false);
  assert.equal(JSON.stringify(steps).includes("realtime"), false);
});

test("traceEvidence: runner 上传的 remote-evidence 可作为中心证据来源", async () => {
  const dir = makeTempProject({ config: baseConfig() });
  const proxy = new EvidenceProxy({});
  const { runtime } = await loadTestRuntime(dir, { proxy });
  const remoteDir = path.join(
    dir,
    ".artemis",
    "remote-evidence",
    "task-remote",
    "trace-remote"
  );
  fs.mkdirSync(remoteDir, { recursive: true });
  fs.writeFileSync(
    path.join(remoteDir, "status.json"),
    JSON.stringify({
      trace_id: "trace-remote",
      status: "failed",
      error: "runner-timeout",
      test_summary: {
        task_status: "failed",
        failed_items: [{ item_text: "tap CTA", kind: "assert", evidence: "not found" }]
      }
    })
  );
  fs.writeFileSync(path.join(remoteDir, "stderr.log"), "ERROR: agent stalled");
  fs.writeFileSync(path.join(remoteDir, "stdout.log"), "Running task on agent...");

  const bundle = await traceEvidence(runtime, { traceId: "trace-remote", save: false });
  assert.equal(bundle.ok, true);
  assert.equal(bundle.status, "failed");
  assert.equal(bundle.error, "runner-timeout");
  assert.equal(bundle.failedItems.length, 1);
  assert.ok(
    bundle.artifacts.some(
      (artifact) => artifact.kind === "status" && artifact.path === path.join(remoteDir, "status.json")
    )
  );
  assert.ok(
    bundle.artifacts.some(
      (artifact) => artifact.kind === "stderr" && artifact.path === path.join(remoteDir, "stderr.log")
    )
  );
  assert.ok(!bundle.degraded.includes("trace-status-missing"));
});
