# Agent Note: ACP 能力缓存、轻量预热与瞬态启动状态

Status: implemented

[English](2026-12-28-acp-startup-cache-prewarm-and-status.md) | 中文

## 问题

此前打开 ACP 对话时，必须等待完整的 CLI 进程启动、`initialize` 握手以及 `session/new` 或 `session/load` 完成，输入框才能展示模型与权限选项或允许发送消息。冷启动链路还存在多次串行 `mise ls --json` 查询、带 `AbortSignal` 时未复用 `shellEnv` 并发请求、`bypassPermissions` 仅支持启动参数时重复拉起两次进程、后台 `listModels` / 用量探测与前台发消息争抢、最后一个对话关闭后立即销毁共享 ACP 进程，以及消息发出后缺少连接/恢复进度反馈等问题。

## 决策

在严格保持 [ACP 边界封装契约](2026-12-07-local-runtime-acp-encapsulation.md) 的前提下，分四层加速 ACP 启动并解耦未连接时的输入框控制：

1. **持久化 ACP 能力缓存（`local_agent.acp_capabilities`）**：`AcpCapabilityCache` 以非敏感 SHA-256 启动指纹为键，将数据写入 `MainPersistCacheSchema`（LRU 上限 64，自动剔除 `liveOnly` 配置项，内容未变化时跳过写盘）。未连接时 `buildAcpIdleSessionView` 直接填充 `cachedInfo`（首次无缓存时回退静态权限模式），支持零等待直接发送以及离线切换模型、思考档位、权限和配置项，落盘后在连接建立时自动对齐。缓存确认 `bypassOnlyViaLaunch` 时直接一步带参数启动。管理页操作也会同步刷新缓存：`ai.local_agents.models` 在保留已验证权限与配置项的同时回填或更新缓存模型列表；登录、登出、检查失败、版本变更、CLI 安装/升级/卸载及禁用智能体时会失效旧缓存并向已打开的空闲会话广播最新视图；`ai.local_agents.detect` 手动重新检测会绕过 30 s `mise ls` 缓存。
2. **消息列表内瞬态连接状态（`data-runtime-status`）**：在 `openTurnStream` → `ensureConnection` 期间，`AgentSessionRuntimeService` 通过 `part-add` / `part-put` 实时推送 `launching`、`handshaking`、`resuming`、`rebuilding`、`creating` 和 `configuring` 阶段到 `MessagePartsRenderer`（`liveLayout` 侧路订阅）与 `PlaceholderBlock`（100 ms 延迟），并在 `admitTurn` 前以 `data: null` 清除。`PersistenceBackend` 与 `ReplyLedger` 在持久化前剔除 `data-runtime-status`。
3. **方案 A 轻量预热、共享池 Linger 保活与前台抢占**：打开交互式 ACP 会话时调用带 `prewarmOnly: true` 的 `ai.local_agents.set_session_interactive`，仅执行进程拉起与 `initialize` 而不调用 `session/new` 或 `session/load`（`AcpWarmProcessPool`，每 Agent 上限 1、全局 LRU 上限 2、120 s 空闲 TTL；跳过尚未落盘的延迟系统工作区）。`desktopRuntimePool` 为兼容的共享 ACP 进程保留 120 s 空闲 linger 窗口，对 [桌面运行时共享](2026-12-23-desktop-runtime-sharing.md) 作出补充。`AcpRuntimeCoordinator` 在前台启动时抢占取消同作用域的后台 `listModels` 与订阅用量探测，并限制并发握手数。
4. **CLI 解析与握手流水线加速**：`shellEnv.getRawShellEnv(signal)` 复用在途 login-shell 加载且单次调用取消不污染缓存；`BinaryManager.listMiseInstalls` 为 `mise ls --json` 增加 30 s 内存缓存、在途去重与变更失效；`runtimeDependency` / `cliProgram` 将工具快照合并为单次批量查询；`LocalRuntimeDriver` 与 `AcpConnection` 并行准备工作区、提示词变量和 adapter 导入，并将浏览器租约获取与进程启动/`initialize` 重叠执行。

## 考虑过的替代方案

- **提前完整预热 `session/new`**：已放弃，因为提前打开未使用的会话会在本地磁盘或远端 CLI 产生孤儿会话、消耗后端配额，并破坏延迟系统工作区语义。
- **不做预热（纯发消息懒连接）**：已放弃，因为即便用户已打开会话，冷启动进程 + `initialize`（真实 CLI 耗时 500 ms–6.6 s）仍会阻塞首条消息发送。
- **将 `data-runtime-status` 持久化进 SQLite**：已放弃，因为启动阶段仅属于瞬态 UI 反馈，不应污染历史会话记录与搜索索引。

## 影响

- 空闲 ACP 会话在跨重启后也能以 0 ms 渲染缓存的模型、思考档位与权限模式，离线切换会持久化并在建连后对齐；CLI 新增模型会在下次活跃连接被动刷新缓存后出现。
- 预热与 linger 保活的 ACP 进程最多在内存中空闲驻留 120 s（全局预热进程上限 2 个），修改设置或退出应用时会立即回收。
- 尚未落盘延迟系统工作区的新建会话会跳过后台预热以维持延迟建目录语义，已有会话及绑定项目目录的会话可命中 `warmHit: true`。

## 验证

- AC1 — `acpConnectionOptimization.test.ts`（5/5）与 `connections.test.ts`（bypass 与预热用例，2/2）验证 `MainPersistCache` 持久化、非敏感哈希键、`liveOnly` 剔除、按模型恢复思考档位、启动期 bypass 单次启动、`AcpRuntimeCoordinator` 抢占、`desktopRuntimePool` linger 以及 `AcpWarmProcessPool` 认领/LRU/清理。
- AC2 — `AgentSessionRuntimeService.workspace.test.ts`（60/60）、`acpPermissionPolicy.test.ts`（11/11）、`TopicMessageProjection.test.ts`（8/8）、`LocalAgentModelControl.test.tsx`（14/14）、`PlaceholderBlock.test.tsx`（1/1）、`MessagePartsRenderer.test.tsx`（`prompt progress placeholder wiring`，含 `liveLayout` `data-runtime-status` 共 6/6）与 `acpBoundary.test.ts`（8/8）验证离线控件、瞬态状态渲染/剔除及 ACP 边界封装。
- AC3 — 隔离桌面 Electron 实机验证（`CS_DEV_PROFILE_ROOT=.context/verification/acp-verify/profile`，基于确定性 `mock-acp-peer.mjs` 并跨完整重启）确认 0 ms 缓存模型/档位显示、离线切换模型（`Fast Model` → `Pro Model`）发消息生效、`warmHit: true`（`spawnAndInitMs: 1 ms` 对比冷启动 `582 ms`）且发送前零 `session/load`，以及消息列表实时显示 `正在恢复会话…` / `正在连接智能体…` → `正在创建会话…` 并在回复后清除。
- AC4 — macOS 本机真实 CLI 基准（`mise ls --json`、`opencode acp`、`copilot --acp --stdio`）：合并后 `mise ls` 从 42.6 ms（3 次串行）降至冷查 12.3 ms（-71.2%）与 30 s TTL 命中 0.05 ms（-99.9%）；`opencode acp` 从冷启动 1063.2 ms 降至预热 312.2 ms（-70.6%）与 linger 复用 5.4 ms（-99.5%）；`copilot --acp --stdio` 从冷启动 5255.1 ms 降至预热 4690.9 ms（-10.7%）与 linger 复用 1251.7 ms（-76.2%）；缓存命中启动期 `bypassPermissions` 消除第二次启动（-50%）。
