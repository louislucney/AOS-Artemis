import { randomUUID } from "node:crypto";
import path from "node:path";

import { defaultBuildRuntime, type CliRuntimeBundle } from "./cli-runtime.js";
import { classifyIosSerial } from "./device/ios.js";
import { guidedHostGate } from "./figma/host-preflight.js";
import {
  getSessionService,
  readSessionReadiness,
  type CreateSessionInput,
  type SessionReadiness,
  type SessionService
} from "./figma/session-service.js";
import type { SessionControlCommand } from "./figma/session-control.js";
import type { SessionSnapshot } from "./figma/test-session.js";
import { errorMessage, writeFileAtomic } from "./util.js";

export interface SessionCommandIo {
  log: (line: string) => void;
  errorLog: (line: string) => void;
}

export interface SessionCommandDeps {
  /** 注入已构建的 SessionService（测试）；缺省经 buildRuntime + getSessionService 构建。 */
  service?: SessionService;
  buildRuntime?: (projectDir: string | null) => Promise<CliRuntimeBundle>;
  newCommandId?: () => string;
}

interface ParsedFlags {
  positional: string[];
  get: (key: string) => string | null;
  bool: (key: string) => boolean;
  has: (key: string) => boolean;
  keys: () => string[];
}

type SessionAction = "create" | "check" | "run" | "control" | "show" | "export" | "recover";

const SESSION_ACTIONS = new Set<string>([
  "create",
  "check",
  "run",
  "control",
  "show",
  "export",
  "recover"
]);

const ACTION_FLAGS: Record<SessionAction, readonly string[]> = {
  create: ["goal", "tests", "case", "device", "engine", "project", "json"],
  check: ["id", "project", "json"],
  run: [
    "id",
    "strict-soft-assertions",
    "accept-risk",
    "accept-loss",
    "command-id",
    "project",
    "json"
  ],
  control: ["id", "kind", "command-id", "project", "json"],
  show: ["id", "project", "json"],
  export: ["id", "out", "project", "json"],
  recover: ["project", "json"]
};

const BOOLEAN_FLAGS = new Set(["json", "strict-soft-assertions"]);

class SessionUsageError extends Error {}

function parseFlags(argv: string[]): ParsedFlags {
  const positional: string[] = [];
  const flags = new Map<string, string | true>();
  const setFlag = (key: string, value: string | true): void => {
    if (flags.has(key)) usageError(`重复参数 --${key}`);
    flags.set(key, value);
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq >= 0) {
      const key = arg.slice(2, eq);
      const raw = arg.slice(eq + 1);
      if (BOOLEAN_FLAGS.has(key)) {
        if (raw !== "true" && raw !== "false") {
          usageError(`--${key} 只接受 true|false（或裸旗标）`);
        }
        setFlag(key, raw);
        continue;
      }
      if (raw === "") usageError(`--${key} 需要非空值`);
      setFlag(key, raw);
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      setFlag(key, true);
      continue;
    }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      setFlag(key, next);
      index += 1;
    } else {
      setFlag(key, true);
    }
  }
  return {
    positional,
    get: (key) => {
      const value = flags.get(key);
      return typeof value === "string" ? value : null;
    },
    bool: (key) => {
      const value = flags.get(key);
      return value !== undefined && value !== "false";
    },
    has: (key) => flags.has(key),
    keys: () => [...flags.keys()]
  };
}

function usageError(message: string): never {
  throw new SessionUsageError(message);
}

function requireValue(flags: ParsedFlags, name: string): string {
  const value = flags.get(name);
  if (!flags.has(name) || value === null || value.trim() === "") {
    usageError(`--${name} 需要非空值`);
  }
  return value.trim();
}

function optionalValue(flags: ParsedFlags, name: string): string | null {
  if (!flags.has(name)) return null;
  return requireValue(flags, name);
}

function csvList(flags: ParsedFlags, name: string): string[] | undefined {
  if (!flags.has(name)) return undefined;
  const raw = requireValue(flags, name);
  const values = [...new Set(raw.split(",").map((entry) => entry.trim()).filter(Boolean))];
  if (values.length === 0) usageError(`--${name} 需要至少一个 code`);
  return values;
}

