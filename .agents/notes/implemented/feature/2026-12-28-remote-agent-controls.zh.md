# Agent Note: 通过远程访问暴露智能体详情、增强模型元数据与运行时控制

Status: implemented

[English](2026-12-28-remote-agent-controls.md) | 中文

## 问题

远程访问此前仅暴露最小化的智能体列表项（`agentId`、`name`、`emoji`、`avatar`、`model`），在 `agent.models.list` 中剥离了模型能力、推理档位、服务等级与图标元数据，且缺少用于查询智能体详情、更新智能体级控制项、在已有会话中切换模型/推理档位/ACP 配置项以及为闲置本地会话预热控制项的远程 RPC。移动端及已配对远程客户端因此无法在不打开桌面端 UI 的情况下查看或调节智能体与会话的运行控制项。

## 限界上下文与领域模型

远程智能体控制横跨四个具有清晰标识与投影边界的限界上下文：

1. **线协议上下文（`@cherrystudio/remote-protocol/agent`）**：
   - 拥有增量线协议契约（`packages/remote-protocol/src/agent/controls.ts` 中的 `controlMethods` 与 `packages/remote-protocol/src/agent/resources.ts` 中基于 `.looseObject()` 扩展的资源 schema）。
   - 区分期望态控制 RPC（`kind: 'query'`，天然幂等、不占用 `commandId` 回执）与持久化副作用命令（`agent.sessions.create`、`agent.messages.send`）。
   - 通过 `{ providerId, modelId }` 建模模型身份，并携带显式 `source: 'cherry' | 'local-native'`、可选 `iconModelId` / `providerIconHint`、可选 `effort`（`controlId`、`options`、`defaultValue`）、`serviceTier` 与 `capabilities`。
   - 通过 `sessionSchema.controls` 建模会话运行时控制状态（`model`、`modelOverride`、`modelSelection`、`permissionMode`、`reasoningEffort`、`serviceTier`、`localState`、`effort`、受限 `configOptions`、`configOptionsTruncated`）。
2. **远程访问防腐层（`src/main/services/remoteAccess/`）**：
   - 由薄封装 RPC 处理器（`agentControlHandlers.ts`、`agentHandlers.ts`）、读投影（`agentQueries.ts`、`localAgentModels.ts`）、完备映射器（`controlMappers.ts`）以及领域事件桥接器（`sessionSyncBridge.ts` -> `agentJournal.ts`）构成。
   - 负责线协议 DTO 与主进程领域归属服务之间的转换，在每次异步 `await` 前后校验智能体授权，通过白名单脱敏凭据与宿主路径，并压缩 `session.controls` 以满足事件字节预算。
3. **智能体与会话持久化上下文（`src/main/data/services/`）**：
   - `AgentService` 拥有持久化智能体配置（`model`、`configuration.permission_mode`、`configuration.reasoning_effort`、`configuration.service_tier` 以及经由 `AgentProviderService` 管理的本地运行时绑定）。
   - `AgentSessionService` 拥有持久化会话行，其 `updateLocalModel` / `updateLocalModelTx`、仅更新模型的 `update` 与 `ensureTraceIdTx` 均保持 `updatedAt` 不变，避免控制项写入推进 `historyRevision`。
   - `ModelService.findByIdsTx` 提供批量模型查询，避免 `agent.agents.list` 出现 N+1 查询。
4. **会话运行时与本地 Harness 上下文（`src/main/ai/agentSession/`、`src/main/ai/runtime/`、`packages/agent-runtime*`）**：
   - `AgentSessionRuntimeService` 拥有在线与闲置运行时控制状态：`setSessionModel`、仅限 ACP 的 `prepareLocalSessionControls`、`assertFullAccessConfirmation`、`setLocalConfigOption`、`setLocalThoughtLevel`、`setIdleLocalThoughtLevel`、`saveLocalSessionEffortOverride`、基于不可变快照的 `onLocalSessionUpdated` 以及首次连接时的覆写恢复（`restoreLocalSessionOverrides`）。
   - 本地运行时适配器（`@cherrystudio/agent-runtime-claude-code`、`@cherrystudio/agent-runtime-codex`、`@cherrystudio/agent-runtime-cursor`、ACP `LocalConnection`）拥有原生模型目录（含规范 `resolvedModel` 与 `effort.id` 的 `RuntimeModelOption`）、在线 `setThoughtLevel` / `selectModel` / `setConfigOption` 以及 `LocalConnection.syncLocalModelTarget`。
   - 闲置本地会话的临时覆写（`thoughtLevel`、`configOptions`）存于 `CacheService`（`local_agent.session_overrides`，上限 500 条的防抖持久化缓存）而非 SQLite。

