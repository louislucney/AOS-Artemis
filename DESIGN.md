# mobile-testing（AOS × ARTEMIS）MCP 服务 — 当前设计

- **版本**：0.3.0
- **日期**：2026-11-09
- **状态**：已实现并持续维护；本文只记录**当前架构、契约与活跃决策**
- **仓库**：`src/`（TypeScript，ESM）＋ submodule `artemis/`、`design-context-bridge/`
- **文档分层**：
  - 本文：当前设计/契约/边界/未闭环项；
  - `docs/design-history.md`：旧版全文与 §13.x 实施记录（归档，不再维护）；
  - `docs/superpowers/specs/`：设计提案、复盘、专题设计；
  - `AGENTS.md`：agent 必须遵守的操作约定、命令与硬约束。

> 旧文档中的 “v0.3 待实现”、Maestro web-runner、HTTP 预留、旧测试数量等内容已过时；历史原文在归档文件中保留，仅供追溯。

---

## 1. 系统概览

mobile-testing-mcp 把三条能力收在一个 MCP 入口：

1. **设计上下文**：Figma REST/插件桥、`.pen` 解析、flows/截图/UI 契约；
2. **用例与回归**：设计→用例、Excel→用例、suite/runner、失败域与证据；
3. **真机执行**：Android（Artemis/MCP 原生）与 iOS（模拟器 idb/simctl、真机 Appium/WDA）。

部署形态：

```text
CLI（opencode / Claude Code / Cursor / …）
  │ stdio 或 HTTP（streamable-HTTP）
  ▼
mobile-testing-mcp（Node ≥20）
  ├─ 每个项目独立 Runtime（配置、LLM、store、工具代理）
  ├─ 中心面板 / 多项目 / 多主机 runner
  ├─ 设计流水线（Figma / pen / Excel 导入）
  └─ Artemis Python 子进程（Android 真机执行）
```

**双入口**：stdio 与 HTTP 共用 `createServerForRuntime()`；HTTP 每个项目独立 Runtime，中心只做路由/存储/面板。

---

## 2. 项目与配置

### 2.1 项目身份

- 定位顺序：`AOS_PROJECT_DIR` → 向上查找 `aos.config.jsonc` → 当前目录。
- `aos.config.jsonc` 的 `project.name` 覆盖台账/面板显示名；缺省用目录 basename。
- 项目配置来源优先级：**PG store > `aos.config.jsonc` > `.env`**。
- 多项目工作区：HTTP `--workspace`、面板扫描、`AOS_PANEL_PROJECTS` 白名单；服务仓库默认隐藏。

### 2.2 LLM 契约

项目 `.env` 的 LLM 变量（新名优先）：

| 新变量 | 兼容旧名 | 说明 |
|---|---|---|
| `AOS_LLM_NAME` | — | 条目名（缺省 model） |
| `AOS_LLM_MODEL` | — | 模型名 |
| `AOS_LLM_BASE_URL` | `OPENAI_BASE_URL` | OpenAI 兼容端点 |
| `AOS_LLM_API_KEY` | `DEEPSEEK_API_KEY` / `OPENAI_API_KEY` | 密钥 |

- 条目可多条，PG 保存 active 指针；切换对下一个任务生效；provider/key/baseUrl 变化会重启网关子进程（只杀直接子进程）。
- 模型目录：8 家国产厂商预设；已配置条目定时刷新 `GET {baseUrl}/models`（`AOS_MODEL_REFRESH_HOURS`，默认 12h）；模型下线自动修复（`AOS_LLM_AUTO_REPAIR=0` 关闭）。
- 非 Google provider 会自动重指 artemis 钉死的 `object_detector`/`hopper` 节点，并带精度警告。
- 密钥只存项目 `.env` 或 PG；响应只回 masked；日志不落 key。

### 2.2.1 LLM 资源池与用量记账（v1）

- **范围**：v1 只计量**中心 LLM 代理**与 Node `chat.ts`（design/pen/iOS/验证等本地调用）；本地 Android Artemis 直连厂商的请求不在范围内，继续用项目自有 key。
- **存储**：PG 新增 `llm_pool_tokens`、`llm_price_book`、`llm_usage_events`、`llm_budget_counters`、`llm_reservations`；`project_llms` 增加 `pool_token_id`/`pool_mode`(`pinned|auto`)/`pool_model`。FileStore 用 `~/.aos/ledger/llm-pool.json`（0600）存 token/价格/计数/预留，usage 写项目台账 JSONL（`AOS_LLM_POOL_FILE`/`AOS_LLM_USAGE_FILE` 可改）。没有原子预留就不宣称硬额度：PG 严格跨进程，FileStore/MemoryStore 仅单进程 best-effort。
- **归一 usage**：`base_input_tokens` / `cache_creation_tokens` / `cache_read_tokens` / `output_tokens`；不做通用 `prompt - cache_read`。OpenAI 含缓存时 `base_input = prompt - cached`，Anthropic `input_tokens` 本身是未命中，DeepSeek 用 hit/miss 映射；adapter 只做厂商差异，不内置某家价格。
- **预留与结算**：请求前用 `js-tiktoken` 估算 prompt+输出并原子预留；成功按真实 usage 多退少补，无 usage/超时/断流按估算或已收 chunk 强制入账；HTTP/JSON 错误释放，网络超时/连接重置按估算结算（provider 可能已处理）。未结算预留超过 `AOS_LLM_RESERVATION_TTL_MS`（默认 600000）由 reconciler 按估算结算（`status=settled_estimated`、`errorClass=reservation-ttl`）。**没有任何请求是免费的**。
- **流式**：只有 pool token 的 `supports_stream_usage=true` 才注入 `stream_options.include_usage`；`false`/unknown 正常转发，用量按预扣+估算/部分结算；客户端中途断开按 partial 或预扣结算，绝不悬挂 reserved。
- **预算**：默认周期 `monthly`，本位币 `CNY`（`AOS_LLM_COST_CURRENCY` 覆盖）；token 级 `max_concurrency` 默认 10；未定价模型按惩罚价 `AOS_LLM_UNPRICED_MICROS_PER_MTOK`（默认 20,000,000）预留，金额统计只用 `cost_micros_base`，缺 FX 单独计数、不混加。`pinned` 固定 token，`auto` 同模型按优先级/健康度换 token，不静默降级模型。
- **环境变量**：`AOS_LLM_COST_CURRENCY`、`AOS_LLM_UNPRICED_MICROS_PER_MTOK`、`AOS_LLM_RESERVATION_TTL_MS`、`AOS_LLM_DEFAULT_MAX_OUTPUT_TOKENS`、`AOS_LLM_IMAGE_TOKEN_ESTIMATE`、`AOS_LLM_POOL_FILE`、`AOS_LLM_USAGE_FILE`、`AOS_LLM_USAGE_RETENTION_DAYS`（默认 365，0 关闭）。
- **入口**：CLI `llm pool list|add|update|disable|bind|unbind`、`llm price list|set`、`llm usage`；只读工具 `llm_pool_list`/`llm_usage`（限当前项目）；面板运维页「LLM 资源池与用量」卡片与 `GET /panel/api/llm/pool|usage`（只读）。所有响应只回 masked key。
- **旧台账兼容**：LLM 池上线（`pool_token_id` 之前）写入的项目条目在加载台账时归一化为 `poolTokenId: null` / `poolMode: "pinned"` / `poolModel: null`；否则 `poolTokenId !== null` 会把 `undefined` 误判为"已绑定池 token"，中心 `/panel/api/runners/suite/llm` 返回 `found:false`，runner 预检报「中心未配置 active LLM」。`resolveCenterLlmCandidates` 同样按空值安全判断。
- **v1 缺口（明确未实现）**：token 行记录 `createdBy`/`updatedAt`，但服务级审计历史 `llm.pool.create/update/disable` 尚未落审计表；不要把它当成已实现。预留释放/TTL 回收也没有独立审计事件。`supports_stream_usage=unknown` 在 v1 按 false 处理（可用 `llm pool add --probe-stream` 写入 true），不做自动探测。项目绑定池 token 只覆盖中心代理与 Node `chat.ts`；Android Artemis 直连厂商仍需项目自有 key，缺失时会显式失败。

### 2.3 Figma / pen

- Figma REST：`FIGMA_ACCESS_TOKEN`；插件桥端口固定 3055，CORS 仅允许插件 iframe + loopback。
- REST 限流：有界 Retry-After、按 token 冷却、响应缓存（`AOS_FIGMA_CACHE_TTL_MS`，默认 10min）。
- `.pen`：pen CLI 托管安装；`AOS_PEN_CLI_PATH` → `AOS_PEN_CLI_DIR` → PATH；项目 `.env` 白名单透传 `PEN_CLI_KEY`/`PEN_AGENT_API_KEY`/`ANTHROPIC_*`。

### 2.4 存储

**装配顺序（强制持久）**：

```text
MOBILE_TESTING_DATABASE_URL（PG）
  → 项目文件台账 .artemis/ledger/（默认持久）
    → 会话内存（仅目录不可写时兜底，并如实标注）
```

- PG 启动自动回流：扫描本地 ledger/design 产物，幂等补 usage/regression_tasks/runs/case-sets、**web 资产**（excel/package/materials/reference/scripts；按 `kind+sha256` 去重并取最新文件名/版本，secret 标记随资产保留；已存在/归档/文件缺失只跳过不阻断）、**schedules**（保留 id/启用态/上次触发）、**task_stats/审计/项目事件/web_projects/hosts（含地址/会话/未过期设备租约）/Excel 列映射与写回/项目 LLM**（保留原 id；项目引用改绑到 PG 项目；LLM key 不落库；过期设备租约与活跃 LLM 预留不导入），以及 **服务级 LLM 池**（`llm-pool.json` + `llm-usage.jsonl`，按 id 幂等；池 token key 按池文件原样导入，计数器保留已用量、清零预留，避免幽灵租约占用预算）；资产先于任务导入，任务旧 `appAssetId`/`materialsAssetId`、Excel 映射/写回的 `assetId` 均按 `kind+sha256` 映射到 PG 既有 id，新资产保留原 id；已登记 run 从本地 `state.suiteRuns` 补裁决/Jira 单号空值（不覆盖 PG 已有裁决，保留原 `verdictAt`）；成功后写 `.artemis/ledger/.pg-sync.json`（含 `importerVersion`，版本变化会重跑全量回流；本地仍保留已从 PG 删除的任务/运行时继续用 `=assets`）；`AOS_LEDGER_AUTO_IMPORT=0` 关闭，`=assets` 只回流 web 资产与 schedules（不导 usage/任务/运行/其余台账与 LLM 池、不写合并签名），失败仅 WARN；导入的审计/LLM 用量仍受既有保留期裁剪。
- 文件台账：`state.json` 原子快照 + `usage.jsonl`/`audit.jsonl`/`journal.jsonl`；读取前重读合并（同 id 磁盘胜）。
- 快照剥离 `apiKey`/`figmaToken`；运行时按条目专属变量回填。
- 保留：审计 90 天/5 万条；usage 默认 90 天/5 万条（`AOS_USAGE_RETENTION_DAYS` / `AOS_USAGE_MAX_EVENTS`）。
- 主要表：`projects`、`project_llms`、`task_stats`、`usage_events`、`project_events`、`case_sets`/`case_set_features`、`suite_runs`/`suite_run_cases`、`regression_tasks`、`hosts`/`host_addresses`/`host_sessions`/`device_leases`、`runners`、`schedules`、`web_*`、`excel_*`、`llm_model_cache`、LLM 池 `llm_pool_tokens`/`llm_price_book`/`llm_usage_events`/`llm_budget_counters`/`llm_reservations`。
- 存量库迁移：`MIGRATIONS` best-effort；依赖新列的索引必须在补列之后创建（见历史 §13.262/§13.330）。

