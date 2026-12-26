import assert from "node:assert/strict";
import test from "node:test";

import { compareFigmaStructure, normalizeStructureText } from "../dist/ui/figma-structure.js";

const screen = (overrides = {}) => ({
  id: "s1",
  name: "Order",
  suggestedRoute: "/order",
  childNames: [],
  textHints: [
    { text: "确认订单", textClass: "runtime-text" },
    { text: "提交", textClass: "runtime-text" },
    { text: "设计批注", textClass: "annotation" }
  ],
  ...overrides
});

test("figma structure: 运行时包含全部设计运行期文本 → consistent", () => {
  assert.equal(normalizeStructureText(" 确认 订单 "), "确认订单");
  const result = compareFigmaStructure(screen(), ["请确认订单 信息", "点击提交"]);
  assert.equal(result.status, "consistent");
  assert.equal(result.expected, 2);
  assert.equal(result.matched, 2);
});

test("figma structure: 缺失运行期文本 → divergent major", () => {
  const result = compareFigmaStructure(screen(), ["请确认订单 信息"]);
  assert.equal(result.status, "divergent");
  assert.deepEqual(
    result.findings.map((finding) => finding.text),
    ["提交"]
  );
  assert.equal(result.findings[0].severity, "major");
});

test("figma structure: 样本不足或仅 1 条文本缺失 → inconclusive", () => {
  assert.equal(compareFigmaStructure(screen({ textHints: [] }), ["anything"]).status, "inconclusive");
  assert.equal(
    compareFigmaStructure(screen({ textHints: [{ text: "提交", textClass: "runtime-text" }] }), ["blank"])
      .status,
    "inconclusive"
  );
});
