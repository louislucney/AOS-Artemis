import path from "node:path";

import type { ExecutionCapabilities } from "../figma/session-control.js";
import type { SessionTriage, SessionTriageLink } from "../figma/session-result.js";
import type { SessionExport, SessionLive, SessionLiveStep } from "../figma/session-service.js";
import { isRegenerablePlanStep } from "../figma/test-plan-generator.js";
import type {
  SessionAttempt,
  SessionEvent,
  SessionStatus,
  SessionStepResult,
  SessionStepStatus,
  SessionVerdict
} from "../figma/test-session.js";
import type { PlanStep, TestPlan } from "../figma/test-plan.js";
import { escapeHtml } from "../util.js";
import { cBadge, cCard, cEmpty, cStat, cTable } from "./components.js";
import { confidenceLabel, failureDomainLabel } from "./vocab.js";
import {
  renderConsoleShell,
  type ConsoleCapabilities,
  type ConsoleShellInput
} from "./shell.js";
import {
  sessionShortcutAction,
  sessionShortcutHints,
  type SessionShortcutCapabilities
} from "./session-shortcuts.js";

export interface SessionListRow {
  id: string;
  status: string;
  platform: string;
  deviceSerial: string;
  planRevision: number;
  attemptCount: number;
  updatedAt?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  result?: { verdict: string } | null;
}

export interface SessionListPageData {
  rootPath?: string;
  rootLabel?: string;
  hostId?: string | null;
  sessions: SessionListRow[];
  total: number;
  truncated: boolean;
  capabilities?: ConsoleCapabilities;
  storeHealth?: ConsoleShellInput["storeHealth"];
}

export interface SessionWorkbenchData {
  rootPath?: string;
  rootLabel?: string;
  hostId?: string | null;
  detail: SessionExport;
  capabilities?: ConsoleCapabilities;
  storeHealth?: ConsoleShellInput["storeHealth"];
  now?: Date;
}

const EDITABLE_STATUSES = new Set<SessionStatus>(["planning", "ready", "needs-input"]);
const STARTABLE_STATUSES = new Set<SessionStatus>(["ready", "needs-input"]);
const TERMINAL_STATUSES = new Set<SessionStatus>(["completed", "cancelled", "error"]);

const SESSION_STATUS_LABELS: Record<string, string> = {
  planning: "规划中",
  ready: "就绪",
  "needs-input": "待补充",
  running: "执行中",
  paused: "已暂停",
  completed: "已完成",
  cancelled: "已取消",
  error: "错误"
};

const SESSION_VERDICT_LABELS: Record<SessionVerdict, string> = {
  passed: "通过",
  "passed-with-warnings": "通过（有警告）",
  failed: "失败",
  unverified: "未验证"
};

const STEP_STATUS_LABELS: Record<SessionStepStatus, string> = {
  passed: "通过",
  failed: "失败",
  skipped: "跳过",
  warning: "警告",
  unverified: "未验证"
};

function sessionStatusLabel(status: string): string {
  return SESSION_STATUS_LABELS[status] ?? status;
}

function sessionVerdictLabel(verdict: string): string {
  return SESSION_VERDICT_LABELS[verdict as SessionVerdict] ?? verdict;
}

function statusTone(status: string): "success" | "warning" | "error" | "accent" | "neutral" {
  if (status === "completed") return "success";
  if (status === "running" || status === "planning") return "accent";
  if (status === "needs-input" || status === "paused") return "warning";
  if (status === "error" || status === "cancelled") return "error";
  return "neutral";
}

function sessionStopLabel(stop: string): string {
  const labels: Record<string, string> = {
    "case-boundary": "完成后停止",
    "current-case": "停止当前用例",
    step: "停止当前步骤",
    none: "不支持停止"
  };
  return labels[stop] ?? stop;
}

function observationLabel(observation: string): string {
  const labels: Record<string, string> = { step: "逐步", case: "按用例（事后步骤）", offline: "离线" };
  return labels[observation] ?? observation;
}

function stepControlLabel(control: string): string {
  const labels: Record<string, string> = {
    full: "完整",
    partial: "部分",
    case: "按用例",
    none: "不支持"
  };
  return labels[control] ?? control;
}

function yesNo(value: boolean): string {
  return value ? "支持" : "不支持";
}

function resumeFromLabel(value: string): string {
  const labels: Record<string, string> = {
    "current-step": "当前步骤",
    "next-step": "下一步",
    "case-start": "用例开头",
    none: "无"
  };
  return labels[value] ?? value;
}

type StepDisplayStatus = SessionStepStatus | "running";

function stepStatusLabel(status: StepDisplayStatus | null): string {
  if (status === "running") return "进行中";
  return status === null ? "未执行" : STEP_STATUS_LABELS[status] ?? status;
}

function stepStatusTone(
  status: StepDisplayStatus | null
): "success" | "warning" | "error" | "neutral" | "accent" {
  if (status === "passed") return "success";
  if (status === "failed") return "error";
  if (status === "warning" || status === "unverified") return "warning";
  if (status === "running") return "accent";
  return "neutral";
}

function stepText(step: PlanStep): string {
  switch (step.kind) {
    case "launch":
      return `启动 ${step.app}（${step.reset}）`;
    case "action":
      return step.action.instruction;
    case "assert":
      return `断言 ${JSON.stringify(step.expectation)}（${step.severity}）`;
    case "wait":
      return `等待${step.condition.timeoutMs === undefined ? "" : ` ${String(step.condition.timeoutMs)}ms`}`;
    case "manual":
      return step.instruction;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function latestAttempt(detail: SessionExport): SessionAttempt | null {
  return detail.attempts.length === 0 ? null : detail.attempts[detail.attempts.length - 1]!;
}

function liveFor(detail: SessionExport): SessionLive | null {
  return detail.session.status === "running" ? (detail.live ?? null) : null;
}

function liveStepFor(
  live: SessionLive | null,
  step: PlanStep,
  position: number
): SessionLiveStep | null {
  if (live === null) return null;
  return (
    live.steps.find((entry) => entry.planIndex === position) ??
    live.steps.find((entry) => entry.stepId === step.id) ??
    null
  );
}

/** 轨迹内证据是 trace 相对路径（session-steps/...），面板产物路由只服务 .artemis。 */
function traceArtifactPath(filePath: string, traceId: string | null): string {
  if (traceId === null || traceId.trim() === "") return filePath;
  if (filePath.startsWith(".artemis/") || filePath.startsWith(".artemis\\")) return filePath;
  if (path.isAbsolute(filePath) || /^[a-z][a-z0-9+.-]*:/i.test(filePath)) return filePath;
  return path.posix.join(".artemis", "traces", traceId, filePath);
}

function evidenceArtifactHref(
  rootPath: string,
  filePath: string,
  traceId: string | null,
  hostId: string | null
): string | null {
  const resolved = traceArtifactPath(filePath, traceId);
  if (
    (traceId === null || traceId.trim() === "") &&
    resolved === filePath &&
    !resolved.startsWith(".artemis/") &&
    !resolved.startsWith(".artemis\\")
  ) {
    return null;
  }
  return artifactHref(rootPath, resolved, hostId);
}

function attemptStepFor(
  attempt: SessionAttempt | null,
  step: PlanStep,
  position: number
): SessionStepResult | null {
  if (attempt === null) return null;
  const byId = attempt.steps.find((entry) => entry.stepId === step.id);
  if (byId !== undefined) return byId;
  return attempt.steps.find((entry) => entry.index === position + 1) ?? null;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "耗时未采集";
  if (ms < 1000) return `${String(Math.round(ms))}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

interface StepTiming {
  start?: string;
  finish?: string;
}

function timingByStep(detail: SessionExport, attempt: SessionAttempt | null): Map<string, StepTiming> {
  const timings = new Map<string, StepTiming>();
  if (attempt === null) return timings;
  for (const event of detail.events) {
    if (event.attemptId !== attempt.attemptId) continue;
    if (event.type !== "step.start" && event.type !== "step.finish") continue;
    const payload = asRecord(event.payload);
    if (payload === null) continue;
    const index = typeof payload.stepIndex === "number" ? payload.stepIndex : null;
    const stepId = asText(payload.stepId);
    const key = stepId ?? (index === null ? null : `#${String(index)}`);
    if (key === null) continue;
    const current = timings.get(key) ?? {};
    if (event.type === "step.start") current.start = event.at;
    else current.finish = event.at;
    timings.set(key, current);
  }
  return timings;
}

interface StepEventEvidence {
  status?: SessionStepStatus;
  screenshotPath?: string;
  axPath?: string;
  axSummary?: string;
}

function mapStepStatus(value: unknown): SessionStepStatus | null {
  return value === "passed" || value === "failed" || value === "skipped" || value === "warning" || value === "unverified"
    ? value
    : null;
}

function stepEventEvidence(
  detail: SessionExport,
  attempt: SessionAttempt | null
): Map<string, StepEventEvidence> {
  const evidence = new Map<string, StepEventEvidence>();
  if (attempt === null) return evidence;
  for (const event of detail.events) {
    if (event.attemptId !== attempt.attemptId) continue;
    if (event.type !== "step.start" && event.type !== "step.finish" && event.type !== "step.observed") {
      continue;
    }
    const payload = asRecord(event.payload);
    if (payload === null) continue;
    const index = typeof payload.stepIndex === "number" ? payload.stepIndex : null;
    const stepId = asText(payload.stepId);
    const key = stepId ?? (index === null ? null : `#${String(index)}`);
    if (key === null) continue;
    const current = evidence.get(key) ?? {};
    const status = mapStepStatus(payload.status);
    const screenshotPath = asText(payload.screenshotPath);
    const axPath = asText(payload.axPath);
    const axSummary = asText(payload.axSummary);
    evidence.set(key, {
      ...(status === null ? current.status === undefined ? {} : { status: current.status } : { status }),
      ...(screenshotPath === null
        ? current.screenshotPath === undefined
          ? {}
          : { screenshotPath: current.screenshotPath }
        : { screenshotPath }),
      ...(axPath === null
        ? current.axPath === undefined
          ? {}
          : { axPath: current.axPath }
        : { axPath }),
      ...(axSummary === null
        ? current.axSummary === undefined
          ? {}
          : { axSummary: current.axSummary }
        : { axSummary })
    });
  }
  return evidence;
}

function stepDuration(
  timing: StepTiming | undefined,
  attempt: SessionAttempt | null,
  detail: SessionExport,
  now: Date
): string {
  if (timing?.start === undefined) {
    return "耗时未采集";
  }
  const startMs = Date.parse(timing.start);
  if (!Number.isFinite(startMs)) return "耗时未采集";
  if (timing.finish === undefined) {
    if (detail.session.status === "running" && attempt !== null) {
      return `进行中 ${formatDuration(now.getTime() - startMs)}`;
    }
    return "耗时未采集";
  }
  return formatDuration(Date.parse(timing.finish) - startMs);
}

interface EvidenceIndex {
  screenshots: Map<string, SessionTriageLink>;
  ax: Map<string, SessionTriageLink>;
}

function evidenceKey(link: SessionTriageLink): string | null {
  if (link.stepId !== undefined) return link.stepId;
  if (link.index !== undefined) return `#${String(link.index)}`;
  return null;
}

/** 证据/轨迹索引按现有生产者的 1 基约定；只按显式 stepId 或精确 index 匹配，绝不探测相邻索引。 */
function indexedEntry<T>(
  map: ReadonlyMap<string, T>,
  step: PlanStep,
  position: number
): T | undefined {
  return map.get(step.id) ?? map.get(`#${String(position + 1)}`);
}

function buildEvidenceIndex(triage: SessionTriage | null): EvidenceIndex {
  const screenshots = new Map<string, SessionTriageLink>();
  const ax = new Map<string, SessionTriageLink>();
  for (const link of triage?.evidence ?? []) {
    const key = evidenceKey(link);
    if (key === null) continue;
    if (link.kind === "screenshot" && !screenshots.has(key)) screenshots.set(key, link);
    if (link.kind === "ax" && !ax.has(key)) ax.set(key, link);
  }
  return { screenshots, ax };
}

function linkForStep(index: EvidenceIndex, step: PlanStep, position: number): {
  screenshot?: SessionTriageLink;
  ax?: SessionTriageLink;
} {
  const screenshot = indexedEntry(index.screenshots, step, position);
  const ax = indexedEntry(index.ax, step, position);
  return {
    ...(screenshot === undefined ? {} : { screenshot }),
    ...(ax === undefined ? {} : { ax })
  };
}

function artifactHref(
  rootPath: string,
  filePath: string,
  hostId: string | null
): string | null {
  if (rootPath === "" || filePath === "") return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(filePath)) return null;
  const rel = filePath.startsWith(rootPath)
    ? path.relative(rootPath, filePath)
    : filePath;
  if (
    rel === "" ||
    path.isAbsolute(rel) ||
    rel.startsWith("..") ||
    rel.includes("\u0000") ||
    rel.split(/[\\/]+/).some((segment) => segment === "..")
  ) {
    return null;
  }
  const host = hostId === null ? "" : `&host=${encodeURIComponent(hostId)}`;
  return `/panel/artifact?project=${encodeURIComponent(rootPath)}&path=${encodeURIComponent(rel)}${host}`;
}