---

## 3. 工具面

原生工具按域放在 `src/tools/native-tools/`，server 只装配不定义；`mobile_*` schema 原样透传。主要域：

| 域 | 能力 |
|---|---|
| 设计 | `figma_extract_flows`、`figma_gap_analysis`、`figma_generate_tests`、`figma_import_assets`、`figma_export_brief`；`pen_inspect`/`pen_extract_flows`/`pen_import_*`/`pen_export`/`pen_apply_*`/`pen_agent` |
| 设计→测试 | `design_to_test`（一条龙）、`suite ui-contract`、`suite ui-semantics`、`suite ui-parity`、`suite ui-lint` |
| 引导会话 | `session create/check/run/control/show/export/recover`（本机 P0）、`POST /panel/api/sessions`（create/update-plan/regenerate-step/regenerate-plan/preflight/start/control/resolve-precondition/recover）、工作台 `?section=sessions\|session`；面板/CLI 共用 `SessionService` |
| Excel/回归 | `design_assisted_import`（映射预览）、`run_regression`、`suite run/check/calibrate/loop/flake/report/feedback`、`suite task`、`suite runner`、`suite schedule` |
| 真机 | `mobile_run_task`、`mobile_manage_task`、`mobile_get_device_state`、`mobile_inspect_trace`、`mobile_diagnose`、`aos_crashes` |
| Jira | `jira_issue_get/search/comment/attach`、`jira_evidence_post`、`verify_jira_issue` |
| 项目/LLM | `llm_list`/`llm_switch`、`llm_pool_list`/`llm_usage`（池/用量只读）、`aos_configure`、`aos_status`、`aos_usage`、`aos_event_*` |
| 面板/运维 | `GET /panel`、`GET /panel.json`、`POST /panel/api/tasks|cancel|stop|release|rerun|queue/pause|queue/resume|hosts/register|verdicts|issues`（rerun 可带 `{runId, rerunScope:'first-cause'\|'affected'}` 做定向重跑） |

**iOS 路由**：`device_serial` 是 iOS 模拟器 UDID/真机 UDID 时由 AOS iOS 后端接管（截图/层级、任务执行、manage、trace），设备解析唯一入口 `Runtime.iosDevice(serial)`。

---

## 4. 设计→用例

### 4.1 设计源

- Figma：`figma_extract_flows` → `flows.json`（屏幕/边/元素/文本 hints/provenance）+ `flow-map.md`；默认渲染截图。
- pen：`pen_extract_flows` 在无交互数据时合成流程（状态归并、画布排布、`INFERRED` 标注）；可选视觉识别（`vision`）。
- 共享设计目录：`AOS_SHARED_DESIGN_DIR`（进程 env > 项目 `.env` > config）；同机双端共享，跨主机仍用 `suite parity`/Git 同步。

### 4.2 生成用例

- `figma_generate_tests` 默认落三件套：`tests.json` + `tests.md` + `tests.xlsx`；三份同时成功或都不写。
- taskDesc 注入 `【真实数据】` 硬约束（禁止伪造页面/假数据/mock；数据须经真实请求链路）。
- `【AOS-EXPECT】`：iOS 执行器逐步确定性核对；Android 提交前剔除（仅文本 hints 供 LLM）。
- `design_to_test`：缺前置返回 needs-setup，`run` 缺省 false；显式 `run:true` 才执行，默认逐屏对比设计并回传 `ui`/`uiCoverage`。
- 验收口径：设计 `Flow/AC*`、`AC:`/`验收：` 批注或 `.artemis/design/acceptance.json` 作为硬断言期望来源；无口径沿用运行期文本（建议级）。

### 4.3 Excel 导入

- Excel → `importTestDocument`：按 **Section**（有则）或 Module 拆集；同内容幂等复用；同名文档更新以最新用例集取代。
- 可见列：用例名、步骤、预期、前置、模块、Section、**Wireframe/设计引用**、Related TC；隐藏「执行器」sheet 仍支持 `taskDesc`/`humanStepsHash`/`designRefs` 回环。
- Wireframe：换行分隔设计屏名（兼容 `)0.` 粘连），写入 `screens`/`designRefs`/taskDesc「设计引用」；URL/图片/路径不误用。
- `run_regression` 的 `columns` 可显式覆盖表头；面板 `excel_mappings` 支持 Section/Wireframe/Related TC 的预览/保存，资产导入优先复用，同模板新资产按表头兼容性复用。
- 导入响应 `design` 摘要：`available/sources/excelImages/designRefs/columns/warnings/nextAction`；有设计基线但无设计引用、有内嵌图片、有参考图无契约等显式提醒。

### 4.4 设计辅助 enrich

目标：Excel 步骤不动，设计补 `screens/designRefs/expectations/preflight`；确定性匹配优先，LLM 只处理歧义；默认 preview，不覆盖原 Excel。完整范围/数据结构/验收见：

`docs/superpowers/specs/2026-11-09-design-assisted-excel-enrich.md`

**P0 已实现（2026-11-09）**：MCP `design_assisted_import`——输入 Excel + `flows.json`/`screenIndexPath`，按**显式 Wireframe**（精确/包含/词元）做逐行映射；无 Wireframe 的行用步骤/预期文本匹配设计屏 textHints/elements，输出**结构候选**并标 `review`（不自动接受）。响应输出 `matched/review/unmapped/no-wireframe`、候选屏/id/score；mapping 报告落 `.artemis/design/enrich/`；只读预览，**不写用例集、不改 Excel**。`save:false` 不落盘；缺设计索引显式报错。

**P1 apply 已实现（2026-11-09）**：`apply:true` 生成新的 enriched 用例集（`source=imported:...+design:<fingerprint>`，不覆盖普通导入/原 Excel）；exact 映射自动写 `designRefs.nodeIds`，`allowNear` 可放开 near，`requireAllMapped` 可拒绝 unmapped/review；原 Excel 字节不变。

**ambiguous 已实现（2026-11-09）**：同名多 id（如真实索引 526 个重名屏）或 near 前二分差 <0.1 时记 `ambiguous`，`design:null`、候选全列出，**不静默取第一个**；apply 不写 ambiguous，需 overrides 人工确认（或 `llmMapping:"auto"` 从封闭候选中选择）。缓存 schema v2，旧 v1 缓存自动失效重算。

**人工确认回流已实现（2026-11-09）**：`overrides` 接受 `screen+screenId`（省略 `rowNumber`＝屏级映射，应用到所有引用该屏的行）或 `rowNumber+screen+screenId`（行级优先），匹配优先级高于 exact/near/ambiguous/unmapped（`matchedBy:"human"`）；`saveOverrides:true` 合并写 `.artemis/design/enrich/enrich-overrides.json`，后续预览/apply 自动复用；人工映射的 nodeId 也会进入 enriched 用例集。

**needs-info 已实现（2026-11-09）**：预览遇到“Wireframe 列无有效屏”返回 `needsInfo`；apply 遇到无可应用映射（`excel-mapping-no-exact`，含全 near/ambiguous/unmapped）、`requireAllMapped` 有需确认行（`excel-mapping-review`）或部分映射（`excel-mapping-partial`）时返回结构化 `needs:"info"`，不执行、不猜；部分 exact 仍可 apply，但附提醒。`allowNear:true` 时 near 视为可应用，ambiguous 仍需 overrides；`requireAllMapped` 只放行 exact（+ allowNear 的 near）。

**逐屏 delta 已实现（2026-11-09）**：映射缓存 `.artemis/design/enrich/mapping-cache.json`，按 `excelSha8 + rowHash + screen + 设计屏指纹` 复用；设计只改某屏时仅重算该屏关联行，报告 `delta {reused,remapped,added,removed}`；`delta:false` 关闭，`save:false` 不写缓存。

**LLM 歧义映射已实现（可选，默认 off，2026-11-09）**：`llmMapping:"auto"` 只对 deterministic 后仍 `unmapped`/`ambiguous` 且有候选屏的行逐行调用 active LLM；候选集封闭（只允许返回已有 candidate id），置信度低于阈值不采纳，`maxLlmCalls`（默认 20）限制调用次数；命中记 `matchedBy:"llm"` 并写回映射缓存，报告 `summary.llmMapped/llmCalls`。测试用注入 `chat`，不依赖真实网络。

**设计索引独立审计已实现（2026-11-09）**：`design_index_audit` 只读校验屏索引完整性（条目/重复 id/重名屏/空 id/短名/nodes 类型过滤/textHints 与 elements 覆盖）；显式 `screenIndexPath` 时可与 flows/ui-contract 交叉比对（id/名称重叠、只在索引/只在参考源）；可选带 Excel 输出 Wireframe 覆盖率（exact/near/ambiguous/unmapped、未被引用的索引屏）。默认落盘 `.artemis/design/enrich/index-audit.json`，不改 Excel、不写用例集、不调用 LLM。

**Android 脚本断言已实现（2026-11-09）**：Android 仍由 Artemis 执行，`【AOS-EXPECT】` 在校验前从 taskDesc 剔除；运行终态后从 `data_engine.db` 的逐步 OCR 标签（OCR 为空时回退 UI tree 文本）计算 adherence（起始屏命中、断言命中/未命中、探索达成），写入 `testSummary.adherence` 与 trace 的 `android-adherence.json`；`suite report` 读取该 artifact 输出「脚本断言」列并参与失败分类；`suite evidence` 自动把 artifact 纳入证据引用；缺 DB/OCR 显式 `observations-unavailable`/`no-ocr-labels`，不伪造命中。`--fail-on-unresolved` 可把非隔离用例未命中断言升级为 exit 2（iOS/Android 同口径；无 adherence 的旧产物不阻断）。