## 所有权与边界

- **权威写入者**：
  - 智能体级默认项（`model`、`permission_mode`、`reasoning_effort`、`service_tier`、`localRuntime` 模型）：仅由 `AgentService.updateAgent` 写入。
  - 会话级模型覆写：仅经由 `AgentSessionRuntimeService.setSessionModel` 写入（SQLite 写入委托给 `AgentSessionService.update` / `updateLocalModel`，在线 ACP 切换委托给 `selectLocalSessionModel` + `LocalConnection.syncLocalModelTarget`）。
  - 会话级推理档位与 ACP 配置项：内置智能体（`claude-code`、`pi-durable`）的推理档位经由 `AgentService.updateAgent`（`configuration.reasoning_effort`）写入；本地智能体（`claude`、`codex`、`cursor`、`acp`）的推理档位与配置项仅经由 `AgentSessionRuntimeService`（`setLocalThoughtLevel`、`setIdleLocalThoughtLevel`、`saveLocalSessionEffortOverride`、`setLocalConfigOption`）写入。
  - 高风险确认门禁（`bypassPermissions`、高风险 `configOptions`）：归属 `AgentSessionRuntimeService`（`assertFullAccessConfirmation`、`assertLocalConfigOptionAllowed` 抛出 `ConfirmationRequiredError`），绝不在 `remoteAccess` 中重复实现。
- **禁止跨界行为**：
  - `remoteAccess` 禁止监听渲染进程 IPC 事件；实时控制同步只能通过 `sessionSyncBridge.ts` 订阅主进程领域归属事件（`agentSessionService.onSessionUpdated`、`agentService.onAgentUpdated`、`runtime.onLocalSessionUpdated`）。
  - `agentDetailSchema` 与 `agentLocalRuntimeSummarySchema` 绝不能暴露 `env`、`encryptedEnv`、`args`、`executableOverride`、账号凭据、MCP 请求头/启动命令或宿主文件系统路径。

## 不变量

- **INV-REMOTE-CTRL-01（控制项编辑不漂移历史版本）**：纯控制项变更（`agent.agents.updateControls`、`agent.sessions.setModel`、`agent.sessions.setEffort`、`agent.sessions.setConfigOption`、`agent.sessions.prepareControls`）绝不递增 `sessions.updatedAt` 或 `session.historyRevision`；`agentJournal.publishSession(false)` 复用既有 `historyRevision` 并通过深度相等检查抑制空帧。
- **INV-REMOTE-CTRL-02（严格白名单与线协议字节预算）**：`agentLocalRuntimeSummarySchema` 仅导出白名单字段；`agentDetailSchema.instructions` 上限为 `AGENT_INSTRUCTIONS_MAX_BYTES`（16 KiB UTF-8，截断时标记 `instructionsTruncated`）；资源引用（`mcps`、`skills`、`knowledgeBases`）各上限 200 项；`agent.sessions.list` 省略 `controls`；`boundSessionControls` 将 `session.controls` 约束在 6,144 字节 UTF-8 内（先移除描述字段，再按尾部裁剪 `configOptions` 并标记 `configOptionsTruncated: true`），确保 `session.updated` 事件批次低于 16 KiB。
- **INV-REMOTE-CTRL-03（权威忙碌保护与高风险确认门禁）**：所有会话控制写入在 `getSessionBusyState(..., { scope: 'foreground' }).busy` 或 `AiStreamManager.hasUnsettledTopicWork` 为真时必须以 `CONFLICT` 拒绝。未传 `confirmedFullAccess: true` 而设置 `permissionMode: 'bypassPermissions'`，或未传 `confirmedRisk: true` 而选择 `requiresConfirmation: true` / 命中 `confirmationValue` 的选项，必须抛出 `ConfirmationRequiredError` 并映射为带 `{ confirmationRequired: true }` 的 `CONFLICT`。
- **INV-REMOTE-CTRL-04（异步后复核授权）**：凡是包含异步 I/O 的控制处理器（`resolveRemoteAgentAvatar`、`syncEntitledModelsIfStale`、`verifyLocalNativeModel`、`probeLocalNativeModels`、`setSessionModel`、`setLocalThoughtLevel`、`setLocalConfigOption`、`prepareLocalSessionControls`），在写入或返回前均须重新调用 `ctx.access.requireAgent()`，并在中途撤销时返回 `GRANT_REVOKED`。
- **INV-REMOTE-CTRL-05（多运行时一致与规范化推理档位标识）**：
  - `agent.sessions.prepareControls` 仅预热已启用的 ACP 本地会话连接；内置与非 ACP 本地会话（`claude`、`codex`、`cursor`）直接返回 `{ session }`，不拉起连接。
  - 内置智能体在 `agent.agents.updateControls` 中拒绝 `model: null`（`CONFLICT`），但内置会话可在 `agent.sessions.setModel` 中传 `model: null` 以恢复继承智能体默认模型。
  - Cursor 的动态推理参数 ID（`effort`、`reasoning`、`reasoning_effort`、`thinking`）从 `listCursorModels`（`RuntimeModelOption.effort.id`）透传至 `LocalAgentModelCatalogSchema` 与 `modelOptionSchema.effort.controlId`，写入前将合法别名规范化为真实参数 ID（未命中缓存时回退为空通配符 `''`），保证首次连接时 `restoreLocalSessionOverrides` 必定匹配 `CursorConnection.setThoughtLevel`。
  - Claude 模型别名（`sonnet` <-> `claude-sonnet-*`）在闲置校验、闲置投影、在线 `setEffort` 与 `restoreLocalSessionOverrides` 中跨 `id` 与 `resolvedModel` 等价匹配；`claude` 与 `codex` 闲置时均支持重置为 `'default'`；使用 Cherry Gateway 模型的闲置本地会话不会泄露或接受原生推理覆写；在线本地会话调用 `setEffort` 省略可选 `modelId` 时自动解析当前 `thoughtLevel.modelId`。
  - 托管 DeepSeek Harness 的在线网关路由别名（`DEEPSEEK_HARNESS_GATEWAY_ROUTE`）投影为对应的 Cherry Gateway 模型身份，而非原始路由 JSON。
  - `publishLocalSessionInfo` 保留 `structuredClone` 不可变快照，防止连接对象原地修改掩盖后续 `session.updated` 推送。

