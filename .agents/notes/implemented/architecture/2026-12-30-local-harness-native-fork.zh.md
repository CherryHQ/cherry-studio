# Agent Note：本地 Harness 原生 Fork 能力接入

Status: implemented

[English](2026-12-30-local-harness-native-fork.md) | 中文

## Problem

内置运行时（`pi-durable` 与 `claude-code`）已经通过 `AgentSessionRuntimeDriver.fork` 和 `isForkCheckpoint` 支持无损的原生会话 Fork 以及原地编辑重发（edit-and-resend）。此前，所有由 `LocalRuntimeDriver` 驱动的本地 Harness（`type = 'local'`：本地 Claude CLI、Codex App Server、Google Antigravity / Kiro / OpenCode / Pi ACP 等 ACP Agent，以及 Cursor SDK）均未实现 `fork` 与 `isForkCheckpoint`。

因此，所有本地 Harness 的 Fork 都会落入 [任意消息边界 Fork 与原生上下文重建](../feature/2026-12-26-arbitrary-message-fork-with-rebuild.md) 的重建兜底路径：子会话发布时不带任何 `agent_session_context` 行，打开子会话后界面立即显示同 Agent 的 `ContextHandoffDivider`（例如 `Google Antigravity → Google Antigravity`），并在首次发送时新建一个原生会话、注入有损的参考历史（工具输出截断为 1,500 字符、错误截断为 256 字符，且丢失原生压缩状态）。

## Current behavior and evidence

| Harness（`runtimeKind` / `protocol`） | 底层原生协议能力（已实测验证） | Cherry Studio 已交付行为 |
| --- | --- | --- |
| 内置 `pi-durable` | `tx.forkConversation` 支持任意 entry checkpoint | 支持原生 Fork 与原生编辑重发（`fork: available`、`forkTurn: available`）。 |
| 内置 `claude-code` | `sdk.forkSession` 支持按 `messageUuid` 截断 | 支持原生 Fork 与原生编辑重发（`fork: available`、`forkTurn: available`）。 |
| `local` / `claude` | 与内置 Claude 共用 JSONL 存储及 `sdk.forkSession` | `LocalClaudeConnection` 上报 `local/claude` checkpoint；`localClaudeDriver.fork` 原生支持末尾、任意历史回合及编辑重发（`fork: available`、`forkTurn: available`）。 |
| `local` / `codex` | `codex app-server` 的 `thread/fork` 支持 `threadId`、包含式的 `lastTurnId`、`cwd`、`excludeTurns: true`（0.145+）及 `thread/unarchive` | `CodexSession` 带出 `turnId`，`CodexSessionHost` 持久化 `local/codex` checkpoint，`codexDriver.fork` 原生支持末尾、任意历史回合及编辑重发（`fork: available`、`forkTurn: available`）。 |
| `local` / `acp`（如 `antigravity-acp`、`kiro`、`opencode`、`pi-acp`、`kimi`、`trae`） | 标准 ACP `session/fork`（`sessionCapabilities.fork`）、按能力门控的 `additionalDirectories` / `systemPrompt`、Session Cursors（`cursor_update` → `cursorId`）及 Kiro v3 `_meta.kiro.messageId`。内置 `pi-acp@0.0.34` 补丁在 Pi v3 JSONL 上直接桥接标准 `session/fork` + `cursor_update`。 | `AcpConnection` 持久化 `local/acp` checkpoint（存在时捕获 `cursorId` / `turnForkMeta`）并注册空闲活跃连接（`tryForkLiveAcpSession`）；`acpDriver.fork` 支持仅末尾与回合级原生 Fork（`fork: if-advertised`、`forkTurn: if-advertised`）。 |
| `local` / `grok-build`（ACP）、`dsh`、`amp-acp` | 实测 `grok 2.0.9`、`dsh 0.0.1` 与 `amp-acp 0.13.0` 均未广播 `sessionCapabilities.fork`（且 `grok --fork-session` 无法无 prompt 静默克隆）。 | 走重建兜底。`AcpCapabilityCache` 缓存 `fork: false`，离线分叉零冷启动短路；上游广播 `sessionCapabilities.fork` 后自动激活。 |
| `local` / `cursor`（`@cursor/sdk@1.5.0`） | SDK 未暴露原生 fork API。 | 走重建兜底（`fork: unavailable`、`forkTurn: unavailable`，声明式短路）。 |

