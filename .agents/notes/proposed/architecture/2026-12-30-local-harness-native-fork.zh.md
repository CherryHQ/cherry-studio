# Agent Note：本地 Harness 原生 Fork 能力接入

Status: proposed

[English](2026-12-30-local-harness-native-fork.md) | 中文

## Problem

内置运行时（`pi-durable` 与 `claude-code`）已经通过 `AgentSessionRuntimeDriver.fork` 和 `isForkCheckpoint` 支持无损的原生会话 Fork 以及原地编辑重发（edit-and-resend）。但所有由 `LocalRuntimeDriver` 驱动的本地 Harness（`type = 'local'`：本地 Claude CLI、Codex App Server、Google Antigravity / Kiro / OpenCode 等 ACP Agent，以及 Cursor SDK）目前均未实现 `fork` 与 `isForkCheckpoint`。

因此，所有本地 Harness 的 Fork 都会落入 [任意消息边界 Fork 与原生上下文重建](../../implemented/feature/2026-12-26-arbitrary-message-fork-with-rebuild.md) 的重建兜底路径：子会话发布时不带任何 `agent_session_context` 行。打开子会话后界面立即显示同 Agent 的 `ContextHandoffDivider`（例如 `Google Antigravity → Google Antigravity`），并在首次发送时新建一个原生会话、注入有损的参考历史（工具输出截断为 1,500 字符、错误截断为 256 字符，且丢失原生压缩状态）。

## Current behavior and evidence

| Harness（`runtimeKind` / `protocol`） | 底层原生协议能力（已实测验证） | Cherry Studio 当前行为 |
| --- | --- | --- |
| 内置 `pi-durable` | `tx.forkConversation` 支持任意 entry checkpoint | 已支持原生 Fork 与原生编辑重发。 |
| 内置 `claude-code` | `sdk.forkSession` 支持按 `messageUuid` 截断 | 已支持原生 Fork 与原生编辑重发。 |
| `local` / `claude` | 与内置 Claude 共用 JSONL 存储及 `sdk.forkSession` | `LocalClaudeConnection` 继承自 `ClaudeSdkConnection`（后者已构造 `ClaudeForkCheckpoint`），但 `LocalClaudeConnection.completedTurn()` 丢弃了 `event`（`forkAnchor`），且 `LocalRuntimeDriver` 未实现 `fork` / `isForkCheckpoint`。 |
| `local` / `codex` | `codex app-server` 的 `thread/fork` 支持 `threadId`、包含式的 `lastTurnId`、`beforeTurnId`、`cwd` 以及 `excludeTurns: true`（0.145+） | `packages/agent-runtime-codex` 已定义 `ThreadForkParams` 并在 `/fork` 命令中调用 `thread/fork`，但 `CodexSession` 的 `finished` 事件未带出 `turnId`，`CodexSessionHost` 未发出 `forkAnchor`，`codexDriver` 也未实现 `fork`。 |
| `local` / `acp`（如 `antigravity-acp`、`kiro`、`opencode`、`kimi`、`trae`） | `@agentclientprotocol/sdk` v1 定义了 `session/fork`、`agentCapabilities.sessionCapabilities.fork`、按能力门控的 `additionalDirectories` / `systemPrompt` 以及不稳定版 Session Cursors（`cursor_update` → `cursorId`）。实测本机 13 个已安装的 ACP CLI 均广播了 `sessionCapabilities.fork`（含支持 `additionalDirectories` 的 `agy acp` 1.6.5 及广播 `fork._meta.kiro.messageId: true` 的 `kiro-cli acp --agent-engine v3`）。 | `packages/agent-runtime-acp` 未暴露 `session/fork`，`AcpConnection` 未发出 `forkAnchor`，`acpDriver` 未实现 `fork`。 |
| `local` / `grok-build`（ACP） | 实测本机 `grok 2.0.9`：`grok agent stdio` 未广播 `sessionCapabilities.fork`，调用 `session/fork` 返回 `-32601 Method not found`。CLI 实测 `grok --resume <id> --fork-session` 无 prompt 时直接进入交互式 TUI，传 `--session-id` 直接报错（`"Grok's background service does not support --session-id with --fork-session yet"`），传空 `-p` 报错，传 `--memory-flush` 阻塞超时。 | 走重建兜底。当前无法通过 CLI 静默零回合克隆会话。 |
| `local` / `cursor`（`@cursor/sdk@1.5.0`） | SDK 未暴露任何原生 fork API。 | 走重建兜底。Cursor SDK 与 Grok Build 是否合并明确不在本 Spec 范围内，另行决策。 |