## 生命周期、故障与恢复

- **闲置 -> 已连接（首次连接 / 重连）**：
  1. 客户端读取 `agent.models.list`（获取 `source`、`effort.controlId`、`options`、`defaultValue`、`capabilities`），并可通过 `agent.sessions.create({ effort })`、`agent.sessions.setModel`、`agent.sessions.setEffort` 或 `agent.sessions.setConfigOption`（针对缓存中的非 `liveOnly` ACP 选项）预先设置闲置控制项。
  2. 闲置推理覆写以规范 `configId`（ACP 或未缓存 Cursor 使用 `''` 通配符）写入 `local_agent.session_overrides`，并触发 `onLocalSessionUpdated` -> `session.updated` 且不递增 `historyRevision`。`localIdleView` 使用与 `restoreLocalSessionOverrides` 一致的通配符与别名匹配谓词。
  3. 首次连接（或 ACP 调用 `agent.sessions.prepareControls`）时，`ensureConnection` 启动驱动，调用 `restoreLocalSessionOverrides`（对当前在线连接有效的 `thoughtLevel` 与 `configOptions` 逐一恢复），应用已配置权限模式，并发布不可变 `LocalAgentSessionView` 快照。
- **已连接在线变更**：
  - 在线 ACP 调用 `setSessionModel` 时依次执行 `selectLocalSessionModel`、持久化 `updateLocalModel` 并调用 `connection.syncLocalModelTarget`，使后续 `reconcile()` 判定为 `'current'` 而无需拆毁连接。
  - 本地会话在原生模型与 Cherry Gateway 模型之间切换（或传 `model: null` 清除覆写）时，通过连接协调平滑重建，并抑制过期的原生推理覆写投影。
- **故障与恢复模式**：
  - **会话忙碌 / 流未结算**：以 `CONFLICT` 拒绝，不产生部分数据库或缓存写入。
  - **异步途中授权被撤销**：异步后 `requireAgent()` 在写入或响应前抛出 `GRANT_REVOKED`。
  - **原生模型探测失败 / Cherry Cloud 刷新失败**：返回 `TARGET_UNAVAILABLE` / `MODEL_UNAVAILABLE`，不破坏既有配置。
  - **选项过期或 `modelId` 不匹配**：以 `CONFLICT` 拒绝，在线连接状态保持不变。
  - **缓存丢失后的幂等 `agent.sessions.create` 重放**：由于 `local_agent.session_overrides` 位于 SQLite 之外的防抖缓存，重放创建请求只会在覆写缺失时安全补写，不会覆盖后续用户修改。
  - **闲置时的 ACP `liveOnly` 选项**：从闲置投影中过滤，并在 `agent.sessions.prepareControls` 建立连接前以 `TARGET_UNAVAILABLE` 拒绝写入。