function evidenceLabel(kind: string): string {
  const labels: Record<string, string> = {
    trace: "轨迹",
    screenshot: "截图",
    ax: "AX",
    log: "日志",
    crash: "崩溃"
  };
  return labels[kind] ?? kind;
}

function missingEvidence(
  kind: "screenshot" | "ax" | "trace" | "session",
  label: string
): string {
  return `<span data-evidence-missing="${kind}">${escapeHtml(label)}：尚未采集</span>`;
}

function stepBadge(status: StepDisplayStatus | null): string {
  const tone = stepStatusTone(status);
  const toneClass = tone === "neutral" ? "" : ` c-badge-${tone}`;
  const state = status ?? "pending";
  return `<span class="c-badge${toneClass}" data-step-badge data-step-status="${escapeHtml(
    state
  )}">${escapeHtml(stepStatusLabel(status))}</span>`;
}

function renderEvidence(
  links: readonly SessionTriageLink[],
  rootPath: string,
  hostId: string | null,
  traceId: string | null
): string {
  if (links.length === 0) {
    return `<p class="empty" data-evidence-missing="session">尚无证据：${missingEvidence(
      "screenshot",
      "截图"
    )} · ${missingEvidence("ax", "AX")} · ${missingEvidence("trace", "轨迹")}</p>`;
  }
  const present = new Set(links.map((link) => link.kind));
  const missing = [
    present.has("screenshot") ? "" : missingEvidence("screenshot", "截图"),
    present.has("ax") ? "" : missingEvidence("ax", "AX"),
    present.has("trace") ? "" : missingEvidence("trace", "轨迹")
  ].filter((part) => part !== "");
  return `<ul>${links
    .map((link) => {
      const label = `${escapeHtml(evidenceLabel(link.kind))} · ${escapeHtml(link.label)}`;
      if (link.path === undefined || link.path === "") return `<li>${label}</li>`;
      const href =
        link.kind === "trace"
          ? null
          : evidenceArtifactHref(rootPath, link.path, traceId, hostId);
      return `<li>${label} · ${
        href === null
          ? `<code>${escapeHtml(link.path)}</code>`
          : `<a href="${escapeHtml(href)}"><code>${escapeHtml(link.path)}</code></a>`
      }</li>`;
    })
    .join("")}</ul>${missing.length === 0 ? "" : `<p class="muted">${missing.join(" · ")}</p>`}`;
}

function preconditionView(detail: SessionExport): {
  status: string;
  at: string;
  issues: unknown;
} | null {
  for (let index = detail.events.length - 1; index >= 0; index -= 1) {
    const event = detail.events[index]!;
    if (event.type !== "precondition.evaluated") continue;
    const payload = asRecord(event.payload);
    if (payload === null) continue;
    return {
      status: asText(payload.status) ?? "unknown",
      at: event.at,
      issues: payload.issues ?? null
    };
  }
  return null;
}

const ACCEPTABLE_HOST_RISKS = new Set(["insufficient-disk", "unavailable"]);

interface HostRiskView {
  code: string;
  message: string;
  waivable: boolean;
}

function readinessBlockReason(detail: SessionExport): string | null {
  const readiness = detail.readiness;
  if (detail.plan === null) return "计划缺失：先补全计划再重新检查。";
  if (readiness == null) return "尚未进行计划、产物与前置条件检查，请重新检查。";
  if (
    readiness.planRevision !== detail.plan.revision ||
    readiness.planRevision !== detail.session.planRevision
  ) {
    return "计划版本已变化，静态检查结果已过期，请重新检查。";
  }
  if (readiness.status !== "ready" || readiness.issues.length > 0) {
    return "静态检查未通过：请处理阻断原因后重新检查。";
  }
  return null;
}

function hostRisks(detail: SessionExport): HostRiskView[] {
  const checks = detail.preflight?.checks ?? [];
  const risks = checks
    .filter((check) => !check.ok || check.reason !== null)
    .map((check) => ({
      code: check.reason ?? "host-check-failed",
      message: check.message,
      waivable: check.reason !== null && ACCEPTABLE_HOST_RISKS.has(check.reason)
    }));
  if (detail.preflight?.devicePresent === false) {
    risks.push({ code: "device-missing", message: "没有可用设备，不能开始执行。", waivable: false });
  } else if (detail.preflight != null && detail.preflight.devicePresent === null) {
    risks.push({ code: "device-unknown", message: "设备状态尚未确认，请重新检查。", waivable: false });
  }
  return risks;
}

function riskCheckbox(code: string, message: string): string {
  return `<label class="c-form-check"><input type="checkbox" name="acceptedWarning" value="${escapeHtml(
    code
  )}"> 接受宿主风险 <code>${escapeHtml(code)}</code> · ${escapeHtml(message)}</label>`;
}

function writesEnabled(capabilities: ConsoleCapabilities | undefined): boolean {
  if (capabilities === undefined) return true;
  if (capabilities.actions === false || capabilities.role === "viewer") return false;
  if (capabilities.scopes?.sessions === false) return false;
  return true;
}

function hostQuery(hostId: string | null): string {
  return hostId === null ? "" : `&host=${encodeURIComponent(hostId)}`;
}

function jsLiteral(value: unknown): string {
  return JSON.stringify(value ?? null).replace(/</g, "\\u003c");
}

function pageShell(
  data: {
    rootPath?: string;
    rootLabel?: string;
    hostId?: string | null;
    capabilities?: ConsoleCapabilities;
    storeHealth?: ConsoleShellInput["storeHealth"];
  },
  title: string,
  body: string
): string {
  const rootPath = data.rootPath ?? "";
  const rootLabel = data.rootLabel ?? (rootPath === "" ? "当前项目" : path.basename(rootPath));
  return renderConsoleShell({
    title,
    active: "sessions",
    body,
    meta: `项目 <code>${escapeHtml(rootLabel)}</code>`,
    ...(rootPath === "" ? {} : { project: rootPath }),
    projectHostId: data.hostId ?? null,
    capabilities: data.capabilities,
    storeHealth: data.storeHealth
  });
}

function renderSessionCreateForm(
  data: SessionListPageData,
  actionsEnabled: boolean
): string {
  if (!actionsEnabled) {
    return cCard({
      title: "新建会话",
      body: '<p class="muted">只读角色不能创建会话。</p>'
    });
  }
  const rootPath = data.rootPath ?? "";
  const hostId = data.hostId ?? null;
  return cCard({
    title: "新建会话",
    subtitle: "测试目标仅生成规划草稿，不能直接执行；真实运行需使用已生成用例（tests.json + caseId），并通过三件套与【真实数据】门禁。",
    body: [
      `<form class="c-form" data-session-create data-root="${escapeHtml(rootPath)}" data-host="${escapeHtml(hostId ?? "")}">`,
      '<label>测试目标 <input type="text" name="goal" placeholder="例如：登录后查看订单（需 active LLM）"></label>',
      '<p class="muted">与测试目标二选一：使用已生成用例进行真实运行，不要同时填写。</p>',
      '<label>tests.json（项目 .artemis 内） <input type="text" name="testsPath" placeholder=".artemis/design/tests.json"></label>',
      '<label>用例 ID <input type="text" name="caseId" placeholder="例如 TC_000001"></label>',
      '<label>设备 serial <input type="text" name="deviceSerial" required placeholder="emulator-5554 / 模拟器 UDID"></label>',
      '<label>平台 <select name="platform"><option value="android">Android</option><option value="ios">iOS</option></select></label>',
      '<label>引擎 <select name="engine"><option value="auto">auto</option><option value="proxy">proxy</option><option value="native">native</option></select></label>',
      '<p class="c-form-actions"><button class="c-button c-button-primary" type="submit">创建会话</button> <span id="session-create-status" role="status" class="muted"></span></p>',
      "</form>",
      `<p class="muted">创建后可逐项编辑 Plan、查看启动前就绪检查；仅规划草稿不能直接执行。<button class="c-button" type="button" data-session-recover>恢复中断会话</button> <span id="session-recover-status" role="status" class="muted"></span></p>`,
      `<script>(function(){var form=document.querySelector("[data-session-create]");var statusEl=document.getElementById("session-create-status");function say(el,message,ok){if(!el)return;el.textContent=message;el.className=ok===true?"ok":ok===false?"err":"muted";}function post(body){body.project=form.getAttribute("data-root")||"";var host=form.getAttribute("data-host")||"";if(host)body.host=host;return fetch("/panel/api/sessions",{method:"POST",headers:{"Content-Type":"application/json","X-AOS-Console":"1"},body:JSON.stringify(body)}).then(function(r){return r.json().then(function(j){return {ok:r.ok,j:j};}).catch(function(){return {ok:r.ok,j:{}};});});}if(form){form.addEventListener("submit",function(e){e.preventDefault();var goal=(form.querySelector('[name="goal"]').value||"").trim();var testsPath=(form.querySelector('[name="testsPath"]').value||"").trim();var caseId=(form.querySelector('[name="caseId"]').value||"").trim();var deviceSerial=(form.querySelector('[name="deviceSerial"]').value||"").trim();var platform=form.querySelector('[name="platform"]').value;var engine=form.querySelector('[name="engine"]').value;if(goal!==""&&(testsPath!==""||caseId!=="")){say(statusEl,"测试目标与 tests.json / 用例 ID 不能同时填写，请二选一",false);return;}if(goal===""&&(testsPath===""||caseId==="")){say(statusEl,"请填写测试目标，或同时填写 tests.json 与用例 ID",false);return;}if((testsPath==="")!==(caseId==="")){say(statusEl,"tests.json 与用例 ID 必须成对填写",false);return;}if(deviceSerial===""){say(statusEl,"请填写设备 serial",false);return;}var body={action:"create",platform:platform,deviceSerial:deviceSerial,engine:engine};if(goal!=="")body.goal=goal;else{body.testsPath=testsPath;body.caseId=caseId;}var button=form.querySelector('button[type="submit"]');if(button)button.disabled=true;post(body).then(function(res){if(!res.ok||res.j.ok===false){if(button)button.disabled=false;say(statusEl,(res.j&&res.j.error)||("HTTP "+res.status),false);return;}var id=res.j.session&&res.j.session.id;if(!id){if(button)button.disabled=false;say(statusEl,"创建成功但响应缺少会话 ID",false);return;}var url="/panel?project="+encodeURIComponent(form.getAttribute("data-root")||"")+"&section=session&id="+encodeURIComponent(id);var host=form.getAttribute("data-host")||"";if(host)url+="&host="+encodeURIComponent(host);location.href=url;}).catch(function(err){if(button)button.disabled=false;say(statusEl,"请求失败："+(err&&err.message?err.message:err),false);});});}var recover=document.querySelector("[data-session-recover]");if(recover){recover.addEventListener("click",function(){recover.disabled=true;var body={action:"recover"};body.project=form?form.getAttribute("data-root")||"":"";var host=form?form.getAttribute("data-host")||"":"";if(host)body.host=host;fetch("/panel/api/sessions",{method:"POST",headers:{"Content-Type":"application/json","X-AOS-Console":"1"},body:JSON.stringify(body)}).then(function(r){return r.json();}).then(function(j){if(j&&j.ok===false){recover.disabled=false;say(document.getElementById("session-recover-status"),j.error||"恢复失败",false);return;}var ids=Array.isArray(j.recovered)?j.recovered:[];say(document.getElementById("session-recover-status"),ids.length===0?"没有需要恢复的中断会话":"已恢复 "+ids.length+" 个会话",true);if(ids.length>0)location.reload();}).catch(function(err){recover.disabled=false;say(document.getElementById("session-recover-status"),"请求失败："+(err&&err.message?err.message:err),false);});});}})();</script>`
    ].join("\n")
  });
}