**Phase 1 结构化动作已实现（2026-11-09）**：`tests.json flows[]` 可携带 `actions[]` / `engine` / `engineReason`；生成器按项目 `stack` 选择 target kind（android-native `resource-id`、React Native `view-tag`、Flutter `content-desc`），仅在有标识符时生成 `tap`，`wait`/`back` 可无目标；含 explore、缺动作或 continuation/prelude 的用例显式回退 `engine:"artemis"` 并记录原因，不伪造 native。`suite check`/preflight 对 `engine:"native"` 的非法/不完整 actions 做硬门禁。**执行层未接**，当前仍走 Artemis。

**Phase 2 iOS 已接入 suite（2026-11-09）**：`src/ios/structured-runner.ts` + `case-runner` 直连；`engine:"native"` 在 iOS 上不提交 `mobile_run_task`，直接按 `actions[]` 执行 tap/type/wait + AX 可见性断言；原生失败不回退 Artemis（环境/断言失败分别归 environment/behavior-or-design）。`suite run` 逐例输出引擎（`native-ios`/`native-android`/`proxy`），trace 的 `native-ios.json`/`native-android.json` 纳入 `suite evidence`。iPhone 17 / iOS 27 模拟器端到端：`type` 中文通过、tap 用例通过 `suite run`；`type` 的 `input.kind=secretRef` 执行期解析项目 secret materials/`AOS_WEB_SECRET_*`（缺失报 `secret-unresolved:<ref>`，证据文本脱敏）。back/swipe 显式不支持；Android `engine:"native"` 由 adb 适配器复用同一 structured runner（`native-android`，不提交 Artemis；单测覆盖，真机 Phase 0/真机验收仍待设备）。运行手册 `docs/ios-structured-runner.md`。

**无 expect 步骤最低断言（2026-12-08）**：`observeStable` 不再把"两次 AX 签名相同"直接当稳定——观测含加载指示器（`type` 命中 ActivityIndicator/ProgressIndicator/ProgressBar，或整段文本只是 Loading/加载中/正在加载/请稍候）时继续轮询，静态 spinner 不得冒充稳定页；无 `expect` 的步骤动作后至少校验：① 非加载态（超时仍在加载 → 硬失败 `loading-state:still-loading`）；② 前台应用正确（`StructuredDevice.foregroundApp()`：Android `dumpsys activity activities` 解析 `mResumedActivity/topResumedActivity` 包名、iOS Appium/WDA `mobile: activeAppInfo` 取 bundleId；前台不符 → 硬失败 `foreground-lost:<实际包名>`；缺 `lockedAppPackage`、设备未实现该能力（如 idb）、读取失败/null/空白或观察树为空时，步骤和原生运行明确为 `unverified`（原因分别为 `foreground-app-unspecified`/`foreground-unsupported`/`foreground-unavailable`/`observation-empty`），停止后续动作、不增加断言失败计数）。两类错误在 `nativeFailure` 归 `environment`/medium（阻塞信号，不按行为缺陷计），硬计数进 `assertionFailures.hard`。最低校验不可用同归环境域中置信但不算断言失败：`executionVerdict=unverified`，`testSummary.unchecked` 包含未验证步骤及未执行后续步骤，保留此前通过的步骤计数；套件外层仍以未通过收口，Session cause 为 `native-minimum-check-unavailable` 并阻断门禁，步骤/证据/工作台显示「未验证」，不冒充应用缺陷或执行器异常。显式 `expect` 在场时以契约为准、不叠加最低断言；`AOS_STRUCTURED_MIN_CHECK=0` 显式关闭后保持动作执行口径，不代表做过最低校验。

**仍未实现**：Android 更底层的确定性执行层（点击/输入后的状态机断言）；当前 Android 为事后 OCR 核对 + 可选门禁，OCR 质量决定可核对性。iOS/Android Phase 2 均已接入（`engine:"native"` 直走共享 structured runner；Android 经 adb 适配器，真机验收待 Phase 0 设备）。设计草案见 `docs/superpowers/specs/2026-11-09-android-deterministic-executor-design.md`。

---

## 5. 真机执行

### 5.1 Android

- Artemis Python 子进程（`python -m mcp_server`）；LLM 基于层级/OCR/截图逐步决策。
- 执行栈：Excel → taskDesc → `mobile_run_task`/suite → Artemis；不生成 Maestro YAML，不需要 JDK/Maestro。
- 任务轨迹/截图/notes/stdout/stderr/data_engine.db 默认写 `<项目>/.artemis/traces/`。
- 设备接入：本机 USB、远程 adb（`ADB_SERVER_SOCKET`/`deviceHosts.android.adbHost`）、adb-host 小包；Windows 宿主只需 adb。
- **安装与数据安全**：任务安装包只做 `adb install -r -t`（保留应用数据），每任务至多一次；`AOS_ANDROID_INSTALL_MODE=artemis` 已停用（设置后仅告警并回退 adb）。`suite run --app-path`/MCP 的 Android `app_path` 也在套件开始前安装一次，用例内不再透传；安装冲突/降级直接失败，**绝不卸载或执行 `pm clear`**（Artemis/adbutils 的卸载兜底会清空 app 数据）。
- **键盘输入（native）**：`type` 不再重复点击输入框；`secretRef` 默认先清空（按现有值长度，最多 200）、输入后自动收键盘；`clear`/`hideKeyboard` 可显式覆盖。Android 用 `KEYCODE_MOVE_END + KEYCODE_DEL...`（一次 shell）清空、`dumpsys input_method` 确认键盘显示后 BACK；iOS Appium 用 W3C Backspace 与 `hide_keyboard`（idb 模拟器路径为可选不实现）。taskDesc/Excel 路径仍由 Artemis 的 input_text（clipboard paste/FastInputIME）驱动，不走此逻辑。

### 5.2 iOS

- 模拟器：idb/simctl；真机：Appium + WDA。
- 签名：`AOS_IOS_XCODE_ORG_ID` 必填；iOS 18+ 真机需保持 Remote XPC 隧道（`appium driver run xcuitest tunnel-creation`，AOS 只给指引）。
- **执行预检**：`suite run --task` 在装包/启动前检查真机 Appium 后端；本地 Appium 已安装但缺 XCUITest 驱动时直接失败（`appium-driver-missing`，进度 5%），不下载/安装 IPA、不占用设备；`AOS_APPIUM_URL` 直连外部服务时跳过本地 CLI 探测（由会话错误兜底）。 真机未配置 `AOS_IOS_XCODE_ORG_ID`（WDA 签名团队）同样在预检失败（`ios-signing-missing`）。
- 观察统一 `src/ios/observation.ts`；busy 降级含帧龄/陈旧标注；`mobile_get_device_state` 的 busy 缓存帧回显带机器可读标记 `stale=true|false` 与 `frame_age_ms=N`（超 `AOS_IOS_CACHED_FRAME_MAX_AGE_MS` 默认 10min 置 `stale=true，已陈旧`，响应文本明示**陈旧帧不得作为当前页面断言证据**）；diff 的 live 抓帧直接拒绝缓存帧；执行器为门面 + 分模块。
- 真机崩溃：`devicectl systemCrashLogs`；设备日志：`idevicesyslog` 实时尾采样（窗口近似 + `clockWarning`）。
- 安装：真机 `.ipa` 经 Appium `mobile: installApp`（本地路径）或 `appium:app`（URL/远程宿主下载）安装；企业证书（In-House）IPA 可直接安装，需设备先信任企业开发者证书；模拟器不支持 `app_path`，需 `simctl install` 预装后用 `locked_app_package`。
- **套件安装节奏**：`suite run` 对真机 IPA 只在套件开始前**每设备安装一次**，后续用例不再携带 `app_path`（避免逐例重装 74MB 级 IPA）；模拟器忽略 `app_path` 并告警。任务模式同一任务的多份用例集共享这次安装。 真机默认 `appium:showXcodeLog=true`（`AOS_IOS_SHOW_XCODE_LOG=0` 关闭），Appium/xcodebuild 输出落 `<项目>/.artemis/logs/appium.log`；`xcodebuild failed` 的失败信息会附带该日志位置。**任务结束清理**：`suite run --task` 结束时（含预检/版本/装包失败）关闭 iOS 真机 Appium/WDA 会话（`runtime.disposeIosWda`），避免设备长时间停留在 Automation Running；下一条任务按需重新启动。
- **不下发 IPA（TestFlight 已安装）**：面板「② 参数」可勾选「不下发 iOS 安装包」，此时不选 IPA，必须勾选确认设备已通过 TestFlight 安装；`suite task create --skip-ios-install [--expect-version <v>]` 为 CLI 等价入口。任务记录 `appInstallMode=installed`，可选 `appVersionExpected`；runner 在创建 Appium session/WDA 之前读取**真机**上已安装版本的 `CFBundleShortVersionString`/`CFBundleVersion`（iOS 17+ `xcrun devicectl device info apps --json-output -`，旧系统回退 `ideviceinstaller --format json`；模拟器不校验）。期望版本为空时只记录实际版本（显示 `-`，不阻断）；非空时逐台精确匹配（兼容 `2.0.0`、`2`、`2.0.0 (2)`），不一致/读不到/未安装分别以 `app-version-mismatch`/`app-version-unavailable`/`app-not-installed` 在跑用例前失败。任务详情显示安装方式、期望/实际版本、校验结果、版本读取时间与测试时间（`startedAt`~`finishedAt`）。
- **Appium 归属与自愈**：默认只使用托管实例（`appium --port`）；端口已被其他实例占用时**不静默复用**，自动改用后续空闲端口并在日志标注（旧实例的驱动/`APPIUM_HOME` 可能与当前 CLI 不一致）。显式 `AOS_APPIUM_URL` 或 `AOS_APPIUM_REUSE_EXISTING=1` 才复用外部实例。会话创建遇到驱动缺失/连接断开时，托管服务自动重启并重试一次；外部服务不自动重启，错误信息带实际地址与排查指引。

### 5.3 runner / 多主机