相关既有决策对账：

- **[任意消息边界 Fork 与原生上下文重建](../feature/2026-12-26-arbitrary-message-fork-with-rebuild.md)（部分扩展——双向互链）：** 保留对所有无法原生分叉边界（失败/暂停回复、用户消息、无 checkpoint 旧数据、仅支持 head 运行时的非末尾边界、不支持的运行时，以及原生准备回退错误）的重建兜底；本决策将原生优先分叉扩展至 `local` Harness。
- **[Agent 线程与 Harness 归属](2026-12-02-agent-thread-harness-ownership.md)（保持有效）：** 保持 `agent_session_context` 归属模型（`runtimeKind: 'local'`、`localProviderId`、`nativeThreadId`、`status`、`handoffStatus`）不变。
- **[会话无缝切换 Agent](2026-12-06-seamless-session-agent-switching.md)（保持有效）：** 原生 Fork 为子会话发布活跃的 `local` 上下文后，`planSessionTransitionTx` 解析为 `reuse`，`previewSessionTransition` 返回 `none`，从而消除多余的同 Agent `ContextHandoffDivider`。

## Bounded context and domain model

一次 Fork 或原地编辑重发跨越三个限界上下文协作：

1. **产品 Fork 编排器**（`AgentSessionForkOperations`、`AgentSessionForkService`、`historyActions.ts`）：
   - 负责事务性读取前缀、按上下文分组、解析分叉边界、复制/供给工作区、维护 Fork 资源日志，以及原子提交 SQLite。
   - 保持与具体 Harness 无关，只在原生 checkpoint 与 Fork 结果上引入一个协议无关的领域区分——**分叉边界范围（fork boundary scope）**：
     - `turn-bounded`：运行时可按 checkpoint 指定的回合/消息标识精确截断历史（`pi-durable`、`claude-code`、`local/claude`、`local/codex`，以及携带助手回复后 ACP `cursorId` 或 Kiro v3 `turnForkMeta` 的 `local/acp` checkpoint）。可安全用于任意历史消息、编辑重发，以及分叉期间源会话尾部并发追加。
     - `head-only`：运行时只能克隆原生会话当前的实时末尾（不含 `cursorId` 或 `turnForkMeta` 的 `local/acp` checkpoint）。**仅当**选中边界是该 `sourceContextId` 唯一的原生尾部且期间无并发新回合接入时才安全。
2. **本地运行时 Fork 路由器**（`LocalRuntimeDriver`）：
   - 拥有 `runtime: 'local'` checkpoint 校验权（`isForkCheckpoint(value, binding)`）、声明式 `fork === 'unavailable'` 短路以及按协议分发（`claude`、`codex`、`acp`；`cursor` 抛出 `runtime_unsupported`）。
   - 通过 `sourceSessionId` / `localProviderId` 解析所属 Agent 的 `LocalAgentConfiguration` 与 `instructions`（`systemPrompt`），确保 Fork 复用与对话完全一致的 CLI 可执行文件、凭据、overlay home 与环境变量。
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
- `packages/agent-runtime-codex` 负责在 `CodexSessionEvent['finished']` 中带出 `turnId`、通过 `withManagementClient` 导出 `forkCodexThread`，以及在会话信息中上报 `fork` / `forkTurn`。
- `packages/agent-runtime-acp` 仅负责标准 ACP 协议层行为：解析原始 `initialize` 响应中的 `sessionCapabilities.fork`（保持 `fork._meta` 对通用层不透明）、`additionalDirectories` 与 `systemPrompt`；在 `initialize` 请求中广播 `clientCapabilities.session.cursors: {}`；在 `TransformStream` 中监听并消费原始 `cursor_update` 帧（按回合记录可分叉的助手回复后游标）；在 `AcpManagementAgent` 与活跃的 `buildAcpRuntime` 连接上暴露按能力门控的 `agent.fork` 及通用的 `AcpHarnessAdapter` 扩展钩子（`supportsTurnFork` / `validateForkRequest`）；并静默丢弃分离出的子会话产生的瞬态更新。
- `packages/agent-runtime-kiro-acp` 独占所有 Kiro 专有的 `_meta.kiro.messageId` 逻辑：在 `supportsTurnFork` / `validateForkRequest` 中检查 `forkCapabilities.meta.kiro.messageId`，从 `session_info_update._meta.kiro` 捕获 `user_message_id_assigned`，并通过 `readTurnForkMeta()` 暴露 `{ kiro: { messageId } }`。
- `patches/pi-acp@0.0.34.patch` 负责将标准 ACP `session/fork` 与回合后 `cursor_update` 桥接到 Pi v3 JSONL 分支克隆（parent 重链、label 重建、compaction `firstKeptEntryId` 重映射），不引入任何非标扩展。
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

