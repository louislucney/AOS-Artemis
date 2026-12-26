import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { MemoryStore } from "../dist/db/memory.js";
import { loadDesignFlowGraph } from "../dist/figma/design-store.js";
import { designFlowsPath } from "../dist/figma/design-source.js";
import { writeJourneyPlan } from "../dist/figma/journey.js";
import {
  readTaskJourneyPlan,
  resolveJourneyForRun,
  writeTaskJourneyPlan
} from "../dist/figma/task-journey.js";
import { runSuiteCommand } from "../dist/suite-command.js";
import { baseConfig, loadTestRuntime, makeTempProject, SuiteProxy } from "./helpers.js";

function caseEntry(index) {
  return {
    id: `case-${index}`,
    name: `Case ${index}`,
    screens: ["Home"],
    steps: ["click"],
    preconditions: [],
    taskDesc: `run ${index}（【真实数据】须经真实请求链路，禁止伪造页面/假数据）`
  };
}

function flowsDoc(textHints = [{ text: "Home", textClass: "runtime-text" }]) {
  return {
    schemaVersion: 3,
    screens: [
      {
        id: "s1",
        name: "Home",
        suggestedRoute: "/",
        childNames: [],
        textHints
      }
    ],
    edges: [],
    entryScreens: ["s1"],
    unresolvedDestinations: []
  };
}

async function setupRun() {
  const dir = makeTempProject({ config: baseConfig() });
  const store = new MemoryStore();
  const proxy = new SuiteProxy({
    statuses: { "trace-1": { status: "completed" }, "trace-2": { status: "completed" } }
  });
  const { runtime } = await loadTestRuntime(dir, {
    proxy,
    store,
    crashCollector: { collect: async () => ({ status: "skipped", reason: "disabled" }) }
  });
  const designDir = path.join(runtime.configDirAbs, "design");
  fs.mkdirSync(designDir, { recursive: true });
  fs.writeFileSync(
    path.join(designDir, "tests.json"),
    JSON.stringify({ flows: [caseEntry(1), caseEntry(2)] })
  );
  fs.writeFileSync(path.join(designDir, "tests.xlsx"), "fake-xlsx");
  fs.writeFileSync(path.join(designDir, "flows.json"), JSON.stringify(flowsDoc()));
  const trace1 = runtime.traceDir("trace-1");
  fs.mkdirSync(trace1, { recursive: true });
  fs.writeFileSync(
    path.join(trace1, "run.json"),
    JSON.stringify({ steps: [{ step: 1, screen: "当前页面 Home" }] })
  );
  const graph = loadDesignFlowGraph(runtime.configDirAbs, {
    flowsPath: designFlowsPath(runtime)
  });
  const plan = {
    schemaVersion: 2,
    id: "j1",
    feature: "Order",
    structureFingerprint: structure(graph),
    visualFingerprint: visual(graph),
    entryScreenId: "s1",
    cases: [
      {
        index: 0,
        caseRef: "case-1",
        displayId: "case-1",
        name: "Case 1",
        startScreenId: "s1",
        targetScreenIds: ["s1"],
        relatedCases: [],
        engine: "native",
        requiresResetBefore: null
      },
      {
        index: 1,
        caseRef: "case-2",
        displayId: "case-2",
        name: "Case 2",
        startScreenId: "s1",
        targetScreenIds: ["s1"],
        relatedCases: [],
        engine: "native",
        requiresResetBefore: null
      }
    ],
    transitions: [
      { fromScreenId: null, toScreenId: "s1", kind: "reset", steps: [], reason: "initial-launch" },
      {
        fromScreenId: "s1",
        toScreenId: "s1",
        kind: "stay",
        steps: [],
        reason: "already-on-start-screen"
      }
    ],
    warnings: []
  };
  return { runtime, dir, plan };
}

import { structureFingerprint as structure, visualFingerprint as visual } from "../dist/figma/journey.js";

async function runCli(runtime, args) {
  const logs = [];
  const errors = [];
  const code = await runSuiteCommand(args, {
    buildRuntime: async () => ({ runtime, dispose: async () => {} }),
    log: (line) => logs.push(line),
    errorLog: (line) => errors.push(line)
  });
  return { code, logs, errors };
}