## 可证伪假设与复审条件

- **假设 1**：基于 `.looseObject()` 增量字段与 JSON-RPC `METHOD_NOT_FOUND` 探测即可完成移动端/桌面端能力协商，无需新增 `connection.hello` 标志。*复审条件*：未来若需在既有方法名上引入无法通过字段存在性或 `METHOD_NOT_FOUND` 区分的不兼容语义变更。
- **假设 2**：`session.controls` 的 6,144 字节 UTF-8 上限可在 16 KiB `agent.events` 批次预算内为会话元数据与协议封装留出充足余量。*复审条件*：若 ACP 服务端普遍需要超过 16 个配置项或无法截断的结构化选项，需改为独立详情 RPC 查询。
- **假设 3**：将闲置本地会话的推理/配置覆写保存在 `CacheService`（`local_agent.session_overrides`，500 条 LRU）已满足需求，因其属于连接前临时偏好且创建重放可补写缺失。*复审条件*：若后续需要多端同步或跨缓存清空的强持久保证，应迁移至 SQLite 列或表。
- **假设 4**：Cursor SDK 的推理参数始终取自 `['effort', 'reasoning', 'reasoning_effort', 'thinking']`（或通过 `RuntimeModelOption.effort.id` 显式暴露）。*复审条件*：若 `@cursor/sdk` 引入非枚举或多参数组合的推理配置模型。

## 备选方案

- **在 `connection.hello` 中新增扁平的 `agentControlsVersion: 1` 标志**：被否决，以避免握手标志蔓延（遵循 [远程任务 API](2026-11-12-remote-task-api.md) 与 `#30737` 不新增握手标志的约定）；增量元数据由字段存在性驱动，新 RPC 在旧版宿主上通过 `METHOD_NOT_FOUND` 降级。
- **将控制项修改纳入 `commandId` 回执机制**：被否决，因为期望态配置编辑本身幂等，纳入回执会消耗每台设备 10,000 条命令回执的日志配额。
- **将风险确认门禁或模型切换逻辑放在 `remoteAccess` 处理器内**：被否决，因为这会在 `AgentSessionRuntimeService` 与 `AgentService` 之外重复业务规则，导致桌面端与远程行为漂移。
- **在每条 `agent.sessions.list` 返回项中携带 `controls`**：被否决，因为冗长的 ACP `configOptions` 会挤占 62 KiB 分页预算。
- **原样持久化调用方传入的 Cursor 推理别名**：被否决，因为 `CursorConnection.setThoughtLevel` 要求精确匹配动态参数 ID（如 `reasoning_effort` 而非 `effort`），会导致首次连接时覆写被静默丢弃。

## 决策

新增模块化协议子表 `packages/remote-protocol/src/agent/controls.ts`，提供 6 个幂等查询型控制 RPC（`agent.agents.get`、`agent.agents.updateControls`、`agent.sessions.setModel`、`agent.sessions.setEffort`、`agent.sessions.setConfigOption`、`agent.sessions.prepareControls`）；在 `.looseObject()` schema 上以可选字段增强 `agent.agents.list`、`agent.models.list`（含 `effort.controlId`）、`agent.sessions.create`（可选 `effort`）与 `sessionSchema.controls`，且不新增 `connection.hello` 能力标志；将所有权威写入、忙碌保护、风险确认门禁与覆写恢复保留在主进程领域服务（`AgentService`、`AgentSessionService`、`AgentSessionRuntimeService`）内；由本地运行时适配器（`@cherrystudio/agent-runtime`、`@cherrystudio/agent-runtime-claude-code`、`@cherrystudio/agent-runtime-cursor`）透传规范 `resolvedModel` 与 `effort.id`；并严格执行白名单脱敏与 6 KiB / 16 KiB UTF-8 线协议预算。

## 兼容性与迁移