function assertKnownFlags(action: SessionAction, flags: ParsedFlags): void {
  const allowed = new Set(ACTION_FLAGS[action]);
  const unknown = flags.keys().filter((key) => !allowed.has(key));
  if (unknown.length > 0) {
    usageError(`未知参数：${unknown.map((key) => `--${key}`).join(", ")}`);
  }
}

export function printSessionUsage(log: (line: string) => void = (line) => console.log(line)): void {
  log(`mobile-testing-mcp session — 本机 Guided Session（P0）

用法:
  mobile-testing-mcp session create (--tests <path> --case <id> | --goal <text>) --device <serial>
                    [--engine auto|native|proxy] [--project <dir>] [--json]
  mobile-testing-mcp session check --id <id> [--project <dir>] [--json]
  mobile-testing-mcp session run --id <id> [--strict-soft-assertions]
                    [--accept-risk insufficient-disk,unavailable]
                    [--accept-loss <codes>] [--command-id <uuid>] [--json]
  mobile-testing-mcp session control --id <id> --kind stop|retry-case --command-id <uuid> [--json]
  mobile-testing-mcp session show --id <id> [--json]
  mobile-testing-mcp session export --id <id> --out <file> [--json]
  mobile-testing-mcp session recover [--project <dir>] [--json]
  mobile-testing-mcp session help

说明:
  P0 仅在本机执行：设备需已授权并连接本机（Android adb / iOS 模拟器或真机）；
  所有命令支持 --project <dir>。--json/--strict-soft-assertions 只接受裸旗标或 =true|false。
  create 用已生成用例（--tests + --case）或测试目标（--goal，需可用 LLM）建立计划；
  创建成功不等于就绪；Goal 计划也不豁免三件套/【真实数据】门禁，创建后先用 check。
  check 仅用于可编辑会话，复核当前计划编译、产物/前置条件与宿主，只检查、不提交任务或物化 attempt；
  不接受风险/损失，需在真正执行时由 run 显式传入接受参数；run 仍独立重检。
  run 启动后等待终态；control 只开放 stop 与 retry-case（retry-case 同样等待本次终态，
  并沿用上次 run 的接受记录；新风险/损失请到面板/工作台或新建会话处理）。
  recover 把其它进程遗留的 running/paused 会话显式收尾为 error/unverified（不自动续跑）。
  不提供交互式编辑、局部重生成、接管、暂停或单步控制；跨机执行走 suite runner。
  软断言默认只产生警告（exit 0）；--strict-soft-assertions 将软失败升级为 exit 1。
  设计能力损失与宿主风险必须显式接受：--accept-loss / --accept-risk。

exit codes: 0 命令成功（check 为本次就绪，不代表执行通过；run 为通过或默认软警告）；
            1 测试失败或严格软门禁；2 检查阻断、待接受风险/损失、用法或执行错误`);
}

function resolveProjectDir(flags: ParsedFlags): string | null {
  const raw = optionalValue(flags, "project");
  return raw === null ? null : path.resolve(raw);
}

interface Invocation {
  action: SessionAction;
  flags: ParsedFlags;
  projectDir: string | null;
}

function parseInvocation(argv: string[]): Invocation | null {
  const flags = parseFlags(argv);
  const action = flags.positional[0];
  if (!action || action === "help" || action === "--help" || action === "-h") {
    return null;
  }
  if (!SESSION_ACTIONS.has(action)) {
    usageError(`未知 session 子命令 "${action}"`);
  }
  if (flags.positional.length > 1) {
    usageError(`多余的位置参数：${flags.positional.slice(1).join(" ")}`);
  }
  const typed = action as SessionAction;
  assertKnownFlags(typed, flags);

  if (typed === "create") {
    requireValue(flags, "device");
    const goal = optionalValue(flags, "goal");
    const tests = optionalValue(flags, "tests");
    const caseId = optionalValue(flags, "case");
    if (goal !== null && (tests !== null || caseId !== null)) {
      usageError("--goal 与 --tests/--case 不能同时使用");
    }
    if (goal === null && tests === null && caseId === null) {
      usageError("create 需要 --goal <text> 或 --tests <path> --case <id>");
    }
    if ((tests === null) !== (caseId === null)) {
      usageError("--tests 与 --case 必须成对使用");
    }
    const engine = optionalValue(flags, "engine");
    if (engine !== null && engine !== "auto" && engine !== "native" && engine !== "proxy") {
      usageError(`非法 --engine "${engine}"（须为 auto|native|proxy）`);
    }
  } else if (typed === "run") {
    requireValue(flags, "id");
    csvList(flags, "accept-risk");
    csvList(flags, "accept-loss");
    optionalValue(flags, "command-id");
  } else if (typed === "control") {
    requireValue(flags, "id");
    const kind = requireValue(flags, "kind");
    if (kind !== "stop" && kind !== "retry-case") {
      usageError(`非法 --kind "${kind}"（须为 stop|retry-case）`);
    }
    requireValue(flags, "command-id");
  } else if (typed === "show" || typed === "check") {
    requireValue(flags, "id");
  } else if (typed === "recover") {
    // 无必需参数
  } else {
    requireValue(flags, "id");
    requireValue(flags, "out");
  }

  return {
    action: typed,
    flags,
    projectDir: resolveProjectDir(flags)
  };
}

