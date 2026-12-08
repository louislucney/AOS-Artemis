import assert from "node:assert/strict";
import test from "node:test";

import { createAdbAndroidDevice } from "../dist/device/android-actions.js";

function execReturning(entries) {
  return async (_cmd, args) => {
    const joined = args.join(" ");
    for (const [needle, stdout] of entries) {
      if (joined.includes(needle)) return { code: 0, stdout, stderr: "" };
    }
    return { code: 0, stdout: "", stderr: "" };
  };
}

test("android device: foregroundApp 解析 mResumedActivity/topResumedActivity 包名", async () => {
  const env = { AOS_ADB_PATH: "/bin/echo" };
  const resumed = createAdbAndroidDevice("emulator-5554", {
    env,
    exec: execReturning([
      [
        "dumpsys activity activities",
        "  mResumedActivity: ActivityRecord{2a3b u0 com.demo.app/.MainActivity t42}\n"
      ]
    ])
  });
  assert.equal(await resumed.foregroundApp(), "com.demo.app");

  const top = createAdbAndroidDevice("emulator-5554", {
    env,
    exec: execReturning([
      [
        "dumpsys activity activities",
        "topResumedActivity=ActivityRecord{c0ffee u0 com.beta.shop/com.beta.shop.Splash t7}\n"
      ]
    ])
  });
  assert.equal(await top.foregroundApp(), "com.beta.shop");

  const missing = createAdbAndroidDevice("emulator-5554", { env, exec: execReturning([]) });
  assert.equal(await missing.foregroundApp(), null);
});
