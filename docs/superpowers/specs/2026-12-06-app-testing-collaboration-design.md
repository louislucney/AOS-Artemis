# App 测试协作化与策略设计

> 2026-12-06 · 状态：**v0.2 已确认（含 D1–D18）；Guided Session P0 已落地（本机、单用例，自动化测试通过）；P1/P2 未实现**。真实设备/浏览器手工验收仍待补，本文其余内容为后续设计边界。
>
> 关联：`DESIGN.md` §3–§6、`docs/superpowers/specs/2026-11-15-cross-platform-execution-consistency.md`、`docs/superpowers/specs/2026-11-09-android-deterministic-executor-design.md`
>
> 目标读者：产品 / 测试负责人 / 执行器与面板开发者

## 0. 一句话目标

把 App 测试从“提交一段 taskDesc、等一次批处理结果”，升级为：

```text
可计划 → 可观察 → 可干预 → 可解释 → 可沉淀
```

同时保持现有批量回归、双端执行、runner 和证据链不倒退。

## 1. 问题判断

当前能力并不缺“执行”，缺的是**测试会话的交互模型**。

现状：

```text
配置任务
→ 一次性提交
→ 失败后看截图/AX
→ 人工判断原因
→ 重新跑整条
```

主要生硬点：

| 现状 | 用户感受 | 根因 |
|---|---|---|
| 一整段 `taskDesc` | 不知道模型会怎么执行 | 没有可编辑的中间计划 |
| 一键跑到底 | 出错只能重来 | 没有步骤级状态与控制 |
| 断言失败即终态 | 一个非关键点掩盖后续信息 | 只有硬断言，没有软断言/分级 |
| 预检直接 block | 只看到 `host-state`，不知道下一步 | 门禁缺少“原因 + 建议 + 风险继续” |
| 证据是事后尸检 | 无法在过程中判断 | 没有实时时间线/现场观察 |
| 测试数据靠猜 | 注册/OTP 一断就卡住 | 缺少前置条件 DSL 和数据准备/清理 |
| 通过/失败二元 | 无法表达“疑似/环境/待确认” | 结果模型过于简单 |
| 面板以任务为中心 | 不像测试工作台 | 缺少 Session 工作区 |

结论：

> 需要补的不是“更多自动化覆盖率”，而是**人在环上的低摩擦交互**。

## 2. 业界对照与取舍

### 2.1 事实基线（截至 2026-12-06）

Katalon 等通用平台的能力边界：

- Studio：Web / Mobile / API / Desktop，Recorder/Spy、脚本、关键字、BDD、数据驱动；
- TestOps / TestCloud：需求、计划、手工/自动测试、AI 执行、报告分析、云执行；
- True Platform：把需求分析、用例生成、执行、归因和建单串成带人工监督的工作流。

与本方案直接相关的事实：

1. Katalon AI Test Runner / Run with AI 已支持执行自然语言手工用例、逐步骤保存证据，并由独立的只读 AI 辅助核验步骤；其定位与本方案的“计划 + 时间线 + 证据 + 人工裁决”方向一致。
2. **不能把它描述成已确认的“每一步都由人批准”**。Katalon 宣传导航中有“human approval at each step”的表述，但当前产品操作文档明确写道：运行中请求人工输入是 guidance，不是 approval；全 AI 运行结束前不保证有人工审阅窗口。本文以操作文档为设计依据，不承诺逐步审批对标。
3. Smart Mobile Recorder 已支持暂停录制后增删、编辑、排序和选择性回放步骤，证明“边执行边修正”是合理交互，但不意味着本方案 P0 要实现完整录制器。
4. Studio AI Self-healing 可在运行期提出替代定位器并继续执行；定位器只有经人在 Self-healing Insights 中确认后才永久变更。运行恢复与资产持久化必须分开。
5. Playwright 与 TestNG 的软断言都只保证“失败时不立即中断”；Playwright 会把测试标为失败，TestNG 在 `assertAll()` 时统一抛出失败。**软断言不天然等于最终 Pass 或不阻断 CI**，门禁是本产品独立策略。

来源见 §15。以上只用于确认方向和约束，不构成对 Katalon 全量能力的复刻目标。

### 2.2 产品定位

```text
通用测试平台（Katalon）      本产品
Web/API/Desktop 全覆盖   ←→  移动真机 + 设计驱动 + 自建 runner
录制/脚本 IDE            ←→  LLM/Excel/设计→用例 + 协作式会话
商业 TestOps             ←→  轻量测试管理 + 证据链 + Jira
```

取舍：

| 能力 | 本期建议 |
|---|---|
| Web / Desktop | 暂不做，保留 adapter 接口 |
| API | P1 只做前置数据准备，P2 再评估契约测试；不先做完整 API 测试 IDE |
| 录制器 | P2 做“录制 → 结构化计划”，不做代码 IDE |
| 关键字/BDD | P2 作为计划宏，不建第二套运行时 |
| 测试管理 | 先 Case 版本/Run/结果/追溯，后做计划/发布 |
| 设备云 | 不自建，继续支持客户设备/runner |
| AI 自愈 | P1 仅 native 小范围验证；P2 再产品化，永久写回必须人工确认 |

## 3. 现状能力与可行基础

已有可用底座：