相关既有决策对账：

- **[任意消息边界 Fork 与原生上下文重建](../../implemented/feature/2026-12-26-arbitrary-message-fork-with-rebuild.md)（部分扩展——双向互链）：** 保留对所有无法原生分叉边界（失败/暂停回复、用户消息、无 checkpoint 旧数据、仅支持 head 运行时的非末尾边界、不支持的运行时，以及原生准备回退错误）的重建兜底；本 Spec 将原生优先分叉扩展至 `local` Harness。
- **[Agent 线程与 Harness 归属](../../implemented/architecture/2026-12-02-agent-thread-harness-ownership.md)（保持有效）：** 保持 `agent_session_context` 归属模型（`runtimeKind: 'local'`、`localProviderId`、`nativeThreadId`、`status`、`handoffStatus`）不变。
- **[会话无缝切换 Agent](../../implemented/architecture/2026-12-06-seamless-session-agent-switching.md)（保持有效）：** 原生 Fork 为子会话发布活跃的 `local` 上下文后，`planSessionTransitionTx` 解析为 `reuse`，`previewSessionTransition` 返回 `none`，从而消除多余的同 Agent `ContextHandoffDivider`。

## Bounded context and domain model

一次 Fork 或原地编辑重发跨越三个限界上下文协作：

1. **产品 Fork 编排器**（`AgentSessionForkOperations`、`AgentSessionForkService`、`historyActions.ts`）：
   - 负责事务性读取前缀、按上下文分组、解析分叉边界、复制/供给工作区、维护 Fork 资源日志，以及原子提交 SQLite。
   - 保持与具体 Harness 无关，只在原生 checkpoint 与 Fork 结果上引入一个协议无关的领域区分——**分叉边界范围（fork boundary scope）**：
     - `turn-bounded`：运行时可按 checkpoint 指定的回合/消息标识精确截断历史（`pi-durable`、`claude-code`、`local/claude`、`local/codex`，以及携带助手回复后 ACP `cursorId` 或 Kiro v3 `turnForkMeta` 的 `local/acp` checkpoint）。可安全用于任意历史消息、编辑重发，以及分叉期间源会话尾部并发追加。
     - `head-only`：运行时只能克隆原生会话当前的实时末尾（不含 `cursorId` 或 `turnForkMeta` 的 `local/acp` checkpoint）。**仅当**选中边界是该 `sourceContextId` 唯一的原生尾部且期间无并发新回合接入时才安全。
2. **本地运行时 Fork 路由器**（`LocalRuntimeDriver`）：
   - 拥有 `runtime: 'local'` checkpoint 校验权（`isForkCheckpoint(value, binding)`），并按 checkpoint 的 `protocol` 将 `fork(input)` 分发给对应的本地协议适配器（`claude`、`codex`、`acp`；`cursor` 抛出 `runtime_unsupported`）。
   - 通过 `sourceSessionId` / `localProviderId` 解析所属 Agent 的 `LocalAgentConfiguration`，确保 Fork 复用与对话完全一致的 CLI 可执行文件、凭据、overlay home 与环境变量。
3. **本地协议 Fork 适配器**（`localClaudeDriver`、`codexDriver`、`acpDriver` 及其工作区运行时包）：
   - 在 `runtime: 'local'` 下按 `protocol` 区分发出不透明的 `RuntimeForkCheckpoint`：
     - **本地 Claude**：`{ runtime: 'local', protocol: 'claude', runtimeSessionId: string, messageUuid: uuid, configDir: string }`（`turn-bounded`）。
     - **Codex**：`{ runtime: 'local', protocol: 'codex', threadId: string, turnId: string }`（`turn-bounded`）。
     - **ACP**：`{ runtime: 'local', protocol: 'acp', sessionId: string, presetId?: string, cursorId?: string, turnForkMeta?: Record<string, unknown> }`（含 `cursorId` 或 `turnForkMeta` 时为 `turn-bounded`，否则为 `head-only`）。
   - 在 `AGENT_RUNTIME_CAPABILITIES`、每个 `LocalAgentPreset`（`forkCapabilities`）及 `LocalRuntimeCapabilitiesSchema` 上声明式定义 `fork` 与 `forkTurn` 能力（`'available' | 'if-advertised' | 'unavailable'`），并将运行时握手发现的 `fork` / `forkTurn` 布尔状态透出到 `LocalAgentSessionInfo` 并持久化到 `AcpCapabilityCache`，使不支持的预设或已缓存不支持 `fork` 的 ACP CLI 在离线状态下也能零冷启动短路。
   - 将原生协议调用（`sdk.forkSession`、`thread/fork`、`session/fork`）翻译为 `RuntimeForkResult`（`resumeToken`、重映射后的 `checkpoints`、`publish` 产物以及 `head-only` 时的 `strictContextTail` 标记）。

