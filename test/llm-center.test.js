import assert from "node:assert/strict";
import test from "node:test";

import { fetchCenterLlm } from "../dist/llm/center.js";

function env(controlUrl) {
  return {
    AOS_LLM_FROM_CENTER: "1",
    MOBILE_TESTING_RUNNER_CONTROL_URL: controlUrl,
    MOBILE_TESTING_RUNNER_JOB_TOKEN: "runner-token-0123456789abcdef",
    MOBILE_TESTING_HOST_ID: "runner-a"
  };
}

function responseWithProxy(baseUrl) {
  return new Response(
    JSON.stringify({
      ok: true,
      value: {
        found: true,
        entry: {
          name: "deepseek",
          provider: "custom",
          model: "deepseek-flash",
          baseUrl,
          apiKey: null
        }
      }
    }),
    { status: 200, headers: { "content-type": "application/json" } }
  );
}

test("fetchCenterLlm: 中心是 LAN 地址但代理返回回环 → 明确报错", async () => {
  const result = await fetchCenterLlm({
    env: env("http://192.168.1.10:8765"),
    fetchImpl: async () =>
      responseWithProxy("http://127.0.0.1:8765/panel/api/runners/suite/llm/proxy/abc")
  });
  assert.equal(result.entry, null);
  assert.match(result.error ?? "", /AOS_CENTER_PUBLIC_URL/);
  assert.match(result.error ?? "", /回环/);
});

test("fetchCenterLlm: 中心是 loopback（同机 runner）时允许 loopback 代理", async () => {
  const result = await fetchCenterLlm({
    env: env("http://127.0.0.1:8765"),
    fetchImpl: async () =>
      responseWithProxy("http://127.0.0.1:8765/panel/api/runners/suite/llm/proxy/abc")
  });
  assert.ok(result.entry);
  assert.equal(result.entry.baseUrl, "http://127.0.0.1:8765/panel/api/runners/suite/llm/proxy/abc");
});

test("fetchCenterLlm: LAN 代理地址正常返回", async () => {
  const result = await fetchCenterLlm({
    env: env("http://192.168.1.10:8765"),
    fetchImpl: async () =>
      responseWithProxy("http://192.168.1.10:8765/panel/api/runners/suite/llm/proxy/abc")
  });
  assert.ok(result.entry);
  assert.equal(result.error, null);
});
