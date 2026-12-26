import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import { runGeneratedTests } from "../dist/figma/suite-runner.js";
import { baseConfig, loadTestRuntime, makeTempProject, SuiteProxy } from "./helpers.js";

function caseEntry(index, overrides = {}) {
  return {
    id: `case-${index}`,
    name: `Case ${index}`,
    screens: ["Home"],
    steps: ["点击「Go」，验证进入「Next」（页面应出现「Done」）"],
    preconditions: ["应用已安装且可正常启动"],
    taskDesc: `run case ${index}`,
    ...overrides
  };
}

async function setup({
  cases = [caseEntry(1)],
  statuses = { "trace-1": { status: "completed" } }
} = {}) {
  const dir = makeTempProject({ config: baseConfig() });
  const proxy = new SuiteProxy({ statuses });
  const store = new MemoryStore();
  const crashCollector = { collect: async () => ({ status: "skipped", reason: "disabled" }) };
  const { runtime } = await loadTestRuntime(dir, { proxy, store, crashCollector });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(path.join(designDir, "tests.json"), JSON.stringify({ flows: cases }));
  const resetFn = async (request) => ({
    ok: true,
    serial: request.serial ?? null,
    adb: { path: "/opt/adb", source: "env" },
    commands: []
  });
  const run = (overrides = {}) =>
    runGeneratedTests(runtime, {
      reset: resetFn,
      sleep: async () => {},
      pollIntervalMs: 0,
      ...overrides
    });
  return { runtime, run };
}

test("suite run: 每用例终态自动触发 crash 扫描", async () => {
  const { run } = await setup();
  const scanned = [];
  const res = await run({
    scanTraceCrashes: async ({ traceId, caseId }) => {
      scanned.push({ traceId, caseId });
    }
  });
  assert.equal(res.cases.length, 1);
  assert.deepEqual(
    scanned.map((entry) => entry.caseId),
    ["case-1"]
  );
  assert.ok(scanned[0].traceId);
});

test("suite run: 未注入时默认走 runtime.scanTraceForCrashes", async () => {
  const { runtime, run } = await setup();
  const calls = [];
  runtime.scanTraceForCrashes = async (input) => {
    calls.push(input);
    return { enabled: true, results: [] };
  };
  const res = await run({});
  assert.equal(res.cases.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].force, true);
  assert.ok(calls[0].traceId);
});
