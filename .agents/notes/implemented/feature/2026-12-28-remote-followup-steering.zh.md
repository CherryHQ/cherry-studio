# Agent Note: 通过 Remote Access 暴露执行中后续消息队列与引导控制

Status: implemented

[English](2026-12-28-remote-followup-steering.md) | 中文

## 问题

远程客户端此前只能通过携带 `expectedIdleRevision` 的 `agent.messages.send` 提交轮次，在智能体会话执行期间该请求会被拒绝。桌面端原本就通过两种依赖运行时的后端支持后续消息排队与引导——`pi-durable` 会话使用持久化 SQLite 暂存，其他本地智能体运行时使用内存版 `ComposerFollowupQueueService`——但两者均未暴露到远程传输协议中。远程客户端因此无法查看排队项，无法编辑、重排或撤回待发送消息，也无法暂停/恢复队列消费或在执行中直接引导当前轮次，且难以避免临时上传附件被提前清理、并发写覆盖或无关的 `historyRevision` 抖动。

## 限界上下文与领域模型

三个限界上下文协作管理执行中的后续消息，且绝不跨边界泄露内部标识：

- **远程 Agent 协议层（`packages/remote-protocol/src/agent/followups.ts`、`resources.ts`）**：定义以 `sessionId` 为主键的统一**后续消息队列**模型，包含 `queueRevision`、`paused`、`persistence`（`durable` | `memory`）、`canPause`、`canSteer` 以及有序的**后续消息项**（`followupId`、单条 `revision`、`text`、不透明 `attachments`、`state`：`queued` | `editing` | `sending`），并在会话读取与 `session.updated` 事件中提供有界的 `sessionSchema.followups` 摘要。所有附件仅投影为不透明协议元数据（`attachmentId`、`filename`、`mediaType`，以及可选的 `byteLength`、`sha256`），宿主机路径、`topicId` 与 `contextId` 绝不进入协议层。
- **Agent 会话运行时与后续消息编排层（`AgentFollowupService`、`AgentSessionRuntimeService`、`AgentChatContextProvider`、`ComposerFollowupQueueService`）**：按 `sessionId` 解析权威后端（`pi-durable` 持久化收件箱与 SQLite `stagedFollowup` 行，或按 `topicId` 索引的内存 `ComposerFollowupQueueService`），维护单调递增的 `queueRevision` 与单条 `revision`，执行轮次/执行围栏校验（`expectedExecutionId`、`expectedTurnId`、`requireBusy`、`requireNativeSteer`、当前轮次配置兼容性），并管理预发布远程附件（`prePublishedPart`）的 `FileManager.retainTemporaryEntry` 生命周期句柄。
- **Remote Access 命令与同步网关（`agentFollowupHandlers.ts`、`RemoteCommandService`、`RemoteUploads`、`AttachmentPresenceService`、`RemoteAgentHub`、`sessionSyncBridge.ts`）**：强制执行 `agent` 授权校验、基于规范命令摘要（`encodeAgentCommand`）的持久化 `commandId` 幂等、上传暂存与过期控制、`selectionId` 在线展示交接，以及在不推进 `historyRevision` 前提下的 `session.updated` 投影同步。

## 所有权与边界

- **`AgentFollowupService`（`src/main/ai/agentSession/AgentFollowupService.ts`）** 是主进程中唯一的远程后续消息领域门面。远程 RPC 处理器（`src/main/services/remoteAccess/agentFollowupHandlers.ts`）仅做薄层适配，将 `AgentFollowupError` 映射为 `RemoteRpcError`，绝不直接访问 `ComposerFollowupQueueService`、`CacheService` 或运行时连接。
- **`AgentSessionRuntimeService`** 拥有 `pi-durable` 实时队列投影（`AGENT_SESSION_FOLLOWUPS_CACHE_KEY`）、单调递增的持久化 `followupQueueRevisions`、`onFollowupsChanged`、按会话串行化的无头 `editFollowupAtomic`、实时引导能力判定（`canSteerFollowups`、`getActiveSteerableTurnId`、`getActiveSteerableTurnConfig`、`canAcceptNativeSteer`）、带执行与轮次围栏的 `changeFollowups`，以及同时覆盖实时缓存与冷重启 SQLite `stagedFollowups` 的 `getSessionBusyState(..., { scope: 'archive' })`。
- **`ComposerFollowupQueueService`** 是内存版后续消息队列的权威写入者，负责跨空队列周期单调递增的 `queueRevision`、带 CAS `updateItem` 的单条 `revision`、`FileManager.retainTemporaryEntry` 句柄管理、为桌面端窗口取出编辑的条目保留的文件，以及 IPC 信任边界校验（当 `windowId !== undefined` 时，仅允许渲染进程原样往返该窗口取出的条目的 `prePublishedPart`）。[排队后续消息编辑笔记](../simplification/2026-12-28-queued-follow-up-edit-as-draft.md)用这种移除替换了桌面端编辑租约。
- **`AgentSessionMessageService`** 拥有持久化 SQLite 暂存（`stageFollowup: true`）、批量冷重启计数（`countStagedFollowupsBySessionIds`），并保证在暂存项通过 `publishStagedFollowup` 正式提升前不推进 `session.updatedAt` 与 `historyRevision`。
- **`RemoteAgentHub` 与 `sessionSyncBridge.ts`** 订阅 `ComposerFollowupQueueService.onSessionChanged` 与 `AgentSessionRuntimeService.onFollowupsChanged`，以 `messagesChanged = false` 发布 `session.updated`；`hub.activeExecutionId` 在命中空闲日志时主动轮询 `journal.poll()`，确保桌面端本地启动的轮次立即对远程后续消息请求可见。
- **桌面端输入框（`AgentComposer.tsx`、`useFollowupQueue.ts`、`agentFileParts.ts`、`buildFileParts.ts`）** 作为队列消费者与编辑器，在编辑或发送远程排队项时原样复用 `prePublishedPart`，绝不重复创建内部 `FileManager` 条目。

