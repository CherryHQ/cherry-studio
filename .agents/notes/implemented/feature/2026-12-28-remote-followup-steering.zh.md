# Agent Note: 通过 Remote Access 暴露执行中后续消息队列与引导控制

Status: implemented

[English](2026-12-28-remote-followup-steering.md) | 中文

## Problem

远程客户端此前只能通过携带 `expectedIdleRevision` 的 `agent.messages.send` 提交轮次，在智能体会话执行期间该请求会被拒绝。桌面端原本就通过两种依赖运行时的后端支持后续消息排队与引导——`pi-durable` 会话使用持久化 SQLite 暂存，其他本地智能体运行时使用内存版 `ComposerFollowupQueueService`——但两者均未暴露到远程传输协议中。远程客户端因此无法查看排队项，无法编辑、重排或撤回待发送消息，也无法暂停/恢复队列消费或在执行中直接引导当前轮次，且难以避免临时上传附件被提前清理、并发写覆盖或无关的 `historyRevision` 抖动。

## 决策

在现有 Agent 授权下，不在 `connection.hello` 中新增能力标志，而是在 `packages/remote-protocol/src/agent/followups.ts` 中新增以 `sessionId` 为主键的统一后续消息协议：`agent.followups.list`、六个基于持久化 `commandId` 的变更方法（`enqueue`、`steer`、`edit`、`reorder`、`withdraw`、`setPaused`），以及可选的有界 `sessionSchema.followups` 摘要（`revision`、`count`、`paused`、`persistence`、`canPause`、`canSteer`）。所有协议 schema 均采用 `.looseObject()`，附件元数据仅暴露不透明字段（`followupAttachmentSchema`：`attachmentId`、`filename`、`mediaType`，以及可选的 `byteLength` 和 `sha256`），绝不在协议层泄露宿主机文件路径或内部 `topicId` / `contextId` 标识；旧版 v1 客户端保持向后兼容，新版客户端则通过增量字段/事件存在性与旧宿主机上的 JSON-RPC `METHOD_NOT_FOUND` 平滑降级。

在主进程中通过 `AgentFollowupService`（`src/main/ai/agentSession/AgentFollowupService.ts`）封装两种后端，并在 `src/main/services/remoteAccess/agentFollowupHandlers.ts` 与 `src/main/services/remoteAccess/sessionSyncBridge.ts` 中接入薄层 RPC 处理与状态同步：

- `AgentSessionMessageService.saveMessageTx` 在 `stageFollowup: true` 时跳过 `touchUpdatedAtTx`，使 `session.updatedAt` 与 `historyRevision` 在后续消息正式提升进入对话历史前保持不变；`sessionSyncBridge.ts` 在队列变更时以 `messagesChanged = false` 发布 `session.updated`。
- `ComposerFollowupQueueService` 跨空队列周期单调递增 `queueRevision`，为每个队列项维护 `revision` 与原子 CAS `updateItem`，在桌面端编辑期间保留预发布的远程附件（`prePublishedPart`）及对应的输入框文件 token，透传预分配的 `userMessageId` 与带执行围栏的引导选项（`requireBusy`、`requireNativeSteer`、`expectedTurnId`、`verifyExecution`），并为预发布的远程附件获取和释放 `FileManager.retainTemporaryEntry` 句柄，确保排队中的上传文件在派发前不会被垃圾回收。
- `AgentSessionRuntimeService` 提供 `onFollowupsChanged`、`getFollowupQueueRevision`、`getActiveSteerableTurnId`、`canSteerFollowups`（统一按活跃连接的 `threadInput.steer.submit` 能力计算，绝不为 Copilot ACP 等不支持原生引导的内存运行时无条件返回 `true`）与按会话串行化的无头 `editFollowupAtomic`（绝不抢占活跃的桌面端输入框编辑锁），支持冷重启后回退读取 SQLite `stagedFollowups`（列表查询通过 `countStagedFollowupsBySessionIds` 单次分组批量统计），并将 `queued_followups` 纳入 `getSessionBusyState(..., { scope: 'archive' })`，使包含未发送排队消息的会话在归档时返回 `CONFLICT`。
- 明确暴露并强制执行能力与准入约束而非隐式屏蔽：`agent.followups.enqueue` 在 `queue` 与 `steer` 模式下均要求存在活跃执行（空闲会话应改用 `agent.messages.send`），`agent.followups.edit` 对保留与新增附件的合计数量（8 个文件）和总字节数（2 GiB）统一执行上限校验（超限返回 `RESOURCE_EXHAUSTED`），`pi-durable` 返回 `persistence: 'durable'` 与 `canPause: false` 并在收到 `setPaused({ paused: true })` 时返回 `CONFLICT`（`details.code: 'PAUSE_UNSUPPORTED'`）；内存队列会话则返回 `persistence: 'memory'` 与 `canPause: true`。