function snapshotSummaryLines(snapshot: SessionSnapshot): string[] {
  const lines = [
    `会话 ${snapshot.id}: ${snapshot.status}`,
    `设备: ${snapshot.platform} ${snapshot.deviceSerial} · 计划: ${snapshot.planId}@${String(
      snapshot.planRevision
    )}`
  ];
  if (snapshot.result !== null) {
    const result = snapshot.result;
    const reasons =
      result.gate.reasons.length === 0 ? "" : ` · ${result.gate.reasons.join(",")}`;
    lines.push(
      `结果: ${result.verdict} · 门禁 ${result.gate.result}${reasons} · 硬失败 ${String(
        result.assertionFailures.hard
      )} / 软失败 ${String(result.assertionFailures.soft)}`
    );
  }
  if (snapshot.warnings.length > 0) {
    lines.push("警告:");
    for (const warning of snapshot.warnings.slice(0, 10)) lines.push(`  - ${warning}`);
    if (snapshot.warnings.length > 10) {
      lines.push(`  - 另有 ${String(snapshot.warnings.length - 10)} 条（--json 查看完整列表）`);
    }
  }
  if (snapshot.attempts.length > 0) {
    const latest = snapshot.attempts[snapshot.attempts.length - 1]!;
    lines.push(`最近执行: ${latest.attemptId} · ${latest.status}/${latest.verdict}`);
    if (latest.traceId) lines.push(`证据 trace: ${latest.traceId}`);
  }
  return lines;
}

function readinessSummaryLines(readiness: SessionReadiness | null): string[] {
  if (readiness === null) {
    return ["静态就绪: 当前计划未检查，请运行 session check；历史 ready 状态不代表已就绪。"];
  }
  const lines = [
    `静态就绪: ${readiness.status} · 计划版本: ${String(readiness.planRevision)}`,
    `检查时间: ${readiness.at}`,
    "静态检查范围: 计划编译、三件套/【真实数据】、前置条件；不代表宿主就绪或执行通过。"
  ];
  if (readiness.issues.length > 0) {
    lines.push("静态阻断（需处理后重新检查）:");
    for (const issue of readiness.issues) lines.push(`  - ${issue.code}: ${issue.message}`);
  }
  if (readiness.lossCodes.length > 0) {
    lines.push(
      `待确认设计能力损失: ${readiness.lossCodes.join(",")}`,
      `执行时需在 session run 显式传入 --accept-loss ${readiness.lossCodes.join(",")}`
    );
  }
  return lines;
}

function runExitCode(snapshot: SessionSnapshot): number {
  if (snapshot.status === "error") return 2;
  if (snapshot.status === "running" || snapshot.status === "paused") return 2;
  if (snapshot.status === "cancelled") return 1;
  if (snapshot.status !== "completed") return 2;
  const result = snapshot.result;
  if (result === null) return 2;
  if (result.gate.result === "fail") return 1;
  if (result.verdict === "failed" || result.verdict === "unverified") return 1;
  return 0;
}