```text
ExecutionPlan               执行前条件视图
execution-evidence          跨端证据
executionParity             跨端比较
native structured runner    step 级动作
iOS run-loop                step 级观察
ARTEMIS proxy               case 级提交/停止
suite runner / 租约         多机执行
panel                       任务/证据/设备/裁决
secret / reset / preflight  数据与状态基础
```

因此本方案不需要重写执行器，而是在其上增加：

1. `TestPlan`：可编辑的测试意图；
2. `TestSession`：一次可观察的测试过程；
3. `ExecutionControl`：能力感知的暂停/继续/重试；
4. `Precondition`：数据与状态准备；
5. `Result` 分级：硬/软/警告/待确认。

## 4. 目标与非目标

### 4.1 目标

1. 用户在执行前能看到并修改计划，而不是只提交 prompt。
2. 执行中能看到步骤时间线、当前屏幕、断言与异常。
3. 失败后可解释、可重试当前步骤、可转人工、可建单。
4. 软断言不阻断后续步骤；最终报告区分硬失败与软失败。
5. 测试数据/前置状态可声明、可复用、可清理。
6. 批量回归保持一键执行，不被交互流程拖慢。
7. 所有新增状态可进入现有 evidence/parity/panel。

### 4.2 非目标

- 不做通用 Web/Desktop/API 测试 IDE。
- 不先做完整 Recorder/可视化脚本编辑器。
- 不做 Katalon TestOps 级别需求-发布-审批全流程。
- 不默认启用 OTP/号码池；当前测试可跳过注册。
- 不引入频繁模态确认框；交互以侧栏/时间线/内联操作为主。
- 不保证 ARTEMIS proxy 能 step 级暂停；能力差异必须显式。

## 5. 方案总览

### 5.1 两个入口

```text
批量回归（现有）
  suite task / runner / 自动执行
  → 保持一键、无人值守

测试会话（新增）
  panel / CLI 单次会话
  → 计划确认、时间线、干预、triage
  → 可保存为批量用例
```

批量回归不强制走会话；会话可“晋升”为回归任务。

P0 交互面不做 panel/CLI 全量对齐：**panel 是完整 Guided Run 工作台**，负责结构化编辑、时间线和干预；CLI 只提供从既有 Plan 创建、执行、查看状态/证据和导出，不做交互式步骤编辑器、局部重生成或接管。

### 5.2 会话生命周期

```text
Intent
  → Plan
  → Dry Run（可选）
  → Run
  → Triage
  → Learn
```

#### Intent

输入结构化意图，而不是只有一大段文本：

```ts
interface TestIntent {
  goal: string;
  platforms: ("ios" | "android")[];
  appVersion?: string;
  dataNeeds?: DataRequirement[];
  risk?: "low" | "normal" | "high";
  assertions?: string[];
}
```

#### Plan

生成可编辑 `TestPlan`：

```ts
interface TestPlan {
  id: string;
  revision: number;
  source: { intent: string; taskDesc?: string };
  steps: PlanStep[];
}

type RecoveryPolicy =
  | { kind: "fallback-targets"; maxAttempts: 1 | 2 | 3 }
  | { kind: "llm-relocate"; maxAttempts: 1; requirePostcondition: true }
  | { kind: "manual" };

interface PlanStepBase {
  id: string;
  groupId?: string;
  dependsOn?: string[];
}

type PlanStep =
  | (PlanStepBase & { kind: "launch"; app: string; reset: ResetMode })
  | (PlanStepBase & { kind: "action"; action: AppAction; confidence: number; recovery?: RecoveryPolicy })
  | (PlanStepBase & { kind: "assert"; expectation: Expectation; severity: AssertionSeverity })
  | (PlanStepBase & { kind: "wait"; condition: WaitCondition })
  | (PlanStepBase & { kind: "manual"; instruction: string });
```

编辑规则：

- 支持步骤增删、修改、排序和局部重生成，不是只能“接受/整体重生成”；
- 每次编辑增加 `revision`，未删除步骤的 `id` 保持稳定，证据与干预记录引用 `planId + revision + stepId`；
- 整体重生成产生新 revision，不静默覆盖已确认修改；revision 快照不可变，Session 只保存当前 revision 指针；
- `planning/ready` 可编辑全部步骤；`running` 不可编辑；`paused` 只能修改尚未执行的步骤，当前及已执行步骤不可改，恢复时携带预期 revision，避免旧命令作用到新计划；
- 动作恢复优先复用现有 `fallbackTargets`，不新增平行 fallback DSL；`optional` 当前虽可被旧 schema 解析，但 P0 不得借此改变旧用例行为，新 Plan 的可选/跳过语义必须单独显式定义；
- `assert` 不提供任意 `fallback: skip`。硬断言失败不能被 AI 跳过；软断言是否继续只由 `severity` 和 `dependsOn` 决定；
- `dependsOn` 只允许指向之前步骤，缺失引用和成环均校验失败；软失败后仅传递跳过依赖步骤，独立步骤继续；旧 `actions[]` 没有依赖元数据时保持原顺序与旧失败行为；
- 所有恢复都有次数上限、证据和后置条件校验，禁止无限重试或通过点击“差不多”的元素冒充成功。

