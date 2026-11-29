#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const root = process.cwd();
const centerUrl = (process.env.CENTER_URL ?? "").trim();
const centerToken = process.env.CENTER_TOKEN ?? "";
const hostId = (process.env.HOST_ID ?? "").trim();

function fail(message) {
  console.error(`[错误] ${message}`);
  process.exit(2);
}

function hasLineBreak(value) {
  return value.includes("\n") || value.includes("\r");
}

if (centerUrl === "") {
  fail("必须填写中心地址；不要使用 runner 本机的 127.0.0.1。");
}
if (hasLineBreak(centerUrl) || hasLineBreak(centerToken) || hasLineBreak(hostId)) {
  fail("中心地址/token/Host ID 不能包含换行。");
}
let parsed;
try {
  parsed = new URL(centerUrl);
} catch {
  fail(`中心地址不是有效 URL：${centerUrl}`);
}
if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
  fail("中心地址必须是 http(s) URL。");
}
const host = parsed.hostname.toLowerCase();
if (
  host === "localhost" ||
  host === "0.0.0.0" ||
  host === "::" ||
  host === "::1" ||
  host.startsWith("127.")
) {
  fail("中心地址不能是回环地址；请填中心局域网地址，例如 http://192.168.1.10:8765。");
}
if (hostId === "") {
  fail("Host ID 不能为空。");
}

const projectDir = path.join(root, "project");
fs.mkdirSync(projectDir, { recursive: true });
const envPath = path.join(projectDir, ".env");
const keys = new Set([
  "MOBILE_TESTING_RUNNER_CONTROL_URL",
  "MOBILE_TESTING_RUNNER_JOB_TOKEN",
  "MOBILE_TESTING_HOST_ID"
]);
let existing = [];
try {
  existing = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
} catch {
  existing = [];
}
const kept = existing.filter((line) => {
  const key = line.split("=", 1)[0]?.trim() ?? "";
  return !keys.has(key);
});
while (kept.length > 0 && kept[kept.length - 1] === "") kept.pop();
const next = [
  ...kept,
  `MOBILE_TESTING_RUNNER_CONTROL_URL=${centerUrl}`,
  `MOBILE_TESTING_RUNNER_JOB_TOKEN=${centerToken}`,
  `MOBILE_TESTING_HOST_ID=${hostId}`,
  ""
].join("\n");
const tmp = `${envPath}.tmp-${process.pid}`;
try {
  fs.writeFileSync(tmp, next, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, envPath);
} finally {
  try {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  } catch {
    /* best effort */
  }
}
console.log("已写入 project/.env（保留其它已有配置）");
if (centerToken === "") {
  console.error("[提示] runner token 为空；请重新运行 configure。");
}
