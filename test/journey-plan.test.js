import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";

import {
  buildJourneyPlan,
  findSafeWalkPath,
  isStructureStale,
  isVisualStale,
  loadJourneyPlan,
  orderByRelatedCases,
  structureFingerprint,
  visualFingerprint,
  writeJourneyPlan
} from "../dist/figma/journey.js";
import { makeTempDir } from "./helpers.js";

function graph(overrides = {}) {
  return {
    schemaVersion: 3,
    screens: [
      { id: "s1", name: "Home", suggestedRoute: "/", childNames: [], textHints: [{ text: "Welcome", textClass: "runtime-text" }] },
      { id: "s2", name: "List", suggestedRoute: "/list", childNames: [], textHints: [] },
      { id: "s3", name: "Detail", suggestedRoute: "/detail", childNames: [], textHints: [] },
      { id: "s4", name: "Other", suggestedRoute: "/other", childNames: [], textHints: [] }
    ],
    edges: [
      { from: { id: "s1", name: "Home" }, to: { id: "s2", name: "List" }, element: { id: "e1", name: "Go", type: "BUTTON" }, textHints: [], trigger: "ON_CLICK", actionType: "navigate", provenance: "explicit", confidence: "high" },
      { from: { id: "s2", name: "List" }, to: { id: "s3", name: "Detail" }, element: { id: "e2", name: "Open", type: "BUTTON" }, textHints: [], trigger: "ON_CLICK", actionType: "navigate", provenance: "explicit", confidence: "high" }
    ],
    entryScreens: ["s1"],
    unresolvedDestinations: [],
    ...overrides
  };
}

function jcase(index, caseRef, startScreenId, targetScreenIds, overrides = {}) {
  return {
    caseRef,
    displayId: caseRef,
    name: caseRef,
    startScreenId,
    targetScreenIds,
    relatedCases: [],
    engine: "native",
    ...overrides
  };
}

test("orderByRelatedCases: 被引用用例先执行，无依赖保持原序", () => {
  const cases = [
    jcase(0, "TC_01", "s1", ["s1"]),
    jcase(1, "TC_02", "s2", ["s2"]),
    jcase(2, "TC_03", "s3", ["s3"], { relatedCases: ["TC_01"] })
  ];
  const ordered = orderByRelatedCases(cases);
  assert.deepEqual(
    ordered.ordered.map((entry) => entry.caseRef),
    ["TC_01", "TC_02", "TC_03"]
  );
  assert.deepEqual(ordered.warnings, []);

  const ordered2 = orderByRelatedCases([
    jcase(0, "A", "s1", ["s1"], { relatedCases: ["B"] }),
    jcase(1, "B", "s1", ["s1"]),
    jcase(2, "C", "s1", ["s1"])
  ]);
  assert.deepEqual(
    ordered2.ordered.map((entry) => entry.caseRef),
    ["B", "A", "C"]
  );
});

test("orderByRelatedCases: 依赖环记 warning 不丢用例", () => {
  const result = orderByRelatedCases([
    jcase(0, "TC_01", "s1", ["s1"], { relatedCases: ["TC_02"] }),
    jcase(1, "TC_02", "s1", ["s1"], { relatedCases: ["TC_01"] })
  ]);
  assert.equal(result.ordered.length, 2);
  assert.ok(result.warnings.some((warning) => warning.includes("related-cycle")));
});

test("structure/visual fingerprint: 仅视觉变化不改结构指纹", () => {
  const base = graph();
  const visual = graph({
    screens: base.screens.map((screen) =>
      screen.id === "s1"
        ? {
            ...screen,
            textHints: [{ text: "Welcome 2", textClass: "runtime-text" }],
            bounds: { x: 0, y: 0, width: 390, height: 844 }
          }
        : screen
    )
  });
  assert.equal(structureFingerprint(base), structureFingerprint(visual));
  assert.notEqual(visualFingerprint(base), visualFingerprint(visual));

  const structural = graph({
    edges: [
      ...base.edges,
      { from: { id: "s1", name: "Home" }, to: { id: "s4", name: "Other" }, element: { id: "e9", name: "Jump", type: "BUTTON" }, textHints: [], trigger: "ON_CLICK", actionType: "navigate" }
    ]
  });
  assert.notEqual(structureFingerprint(base), structureFingerprint(structural));
});

test("findSafeWalkPath: explicit 边沿有向边返回 tap，同屏返回 []", () => {
  const steps = findSafeWalkPath(graph(), "s1", "s3");
  assert.deepEqual(
    steps.map((step) => ({ action: step.action, to: step.toScreenId })),
    [
      { action: "tap", to: "s2" },
      { action: "tap", to: "s3" }
    ]
  );
  assert.deepEqual(findSafeWalkPath(graph(), "s1", "s1"), []);
});

test("findSafeWalkPath: inferred tap 禁止、inferred back 允许", () => {
  const inferredTap = graph({
    edges: [
      { from: { id: "s1", name: "Home" }, to: { id: "s4", name: "Other" }, element: { id: "e9", name: "Guess", type: "BUTTON" }, textHints: [], trigger: "ON_CLICK", actionType: "navigate", provenance: "inferred" }
    ]
  });
  assert.equal(findSafeWalkPath(inferredTap, "s1", "s4"), null);

  const inferredBack = graph({
    edges: [
      { from: { id: "s4", name: "Other" }, to: { id: "s1", name: "Home" }, element: { id: "b1", name: "Back", type: "BUTTON" }, textHints: [], trigger: "ON_CLICK", actionType: "navigate", back: true, provenance: "inferred" }
    ]
  });
  const steps = findSafeWalkPath(inferredBack, "s4", "s1");
  assert.equal(steps?.length, 1);
  assert.equal(steps[0].action, "back");
});

