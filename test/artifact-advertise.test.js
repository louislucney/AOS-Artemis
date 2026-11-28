import assert from "node:assert/strict";
import test from "node:test";

import { artifactPortFrom, resolveArtifactAdvertiseUrl } from "../dist/runner/artifact-advertise.js";

function ipv4(address, internal = false) {
  return {
    address,
    family: "IPv4",
    internal,
    netmask: "255.255.255.0",
    mac: "00:00:00:00:00:00",
    cidr: `${address}/24`
  };
}

test("artifact advertise: 显式 AOS_RUNNER_ADVERTISE_URL 优先", () => {
  const result = resolveArtifactAdvertiseUrl({
    env: { AOS_RUNNER_ADVERTISE_URL: "http://runner.local:8770" },
    interfaces: { en0: [ipv4("192.168.1.5")] },
    port: 8770,
    bindHost: "0.0.0.0"
  });
  assert.equal(result.url, "http://runner.local:8770");
  assert.equal(result.warning, null);
});

test("artifact advertise: 显式地址为回环/0.0.0.0 时拒绝广播", () => {
  for (const url of [
    "http://127.0.0.1:8770",
    "http://localhost:8770",
    "http://0.0.0.0:8770"
  ]) {
    const result = resolveArtifactAdvertiseUrl({
      env: { AOS_RUNNER_ADVERTISE_URL: url },
      interfaces: { en0: [ipv4("192.168.1.5")] },
      port: 8770,
      bindHost: "0.0.0.0"
    });
    assert.equal(result.url, null, url);
    assert.match(result.warning ?? "", /回环|AOS_RUNNER_ADVERTISE_URL/);
  }
});

test("artifact advertise: 绑定回环地址时不广播", () => {
  const result = resolveArtifactAdvertiseUrl({
    env: {},
    interfaces: { en0: [ipv4("192.168.1.5")] },
    port: 8770,
    bindHost: "127.0.0.1"
  });
  assert.equal(result.url, null);
  assert.match(result.warning ?? "", /监听|AOS_RUNNER_ADVERTISE_URL/);
});

test("artifact advertise: 跳过 169.254 与虚拟网卡，选真实 LAN IPv4", () => {
  const result = resolveArtifactAdvertiseUrl({
    env: {},
    interfaces: {
      "vEthernet (WSL)": [ipv4("172.20.0.1")],
      "Docker Desktop": [ipv4("192.168.65.1")],
      en0: [ipv4("169.254.10.20"), ipv4("192.168.1.5")],
      lo0: [ipv4("127.0.0.1", true)]
    },
    port: 8770,
    bindHost: "0.0.0.0"
  });
  assert.equal(result.url, "http://192.168.1.5:8770");
  assert.equal(result.warning, null);
});

test("artifact advertise: 无可用 LAN IPv4 时不广播并提示", () => {
  const result = resolveArtifactAdvertiseUrl({
    env: {},
    interfaces: { en0: [ipv4("169.254.1.2")], lo0: [ipv4("127.0.0.1", true)] },
    port: 8770,
    bindHost: "0.0.0.0"
  });
  assert.equal(result.url, null);
  assert.match(result.warning ?? "", /AOS_RUNNER_ADVERTISE_URL/);
});

test("artifact advertise: 端口缺省/空串保持 8770，显式 0 才关闭", () => {
  assert.equal(artifactPortFrom(undefined), 8770);
  assert.equal(artifactPortFrom(""), 8770);
  assert.equal(artifactPortFrom("  "), 8770);
  assert.equal(artifactPortFrom("0"), 0);
  assert.equal(artifactPortFrom("9001"), 9001);
  assert.equal(artifactPortFrom("-1"), 8770);
  assert.equal(artifactPortFrom("abc"), 8770);
});

test("artifact advertise: 显式绑定具体网卡时优先使用该地址", () => {
  const result = resolveArtifactAdvertiseUrl({
    env: {},
    interfaces: { en0: [ipv4("10.0.0.7")] },
    port: 8770,
    bindHost: "192.168.1.5"
  });
  assert.equal(result.url, "http://192.168.1.5:8770");
  assert.equal(result.warning, null);
});