`TestPlan` 是 Guided Run 内的结构化执行表示；`taskDesc` 仍是现有批量链路的兼容输入/输出。两者不是无损双向投影：Guided Run 必须把 Intent/taskDesc 转为经校验的 Plan，Plan 只通过**有界编译层**单向生成现有执行输入，不让 structured runner 直接解释另一套 Plan DSL：

| Plan 输入 | 现有执行输入 |
|---|---|
| `launch` | CaseRunContext 的 app/reset/launch 选项，不伪造 tap action |
| `action` / `wait` | 一个现有 `StructuredAction`，每个 PlanStep 分配唯一下标 |
| 独立 `assert` | 一个带 `expect` 的 `wait` action；`severity` 与依赖作为可选执行元数据 |
| `manual` | P0 仅允许在执行前完成；运行中 manual 需要 P1 checkpoint，不能编译成假动作 |
| 整份 Plan | proxy 所需的 `taskDesc`；转换不完整时显式标记，不静默改语义 |

多个原子 PlanStep 可用 `groupId` 表达一个逻辑步骤，但编译后仍各自占唯一下标，不往现有 `stepIndex` 塞多个动作。

P0 可读取既有 `tests.json`/Excel，也可从 Intent/taskDesc 生成 Plan；但 **native 只执行已有且校验通过的 `actions[]`，或用户显式编辑确认的结构化目标**。不得让 LLM 从任意自然语言臆造 native selector/postcondition 后直接执行。任意自然语言 Plan 只能走 ARTEMIS proxy 的 case 级路径；若编辑使 native 投影不完整，应阻止 native 启动并说明缺口，由用户补全或显式改选 proxy，不自动降级。

#### Run

时间线：

```text
✓ Step 1  启动
✓ Step 2  输入账号
⚠ Step 3  登录按钮文案变化
  → 继续 / 重试 / 跳过 / 接管 / 停止（按引擎能力显示）
```

#### Triage

```text
发生了什么
确定性分类（应用/环境/数据/用例等，含置信度）
AI 辅助摘要（P1 可选；可能原因 + 引用证据 + 建议动作）
证据（截图/AX/日志/崩溃）
建议动作
  - 重试当前步骤（仅引擎支持时）
  - 同数据重跑
  - 修正后继续
  - 标记 flaky
  - 建 Jira
  - 人工接管
```

AI 归因的约束：

- 现有确定性失败分类和原始执行状态仍是事实源，LLM 只能增加 `advisory` 摘要，不能改写 verdict、失败域或覆盖首次失败；
- 输入为脱敏后的截图、AX 摘要、错误与崩溃日志；输出必须引用证据，证据不足时返回 `insufficient-evidence`，不猜根因；
- “重试”“标记 flaky”“建 Jira”只是建议按钮，执行外部副作用或改变资产前仍需用户确认；
- 保存模型、prompt 版本、证据引用与摘要，便于审计 AI 归因是否可靠。

#### Learn

- 运行期自愈候选 → 人工确认后写定位库；未确认前只属于本次 Session；
- 人工确认预期 → 验收口径；
- 失败模式 → 分类规则；
- 数据准备 → 前置条件模板。

## 6. 交互设计（非模态）

### 6.1 Session 工作台

```text
┌──────────────┬──────────────────────┬──────────────┐
│ 设备实时画面  │ 步骤时间线           │ 证据/解释     │
│ 截图/AX      │ 当前步骤/状态/耗时   │ 截图/AX/日志  │
│ 人工接管     │ 继续/暂停/重试/跳过  │ 下一步建议    │
└──────────────┴──────────────────────┴──────────────┘
```

原则：

- 不弹确认框；
- 默认自动，异常时侧栏提示；
- 暂停只在低置信/高风险/不可逆/缺数据时；
- “继续”按钮内联，不阻塞整个页面；
- 每个步骤可展开“为什么这样执行”；
- 高频干预提供作用域内快捷键（如时间线聚焦时 Space 暂停/继续、R 重试、S 跳过），并提供可发现的快捷键说明；输入框、设备接管和辅助技术场景不拦截单键输入，不覆盖按钮/浏览器默认键盘行为。

### 6.2 Quick Run 与 Guided Run

```text
Quick Run     现有批量体验，一键执行，事后看证据
Guided Run    先计划、可编辑、时间线、可干预
```

默认按场景：

- 已知稳定用例 → Quick Run；
- 新功能/高风险/调试 → Guided Run；
- 同一批任务不因 Guided 改动而变慢。

### 6.3 暂停策略

| 场景 | 默认 |
|---|---|
| 普通硬断言失败 | 停止后续，给 triage |
| 软断言失败 | 继续，记录 |
| 低置信动作 | 暂停，请求确认 |
| 系统弹窗/权限 | 按策略自动处理或暂停 |
| 缺少测试数据 | 暂停，提示准备 |
| 崩溃/ANR | 停止，转 triage |
| 不可逆操作（支付/删除） | 暂停 |

不使用“每步都问”；只在真正需要人判断时介入。

## 7. 技术设计

### 7.1 新增深模块

```text
src/figma/test-plan.ts        TestPlan schema / 生成 / 校验
src/figma/test-session.ts     Session 状态机 / 存储 / 事件
src/figma/preconditions.ts    前置条件 DSL / 执行
src/figma/session-control.ts  ExecutionControl 能力接口
src/figma/result-model.ts     硬/软/警告/待确认结果
```