- `suite runner`：心跳 → 原子领取 → 复用 `suite run --task` → 回写；中心 PG 或 `MOBILE_TESTING_RUNNER_CONTROL_URL` HTTP 控制面 + 本地 FileStore。人工取消时先向 Artemis 发送 `mobile_manage_task stop`，并把仍为 `running` 的 iOS trace 落成 `cancelled` 终态，避免远端证据永远显示运行中。
- 跨机：中心默认项目 + tests/flows 下发；runner **不持有** provider key、中心项目路径；LLM 走中心代理（`AOS_LLM_FROM_CENTER=1`）。跨机 runner 复用中心项目登记，不在 runner host 重复建项目行；面板「去下发」与 `suite task create --host` 按该 runner 注册识别跨机项目。
- 鉴权：`AOS_RUNNER_HOST_TOKENS`/文件优先；全局 `MOBILE_TESTING_RUNNER_JOB_TOKEN` + `X-AOS-Host-Id` 兼容；中心侧 `AOS_RUNNER_SHARED_LLM=1` + `AOS_RUNNER_DEFAULT_PROJECT`。
- 共享 token：全局 token 下 Host ID 仍每机唯一；仅 `/panel/api/runners/suite/llm/proxy/*` 允许不带 `X-AOS-Host-Id`（Artemis/OpenAI 客户端只带 Authorization；项目 host 校验由 `assertLlmProject` 负责），其他控制面仍强制 host。
- 队列/租约：host 级 `queue_paused`；`claim→毒丸→devices→acquireDeviceLeases→beginExecution`；30s 续租/心跳；失联回收（超龄+离线双条件）。**主机级跨项目领取**：runner 先领本机项目，再按 host 领取其它项目里 `target_host_id` 指向该主机的 pending 任务；任务包/用例文档按任务所属项目解析，执行结果与证据写回任务所属项目（不要求在 runner 本机复制项目目录）。**跨项目取消/失联回收**：取消按 taskId 解析任务所属项目；失联回收由服务端遍历项目，并按全局 runner id 心跳判断在线，避免把其它项目注册的 runner 误判离线；中心清扫同样按全局 runner 索引判断。runner 启动脚本默认 `AOS_SUITE_CASE_TIMEOUT_MS=600000`（单用例 10 分钟，可覆盖）；超时失败提示可用该变量延长，并调用 `mobile_manage_task(action="stop")` 停止 Artemis 子任务，避免孤儿进程占用设备。
- **设备选择**：任务显式 `deviceSerial` 时只用该串号；否则每个平台选**一台**，优先 `kind=device`（真机），再模拟器/模拟机；同平台其余设备不租用、不执行。找不到匹配设备时释放回 `pending` 并记录日志。
- **定时回归主机绑定**：`ScheduleRecord.targetHostId` 可空；`suite schedule add --host <id|主机名>` 或面板 API `targetHostId` 写入。带目标主机的计划由 HTTP 中心每 30s 遍历项目触发（`AOS_CENTER_SCHEDULES=0` 关），建任务时写 `targetHostId`；runner 侧窗口 CAS 仍保留，双方以 CAS 互斥。未带目标主机的计划维持原语义，只由项目内 runner 触发，避免中心替所有项目凭空建 pending 任务。
- **跨项目任务工作区**：任务包 documents/flows 写 runner 本地 `.artemis/runner-workspaces/<taskId>/`，执行期 `designFlowsPath` 指向该工作区 flows，不覆盖 runner 所属项目的 `design/flows.json`；run 记录的 `manifestPath` 对跨项目任务存相对 runner `.artemis` 的产物路径，中心用 `claimedBy` 的 artifact base 生成清单链接。baseline 通过控制面 `GET /tasks/:id/baseline` 按任务所属项目取最近同 ref 运行；`run.recorded` 审计通过 `POST /tasks/:id/audit` 写到任务所属项目（本机存储回退本地 rootPath）。工作区按 `AOS_RUNNER_WORKSPACE_RETENTION_DAYS`（默认 30，0 关）与 `AOS_RUNNER_WORKSPACE_MAX_DIRS`（默认 200，0 关）清理非当前任务；runner 启动、每任务收尾与手工跨项目 `suite run` 结束都会执行，当前任务工作区永不删除。
- **控制面 hybrid store 覆盖**：`suite task list` 的任务列表，以及 `suite backfill` 需要的 case set 登记、已登记清单路径、按清单路径取 run、裁决/单号回写、最早登记时间都走 HTTP 数据面；runner 上不再读写本地空台账。
- **mTLS 与 Python 子进程**：`AOS_RUNNER_TLS_CA/CERT/KEY` 除 Node fetch 外，还由 `buildChildEnvForEntry` 映射为 `AOS_LLM_TLS_CA/CERT/KEY/HOST`；ARTEMIS patch 只对 `base_url` 匹配中心 host 的 httpx 客户端注入 CA/客户端证书，OCR 等外部调用保持系统信任。
- **跨机地址**：中心公开基址 `AOS_CENTER_PUBLIC_URL` 优先；缺省按 `x-forwarded-proto` + `x-forwarded-host`/`x-forwarded-port` + Host 推导，回环/`0.0.0.0`/缺端口时启动告警；runner 若发现中心是 LAN 地址但 `/llm` 代理返回回环地址会显式失败并提示设置该 env。runner 产物基址跳过回环、169.254 与常见虚拟网卡，显式 `AOS_RUNNER_ADVERTISE_URL` 校验 http(s)/非回环；bundle `configure` 不再默认 `127.0.0.1`，必须输入中心地址并拒绝回环。
- **已知边界**：`targetHostId=null` 的任务只由项目内 runner 领取；跨项目主机领取要求任务 `targetHostId` 指向该主机（面板定向或 `suite task create --host`）。跨项目任务使用中心默认项目（`AOS_RUNNER_DEFAULT_PROJECT`）的 active LLM，不读取任务所属项目自己的 LLM 池；如各项目必须用各自模型，需为该项目单独配置中心默认入口或改走本机项目 runner。
- 跨端证据：**所有终态**上传 `.artemis/remote-evidence/<taskId>/<traceId>/execution-evidence.json`（跨端安全元数据：平台/引擎/状态/失败域/复位/资料别名/计数/安全步骤摘要/ExecutionPlan 视图）；失败另附 status/stderr/stdout/native-*、最近最多 3 张 `evidence-shot-N.png/jpg`（`AOS_RUNNER_EVIDENCE_SCREENSHOTS=0` 关闭、单张 >200KB 跳过；截图可能含敏感内容）、`evidence-ax.json`（最近 ≤8 步 AX 文本摘要，secret 原值脱敏；`AOS_RUNNER_EVIDENCE_AX=0` 关闭）与 `ax-final.json`（最后观察屏完整 AX，最多 500 节点；无 ui_tree/schema 漂移时跳过），不写 taskDesc/输入值/secret；单文件 ≤256KB、整包 ≤1MB，超限按优先级裁剪（execution-evidence/ax-final 优先）而非整包拒绝，上传失败写 `logWarn` + `evidence/upload-failed` 审计；`suite evidence` 在本地 traces 缺失时回退读取，不再误报 trace 缺失。
- **测试资料占位符**：套件回归任务可挂 **secret materials**（面板「② 参数 → 测试资料」或 `suite task create --materials <id>`）；runner 通过控制面 `/tasks/:id/materials` 下载并用 `alias=value`/JSON 解析，用例 `taskDesc` 的 `<secret:alias>` 提交前替换；台账/审计保留模板、不落明文；缺 alias 按 `data-environment` 失败且不提交 Artemis。非 secret 资料不可挂。**自动注入**：勾选资料后，runner 会把未被用例显式引用的 alias 以 `【任务测试资料】` 段（label/alias/screen + `<secret:alias>`）追加到每个非 native 用例的执行 taskDesc，因此用户不需要预先改写用例；显式占位符仍优先且不会重复追加，台账仍保存原始模板。**测试邮箱自动递增**：值形如 `base+202@domain` 时，runner 按 base/domain/起始号分组，同一用例内 `reg_email`/`reg_email_confirm` 共用下一个号（+203），下一条用例继续 +204、+205…；状态落项目 `.artemis/secret-sequences.json`，源 JSON/台账不修改，避免注册用例复用已注册邮箱。
- **字段映射（native 确定性填写）**：secret JSON 可为每个 alias 附 `target`/`fallbackTargets`/`screen`；native `type` + `secretRef` 省略 target 时按映射定位，填写后回读 AX value/label 比对（密码跳过；不一致 `field-mismatch`，屏幕不符 `field-screen-mismatch`）。`suite field-map probe --device <serial>` 只读列出可编辑控件（不输出输入值）。taskDesc/Excel 路径仍只有文本替换，不承诺多字段位置确定性。
- 任务进度：`progress`（seq/phase/percent/caseId/traceId/message/errorCode）；失败证据上传（白名单/大小限制/面板链接）；失败即停。任务详情/复核队列/Jira 证据的领取方与产物基址按 `claimedBy` 跨项目解析 runner（runner 注册在其它项目时不再显示“未知执行机”或丢失证据链接）。Web/LLM 任务执行前把 Excel 生成的 `taskDesc` 落盘 `.artemis/web/jobs/<taskId>/case-plan.json`，便于追溯脚本依据。
- 失败域（确定性）：`app-defect`/`environment`/`api-error`/`data-environment`/`behavior-or-design`/`design-inference`/`case-defect`/`unclassified`；步数/token 执行预算耗尽归 `case-defect`（不冒充产品行为），屏幕标题里的 Login/Register 等文本不单独触发 `data-environment`；只有经裁决的 `app-defect` 自动建 Jira。
- **阻塞页证据与归因降级（taxonomy v2，`src/figma/blocked-page.ts`）**：Android proxy 用例轮询期间以只读 `uiautomator dump` 探测"卡住流程的页面"——系统/权限弹窗、开屏广告（可点击短文本）、网络错误页、登录墙（输入框＋登录按钮同时存在）、前台离开被测应用回 launcher；默认每 20s 一次（`AOS_BLOCKED_PAGE_PROBE_INTERVAL_MS`，下限 1s），`AOS_BLOCKED_PAGE_PROBE=0` 关闭，dump 失败仅降级不阻断执行。项目规则 `.artemis/design/blockers.json`（`disabled:[内置id]`＋`rules:[{id,kind,matcher,textPattern,packages,requireClickable,requireInput,autoRecoverText,autoRecover,owner,reason}]`，`AOS_BLOCKED_PAGE_RULES` 可改路径）可禁用/追加，非法文件回退内置并 warning。观察按规则聚合（firstSeen/lastSeen/count）写入 `SuiteCaseResult.blockedPages`、trace `blocked-pages.json` 与 `execution-evidence.json`。**无进展熔断**：探针同时计算屏幕结构签名（事件序列 sha256 前 16 位），同一签名连续达到 `AOS_BLOCKED_PAGE_STALL_PROBES`（默认 5，0 关闭）次，或前台离开被测应用连续达到 `AOS_BLOCKED_PAGE_FOREGROUND_STALL_PROBES`（默认 2，0 关闭）次，即判定执行停滞——runner 记 `fused/stall` 到 `blocked-pages.json`、用例结果带 `stalled`、`logWarn` 并立即向 Artemis 发送 `mobile_manage_task stop`，用例按 failed 收口（error 含"阻塞页熔断"），失败归因归 `environment`/`medium`（`stalled` 信号，不判应用缺陷）。**级联隔离**：用例失败且带阻塞证据（`blockedPages` 非空或 `stalled`）时，runner 先复位一次并立即复测——仍命中阻塞页才把设备判定为不可恢复：剩余用例不再执行（计入 `skipped`、不计 `failed`，`stopOnFailure`/取消语义不变），报告带 `isolation`（触发用例/规则/摘要/跳过用例 id）并 `logWarn`，批次清单同步写 `isolation` 且 gate 原因附 `cascade-isolation:N`；复位后恢复则照常继续；探测降级（dump 失败）不触发隔离；`AOS_CASCADE_ISOLATION=0` 关闭隔离（证据与归因保留）。**有限自动恢复（灰度，默认关闭）**：`AOS_BLOCKED_PAGE_AUTO_RECOVER=1` 时，仅对规则显式声明 `autoRecoverText` 的阻塞页尝试点击安全目标——系统/权限弹窗只点 `SYSTEM_PACKAGES` 内可点击按钮（允许/确定类正则），开屏广告只点可点击短文本（跳过/关闭类正则）；登录墙、网络错误、前台离开一律不处置，规则可用 `autoRecover:false` 关闭。单用例默认最多 3 次（`AOS_BLOCKED_PAGE_AUTO_RECOVER_MAX`，0 关闭），每次尝试记入 `SuiteCaseResult.blockedPageRecoveries` 与 `blocked-pages.json` 的 `recoveries`（规则/目标文本/bounds/坐标/点击成败/错误）。`ok` 仅表示点击命令成功；成功后额外做一次有界只读 dump（不追加点击或重试），`verification=confirmed` 仅当层级非空、被测包可见且未命中已知阻塞规则；仍命中任意规则为 `blocked`；dump 不可用、空层级、缺包名或被测包不可见为 `unverified`，`verificationReason` 留存原因。点击失败不复查，记 `unverified/tap-failed`；保留动作前观察/签名。确认仅表示已知阻塞清除，不表示业务目标达成；恢复轮豁免本轮停滞熔断（给恢复生效的窗口），超限后回落为只检测。除有限自动恢复、熔断与级联隔离外不做其它处置（不 back、不滑动）。归因时阻塞证据使后续失败归 `environment`（登录墙归 `data-environment`）且置信度 `medium`、reason 标注需人工复核，不再直接给高置信 `behavior-or-design`；有阻塞证据时只有被测包（`appPackage`）自身的崩溃签名仍判高置信 `app-defect`，其它包崩溃不再压过阻塞归因。**阻塞度量（P2）**：存在阻塞证据（命中/熔断/恢复任一）时 `SuiteRunReport.blockedMetrics` 输出 `{executed, blockedCases, failed, blockedFailures, recoveryAttempts, recoverySucceeded, recoveryConfirmed, recoveryBlocked, recoveryUnverified}`——`recoverySucceeded` 保留点击执行成功计数，后三项只拆分成功点击的确认清除/仍阻塞/未验证，三者之和等于成功点击数；历史恢复记录缺 verification 按未验证，不推断确认。无证据省略字段、不伪造 0 命中；`suite run`/`suite loop`、清单 `summary.blockedMetrics` 与面板批次行/详情分开展示尝试、点击已执行、已确认清除、仍阻塞和未验证；旧清单缺新计数时显示恢复未验证，不把旧 tap 计数改称确认，`suite flake` 按轮累加为 `blocked` 字段（含 `rounds`，无证据为 `null`）用于重复采样验证准确率提升。native iOS/Android 与 iOS LLM 路径暂不接探针。
- **首因线索与定向重跑（`src/figma/first-cause.ts`、`src/tasks/rerun.ts`）**：批次带隔离触发或失败时，报告/清单/面板记录**首因线索** `firstCause`（`kind: isolation|first-failure`、用例/状态/traceId/原因、失败域与置信度、阻塞页规则/摘要、停滞信息、`skippedCaseIds`）——明确是**观察值而非已证实根因**：`first-failure` 只是首个失败，其他失败须独立复核；隔离跳过的用例不算 executed，不计 passed/failed。落点三口径同源：`SuiteRunReport.firstCauses`（`suite report --task` 文本/JSON）、run manifest `firstCause`（旧批次缺失为 null，自 `isolation` 重建但不推断首因）、面板任务页「首因线索」卡与批次详情卡（旧批次显示"未记录首因线索"）。JUnit 中隔离跳过用例输出 `<skipped>`（message 含隔离原因），Excel 增「首因线索」sheet 并附指引与非根因声明；台账/清单中跳过行 outcome 保持 `pending`（`ledgerStatus: isolated-skipped`），不升为结果。**定向重跑**严格限定原批次：仅当原任务已终态、批次属于该任务、首因有效（用例确为 failed/timeout/submit-error）、原用例集/平台/设备/主机齐全时可建新任务；`first-cause` 只重跑首因用例本身，`affected` 重跑首因＋隔离跳过用例（去重，已执行过的跳过 id 拒绝）；平台/设备/主机取批次实际值（`claimedHostId` 优先），新任务写入 `deviceSerial` 绑定；**原任务、原批次结果与 gate 一律保留**，不自动触发、不扩展步伐重试、不合并为"已修复"。缺元数据（用例集/平台/设备/主机）fail closed。入口：`POST /panel/api/tasks/rerun` 传 `{taskId, runId, rerunScope}`（与 `failedOnly` 互斥，需要确认对话框）；CLI `suite task rerun <taskId> --run-id <批次id> --scope first-cause|affected [--dry-run] [--json]`（audit `action.tasks.rerun` 记 runId/rerunScope/resultTaskId）。**绑定设备硬校验**：任务带 `deviceSerial` 时 `suite run --task` 只接受该设备（单设备、serial 一致、平台匹配），其它/多设备/平台不符 exit 2，runner 自动领取同样按 serial 精确匹配，防止定向重跑落到别的设备。
- **runner 包**：0.3.0 双端；offline 包的 `runner.cmd` 会检测 `deps/win32-site-packages.zip` 并走 `setup-offline.cmd`；包契约 `npm run check:runner-bundle`。
- **设备页下载区**：右侧只保留下载入口与一句解压提示。Windows 只列 MCP runner 离线包；macOS 只列在线/离线两个 MCP runner 入口（包内含 adb，不再单列 adb-host）。setup/产物/状态说明不再常驻侧栏。设备列表：执行机按**主机**聚合，不按项目归属过滤；同一主机任一在线 runner 覆盖同 serial 的失联旧记录；全局视图操作列提示选择项目。
- **Data lease 核心（可选）**：`src/figma/data-lease.ts` 提供资源租约/释放冷却/风险等级/本地文件恢复；`AOS_DATA_LEASE_FILE` 配置后 `case-runner` 会在 case 前用**递增后的实际值**租用 email/phone/otp/card、结束后释放（`AOS_DATA_LEASE_COOLDOWN_MS`）。本地文件用 `<file>.lock` 跨实例互斥并在锁内重读（`AOS_DATA_LEASE_LOCK_TIMEOUT_MS` 默认 5000，0=只尝试一次）；活跃租约超过 `AOS_DATA_LEASE_TTL_MS`（默认 6h，0=关闭）可在下次分配时回收；同一 case 内相同值只租一次（`reg_email`/`reg_email_confirm` 共用值不冲突）。控制模式下 runner 通过 `POST /data-leases/allocate|release` 使用中心原子租约（中心 `DataLeaseRegistry` + 文件锁，租约带 taskId），控制模式优先中心。当前测试可能跳过注册/OTP，默认不启用。
- **跨端执行一致性**：`suite parity --task <id>` 只读读取 `remote-evidence/<task>/<trace>/execution-evidence.json` 的 plan/步骤可用性，输出 `comparable/not-comparable` 与原因；默认 report-only，显式 `--fail-on-not-comparable` / `--fail-on-diff` / `--fail-on-dialog-diff` 才阻断；预检弹窗内容落 `.artemis/design/system-dialogs/<taskId>.json`（runner 写本地后经控制面 `POST /tasks/:id/system-dialog` 同步中心；文件读改写带 `<file>.lock`，两端并发写不丢记录），按 title/message/buttons 跨端比较。纯评估函数在 `src/figma/execution-plan.ts`。**2026-11-16 修复**：task plan 随跨机 bundle 下发，缺失时 runner 按任务字段重建并写旁车（面板/重跑/定时/Web job/控制面创建均写旁车）；所有终态上传 `execution-evidence.json`；`suite parity --task` 文本模式与 `--json` 同口径（`--fail-*` 生效）。**仍已知缺口**：iOS 心跳 `systemDialog`；parity 已比较步数预算（两端已知且不同 → `budget-mismatch`；Android/legacy 未知 → `budget-unknown` 受限但仍可比）、不比较引擎差异；reset 四态/报告 parity 未落地。无弹窗捕获记录返回 `no-dialog-evidence`，不判一致；两端均有 clear 记录才判一致。不得据此宣称跨端条件已完全可比；证据与修复验收见 `docs/reports/cross-platform-consistency-audit-2026-11-16.md`。
- **派发前执行机覆盖门禁**：目标主机已有 runner 记录时，面板创建任务要求至少一台在线 runner 覆盖任务平台；不覆盖直接 400 `host-state`，无 runner 记录的旧部署仍交给执行期预检。runner 心跳设备带 `ready/freeDiskPct`（Android boot+df、iOS 真机 disk_usage、模拟器 ready）时，面板再按 `AOS_PANEL_MIN_FREE_DEVICE_PCT`（默认 10%）拦截未就绪/空间不足；`AOS_RUNNER_DEVICE_DIALOG_CHECK=1` 时心跳带 `systemDialog`，可用设备全部有弹窗时以 `host-alert` 拒绝派发。
- **任务执行计划旁车**：面板/重跑/定时/Web job/控制面创建任务均写 `.artemis/design/task-plans/<taskId>.json`（platforms/plans/host；iOS plan 引擎标 `ios-llm`，截图默认开）；旁车随跨机 bundle 下发；`suite run --task` 读取后校验平台覆盖与主机一致性，失败以 `host-state` 终止；缺失旁车时按任务字段重建并标 warning `plan-rebuilt:no-sidecar`——**重建仅兼容旧任务，不构成条件校验**。Web job 写旁车供审计/面板，其执行器不走 suite plan 门禁。写旁车时按 `AOS_TASK_SIDECAR_RETENTION_DAYS`（默认 30，0 关闭）/`AOS_TASK_SIDECAR_MAX_FILES`（默认 500，0 关闭）清理 `task-plans` 与 `system-dialogs` 旧 json。
- **派发前磁盘门禁**：面板创建套件任务时，若目标主机心跳带磁盘信息且剩余低于 `AOS_PANEL_MIN_FREE_DISK_PCT`（默认 10%，`0` 关闭），直接 400 `host-state`，不创建任务；自动选主机仍由执行机预检兜底。
- **宿主磁盘预检**：`suite run --task` 在环境预检阶段检查项目卷剩余空间（`AOS_RUNNER_MIN_FREE_DISK_PCT` 默认 10%，`0` 关闭）与 Android 设备 `/data`、iOS 真机数据卷剩余空间（`AOS_RUNNER_MIN_FREE_DEVICE_PCT` 默认 10%，`0` 关闭；iOS 走 `ideviceinfo -q com.apple.disk_usage`，`AOS_IDEVICEINFO_PATH` 可覆盖工具路径）；低于阈值以 `host-state` 失败，不进入用例执行。Android 先检查 `sys.boot_completed`；iOS 复位可选 `AOS_IOS_RESET_ALERTS=accept|dismiss|keep`，`AOS_IOS_BACKGROUND_BUNDLES` 可清理指定额外后台 bundle；Android 复位可选 `AOS_ANDROID_RESET_ALERTS=1` 广播 `CLOSE_SYSTEM_DIALOGS`，`AOS_ANDROID_RESET_BACKGROUND=1` 执行 `am kill-all` 清理后台。Android 预检可用 `uiautomator dump` 识别系统弹窗，iOS 预检按 AX `Alert` 类型识别：真机且配置 `AOS_APPIUM_URL`、模拟器且配置 `AOS_IDB_PATH` 时默认启用，其余默认关（`AOS_RUNNER_IOS_SYSTEM_DIALOG_CHECK=1|0` 覆盖）；Android 用 `AOS_RUNNER_SYSTEM_DIALOG_CHECK`/`AOS_RUNNER_SYSTEM_DIALOG_POLICY`。iOS 模拟器由宿主磁盘覆盖；后台残留/未知系统弹窗仍待接入。
- **复位策略 / App 内建复位**：`AOS_RESET_POLICY=fresh|app-internal-reset|reuse|none`（项目默认，缺省按 RESET_URL 推导）；任务级 `resetPolicy`（CLI `suite task create --reset-policy` / 面板 API / 面板表单）覆盖项目 env。Android `fresh` 执行 `pm clear` 后 force-stop+launch；`none` 不执行；`app-internal-reset` 缺 URL 显式失败。iOS `fresh` 显式 `ios-unsupported`（不假装已清数据），`none` 不执行。iOS `resetIosApp` 默认 terminate+launch；项目 `.env` 的 `AOS_IOS_RESET_URL` 提供入口时追加 `openUrl → wait → launch`（`AOS_IOS_RESET_WAIT_MS` 默认 1000ms）。Android `resetApp` 默认 force-stop+launch；`AOS_ANDROID_RESET_URL` 时追加 `am start VIEW → wait → launch`（`AOS_ANDROID_RESET_WAIT_MS` 默认 1000ms）。失败归 `app-internal-reset-failed`/环境域；outcome/plan 记录 `mode/capability/supported/degraded`，reset 失败/`supported=false`/`degraded=true` 进入 parity（`reset-failed`/`reset-unsupported`/`reset-degraded`）；普通 reset 不清 Keychain/数据；实际 `fresh` 仅在 Android 执行（`pm clear`），iOS 显式 unsupported。