## 不变量

- **不透明协议边界**：`sessionSchema.followups` 与 `agent.followups.*` 绝不泄露宿主机路径、内部 URL、`topicId` 或 `contextId`；同一条目内跨来源重复附件会按确定性规则消歧生成唯一 `attachmentId`，确保 `retainAttachmentIds` 无损且无冲突。
- **IPC `prePublishedPart` 信任边界**：`composerFileMessagePartSchema` 拒绝非 `file://` URL 及非法 `FileEntryId` 元数据；`ComposerFollowupQueueService` 拒绝任何来自渲染进程（`windowId !== undefined`）且未与该窗口取出编辑的条目的权威记录深度相等的 `prePublishedPart`，防止 URL 或 `fileEntryId` 伪造。
- **避免无关 `historyRevision` 抖动**：暂存、编辑、重排、撤回或暂停后续消息绝不推进 `session.updatedAt` 或 `historyRevision`；仅在消息提升或提交为正式轮次时才递增 `historyRevision`。
- **严格的执行、轮次与引导配置围栏**：`agent.followups.enqueue` 在 `queue` 与 `steer` 模式下均要求存在活跃执行（空闲时返回 `CONFLICT`）；`requireNativeSteer` 在持久化任何用户消息前校验运行时 `threadInput.steer.submit` 能力、活跃轮次 ID、会话模型未在轮次中途切换，以及 `reasoningEffort` / `serviceTier` / `fastMode` / 知识库范围匹配（`canAcceptNativeSteer`），确保带围栏引导绝不静默降级为 `queue-turn`。持久化 `steer` 同样在 `AgentSessionRuntimeService.changeFollowups` 内再次校验 `expectedTurnId` 与 `verifyExecution`。
- **乐观并发与编辑锁隔离**：变更操作校验 `expectedRevision`、`expectedOrder` 或 `expectedQueueRevision`（漂移时返回 `CONFLICT`）；无头 `editFollowupAtomic` 绝不抢占持久化队列上活跃的桌面端编辑锁，且失败时必定执行 `cancel-edit`；被桌面端窗口取出编辑的内存队列条目已经离开队列，因此对它的远程变更会因找不到条目而失败；内存队列远程编辑保留非文件类桌面端草稿 token（技能、知识库、模型提及）及调用方 `retainAttachmentIds` 顺序。
- **临时上传保留与合计配额**：`ComposerFollowupQueueService` 在变更队列状态前获取 `FileManager.retainTemporaryEntry` 句柄，并在移除、撤回、派发落库后或服务停止时释放；`agent.followups.edit` 对保留与新增附件的合计数量（8 个文件）与总字节数（2 GiB）执行上限校验（超限返回 `RESOURCE_EXHAUSTED`）。
- **归档安全**：只要存在内存队列项、实时持久化队列项或冷重启 SQLite `stagedFollowups`，`getSessionBusyState(sessionId, { scope: 'archive' })` 均返回 `{ busy: true, reason: 'queued_followups' }`，防止归档时静默丢弃未发送用户输入。
- **持久化幂等与冻结上传引用**：全部六个变更方法在 `RemoteCommandService` 中记录规范化 `commandId` 回执；完全相同的重试即使在上传保留期过期后也原样重放已记录回执，而在同一 `commandId` 下修改载荷会返回 `IDEMPOTENCY_CONFLICT`。

## 生命周期、失败与恢复

