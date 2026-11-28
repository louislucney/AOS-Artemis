import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { encode as encodeJpeg } from "jpeg-js";
import { PNG } from "pngjs";

import { loadProject } from "../dist/config/loader.js";
import { Runtime } from "../dist/runtime.js";

export function createImage(width, height, fill = [255, 255, 255, 255]) {
  const data = Buffer.alloc(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set(fill, index * 4);
  }
  return { width, height, data };
}

export function fillRect(image, x, y, width, height, color) {
  for (let row = y; row < y + height; row += 1) {
    for (let col = x; col < x + width; col += 1) {
      image.data.set(color, (row * image.width + col) * 4);
    }
  }
}

export function toPng(image) {
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data);
  return PNG.sync.write(png);
}

export function toJpeg(image, quality = 85) {
  return Buffer.from(
    encodeJpeg({ data: Buffer.from(image.data), width: image.width, height: image.height }, quality).data
  );
}

export const DEFAULT_FIGMA_NODE_DOCUMENT = {
  id: "0:1",
  type: "FRAME",
  name: "Screen",
  absoluteBoundingBox: { x: 0, y: 0, width: 390, height: 844 },
  fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
  children: [
    {
      id: "1:2",
      type: "RECTANGLE",
      name: "Card",
      absoluteBoundingBox: { x: 40, y: 80, width: 120, height: 60 },
      fills: [{ type: "SOLID", color: { r: 0.118, g: 0.251, b: 0.686, a: 1 } }]
    }
  ]
};

