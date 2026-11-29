import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "scripts",
  "runner-write-env.mjs"
);

function makeDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "aos-runner-env-"));
}

function run(cwd, env) {
  return spawnSync(process.execPath, [script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: "utf8"
  });
}

test("runner-write-env: cmd-hostile URL/token are written verbatim", () => {
  const cwd = makeDir();
  fs.mkdirSync(path.join(cwd, "project"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, "project", ".env"),
    ["AOS_IOS_XCODE_ORG_ID=TEAM123", "MOBILE_TESTING_HOST_ID=old-host", ""].join("\n")
  );
  const center = "http://192.168.1.10:8765/path?a=1&b=2|x";
  const token = "tok&en|with<chars>^";
  const result = run(cwd, { CENTER_URL: center, CENTER_TOKEN: token, HOST_ID: "host-1" });
  assert.equal(result.status, 0, result.stderr);
  const env = fs.readFileSync(path.join(cwd, "project", ".env"), "utf8");
  assert.match(env, /AOS_IOS_XCODE_ORG_ID=TEAM123/);
  assert.ok(env.includes(`MOBILE_TESTING_RUNNER_CONTROL_URL=${center}`));
  assert.ok(env.includes(`MOBILE_TESTING_RUNNER_JOB_TOKEN=${token}`));
  assert.match(env, /MOBILE_TESTING_HOST_ID=host-1/);
  assert.equal(env.includes("old-host"), false);
});

test("runner-write-env: loopback center is rejected without touching .env", () => {
  const cwd = makeDir();
  fs.mkdirSync(path.join(cwd, "project"), { recursive: true });
  const result = run(cwd, {
    CENTER_URL: "http://127.0.0.1:8765",
    CENTER_TOKEN: "token-0123456789abcdef",
    HOST_ID: "host-1"
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /回环/);
  assert.equal(fs.existsSync(path.join(cwd, "project", ".env")), false);
});

test("runner-write-env: newline injection is rejected", () => {
  const cwd = makeDir();
  const result = run(cwd, {
    CENTER_URL: "http://192.168.1.10:8765",
    CENTER_TOKEN: "token\nMOBILE_TESTING_HOST_ID=evil",
    HOST_ID: "host-1"
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /换行/);
  assert.equal(fs.existsSync(path.join(cwd, "project", ".env")), false);
});
