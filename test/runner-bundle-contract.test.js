import assert from "node:assert/strict";
import test from "node:test";

import { checkBundleFiles } from "../scripts/check-runner-bundle.mjs";

function validWinFiles() {
  return new Map([
    [
      "setup.cmd",
      [
        "@echo off",
        'set "AOS_LLM_FROM_CENTER=1"',
        'set "AOS_PEN_SKIP=1"',
        'set "UV_PYTHON=3.12"',
        "node dist\\cli.js doctor --install-deps",
        ""
      ].join("\r\n")
    ],
    [
      "configure.cmd",
      [
        "set /p CENTER_URL=Center URL: ",
        "set /p CENTER_TOKEN=Runner token: ",
        "set /p HOST_ID=Host ID: ",
        "node scripts\\runner-write-env.mjs",
        ""
      ].join("\r\n")
    ],
    ["doctor.cmd", "node dist\\cli.js doctor\r\n"],
    [
      "setup-offline.cmd",
      [
        "@echo off",
        'if exist "artemis\\.venv\\Scripts\\python.exe" (',
        '  "artemis\\.venv\\Scripts\\python.exe" -c "import sys;print(sys.version_info[:2])"',
        "  rmdir /s /q \"artemis\\.venv\"",
        ")",
        ""
      ].join("\r\n")
    ],
    [
      "runner.cmd",
      [
        'set "UV_PYTHON=3.12"',
        'set "ARTEMIS_DESKTOP_NOTIFY=0"',
        'set "NO_PROXY=*"',
        'set "no_proxy=*"',
        'set "HTTP_PROXY="',
        'set "HTTPS_PROXY="',
        'set "ALL_PROXY="',
        'findstr /r /c:"^MOBILE_TESTING_RUNNER_JOB_TOKEN=..*" "project\\.env" >nul',
        'if "%MOBILE_TESTING_HOST_ID%"=="" for /f "tokens=2 delims==" %%A in (\'findstr /b /c:"MOBILE_TESTING_HOST_ID=" "project\\.env"\') do set "MOBILE_TESTING_HOST_ID=%%A"',
        '"artemis\\.venv\\Scripts\\python.exe" -c "import sys;print(sys.version_info[:2])"',
        'if not exist "artemis\\.venv\\.aos-deps.json" node dist\\cli.js doctor --install-deps',
        "node dist\\cli.js suite runner",
        ""
      ].join("\r\n")
    ],
    [
      "project/.env.example",
      [
        "MOBILE_TESTING_RUNNER_CONTROL_URL=http://center.example:8765",
        "MOBILE_TESTING_RUNNER_JOB_TOKEN=",
        "MOBILE_TESTING_HOST_ID=",
        ""
      ].join("\n")
    ],
    [
      "scripts/runner-write-env.mjs",
      [
        "const keys = [",
        '  "MOBILE_TESTING_RUNNER_CONTROL_URL",',
        '  "MOBILE_TESTING_RUNNER_JOB_TOKEN",',
        '  "MOBILE_TESTING_HOST_ID"',
        "];",
        ""
      ].join("\n")
    ],
    ["README.md", "LLM 由中心代理提供；runner 不填 key。\n"]
  ]);
}

test("runner bundle contract: valid Windows package passes", () => {
  const result = checkBundleFiles(validWinFiles(), "win32");
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("runner bundle contract: offline runner can use bundled deps instead of online doctor", () => {
  const files = validWinFiles();
  files.set(
    "runner.cmd",
    files
      .get("runner.cmd")
      .replace(
        "node dist\\cli.js doctor --install-deps",
        'call "%~dp0setup-offline.cmd"'
      )
  );
  const result = checkBundleFiles(files, "win32");
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("runner bundle contract: active LLM key in .env.example is rejected", () => {
  const files = validWinFiles();
  files.set(
    "project/.env.example",
    `${files.get("project/.env.example")}\nAOS_LLM_API_KEY=sk-abcdefghijklmnopqrstuvwxyz\n`
  );
  const result = checkBundleFiles(files, "win32");
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("AOS_LLM_API_KEY")));
  assert.ok(result.errors.some((error) => error.includes("sk-")));
});

test("runner bundle contract: center project path in .env.example is rejected", () => {
  const files = validWinFiles();
  files.set(
    "project/.env.example",
    `${files.get("project/.env.example")}\nAOS_CENTER_PROJECT_ROOT=/Users/louis/Documents/AOS/ESSO-GU\n`
  );
  const result = checkBundleFiles(files, "win32");
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("AOS_CENTER_PROJECT_ROOT")));
});