### 5.4 Guided Session（P0，本机单用例）

- **定位与落点**：单用例的「计划可编辑 → 本机执行 → 证据/Triage」会话，面板/工作台与 `session` CLI 共用 `SessionService`。状态/事件/计划/attempt/源快照都写 `<项目>/.artemis/design/`（`sessions/`、`session-plans/`、`session-attempts/`、`session-sources/`），**会话自身不写 PG、不跨机**；`executeSuiteBatch` 的批次登记/产物仍按项目存储装配走既有 store（配置中心 PG 时写 PG）。侧车不做自动保留期清理：终态会话/事件/attempt 目录保留到人工归档删除；运行中会话不被清理。跨机回归仍用 `suite runner`/`suite task`。P0 仅单进程可见的 `running` 等待（`SessionService.wait` 只等本进程启动的 run），另一进程用 `session show`/面板轮询。
- **计划契约**：`TestPlan`（`launch|action|assert|wait|manual`，`dependsOn` 只能指向之前步骤）由 zod 严格校验；revision 单调、快照不可变，面板编辑与 `update-plan`/重生成必须带 `expectedRevision`（陈旧即拒绝）。启动参数 `expectedPlanRevision` 在 API 可选（面板总是发送）；`beginRun` 在 session 锁内重新读取快照 revision，传入时校验一致，未传时以锁内快照为准，不能绕过陈旧检查。
- **启动前就绪检查**：创建、编辑、重生成、人工确认后复用实际启动的编译与源产物门禁，合并账号/人工/复位前置；静态阻断进入 `needs-input`，`ready` 仅表示计划静态就绪，不代表设备可执行或测试通过。`session.readiness` 记录 `at/planRevision/status/issues/lossCodes`，导出 `readiness` 仅使用最后一条记录且须合法并匹配当前 revision，缺失/损坏/过期均返回 null。Goal/无源计划是规划草稿，缺可核验源 `tests.json` 不得执行，需从已生成的 `--tests/--case` 新建，不自动补造三件套。`session check` / 面板 `preflight` 显式刷新静态检查与只读宿主检查，不提交任务、不物化 attempt、不接受风险/损失；仅可编辑会话可检查，面板必传 `expectedPlanRevision`，状态与就绪/宿主记录在同一会话锁内校验 revision/可编辑态后一起写入；启动时追加宿主记录也校验 revision，旧检查不得迟到遮住新版阻断原因。宿主检查异常或设备状态未知为不可豁免硬阻断；编辑计划使旧宿主记录失效。创建/编辑仅自动做静态检查（面板 create 后额外预检一次宿主），真正 `start` 始终重新检查，不把缓存当授权。
- **编译与物化**：`beginRun` 在 session 锁内为每次 attempt 物化独立 `tests.json`（`source:"session"`，含 `plan{id,revision,engine}`）。native 只接受结构化 `actions[]`（断言以 wait-backed `expect` 表达）；带 explore 的源用例在编译前即以 `native-source-not-ready:source` 拒绝；缺 target、非法动作、依赖越界等以 `native-compile-failed` 显式失败，**不自动降级 proxy**。proxy 将 Plan 渲染为 taskDesc，并把结构化动作/断言严重度/wait 超时/依赖/manual 未确认/AOS-EXPECT 剥离等损失逐条写 `loss:<code>[@step]`，启动前必须 `acceptedLossCodes` 显式接受；历史 native taskDesc 可能保留旧 `【AOS-EXPECT】` 文本，native runner 不消费该文本。
- **执行/控制**：`start` 以 `commandId` 幂等，先按源 `tests.json` 跑既有三件套/`【真实数据】`/覆盖硬门禁（Goal 或无源计划不豁免，缺产物即 `artifact-gate` fail closed），再做 host 预检：缺设备硬失败、磁盘类风险需显式接受，人工前置未满足进入 `needs-input`。**条件式 iOS 系统弹窗预检（2026-12-08）**：host 预检对在场 iOS 设备按 suite 同口径启用（`AOS_RUNNER_IOS_SYSTEM_DIALOG_CHECK=1` 强制、`=0` 关闭；缺省真机配 `AOS_APPIUM_URL` / 模拟器配 `AOS_IDB_PATH` 才启用，避免为设备额外拉起 Appium 会话），经 `runtime.iosDevice` + AX `Alert` 读取；读到弹窗缺省阻断（检查项 `reason:"system-dialog"`，不可 risk-accept，面板/CLI 提示先在设备上关闭后重试），`AOS_RUNNER_SYSTEM_DIALOG_POLICY=warn` 降级为不阻断警告；无弹窗/不可读不产生检查项。停止经持久 `stopRequested` 由执行 owner 观测（跨进程 stop 可用）：native 保留真实结果，proxy 未完成映射 `cancelled/unverified/no-executed`。`retry-case` 只在终态可用并沿用上次 run 的风险/损失接受记录。运行中由服务端 `live` 投影当前 attempt 的步骤事件；终态才使用已落盘 attempt。**P0 无 pause/resume/retry-step/takeover/步骤注入**。
- **P0 能力**：