公开接口保持小而深，UI 与服务端使用同一能力模型：

```ts
interface ExecutionCapabilities {
  schemaVersion: 1;
  observation: "step" | "case" | "offline";
  stepControl: "full" | "partial" | "case" | "none";
  pause: boolean;
  resume: boolean;
  stop: "case-boundary" | "current-case" | "step" | "none";
  retryStep: boolean;
  retryCase: boolean;
  takeover: boolean;
  resumeFrom: "current-step" | "next-step" | "case-start" | "none";
}

type SessionControlCommand =
  | { kind: "pause" | "resume" | "stop" | "takeover" }
  | { kind: "retry-step"; stepId: string }
  | { kind: "retry-case" };

interface SessionControlRequest {
  commandId: string;
  expectedPlanRevision?: number;
  command: SessionControlCommand;
}

interface ExecutionControl {
  capabilities(sessionId: string): Promise<ExecutionCapabilities>;
  execute(sessionId: string, request: SessionControlRequest): Promise<{ receiptId: string }>;
}
```

`execute` 只表示命令已受理，完成状态仍由 Session 事件确认；`commandId` 用于幂等去重，resume/retry-step 必须携带 `expectedPlanRevision`。服务端必须重新校验能力，对不支持或未知能力返回显式 `unsupported-control`，对过期 `expectedPlanRevision` 返回 `stale-plan`；不能只靠 UI 隐藏按钮，也不能在 adapter 内静默降级为别的操作。

### 7.2 目标执行引擎能力矩阵

| 引擎 | 实时观察 | 步骤控制 | 暂停/恢复 | 停止 | 重试 | 接管 | 说明 |
|---|---|---|---|---|---|---|---|
| native structured | step | full | 是 / 当前步骤 | P0 仅 case 边界；P1 可到 step | step / case | P1 | 已有 step 级 runner，控制能力仍待实现 |
| iOS LLM | step（现有观察） | partial | 是 / 下一 step | 当前 case | step / case | 否 | 需在 run-loop 加 checkpoint，排在 native 稳定之后 |
| ARTEMIS proxy | case + 事后 trace | case | 否 / 否 | 当前 case | 仅 case | 否 | 受 Python 子进程限制；停止不冒充暂停 |
| 未知/旧 adapter | offline | none | 否 / 否 | none | 无 | 否 | fail-closed，等待能力协商或升级 |
| API/Web（未来） | 视 adapter | 视 adapter | 视 adapter | 视 adapter | 视 adapter | 视 adapter | 不承诺一期 |

该矩阵描述目标态，不是一次性交付承诺。**P0 实际 profile**：native 与 iOS LLM 均为 `stepControl=case`、`pause=false`、`resume=false`、`retryStep=false`、`retryCase=true`、`takeover=false`；native 为 `observation=step + stop=case-boundary`，iOS LLM 为现有步骤观察 + `stop=current-case`，proxy 为 `observation=case + stop=current-case`。版本未交付的能力不得提前返回 true。

**关键约束**：UI 不假装所有引擎都能 step 级暂停或实时观察。能力由服务端 `capabilities` 决定，不能做的操作不显示；proxy 明确显示“停止当前用例”和“重跑该用例”，不显示“暂停”“继续”“重试当前步骤”，时间线只显示 case 状态并链接事后 trace，不把完成后的步骤记录伪装成实时事件。P0 native 的停止仅表示“当前 case 结束后不再提交后续 case”，按钮必须写“完成后停止”，不承诺中断正在执行的动作；P0 单 case Session 在当前 case 完成后保留真实 verdict/evidence 并标记 `stopRequested`，不伪报已中断或 cancelled。矩阵中的完整控制能力不是 P0 承诺。

### 7.3 数据模型

```ts
interface TestSession {
  id: string;
  sessionGroupId: string;
  projectId: string;
  taskId: string | null;
  status: "planning" | "ready" | "needs-input" | "running" | "paused" | "completed" | "cancelled" | "error";
  intent: TestIntent;
  planId: string;
  planRevision: number;
  platform: "ios" | "android";
  deviceSerial: string;
  stopRequested?: boolean;
  startedAt: string | null;
  finishedAt: string | null;
  result: SessionResult | null;
}

interface SessionResult {
  attemptId: string;
  verdict: "passed" | "passed-with-warnings" | "failed" | "unverified";
  assertionFailures: { hard: number; soft: number };
  gate: { attemptId: string; result: "pass" | "fail"; reasons: string[] };
}
```

生命周期与测试 verdict 分离：硬断言失败可以是 `status=completed + verdict=failed`；`status=error` 只表示执行链路异常，不能与应用缺陷混为一谈。现有 `RunManifest.gate` 仍是批量回归门禁事实源，UI 不得只凭显示状态反推发布门禁。

一个 TestSession 只绑定一个 platform + device；双端 Intent 展开为同一 `sessionGroupId` 下的多个 Session。P0 工作台一次只创建/操作一个 Session，现有批量双端行为不变。

