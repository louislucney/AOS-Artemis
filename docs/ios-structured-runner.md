# iOS 最小结构化动作 runner（Phase 2，已接入 suite）

> 关联：`docs/superpowers/specs/2026-11-09-android-deterministic-executor-design.md` §7.1
>
> 模块：`src/ios/structured-runner.ts`
>
> 脚本：`scripts/ios-structured-runner.mjs`

## 能力

不使用 LLM，按 `tests.json flows[].actions[]` 在 iOS 上执行：

- `tap`：按 `resource-id` / `view-tag` / `content-desc` / `semantics-label` / `text` / `point` 解析目标
- `type`：点击目标后 `inputText`（模拟器非 ASCII 走 `idb set-value --api ax`）；`input.kind=secretRef` 时执行期按 ref 解析项目 secret（`suite run` 与独立脚本同源：项目 secret materials + `AOS_WEB_SECRET_*`；alias 大小写不敏感，缺失显式失败 `secret-unresolved:<ref>`，证据文本以 `***` 脱敏，含 iOS 逐字分隔回显）
- `wait`：等待后观测
- 每步动作后读取 AX 树，过滤屏外/零尺寸节点，校验 `expect.screen/hints/absent`
- **无 expect 步骤的最低断言**（`AOS_STRUCTURED_MIN_CHECK`，默认开）：观测含加载指示器（ActivityIndicator/ProgressBar 或 Loading/加载中/请稍候文本）时不把"两次 AX 签名相同"当作稳定——静态 spinner 继续轮询到超时，仍加载则硬失败 `loading-state:still-loading`；case 带被测应用包名时比较 `foregroundApp()`（iOS Appium/WDA `mobile: activeAppInfo`、Android `dumpsys activity`），不符硬失败 `foreground-lost:<包名>`。两类错误归 `environment`/medium，不按行为缺陷计。缺被测包名、idb 未实现前台读取、读取失败/空值或观察树为空时，步骤与运行标为 `unverified` 并停止后续动作，断言失败数不增加；suite/Session 门禁不通过，工作台显示「未验证」。显式 `expect` 不叠加最低校验；`AOS_STRUCTURED_MIN_CHECK=0` 仅在 suite 中显式关闭最低校验。

明确不支持（Phase 2 原型）：

- `back` / `swipe`（iOS 能力不同，先显式失败）
- 探索步骤、continuation/prelude

## 运行

### 直接跑单例

先启动并安装目标应用，确保用例的 `engine:"native"` 且 `actions[]` 完整：

```bash
node scripts/ios-structured-runner.mjs \
  --project /Users/louis/Documents/AOS/ESSO-GU \
  --case TC_000001 \
  --device <simulator-udid> \
  --json
```

输出逐 step 状态（含 `warning/skipped/unverified`），通过退出码 0，断言失败为 1，执行错误或未验证为 2。独立脚本未提供被测包名参数，无 `expect` 的步骤会标为未验证；需要前台校验时使用 `suite run --app <bundleId>`，或在用例中声明业务 `expect`。

### suite run

`engine:"native"` 的 iOS 用例在 `suite run` 中直接走 structured runner，不提交 `mobile_run_task`：

```bash
node dist/cli.js suite run \
  --project <dir> \
  --device <simulator-udid> \
  --case <caseId> \
  --no-save --no-api-errors
```

- 原生失败不回退 Artemis。
- 逐例输出「引擎 native-ios」；trace 的 `native-ios.json` 纳入 `suite evidence`。
- `environment` 类失败（idb/HID、设备、WDA）计入 `failure.domain=environment`。
- 断言失败/目标问题计入 `behavior-or-design` 或 `case-defect`；`loading-state`/`foreground-lost`（最低断言命中）计入 `environment`（中置信，阻塞信号）。
- Android 的 `engine:"native"` 由 adb 适配器复用同一 structured runner（`native-android`，真机 Phase 0 验收待设备）。

## 已验证

iPhone 17 / iOS 27 模拟器（Xcode 27.2）：

| 指标 | 结果 |
|---|---|
| AX 快照预热后 p95 | 157ms |
| 中文输入 `set-value --api ax` p95 | 192ms |
| 中文输入成功 | 5/5 |
| 结构化 actions 端到端 | `type` 目标 text「搜索」→ 输入「中文测试 AOS」→ expect 命中，status=passed |

端到端用例不经过 LLM：tests.json `engine:"native"` + `actions[]`，脚本直接执行目标解析、tap/type、AX 可见性断言。

## 真机 WDA Unicode Spike 前置

当前物理设备 `HenryiPhone` 在 `devicectl` 中为 `unavailable`，USB 未连接，且没有 Remote XPC 隧道；因此真机 Spike 尚未执行。连接设备后按以下顺序：

1. USB 连接、解锁、信任此电脑，开启 Developer Mode
2. 项目 `.env` 配置 `AOS_IOS_XCODE_ORG_ID`（真机签名团队 ID）
3. 确认 Appium + xcuitest driver 已安装
4. iOS 18+ 建立并保持隧道（独立常驻进程）：
   ```bash
   sudo appium driver run xcuitest tunnel-creation
   ```
5. 准备一个 `engine:"native"` 的 `type` 用例（目标输入框 + 中文文本），运行：
   ```bash
   node scripts/ios-structured-runner.mjs \
     --project <ios-project> \
     --device <physical-udid> \
     --case <caseId> \
     --json
   ```

判定：

- 中文输入成功 → WDA 路径可用
- `typeText` 报错/乱码 → 记录 `environment` 失败，后续评估 WDA setValue / pasteboard 方案
- 不要用模拟器结果替代真机结论

## 边界

- 当前脚本通过 `Runtime.iosDevice` 解析设备：模拟器走 idb/simctl，真机走 Appium/WDA（需要隧道/签名配置）。
- 真机 WDA `typeText` 对非 ASCII 有限制，需单独真机 Spike；`src/ios/appium/facade.ts` 已显式提示。
- 已接入 `suite run` / `case-runner`；`mobile_run_task` 的普通任务路径不变。
- `actions[]` 生成依赖 Phase 1 的 `screen-map`/code identifier；没有标识符的用例仍走 Artemis。