## Ownership and boundaries

```text
AgentSessionForkOperations (orchestration, prefix snapshot, journal, fallback)
        |
        | resolveForkBoundary + boundary.fork(RuntimeForkInput)
        v
LocalRuntimeDriver (type = 'local', checkpoint validation + protocol routing)
        |
        +---> localClaudeDriver -> forkClaudeSession (JSONL worker + file publish)
        +---> codexDriver       -> forkCodexThread   (app-server thread/fork + lastTurnId)
        +---> acpDriver         -> tryForkLiveAcpSession / AcpManagement.forkSession (ACP session/fork + cursorId / Kiro messageId)
        +---> cursorDriver      -> unsupported (falls back to rebuild)
        |
        v
AgentSessionForkService.commitTx (atomic DB publication + strictContextTail guard)
```

- `AgentSessionMessageBackend` / `AgentSessionRuntimeService` 仍是已落定 `status === 'success'` 助手回复上 `forkAnchor` 的唯一持久化写入方（`LocalConnection.finish` 与 `LocalClaudeConnection.completedTurn` 在 `turn-complete` 中上报 `forkAnchor`）。
- `packages/agent-runtime-codex` 负责在 `CodexSessionEvent['finished']` 中带出 `turnId`，并通过 `withManagementClient` 导出 `forkCodexThread`。
- `packages/agent-runtime-acp` 仅负责标准 ACP 协议层行为：解析原始 `initialize` 响应中的 `sessionCapabilities.fork`（保持 `fork._meta` 对通用层不透明）、`additionalDirectories` 与 `systemPrompt`；在 `initialize` 请求中广播 `clientCapabilities.session.cursors: {}`；在 `TransformStream` 中监听并消费原始 `cursor_update` 帧（按回合记录可分叉的助手回复后游标）；在 `AcpManagementAgent` 与活跃的 `buildAcpRuntime` 连接上暴露按能力门控的 `agent.fork` 及通用的 `AcpHarnessAdapter` 扩展钩子（`supportsTurnFork` / `validateForkRequest`）；并静默丢弃分离出的子会话产生的瞬态更新。
- `packages/agent-runtime-kiro-acp` 独占所有 Kiro 专有的 `_meta.kiro.messageId` 逻辑：在 `supportsTurnFork` / `validateForkRequest` 中检查 `forkCapabilities.meta.kiro.messageId`，从 `session_info_update._meta.kiro` 捕获 `user_message_id_assigned`，并通过 `readTurnForkMeta()` 暴露 `{ kiro: { messageId } }`。
- `AgentSessionForkService` 负责校验标记了 `strictContextTail` 的源上下文在前缀快照之后没有新增任何消息，既在原生准备前做快速前置检查，也在 `commitTx` 写事务内做权威校验。

## Invariants

1. **绑定一致性（`INV-LOCAL-FORK-01`）：** 仅当 `value` 通过三种 `local` checkpoint schema 之一校验，且在传入 `binding` 时 checkpoint 的原生线程 ID（`runtimeSessionId` / `threadId` / `sessionId`）等于 `binding.nativeThreadId`，`LocalRuntimeDriver.isForkCheckpoint(value, binding)` 才返回 `true`。
2. **仅末尾尾部独占性（`INV-LOCAL-FORK-02`）：** `head-only` 原生分叉（标准 ACP `session/fork`）仅在同时满足以下条件时才允许执行并提交：
   - 选中边界行是 SQLite 中关联到 `sourceContextId` 的最新消息（复制前缀之外不存在属于该 `sourceContextId` 的后续、兄弟、pending 或 streaming 行），
   - `sourceSessionId` 上该 `sourceContextId` 当前没有正在进行的活跃回合，且
   - `commitTx` 在写事务内再次确认前缀读取之后没有新消息挂载到 `sourceContextId`。
   任一条件不满足时绝不发布分叉漂移的原生上下文，而是回退至重建路径（`history_changed` / `unsupported_checkpoint`）。