| 引擎 | 观察 | 停止 | pause/resume | retry-step | retry-case | takeover |
|---|---|---|---|---|---|---|
| native | step | case-boundary | 否 | 否 | 是 | 否 |
| iOS（proxy 入口 / ios-llm） | step（执行中轮询安全 trace，`step.observed` 标 `realtime:false`） | current-case | 否 | 否 | 是 | 否 |
| Android proxy | case（仅用例边界，步骤事后读取） | current-case | 否 | 否 | 是 | 否 |
| 未知/离线 | offline | none | 否 | 否 | 否 | 否 |

- **门禁与结果**：首次完整 attempt 的 gate 是发布授权，重试只更新最新 verdict，**不重算/不洗绿首次 gate**。硬断言失败总是 fail；软断言默认 `passed-with-warnings` + gate pass，`strictSoftAssertions`（CLI `--strict-soft-assertions`）升级为 gate fail。计数缺失/未知 fail closed。`unverified` 原因：`proxy-assertions-unresolved`/`manual-optional-skipped` gate pass；`manual-required-skipped`/`no-executed`/`process-restarted` gate fail；原因缺失也 fail。**断言口径不静默拍平**：taskDesc 里软/硬断言的前端文本仍为「尽量/必须」，但每个被拍平的断言在编译产物记损失码 `assertion-severity-flattened`（生成侧可见，不隐藏口径损失）；执行侧 `--fail-on-unresolved` 对未命中的脚本硬断言（【AOS-EXPECT】）exit 2——未经核对的断言不得静默 pass。
- **证据与 Triage**：`export` 为 schemaVersion 1 的确定性 Triage（不调 LLM、不建 Jira、不自愈），并带服务端 `live`（仅 running；`traceId` 只取活动 attempt 的 step/case 事件，缺 trace 保持 null，不沿用上一 attempt）、`preflight`（最近宿主预检安全摘要）与 `interventions`（stop/retry 等，attempt 内同构）。重试运行中 Triage/最近证据仍标为上一已完成 attempt，并按该 attempt 的 trace 链接；时间线只用 live 的 trace。证据来源分两层：`SessionService` 采集的 native（iOS/Android 结构化执行器）step 事件可带截图/AX；iOS LLM 的步骤来自执行中轮询安全 trace（`step.observed` 标 `realtime:false`，不是步骤控制）；trace 安全步骤摘要只保留 `index/action/status/resolvedBy`，不读取截图/AX/参数。Android proxy 只有 case 级，Triage 步骤仅来自安全 trace，不读取截图/AX，缺失由工作台显式标注，不伪造。会话导入源用例时写 `session-sources/` 快照（sha256 + `nativeReady`），损坏/不符 fail closed。
- **已知边界**：`SessionStore.savePlan` 在锁内拒绝 running/paused/终态，`updateSession` 拒绝终态复活（attempt 结果仍只由 `recordAttempt`/恢复写入）。运行中会话的跨进程恢复不自动执行，需显式 `session recover` 或面板「恢复中断会话」（`recoverInterrupted()` 只收尾其它 owner 的 running/paused 为 error/unverified）；SIGKILL 遗留的锁文件按 PID 存活检测清理。无真实浏览器/真机手工验收基线，自动垂直测试只用假设备边界（真实 `SessionService`+`executeSuiteBatch`+`runGeneratedTests`，仅结构化设备/运行时边界为 fake）。