function emitSnapshot(
  io: SessionCommandIo,
  action: string,
  snapshot: SessionSnapshot,
  code: number,
  json: boolean
): number {
  const showReadiness = action === "create" || action === "show";
  const readiness = showReadiness ? readSessionReadiness(snapshot) : null;
  if (json) {
    io.log(
      JSON.stringify(
        {
          ok: code === 0,
          action,
          session: snapshot,
          warnings: snapshot.warnings,
          ...(showReadiness ? { readiness } : {})
        },
        null,
        2
      )
    );
  } else {
    for (const line of snapshotSummaryLines(snapshot)) io.log(line);
    if (showReadiness) {
      for (const line of readinessSummaryLines(readiness)) io.log(line);
    }
  }
  return code;
}

function emitControl(
  io: SessionCommandIo,
  receipt: unknown,
  snapshot: SessionSnapshot,
  code: number,
  json: boolean
): number {
  if (json) {
    io.log(
      JSON.stringify(
        { ok: code === 0, action: "control", receipt, session: snapshot },
        null,
        2
      )
    );
  } else {
    for (const line of snapshotSummaryLines(snapshot)) io.log(line);
  }
  return code;
}

const ACCEPTABLE_HOST_RISKS = new Set(["insufficient-disk", "unavailable"]);

function emitCheck(
  io: SessionCommandIo,
  sessionId: string,
  preflight: Awaited<ReturnType<SessionService["preflight"]>>,
  json: boolean
): number {
  const { readiness, checks, devicePresent } = preflight;
  const gate = guidedHostGate(checks, [], { devicePresent });
  const ok = readiness.status === "ready" && readiness.lossCodes.length === 0 && gate.ok;
  if (json) {
    io.log(
      JSON.stringify(
        { ok, action: "check", sessionId, readiness, host: { checks, devicePresent, gate } },
        null,
        2
      )
    );
  } else {
    io.log(`会话 ${sessionId} 启动前就绪检查: ${ok ? "就绪" : "受阻"}`);
    for (const line of readinessSummaryLines(readiness)) io.log(line);
    io.log(`宿主只读检查: ${gate.ok ? "就绪" : "受阻"}（设备与执行环境）`);
    const risks = gate.blocked.filter((issue) => ACCEPTABLE_HOST_RISKS.has(issue.code));
    const hard = gate.blocked.filter((issue) => !ACCEPTABLE_HOST_RISKS.has(issue.code));
    if (hard.length > 0) {
      io.log("宿主硬阻断（不能通过 --accept-risk 绕过）:");
      for (const issue of hard) io.log(`  - ${issue.code}: ${issue.message}`);
    }
    if (risks.length > 0) {
      io.log("宿主风险（尚未接受）:");
      for (const issue of risks) io.log(`  - ${issue.code}: ${issue.message}`);
      const codes = [...new Set(risks.map((issue) => issue.code))];
      io.log(`执行时需在 session run 显式传入 --accept-risk ${codes.join(",")}`);
    }
    for (const check of checks) {
      if (check.ok && check.reason === null) io.log(`  - ${check.message}`);
    }
    io.log("本次仅检查，未执行测试、未提交任务、未物化 attempt；run 启动仍独立重检。");
  }
  return ok ? 0 : 2;
}

interface FailureHintContext {
  action: SessionAction;
  controlKind: string | null;
}

function retryCaseContext(context: FailureHintContext): boolean {
  return context.action === "control" && context.controlKind === "retry-case";
}