- **入队与消费**：远程 `agent.followups.enqueue` 通过 `RemoteUploads.withFiles` 固定上传条目并复检 `access.requireAgent()`，随后按后端走 `followUp: true` 派发（`pi-durable` SQLite 暂存）或携带 `FileManager.retainTemporaryEntry` 句柄与预分配 `userMessageId` 写入 `ComposerFollowupQueueService`。`mode: 'queue'` 生效后调用 `AttachmentPresenceService.clear` 清理 `selectionId` 展示芯片，避免桌面端残留上传中横幅；`mode: 'steer'` 生效后保持 `selectionId` 经由 `commandId` -> `userMessageId` 关联直至可见用户消息渲染，与 `agent.messages.send` 保持一致。
- **中途失败与锁恢复**：若上传校验失败、授权撤销（`GRANT_REVOKED`）、会话转为空闲（`CONFLICT`）或临时保留句柄获取抛错，队列状态保持不变且已新获取的保留句柄会立即回滚。若 `editFollowupAtomic` 在 `begin-edit` 之后失败，`finally` 路径会调用 `cancel-edit` 释放编辑锁。桌面端窗口关闭或回收至窗口池时，`ComposerFollowupQueueService` 释放为该窗口取出编辑的条目保留的文件。
- **冷重启与重连**：内存队列（`persistence: 'memory'`）与进程同生命周期，重启后清空。持久化队列（`persistence: 'durable'`）保留在 SQLite（`stagedFollowup: true`）中：运行时重新连接前，`AgentFollowupService.list` 与 `getSummaries` 直接回退读取 SQLite（列表场景通过 `countStagedFollowupsBySessionIds` 单次批量计数），`getSessionBusyState(..., { scope: 'archive' })` 仍以 `queued_followups` 拦截归档，写操作则返回 `TARGET_UNAVAILABLE` 直至运行时重连完成。

## 可证伪假设与重新评估条件

- **假设 1**：通过增量字段 `sessionSchema.followups` 存在性与 JSON-RPC `METHOD_NOT_FOUND` 即可满足远程客户端能力发现，无需新增 `connection.hello` 标志。**重新评估条件**：客户端需要在调用 `agent.sessions.list` 或 `agent.followups.*` 之前于握手阶段预先协商后续消息子能力。
- **假设 2**：`pi-durable` 不支持宿主主动暂停队列（`canPause: false`），仅支持通过 `resume` 恢复由运行时暂停的队列。**重新评估条件**：上游 `@earendil-works/pi-durable` 新增显式持久化暂停语义（`canPause: true` 与持久化 `pause` 操作）。
- **假设 3**：内存版输入框队列保持进程内存储而非写入 SQLite，客户端通过 `persistence: 'memory'` 向用户呈现该语义。**重新评估条件**：桌面端将 `ComposerFollowupQueueService` 迁移至 SQLite 持久化，使双后端统一收敛为 `persistence: 'durable'`。
- **假设 4**：远程 `agent.followups.enqueue({ mode: 'steer' })` 协议不含轮次级 `reasoningEffort` / `serviceTier` / `fastMode` 字段，直接继承当前可引导轮次的配置以确保能够平滑引导桌面端发起的轮次。**重新评估条件**：远程协议在后续消息命令上新增显式轮次模型或推理配置覆盖字段。

## 考虑过的替代方案

- 在 `connection.hello` 中新增扁平的后续消息能力标志的方案被否决，以避免 hello 能力标志膨胀（沿用 [Remote Task API](2026-11-12-remote-task-api.md) 的做法），因为增量 RPC 方法与队列元数据本身可通过字段存在性（`sessionSchema.followups`）和 JSON-RPC `METHOD_NOT_FOUND` 平滑降级。
- 为 `pi-durable` 与内存输入框队列分别暴露两套 RPC 的方案被否决，因为远程客户端应面向统一队列契约和显式能力标志（`persistence`、`canPause`、`canSteer`）编程，而不是感知宿主机运行时类型。
- 允许 `agent.sessions.archive` 静默丢弃排队后续消息的方案被否决，因为未发送用户输入会在无确认的情况下丢失；在实时与冷重启队列上统一返回 `CONFLICT`（`queued_followups`）才能保护明确的用户意图。
- 每次后续消息队列变更都递增 `historyRevision` 的方案被否决，因为那会在已提交历史未变化时迫使远程客户端重复拉取消息历史。
- 在 `ComposerFollowupQueueService` 中无条件信任渲染进程传入 `prePublishedPart` 的方案被否决，因为受损渲染进程可能借此向主进程注入任意 `file://` URL 或伪造 `fileEntryId`；结合 schema 校验与主进程对窗口取出条目的权威比对可在不影响桌面端编辑的前提下封闭该边界。

## 决策