### 5.5 连续旅程执行（v0.3.41）

- **Excel 要素识别**：无 `Wireframe` 列时从 `Test Step`/`Expected Result` 抽取动作词与引号/括号标签，对 `flows.json` 屏 `elements`/`textHints` 与入边 `element.name`/`trigger`/`textHints` 做结构拓扑候选；多候选同分记 `ambiguous` 不猜；显式 Wireframe 屏与步骤标签无匹配记 `design-step-conflict` warning（不改 Excel）；`matchedBy:"llm"` 永不自动成为 `matched`（行保持在 `review`）。
- **JourneyPlan v2**（`.artemis/design/journeys/<id>.json`）：按 Section 聚合，`Related TC` 作为依赖先后排序（被引用先执行；环/缺失引用记 warning 回退原序）；衔接类型 `stay` / `deep-link` / `walk` / `reset`；`structureFingerprint`（屏/边集合）变化拒绝派发，`visualFingerprint`（文本/bounds/渲染等）变化仅告警不阻塞；overrides（`forceReset`/`disableWalk`）存 `.overrides.json`。
- **Deep link**：`.artemis/design/deep-links.json` 配 `screenId`/`screenName → url`（重名不同 URL 不猜）作为确定性衔接首选；Android `StructuredDevice.openUrl` 走 `am start -a android.intent.action.VIEW -d <url>`；到达后必须 `screenObserver` 核验，失败/未核验回退 reset。
- **执行分层与状态安全**（`suite-runner.ts` / `case-runner.ts`）：`suite run --journey <id>` 或任务旁车 `.artemis/design/task-journeys/<taskId>.json`（跨机 `getTaskBundle` 下发 `journeyPlan`）；proxy 行禁止确定性 `walk`（仅 `stay`/`deep-link`/`reset`）；`walk` 仅 native 安全边（confirmed 边才可 tap；inferred/legacy 仅 `back`；不可逆词表禁止 tap；≤4 步；`back` > hub > 前向 tap）；经 stay/deep-link/walk 进入的用例失败时自动复位独立复跑一次，独立通过则最终通过并标「疑似状态依赖」、独立失败以独立结果为准；计划外复位后本段余下用例降级逐条复位；`SuiteRunReport.journey` 汇总 launches/stay/deepLink/walk/reset/fallbackResets/suspectedStateDependencies/caseCrashes/transitionCrashes/blockedByBootCrashLoop。
- **UI 核验**：Figma 屏结构优先（`compareFigmaStructure`：运行期文本 hints vs trace/native 文本）；Figma PNG 像素 diff 默认旁路，仅 `.artemis/design/ui-calibration.json` `figmaPixelGate:"gate"` 时参与判定（可带 `alignment.insets/ignoreRegions`）；缺图/未校准低置信保持 `unverified`。
- **Crash**：suite 每用例终态自动触发 `scanTraceForCrashes`；解析区分 App 崩溃与 `process-killed`（Android LMK/`am_kill`、iOS Jetsam）；`classifyProcessLoss` 识别 `process-vanished-no-log`；衔接窗口与用例内分别归属到 `journey.transitionCrashes`/`caseCrashes`；连续 3 次启动崩溃熔断，余下用例计 skipped 并记入 `blockedByBootCrashLoop`（不记 failed）。
- **网页**：`POST /panel/api/journeys/preview`（Excel 资产/路径 → 映射预览 + 旅程计划 + excluded/warnings）、`POST /panel/api/journeys/confirm`（`journey-unmapped` needs-info 门禁/结构 stale 409/写入 deep-links 与 overrides、`writeJourneyPlan`、按命中屏调用 `renderFigmaScreenImages`）；`POST /panel/api/tasks` 可带 `journeyId`（创建前结构校验，创建后写任务旅程旁车）。任务报告新增「连续旅程」sheet；`writebackWorkbook` 可选 `extraColumns/extraValues`（Web 结果含 journey 摘要时追加「执行｜连续旅程」，不传保持固定 8 列）。

---

## 6. 面板与可观测性

- 只读总览：`GET /panel` / `/panel.json`；`?view=compare` 多项目对比；`?section=devices|runners|events`。总览「栈」列只显示平台名（Android/iOS/Flutter/React Native/Web），不显示 Kotlin/Java/Swift 等源码语言后缀；存储/服务依赖/构建徽章只在异常时显示。新增项目使用原生模态对话框（`?new=1` 自动打开），不再在页面底部折叠；应用包名可选；默认大模型从全局 LLM 池（按 provider/model 去重，含各自默认 key）中选择，创建时把池内模型复制到新项目 LLM 池并把选中的设为 active（key 不下发页面）。弹窗打开时暂停总览自动刷新；提交中禁用按钮并显示「创建中…」，关闭弹窗中止未完成请求，避免重复建项或关闭后仍跳转。
- 项目发现：默认 `AOS_PANEL_PROJECT_DISCOVERY=marker`——只认 `aos.config.jsonc`、`.artemis/design/tests.json`、`.artemis/design/flows.json`，或台账 `state.projects` 中确实登记该 root；**空 `.artemis/ledger/state.json` 不算项目**（避免误跑目录变重复项目）。
- 主机/执行机：`hosts`、`runners`、`device_leases`、`host_addresses`/`host_sessions`；面板设备/执行机区块。
- 任务：任务台账、实时进度、取消/释放/重跑、队列暂停；产物只读服务（`.artemis` 范围，可选令牌）。
- 引导会话：`?section=sessions` 列表（新建表单：goal 或 tests+case、设备、引擎；含「恢复中断会话」）与 `?section=session&id=<id>` 工作台；写动作 `POST /panel/api/sessions`（create/update-plan/regenerate-step/regenerate-plan/preflight/start/control/resolve-precondition/recover）走同源校验、角色闸与 `session.*` 审计，viewer 只读。面板 create 后自动记录一次宿主预检；工作台展示静态阻断、检查时点与版本，提供「重新检查」，静态/宿主缺记录或阻断时禁用开始，接受风险/损失不能绕过静态阻断；viewer 可看原因但不可检查或接受。新建目标草稿与源用例互斥，前后端均拒绝混填。工作台按 `preflight.checks` 展示可降级风险（`insufficient-disk`/`unavailable`）逐项勾选与不可豁免硬阻断，start 提交 `acceptedWarnings`；有损启动另需逐项勾选损失代码。按钮只按 P0 capability 渲染（无暂停/继续/单步重试/接管）；运行中时间线消费服务端 `live` 投影（不猜测已完成 attempt），proxy 明确标注「事后步骤」，缺失证据显式标注、不伪造实时画面；轮询只在 running 启用，跨进程停止靠持久 `stopRequested` 由执行 owner 确认。
- 产物浏览：浏览器（`Accept: text/html`）打开日志/文本/JSON/Markdown/目录得到带返回导航的只读查看器（复制/原始/上级/返回任务）；**所有错误也渲染 HTML 错误页**（文件缺失、越权、类型不支持），非浏览器请求仍保持 JSON/原始内容；任务页仅在证据目录实际存在时显示「查看失败证据」，否则标注「失败证据未上传」，不再产生 404 死链。
- 新建测试 landing：提供「新增测试」（页内上传 Excel 用例文档，先检查设计索引，可选 Figma/.pen 设计增强或普通导入）与「套件回归」（用已有用例集执行）两个入口；套件回归进入下发向导，测试资产统一管理仍在测试资产页。项目内进入套件回归时项目已固定，⓪ 只保留执行主机选择（单机/单主机显示静态主机），不再重复提供项目下拉；仅未带项目的全局下发页才显示「主机与项目」联合选择。切换执行主机时导航保留当前项目，不静默清空。③ 预览只展示所选主机的执行机状态与设备：失联时只提示排队、不声称设备可用，也不列其他主机的执行机候选；跨机 runner 目录提示仅在该执行机在线时展示。派发校验：执行机按主机识别（同主机其它项目的 runner 也计入），全部离线但已上报所需平台 → 允许入队（pending，等待上线领取）；仅当在线执行机不覆盖平台时才拒绝。
- 下发向导：安装包下拉始终列出该项目的全部 `package` 资产（选项带 `data-platform` 与 `（ios/android）` 标注），勾选目标端时前端**即时**隐藏/禁用不匹配项，不需要先点「刷新预览」；创建任务时后端仍校验 APK↔Android、IPA↔iOS，防止绕过。iOS 增加「不下发 iOS 安装包」勾选：选中后隐藏/清空 IPA、显示 TestFlight 提示与必选确认、可选期望版本；未勾选且未选 IPA 时后端拒绝（CLI 保留旧行为，按设备已安装处理）。**默认值自适应**：无显式参数时沿用该项目最近一条回归任务的平台、应用包名、测试资料、期望版本与 iOS 安装方式；没有历史时按所选执行机上报的设备平台；仍无则回退 Android。选择 IPA/APK 时前端自动勾选对应平台（不清除另一端）。服务端推导出的默认值纳入 `formSignature`/`previewId`，首次打开不会被误判为过期。
- 资产：Excel/安装包/测试资料/参考图版本化；支持「归档」（`archivedAt`，默认隐藏、不可再选，历史任务仍可读，可恢复）与「彻底删除」（仅未被任务/映射引用；共享 `storagePath` 保留文件，secret 资料 unlink 明文；被引用返回 409 + 清单）。
- 测试资产：Excel/安装包/资料/参考图统一版本化；**本地注册项目（非网页创建）也可上传/保存映射**，归档项目拒绝写入；按 kind 校验扩展名/大小，secret materials 落盘 0600。Excel「导入用例库」先做设计预检：检测 Wireframe 与 `flows.json`/`ui-contract`，有索引时可选「设计增强导入 / 普通导入」，显示 exact/ambiguous/unmapped 覆盖；无索引或点「更换设计来源」时进入统一设计来源选择——**Figma URL 与 `.pen` 文件是等价适配器**，都经提取产出同一 `flows.json`，再回到同一映射预览；也可选择无设计稿普通导入。Figma/pen 提取走后台 job（`202 + jobId` 轮询，面板显示已用时长），不阻塞 HTTP 请求。
- 统计：`aos_usage` / `usage` CLI / `/usage`+`/usage.json`；调用量/耗时是成本代理，不是计费。
- 事件：`project_events`（run/case/artifact/log/feedback.request）；`aos_event_report/aos_events/aos_event_poll`；面板事件页只读。
- 日志：`<项目>/.artemis/logs/mobile-testing-mcp.log`（工具审计/usage 互链/启停/崩溃）与 `artemis-child.log`。