function failureHint(message: string, context: FailureHintContext): string | null {
  const base = message.split(":")[0]?.trim() ?? "";
  const rest = message.slice(message.indexOf(":") + 1).trim();
  const retryCase = retryCaseContext(context);
  switch (base) {
    case "accepted-loss-required":
      if (retryCase) {
        return `重跑沿用上次 run 的接受记录；本次出现未接受的设计能力损失（${rest}）。CLI control 不接受接受参数；请到面板/工作台处理，或新建会话并显式接受。`;
      }
      return `需要显式接受设计能力损失：--accept-loss ${rest}`;
    case "host-preflight-blocked": {
      const codes = rest.split(",").map((code) => code.trim()).filter(Boolean);
      const acceptable = codes.filter((code) => ACCEPTABLE_HOST_RISKS.has(code));
      const hard = codes.filter((code) => !ACCEPTABLE_HOST_RISKS.has(code));
      if (retryCase) {
        const detail =
          acceptable.length === 0
            ? `宿主硬失败：${codes.join(",")}`
            : `未接受的宿主风险：${acceptable.join(",")}${
                hard.length === 0 ? "" : `；其余硬阻断：${hard.join(",")}`
              }`;
        return `重跑沿用上次 run 的接受记录；本次出现${detail}。CLI control 不接受接受参数；请到面板/工作台处理，或新建会话。`;
      }
      if (acceptable.length === 0) {
        return `宿主门禁硬失败：${codes.join(",")}（不能通过 --accept-risk 绕过）`;
      }
      return `需要显式接受宿主风险：--accept-risk ${acceptable.join(",")}${
        hard.length === 0 ? "" : `；其余硬阻断：${hard.join(",")}`
      }`;
    }
    case "session-not-running":
      return "会话当前未运行，stop 只在 running 时可用。";
    case "precondition-unmet":
      return `前置未满足（${rest}）；本 CLI 不提供人工确认，请在面板/工作台处理后再运行。`;
    case "session-running":
      if (context.action === "check") {
        return "check 只用于启动前的可编辑会话；会话正在运行，请用 session show 查看。";
      }
      return "会话已在运行，run 只等待本进程启动的任务；跨进程请用 session show 查看，或用 session control --kind stop 停止。";
    case "session-terminal":
      if (context.action === "check") {
        return "check 只用于启动前的可编辑会话；会话已终态，请用 session show 查看结果。";
      }
      return "会话已终态；如需重跑请用 session control --kind retry-case --command-id <uuid>。";
    case "session-not-terminal":
      return "会话尚未终态，retry-case 只在终态后可用。";
    case "unsupported-control":
      return "本版本只支持 stop 与 retry-case。";
    case "session-not-found":
      return "未知会话；请确认 --project 与创建会话时一致。";
    case "session-case-not-found":
      return "用例不存在；请检查 --tests/--case。";
    case "plan-generation-unavailable":
      return "计划生成需要可用 LLM；请先配置 active LLM，或改用 --tests + --case。";
    case "artifact-gate":
      return `Guided Session 不豁免三件套/【真实数据】门禁：${rest}。请用 --tests + --case 指向已生成用例，或重新运行 figma_generate_tests。`;
    default:
      return null;
  }
}

function readCreateInput(flags: ParsedFlags, rootDir: string): CreateSessionInput {
  const device = requireValue(flags, "device");
  const goal = optionalValue(flags, "goal");
  const tests = optionalValue(flags, "tests");
  const caseId = optionalValue(flags, "case");
  const engine = optionalValue(flags, "engine");
  const testsPath =
    tests === null ? null : path.isAbsolute(tests) ? tests : path.resolve(rootDir, tests);
  return {
    platform: classifyIosSerial(device) === null ? "android" : "ios",
    deviceSerial: device,
    ...(engine === null ? {} : { engine: engine as "auto" | "native" | "proxy" }),
    ...(goal === null ? {} : { goal }),
    ...(testsPath === null ? {} : { testsPath }),
    ...(caseId === null ? {} : { caseId })
  };
}