| 场景 | 已交付行为 |
| --- | --- |
| 本地 Claude 在任意已落定回复 Fork 或编辑重发 | `LocalClaudeConnection` 上报 `local/claude` checkpoint；`localClaudeDriver.fork` 复用 `forkClaudeSession` worker，将返回的 checkpoint 映射回 `runtime: 'local', protocol: 'claude'`，经 `AgentSessionForkOperations.publish` 发布 JSONL 并提交活跃上下文；提交前崩溃由既有 Fork 日志恢复清理。 |
| Codex 在任意已落定回复 Fork 或编辑重发 | `CodexSessionHost` 上报含 `{ threadId, turnId }` 的 `local/codex` checkpoint；`codexDriver.fork` 调用 `thread/fork({ threadId, lastTurnId, cwd: targetCwd, excludeTurns })`（若源线程已归档则先 unarchive 重试），将分组内所有 checkpoint 的 `threadId` 重映射为新线程 ID 并提交活跃上下文。 |
| 支持 `sessionCapabilities.fork` 的 ACP Agent（如 Antigravity、OpenCode、Kiro v3、Pi ACP）执行 Fork | 若已有空闲的活跃 `AcpConnection` 持有该 `sessionId`，`acpDriver.fork` 优先通过 `tryForkLiveAcpSession` 复用其运行中的通道（免去冷启动，且对不支持 fork 的 Agent 直接短路无需拉起进程）；离线缓存为 `fork: false` 的 Agent 通过 `hasCachedAcpForkUnsupported` 短路；否则回退到 `AcpManagement.forkSession`。按能力门控转发 `additionalDirectories` 与 `systemPrompt`。`head-only` checkpoint 需满足独占尾部与空闲守卫（`strictContextTail: true`）；`turn-bounded` checkpoint（`cursorId` 或 Kiro v3 `turnForkMeta`）支持任意历史回合 Fork 与原生编辑重发（`strictContextTail: false`）。 |
| 仅支持末尾的 ACP Agent 在中间历史消息 Fork 或编辑重发 | 尾部守卫检测到 `sourceContextId` 在边界之后仍有消息（且 `isHeadOnlyLocalForkCheckpoint` 返回 `true`），直接跳过 `session/fork`，干净回退至重建。 |
| `session/fork` 执行期间源 ACP 会话并发启动新回合 | `commitTx` 检测到 `sourceContextId` 出现新消息（`strictContextTail` 失败），以 `AgentSessionForkError('history_changed')` 回退至重建，不提交漂移历史。 |
| 未声明 `sessionCapabilities.fork` 的 ACP Agent（如 Grok Build、DSH、Amp）或 Cursor SDK | 通过声明式 `unavailable`、活跃连接短路、缓存 `fork: false` 或适配器抛出 `AgentSessionForkError('runtime_unsupported')`，由 `AgentSessionForkOperations` 干净回退至重建。 |
| 外部 CLI 缺失、认证失效、rollout 丢失或 RPC 报错（`-32002`、`-32601`、`-32602`） | 适配器将协议/历史类错误映射为可回退重建的 `AgentSessionForkError` 原因（`runtime_unsupported`、`history_missing`、`unsupported_checkpoint`）；取消（`AbortSignal`）、工作区供给失败与源变更错误保留既有硬失败与清理语义。 |
| 升级前不含 checkpoint 的旧本地会话历史 | `resolveForkBoundary` 返回 `legacy_history`，透明走重建兜底且不报错。 |