export function renderSessionListPage(data: SessionListPageData): string {
  const rootPath = data.rootPath ?? "";
  const hostId = data.hostId ?? null;
  const host = hostQuery(hostId);
  const base = `/panel?project=${encodeURIComponent(rootPath)}${host}`;
  const total = data.total ?? data.sessions.length;
  const truncated = data.truncated ?? false;
  const running = data.sessions.filter((session) => session.status === "running").length;
  const needsInput = data.sessions.filter((session) => session.status === "needs-input").length;
  const failed = data.sessions.filter((session) => session.result?.verdict === "failed").length;
  const rows = data.sessions.map((session) => [
    `<a href="${escapeHtml(`${base}&section=session&id=${encodeURIComponent(session.id)}`)}"><code>${escapeHtml(session.id)}</code></a>`,
    cBadge({ label: sessionStatusLabel(session.status), tone: statusTone(session.status) }),
    escapeHtml(`${session.platform} / ${session.deviceSerial}`),
    escapeHtml(`r${String(session.planRevision)}`),
    escapeHtml(String(session.attemptCount)),
    session.result === null || session.result === undefined
      ? '<span class="muted">—</span>'
      : escapeHtml(sessionVerdictLabel(session.result.verdict)),
    escapeHtml(session.updatedAt ?? session.finishedAt ?? session.startedAt ?? "—")
  ]);
  const truncationNote = truncated
    ? `<p class="muted">仅显示最近 ${String(
        data.sessions.length
      )} 个会话（共 ${String(total)} 个）；完整审计请用会话快照/服务接口。</p>`
    : "";
  const actionsEnabled = writesEnabled(data.capabilities);
  return pageShell(
    data,
    "引导会话",
    [
      "<header>",
      "<h1>引导会话</h1>",
      `<p class="muted">项目 <code>${escapeHtml(data.rootLabel ?? (rootPath === "" ? "当前项目" : path.basename(rootPath)))}</code> · 共 ${String(total)} 个会话。</p>`,
      truncationNote,
      "</header>",
      `<div class="cards">`,
      cStat({ label: "会话", value: String(total) }),
      cStat({ label: "执行中", value: String(running) }),
      cStat({ label: "待补充", value: String(needsInput) }),
      cStat({ label: "失败结论", value: String(failed) }),
      "</div>",
      renderSessionCreateForm(data, actionsEnabled),
      cCard({
        title: "会话列表",
        subtitle: "先计划、可编辑、时间线、可干预；点会话进入 Guided Run 工作台。",
        body:
          data.sessions.length === 0
            ? cEmpty({
                title: "暂无引导会话",
                body: "用上方「新建会话」表单从已生成用例或测试目标创建。"
              })
            : cTable({
                columns: ["会话", "状态", "平台 / 设备", "计划", "尝试", "结论", "最近更新"],
                rows,
                caption: "引导会话列表",
                empty: "暂无引导会话"
              })
      }),
      cCard({
        title: "说明",
        body:
          '<p>Guided Run 的计划可以结构化编辑、重生成，并在执行中查看步骤时间线与确定性 Triage。' +
          "面板不会伪造实时设备画面；代理执行明确标注「事后步骤」。</p>"
      })
    ].join("\n")
  );
}

export function renderSessionWorkbench(data: SessionWorkbenchData): string;
export function renderSessionWorkbench(detail: SessionExport): string;
export function renderSessionWorkbench(input: SessionWorkbenchData | SessionExport): string {
  const data: SessionWorkbenchData =
    "detail" in input ? input : { detail: input };
  const detail = data.detail;
  const session = detail.session;
  const capabilities = detail.capabilities;
  const rootPath = data.rootPath ?? "";
  const hostId = data.hostId ?? null;
  const rootLabel = data.rootLabel ?? (rootPath === "" ? "当前项目" : path.basename(rootPath));
  const now = data.now ?? new Date();
  const warnings = Array.isArray(detail.warnings) ? detail.warnings : [];
  const lossCodes = sessionLossCodes(warnings, detail.readiness?.lossCodes);
  const triage = detail.triage ?? null;
  const attempt = latestAttempt(detail);
  const live = liveFor(detail);
  const precondition = preconditionView(detail);
  const actionsEnabled = writesEnabled(data.capabilities);
  const editable = actionsEnabled && EDITABLE_STATUSES.has(session.status) && detail.plan !== null;
  const previousAttemptEvidence =
    live !== null && attempt !== null
      ? `<p class="muted" data-evidence-previous-attempt="${escapeHtml(attempt.attemptId)}">当前重试运行中；最近证据与 Triage 属于已完成 ${escapeHtml(
          attempt.attemptId
        )}（trace ${escapeHtml(attempt.traceId ?? "未记录")}），链接按该 attempt 的 trace 打开；当前实时步骤证据见时间线。</p>`
      : "";
  const shortcutCapabilities: SessionShortcutCapabilities = {
    pause: capabilities.pause,
    resume: capabilities.resume,
    retryStep: capabilities.retryStep,
    retryCase: capabilities.retryCase
  };
  const hints = sessionShortcutHints(shortcutCapabilities, session.status);
  const timeline = renderTimeline(data, detail, attempt, live, now);
  const planCard = editable
    ? renderPlanEditor(detail.plan!, session, rootPath, hostId)
    : renderPlanReadOnly(detail.plan, session.status);
  const controlCard = renderControlCard(
    detail,
    attempt,
    live,
    triage,
    lossCodes,
    warnings,
    actionsEnabled
  );
  const preconditionCard = renderPreconditionCard(data, precondition, actionsEnabled, editable);
  const evidence = renderEvidence(
    triage?.evidence ?? [],
    rootPath,
    hostId,
    attempt?.traceId ?? null
  );
  const triageBody =
    triage === null
      ? '<p class="empty">暂无 Triage</p>'
      : `${previousAttemptEvidence}${renderTriage(triage)}`;
  const attemptsBody = renderAttempts(detail.attempts);
  const eventsBody = renderEvents(detail.events);
  const capabilityRows: string[][] = [
    ["观察方式", observationLabel(capabilities.observation)],
    ["步骤控制", stepControlLabel(capabilities.stepControl)],
    ["暂停能力", yesNo(capabilities.pause)],
    ["继续能力", yesNo(capabilities.resume)],
    ["停止方式", sessionStopLabel(capabilities.stop)],
    ["重试步骤", yesNo(capabilities.retryStep)],
    ["重试用例", yesNo(capabilities.retryCase)],
    ["人工接管", yesNo(capabilities.takeover)],
    ["续跑起点", resumeFromLabel(capabilities.resumeFrom)]
  ];
  const currentPosition = currentStepPosition(detail, attempt, live);
  const shortcutHelp =
    hints.length === 0
      ? '<p class="muted">当前引擎未提供暂停 / 重试步骤快捷键；干预请使用页面按钮。</p>'
      : `<ul>${hints
          .map(
            (hint) =>
              `<li><span class="c-kbd">${escapeHtml(hint.key)}</span> ${escapeHtml(hint.label)}</li>`
          )
          .join("")}</ul>`;
  return pageShell(
    data,
    `引导会话 ${session.id}`,
    [
      "<header>",
      `<h1>引导会话 <code>${escapeHtml(session.id)}</code></h1>`,
      `<p><a href="${escapeHtml(`/panel?project=${encodeURIComponent(rootPath)}&section=sessions${hostQuery(hostId)}`)}">← 返回会话列表</a></p>`,
      `<p class="muted">${escapeHtml(sessionStatusLabel(session.status))} · ${escapeHtml(session.platform)} / ${escapeHtml(session.deviceSerial)} · 计划 <code>${escapeHtml(session.planId)}</code> r${String(session.planRevision)} · 项目 ${escapeHtml(rootLabel)}</p>`,
      "</header>",
      '<div class="cards" aria-label="会话概况">',
      `<div class="card"><div class="k">状态</div><div class="v" data-session-stat="status">${escapeHtml(sessionStatusLabel(session.status))}</div></div>`,
      `<div class="card"><div class="k">停止方式</div><div class="v">${escapeHtml(sessionStopLabel(capabilities.stop))}</div></div>`,
      `<div class="card"><div class="k">观察方式</div><div class="v">${escapeHtml(observationLabel(capabilities.observation))}</div></div>`,
      `<div class="card"><div class="k">尝试</div><div class="v" data-session-stat="attempts">${String(detail.attempts.length)}</div></div>`,
      "</div>",
      `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:16px;align-items:start">`,
      cCard({
        title: "设备与最近证据",
        body: [
          `<p><strong>${escapeHtml(session.platform)}</strong> · 设备 <code>${escapeHtml(session.deviceSerial)}</code></p>`,
          `<p class="muted">观察：${escapeHtml(observationLabel(capabilities.observation))} · 接管：${escapeHtml(yesNo(capabilities.takeover))}</p>`,
          '<p class="muted">面板不伪造实时设备画面；证据只来自执行采集。</p>',
          capabilities.observation === "case"
            ? '<p><strong>代理执行：</strong>步骤、截图与 AX 均为事后采集，不是实时事件。</p>'
            : "",
          previousAttemptEvidence,
          `<h2 class="c-card-title">最近证据</h2>`,
          evidence
        ].join("\n")
      }),
      cCard({
        title: "步骤时间线",
        subtitle:
          capabilities.observation === "case"
            ? "代理执行只显示用例状态；步骤证据在运行结束后采集（事后步骤）。"
            : "时间线聚焦时可用键盘干预；证据缺失会在对应步骤显式标注。",
        body: [
          `<p class="muted" id="session-live-note" role="status">${
            session.status === "running"
              ? "执行中：轮询 /panel.json 只更新状态与时间线（表单聚焦或页面隐藏时暂停）。"
              : "会话未运行：不启用自动轮询。"
          }</p>`,
          `<p class="muted"><span id="session-live-updated"></span></p>`,
          session.status === "running"
            ? `<p class="muted" id="session-live-end" hidden>会话已结束，<a href="">刷新查看完整结果</a></p>`
            : "",
          timeline,
          `<p class="muted">点击时间线后按 <span class="c-kbd">?</span> 查看总帮助；${
            hints.length === 0
              ? "当前能力没有会话级快捷键。"
              : hints.map((hint) => `${escapeHtml(hint.key)} ${escapeHtml(hint.label)}`).join("；")
          }</p>`
        ].join("\n")
      }),
      cCard({
        title: "Triage（确定性）",
        body: triageBody
      }),
      "</div>",
      controlCard,
      cCard({
        title: "执行能力",
        subtitle: "按钮只按能力显示；不会为 P0 伪造暂停、继续或 step 级重试。",
        body: cTable({
          columns: ["能力", "值"],
          rowsText: capabilityRows,
          caption: "执行能力"
        })
      }),
      preconditionCard,
      planCard,
      cCard({ title: "损失与警告", body: sessionLossText(warnings, lossCodes) }),
      cCard({
        title: "尝试",
        body:
          detail.attempts.length === 0
            ? '<p class="empty">尚未执行</p>'
            : attemptsBody
      }),
      cCard({
        title: "事件",
        subtitle: "最近 50 条；payload 不在面板回显。",
        body: eventsBody
      }),
      `<details class="c-details" id="session-shortcuts-help">`,
      "<summary>会话快捷键帮助</summary>",
      shortcutHelp,
      '<p class="muted">时间线聚焦时才生效；输入框、textarea、contenteditable、按钮原生 Space 与设备接管场景不拦截。按 <span class="c-kbd">?</span> 打开全局快捷键面板。</p>',
      "</details>",
      renderActionScript(data, detail, attempt, currentPosition, rootPath, hostId)
    ].join("\n")
  );
}