test("findSafeWalkPath: 不可逆操作禁止、超 4 步返回 null", () => {
  const irreversible = graph({
    edges: [
      { from: { id: "s1", name: "Home" }, to: { id: "s4", name: "Other" }, element: { id: "e9", name: "提交订单", type: "BUTTON" }, textHints: [], trigger: "ON_CLICK", actionType: "navigate", provenance: "explicit" }
    ]
  });
  assert.equal(findSafeWalkPath(irreversible, "s1", "s4"), null);

  const chain = [];
  for (let i = 0; i < 5; i += 1) {
    chain.push({
      from: { id: `n${i}`, name: `N${i}` },
      to: { id: `n${i + 1}`, name: `N${i + 1}` },
      element: { id: `e${i}`, name: `Go ${i}`, type: "BUTTON" },
      textHints: [],
      trigger: "ON_CLICK",
      actionType: "navigate",
      provenance: "explicit"
    });
  }
  const longGraph = graph({
    screens: Array.from({ length: 6 }, (_, i) => ({ id: `n${i}`, name: `N${i}`, suggestedRoute: "", childNames: [], textHints: [] })),
    edges: chain
  });
  assert.equal(findSafeWalkPath(longGraph, "n0", "n5"), null);
  assert.equal(findSafeWalkPath(longGraph, "n0", "n4")?.length, 4);
});

test("buildJourneyPlan: stay / deep-link / walk / reset 与执行器分层", () => {
  const deepLinks = {
    schemaVersion: 1,
    links: [{ screenId: "s4", url: "demo://other" }]
  };
  const plan = buildJourneyPlan({
    id: "j1",
    feature: "Order",
    graph: graph(),
    deepLinks,
    cases: [
      jcase(0, "TC_01", "s1", ["s2"]),
      jcase(1, "TC_02", "s2", ["s3"], { engine: "native" }),
      jcase(2, "TC_03", "s4", ["s4"], { engine: "proxy" }),
      jcase(3, "TC_04", "s1", ["s2"], { engine: "native", requiresResetBefore: "account-switch" }),
      jcase(4, "TC_05", "s3", ["s3"], { engine: "native" })
    ],
    overrides: { disableWalk: ["TC_05"] }
  });
  assert.equal(plan.schemaVersion, 2);
  assert.equal(plan.transitions[0].kind, "reset");
  assert.equal(plan.transitions[0].reason, "initial-launch");
  assert.equal(plan.transitions[1].kind, "stay");
  assert.equal(plan.transitions[2].kind, "deep-link");
  assert.equal(plan.transitions[2].steps[0].action, "openUrl");
  assert.equal(plan.transitions[2].steps[0].url, "demo://other");
  assert.equal(plan.transitions[3].kind, "reset");
  assert.equal(plan.transitions[3].reason, "account-switch");
  assert.equal(plan.transitions[4].kind, "reset");
  assert.equal(plan.transitions[4].reason, "walk-disabled");

  const proxyPlan = buildJourneyPlan({
    id: "j2",
    feature: "Order",
    graph: graph(),
    cases: [
      jcase(0, "A", "s1", ["s1"]),
      jcase(1, "B", "s3", ["s3"], { engine: "proxy" })
    ]
  });
  assert.equal(proxyPlan.transitions[1].kind, "reset");
  assert.equal(proxyPlan.transitions[1].reason, "walk-unsupported");
});

test("buildJourneyPlan: native 可达走 walk、forceReset 覆盖", () => {
  const plan = buildJourneyPlan({
    id: "j3",
    feature: "Order",
    graph: graph(),
    cases: [
      jcase(0, "A", "s1", ["s1"]),
      jcase(1, "B", "s2", ["s2"], { engine: "native" }),
      jcase(2, "C", "s3", ["s3"], { engine: "native" })
    ],
    overrides: { forceReset: ["C"] }
  });
  assert.equal(plan.transitions[1].kind, "walk");
  assert.equal(plan.transitions[1].reason, "flow-walk");
  assert.equal(plan.transitions[1].steps.length, 1);
  assert.equal(plan.transitions[2].kind, "reset");
  assert.equal(plan.transitions[2].reason, "override-force-reset");
});

test("persist/load roundtrip + stale 判定", () => {
  const dir = makeTempDir("aos-journey-");
  const plan = buildJourneyPlan({
    id: "j4",
    feature: "Order",
    graph: graph(),
    cases: [jcase(0, "TC_01", "s1", ["s2"])]
  });
  const file = writeJourneyPlan(dir, plan);
  assert.ok(fs.existsSync(file));
  assert.deepEqual(loadJourneyPlan(dir, "j4"), plan);
  assert.equal(loadJourneyPlan(dir, "missing"), null);
  assert.equal(isStructureStale(plan, plan.structureFingerprint), false);
  assert.equal(isStructureStale(plan, "changed"), true);
  assert.equal(isVisualStale(plan, plan.visualFingerprint), false);
  assert.equal(isVisualStale(plan, "changed"), true);
});