## Falsifiable assumptions and revisit conditions

1. **Codex `thread/fork` 在分叉后的 rollout 中保留原有 `turnId`**，因此将祖先 checkpoint 重映射为 `{ threadId: newThreadId, turnId: old.turnId }` 后可支持子会话的二次历史分叉。*复审条件：* 若未来 Codex 版本在 `thread/fork` 时重新生成 `turnId`，则需在分叉后通过 `thread/turns/list` 按索引重映射 `turnId`（或清理非尾部祖先 checkpoint）。
2. **`grok 2.0.9`、`dsh 0.0.1` 与 `amp-acp 0.13.0` 尚未广播 `sessionCapabilities.fork`**（且 `grok --fork-session` 无法无 prompt 静默克隆）。*复审条件：* 一旦上游 CLI 在 ACP `initialize` 中广播 `sessionCapabilities.fork`，通用 ACP 原生 Fork 将零额外代码自动生效（且 `AcpCapabilityCache` 会在 CLI 版本变化时自动失效）。
3. **未广播游标或预设元数据时，标准 ACP `session/fork` 仅支持末尾分叉：** 目前大多数 ACP CLI（如 Antigravity、OpenCode、Kimi、TRAE）尚未下发助手回复后 `cursor_update` 帧，而 Pi ACP（通过 `pi-acp@0.0.34.patch`）已下发标准 `cursor_update`，Kiro v3 已广播 `fork._meta.kiro.messageId: true`。*复审条件：* 随着更多 ACP CLI 实现 Session Cursors（含 `capabilities.fork` 的 `cursor_update`），回合级 ACP Fork 与原生编辑重发将零额外代码自动生效。
4. **本地 Claude CLI 与内置 Claude Code 共用同一 JSONL 项目目录布局。** *复审条件：* 若本地 Claude CLI 改变 `{configDir}/projects/{slug}/{sessionId}.jsonl` 布局，则 `local/claude` 需改为通过 SDK/CLI 执行分叉。

## Alternatives considered

1. **现在合并 Cursor SDK 与 Grok Build（跟随 `t3code` PR #46363）：** 在本次改动中否决。`@cursor/sdk@1.5.0` 没有原生 Fork API，合并既不能提升 Grok 分叉能力，还会把凭据迁移（`XAI_API_KEY` / SuperGrok 与 `CURSOR_API_KEY`）、旧 Grok ACP 历史退场与品牌更名耦合进本改动。作为独立产品决策另行处理。
2. **对 Grok 采用延迟到首条消息执行的 CLI `--fork-session`：** 否决。它破坏子会话在 Fork 提交时即拥有 `nativeThreadId` 的同步契约，与 `grok agent stdio` 的 ACP 会话管理冲突（且 `grok` 拒绝 `--session-id` 与 `--fork-session` 同用），还迫使子会话走另一套 CLI 启动路径。
3. **将 Kiro `_meta.kiro.messageId` 逻辑放进通用 `@cherrystudio/agent-runtime-acp`：** 否决。通用包保持纯标准 ACP，仅透传不透明 `forkCapabilities.meta` 并提供 `AcpHarnessAdapter` 扩展钩子（`supportsTurnFork` / `validateForkRequest`），所有 Kiro 专有逻辑收敛在 `@cherrystudio/agent-runtime-kiro-acp`。
4. **对历史消息不做尾部守卫直接调用 ACP `session/fork`：** 否决。这会把分叉点之后的原生回合静默带入子会话，破坏产品历史与原生上下文的一致性。
5. **仅在 UI 隐藏同 Agent `ContextHandoffDivider` 而不接入原生 Fork：** 否决。隐藏提示会掩盖真实的参考历史截断与压缩状态丢失；接入原生 Fork 才从根因解决问题，同时在真正发生重建时保持诚实的交接提示。