在现有 `agent` 授权下，不修改 `connection.hello`，在 `packages/remote-protocol/src/agent/followups.ts` 中新增以 `sessionId` 为主键的统一后续消息协议：`agent.followups.list`、六个基于持久化 `commandId` 的变更方法（`enqueue`、`steer`、`edit`、`reorder`、`withdraw`、`setPaused`）以及可选的 `sessionSchema.followups`（`revision`、`count`、`paused`、`persistence`、`canPause`、`canSteer`），所有协议对象均使用 `.looseObject()` 以保持 v1 向后兼容。

在主进程中通过 `AgentFollowupService`（`src/main/ai/agentSession/AgentFollowupService.ts`）统一封装两种后端，在 `src/main/services/remoteAccess/agentFollowupHandlers.ts` 中暴露薄层 RPC 处理器，通过 `sessionSyncBridge.ts` 以 `messagesChanged = false` 发布 `session.updated`，并在 `ComposerFollowupQueueService`、`AgentSessionRuntimeService`、`AgentChatContextProvider`、`AgentSessionMessageService`、`RemoteAgentHub` 与 `src/shared/ipc/schemas/ai.ts` 中全面落实上述不变量。

## 后果

基于内存的输入框后续消息队列仍与桌面端进程生命周期绑定，重启后不会保留，客户端可通过 `persistence: 'memory'` 向用户呈现该语义。归档存在内存队列项或实时/冷重启持久化暂存后续消息的会话时，必须先消费或撤回队列，而不再隐式丢弃未发送项。消费 `@cherrystudio/remote-protocol` 的移动端及其他远程客户端可通过检测增量 `sessionSchema.followups` 字段存在性并在旧宿主机上处理 JSON-RPC `METHOD_NOT_FOUND` 渐进接入后续消息队列与引导界面，同时桌面端输入框可以安全地编辑与重新排队携带远程附件的条目，既不产生重复内部文件条目，也不削弱 IPC 信任边界。

## 验证

- AC1 — `packages/remote-protocol/tests/followups.test.ts`：验证不改动 `connection.hello` 前提下的 `sessionSchema.followups`、不透明 `followupAttachmentSchema`、全部 7 个后续消息 RPC schema、规范命令编码及 v1 向后兼容性。
- AC2 — `src/main/ai/__tests__/ComposerFollowupQueueService.test.ts` 与 `src/shared/ipc/schemas/__tests__/ai.test.ts`：验证单调 `queueRevision`、带 CAS `updateItem` 的单条 `revision`、`FileManager.retainTemporaryEntry` 保留与释放、不暂停队列的带围栏派发，以及 `prePublishedPart` 的 IPC schema 与渲染进程信任边界校验。
- AC3 — `src/main/data/services/__tests__/AgentSessionSubmission.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`：验证 `stageFollowup` 在提升前保持 `session.updatedAt` 不变、无头 `editFollowupAtomic` 遵守活跃编辑锁并在失败时执行 `cancel-edit`、冷重启 `stagedFollowups` 阻止归档（`queued_followups`）、引导配置与模型漂移校验（`canAcceptNativeSteer`），以及持久化 `steer` 在 `changeFollowups` 内的 `expectedTurnId`/`verifyExecution` 围栏。
- AC4 — `src/main/services/remoteAccess/__tests__/agentFollowups.test.ts`：验证双后端全部 7 个 RPC、持久化 `commandId` 重放与 `IDEMPOTENCY_CONFLICT`、乐观 revision/order/execution `CONFLICT` 校验、桌面端编辑附件往返、非文件桌面端草稿 token 保留、重复 `attachmentId` 消歧、活跃轮次引导配置透传、桌面端本地启动轮次时的空闲日志轮询、编辑合并附件数量/字节上限、`pi-durable` `PAUSE_UNSUPPORTED`、`selectionId` 在线展示生命周期，以及时钟控制的上传过期与冻结引用重放语义。
- AC5 — `src/main/services/remoteAccess/__tests__/agentFollowups.test.ts`、`src/renderer/components/composer/variants/shared/__tests__/composerQueuedPayload.test.ts` 与 `src/renderer/utils/file/__tests__/buildFileParts.test.ts`：验证 `session.updated` 在不递增 `historyRevision` 前提下同步后续消息摘要变更（含 v0 客户端兼容），以及桌面端输入框工具函数原样复用 `prePublishedPart` 而不创建重复内部文件条目。
- AC6 — `pnpm docs:check`、`pnpm docs:check-pairing` 与 `pnpm changeset status --since=origin/main`：验证 `packages/remote-protocol/README.md`、`.changeset/remote-protocol-followup-steering.md` 与本领域优先（DDD）双语 Agent Note 通过全部仓库文档与发版门禁。