export function stubFigmaFetch(designPng, nodeId, fileKey, options = {}) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    const href = String(url);
    calls.push(href);
    if (href.includes(`/images/${fileKey}`)) {
      const scaleMatch = /[?&]scale=([^&]+)/.exec(href);
      const scale = scaleMatch ? scaleMatch[1] : null;
      if (options.failRenderAtScale && scale === options.failRenderAtScale) {
        return new Response("render unavailable", { status: 500 });
      }
      const renderUrl =
        scale && options.renderByScale ? `https://render.example/test.png?scale=${scale}` : "https://render.example/test.png";
      return new Response(JSON.stringify({ err: null, images: { [nodeId]: renderUrl } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (href.includes(`/files/${fileKey}/nodes`)) {
      if (options.failNodes) return new Response("nodes unavailable", { status: 500 });
      const document = options.document ?? DEFAULT_FIGMA_NODE_DOCUMENT;
      return new Response(JSON.stringify({ nodes: { [nodeId]: { document } } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }
    if (href.startsWith("https://render.example/test.png")) {
      const scaleMatch = /[?&]scale=([^&]+)/.exec(href);
      const scale = scaleMatch ? scaleMatch[1] : null;
      const bytes = (scale && options.renderByScale?.[scale]) ?? designPng;
      return new Response(bytes, { status: 200, headers: { "content-type": "image/png" } });
    }
    throw new Error(`unexpected fetch ${href}`);
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = original;
    }
  };
}

export function stubDevice(proxy, filePath) {
  proxy.callTool = async (name, args) => {
    proxy.calls.push({ name, args });
    if (name === "mobile_get_device_state") {
      return { content: [{ type: "text", text: JSON.stringify({ screenshot_path: filePath }) }] };
    }
    return { content: [{ type: "text", text: "{}" }] };
  };
}

export function stubStepScreenshots(proxy, payload) {
  proxy.callTool = async (name, args) => {
    proxy.calls.push({ name, args });
    if (name === "mobile_inspect_trace") {
      return { content: [{ type: "text", text: JSON.stringify(payload) }] };
    }
    return { content: [{ type: "text", text: "{}" }] };
  };
}

export async function withFigmaToken(fn) {
  const previous = process.env.FIGMA_ACCESS_TOKEN;
  process.env.FIGMA_ACCESS_TOKEN = "test-token";
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env.FIGMA_ACCESS_TOKEN;
    else process.env.FIGMA_ACCESS_TOKEN = previous;
  }
}

export function makeTempDir(prefix = "mobile-testing-mcp-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return fs.realpathSync.native(dir);
}

export function makeTempProject({ config, dotenv = "", configFileName = "aos.config.jsonc" } = {}) {
  const dir = makeTempDir("mobile-testing-mcp-test-");
  if (config !== undefined) {
    const content = typeof config === "string" ? config : JSON.stringify(config, null, 2);
    fs.writeFileSync(path.join(dir, configFileName), content, "utf-8");
  }
  if (dotenv) fs.writeFileSync(path.join(dir, ".env"), dotenv, "utf-8");
  return dir;
}

export function deepMerge(base, patch) {
  if (!patch || typeof patch !== "object") return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      base?.[key] &&
      typeof base[key] === "object"
    ) {
      out[key] = deepMerge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Advanced-layer config (optional in v0.3; used to exercise the config entry source). */
export function baseConfig(overrides = {}) {
  const config = {
    llm: {
      profiles: {
        gemini: { provider: "google", model: "gemini-2.5-flash" },
        deepseek: {
          provider: "custom",
          model: "deepseek-chat",
          baseUrl: "https://api.deepseek.com/v1",
          apiKeyEnv: "DEEPSEEK_API_KEY"
        }
      }
    },
    artemis: { repo: "../artemis", mode: "standalone" }
  };
  return deepMerge(config, overrides);
}

export function deepseekWithOverrides() {
  return baseConfig({
    llm: {
      profiles: {
        deepseek: {
          nodeOverrides: {
            object_detector: { provider: "custom", model: "deepseek-chat" },
            hopper: { provider: "custom", model: "deepseek-chat" }
          }
        }
      }
    }
  });
}

export class SuiteProxy {
  constructor({ statuses = {}, runError = null, running = true } = {}) {
    this.statuses = statuses;
    this.runError = runError;
    this.running = running;
    this.calls = [];
    this.submitted = 0;
  }

  isRunning() {
    return this.running;
  }

  async ensureStarted() {
    this.running = true;
  }

  async listTools() {
    return [];
  }

  async callTool(name, args) {
    this.calls.push({ name, args });
    if (name === "mobile_run_task") {
      if (this.runError) throw new Error(this.runError);
      this.submitted += 1;
      return {
        content: [{ type: "text", text: JSON.stringify({ trace_id: `trace-${this.submitted}` }) }]
      };
    }
    if (name === "mobile_manage_task") {
      const entry = this.statuses[args.trace_id] ?? { status: "running" };
      return {
        content: [{ type: "text", text: JSON.stringify({ trace_id: args.trace_id, ...entry }) }]
      };
    }
    return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
  }

  status() {
    return {
      running: this.running,
      pid: this.running ? 1 : null,
      restarts: 0,
      lastError: null,
      stderrTail: [],
      fingerprint: null
    };
  }

  async markForRestart() {
    this.running = false;
  }

  async dispose() {
    this.running = false;
  }

  disposeSync() {
    this.running = false;
  }
}

export class StubProxy {
  constructor({
    running = false,
    tasks = { active: [], queued: [] },
    diagnoseThrows = false,
    taskStatus = "running",
    childFingerprint = null
  } = {}) {
    this.running = running;
    this.tasks = tasks;
    this.diagnoseThrows = diagnoseThrows;
    this.taskStatus = taskStatus;
    this.childFingerprint = childFingerprint;
    this.restartCalls = 0;
    this.disposeCalls = 0;
    this.calls = [];
  }

  isRunning() {
    return this.running;
  }

  async ensureStarted() {
    this.running = true;
  }

  async listTools() {
    return [
      {
        name: "mobile_diagnose",
        description: "fake",
        inputSchema: { type: "object", properties: {} }
      }
    ];
  }

  async callTool(name, args) {
    this.calls.push({ name, args });
    if (name === "mobile_diagnose") {
      if (this.diagnoseThrows) throw new Error("child unavailable");
      return {
        content: [{ type: "text", text: JSON.stringify({ verdict: "ready", tasks: this.tasks }) }]
      };
    }
    if (name === "mobile_manage_task") {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ status: this.taskStatus, trace_id: args?.trace_id })
          }
        ]
      };
    }
    return { content: [{ type: "text", text: JSON.stringify({ echo: name }) }] };
  }

  status() {
    return {
      running: this.running,
      pid: this.running ? 123 : null,
      restarts: 0,
      lastError: null,
      stderrTail: [],
      fingerprint: this.running ? this.childFingerprint : null
    };
  }

  async markForRestart() {
    this.restartCalls += 1;
    this.running = false;
  }

  async dispose() {
    this.disposeCalls += 1;
    this.running = false;
  }

  disposeSync() {
    this.running = false;
  }
}