## Alternatives considered

- 在 `connection.hello` 中新增扁平的后续消息能力标志的方案被否决，以避免 hello 能力标志膨胀（沿用 [Remote Task API](2026-11-12-remote-task-api.md) 的做法），因为增量 RPC 方法与队列元数据本身可通过字段存在性（`sessionSchema.followups`）和 JSON-RPC `METHOD_NOT_FOUND` 平滑降级。
- 为 `pi-durable` 与内存输入框队列分别暴露两套 RPC 的方案被否决，因为远程客户端应面向统一队列契约和显式能力标志（`persistence`、`canPause`、`canSteer`）编程，而不是感知宿主机运行时类型。
- 允许 `agent.sessions.archive` 静默丢弃排队中的内存后续消息同样被否决，因为未发送的用户输入会在无确认的情况下丢失，返回 `CONFLICT` 才能保护明确的用户意图。
- 每次后续消息队列变更都递增 `historyRevision` 的方案也被否决，因为那会在已提交历史未变化时迫使远程客户端重复拉取消息历史。

## 验证

- AC1 — `packages/remote-protocol/src/agent/followups.ts`、`packages/remote-protocol/src/agent/resources.ts` 与 `packages/remote-protocol/tests/followups.test.ts` 在不改动 `connection.hello` 的前提下定义并验证了 `sessionSchema.followups`、不透明 `followupAttachmentSchema`、全部 7 个后续消息 RPC schema、规范命令编码及 v1 向后兼容性。
- AC2 — `src/main/ai/ComposerFollowupQueueService.ts`、`src/main/ai/agentSession/AgentSessionRuntimeService.ts`、`src/main/ai/__tests__/ComposerFollowupQueueService.test.ts` 与 `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts` 实现并验证了单调 `queueRevision`、带 CAS `updateItem` 的单条 `revision`、`FileManager.retainTemporaryEntry` 保留与释放，以及 `queued_followups` 归档忙碌保护。
- AC3 — `src/main/data/services/AgentSessionMessageService.ts`、`src/main/ai/agentSession/AgentSessionRuntimeService.ts`、`src/main/data/services/__tests__/AgentSessionSubmission.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentFollowups.test.ts` 验证了 `stageFollowup` 在提升前保持 `session.updatedAt` 不变、无头 `editFollowupAtomic` 遵守活跃编辑锁、冷重启后 `stagedFollowups` 回退读取正常，以及 `pi-durable` 对 `paused: true` 返回 `CONFLICT`（`PAUSE_UNSUPPORTED`）。
- AC4 — `src/main/ai/agentSession/AgentFollowupService.ts`、`src/main/services/remoteAccess/agentFollowupHandlers.ts`、`src/main/services/remoteAccess/agentHandlers.ts` 与 `src/main/services/remoteAccess/__tests__/agentFollowups.test.ts` 验证了双后端下全部 7 个 RPC、持久化 `commandId` 重放与 `IDEMPOTENCY_CONFLICT`、乐观 revision/order/execution `CONFLICT` 校验、桌面端编辑附件往返、编辑合并附件数量/字节上限、运行时引导能力与执行围栏、冷/热空闲拒绝、`selectionId` 在线展示生命周期，以及时钟控制的上传过期与冻结引用重放语义。
- AC5 — `src/main/services/remoteAccess/sessionSyncBridge.ts`、`src/main/services/remoteAccess/agentQueries.ts` 与 `src/main/services/remoteAccess/__tests__/agentFollowups.test.ts` 验证了 `session.updated` 在不递增 `historyRevision` 的前提下同步后续消息摘要变更，并保持旧版客户端兼容。
- AC6 — `packages/remote-protocol/README.md`、`.changeset/remote-protocol-followup-steering.md` 与本双语 Agent Note 通过了 `pnpm docs:check`、`pnpm docs:check-pairing` 与 `pnpm exec changeset status --since=origin/main`。

## 后果

基于内存的输入框后续消息队列仍与桌面端进程生命周期绑定，重启后不会保留，客户端可通过 `persistence: 'memory'` 向用户呈现该语义。归档存在排队内存后续消息的会话时，必须先消费或撤回队列，而不再隐式丢弃未发送项。消费 `@cherrystudio/remote-protocol` 的移动端及其他远程客户端可通过检测增量 `sessionSchema.followups` 字段存在性并在旧宿主机上处理 JSON-RPC `METHOD_NOT_FOUND` 渐进接入后续消息队列与引导界面，无需新增 `connection.hello` 标志。