每次 case 执行和重试都是不可变 attempt，记录 `attemptId + planRevision + steps + verdict`。`retry-case` 使用命令受理时的当前 revision 创建新 attempt，不覆盖首次结果；`retry-step` 也追加步骤 attempt。显示 verdict 可展示最新 attempt，但默认 release gate 与现有 suite 一致，仍由首次完整 attempt 决定，重试转绿只用于诊断，不把首次门禁洗绿；需要干净门禁时创建新的完整 Session。

存储分期：

- P0：`.artemis/design/sessions/<id>.json` + 不可变 Plan revision 快照 + 本地事件日志（不改 PG）；
- P1：PG `test_sessions`/`test_session_events`/`test_session_commands`，支持跨机/面板；
- 批量任务仍走现有 `RegressionTaskRecord`。

P1 跨机不发明第二套领取协议：跨机 Session 必须关联一个内部 `RegressionTaskRecord`（`taskId` 非空），由现有 runner 原子领取并取得设备租约；Session 是该执行任务的交互与证据投影，runner 上的 Session controller 负责执行 Plan。中心把控制命令写入 `test_session_commands`，runner 经控制面轮询/确认，中心不直连设备。命令带 commandId 幂等去重，runner 失联仍沿用现有任务释放/租约机制。P0 本机 Session 可为 `taskId=null`，但不得跨机领取这种无任务 Session。

### 7.4 与现有链路的关系

```text
批量：suite task / runner → RegressionTask
会话：Guided Session → P0 本地执行 / P1 内部 RegressionTask + runner
  → CaseRunContext
  → 新增可选 TestPlan 编译输入 / ExecutionControl
  → 现有 case-runner / run-loop / proxy
  → ExecutionEvidence 扩展
```

不替换：

- `tests.json` / Excel；
- `suite run`；
- `execution-evidence`；
- `executionParity`；
- runner/租约。

### 7.5 Evidence 扩展

在现有 `execution-evidence.json` 增加可选字段：

```ts
interface SessionEvidence {
  sessionId: string;
  attemptId: string;
  planId: string;
  steps: Array<{
    id: string;
    planRevision: number;
    index: number;
    status: "passed" | "failed" | "skipped" | "warning";
    severity?: "hard" | "soft";
    screenshot?: string;
    axSummary?: string;
    recovery?: {
      kind: "fallback-target" | "llm-relocate";
      originalTarget: string;
      candidateTarget: string;
      postcondition: "passed" | "failed" | "unverified";
      persistence: "session-only" | "confirmed";
      confirmedBy?: string;
    };
  }>;
  interventions: Array<{
    at: string;
    kind: "pause" | "resume" | "retry" | "takeover" | "skip" | "stop";
    planRevision: number;
    stepId?: string;
  }>;
}
```

旧证据无字段时保持兼容；parity 不因新字段误判。Session 执行复用 `executeSuiteBatch`，以 `source="session"` 和 registration 的 `sessionId/attemptId` 写现有 run manifest，不另立结果档案；`SuiteCaseResult` 使用 `executionVerdict`，与人工裁决 `verdict` 分离。

### 7.6 软断言与门禁

“软”只描述**断言失败后是否立即继续执行**，不直接决定最终质量结论；这是两个独立维度。

- native structured：`expect` 增加可选 `severity: "hard" | "soft"`，缺省 `hard` 保持旧行为；软失败收集证据并继续后续独立步骤；
- 后续步骤依赖该断言所保证的状态时，该断言必须是硬断言，或声明显式依赖并跳过受影响的后续步骤；不能在登录失败后继续产生一串无意义软失败；
- iOS LLM：`【AOS-EXPECT】` 保持硬断言；P1 再新增 `【AOS-EXPECT-SOFT】`，只记录不立即终止；
- ARTEMIS proxy：事后 adherence 结果可标软/硬，但不改变已有硬门禁；
- 硬断言失败 → `verdict=failed`，默认门禁失败；
- 只有软断言失败 → `verdict=passed-with-warnings`，默认门禁可通过，但必须保留软失败数量、步骤和证据，并在报告高亮；
- 提供严格门禁策略，可把非隔离软失败升级为门禁失败；显示 verdict 与 `RunManifest.gate` 分开存储，不能把 `passed-with-warnings` 当作所有 CI 系统的通用 Pass；
- 为兼容现有 `SuiteCaseResult.status` 和报告统计，P0 采用可选软断言摘要与 `executionVerdict` 扩展（避免与既有人工裁决 `verdict` 混用），不直接重命名旧 `passed`；新 UI 显示 `passed-with-warnings`，旧读取方行为不变，manifest 增加 warned 计数。

这与 Playwright/TestNG 的差异是明确的产品策略，而非宣称遵循其默认终态。

非断言结果的统一映射：

| 场景 | Session status | verdict | 默认 gate |
|---|---|---|---|
| 全部硬/软断言通过 | completed | passed | pass |
| 硬断言失败、应用崩溃或动作未达到后置条件 | completed | failed | fail |
| 只有软断言失败；依赖步骤被显式跳过 | completed | passed-with-warnings | pass；严格模式 fail |
| 设备离线、宿主/reset 失败、执行器异常、超时 | error | unverified | fail（执行错误，不归因为应用缺陷） |
| 用户停止/取消，或完整用例未执行 | cancelled | unverified | fail（reason=no-executed/cancelled），不得记 pass |
| 缺数据或 manual 前置未完成 | needs-input（非终态） | null | 尚未形成 gate；P0 在 Run 前解决，不以 paused 伪装 |
| proxy 无法核对已声明断言，且无其他失败 | completed | unverified | 保持现有默认门禁；`fail-on-unresolved` 等显式硬门禁可 fail |
| 必需 manual 步骤被跳过 | completed | unverified | fail；可选步骤跳过只产生 warning |