export function modelFetcher(models, options = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, auth: init?.headers?.Authorization });
    if (options.throwError) throw new Error(options.throwError);
    const status = options.status ?? 200;
    return {
      ok: status < 400,
      status,
      json: async () =>
        options.payload ?? { object: "list", data: models.map((id) => ({ id })) }
    };
  };
  impl.calls = calls;
  return impl;
}

export const TEST_HOST_IDENTITY = {
  id: "test-host",
  hardwareId: null,
  hostname: "test-machine",
  username: "tester",
  osPlatform: "darwin",
  osVersion: "1.0.0",
  arch: "arm64",
  kind: "mac",
  identitySource: "env"
};

export async function loadTestRuntime(
  dir,
  {
    proxy,
    env = {},
    store,
    baseEnv,
    crashCollector,
    iosCrashCollector,
    iosCrashRetry,
    modelFetcher,
    buildModuleUrl,
    hostIdentity = TEST_HOST_IDENTITY,
    iosAppiumUrl,
    iosWebLlmRedaction,
    appiumDetector = async () => ({
      appium: { found: false, path: null, version: null },
      xcuitest: { installed: false, version: null },
      guidance: []
    })
  } = {}
) {
  const project = loadProject({ cwd: dir, env });
  const runtime = new Runtime(project, {
    proxy,
    store,
    baseEnv: {
      ...process.env,
      AOS_LLM_POOL_FILE: path.join(dir, ".artemis", "ledger", ".test-llm-pool.json"),
      AOS_LLM_USAGE_FILE: path.join(dir, ".artemis", "ledger", ".test-llm-usage.jsonl"),
      ...(baseEnv ?? {})
    },
    crashCollector,
    iosCrashCollector,
    iosCrashRetry,
    modelFetcher,
    buildModuleUrl,
    hostIdentity,
    ...(iosAppiumUrl === undefined ? {} : { iosAppiumUrl }),
    ...(iosWebLlmRedaction === undefined ? {} : { iosWebLlmRedaction }),
    appiumDetector
  });
  await runtime.initialize();
  return { project, runtime };
}

export function parseToolResult(result) {
  return JSON.parse(result.content[0].text);
}

/** 回归/下发测试种子：第 1 份＝目标功能（最旧，用于"窗口外"边界），其余为 filler（屏幕不重叠）。 */
export async function seedCaseSets(
  store,
  rootPath,
  designDirAbs,
  {
    count = 51,
    targetKey = "f-old",
    targetName = "目标功能",
    createdAtBase = new Date(Date.UTC(2026, 0, 1, 0, 0, 0))
  } = {}
) {
  const archiveDir = path.join(designDirAbs, "case-sets");
  fs.mkdirSync(archiveDir, { recursive: true });
  const sets = [];
  for (let index = 1; index <= count; index += 1) {
    const isTarget = index === 1;
    const key = isTarget ? targetKey : `f-bulk-${index}`;
    const name = isTarget ? targetName : `批量功能${index}`;
    const jsonPath = path.join(archiveDir, `s${index}.json`);
    fs.writeFileSync(
      jsonPath,
      JSON.stringify({
        flows: [
          {
            id: `case-${index}`,
            name: `用例 ${index}`,
            screens: [],
            preconditions: [],
            taskDesc: `run case ${index}`,
            steps: ["执行「Go」，应出现「Done」"],
            expectations: [{ kind: "assert" }]
          }
        ]
      }),
      "utf-8"
    );
    const set = await store.recordCaseSet({
      rootPath,
      source: `figma:bundle-${index}`,
      basename: `bundle-${index}`,
      createdAt: new Date(createdAtBase.getTime() + index * 60_000).toISOString(),
      features: [
        {
          key,
          name,
          caseCount: 1,
          screens: isTarget ? ["目标屏"] : [`批量屏-${index}`],
          jsonPath,
          mdPath: jsonPath.replace(/\.json$/, ".md"),
          xlsxPath: jsonPath.replace(/\.json$/, ".xlsx")
        }
      ]
    });
    sets.push(set);
  }
  return { sets, targetJsonPath: sets[0].features[0].jsonPath };
}