3. **编辑重发对仅末尾类型的排除（`INV-LOCAL-FORK-03`）：** 原地编辑重发总是在严格早于被替换回合的前驱边界处分叉，因此 `head-only` checkpoint（不含 `cursorId` 或 `turnForkMeta` 的 ACP）不具备原生编辑重发资格，始终走既有的重建编辑路径；`turn-bounded` checkpoint（`local/claude`、`local/codex` 以及携带 `cursorId` 或 `turnForkMeta` 的 `local/acp`）具备原生编辑重发资格。
4. **重映射 checkpoint 数量一致（`INV-LOCAL-FORK-04`）：** 每个 `RuntimeForkResult` 返回的 `checkpoints.length` 必须等于 `input.checkpoints.length`，且每条重映射后的 checkpoint 均指向新的 `resumeToken`（`runtimeSessionId` / `threadId` / `sessionId`），保持现有 `AgentSessionForkOperations` 的 `history_corrupt` 契约。对于 ACP，重映射后的子会话 checkpoint 会剥离绑定在源会话作用域内的 `cursorId` 与 `turnForkMeta`，避免子会话后续误用失效的源会话游标或消息 ID。
5. **跨工作区诚实传递（`INV-LOCAL-FORK-05`）：** 每个本地 Fork 适配器必须将 `input.targetCwd` 传给底层原生接口（`forkWorker`、`thread/fork`、`session/fork`）。若外部运行时拒绝跨目录分叉或返回空/相同的会话 ID，适配器抛出 `AgentSessionForkError('unsupported_checkpoint' | 'history_corrupt')`，干净回退至重建，绝不绑定损坏的原生会话。
6. **无损分叉消除多余交接提示（`INV-LOCAL-FORK-06`）：** 原生本地 Fork 成功提交带有 `runtimeKind: 'local'`、`localProviderId` 与 `nativeThreadId: result.resumeToken` 的活跃 `agent_session_context` 后，`planSessionTransitionTx` 解析为 `reuse` 且 `previewSessionTransition` 返回 `{ kind: 'none' }`；子会话不展示同 Agent `ContextHandoffDivider`，首条消息也不注入参考历史。

## Lifecycle, failure, and recovery

| 场景 | 必须满足的行为 |
| --- | --- |
| 本地 Claude 在任意已落定回复 Fork 或编辑重发 | `LocalClaudeConnection` 上报 `local/claude` checkpoint；`localClaudeDriver.fork` 复用 `forkClaudeSession` worker，将返回的 checkpoint 映射回 `runtime: 'local', protocol: 'claude'`，经 `AgentSessionForkOperations.publish` 发布 JSONL 并提交活跃上下文；提交前崩溃由既有 Fork 日志恢复清理。 |
| Codex 在任意已落定回复 Fork 或编辑重发 | `CodexSessionHost` 上报含 `{ threadId, turnId }` 的 `local/codex` checkpoint；`codexDriver.fork` 调用 `thread/fork({ threadId, lastTurnId, cwd: targetCwd, excludeTurns })`（若源线程已归档则先 unarchive 重试），将分组内所有 checkpoint 的 `threadId` 重映射为新线程 ID 并提交活跃上下文。 |
| 支持 `sessionCapabilities.fork` 的 ACP Agent（如 Antigravity、Kiro v3）执行 Fork | 若已有空闲的活跃 `AcpConnection` 持有该 `sessionId`，`acpDriver.fork` 优先通过 `tryForkLiveAcpSession` 复用其运行中的通道（免去冷启动，且对不支持 fork 的 Agent 直接短路无需拉起进程）；否则回退到 `AcpManagement.forkSession`。按能力门控转发 `additionalDirectories` 与 `systemPrompt`。`head-only` checkpoint 需满足独占尾部与空闲守卫（`strictContextTail: true`）；`turn-bounded` checkpoint（`cursorId` 或 Kiro v3 `turnForkMeta`）支持任意历史回合 Fork 与原生编辑重发（`strictContextTail: false`）。 |
| 仅支持末尾的 ACP Agent 在中间历史消息 Fork 或编辑重发 | 尾部守卫检测到 `sourceContextId` 在边界之后仍有消息（且 `isHeadOnlyLocalForkCheckpoint` 返回 `true`），直接跳过 `session/fork`，干净回退至重建。 |
| `session/fork` 执行期间源 ACP 会话并发启动新回合 | `commitTx` 检测到 `sourceContextId` 出现新消息（`strictContextTail` 失败），以 `AgentSessionForkError('history_changed')` 回退至重建（或干净失败，不提交漂移历史）。 |
| 未声明 `sessionCapabilities.fork` 的 ACP Agent（如 Grok Build）或 Cursor SDK | 适配器抛出 `AgentSessionForkError('runtime_unsupported')`；`AgentSessionForkOperations` 干净回退至重建。 |
| 外部 CLI 缺失、认证失效、rollout 丢失或 RPC 报错（`-32002`、`-32601`、`-32602`） | 适配器将协议/历史类错误映射为可回退重建的 `AgentSessionForkError` 原因（`runtime_unsupported`、`history_missing`、`unsupported_checkpoint`）；取消（`AbortSignal`）、工作区供给失败与源变更错误保留既有硬失败与清理语义。 |
| 升级前不含 checkpoint 的旧本地会话历史 | `resolveForkBoundary` 返回 `legacy_history`，透明走重建兜底且不报错。 |

