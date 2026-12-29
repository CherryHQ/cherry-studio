# Agent Note: 跨会话待办收件箱与增量目录同步

Status: implemented

[English](2026-12-28-remote-attention-catalog-sync.md) | 中文

## Problem

远程客户端此前只能通过 `agent.interactions.list` 每次查询单个已订阅会话的待审批工具调用，且 `sessionSchema` 未暴露 `pendingInteractionCount`。为了发现阻塞中的审批或桌面端的智能体与会话变更，客户端不得不逐个轮询所有会话，带来 N+1 SQLite 扫描以及桌面端不必要的日志实例分配。

## 决策

在现有智能体授权下，将跨会话待办发现与增量目录同步作为严格拉取模式的 v1 扩展加入，不新增 `connection.hello` 能力标志。旧版服务端在遇到新增方法时返回 JSON-RPC `METHOD_NOT_FOUND`，且 `sessionSchema.pendingInteractionCount` 为可选字段。由于 v1 的 `agentNotificationSchema` 是封闭联合类型（仅包含 `agent.events` 和 `resetRequired`），服务端在 v1 中不发送任何未经请求的目录或待办通知；连接级推送（`agent.catalog.changed`）推迟到协议 v2（#26918）。

在 `packages/remote-protocol/src/agent/attention.ts` 中新增模块化协议定义，并在 `packages/remote-protocol/src/agent/resources.ts` 中为 `sessionSchema` 新增可选的 `pendingInteractionCount`：

- `agent.attention.list` 返回 `catalogEpoch`、`catalogRevision`、`attentionRevision`、按字节预算分页的判别联合 `attentionItemSchema` 列表（待处理的 `interaction` 项携带紧凑的 `interactionSummarySchema` 快照，随后为前台活跃的 `execution` 项，携带实时流按次唯一的 `runId` 以及仅基于前台执行的 `awaiting-approval` 状态），以及第一页的 `summary`（`pendingInteractionCount`、`activeExecutionCount`）。客户端无需在列表查询时订阅会话或分配会话日志，即可直接通过 `agent.interactions.respond` 响应未订阅的待审批项，或使用精确执行 ID 通过 `agent.executions.cancel` 取消发现的桌面端执行。
- `agent.catalog.sync` 基于内存中的 `RemoteCatalogTracker`（容量上限为 256 条环形缓冲和 256 个 `changedSessionIds`）并配合按 `attentionRevision` 失效的有界计数缓存响应增量变更查询。修订号未变化（或仅发生非 `attention` 域目录变更）时直接返回缓存计数，不重新扫描 SQLite、实时审批注册表或活跃流；当 `catalogEpoch` 缺失或不匹配、`sinceRevision` 无效，或历史与会话 ID 列表溢出时返回 `truncated: true`，提示客户端执行全量刷新。

主进程各归属服务保持权威且无需任何数据库迁移：

- `AgentSessionMessageService.listPendingApprovalParts` 与批量 `listPendingApprovalIdsBySessionIds` 复用现有的 `agent_session_message_part_approval_requested_idx` 部分索引，同时强制执行全部四项资格谓词（`type = 'conversation'`、未删除会话、非空 `agentId` 及未删除智能体）。
- `ToolApprovalRegistry.listPending` 暴露携带 `requestedAt` 与 `providerMetadata` 的内存实时审批，并排除仅桌面端展示的 `'application'` 呈现类型提示。同时存在于内存与 SQLite 的 `'message'` 呈现类型审批按 `approvalId` 去重，确保每项只出现并计数一次。
- `sessionSyncBridge.ts` 订阅 `AgentSessionService`、`AgentService`、`PinService`、`ToolApprovalRegistry` 与 `AiStreamManager.onTopicActivityChanged`，用于推进 `RemoteCatalogTracker`（覆盖智能体与会话的置顶、取消置顶及置顶重排变更）并在不递增 `historyRevision` 的前提下更新已订阅日志的 `pendingInteractionCount`。两个待办 RPC 处理器保持同步执行，避免授权撤销与读取之间产生竞态。

## Alternatives considered

