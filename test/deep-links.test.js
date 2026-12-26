import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  buildAndroidViewIntentArgs,
  deepLinksPath,
  loadDeepLinks,
  resolveDeepLink
} from "../dist/figma/deep-links.js";
import { makeTempDir } from "./helpers.js";

test("deep-links: 读取配置并按 screenId/screenName 解析，缺失损坏不抛", () => {
  const dir = makeTempDir("aos-deeplinks-");
  fs.mkdirSync(path.dirname(deepLinksPath(dir)), { recursive: true });
  fs.writeFileSync(
    deepLinksPath(dir),
    JSON.stringify({
      schemaVersion: 1,
      links: [
        { screenId: "s1", screenName: "首页", url: "demo://home" },
        { screenName: "Confirm Order", url: "demo://order/confirm" }
      ]
    })
  );
  assert.equal(resolveDeepLink(dir, { id: "s1", name: "x" }), "demo://home");
  assert.equal(resolveDeepLink(dir, { id: "other", name: "confirm  order" }), "demo://order/confirm");
  assert.equal(resolveDeepLink(dir, { id: "missing", name: "unknown" }), null);
  fs.writeFileSync(deepLinksPath(dir), "{broken");
  assert.deepEqual(loadDeepLinks(dir), { schemaVersion: 1, links: [] });
  assert.equal(resolveDeepLink(dir, { id: "s1" }), null);
});

test("deep-links: 重名同名不同 URL 不猜", () => {
  const dir = makeTempDir("aos-deeplinks-dup-");
  fs.mkdirSync(path.dirname(deepLinksPath(dir)), { recursive: true });
  fs.writeFileSync(
    deepLinksPath(dir),
    JSON.stringify({
      schemaVersion: 1,
      links: [
        { screenName: "Order", url: "demo://order/a" },
        { screenName: "order", url: "demo://order/b" }
      ]
    })
  );
  assert.equal(resolveDeepLink(dir, { name: "Order" }), null);
});

test("android openUrl intent 参数", () => {
  assert.deepEqual(buildAndroidViewIntentArgs("demo://home"), [
    "shell",
    "am",
    "start",
    "-a",
    "android.intent.action.VIEW",
    "-d",
    "demo://home"
  ]);
});