async function runAction(
  invocation: Invocation,
  service: SessionService,
  io: SessionCommandIo,
  deps: SessionCommandDeps,
  rootDir: string
): Promise<number> {
  const { action, flags } = invocation;
  const json = flags.bool("json");

  if (action === "create") {
    const snapshot = await service.createSession(readCreateInput(flags, rootDir));
    const code = emitSnapshot(io, "create", snapshot, 0, json);
    if (!json) {
      const steps = snapshot.plan?.steps.length ?? 0;
      io.log(`计划步骤: ${String(steps)}`);
      io.log("会话已创建；创建成功不代表就绪。");
      const projectSuffix =
        invocation.projectDir === null
          ? ""
          : ` --project ${JSON.stringify(invocation.projectDir)}`;
      io.log(`下一步: mobile-testing-mcp session check --id ${snapshot.id}${projectSuffix}`);
    }
    return code;
  }

  if (action === "check") {
    const id = requireValue(flags, "id");
    return emitCheck(io, id, await service.preflight(id), json);
  }

  if (action === "run") {
    const id = requireValue(flags, "id");
    const acceptedWarnings = csvList(flags, "accept-risk");
    const acceptedLossCodes = csvList(flags, "accept-loss");
    const strictSoftAssertions = flags.has("strict-soft-assertions")
      ? flags.bool("strict-soft-assertions")
      : undefined;
    const commandId =
      optionalValue(flags, "command-id") ?? (deps.newCommandId ?? (() => randomUUID()))();
    await service.start(id, {
      commandId,
      ...(acceptedWarnings === undefined ? {} : { acceptedWarnings }),
      ...(acceptedLossCodes === undefined ? {} : { acceptedLossCodes }),
      ...(strictSoftAssertions === undefined ? {} : { strictSoftAssertions })
    });
    const snapshot = await service.wait(id);
    const code = runExitCode(snapshot);
    emitSnapshot(io, "run", snapshot, code, json);
    if (code === 2 && (snapshot.status === "running" || snapshot.status === "paused")) {
      io.errorLog(
        "run 只等待本进程启动的任务；会话仍由其它进程持有，请用 session show 查看或 session control --kind stop 停止。"
      );
    }
    return code;
  }

  if (action === "control") {
    const id = requireValue(flags, "id");
    const kind = requireValue(flags, "kind") as SessionControlCommand["kind"];
    const commandId = requireValue(flags, "command-id");
    const command: SessionControlCommand =
      kind === "stop" ? { kind: "stop" } : { kind: "retry-case" };
    const receipt = await service.control(id, { commandId, command });
    if (kind === "stop") {
      const snapshot = await service.readSnapshot(id);
      if (!json) {
        io.log(`已受理停止：${receipt.receiptId}`);
      }
      return emitControl(io, receipt, snapshot, 0, json);
    }
    const snapshot = await service.wait(id);
    const code = runExitCode(snapshot);
    emitControl(io, receipt, snapshot, code, json);
    return code;
  }

  if (action === "show") {
    const snapshot = await service.readSnapshot(requireValue(flags, "id"));
    return emitSnapshot(io, "show", snapshot, 0, json);
  }

  if (action === "recover") {
    const recovered = await service.recoverInterrupted();
    const ids = recovered.map((session) => session.id);
    if (json) {
      io.log(JSON.stringify({ ok: true, action: "recover", recovered: ids }, null, 2));
    } else {
      io.log(
        ids.length === 0
          ? "没有需要恢复的中断会话"
          : `已恢复 ${String(ids.length)} 个中断会话：${ids.join(", ")}`
      );
    }
    return 0;
  }

  const id = requireValue(flags, "id");
  const out = path.resolve(requireValue(flags, "out"));
  const exported = await service.export(id);
  writeFileAtomic(out, `${JSON.stringify(exported, null, 2)}\n`);
  if (json) {
    io.log(
      JSON.stringify(
        {
          ok: true,
          action: "export",
          session: exported.session,
          schemaVersion: exported.schemaVersion,
          out
        },
        null,
        2
      )
    );
  } else {
    io.log(`已导出会话 ${id}: ${out}`);
  }
  return 0;
}

export async function runSessionCommand(
  argv: string[],
  io: SessionCommandIo,
  deps: SessionCommandDeps = {}
): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    printSessionUsage(io.log);
    return 0;
  }
  let invocation: Invocation | null;
  try {
    invocation = parseInvocation(argv);
  } catch (error) {
    if (error instanceof SessionUsageError) {
      io.errorLog(error.message);
      printSessionUsage(io.errorLog);
      return 2;
    }
    throw error;
  }
  if (invocation === null) {
    printSessionUsage(io.log);
    return argv[0] === "help" ? 0 : 2;
  }

  let bundle: CliRuntimeBundle | null = null;
  try {
    let service = deps.service ?? null;
    if (service === null) {
      bundle = await (deps.buildRuntime ?? defaultBuildRuntime)(invocation.projectDir);
      service = getSessionService(bundle.runtime);
    }
    const rootDir = bundle?.runtime.project.rootDir ?? invocation.projectDir ?? process.cwd();
    return await runAction(invocation, service, io, deps, rootDir);
  } catch (error) {
    const message = errorMessage(error);
    io.errorLog(`会话命令失败：${message}`);
    const hint = failureHint(message, {
      action: invocation.action,
      controlKind: invocation.action === "control" ? invocation.flags.get("kind") : null
    });
    if (hint !== null) io.errorLog(hint);
    return 2;
  } finally {
    if (bundle !== null) {
      try {
        await bundle.dispose();
      } catch (error) {
        io.errorLog(`会话运行时释放失败：${errorMessage(error)}`);
      }
    }
  }
}