## Decision

所有本地 Harness 的原生 Fork 能力分四个清晰层次落地：

1. **运行时包原语（`packages/agent-runtime-codex`、`packages/agent-runtime-acp`、`packages/agent-runtime-kiro-acp`、`patches/pi-acp@0.0.34.patch`）：**
   - `packages/agent-runtime-codex` 在 `CodexSessionEvent['finished']` 中带出 `threadId`/`turnId`，导出 `forkCodexThread`（`thread/fork` 传 `lastTurnId`、`cwd`、`atLeast(145)` 时传 `excludeTurns: true`，并在归档时 `thread/unarchive` 重试），在会话信息中上报 `fork: true` / `forkTurn: true`。
   - `packages/agent-runtime-acp` 通过 `TransformStream` 检查原始 `initialize` 与 `cursor_update` 帧，广播 `clientCapabilities.session.cursors: {}`，在 `AcpManagementAgent` 与活跃 `buildAcpRuntime` 连接上暴露按能力门控的 `fork` 与标准 `forkCapabilities`（含不透明 `meta`），并通过 `AcpHarnessAdapter` 钩子（`supportsTurnFork` / `validateForkRequest`）委托厂商专有校验。
   - `packages/agent-runtime-kiro-acp` 独占 Kiro v3 `_meta.kiro.messageId` 校验与 `user_message_id_assigned` 回合元数据捕获。
   - `patches/pi-acp@0.0.34.patch` 在 Pi v3 JSONL 分支克隆上实现标准 ACP `session/fork` 与回合后 `cursor_update`。
2. **声明式能力矩阵与 ACP 缓存（`packages/agent-runtime/src/capabilities.ts`、`cli.ts`、`agentRuntimeCapabilities.ts`、`localAgents.ts`、`localAgent.ts`、`AcpCapabilityCache.ts`）：**
   - 在 `AGENT_RUNTIME_CAPABILITIES`、每个 `LocalAgentPreset` 及 `LocalRuntimeCapabilitiesSchema` 声明 `fork` 与 `forkTurn`（`'available' | 'if-advertised' | 'unavailable'`）。
   - 在 `LocalAgentSessionInfo` 透出实时 `fork` / `forkTurn`，持久化到 `CachedAcpCapabilities`，并通过 `hasCachedAcpForkUnsupported` 离线短路。
3. **本地 Fork checkpoint 与驱动契约（`src/main/ai/runtime/localFork.ts`、`LocalRuntimeDriver.ts`、`AgentSessionForkOperations.ts`、`AgentSessionForkService.ts`、`localContext.ts`、`AgentChatContextProvider.ts`）：**
   - 定义按 `protocol: 'claude' | 'codex' | 'acp'` 区分的 `LocalForkCheckpointSchema`、`isHeadOnlyLocalForkCheckpoint` 与 `strictContextTail` 事务尾部守卫及并发竞态重建回退。
   - 在 `LocalClaudeConnection`、`CodexSessionHost` 与 `AcpConnection` 的成功回合完成时上报 checkpoint。
4. **各协议适配器（`localClaudeDriver.ts`、`codexDriver.ts`、`acpDriver.ts`）：**
   - `localClaudeDriver.fork` 复用 `forkClaudeSession` 并重映射 `local/claude` checkpoint。
   - `codexDriver.fork` 携带 `lastTurnId` 与 `targetCwd` 调用 `forkCodexThread` 并重映射 `threadId`。
   - `acpDriver.fork` 同时支持 `head-only` 与 `turn-bounded` 分叉，优先经 `tryForkLiveAcpSession` 复用空闲活跃 `AcpConnection`，离线按缓存短路，按能力门控转发 `systemPrompt`/`additionalDirectories`，并在重映射子 checkpoint 时剥离源会话作用域的 `cursorId`/`turnForkMeta`。

## Compatibility and migration