P0 的 manual/needs-data 只允许发生在 `ready → needs-input → ready` 的执行前路径；运行中暂停等待人工属于 P1，不通过“P0 不支持 pause”绕过状态机。

### 7.7 前置条件

```ts
type Precondition =
  | { kind: "api.seed"; request: HttpRequest }
  | { kind: "deepLink"; url: string }
  | { kind: "account"; alias: string }
  | { kind: "appReset"; mode: ResetMode }
  | { kind: "manual"; instruction: string };
```

P0 支持 `appReset` + `account` + `manual`；P1 接 `api.seed`/`deepLink`。
不做 OTP/号码池自动准备；缺失时明确 `needs-data`，不猜。

### 7.8 AI 辅助恢复与自愈

自愈只处理“目标定位/动作路径恢复”，不改写断言期望：

```text
原定位器失败
→ 先尝试确定性 fallbackTargets
→ 可选：LLM 根据当前截图 + AX 提出唯一候选
→ 风险与置信度检查
→ 执行候选动作
→ 重新验证原步骤后置条件
→ 记录 recovered / unverified / failed
→ 人工确认后才写入定位库
```

约束：

- 默认关闭，P1 仅在 native structured 做小范围验证；稳定路径、能力矩阵和证据完整后再考虑 P2 产品化；
- 候选不唯一、低置信、涉及支付/删除/授权等不可逆操作时暂停并转人工，不自动点击；
- 后置条件未验证成功不算自愈成功；即使恢复成功，也只能标记 `recovered/warning`，不得删除首次失败或把该次尝试改写成“原定位器直接通过”，最终 verdict 仍按警告与门禁策略计算；
- AI 不得修改 expectation、降低断言 severity 或将硬断言转软；
- 运行期候选与永久定位器分离，写回必须经 Triage/Learn 人工确认并保留审计。

## 8. 测试策略建议

### 8.1 分层

```text
PR       API/契约 + 冒烟关键 E2E + 静态检查
每日     关键 E2E + 视觉/语义 + 多设备
发版前   全量回归 + 安装/升级/权限/弱网/深链
探索     人工 + AI 辅助，不追求全自动
```

### 8.2 确定性 + LLM 混合

```text
稳定路径      → native/结构化动作
未知页面      → LLM 探索
动作定位失败  → 确定性 fallback → 有界 AI 恢复 → 后置条件核验
失败归因      → 确定性分类为主，LLM 摘要为辅
资产写回      → 人确认
```

不要把所有步骤都交给 LLM；也不要把所有探索都写成硬编码。

### 8.3 App 专项

- 安装/升级/覆盖安装；
- 首次启动权限；
- 前后台切换/中断；
- 弱网/离线；
- 深链/推送；
- 多语言/大字体；
- 无障碍标识；
- 崩溃/ANR；
- 设备矩阵（至少一低端 Android + 一 iOS 真机）。

### 8.4 Flake 策略

- 重试必须带证据，不 blind retry；
- 只对 `environment`/已知 flaky 步骤重试；
- 重试结果进报告，不覆盖首次失败；
- 进入 quarantine 需 owner/原因/过期时间。

## 9. 分期与可行性

### P0（建议 2–3 周）

- `TestPlan` schema + 结构化 editor（增删改、排序、局部重生成、revision）
- Session 时间线：native 增加只读 `onStepEvent` 步骤边界事件，iOS 复用现有观察事件；proxy 仅 case 状态 + 事后 trace，全引擎都保留 case 进度
- 软断言/结果分级（仅 native；含报告与严格门禁策略）
- Triage 卡（确定性分类 + 证据 + 下一步；不做 AI 摘要）
- 预检从“只 block”改为“原因 + 建议 + 可降级项风险继续”
- `Precondition` DSL 的 `appReset/account/manual`
- 本地 session sidecar
- ExecutionCapabilities 服务端校验、UI 降级与矩阵测试；只支持停止/case 重跑

**边界**：不做 pause/resume/retry-step/takeover，不改 iOS LLM run-loop，不做跨机。所谓“不碰执行器核心”是指不做执行控制改造；native 软断言和只读步骤事件仍需有限修改 `expect` schema、失败收集、进度回调和结果映射，不能声称零执行器改动。“风险继续”只适用于 Guided Session 中明确标记为可降级的宿主/环境提示，不新增 suite/runner override 路径，也不改变现有批量门禁；三件套、`【真实数据】`、非法 native actions、缺设备/必需 secret、鉴权、设备租约、adapter 版本不匹配、不支持的能力和不可逆操作均保持 fail-closed。

### P1（建议 4–6 周）