function renderTimeline(
  data: SessionWorkbenchData,
  detail: SessionExport,
  attempt: SessionAttempt | null,
  live: SessionLive | null,
  now: Date
): string {
  const capabilities = detail.capabilities;
  const rootPath = data.rootPath ?? "";
  const hostId = data.hostId ?? null;
  if (capabilities.observation === "case") {
    return renderCaseTimeline(detail, attempt, live, capabilities);
  }
  const plan = detail.plan;
  if (plan === null || plan.steps.length === 0) {
    return '<p class="empty">暂无计划步骤</p>';
  }
  const timings = live === null ? timingByStep(detail, attempt) : new Map<string, StepTiming>();
  const evidence = buildEvidenceIndex(detail.triage ?? null);
  const eventEvidence = live === null ? stepEventEvidence(detail, attempt) : new Map<string, StepEventEvidence>();
  const attemptTraceId = attempt?.traceId ?? null;
  const liveTraceId = live?.traceId ?? null;
  const current = currentStepPosition(detail, attempt, live);
  const items = plan.steps.map((step, position) => {
    const result = live === null ? attemptStepFor(attempt, step, position) : null;
    const active = liveStepFor(live, step, position);
    const observed = indexedEntry(eventEvidence, step, position);
    const status: StepDisplayStatus | null =
      active !== null
        ? (active.status ?? (active.phase === "start" ? "running" : null))
        : (result?.status ?? observed?.status ?? null);
    const timing = indexedEntry(timings, step, position);
    const links: { screenshot?: SessionTriageLink; ax?: SessionTriageLink } =
      live === null ? linkForStep(evidence, step, position) : {};
    const screenshotPath =
      active?.screenshotPath ?? links.screenshot?.path ?? observed?.screenshotPath;
    const screenshotHref =
      screenshotPath === undefined
        ? null
        : evidenceArtifactHref(
            rootPath,
            screenshotPath,
            active !== null ? liveTraceId : attemptTraceId,
            hostId
          );
    const screenshot =
      screenshotPath === undefined
        ? active !== null && active.phase === "start"
          ? '<span data-evidence-pending="screenshot">截图：进行中</span>'
          : missingEvidence("screenshot", "截图")
        : `截图：${
            screenshotHref === null
              ? `<code>${escapeHtml(path.basename(screenshotPath))}</code>`
              : `<a href="${escapeHtml(screenshotHref)}"><code>${escapeHtml(path.basename(screenshotPath))}</code></a>`
          }`;
    const axPath = active?.axPath ?? links.ax?.path ?? observed?.axPath;
    const axHref =
      axPath === undefined
        ? null
        : evidenceArtifactHref(
            rootPath,
            axPath,
            active !== null ? liveTraceId : attemptTraceId,
            hostId
          );
    const axLabel =
      active?.axSummary !== undefined
        ? `AX：${active.axSummary}`
        : links.ax?.label ??
          (observed?.axSummary === undefined ? undefined : `AX：${observed.axSummary}`);
    const ax =
      axPath === undefined
        ? axLabel === undefined
          ? missingEvidence("ax", "AX")
          : `AX：${escapeHtml(axLabel.replace(/^AX：/, ""))}`
        : `AX：${
            axHref === null
              ? `<code>${escapeHtml(path.basename(axPath))}</code>`
              : `<a href="${escapeHtml(axHref)}"><code>${escapeHtml(path.basename(axPath))}</code></a>`
          }`;
    const duration =
      active !== null
        ? active.durationMs === undefined
          ? active.phase === "start"
            ? `进行中 ${formatDuration(now.getTime() - Date.parse(active.at))}`
            : "耗时未采集"
          : formatDuration(active.durationMs)
        : stepDuration(timing, attempt, detail, now);
    return [
      `<li data-timeline-step data-step-id="${escapeHtml(step.id)}" data-step-index="${String(position)}" data-step-status="${escapeHtml(status ?? "pending")}">`,
      `<p>${stepBadge(status)} `,
      `<strong>Step ${String(position + 1)}</strong> <code>${escapeHtml(step.id)}</code>`,
      `<strong data-step-current${current === position ? "" : " hidden"}>当前步骤</strong> `,
      `<span class="muted">${escapeHtml(step.kind)} · <span data-step-duration>${escapeHtml(duration)}</span></span></p>`,
      `<p>${escapeHtml(stepText(step))}</p>`,
      `<p class="muted">${screenshot} · ${ax}</p>`,
      "</li>"
    ].join("");
  });
  return `<ol id="session-timeline" tabindex="0" aria-label="步骤时间线，按 R 或 Space 使用已支持快捷键">${items.join("")}</ol>`;
}

function renderCaseTimeline(
  detail: SessionExport,
  attempt: SessionAttempt | null,
  live: SessionLive | null,
  capabilities: ExecutionCapabilities
): string {
  const activeAttemptId = live?.attemptId ?? attempt?.attemptId ?? null;
  const events = detail.events.filter((event) => {
    if (event.type !== "case.start" && event.type !== "case.finish") return false;
    return activeAttemptId === null || event.attemptId === activeAttemptId;
  });
  const items = events.map((event) => {
    const payload = asRecord(event.payload);
    const caseId = asText(payload?.caseId) ?? "—";
    const status = asText(payload?.status);
    const index = typeof payload?.index === "number" ? payload.index : null;
    const total = typeof payload?.total === "number" ? payload.total : null;
    const progress =
      index === null || total === null ? "" : `（${String(index + 1)}/${String(total)}）`;
    return `<li data-case-event="${event.type}"><p>${cBadge({
      label: event.type === "case.start" ? "开始" : status === null ? "完成" : status,
      tone: event.type === "case.start" ? "accent" : status === "failed" ? "error" : "success"
    })} <strong>用例 <code>${escapeHtml(caseId)}</code></strong>${escapeHtml(progress)} <span class="muted">${escapeHtml(event.at)}</span></p></li>`;
  });
  const evidence = detail.triage?.evidence ?? [];
  const present = new Set(evidence.map((link) => link.kind));
  const trace = evidence.find((link) => link.kind === "trace") ?? undefined;
  const missing = [
    present.has("screenshot") ? "" : missingEvidence("screenshot", "截图"),
    present.has("ax") ? "" : missingEvidence("ax", "AX"),
    trace === undefined ? missingEvidence("trace", "轨迹") : ""
  ].filter((part) => part !== "");
  const note =
    capabilities.observation === "case"
      ? `<p class="muted">事后步骤：代理执行不提供实时步骤事件；运行结束后用轨迹查看步骤与截图。</p>`
      : "";
  return [
    `<div id="session-timeline" tabindex="0" aria-label="用例时间线">${note}`,
    items.length === 0 ? '<p class="empty">尚无用例事件</p>' : `<ol>${items.join("")}</ol>`,
    missing.length === 0 ? "" : `<p class="muted" data-case-evidence-missing>${missing.join(" · ")}</p>`,
    trace === undefined
      ? ""
      : `<p class="muted">执行轨迹：<code>${escapeHtml(trace.path ?? trace.label)}</code></p>`,
    "</div>"
  ].join("");
}

function currentStepPosition(
  detail: SessionExport,
  attempt: SessionAttempt | null,
  live: SessionLive | null = liveFor(detail)
): number {
  if (detail.session.status !== "running" || detail.plan === null) return -1;
  if (live !== null && live.currentIndex !== null) return live.currentIndex;
  if (live !== null) return 0;
  if (attempt === null) return 0;
  const executedIds = new Set(attempt.steps.map((step) => step.stepId));
  const executedIndexes = new Set(attempt.steps.map((step) => step.index));
  for (let position = 0; position < detail.plan.steps.length; position += 1) {
    const step = detail.plan.steps[position]!;
    if (!executedIds.has(step.id) && !executedIndexes.has(position + 1)) return position;
  }
  return detail.plan.steps.length - 1;
}

function renderPlanReadOnly(plan: TestPlan | null, status: string): string {
  if (plan === null) return cCard({ title: "计划", body: '<p class="empty">暂无计划</p>' });
  const note =
    status === "running"
      ? "执行中不可编辑计划；结束后可重跑该用例或新建会话调整。"
      : status === "paused"
        ? "P0 暂停中不可编辑计划。"
        : TERMINAL_STATUSES.has(status as SessionStatus)
          ? "会话已结束，计划只读。"
          : "计划只读。";
  return cCard({
    title: `计划 r${String(plan.revision)}`,
    subtitle: plan.source.taskDesc ?? plan.source.intent,
    body: [
      `<p class="muted">${escapeHtml(note)}</p>`,
      cTable({
        columns: ["步骤", "类型", "内容", "依赖"],
        rowsText: plan.steps.map((step) => [
          step.id,
          step.kind,
          stepText(step),
          (step.dependsOn ?? []).join(", ") || "—"
        ]),
        caption: "计划步骤"
      })
    ].join("\n")
  });
}