- 零 SQLite schema 迁移：`agent_session_context` 与 `agent_session_message` 已支持存储不透明 `RuntimeForkAnchor` JSON 与 `runtimeKind: 'local'` 上下文。
- 升级前不含 checkpoint 的存量本地会话继续通过 `legacy_history` 走重建兜底。
- 既有 `pi-durable` 与 `claude-code` 的 Fork/Edit 路径完全不受影响。
- Cursor SDK、Grok Build / DSH / Amp ACP、仅末尾 ACP 的非末尾分叉、失败/暂停回复以及用户消息分叉继续保持现有重建兜底行为。

## Consequences

- 在 Local Claude、Codex、Antigravity、OpenCode、Kiro v3、Pi ACP 及其他广播 `sessionCapabilities.fork` 的 ACP 会话上执行 Fork 将直接提交活跃的原生 `local` 上下文，消除多余的同 Agent `ContextHandoffDivider` 与有损历史重建。
- 回合级本地 Harness（`local/claude`、`local/codex`、Kiro v3、Pi ACP 及任何发送助手回复后可分叉 `cursor_update` 的 ACP Agent）同时支持任意历史回合 Fork 与原生原地编辑重发。
- 空闲活跃 ACP 会话直接复用既有 stdio 通道执行分叉，无需冷启动第二个 CLI 进程；不支持的预设或缓存为 `fork: false` 的离线 ACP CLI 亦零冷启动短路。
- 在 SQLite `commitTx` 前修改自身存储的外部 CLI（`thread/fork`、`session/fork`）在并发尾部竞态回滚时可能留下未被引用的外部会话，但 SQLite 始终保持一致、绝不绑定漂移历史。

## Verification

- AC1 — `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts src/main/ai/runtime/claudeCode/__tests__/LocalClaudeConnection.test.ts`：验证 `LocalClaudeConnection` 上报合法 `local/claude` checkpoint，`LocalRuntimeDriver` 原生分叉历史回合且消除子会话同 Agent 交接预览。
- AC2 — `pnpm --filter @cherrystudio/agent-runtime-codex exec vitest run tests/launcher.test.ts tests/session.test.ts` 与 `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts src/main/ai/runtime/codex/__tests__/CodexSessionHost.test.ts`：验证 `turnId` 上报、`forkCodexThread`（`lastTurnId`、`cwd`、`excludeTurns`、`thread/unarchive` 重试）、历史分叉与原生编辑重发。
- AC3 — `pnpm --filter @cherrystudio/agent-runtime-acp exec vitest run tests/fork.test.ts tests/runtime.test.ts tests/desktopWire.test.ts`、`pnpm test:agent-runtime-pi-acp` 与 `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts src/main/ai/runtime/acp/__tests__/acpConnectionOptimization.test.ts`：验证原始 `sessionCapabilities.fork` 解析、能力门控 `additionalDirectories`/`systemPrompt`/`cursorId`/`_meta`、Kiro v3 `user_message_id_assigned`、Pi ACP `cursor_update` 与跨工作区 `session/fork`、活跃连接复用（`tryForkLiveAcpSession`）以及 `fork`/`forkTurn` 缓存持久化。
- AC4 — `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts src/main/ai/agentSession/fork/__tests__/publication.test.ts src/main/ai/agentSession/fork/__tests__/historyActions.test.ts src/main/ai/agentSession/__tests__/localEditRebuild.test.ts`：验证仅末尾 ACP 的非末尾分叉、编辑重发、活跃源会话以及并发尾部竞态绝不发布漂移原生上下文，干净回退至重建。
- AC5 — `pnpm exec vitest run src/shared/ai/__tests__/acpBoundary.test.ts src/shared/ai/__tests__/agentRuntimeCapabilities.test.ts` 与 `pnpm test:main src/main/ai/runtime/__tests__/localHarnessFork.test.ts`：验证全部预设的声明式 `fork`/`forkTurn` 能力、离线缓存 `fork: false` 短路、不支持的 ACP/Cursor/旧历史/RPC 失败回退以及 `AbortSignal` 取消语义。