- native structured 真实 step control + 人工接管，先形成稳定验收路径；P1 接管仅暂停自动化并让人通过实体设备/既有远程工具操作，不做浏览器远程输入与视频平台；结束接管后重新截图/AX，当前后置条件已满足才继续，否则由用户显式重试当前步骤，不盲目跳到下一步
- `api.seed` / `deepLink` 前置条件
- Session 持久化 PG + 跨机
- 软断言扩展 iOS LLM marker 与 proxy/adherence
- 失败步骤重跑（仅能力声明支持的引擎）
- AI 辅助 triage 摘要与建议动作
- AI 定位恢复小范围验证（默认关闭，不阻塞 P1 交付）

**可行性中**：优先保证 native 稳定路径；proxy 能力差异需要显式建模，不做假 step 控制。

### P2（按需）

- iOS LLM checkpoint（暂停/继续/重试步骤），在 native step control 验收后独立评估
- AI 自愈产品化与人工确认后的定位库写回
- API 契约测试 adapter
- 录制 → Plan
- 关键字/BDD 宏
- 视觉/无障碍/性能专项
- Web/Desktop adapter

## 10. 可行性结论

| 项 | 结论 |
|---|---|
| 计划预览/编辑 | 高 |
| 时间线/证据 | 高 |
| 软断言 | 高（native）／中（proxy） |
| iOS LLM 暂停/继续 | 中（P2 独立评估） |
| ARTEMIS step 控制 | 低（只承诺 case 级重跑） |
| 测试数据/前置 | 中（appReset/account 高，API seed 中） |
| AI 定位恢复 | 中（必须后置条件核验；永久写回另需人工确认） |
| Session PG/跨机 | 中 |
| 录制器 | 中 |
| 全量 Katalon 对标 | 不建议 |

**最大风险**：把“step 控制”承诺给所有引擎。必须按能力矩阵降级，否则交互会比现在更生硬。

## 11. 指标

```text
首次可用时间
创建一条用例的时间
人工干预率
软/硬失败比例
误报率 / 假失败率
失败到定位的时间
失败到修复的循环时间
flaky 率
Session → 回归转化率
AI 计划直接接受率 / 修改率
AI 定位恢复成功率 / 误恢复率（P1+）
Triage 到人工确认结论的平均耗时
软警告积压量与确认时长
```

指标口径：

- **AI 计划直接接受率**：未编辑即进入 Run 的 AI Plan 数 / AI Plan 总数；**修改率**：发生增删改或排序的 Plan 数 / AI Plan 总数，两者按同一 Plan 版本统计，局部重生成不算直接接受；
- **AI 定位恢复成功率**：候选动作执行且原后置条件重新通过的恢复数 / AI 恢复尝试数，不能只按“点击成功”计数；**误恢复率**：后续人工确认点错目标或造成错误状态变更的恢复数 / 已尝试恢复数；
- **Triage 到结论耗时**：首次失败事件到用户确认分类/下一步的时间，AI 只给建议但用户未确认时不记为完成；
- 同时观察 AI 归因采纳率和修正率，避免只优化摘要生成速度而放大错误归因。

不把“自动化用例数”作为首要指标。

## 12. Review 需要确认的决策

| # | 决策 | v0.2 结论 |
|---|---|---|
| D1 | Session 是否独立于 RegressionTask | 领域模型独立；先 sidecar，后 PG；P1 跨机仅复用内部 task 领取，不合并两种模型 |
| D2 | 默认 Quick 还是 Guided | 已知稳定用例 Quick，新功能/高风险 Guided |
| D3 | 是否一期做 iOS LLM step control | 否；P1 先做 native 稳定路径，iOS LLM 保持 case 级控制，checkpoint 延后独立评估 |
| D4 | proxy 是否承诺 step 控制 | 否；停止 + case 级重跑，UI 和服务端都明确 |
| D5 | 软断言是否影响门禁 | 默认不影响；verdict 与 gate 分离，保留严格门禁选项 |
| D6 | 测试数据范围 | P0 appReset/account/manual；P1 API seed/deepLink；OTP 不做 |
| D7 | 是否一期引入 Web/API | 否；只留 adapter，API seed 不等于完整 API 测试 IDE |
| D8 | Plan 是否替代 taskDesc | 不替代；Plan 是 Guided Run 的结构化执行表示，与 taskDesc/actions[] 单向兼容投影，有损处显式确认 |
| D9 | 是否新增 DB 表 | P0 否；P1 是 |
| D10 | 交互是否用模态框 | 否；侧栏/时间线/内联 + 作用域内快捷键 |
| D11 | AI 自愈是否自动永久修改定位器 | 否；运行恢复与资产写回分离，后者必须人工确认 |

以下 D12–D18 是 builder check 后补全的工程决策，已于 2026-12-06 与 D1–D11 一并获得用户确认：

| # | 决策 | v0.2 结论 |
|---|---|---|
| D12 | 任意自然语言能否直接生成 native 定位器 | 否；native 只用既有有效 actions 或用户确认的结构化目标，其余走 proxy |
| D13 | structured runner 是否直接执行 Plan DSL | 否；只经有界编译层生成既有执行输入 |
| D14 | P0 panel/CLI 是否全量对齐 | 否；panel 完整交互，CLI 创建/执行/查看/导出 |
| D15 | P1 跨机 Session 谁领取 | 复用内部 RegressionTask + 现有 runner/租约，Session 只做交互投影 |
| D16 | P0 native 停止与重试门禁 | 停止仅 case 边界；重试追加 attempt，首次完整 attempt 门禁不被洗绿 |
| D17 | P1 人工接管形态 | 带外操作实体设备/既有远程工具，不做浏览器远程输入平台；恢复前重新观察 |
| D18 | proxy 是否实时步骤时间线 | 否；case 状态 + 事后 trace，native/iOS 才有步骤事件 |

