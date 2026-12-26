import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  observeScreenFromTraceDir,
  observeScreenInText
} from "../dist/figma/screen-observer.js";
import { makeTempDir } from "./helpers.js";

const graph = {
  schemaVersion: 3,
  screens: [
    {
      id: "s1",
      name: "Homepage",
      suggestedRoute: "/",
      childNames: [],
      textHints: [{ text: "欢迎来到首页", textClass: "runtime-text" }]
    },
    {
      id: "s2",
      name: "Order",
      suggestedRoute: "/order",
      childNames: [],
      textHints: [{ text: "确认订单", textClass: "runtime-text" }]
    }
  ],
  edges: [],
  entryScreens: ["s1"],
  unresolvedDestinations: []
};

test("observeScreenInText: 屏名与 textHint 命中", () => {
  assert.deepEqual(observeScreenInText(graph, "当前页面 Homepage 顶部"), {
    screenId: "s1",
    matchedBy: "name",
    score: 1
  });
  const hint = observeScreenInText(graph, "请核对 确认订单 信息");
  assert.equal(hint.screenId, "s2");
  assert.equal(hint.matchedBy, "text-hint");
  assert.ok(hint.score >= 1);
});

test("observeScreenInText: 同名屏歧义不猜", () => {
  const dup = {
    ...graph,
    screens: [
      { id: "a", name: "SamePage", suggestedRoute: "", childNames: [], textHints: [] },
      { id: "b", name: "SamePage", suggestedRoute: "", childNames: [], textHints: [] }
    ]
  };
  assert.deepEqual(observeScreenInText(dup, "SamePage"), {
    screenId: null,
    matchedBy: "none",
    score: 0
  });
});

test("observeScreenFromTraceDir: 读取 run.json 末步并可用 native 产物回退", () => {
  const dir = makeTempDir("aos-screen-observer-");
  fs.writeFileSync(
    path.join(dir, "run.json"),
    JSON.stringify({ steps: [{ step: 1, screen: "Homepage 首页" }] })
  );
  assert.equal(observeScreenFromTraceDir(dir, graph).screenId, "s1");

  const nativeDir = makeTempDir("aos-screen-native-");
  fs.writeFileSync(
    path.join(nativeDir, "native-ios.json"),
    JSON.stringify({ steps: [{ index: 0, actual: { texts: ["确认订单", "提交"] } }] })
  );
  assert.equal(observeScreenFromTraceDir(nativeDir, graph).screenId, "s2");

  const brokenDir = makeTempDir("aos-screen-broken-");
  fs.writeFileSync(path.join(brokenDir, "run.json"), "{broken");
  assert.deepEqual(observeScreenFromTraceDir(brokenDir, graph), {
    screenId: null,
    matchedBy: "none",
    score: 0
  });
  assert.deepEqual(observeScreenFromTraceDir(makeTempDir("aos-empty-"), graph), {
    screenId: null,
    matchedBy: "none",
    score: 0
  });
});

test("observeScreenFromTraceDir: 只用最后一步，不被早先步骤屏名误导", () => {
  const dir = makeTempDir("aos-screen-last-");
  fs.writeFileSync(
    path.join(dir, "run.json"),
    JSON.stringify({
      steps: [
        { step: 1, screen: "当前页面 Homepage" },
        { step: 2, screen: "请核对 确认订单 信息" }
      ]
    })
  );
  const observed = observeScreenFromTraceDir(dir, graph);
  assert.equal(observed.screenId, "s2");
  assert.equal(observed.matchedBy, "text-hint");
});