- 新增扁平的单功能 `connection.hello` 能力标志已被否决，以避免 hello 标志蔓延（遵循 [Remote Task API](2026-11-12-remote-task-api.md)），因为新增方法与按需订阅在旧版服务端上会通过 JSON-RPC `METHOD_NOT_FOUND` 自然降级，且 `pendingInteractionCount` 可通过可选字段是否存在自然降级。
- 对每个会话循环调用 `listPersistedInteractions(sessionId)` 已被否决，因为在 `agent_session_message_part_approval_requested_idx` 已能以 O(待审批数) 回答跨会话查询的情况下，逐会话查询会造成 N+1 SQLite 扫描。
- 向 v1 `agentNotificationSchema` 添加新的未请求通知已被否决，因为 v1 客户端校验封闭通知联合类型，遇到未知方法会报错；`RemoteCatalogTracker` 的状态机设计可直接复用于协议 v2（#26918）的推送通知。
- 在 `agent.attention.list` 中为会话分配 `RemoteAgentHub` 日志实例已被否决，因为跨大量会话查询会耗尽 `MAX_JOURNALS`；使用只读的 `peekJournal` 可避免分配。

## 验证

- AC1 — `packages/remote-protocol/src/agent/attention.ts`、`packages/remote-protocol/src/agent/resources.ts`、`packages/remote-protocol/src/agent/methods.ts`、`packages/remote-protocol/src/agent.ts`、`packages/remote-protocol/tests/attention.test.ts` 和 `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` 在不新增 `connection.hello` 标志的前提下暴露可选 `pendingInteractionCount`、校验 `agent.attention.list` 与 `agent.catalog.sync`、不发送任何未请求通知，并保持旧版 v1 载荷兼容。
- AC2 — `src/main/services/remoteAccess/agentAttentionQueries.ts`、`src/main/services/remoteAccess/agentAttentionHandlers.ts`、`src/main/services/remoteAccess/agentHandlers.ts`、`src/main/services/remoteAccess/agentJournal.ts`、`src/main/ai/streamManager/AiStreamManager.ts`、`src/main/ai/streamManager/api/startAgentSessionRun.ts` 和 `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` 通过只读 `peekJournal` 列出未订阅的审批与前台活跃执行、暴露与 `agent.executions.cancel` 一致的按次唯一可取消 `runId`、仅依据前台执行自身的待审批状态推导 `awaiting-approval`、支持在不分配日志的情况下直接调用 `agent.interactions.respond`，并执行 `agentId`/`kinds` 筛选和首页 `summary` 规则。
- AC3 — `src/main/data/services/AgentSessionMessageService.ts`、`src/main/data/services/AgentSessionService.ts` 和 `src/main/data/services/__tests__/AgentSessionMessageService.test.ts` 通过 `agent_session_message_part_approval_requested_idx` 执行 `listPendingApprovalParts` 与批量 `listPendingApprovalIdsBySessionIds`（经 `EXPLAIN QUERY PLAN` 验证），同时强制执行会话类型、未删除会话、非空 `agentId` 和未删除智能体谓词。
- AC4 — `src/main/ai/toolApproval/ToolApprovalRegistry.ts`、`src/main/ai/toolApproval/__tests__/ToolApprovalRegistry.test.ts`、`src/main/services/remoteAccess/agentAttentionQueries.ts`、`src/main/services/remoteAccess/agentQueries.ts` 和 `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` 在内存与 SQLite 之间对 `'message'` 呈现类型审批去重、排除 `'application'` 审批，并在不递增 `historyRevision` 的情况下更新 `pendingInteractionCount`。
- AC5 — `src/main/services/remoteAccess/RemoteCatalogTracker.ts`、`src/main/services/remoteAccess/sessionSyncBridge.ts`、`src/main/ai/streamManager/AiStreamManager.ts`、`src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`、`src/main/data/services/AgentService.ts`、`src/main/data/services/AgentSessionService.ts`、`src/main/data/services/PinService.ts`、`src/main/data/services/__tests__/PinService.test.ts` 和 `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` 在容量为 256 的环形缓冲中跟踪 `agents`、`sessions` 与 `attention` 修订号（包含置顶成员与排序变更），未变更时通过缓存实现 O(1) 同步，溢出或纪元不匹配时降级返回 `truncated: true`。
- AC6 — `src/main/services/remoteAccess/agentAttentionHandlers.ts`、`src/main/services/remoteAccess/agentHandlerContext.ts` 和 `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` 保持待办处理器同步执行，并对已撤销授权的设备返回 `GRANT_REVOKED`。

## 后果

在协议 v2（#26918）加入推送通知之前，v1 远程客户端仍需轮询 `agent.catalog.sync` 以发现后台变更，并在连接旧版服务端时处理 JSON-RPC `METHOD_NOT_FOUND`。由于 `RemoteCatalogTracker` 驻留内存且上限为 256 条记录，桌面端重启会更换 `catalogEpoch`，超过 256 次修订的突发变更会置位 `truncated: true`，触发客户端全量刷新目录。移动端依赖 `@cherrystudio/remote-protocol`，其适配需随协议包 minor 发版同步推进。