## Falsifiable assumptions and revisit conditions

1. **Codex `thread/fork` 在分叉后的 rollout 中保留原有 `turnId`**，因此将祖先 checkpoint 重映射为 `{ threadId: newThreadId, turnId: old.turnId }` 后可支持子会话的二次历史分叉。*复审条件：* 若未来 Codex 版本在 `thread/fork` 时重新生成 `turnId`，则需在分叉后通过 `thread/turns/list` 按索引重映射 `turnId`（或清理非尾部祖先 checkpoint）。
2. **`grok 2.0.9` 当前无法通过 CLI 静默零回合克隆会话**（已实测：`grok agent stdio` 对 `session/fork` 返回 `-32601`；CLI `--fork-session` 无 prompt 时启动交互式 TUI、拒绝与 `--session-id` 联用、拒绝空 `-p`）。*复审条件：* 一旦 `grok agent stdio` 在 ACP `initialize` 中广播 `sessionCapabilities.fork`，通用 ACP 原生 Fork 将自动生效，无需 Grok 专用代码。
3. **未广播游标或预设元数据时，标准 ACP `session/fork` 仅支持末尾分叉：** 目前大多数 ACP CLI（如 Antigravity、OpenCode、Kimi、TRAE）尚未下发助手回复后 `cursor_update` 帧；Kiro v3 已广播 `fork._meta.kiro.messageId: true`。*复审条件：* 随着更多 ACP CLI 实现 Session Cursors（含 `capabilities.fork` 的 `cursor_update`），回合级 ACP Fork 与原生编辑重发将零额外代码自动生效；若未来 Kiro v3 明确保证跨分叉稳定保留 `userMessageId`，重映射后的子 checkpoint 可考虑保留 `turnForkMeta`。
4. **本地 Claude CLI 与内置 Claude Code 共用同一 JSONL 项目目录布局。** *复审条件：* 若本地 Claude CLI 改变 `{configDir}/projects/{slug}/{sessionId}.jsonl` 布局，则 `local/claude` 需改为通过 SDK/CLI 执行分叉。

## Alternatives considered

