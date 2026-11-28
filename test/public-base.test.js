import assert from "node:assert/strict";
import test from "node:test";

import {
  isLoopbackOrUnspecifiedHost,
  resolveCenterPublicBase
} from "../dist/runner/control/public-base.js";

const base = {
  bindHost: "0.0.0.0",
  port: 8765,
  hostHeader: "127.0.0.1:8765"
};

test("public base: AOS_CENTER_PUBLIC_URL 优先并去掉尾斜杠", () => {
  const result = resolveCenterPublicBase({
    ...base,
    env: { AOS_CENTER_PUBLIC_URL: "http://192.168.1.10:8765/" }
  });
  assert.equal(result.baseUrl, "http://192.168.1.10:8765");
  assert.equal(result.source, "env");
  assert.equal(result.loopbackOrUnspecified, false);
  assert.equal(result.warning, null);
});

test("public base: 反向代理头优先，并用 x-forwarded-port 补端口", () => {
  const result = resolveCenterPublicBase({
    ...base,
    env: {},
    forwardedProto: "https",
    forwardedHost: "center.example.com",
    forwardedPort: "8443",
    hostHeader: "127.0.0.1:8765"
  });
  assert.equal(result.baseUrl, "https://center.example.com:8443");
  assert.equal(result.source, "forwarded");
  assert.equal(result.warning, null);
});

test("public base: 已有端口时不再追加 forwarded-port", () => {
  const result = resolveCenterPublicBase({
    ...base,
    env: {},
    forwardedProto: "https",
    forwardedHost: "center.example.com:9443",
    forwardedPort: "8443"
  });
  assert.equal(result.baseUrl, "https://center.example.com:9443");
});

test("public base: 无代理头回退 Host；回环地址给出警告", () => {
  const result = resolveCenterPublicBase({ ...base, env: {} });
  assert.equal(result.baseUrl, "http://127.0.0.1:8765");
  assert.equal(result.source, "host");
  assert.equal(result.loopbackOrUnspecified, true);
  assert.match(result.warning ?? "", /回环|AOS_CENTER_PUBLIC_URL/);
});

test("public base: 0.0.0.0 / :: 视为不可达并警告", () => {
  assert.equal(isLoopbackOrUnspecifiedHost("0.0.0.0"), true);
  assert.equal(isLoopbackOrUnspecifiedHost("[::]"), true);
  assert.equal(isLoopbackOrUnspecifiedHost("192.168.1.10"), false);
  const result = resolveCenterPublicBase({
    ...base,
    env: {},
    bindHost: "0.0.0.0",
    hostHeader: undefined
  });
  assert.equal(result.baseUrl, "http://0.0.0.0:8765");
  assert.equal(result.loopbackOrUnspecified, true);
  assert.match(result.warning ?? "", /AOS_CENTER_PUBLIC_URL/);
});