function editorRow(step: PlanStep, position: number): string {
  const text = step.kind === "action" ? step.action.instruction : step.kind === "manual" ? step.instruction : "";
  const json = JSON.stringify(step, null, 2);
  const textField =
    step.kind === "action" || step.kind === "manual"
      ? `<label>指令 / 内容 <textarea data-step-text rows="2">${escapeHtml(text)}</textarea></label>`
      : "";
  const regen = isRegenerablePlanStep(step)
    ? '<p class="c-form-actions"><label>单步重生成指令 <input type="text" data-step-regen placeholder="改写该步骤的指令"></label> <button class="c-button" type="button" data-step-regenerate>重生成该步骤</button></p>'
    : '<p class="muted">该步骤类型不支持单步重生成（仅 action/manual）。</p>';
  return [
    `<li data-plan-step data-step-id="${escapeHtml(step.id)}" data-step-kind="${escapeHtml(step.kind)}">`,
    '<div class="c-form-actions">',
    `<strong data-step-position>Step ${String(position + 1)}</strong> `,
    `<code>${escapeHtml(step.id)}</code> <span class="muted">${escapeHtml(step.kind)}</span>`,
    '<button class="c-button" type="button" data-step-move="up">上移</button>',
    '<button class="c-button" type="button" data-step-move="down">下移</button>',
    '<button class="c-button c-button-danger" type="button" data-step-remove>删除</button>',
    "</div>",
    textField,
    `<details><summary>高级 JSON（${escapeHtml(step.kind)}）</summary><textarea data-step-json rows="5">${escapeHtml(json)}</textarea></details>`,
    regen,
    "</li>"
  ].join("");
}

function renderPlanEditor(
  plan: TestPlan,
  session: SessionExport["session"],
  rootPath: string,
  hostId: string | null
): string {
  const revision = plan.revision;
  const rows = plan.steps.map((step, position) => editorRow(step, position)).join("");
  const template = `<template id="session-new-step-template"><li data-plan-step data-step-id="" data-step-kind="action"><div class="c-form-actions"><strong data-step-position>Step</strong> <code data-step-id-label></code> <span class="muted">action</span><button class="c-button" type="button" data-step-move="up">上移</button><button class="c-button" type="button" data-step-move="down">下移</button><button class="c-button c-button-danger" type="button" data-step-remove>删除</button></div><label>指令 / 内容 <textarea data-step-text rows="2"></textarea></label><details><summary>高级 JSON</summary><textarea data-step-json rows="5"></textarea></details><p class="c-form-actions"><label>单步重生成指令 <input type="text" data-step-regen placeholder="改写该步骤的指令"></label> <button class="c-button" type="button" data-step-regenerate>重生成该步骤</button></p></li></template>`;
  return cCard({
    title: `计划编辑 r${String(revision)}`,
    subtitle: plan.source.taskDesc ?? plan.source.intent,
    body: [
      `<form id="session-plan-form" class="c-form" data-session-plan-editor data-session-update-plan data-root="${escapeHtml(rootPath)}" data-host="${escapeHtml(hostId ?? "")}" data-session-id="${escapeHtml(session.id)}" data-expected-revision="${String(revision)}">`,
      `<input type="hidden" name="expectedRevision" value="${String(revision)}">`,
      '<p class="muted">增删改后保存会提交当前顺序；单步重生成使用该行指令，整体重生成使用下方目标。</p>',
      `<ol id="session-plan-steps">${rows}</ol>`,
      `<p class="c-form-actions"><button class="c-button c-button-primary" type="submit">保存计划（r${String(revision)} → r${String(revision + 1)}）</button> <span id="session-plan-status" role="status" class="muted"></span></p>`,
      "</form>",
      '<div class="c-form">',
      '<p class="c-form-actions"><label>整体重生成目标 <input type="text" data-plan-goal placeholder="可选：新的目标或补充说明"></label> <button class="c-button" type="button" data-session-regenerate-plan-button>整体重生成</button> <span id="session-regenerate-status" role="status" class="muted"></span></p>',
      '<p class="c-form-actions"><label>新步骤类型 <select data-step-add-kind><option value="action">action</option><option value="manual">manual</option><option value="launch">launch</option><option value="assert">assert</option><option value="wait">wait</option></select></label> <label>指令 / 内容 <input type="text" data-step-add-text placeholder="新步骤内容"></label> <button class="c-button" type="button" data-step-add>添加步骤</button></p>',
      "</div>",
      template
    ].join("\n")
  });
}

function renderControlCard(
  detail: SessionExport,
  attempt: SessionAttempt | null,
  live: SessionLive | null,
  triage: SessionTriage | null,
  lossCodes: readonly string[],
  warnings: readonly string[],
  actionsEnabled: boolean
): string {
  const session = detail.session;
  const capabilities = detail.capabilities;
  const revision = detail.plan?.revision ?? session.planRevision;
  const risks = hostRisks(detail);
  const waivableRisks = risks.filter((risk) => risk.waivable);
  const hardRisks = risks.filter((risk) => !risk.waivable);
  const parts: string[] = [];
  if (!actionsEnabled) {
    parts.push(
      '<p class="muted">写操作未启用：独立进程需 <code>AOS_PANEL_ACTIONS=1</code> 且仅 loopback；或使用 HTTP 模式。</p>'
    );
  }
  if (session.status === "running") {
    parts.push(
      `<p role="status">执行中${capabilities.stop === "case-boundary" ? "：停止只表示当前用例完成后不再提交后续用例。" : "。"}</p>`
    );
    if (actionsEnabled) {
      if (capabilities.pause) {
        parts.push(
          '<button class="c-button" type="button" data-session-command="pause">暂停</button>'
        );
      }
      if (session.stopRequested === true) {
        parts.push('<p role="status" class="muted">已请求停止（等待执行机在能力边界确认）。</p>');
      } else if (capabilities.stop !== "none") {
        parts.push(
          `<button class="c-button c-button-danger" type="button" data-session-stop data-session-command="stop">${escapeHtml(sessionStopLabel(capabilities.stop))}</button>`
        );
      }
      if (capabilities.retryStep) {
        const current = currentStepPosition(detail, attempt, live);
        const stepId =
          current >= 0 && detail.plan !== null ? detail.plan.steps[current]?.id : undefined;
        parts.push(
          `<button class="c-button" type="button" data-session-command="retry-step"${
            stepId === undefined ? "" : ` data-step-id="${escapeHtml(stepId)}"`
          }>重试当前步骤</button>`
        );
      }
      if (capabilities.retryCase) {
        parts.push('<p class="muted">会话结束后可重跑该用例（按 R 或结束后出现的按钮）。</p>');
      }
    }
  } else if (TERMINAL_STATUSES.has(session.status)) {
    parts.push(
      `<p class="muted">会话已结束（${escapeHtml(
        session.result === null ? "无结论" : sessionVerdictLabel(session.result.verdict)
      )}）。</p>`
    );
    if (actionsEnabled && capabilities.retryCase) {
      parts.push(
        '<button class="c-button" type="button" data-session-command="retry-case">重跑该用例</button>'
      );
    }
  } else if (session.status === "paused") {
    parts.push('<p class="muted">已暂停。P0 不提供暂停中的计划编辑。</p>');
    if (actionsEnabled && capabilities.resume) {
      parts.push(
        '<button class="c-button" type="button" data-session-command="resume">继续</button>'
      );
    }
  } else if (STARTABLE_STATUSES.has(session.status)) {
    const readiness = detail.readiness;
    const readinessBlock = readinessBlockReason(detail);
    const hostChecked = detail.preflight != null;
    parts.push(
      '<h3>启动前就绪检查</h3>',
      `<p>当前计划 r${String(revision)}。静态检查仅覆盖计划编译、源产物与前置条件；宿主预检单独列示。重新检查不会开始真实执行，开始执行时仍会重新检查。</p>`,
      readiness == null
        ? '<p class="muted">静态检查时点与计划版本：未记录。</p>'
        : `<p class="muted">静态检查时点 ${escapeHtml(readiness.at)} · 计划 r${String(readiness.planRevision)}</p>`,
      readinessBlock === null
        ? '<p>静态检查已通过；仍需满足宿主预检与全部风险、损失确认。</p>'
        : `<p class="muted" data-readiness-blocked>${escapeHtml(readinessBlock)}</p>`
    );
    if (readiness != null && readiness.issues.length > 0) {
      parts.push(`<ul>${readiness.issues
        .map((issue) => `<li><code>${escapeHtml(issue.code)}</code> · ${escapeHtml(issue.message)}</li>`)
        .join("")}</ul>`);
    }
    parts.push(
      hostChecked
        ? `<p class="muted">宿主预检时点 ${escapeHtml(detail.preflight!.at)} · ${risks.length === 0 ? "已检查，未发现宿主风险。" : "发现宿主风险，请处理下列检查项。"}</p>`
        : '<p class="muted" data-host-blocked>尚未进行宿主预检，请重新检查。</p>'
    );
    if (hardRisks.length > 0) {
      parts.push(`<p class="muted" data-host-blocked>宿主硬阻断（不可豁免）：${hardRisks
        .map((risk) => `<code>${escapeHtml(risk.code)}</code> ${escapeHtml(risk.message)}`)
        .join("；")}</p>`);
    }
    if (actionsEnabled) {
      parts.push('<p class="c-form-actions"><button class="c-button" type="button" data-session-preflight>重新检查</button></p>');
      if (detail.plan !== null) {
        parts.push(
          `<fieldset id="session-loss-area"><legend>执行损失${lossCodes.length > 0 ? "（必须逐项勾选后才能开始）" : ""}</legend>${lossCodes
            .map((code) => lossCheckbox(code))
            .join("")}<p class="muted" id="session-loss-note" role="status">${
            readinessBlock !== null
              ? "静态检查尚未通过，执行损失以重新检查结果为准。"
              : lossCodes.length > 0
                ? "需勾选全部损失后才能开始"
                : "本次静态检查未报告执行损失；开始时仍会重新检查。"
          }</p></fieldset>`
        );
        parts.push(
          `<fieldset id="session-risk-area"><legend>宿主风险${waivableRisks.length > 0 ? "（必须逐项勾选后才能开始）" : ""}</legend>${waivableRisks
            .map((risk) => riskCheckbox(risk.code, risk.message))
            .join("")}<p class="muted" id="session-risk-note" role="status">${
            !hostChecked
              ? "宿主风险尚未检查，请重新检查。"
              : hardRisks.length > 0
                ? "存在宿主硬阻断，接受风险不能替代修复。"
                : waivableRisks.length > 0
                  ? "需勾选全部可降级宿主风险后才能开始"
                  : "本次宿主预检无待接受风险；开始时仍会重新检查。"
          }</p></fieldset>`
        );
        parts.push(
          `<p class="c-form-actions"><button class="c-button c-button-primary" type="button" data-session-start${
            readinessBlock !== null || !hostChecked || lossCodes.length > 0 || waivableRisks.length > 0 || hardRisks.length > 0
              ? " disabled"
              : ""
          }>开始执行</button> <span class="muted">将创建真实运行并写入审计，需真实设备与运行环境</span></p>`
        );
      }
    } else {
      if (waivableRisks.length > 0) {
        parts.push(`<ul>${waivableRisks
          .map((risk) => `<li>待接受宿主风险 <code>${escapeHtml(risk.code)}</code> · ${escapeHtml(risk.message)}</li>`)
          .join("")}</ul>`);
      }
      parts.push('<p class="muted">只读角色：不能重新检查、接受风险与执行损失或开始执行。</p>');
    }
  } else if (session.status === "planning") {
    parts.push('<p class="muted">计划仍在规划中，尚不能开始执行。</p>');
  }
  if (capabilities.observation === "case") {
    parts.push('<p class="muted">代理执行：停止/重跑以用例为单位；步骤与证据为事后采集。</p>');
  }
  if (attempt !== null && triage !== null && triage.verdict !== null) {
    parts.push(
      `<p class="muted">最近尝试 <code>${escapeHtml(attempt.attemptId)}</code> · ${escapeHtml(sessionVerdictLabel(triage.verdict))}</p>`
    );
  }
  if (warnings.length > 0) {
    parts.push(`<p class="muted">有 ${String(warnings.length)} 条警告，见「损失与警告」。</p>`);
  }
  parts.push(
    '<p id="session-action-status" role="status" class="muted" aria-live="polite"></p>'
  );
  return cCard({
    title: "执行控制",
    subtitle: "非模态内联操作；普通动作不弹确认框。",
    body: parts.join("\n")
  });
}