1. **现在合并 Cursor SDK 与 Grok Build（跟随 `t3code` PR #46363）：** 在本 Spec 中否决。`@cursor/sdk@1.5.0` 没有原生 Fork API，合并既不能提升 Grok 分叉能力，还会把凭据迁移（`XAI_API_KEY` / SuperGrok 与 `CURSOR_API_KEY`）、旧 Grok ACP 历史退场与品牌更名耦合进本改动。作为独立产品决策另行处理。
2. **对 Grok 采用延迟到首条消息执行的 CLI `--fork-session`：** 否决。它破坏子会话在 Fork 提交时即拥有 `nativeThreadId` 的同步契约，与 `grok agent stdio` 的 ACP 会话管理冲突（且 `grok` 拒绝 `--session-id` 与 `--fork-session` 同用），还迫使子会话走另一套 CLI 启动路径。
3. **对历史消息不做尾部守卫直接调用 ACP `session/fork`：** 否决。这会把分叉点之后的原生回合静默带入子会话，破坏产品历史与原生上下文的一致性。
4. **仅在 UI 隐藏同 Agent `ContextHandoffDivider` 而不接入原生 Fork：** 否决。隐藏提示会掩盖真实的参考历史截断与压缩状态丢失；接入原生 Fork 才从根因解决问题，同时在真正发生重建时保持诚实的交接提示。

## Proposal

分三个清晰、可独立验证的层次交付所有本地 Harness 的原生 Fork 能力：

1. **运行时包原语（`packages/agent-runtime-codex`、`packages/agent-runtime-acp`）：**
   - 在 `packages/agent-runtime-codex/src/session.ts` 的 `CodexSessionEvent['finished']` 中带出 `turnId`，并在 `packages/agent-runtime-codex/src/launcher.ts` 中基于 `withManagementClient` 导出 `forkCodexThread`（调用 `thread/fork`，传 `lastTurnId`、`cwd`，`atLeast(145)` 时传 `excludeTurns: true`，并在源线程已归档时先 `thread/unarchive` 重试）。
   - 在 `packages/agent-runtime-acp/src/client.ts`、`host.ts`、`runtime.ts` 中通过 `TransformStream` 检查原始 `initialize` 与 `cursor_update` 帧，在请求中广播 `clientCapabilities.session.cursors: {}`，暴露按能力门控的 `fork` 与标准 `forkCapabilities`（含不透明 `meta`，门控 `additionalDirectories` / `systemPrompt`），并将厂商专有 `_meta` 校验委托给 `AcpHarnessAdapter`（`supportsTurnFork` / `validateForkRequest`）；所有 Kiro v3 `_meta.kiro.messageId` 与 `user_message_id_assigned` 处理完全留在 `packages/agent-runtime-kiro-acp/src/adapter.ts` 中。
2. **本地 Fork checkpoint 与驱动契约（`src/main/ai/runtime/localFork.ts`、`LocalRuntimeDriver.ts`、`AgentSessionForkOperations.ts`、`AgentSessionForkService.ts`）：**
   - 定义以 `protocol` 区分的 `LocalForkCheckpointSchema`（`claude`、`codex`、`acp`，`runtime: 'local'`），并在 `AgentSessionForkOperations` + `AgentSessionForkService` 中接入 `isHeadOnlyForkCheckpoint` 与 `strictContextTail` 校验。
   - 扩展 `LocalConnection.finish` 支持可选 `forkAnchor`，使 `CodexSessionHost` 与 `AcpConnection` 在成功回合完成时上报 checkpoint；更新 `LocalClaudeConnection.completedTurn` 上报 `local/claude` checkpoint。
   - 在 `LocalRuntimeDriver` 实现 `isForkCheckpoint` 与 `fork`，按协议路由至 `localClaudeDriver.fork`、`codexDriver.fork`、`acpDriver.fork`。
3. **各协议适配器：**
   - `localClaudeDriver.fork`：将 `local/claude` checkpoint 适配给 `forkClaudeSession`，并把返回结果映射回 `runtime: 'local', protocol: 'claude'`。
   - `codexDriver.fork`：解析源会话所属 Agent 的 Codex 启动配置，调用 `forkCodexThread`，重映射分组内 `threadId`，并将协议/缺失 rollout 错误映射为可回退重建的 `AgentSessionForkError`。
   - `acpDriver.fork`：同时支持 `head-only`（`strictContextTail: true`）与 `turn-bounded`（`cursorId` / `turnForkMeta`，`strictContextTail: false`）checkpoint；优先通过 `tryForkLiveAcpSession` 复用空闲的活跃 `AcpConnection`，并在 `AcpCapabilityCache` 已记录 `fork: false`（`hasCachedAcpForkUnsupported`）时离线短路，最后才回退至 `AcpManagement.forkSession`；按能力门控转发 `systemPrompt` 与 `additionalDirectories`；在重映射后的子 checkpoint 上剥离源会话作用域的 `cursorId`/`turnForkMeta`；并将不支持/会话缺失错误映射为可回退重建的 `AgentSessionForkError`。