- 无需 SQLite 数据库迁移，直接复用既有 `sessions.local_model`、`sessions.model`、`agents.configuration` 以及 `CacheService` 的 `local_agent.session_overrides`。
- 所有新增协议字段均为 `.looseObject()` 上的可选字段，`@cherrystudio/remote-protocol-v0` 消费方继续兼容检查点与 `session.updated` 事件批次解析。
- 旧版桌面端缺少这些方法时返回 JSON-RPC `METHOD_NOT_FOUND` 并省略增量字段；新版客户端按字段存在性及 `METHOD_NOT_FOUND` 优雅降级。
- 工作区包发布通过 changeset 跟踪：`@cherrystudio/remote-protocol`（minor）以及 `@cherrystudio/agent-runtime`、`@cherrystudio/agent-runtime-claude-code`、`@cherrystudio/agent-runtime-cursor`（patch）。

## 后果

不新增 `connection.hello` 能力标志；客户端依据增量响应字段存在性识别扩展元数据，对旧版宿主调用新控制 RPC 时需处理 JSON-RPC `METHOD_NOT_FOUND`，并应通过 `agent.sessions.get`（或订阅流）而非 `agent.sessions.list` 获取 `session.controls`。当 `session.controls` 超过 6 KiB UTF-8 时，`boundSessionControls` 会移除描述并裁剪尾部 `configOptions` 且标记 `configOptionsTruncated: true`，客户端需妥善处理截断列表。移动端 UI 接入依赖于发布 `@cherrystudio/remote-protocol` 的 minor 版本。

## 验证

- AC1 — `packages/remote-protocol/tests/controls.test.ts`（`pnpm test:remote-protocol`）：验证全部 6 个幂等查询型控制 RPC schema、`agent.sessions.create` 的可选 `effort`、`modelOptionSchema.effort.controlId` 以及 v0/v1 协议兼容性，且不引入新的 `connection.hello` 能力标志。
- AC2 — `src/main/services/remoteAccess/__tests__/agentControls.test.ts`（`pnpm test:main`）：验证 `agent.agents.get` 脱敏凭据与宿主路径、执行 `agentLocalRuntimeSummarySchema` 白名单，并将指令限制在 16 KiB UTF-8 内且标记 `instructionsTruncated`。
- AC3 — `src/main/services/remoteAccess/__tests__/agentControls.test.ts` 与 `src/main/services/remoteAccess/__tests__/agent.test.ts`（`pnpm test:main`）：验证 `agent.agents.list` 与 `agent.models.list` 的增强元数据（`agentType`、`presetId`、`modelDefaultKind`、`permissionMode`、`source`、`iconModelId`、`providerIconHint`、`effort.controlId`、`effort`、`serviceTier`、`capabilities`）、Claude `resolvedModel` 图标身份以及 `findByIdsTx` 批量查询。
- AC4 — `src/main/services/remoteAccess/__tests__/agentControls.test.ts`（`pnpm test:main`）：验证 `agent.agents.updateControls` 参数校验、`confirmedFullAccess` 确认门禁、拒绝不支持模式与内置 `model: null`、闲置本地 `permission_mode` 映射以及保持 `historyRevision` 不变的 `session.updated` 广播。
- AC5 — `packages/agent-runtime-cursor/tests/cursorSession.test.ts`、`src/main/data/services/__tests__/AgentSessionService.test.ts`、`src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`、`src/main/ai/runtime/__tests__/LocalConnection.modelTarget.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentControls.test.ts`：验证 `agent.sessions.setModel`、`setEffort`（覆盖内置、在线/闲置 ACP、Claude 别名、Codex `default` 重置、Cherry Gateway 拒绝、省略可选 `modelId` 以及 Cursor 动态 `effort.id` 规范化并在首次连接经由真实 `CursorConnection.setThoughtLevel` 恢复）、`setConfigOption`（含 `confirmedRisk`）、仅限 ACP 的 `prepareControls`、`agent.sessions.create` `effort` 补写与 Cursor 别名规范化、忙碌 `CONFLICT` 保护、`updatedAt` 保持不变以及异步后 `GRANT_REVOKED` 校验。
- AC6 — `src/main/services/remoteAccess/__tests__/agentControls.test.ts` 与 `packages/remote-protocol/tests/controls.test.ts`：验证 `agent.sessions.list` 省略 `controls`、`boundSessionControls` 将 `session.controls` 约束在 6 KiB UTF-8 以内（满足 16 KiB 事件批次预算）以及 `@cherrystudio/remote-protocol-v0` 消费方持续兼容事件与检查点解析。
