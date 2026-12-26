import assert from "node:assert/strict";
import test from "node:test";

import { createAdbAndroidDevice } from "../dist/device/android-actions.js";

test("android structured device: openUrl issues VIEW intent and rejects empty url", async () => {
  const calls = [];
  const device = createAdbAndroidDevice("SER-1", {
    env: { AOS_ADB_PATH: "/opt/adb" },
    exec: async (_bin, args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    }
  });
  await device.openUrl("demo://home");
  assert.deepEqual(calls[0], [
    "-s",
    "SER-1",
    "shell",
    "am",
    "start",
    "-a",
    "android.intent.action.VIEW",
    "-d",
    "demo://home"
  ]);
  await assert.rejects(() => device.openUrl("   "));
  assert.equal(calls.length, 1);
});