## Compatibility and migration

- 零 SQLite schema 迁移：`agent_session_context` 与 `agent_session_message` 已支持存储不透明 `RuntimeForkAnchor` JSON 与 `runtimeKind: 'local'` 上下文。
- 升级前不含 checkpoint 的存量本地会话继续通过 `legacy_history` 走重建兜底。
- 既有 `pi-durable` 与 `claude-code` 的 Fork/Edit 路径完全不受影响。
- Cursor SDK、Grok Build ACP、ACP 非末尾分叉、失败/暂停回复以及用户消息分叉继续保持现有重建兜底行为。

## Acceptance criteria

- AC1 — `LocalClaudeConnection` 在成功回合上报经校验的 `local/claude` checkpoint，`LocalRuntimeDriver` 通过 `forkClaudeSession` 原生分叉末尾及任意历史回合（含编辑重发），为子会话发布活跃 `local` 上下文且不展示同 Agent `ContextHandoffDivider`（verification: unit）
- AC2 — `CodexSession` 在回合完成时带出 `turnId`，`CodexSessionHost` 持久化 `local/codex` checkpoint，`LocalRuntimeDriver` 通过 `thread/fork`（含 `lastTurnId`、`cwd`、`excludeTurns`）原生分叉末尾或任意历史回合（含编辑重发），重映射新线程 ID 且消除子会话同 Agent 交接预览（verification: unit）
- AC3 — `@cherrystudio/agent-runtime-acp` 仅在 `agentCapabilities.sessionCapabilities.fork != null` 时暴露 `agent.fork` 并按能力门控转发 `additionalDirectories`/`systemPrompt`/`cursorId`/`_meta`，`AcpConnection` 在成功回合持久化 `local/acp` checkpoint（在 Agent 上报时捕获助手回复后 `cursorId` 与 Kiro v3 `turnForkMeta`）并将空闲活跃连接注册到 `tryForkLiveAcpSession` 快速复用通道，`LocalRuntimeDriver` 既能在独占头部原生分叉 `head-only` ACP 会话，也能在任意历史回合与编辑重发中原生态分叉 `turn-bounded` ACP 会话，且消除子会话同 Agent `ContextHandoffDivider`（verification: unit）
- AC4 — 对 `head-only` ACP 会话的非末尾历史消息执行 Fork、对其回合执行编辑重发，或在 `session/fork` 进行期间源 `head-only` ACP 上下文并发开始新回合时，绝不发布历史漂移的原生上下文，而是干净回退至重建路径（verification: unit）
- AC5 — 不支持原生 Fork 的本地 Harness（未声明 `sessionCapabilities.fork` 的 ACP Agent 如 Grok Build、Cursor SDK、无 checkpoint 的旧本地历史，或原生 RPC 报告历史缺失/损坏/不受支持）均干净回退至重建路径，且不破坏取消、源变更与工作区清理错误语义（verification: unit）

## Risks

- **外部 ACP Agent 在跨 `cwd` 执行 `session/fork` 时的差异：** Fork 到新建 git worktree 或复制的系统工作区时，部分 ACP Agent 可能拒绝与源会话不同的 `cwd` 或忽略它。缓解：显式传入 `targetCwd`，将 `-32602`/`-32002` 拒绝映射为重建回退，并通过 Antigravity/fixture 测试验证。
- **RPC 成功但 SQLite 提交失败产生的孤儿原生会话：** 与 Claude JSONL 文件暂存不同，`thread/fork` 和 `session/fork` 会在 SQLite `commitTx` 前修改外部 CLI 自己的存储。缓解：RPC 前先做尾部与空闲检查，ACP 管理句柄完成后立即调用 `session.close()`，且回滚时不向 SQLite 写入半提交上下文。
- **Fork 期间拉起管理进程的延迟：** 拉起短生命周期的 `codex app-server` 或 `agy acp` 管理进程比本地文件克隆更慢。缓解：优先通过 `tryForkLiveAcpSession` 复用空闲活跃 `AcpConnection` 的既有 stdio 通道，全链路透传 `AbortSignal` 取消信号，并将既有的 30s 启动超时与协调器机制作为兜底。