function preconditionIssues(issues: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(issues)) return [];
  return issues
    .map((entry) => asRecord(entry))
    .filter((entry): entry is Record<string, unknown> => entry !== null);
}

function renderPreconditionCard(
  data: SessionWorkbenchData,
  precondition: ReturnType<typeof preconditionView>,
  actionsEnabled: boolean,
  editable: boolean
): string {
  const body: string[] = [];
  const issues = precondition === null ? [] : preconditionIssues(precondition.issues);
  if (precondition === null) {
    body.push('<p class="empty">尚未求值</p>');
  } else {
    body.push(
      `<p>状态：<strong>${escapeHtml(precondition.status)}</strong> · 求值时间 ${escapeHtml(precondition.at)}</p>`
    );
    if (precondition.issues !== null) {
      body.push(
        `<pre class="c-pre">${escapeHtml(JSON.stringify(precondition.issues, null, 2))}</pre>`
      );
    }
  }
  const missingSecrets = issues
    .filter((issue) => issue.code === "missing-secret")
    .map((issue) => (typeof issue.alias === "string" ? issue.alias : ""))
    .filter((alias) => alias !== "");
  if (missingSecrets.length > 0) {
    body.push(
      `<p class="muted">缺少账号 secret：<code>${missingSecrets
        .map((alias) => escapeHtml(alias))
        .join("、")}</code>。请在项目 <code>.env</code> 配置对应 secret（或面板密钥入口）后重新求值；这不是人工确认可替代的输入。</p>`
    );
  }
  const manualIssues = issues.filter(
    (issue) => issue.code === "manual-unconfirmed" || issue.code === "manual-stale"
  );
  if (editable && actionsEnabled && manualIssues.length > 0) {
    body.push(
      `<form data-session-resolve-precondition class="c-form" data-root="${escapeHtml(data.rootPath ?? "")}" data-host="${escapeHtml(data.hostId ?? "")}" data-session-id="${escapeHtml(data.detail.session.id)}" data-expected-revision="${String(data.detail.plan?.revision ?? data.detail.session.planRevision)}">`,
      '<label>人工确认说明 <textarea name="instruction" rows="2" placeholder="例如：已验证短信验证码并完成登录"></textarea></label>',
      '<p class="c-form-actions"><button class="c-button" type="button" data-session-resolve-precondition-button>记录人工确认</button> <span id="session-precondition-status" role="status" class="muted"></span></p>',
      "</form>"
    );
  }
  return cCard({ title: "前置条件", body: body.join("\n") });
}

function renderTriage(triage: SessionTriage): string {
  const evidence =
    triage.evidence.length === 0
      ? '<p class="muted">无证据链接</p>'
      : `<ul>${triage.evidence
          .map(
            (link) =>
              `<li>${escapeHtml(evidenceLabel(link.kind))} · ${escapeHtml(link.label)}${
                link.path === undefined ? "" : `（<code>${escapeHtml(link.path)}</code>）`
              }</li>`
          )
          .join("")}</ul>`;
  const nextSteps =
    triage.nextSteps.length === 0
      ? ""
      : `<p>建议：${triage.nextSteps
          .map(
            (step) =>
              `${escapeHtml(step.label)}${step.available ? "" : "（不可用）"}${
                step.reason === undefined ? "" : `：${escapeHtml(step.reason)}`
              }`
          )
          .join("、")}</p>`;
  return [
    `<p>${cBadge({ label: "确定性分类 · 无 AI", tone: "neutral" })} ${
      triage.domain === null
        ? cBadge({ label: "未分类", tone: "neutral" })
        : cBadge({ label: failureDomainLabel(triage.domain), tone: "warning" })
    } ${
      triage.confidence === null
        ? ""
        : cBadge({ label: `置信度 ${confidenceLabel(triage.confidence)}`, tone: "neutral" })
    }</p>`,
    `<p><strong>${escapeHtml(triage.summary)}</strong></p>`,
    `<p>${escapeHtml(triage.reason)}</p>`,
    triage.verdict === null ? "" : `<p class="muted">结论：${escapeHtml(sessionVerdictLabel(triage.verdict))}</p>`,
    triage.assertionFailures.hard + triage.assertionFailures.soft === 0
      ? ""
      : `<p class="muted">断言失败：硬 ${String(triage.assertionFailures.hard)} / 软 ${String(triage.assertionFailures.soft)}</p>`,
    `<h3>证据</h3>`,
    evidence,
    nextSteps,
    triage.notes.length === 0
      ? ""
      : `<h3>说明</h3><ul>${triage.notes.map((note) => `<li>${escapeHtml(note)}</li>`).join("")}</ul>`,
    '<p class="muted">不调用 LLM、不建 Jira、不做 flaky 统计；建议动作需人工执行。</p>'
  ]
    .filter((part) => part !== "")
    .join("\n");
}

function renderAttempts(attempts: readonly SessionAttempt[]): string {
  return cTable({
    columns: ["Attempt", "类型", "状态", "结论", "硬/软", "开始", "结束", "原因"],
    rowsText: attempts.map((attempt) => [
      attempt.attemptId,
      attempt.kind,
      sessionStatusLabel(attempt.status),
      sessionVerdictLabel(attempt.verdict),
      `${String(attempt.assertionFailures.hard)}/${String(attempt.assertionFailures.soft)}`,
      attempt.startedAt,
      attempt.finishedAt,
      attempt.reason ?? "—"
    ]),
    caption: "执行尝试"
  });
}

function renderEvents(events: readonly SessionEvent[]): string {
  if (events.length === 0) return '<p class="empty">暂无事件</p>';
  return cTable({
    columns: ["时间", "类型", "Attempt"],
    rowsText: events
      .slice(-50)
      .reverse()
      .map((event) => [event.at, event.type, event.attemptId ?? "—"]),
    caption: "会话事件"
  });
}

function lossCheckbox(code: string): string {
  return `<label class="c-form-check"><input type="checkbox" name="acceptedLossCode" value="${escapeHtml(
    code
  )}"> 接受损失 <code>${escapeHtml(code)}</code></label>`;
}

function sessionLossText(warnings: readonly string[], lossCodes: readonly string[]): string {
  if (lossCodes.length === 0 && warnings.length === 0) {
    return '<p class="empty">暂无已记录的损失与警告</p>';
  }
  return [
    lossCodes.length === 0
      ? ""
      : `<p>损失代码：${lossCodes.map((code) => `<code>${escapeHtml(code)}</code>`).join("、")}</p>`,
    warnings.length === 0
      ? ""
      : `<ul>${warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join("")}</ul>`
  ]
    .filter((part) => part !== "")
    .join("\n");
}

function sessionLossCodes(warnings: readonly string[], readinessCodes: readonly string[] = []): string[] {
  const codes = new Set<string>(readinessCodes);
  for (const warning of warnings) {
    if (!warning.startsWith("loss:")) continue;
    const raw = warning.slice("loss:".length).split("@")[0]?.trim() ?? "";
    if (raw !== "") codes.add(raw);
  }
  return [...codes];
}