## 13. 首轮 Review 决议

| # | 问题 | 决议与边界 |
|---|---|---|
| 1 | P0 是否只做时间线 + 软断言 + triage，先不碰执行器？ | 以可观察、可编辑和事后解释为主，不做执行控制改造；但 native 软断言需要有限的 schema/执行结果改动，不能写成“零执行器改动”。 |
| 2 | Guided Run 是否允许编辑 AI 计划？ | 必须支持结构化增删改、排序和局部重生成，并保留 revision；整体接受/重生成不足以支撑协作。 |
| 3 | iOS LLM step control 是否 P1 投入？ | P1 先验收 native structured step control；iOS LLM 保持 case 级，checkpoint 延后独立评估。 |
| 4 | 软失败报告口径？ | 显示 `passed-with-warnings`，不新增并列 `warning` 生命周期状态；同时保留软失败明细与独立 gate，严格模式可阻断。 |
| 5 | P0 是否接 API seed？ | 不接；P0 仅 appReset/account/manual，P1 再接 API seed/deepLink。 |
| 6 | Session 是否跨机？ | P0 本机单机 sidecar；P1 才做 PG/跨机。 |
| 7 | 是否接受 proxy 只能 case 级重跑？ | 接受；UI 不显示 step 控制，服务端对伪造/旧客户端命令也 fail-closed。 |
| 8 | 是否因客户/投标提前做 Web/API？ | 当前无已确认需求，不提前做；若后续出现明确合同门禁，再单独立项，不暗中扩大 P0/P1。 |

## 14. 实施前置检查

- P0 不新增外部依赖；
- 所有新 schema 用 Zod + TS 判别联合；
- 旧 `tests.json`/Excel/批量任务行为不变；含 `optional` 的旧 actions 也不因新 Plan 语义改变原有失败行为；
- 能力矩阵必须有 type test + runtime contract + UI E2E：覆盖 P0 降级 profile、目标 native full/iOS partial、ARTEMIS case、未知 adapter fail-closed 和版本不匹配；连接 proxy 时绝不出现“暂停/继续/重试当前步骤”，只出现“停止/重跑该用例”；
- UI E2E 之外，服务端 contract test 必须直接发送不支持命令并验证 `unsupported-control`，防止绕过 UI 或 adapter 静默降级；
- 软断言测试覆盖缺省 hard、软失败后继续、硬失败即停、依赖步骤不盲跑、passed-with-warnings 统计、默认/严格门禁、重试不覆盖首次失败与旧证据兼容；
- Plan 编辑/重生成保留 revision 与步骤 id；Plan → taskDesc/actions[] 投影有 golden/contract test，有损转换不得静默；
- 交互不新增频繁模态确认；快捷键有作用域、可发现且不破坏输入与无障碍操作；
- AI triage 不得改写原始 verdict/失败域，证据不足显式降级，Jira/flaky/资产写回仍需确认；
- AI 自愈默认关闭，恢复后必须核验原后置条件；未人工确认不得写定位库，不可逆操作不得自动恢复；
- 所有新证据字段可选，旧证据可读；parity 不因新字段误判；
- 不改 `artemis` submodule；
- 完成标准仍为 `npm run build && npm test && npm run lint` 全绿 + DESIGN/README 同步。

## 15. 外部事实来源

均为官方文档/官方发布，访问与核验日期 2026-12-06：

1. Katalon True Platform 发布与人工监督定位：[Introducing Katalon True Platform](https://katalon.com/resources-center/blog/katalon-true-platform)。
2. Katalon AI Test Runner 的用例执行、独立 AI 核验与逐步骤证据：[Introducing Katalon AI Test Runner](https://katalon.com/resources-center/blog/introducing-katalon-ai-test-runner)。
3. Katalon 运行中 guidance 不等于 approval、全 AI 运行无保证审阅窗口：[Katalon AI Assistant — Execute and monitor manual tests](https://docs.katalon.com/katalon-platform/katalon-ai-assistant#execute-and-monitor-manual-tests)。
4. Smart Mobile Recorder 的步骤增删改、排序和选择性回放：[Smart Mobile Recorder](https://docs.katalon.com/katalon-studio/record-and-spy/mobile-record-and-spy-utilities/smart-mobile-recorder)。
5. AI Self-healing 的截图上下文与永久变更前人工确认：[Katalon Product Roundup May 2026](https://katalon.com/resources-center/blog/katalon-product-roundup-may-2026)。
6. Playwright 软断言继续执行但标记测试失败：[Playwright Assertions — Soft assertions](https://playwright.dev/docs/test-assertions#soft-assertions)。
7. TestNG `SoftAssert` 记录失败并在 `assertAll()` 抛出：[TestNG SoftAssert Javadoc](https://javadoc.io/doc/org.testng/testng/latest/org/testng/asserts/SoftAssert.html)。