---

## 7. 安全

- 密钥只存项目 `.env` 或 PG；工具响应 masked；日志不落 key；快照剥离 key/token。
- HTTP：可选静态 `MOBILE_TESTING_HTTP_TOKEN`、命名用户 `AOS_HTTP_USERS`/`AOS_HTTP_USERS_FILE`（角色 viewer/dispatcher/maintainer/admin；token 只存 SHA-256；文件 mtime 热加载）；非 loopback 无令牌拒绝启动（`AOS_HTTP_ALLOW_INSECURE=1` 显式放行 + WARN）。
- TLS/mTLS：`AOS_HTTP_TLS_CERT/KEY`、`AOS_HTTP_TLS_CA` + `AOS_HTTP_MTLS=1`、CRL、热加载；TLS 上 HTTP/2 + HTTP/1.1；OCSP 由前置代理。
- runner 不变量：不持有 provider key/中心项目路径/中心内部 baseUrl；`/llm` 只返回中心代理 URL + `apiKey:null`；项目解析只在中心。
- 文件/命令：artifact 路径限制 `.artemis`；上传大小/文件名/类型校验；不执行不可信脚本。

---

## 8. 测试与验收

### 8.1 自动测试

- `npm run build`、`npm test`（构建后 `node --test test/*.test.js`）、`npm run lint`、`npm run test:types`、`npm run bundle:mcp-runner`、`npm run check:runner-bundle`。
- 单测不依赖真实 PG/设备/外网：SQL 用 `pg-mem`，artemis 用假子进程，Figma REST 不打网；合同测试覆盖 runner 包/HTTP auth/迁移顺序等。
- Guided Session 垂直验收（`test/session-service.test.js`、`test/session-workbench.test.js`、`test/suite-run-manifest.test.js`）覆盖：native 编辑→软警告→证据→重试保首次 gate；iOS LLM 增量步骤与 proxy case-only；SessionService→批次执行器转发（source/registration/session 上下文/回调/软门禁/retry）；面板损失接受→执行→工作台能力；session 清单保留 attempt 登记与严格软门禁原因（清单由 batch 层测试，不把转发测试当作清单测试）。另有真实链路垂直：真实 `SessionService`+`executeSuiteBatch`+`runGeneratedTests`，仅结构化设备边界用 fake，覆盖 running live/证据链接/首跑 gate/retry。
- `test:file`/`test:name` 可单文件/名称过滤；覆盖率用 `test:coverage`。

### 8.2 真机验收（manual）

- 设备接入按 `docs/device-access-and-execution.md`；Android 先 `doctor`，iOS 真机先 Appium/WDA/隧道。
- 0.2.6 runner 交付闸门（P0）：
  1. 干净 Windows 解压 → `setup.cmd`/`runner.cmd` 走内置依赖；
  2. `configure.cmd` 只填中心 URL/token/host；
  3. 60s 内面板显示主机在线；
  4. 单任务下发、面板进度、App 动作、trace/结果回写；
  5. 失败注入 180s 内 failed/typed error；
  6. 回归可用另需：同一用例 5 次一致、每条用例至少 1 条可核对断言（Android 事后 OCR/UI tree adherence 已接；更底层状态机执行层未实现前不宣称确定性硬校验）。
- 0.2.6 端到端全绿证据仍待补；0.2.5/历史失败域/原因见 `docs/superpowers/specs/2026-11-08-android-runner-delivery-retro.md`。

### 8.3 当前未闭环

- Figma 大文件/flow board：`figma_extract_flows` 已支持 `nodeId`/URL `node-id` 走 `/files/:key/nodes` 仅取节点子树；新增 `figma_list_frames`（REST `?depth=2`）列出页面/顶层画板，面板先选范围再提取，避免整文件下载。剩余：提取后台 job 化/进度、跨页合并。
- 设计辅助 Excel enrich：链路已闭环（needs-info/overrides/ambiguous/delta/索引审计）；Android 已接事后 OCR 脚本断言（`--fail-on-unresolved` 可选门禁），更底层的确定性执行层 Phase 1（结构化 actions 契约/生成/校验）已实现，Phase 2 原生 runner 已实现（共享 structured runner + adb 适配器，单测覆盖；Phase 0 真机 Spike/验收仍待设备）；设计草案见 `docs/superpowers/specs/2026-11-09-android-deterministic-executor-design.md`。
- 面板设计增强导入：面板「导入用例库」仍是普通 Excel 导入，不检测 Wireframe、不提示设计索引/覆盖率，也不支持在线上传/解析 Figma/pen；设计增强只能走 MCP `design_assisted_import`。需先决定面板导入用「已有 flows/ui-contract」还是「在线上传/解析设计源」。
- 确定性：LLM 规划的 5 次一致性/失败域校验尚未在真实批次上完成；`suite flake`/quarantine 已有工具。
- Guided Session P0：本机单进程/单设备闭环已实现；未闭环项为 PG/跨机持久、自动跨进程恢复（仅显式 recover）、步骤级控制（pause/resume/retry-step/takeover）、AI Triage/自愈、真实浏览器/真机手工验收。native Android/iOS 结构化执行器有活动步骤与截图/AX；iOS LLM 只有执行中安全 trace 轮询（`realtime:false`），Android/iOS proxy 只有 case 级观察且安全 trace 不读截图/AX。
- Token/成本预算：v1 已实现（token 池/价格表/原子预留/用量报表，见 §2.2.1）；剩余为服务级审计历史与跨进程 FileStore 严格额度。

---

## 9. 历史与维护

- 历史全文（含旧 §13.x 实施记录）：`docs/design-history.md`。
- 新决策写入本文；不要再把逐条实施日志追加到本文。需要追溯时按标题/编号搜索归档。
- 变更用户可见用法时同步 `README.md`；变更 agent 操作约定时同步 `AGENTS.md`；专题设计/复盘放 `docs/superpowers/specs/`。

### 9.1 最近关键变更（2026-11–12）

| 日期 | 变更 | 去向 |
|---|---|---|
| 11-06 | Android 执行从 Maestro 转向 MCP 原生；移除 Maestro runner/脚本生成 | 归档 §13.317 |
| 11-08 | runner 0.2.3：进度/失败证据/失败即停；0.2.4 代理绕过 | 归档 §13.328–329 |
| 11-09 | runner 0.2.5：offline `runner.cmd` 自动使用内置依赖 | 归档 §13.331 |
| 11-09 | Excel 导入检测设计上下文/内嵌图片；Section/Wireframe/Related TC；面板模板映射 | 归档 §13.332–333 |
| 11-09 | 面板工作区发现：空台账不再算项目，修复同名重复行 | 归档 §13.334 |
| 11-10 | runner 0.2.6：iOS structured runner 接入 suite；Phase 1 actions 契约；Android Phase 2 未实现 | 本文 §4.4/§8.3 |
| 11-11 | LLM 资源池与用量记账 v1（原子预留/价格/流式计量/CLI/面板只读） | §2.2.1 |
| 11-13 | iOS 不下发 IPA（TestFlight 已安装）+ 可选期望版本运行前校验；任务记录安装方式/版本/测试时间 | §5.2/§6 |
| 12-07 | Guided Session P0：可编辑 Plan、native/proxy 编译物化、本机 attempt/gate/证据/Triage、面板工作台与 session CLI | §3/§5.4/§6/§8 |
| 12-08 | 阻塞页只读检测＋无进展熔断＋级联隔离＋有限自动恢复＋失败归因降级（taxonomy v2），消除卡住页面引发的级联高置信误报与长时间空转 | §5 失败域 |
| 12-08 | P2 口径可信度：阻塞度量闭环（报告/清单/面板/flake 三口径同源）＋缓存帧 `stale`/`frame_age_ms` 机器可读标记（陈旧帧不得作当前页断言证据）；断言拍平损失码与 `--fail-on-unresolved` 明文口径 | §5 失败域/§5.2 |
| 12-08 | 评审第 6 条：native 无 expect 步骤最低断言（非加载态 + 前台应用，`loading-state`/`foreground-lost` 归 environment）＋guided session 启动条件式 iOS Alert 预检（`system-dialog` 阻断可 warn 降级） | §4.4/§5.4 |
| 12-09 | 首因线索（观察值非根因，报告/清单/面板/JUnit/Excel 同源）＋定向重跑严格限定原批次（原用例集/平台/设备/主机，`first-cause`/`affected` 范围，显式确认、不自动触发、原结果保留、缺元数据 fail closed）＋`suite run --task` 绑定设备硬校验 | §5 失败域/§6 |
| 12-26 | 连续旅程 v2：Excel 结构拓扑匹配（无 Wireframe）、Related TC 依赖排序、deep-link 衔接与安全 walk、续跑失败独立复跑/疑似状态依赖、计划外复位降级、Figma 结构优先 UI 核验与校准门禁、Crash 自动扫描/进程被杀分类/启动熔断、双指纹门禁、网页 journey preview/confirm 与任务旁车/bundle/报告 sheet | §5.5/§4.4/§5.2/§6 |