test("journey sidecar: write/read roundtrip 与 resolveJourneyForRun 门禁", async () => {
  const { runtime, plan } = await setupRun();
  const file = writeTaskJourneyPlan(runtime.project.rootDir, "task-1", plan);
  assert.ok(file.includes(path.join(".artemis", "design", "task-journeys", "task-1.json")));
  assert.deepEqual(readTaskJourneyPlan(runtime.project.rootDir, "task-1"), plan);
  assert.equal(readTaskJourneyPlan(runtime.project.rootDir, "missing"), null);

  assert.equal(resolveJourneyForRun(runtime, {}), null);
  assert.ok("error" in resolveJourneyForRun(runtime, { journeyId: "missing" }));
  const byTask = resolveJourneyForRun(runtime, { taskId: "task-1" });
  assert.equal(byTask.plan.id, "j1");
  assert.equal(byTask.visualUpdated, false);

  const flowsFile = path.join(runtime.configDirAbs, "design", "flows.json");
  fs.writeFileSync(
    flowsFile,
    JSON.stringify(flowsDoc([{ text: "Home v2", textClass: "runtime-text" }]))
  );
  const visualChanged = resolveJourneyForRun(runtime, { taskId: "task-1" });
  assert.equal(visualChanged.visualUpdated, true);

  const doc = flowsDoc();
  doc.edges = [
    {
      from: { id: "s1", name: "Home" },
      to: { id: "s1", name: "Home" },
      element: { id: "e1", name: "Loop", type: "BUTTON" },
      textHints: [],
      trigger: "ON_CLICK",
      actionType: "navigate",
      provenance: "explicit"
    }
  ];
  fs.writeFileSync(flowsFile, JSON.stringify(doc));
  const stale = resolveJourneyForRun(runtime, { taskId: "task-1" });
  assert.match(stale.error, /结构已变更|重新生成/);
});

test("suite run --journey: 有效计划执行并回报 journey 摘要", async () => {
  const { runtime, plan } = await setupRun();
  writeJourneyPlan(runtime.configDirAbs, plan);
  const { code, logs, errors } = await runCli(runtime, ["run", "--journey", "j1", "--json"]);
  assert.equal(code, 0, errors.join("\n"));
  const payload = JSON.parse(logs.at(-1));
  assert.equal(payload.journey.id, "j1");
  assert.equal(payload.journey.launches, 1);
  assert.equal(payload.journey.stay, 1);
  assert.equal(payload.cases[1].journey.enteredFrom, "stay");
});

test("suite run --journey: 结构变化拒绝、仅视觉变化放行、缺计划报错", async () => {
  const { runtime, plan } = await setupRun();
  writeJourneyPlan(runtime.configDirAbs, plan);
  const flowsFile = path.join(runtime.configDirAbs, "design", "flows.json");
  const doc = flowsDoc();
  doc.edges = [
    {
      from: { id: "s1", name: "Home" },
      to: { id: "s1", name: "Home" },
      element: { id: "e1", name: "Loop", type: "BUTTON" },
      textHints: [],
      trigger: "ON_CLICK",
      actionType: "navigate",
      provenance: "explicit"
    }
  ];
  fs.writeFileSync(flowsFile, JSON.stringify(doc));
  const stale = await runCli(runtime, ["run", "--journey", "j1"]);
  assert.equal(stale.code, 2);
  assert.ok(stale.errors.some((line) => line.includes("结构已变更") || line.includes("重新生成")));

  const missing = await runCli(runtime, ["run", "--journey", "nope"]);
  assert.equal(missing.code, 2);
  assert.ok(missing.errors.some((line) => line.includes("未找到旅程计划")));

  fs.writeFileSync(
    flowsFile,
    JSON.stringify(flowsDoc([{ text: "Home v2", textClass: "runtime-text" }]))
  );
  const visual = await runCli(runtime, ["run", "--journey", "j1", "--json"]);
  assert.equal(visual.code, 0, visual.errors.join("\n"));
  assert.ok(visual.logs.some((line) => line.includes("设计基准已更新")));
});