function renderActionScript(
  data: SessionWorkbenchData,
  detail: SessionExport,
  attempt: SessionAttempt | null,
  currentPosition: number,
  rootPath: string,
  hostId: string | null
): string {
  const session = detail.session;
  const revision = detail.plan?.revision ?? session.planRevision;
  const currentStepId =
    currentPosition >= 0 && detail.plan !== null
      ? (detail.plan.steps[currentPosition]?.id ?? "")
      : "";
  const lossCodes = sessionLossCodes(
    Array.isArray(detail.warnings) ? detail.warnings : [],
    detail.readiness?.lossCodes
  );
  const actionsEnabled = writesEnabled(data.capabilities);
  const editablePlan = actionsEnabled && EDITABLE_STATUSES.has(session.status) && detail.plan !== null;
  const canStart = actionsEnabled && STARTABLE_STATUSES.has(session.status) && detail.plan !== null;
  const terminal = TERMINAL_STATUSES.has(session.status);
  const commandAvailable =
    actionsEnabled &&
    ((session.status === "running" &&
      (detail.capabilities.pause ||
        detail.capabilities.stop !== "none" ||
        detail.capabilities.retryStep)) ||
      (session.status === "paused" && detail.capabilities.resume) ||
      (terminal && detail.capabilities.retryCase));
  const precondition = preconditionView(detail);
  const needsResolve =
    session.status === "needs-input" ||
    (precondition !== null && precondition.status !== "ready");
  const config = {
    rootPath,
    hostId,
    sessionId: session.id,
    revision,
    status: session.status,
    currentStepId,
    actionsEnabled,
    takeoverActive: false,
    capabilities: {
      pause: detail.capabilities.pause,
      resume: detail.capabilities.resume,
      retryStep: detail.capabilities.retryStep,
      retryCase: detail.capabilities.retryCase,
      skip: false
    },
    lossCodes,
    readinessBlocked: readinessBlockReason(detail) !== null,
    hostBlocked: detail.preflight == null || hostRisks(detail).some((risk) => !risk.waivable),
    attemptId: attempt?.attemptId ?? null
  };
  const startPrelude = canStart
    ? `var lossInputs=function(){return Array.prototype.slice.call(document.querySelectorAll('input[name="acceptedLossCode"]'));};
var riskInputs=function(){return Array.prototype.slice.call(document.querySelectorAll('input[name="acceptedWarning"]'));};
var acceptableRisk={ "insufficient-disk": true, "unavailable": true };
function showRisks(codes){var area=document.getElementById("session-risk-area");if(!area)return;var previous=riskInputs();var merged=[];var seen={};var checked={};for(var p=0;p<previous.length;p+=1){var previousCode=String(previous[p].value||"").trim();if(previousCode==="")continue;if(!seen[previousCode]){seen[previousCode]=true;merged.push(previousCode);}if(previous[p].checked)checked[previousCode]=true;}for(var c=0;c<codes.length;c+=1){var code=String(codes[c]||"").trim();if(code===""||seen[code])continue;seen[code]=true;merged.push(code);}area.textContent="";var waivable=[];var hard=[];for(var m=0;m<merged.length;m+=1){if(acceptableRisk[merged[m]]===true)waivable.push(merged[m]);else hard.push(merged[m]);}var legend=document.createElement("legend");legend.textContent=waivable.length>0?"宿主风险（必须逐项勾选后才能开始）":"宿主风险";area.appendChild(legend);for(var w=0;w<waivable.length;w+=1){var value=waivable[w];var label=document.createElement("label");label.className="c-form-check";var input=document.createElement("input");input.type="checkbox";input.name="acceptedWarning";input.value=value;input.checked=checked[value]===true;label.appendChild(input);label.appendChild(document.createTextNode(" 接受宿主风险 "));var codeEl=document.createElement("code");codeEl.textContent=value;label.appendChild(codeEl);area.appendChild(label);}if(hard.length>0){var blocked=document.createElement("p");blocked.className="muted";blocked.setAttribute("data-host-blocked","");blocked.textContent="宿主硬阻断（不可豁免）："+hard.join("、");area.appendChild(blocked);}var note=document.createElement("p");note.className="muted";note.id="session-risk-note";note.setAttribute("role","status");area.appendChild(note);syncLosses();}
function showLosses(codes){var area=document.getElementById("session-loss-area");if(!area)return;var previous=lossInputs();var merged=[];var seen={};var checked={};for(var p=0;p<previous.length;p+=1){var previousCode=String(previous[p].value||"").trim();if(previousCode==="")continue;if(!seen[previousCode]){seen[previousCode]=true;merged.push(previousCode);}if(previous[p].checked)checked[previousCode]=true;}for(var c=0;c<codes.length;c+=1){var code=String(codes[c]||"").trim();if(code===""||seen[code])continue;seen[code]=true;merged.push(code);}area.textContent="";var legend=document.createElement("legend");legend.textContent="执行损失（必须逐项勾选后才能开始）";area.appendChild(legend);for(var m=0;m<merged.length;m+=1){var value=merged[m];var label=document.createElement("label");label.className="c-form-check";var input=document.createElement("input");input.type="checkbox";input.name="acceptedLossCode";input.value=value;input.checked=checked[value]===true;label.appendChild(input);label.appendChild(document.createTextNode(" 接受损失 "));var codeEl=document.createElement("code");codeEl.textContent=value;label.appendChild(codeEl);area.appendChild(label);}var note=document.createElement("p");note.className="muted";note.id="session-loss-note";note.setAttribute("role","status");area.appendChild(note);syncLosses();}
function readinessBlocked(){return config.readinessBlocked||!!document.querySelector("[data-readiness-blocked]");}
function hostBlocked(){return config.hostBlocked||!!document.querySelector("[data-host-blocked]");}
function syncLosses(){var start=document.querySelector("[data-session-start]");if(!start)return;var boxes=lossInputs();var risks=riskInputs();var missingLoss=0;var missingRisk=0;for(var i=0;i<boxes.length;i+=1){if(!boxes[i].checked)missingLoss+=1;}for(var r=0;r<risks.length;r+=1){if(!risks[r].checked)missingRisk+=1;}start.disabled=missingLoss>0||missingRisk>0||readinessBlocked()||hostBlocked();var note=document.getElementById("session-loss-note");if(note)note.textContent=readinessBlocked()?"静态检查尚未通过，执行损失以重新检查结果为准。":boxes.length===0?"本次静态检查未报告执行损失；开始时仍会重新检查。":missingLoss>0?"需勾选全部损失后才能开始":"已接受全部损失；仍需满足全部启动条件。";var riskNote=document.getElementById("session-risk-note");if(riskNote)riskNote.textContent=hostBlocked()?"宿主预检尚未完成或存在硬阻断，请处理后重新检查。":risks.length===0?"本次宿主预检无待接受风险；开始时仍会重新检查。":missingRisk>0?"需勾选全部可降级宿主风险后才能开始":"已接受全部可降级宿主风险；仍需满足全部启动条件。";}
function startSession(button){if(readinessBlocked()){syncLosses();say(actionStatus,"静态就绪检查未通过或已过期，请处理后重新检查",false);return;}if(hostBlocked()){syncLosses();say(actionStatus,"宿主预检尚未完成或存在硬阻断，请处理后重新检查",false);return;}var boxes=lossInputs();var accepted=[];for(var i=0;i<boxes.length;i+=1){if(boxes[i].checked)accepted.push(boxes[i].value);}if(boxes.length>0&&accepted.length!==boxes.length){say(actionStatus,"请先勾选全部损失",false);return;}var risks=riskInputs();var warnings=[];for(var r=0;r<risks.length;r+=1){if(risks[r].checked)warnings.push(risks[r].value);}if(risks.length>0&&warnings.length!==risks.length){say(actionStatus,"请先勾选全部可降级宿主风险",false);return;}button.disabled=true;var startBody={action:"start",commandId:commandId("start"),expectedPlanRevision:config.revision};if(accepted.length>0)startBody.acceptedLossCodes=accepted;if(warnings.length>0)startBody.acceptedWarnings=warnings;post(startBody).then(function(res){if(!res.ok||res.j.ok===false){var j=res.j||{};if(j.code==="accepted_loss_required"){var codes=Array.isArray(j.lossCodes)?j.lossCodes:[];if(codes.length===0&&typeof j.error==="string"&&j.error.indexOf(":")>=0){codes=j.error.slice(j.error.indexOf(":")+1).split(",");}codes=codes.map(function(code){return String(code).trim();}).filter(function(code){return code!=="";});if(codes.length>0){showLosses(codes);button.disabled=true;say(actionStatus,"开始前需接受执行损失；已列出，请逐项勾选后重试",false);return;}}if(j.code==="host_preflight_blocked"){var riskCodes=[];if(typeof j.error==="string"&&j.error.indexOf(":")>=0){riskCodes=j.error.slice(j.error.indexOf(":")+1).split(",").map(function(code){return String(code).trim();}).filter(function(code){return code!=="";});}if(riskCodes.length>0){showRisks(riskCodes);button.disabled=true;say(actionStatus,"开始前需接受可降级宿主风险或修复硬阻断；已列出，请处理后重试",false);return;}}syncLosses();say(actionStatus,failureMessage(res),false);return;}if(window.aosFlash)window.aosFlash("已开始执行 · 已写入审计");location.reload();}).catch(function(err){syncLosses();say(actionStatus,"请求失败："+(err&&err.message?err.message:err),false);});}
document.addEventListener("change",function(e){if(e.target&&(e.target.name==="acceptedLossCode"||e.target.name==="acceptedWarning"))syncLosses();});
syncLosses();
`
    : "";
  const preflightBranch = actionsEnabled && STARTABLE_STATUSES.has(session.status)
    ? `var preflight=target?target.closest("[data-session-preflight]"):null;
if(preflight){if(preflight.disabled)return;postAction({action:"preflight",expectedPlanRevision:config.revision},"启动前检查已完成（未启动执行）",preflight);return;}
`
    : "";
  const startBranch = canStart
    ? `var start=target?target.closest("[data-session-start]"):null;
if(start){startSession(start);return;}
`
    : "";
  const commandBranch = commandAvailable
    ? `var command=target?target.closest("[data-session-command]"):null;
if(command){var kind=command.getAttribute("data-session-command");var cmd={kind:kind};if(kind==="retry-step"){cmd.stepId=command.getAttribute("data-step-id")||config.currentStepId||"";if(!cmd.stepId){say(actionStatus,"缺少当前步骤，无法重试",false);return;}}postAction({action:"control",commandId:commandId("cmd"),expectedPlanRevision:config.revision,command:cmd},kind==="stop"?"已请求停止":kind==="retry-case"?"已请求重跑该用例":"已发送控制指令",command);return;}
`
    : "";
  const resolveBranch =
    editablePlan && needsResolve
      ? `var resolveButton=target?target.closest("[data-session-resolve-precondition-button]"):null;
if(resolveButton){var resolveForm=resolveButton.closest("form");var instruction=resolveForm&&resolveForm.querySelector('textarea[name="instruction"]')?resolveForm.querySelector('textarea[name="instruction"]').value.trim():"";if(instruction===""){say(document.getElementById("session-precondition-status"),"请填写人工确认说明",false);return;}postAction({action:"resolve-precondition",instruction:instruction,expectedPlanRevision:config.revision},"已记录人工确认",resolveButton);return;}
`
      : "";
  const planBranches = editablePlan
    ? `var regenPlan=target?target.closest("[data-session-regenerate-plan-button]"):null;
if(regenPlan){var goalEl=document.querySelector("[data-plan-goal]");var goal=goalEl?goalEl.value.trim():"";var planBody={action:"regenerate-plan",expectedRevision:config.revision};if(goal!=="")planBody.goal=goal;postAction(planBody,"计划已重生成",regenPlan);return;}
var regenStep=target?target.closest("[data-step-regenerate]"):null;
if(regenStep){var row=regenStep.closest("[data-plan-step]");var stepId=row?row.getAttribute("data-step-id"):"";var input=row?row.querySelector("[data-step-regen]"):null;var textArea=row?row.querySelector("[data-step-text]"):null;var instruction=(input&&input.value.trim())||(textArea&&textArea.value.trim())||"";if(!stepId||instruction===""){say(document.getElementById("session-plan-status"),"请填写该步骤的重生成指令",false);return;}postAction({action:"regenerate-step",stepId:stepId,instruction:instruction,expectedRevision:config.revision},"步骤已重生成",regenStep);return;}
var move=target?target.closest("[data-step-move]"):null;
if(move){var item=move.closest("[data-plan-step]");var list=document.getElementById("session-plan-steps");if(!item||!list)return;if(move.getAttribute("data-step-move")==="up"&&item.previousElementSibling){list.insertBefore(item,item.previousElementSibling);}else if(move.getAttribute("data-step-move")==="down"&&item.nextElementSibling){list.insertBefore(item.nextElementSibling,item);}renumber();return;}
var remove=target?target.closest("[data-step-remove]"):null;
if(remove){var removal=remove.closest("[data-plan-step]");if(removal&&removal.parentNode){removal.parentNode.removeChild(removal);renumber();}return;}
var add=target?target.closest("[data-step-add]"):null;
if(add){addStep();return;}
`
    : "";
  const planFunctions = editablePlan
    ? `function renumber(){var list=document.getElementById("session-plan-steps");if(!list)return;var rows=list.querySelectorAll("[data-plan-step]");for(var i=0;i<rows.length;i+=1){var label=rows[i].querySelector("[data-step-position]");if(label)label.textContent="Step "+(i+1);}}
function stepSkeleton(kind,text){if(kind==="action")return {kind:"action",action:{instruction:text||"新步骤"},confidence:1};if(kind==="manual")return {kind:"manual",instruction:text||"人工检查"};if(kind==="launch")return {kind:"launch",app:"demo.app",reset:"none"};if(kind==="assert")return {kind:"assert",expectation:{hints:[text||"文本"]},severity:"hard"};return {kind:"wait",condition:{timeoutMs:1000}};}
function addStep(){var tpl=document.getElementById("session-new-step-template");var list=document.getElementById("session-plan-steps");if(!tpl||!list)return;var kindEl=document.querySelector("[data-step-add-kind]");var textEl=document.querySelector("[data-step-add-text]");var kind=kindEl?kindEl.value:"action";var text=textEl?textEl.value.trim():"";var fragment=tpl.content?tpl.content.cloneNode(true):null;if(!fragment)return;var row=fragment.querySelector("[data-plan-step]");if(!row)return;var id="step-"+Date.now()+"-"+Math.floor(Math.random()*1000);row.setAttribute("data-step-id",id);row.setAttribute("data-step-kind",kind);var idLabel=row.querySelector("[data-step-id-label]");if(idLabel)idLabel.textContent=id;var textArea=row.querySelector("[data-step-text]");if(textArea&&(kind==="action"||kind==="manual"))textArea.value=text;var jsonArea=row.querySelector("[data-step-json]");if(jsonArea){var skeleton=stepSkeleton(kind,text);skeleton.id=id;jsonArea.value=JSON.stringify(skeleton,null,2);}var regenWrap=row.querySelector("[data-step-regenerate]");if(regenWrap){var holder=regenWrap.closest("p");if(holder)holder.hidden=!(kind==="action"||kind==="manual");}list.appendChild(fragment);renumber();var added=list.lastElementChild;if(added){var focus=added.querySelector("[data-step-text]")||added.querySelector("[data-step-json]");if(focus)focus.focus();}}
var planForm=document.getElementById("session-plan-form");
if(planForm){planForm.addEventListener("submit",function(e){e.preventDefault();var statusEl=document.getElementById("session-plan-status");var rows=planForm.querySelectorAll("[data-plan-step]");var steps=[];for(var i=0;i<rows.length;i+=1){var row=rows[i];var id=row.getAttribute("data-step-id")||"";var kind=row.getAttribute("data-step-kind")||"action";var jsonArea=row.querySelector("[data-step-json]");var textArea=row.querySelector("[data-step-text]");var parsed=null;if(jsonArea&&jsonArea.value.trim()!==""){try{parsed=JSON.parse(jsonArea.value);}catch(err){say(statusEl,"JSON 解析失败："+(err&&err.message?err.message:err),false);return;}}if(parsed===null||typeof parsed!=="object")parsed={};parsed.id=id;parsed.kind=kind;if(kind==="action"){var text=textArea&&textArea.value.trim()!==""?textArea.value.trim():"";parsed.action=parsed.action&&typeof parsed.action==="object"?parsed.action:{};if(text!=="")parsed.action.instruction=text;if(!parsed.action.instruction){say(statusEl,"Step "+(i+1)+" 缺少 action 指令",false);return;}if(typeof parsed.confidence!=="number")parsed.confidence=1;}else if(kind==="manual"){var manual=textArea&&textArea.value.trim()!==""?textArea.value.trim():"";if(manual!=="")parsed.instruction=manual;if(!parsed.instruction){say(statusEl,"Step "+(i+1)+" 缺少 manual 指令",false);return;}}steps.push(parsed);}if(steps.length===0){say(statusEl,"计划至少需要一个步骤",false);return;}postAction({action:"update-plan",expectedRevision:config.revision,steps:steps},"计划已保存",planForm.querySelector('button[type="submit"]'));});}
`
    : "";
  const shortcutFunction = sessionShortcutAction
    .toString()
    .replace(/<\/script/gi, "<\\/script");
  const shortcut = `var timeline=document.getElementById("session-timeline");
var sessionShortcutAction=${shortcutFunction};
var navPending=false;var navTimer=null;
document.addEventListener("keydown",function(e){if(e.metaKey||e.ctrlKey||e.altKey)return;if(e.key==="g"){navPending=true;clearTimeout(navTimer);navTimer=setTimeout(function(){navPending=false;},1200);return;}if(navPending){clearTimeout(navTimer);setTimeout(function(){navPending=false;},0);}},true);
if(timeline){timeline.addEventListener("keydown",function(e){
if(navPending)return;
if(!config.actionsEnabled)return;
var active=document.activeElement;
var state=document.documentElement.getAttribute("data-session-status")||config.status;
var action=sessionShortcutAction({key:e.key,tagName:active&&active.tagName?String(active.tagName):"",isContentEditable:active?active.isContentEditable===true:false,timelineFocused:active===timeline||timeline.contains(active),takeoverActive:config.takeoverActive===true,status:state,currentStepId:config.currentStepId,isComposing:e.isComposing===true||e.keyCode===229,metaKey:e.metaKey===true,ctrlKey:e.ctrlKey===true,altKey:e.altKey===true,capabilities:config.capabilities});
if(!action)return;
if(action.kind==="retry-step"&&!action.stepId){e.preventDefault();say(actionStatus,"缺少当前步骤，无法重试",false);return;}
e.preventDefault();
postAction({action:"control",commandId:commandId("cmd"),expectedPlanRevision:config.revision,command:action},action.kind==="pause"?"已暂停":action.kind==="resume"?"已继续":action.kind==="retry-case"?"已请求重跑该用例":"已发送控制指令",null);
});}
`;
  const script = `<script>(function(){
var config=${jsLiteral(config)};
var actionStatus=document.getElementById("session-action-status");
function say(el,message,ok){if(!el)return;el.textContent=message;if(ok===true){el.className="ok";}else if(ok===false){el.className="err";}else{el.className="muted";}}
function commandId(prefix){try{if(window.crypto&&crypto.randomUUID)return prefix+"-"+crypto.randomUUID();}catch(e){}return prefix+"-"+Date.now()+"-"+Math.random().toString(16).slice(2);}
function post(body){var payload=body;payload.project=config.rootPath;if(config.hostId)payload.host=config.hostId;payload.sessionId=config.sessionId;return fetch("/panel/api/sessions",{method:"POST",headers:{"Content-Type":"application/json","X-AOS-Console":"1"},body:JSON.stringify(payload)}).then(function(r){return r.json().then(function(j){return {ok:r.ok,status:r.status,j:j};}).catch(function(){return {ok:r.ok,status:r.status,j:{}};});});}
function failureMessage(res){var j=res&&res.j?res.j:{};if(j.code==="stale_plan")return "计划已更新，请刷新页面后重试";if(j.code==="accepted_loss_required")return "仍需接受损失："+((j.lossCodes||[]).join("、")||j.error||"");if(j.code==="unsupported_control")return "当前引擎不支持该控制："+(j.error||"");return (j.error||("HTTP "+((res&&res.status)||"?")));}
function done(res,message,button){if(!res.ok||res.j.ok===false){if(button)button.disabled=false;say(actionStatus,failureMessage(res),false);return false;}if(window.aosFlash)window.aosFlash(message+" · 已写入审计");location.reload();return true;}
function postAction(body,message,button){if(button)button.disabled=true;return post(body).then(function(res){return done(res,message,button);}).catch(function(err){if(button)button.disabled=false;say(actionStatus,"请求失败："+(err&&err.message?err.message:err),false);return false;});}
${startPrelude}document.addEventListener("click",function(e){
var target=e.target&&e.target.closest?e.target:null;
${preflightBranch}${startBranch}${commandBranch}${resolveBranch}${planBranches}});
${planFunctions}${shortcut}})();</script>`;
  if (session.status !== "running") return script;
  const poll = `<script id="session-poll-script" data-session-poll>(function(){
var configRoot=${jsLiteral(rootPath)};var configHost=${jsLiteral(hostId)};var configId=${jsLiteral(session.id)};var runningStatus="running";
var timeline=document.getElementById("session-timeline");var statusEls=document.querySelectorAll('[data-session-stat="status"]');var attemptEls=document.querySelectorAll('[data-session-stat="attempts"]');var note=document.getElementById("session-live-note");var end=document.getElementById("session-live-end");
var timer=null;var stopped=false;
function labels(status){var map={planning:"规划中",ready:"就绪","needs-input":"待补充",running:"执行中",paused:"已暂停",completed:"已完成",cancelled:"已取消",error:"错误"};return map[status]||status;}
function stepLabels(status){var map={passed:"通过",failed:"失败",skipped:"跳过",warning:"警告",unverified:"未验证",running:"进行中",pending:"未执行"};return map[status]||status;}
function editableFocus(){var active=document.activeElement;if(!active)return false;if(active.closest&&active.closest("form"))return true;var tag=active.tagName;return tag==="INPUT"||tag==="TEXTAREA"||tag==="SELECT"||active.isContentEditable===true;}
function stopPolling(terminal){stopped=true;if(timer!==null){clearInterval(timer);timer=null;}if(end)end.hidden=!terminal;if(!terminal&&note)note.textContent="已暂停：轮询停止；恢复后刷新查看最新状态。";}
function toneClass(status){if(status==="passed")return " c-badge-success";if(status==="failed")return " c-badge-error";if(status==="warning"||status==="unverified")return " c-badge-warning";if(status==="running")return " c-badge-accent";return "";}
function render(data){if(!data||data.view!=="session")return;var session=data.session||{};if(configId&&session.id!==configId)return;var status=session.status||"";document.documentElement.setAttribute("data-session-status",status);for(var i=0;i<statusEls.length;i+=1)statusEls[i].textContent=labels(status);for(var a=0;a<attemptEls.length;a+=1)attemptEls[a].textContent=String((data.attempts||[]).length);var live=data.live||null;var steps=live&&live.steps?live.steps:[];if(status!=="running"){var latest=(data.attempts||[])[(data.attempts||[]).length-1]||null;if(latest&&latest.steps){steps=latest.steps.map(function(step){return {stepId:step.stepId,planIndex:typeof step.index==="number"?step.index-1:undefined,index:step.index,phase:"finish",status:step.status};});}}var nodes=timeline?timeline.querySelectorAll("[data-timeline-step]"):[];var currentIndex=live&&typeof live.currentIndex==="number"?live.currentIndex:-1;for(var n=0;n<nodes.length;n+=1){var node=nodes[n];var stepId=node.getAttribute("data-step-id");var index=Number(node.getAttribute("data-step-index"));var found=null;for(var s=0;s<steps.length;s+=1){var candidate=steps[s];if(candidate.planIndex===index||candidate.stepId===stepId){found=candidate;break;}}var state=found?(found.status||(found.phase==="start"?"running":"pending")):"pending";node.setAttribute("data-step-status",state);var badge=node.querySelector("[data-step-badge]");if(badge){badge.textContent=stepLabels(state);badge.className="c-badge"+toneClass(state);badge.setAttribute("data-step-status",state);}var marker=node.querySelector("[data-step-current]");if(marker)marker.hidden=index!==currentIndex;var duration=node.querySelector("[data-step-duration]");if(duration){if(found&&typeof found.durationMs==="number")duration.textContent=found.durationMs<1000?Math.round(found.durationMs)+"ms":(found.durationMs/1000).toFixed(1)+"s";else if(index===currentIndex)duration.textContent="进行中";else if(status!=="running")duration.textContent="已完成";}}
var stamp=document.getElementById("session-live-updated");if(stamp){try{stamp.textContent=new Date().toLocaleTimeString("zh-CN",{hour12:false});}catch(e){stamp.textContent="刚刚";}}
if(status!=="running"&&status!==runningStatus){stopPolling(status==="completed"||status==="cancelled"||status==="error");}}
function tick(){if(stopped||document.hidden||editableFocus())return;if(document.querySelector("dialog[open]"))return;var url="/panel.json"+location.search;fetch(url,{cache:"no-store",headers:{"X-AOS-No-Cache":"1"}}).then(function(r){return r.ok?r.json():null;}).then(function(data){if(data)render(data);}).catch(function(){});}
var reduced=false;try{reduced=!!(window.matchMedia&&window.matchMedia("(prefers-reduced-motion: reduce)").matches);}catch(e){}
if(reduced){if(note)note.textContent="已按系统偏好关闭执行中自动轮询；可手动刷新查看最新状态。";}else{timer=setInterval(tick,5000);if(note)note.textContent="执行中：每 5 秒读取 /panel.json 更新状态与时间线（表单聚焦或页面隐藏时暂停）。";}
})();</script>`;
  return `${script}
${poll}`;
}