test("runner bundle contract: configure must not ask for a center project path", () => {
  const files = validWinFiles();
  files.set("configure.cmd", "set /p CENTER_ROOT=Center project root: \r\n");
  const result = checkBundleFiles(files, "win32");
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("中心项目路径")));
});

test("runner bundle contract: configure 不能默认 127.0.0.1/localhost/0.0.0.0", () => {
  for (const url of [
    "http://127.0.0.1:8765",
    "http://localhost:8765",
    "http://0.0.0.0:8765"
  ]) {
    const files = validWinFiles();
    files.set(
      "configure.cmd",
      `${files.get("configure.cmd")}\r\nset "DEFAULT_URL=${url}"\r\n`
    );
    const result = checkBundleFiles(files, "win32");
    assert.equal(result.ok, false, url);
    assert.ok(
      result.errors.some((error) => error.includes("回环")),
      result.errors.join("\n")
    );
  }
});

test("runner bundle contract: setup must set center LLM and pen skip flags", () => {
  const files = validWinFiles();
  files.set("setup.cmd", "node dist\\cli.js doctor --install-deps\r\n");
  const result = checkBundleFiles(files, "win32");
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("AOS_LLM_FROM_CENTER=1")));
  assert.ok(result.errors.some((error) => error.includes("AOS_PEN_SKIP=1")));
});

test("runner bundle contract: project/.env must not be packaged", () => {
  const files = validWinFiles();
  files.set("project/.env", "AOS_LLM_API_KEY=sk-abcdefghijklmnopqrstuvwxyz\n");
  const result = checkBundleFiles(files, "win32");
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("project/.env")));
});

test("runner bundle contract: valid macOS package passes", () => {
  const files = new Map([
    [
      "setup.command",
      [
        "#!/bin/sh",
        "export AOS_LLM_FROM_CENTER=1",
        "export AOS_PEN_SKIP=1",
        "export UV_PYTHON=3.12",
        "node dist/cli.js doctor --install-deps",
        ""
      ].join("\n")
    ],
    [
      "configure.command",
      [
        "printf \"Center URL: \"",
        "read CENTER_URL",
        "printf \"Runner token: \"",
        "read CENTER_TOKEN",
        "CENTER_URL=\"$CENTER_URL\" CENTER_TOKEN=\"$CENTER_TOKEN\" HOST_ID=\"$HOST_ID\" node scripts/runner-write-env.mjs",
        ""
      ].join("\n")
    ],
    ["doctor.command", "#!/bin/sh\nnode dist/cli.js doctor\n"],
    [
      "runner.command",
      [
        "#!/bin/sh",
        "export UV_PYTHON=3.12",
        "if ! grep -Eq '^MOBILE_TESTING_RUNNER_JOB_TOKEN=.+' project/.env; then exit 2; fi",
        "MOBILE_TESTING_HOST_ID=\"$(sed -n 's/^MOBILE_TESTING_HOST_ID=//p' project/.env | tail -1)\"",
        "if [ ! -f artemis/.venv/.aos-deps.json ]; then node dist/cli.js doctor --install-deps || true; fi",
        "node dist/cli.js suite runner",
        ""
      ].join("\n")
    ],
    [
      "project/.env.example",
      [
        "MOBILE_TESTING_RUNNER_CONTROL_URL=http://center.example:8765",
        "MOBILE_TESTING_RUNNER_JOB_TOKEN=",
        "MOBILE_TESTING_HOST_ID=",
        ""
      ].join("\n")
    ],
    [
      "scripts/runner-write-env.mjs",
      [
        "const keys = [",
        '  "MOBILE_TESTING_RUNNER_CONTROL_URL",',
        '  "MOBILE_TESTING_RUNNER_JOB_TOKEN",',
        '  "MOBILE_TESTING_HOST_ID"',
        "];",
        ""
      ].join("\n")
    ],
    ["README.md", "LLM 由中心代理提供；runner 不填 key。\n"]
  ]);
  const result = checkBundleFiles(files, "darwin");
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("runner bundle contract: no direct PostgreSQL prompt", () => {
  const files = validWinFiles();
  files.set(
    "README.md",
    `${files.get("README.md")}\n直连中心 PG：MOBILE_TESTING_DATABASE_URL=postgres://center/db\n`
  );
  const result = checkBundleFiles(files, "win32");
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("PostgreSQL")));
});

test("runner bundle contract: runner must self-check token and first-run deps", () => {
  const files = validWinFiles();
  files.set("runner.cmd", "node dist\\cli.js suite runner\r\n");
  const result = checkBundleFiles(files, "win32");
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes("首次依赖安装")));
  assert.ok(result.errors.some((error) => error.includes("runner token")));
});
