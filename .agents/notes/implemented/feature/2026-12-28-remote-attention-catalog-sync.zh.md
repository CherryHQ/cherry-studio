# Agent Note: 跨会话待办收件箱与增量目录同步

Status: implemented

[English](2026-12-28-remote-attention-catalog-sync.md) | 中文

## 问题

远程客户端此前只能通过 `agent.interactions.list` 每次查询单个已订阅会话的待审批工具调用，且 `sessionSchema` 未暴露 `pendingInteractionCount`。为了判断任意会话是否存在阻塞中的审批、前台活跃执行，或桌面端的智能体、会话与置顶变更，客户端不得不逐个轮询所有会话，造成桌面端出现 N+1 SQLite 扫描与不必要的 `RemoteAgentHub` 日志实例分配。

## 限界上下文与领域模型

本特性横跨主进程的四个限界上下文，且不新增数据库表或迁移：

- **待办收件箱（远程访问只读投影）** — 由 `agent.attention.list` 提供的跨会话只读快照。列表项为待处理 `interaction` 摘要（紧凑的 `interactionSummarySchema`，不含内联表单或输入载荷）与前台活跃 `execution` 记录的判别联合，按确定顺序排列（待审批按 `requestedAt` 降序，其次 `sessionId`、`interactionId`；活跃执行按 `updatedAt` 降序，其次 `sessionId`），并受 62,279 字节单页项预算（`PAGE_ITEM_BYTES`）约束。
- **目录修订日志（`RemoteCatalogTracker`）** — 按进程 `catalogEpoch` 标识的内存有界环形缓冲（上限 256 条修订、256 个 `changedSessionIds`，以及按 `attentionRevision` 失效的 256 项计数缓存），在 `agents`、`sessions` 与 `attention` 三个目录域上单调推进 `catalogRevision` 与 `attentionRevision`。
- **前台执行身份（`AiStreamManager`）** — 每个活跃的前台 `ActiveStream`（`agent-session:<sessionId>`，排除 `/context/` 子智能体流）拥有按次唯一的 UUID `runId`（远程启动由 `startAgentSessionRun` 预留传入，桌面端启动及队列续跑 `startRuntimeTurn` 动态生成），以及仅依据 `pendingApprovalToolCallIds` 推导的前台 `awaitingApproval` 状态。
- **审批与目录权威源（数据服务与 `ToolApprovalRegistry`）** — `AgentSessionMessageService` 权威管理持久化在 `agent_session_message_part_approval_requested_idx` 部分索引下的 `approval-requested` 片段；`ToolApprovalRegistry` 权威管理内存实时待审批项（`stream`、`message` 及仅桌面端展示的 `application` 呈现类型）及其 `requestedAt`、`providerMetadata`；`AgentService`、`AgentSessionService` 与 `PinService` 权威负责智能体、会话与置顶的持久化变更。

## 所有权与边界

| 所有者 | 写入 | 消费方 |
| --- | --- | --- |
| `@cherrystudio/remote-protocol`（`packages/remote-protocol/src/agent/attention.ts`、`resources.ts`、`methods.ts`） | 增量 v1 RPC 模式定义（`agent.attention.list`、`agent.catalog.sync`）与可选字段 `sessionSchema.pendingInteractionCount` | 主进程远程处理器、移动端客户端、协议契约测试 |
| `AiStreamManager`（`src/main/ai/streamManager/AiStreamManager.ts`） | 按次唯一的 `ActiveStream.runId`、前台 `awaitingApproval`、`onTopicActivityChanged`，以及跨 `startRuntimeTurn` 的单次监听器隔离 | `agentAttentionQueries`、`agentJournal`、`agentHandlers`、`sessionSyncBridge` |
| `ToolApprovalRegistry`（`src/main/ai/toolApproval/ToolApprovalRegistry.ts`） | 实时待审批项（`requestedAt`、`providerMetadata`）与 `onSessionChanged` / `onAborted` / `onAutoResolved` 事件 | `agentAttentionQueries`、`agentQueries`、`agentHandlers`、`sessionSyncBridge` |
| `AgentSessionMessageService`、`AgentSessionService`、`AgentService`、`PinService` | 持久化审批查询（`listPendingApprovalParts`、`listPendingApprovalIdsBySessionIds`）、批量会话资格元数据查询与所有者变更事件（含删消息、投递建会话、离线 `setLocalModel` 与置顶变更） | `agentAttentionQueries`、`agentQueries`、`sessionSyncBridge` |
| `RemoteAccess`（`sessionSyncBridge.ts`、`RemoteCatalogTracker.ts`、`agentAttentionQueries.ts`、`agentAttentionHandlers.ts`、`agentJournal.ts`、`agentHandlers.ts`） | 同步 RPC 读取、只读日志探查、日志执行代际交接与有界修订跟踪 | 持有现有 `agent` 能力授权的已配对设备 |

## 不变量

1. **增量 v1 线协议兼容** — 不新增 `connection.hello` 能力标志，`sessionSchema.pendingInteractionCount` 保持可选，且 v1 服务端不发送任何未经请求的目录或待办通知，确保校验封闭 v1 `agentNotificationSchema` 联合类型的现有客户端完全兼容。
2. **发现路径零日志分配** — `agent.attention.list`、`agent.catalog.sync`、`agent.sessions.list`、`agent.sessions.get` 以及未订阅会话的直接 `agent.interactions.respond` 绝不分配 `SessionJournal`（统一使用 `hub.peekJournal` 与 `AiStreamManager.getActiveStreamRunId`），避免大目录场景耗尽 `MAX_JOURNALS`。
3. **跨队列续跑的按次唯一执行身份** — `AiStreamManager.getActiveStreamRunId` 是前台活跃 `executionId` 的唯一权威。`startRuntimeTurn` 绝不将单次 `remote:*` 监听器延续到后继流；`SessionJournal.onTerminal` 在队列续跑触发 `isTopicDone === false` 时也会正常终结轮次 A；`SessionJournal.poll` 会清理与 `getActiveStreamRunId` 不一致的旧监听器；`agent.executions.cancel` 在 `abortAndDrain` 调度锁内按权威活跃 `runId` 校验 `expectedExecutionId`。
4. **资格过滤、去重与前台隔离** — 持久化与内存待办项统一执行全部四项资格谓词（`type = 'conversation'`、未删除会话、非空 `agentId`、未删除智能体），排除仅桌面端的 `'application'` 审批，按 `approvalId` 对同时存在于内存与 SQLite 的 `'message'` 呈现审批去重，且执行项的 `awaiting-approval` 仅依据前台流自身待审批状态推导，不受子智能体或后台卡片影响。
5. **非日志托管的实时审批跨前台轮次可响应** — 未归属到日志 `execution.approvals` 的注册表待审批项（包括未订阅会话与子智能体流审批）在 `agent.attention.list` 与 `interactionsOf` 中统一使用稳定的 `pending:<approvalId>` 执行身份，避免前台轮次结束或续跑导致 `agent.interactions.respond` 误报 `CONFLICT`。
6. **缓存一致性与同步字节预算读取** — 每次智能体、会话、置顶、删消息、离线 `setLocalModel`、投递建会话、审批或前台流活动变更都会推进 `RemoteCatalogTracker`，并在涉及 `attention` 域时清空待办计数缓存。未变更及非 `attention` 域变更的 `agent.catalog.sync` 轮询直接 O(1) 返回缓存计数而不重扫 SQLite、内存或流；`agent.attention.list` 通过 `pageOf` 强制执行 `PAGE_ITEM_BYTES`，且两个待办处理器保持同步执行以消除授权撤销 TOCTOU 竞态。

## 生命周期、失败与恢复

```mermaid
flowchart TD
  Start["Desktop or Remote Turn A (runId A)"] --> Discover["agent.attention.list / agent.catalog.sync"]
  Discover --> Sub{"Journal attached?"}
  Sub -->|No| Direct["Direct respond or cancel(A) via authoritative owner"]
  Sub -->|Yes| Bound["RemoteAgentListener bound to runId A"]
  Bound --> Chain["Turn A ends (isTopicDone=false) -> startRuntimeTurn opens Turn B (runId B)"]
  Chain --> Retire["onTerminal finalizes A; remote:* excluded from carriedListeners"]
  Retire --> Rebind["onTopicActivityChanged(active=true) -> peekJournal.poll() binds runId B"]
  Rebind --> RejectA["cancel(A) rejected with CONFLICT inside dispatch lock; B stays active"]
  Discover -->|Epoch mismatch or >256 revisions| Truncated["catalog.sync returns truncated=true -> client full refresh"]
  Discover -->|Grant revoked| Revoked["Synchronous handler rejects with GRANT_REVOKED"]
```

- **宿主重启或突发溢出** — 桌面端重启会生成新的 `catalogEpoch`；超过 256 次目录修订或超过 256 个不同 `changedSessionIds` 会超出环形缓冲容量。两种情况下 `agent.catalog.sync` 均返回 `changed: true, truncated: true`（省略 `changedSessionIds`），引导客户端执行全量目录刷新。
- **旧监听器兜底恢复** — 若活跃流在未派发前序终结回调的情况下被直接替换，`agent.attention.list` 仍直接返回权威的 `active.executionId`，`agent.executions.cancel` 在调度锁内拒绝旧执行 ID，且下一次 `journal.poll()` 会先通过 `abandonExecution` 终止被取代的旧监听器，再绑定到新的 `runId`。
- **授权撤销** — `agent.attention.list` 与 `agent.catalog.sync` 在 `registerHandlerMap` 调用 `access.requireAgent()` 后立即同步执行，不存在异步撤销窗口。

## 可证伪的假设与重新评估条件

- 假设在协议 v2（#26918）引入推送通知（`agent.catalog.changed`）之前，基于 `agent.catalog.sync` 的拉取轮询足以满足 v1 移动端的延迟与电量目标。若移动端在 v2 发布前就要求亚秒级跨会话推送，或 v1 客户端改为支持可扩展通知信封，则需重新评估 v1 仅拉取的传输边界。
- 256 条环形缓冲与 256 个变更会话 ID 上限基于客户端两次同步轮询之间的常规桌面交互频率。若自动化多智能体负载在连续轮询中频繁触发 `truncated: true`，应扩大容量或按会话合并环形缓冲条目。
- `SessionJournal` 假设前台智能体会话始终为单模型执行，因此任一终结回调（`onDone`/`onPaused`/`onError`，含续跑时的 `isTopicDone: false`）都标志该监听器对应执行尝试结束。若未来智能体会话在同一主题上支持多模型并行执行，执行生命周期需改为按 `(runId, modelId)` 键控。

## 备选方案

- 新增扁平的单功能 `connection.hello` 能力标志已被否决，以避免 hello 标志蔓延（遵循 [Remote Task API](2026-11-12-remote-task-api.md)），因为新增方法在旧版服务端上会通过 JSON-RPC `METHOD_NOT_FOUND` 自然降级，且 `pendingInteractionCount` 可通过可选字段是否存在自然降级。
- 对每个会话循环调用 `listPersistedInteractions(sessionId)` 已被否决，因为在 `agent_session_message_part_approval_requested_idx` 已能以 O(待审批数) 回答跨会话查询的情况下，逐会话查询会造成 N+1 SQLite 扫描。
- 向 v1 `agentNotificationSchema` 添加未请求通知已被否决，因为 v1 客户端校验封闭通知联合类型并拒绝未知方法；`RemoteCatalogTracker` 的状态机设计可直接复用于协议 v2（#26918）的推送通知。
- 在 `agent.attention.list` 或 `agent.sessions.list` 中分配 `RemoteAgentHub` 会话日志已被否决，因为遍历大量会话会耗尽 `MAX_JOURNALS`；只读 `peekJournal` 与 `AiStreamManager.getActiveStreamRunId` 可避免分配。
- 在队列续跑 `startRuntimeTurn` 中继续携带 `RemoteAgentListener` 已被否决，因为这会把后继执行 B 绑定到前序执行 ID A 上，导致过期的 `agent.executions.cancel(A)` 误中止 B，违反按次唯一执行身份契约。

## 决策

在现有 `agent` 授权下，以增量、严格拉取、零数据库迁移的方式交付跨会话待办发现与增量目录同步：

- 在 `packages/remote-protocol/src/agent/attention.ts` 中新增模块化协议定义，在 `packages/remote-protocol/src/agent/resources.ts` 中为 `sessionSchema` 新增可选的 `pendingInteractionCount`，并通过 `agentMethods` 注册 `agent.attention.list` 与 `agent.catalog.sync`。
- 在 `agentAttentionHandlers.ts` 与 `agentAttentionQueries.ts` 中同步响应这两个方法，由 `RemoteCatalogTracker`（256 条环形缓冲、256 个 ID 上限及按 `attentionRevision` 失效的计数缓存）与 `pageOf` 字节预算分页提供支撑。
- 保持主进程各归属服务权威：`AgentSessionMessageService` 复用 `agent_session_message_part_approval_requested_idx` 执行跨会话及批量待审批查询，并在删消息与投递建会话时发出通知；`AgentSessionService` 提供批量资格元数据读取并在离线 `setLocalModel` 时发出通知；`ToolApprovalRegistry` 暴露携带 `requestedAt` 与 `providerMetadata` 的非 `'application'` 待审批项；`PinService` 发出类型化的置顶成员与排序事件；`AiStreamManager` 暴露按次唯一的 `runId`、前台 `awaitingApproval` 与 `onTopicActivityChanged`，同时在 `startRuntimeTurn` 延续监听器时排除 `remote:*`。
- 在 `sessionSyncBridge.ts` 中集中订阅上述所有者事件，用于推进 `RemoteCatalogTracker`、在前台新流启动时通过 `peekJournal(sessionId)?.poll()` 重绑已打开日志，并在不递增 `historyRevision` 的前提下刷新已订阅日志的 `pendingInteractionCount`。

## 后果

在协议 v2（#26918）加入推送通知之前，v1 远程客户端需轮询 `agent.catalog.sync` 发现后台变更，并在连接旧版服务端时处理 JSON-RPC `METHOD_NOT_FOUND`。由于 `RemoteCatalogTracker` 驻留内存且上限为 256 条记录，桌面端重启会轮换 `catalogEpoch`，超过 256 次修订的突发变更会置位 `truncated: true`，触发客户端全量刷新目录。移动端依赖 `@cherrystudio/remote-protocol`，其适配需随协议包 minor 发版同步推进。

## 验证

- AC1 — `packages/remote-protocol/tests/attention.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` 验证 `agent.attention.list`、`agent.catalog.sync`、可选 `pendingInteractionCount`、零新增 `connection.hello` 标志、零未请求通知，以及对 `@cherrystudio/remote-protocol-v0` 检查点与事件的严格向后兼容。
- AC2 — `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` 与 `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts` 验证只读 `peekJournal` 查询、繁忙会话 `agent.sessions.list` 零日志分配、初始/替换/队列续跑（`isTopicDone: false` → `startRuntimeTurn`，验证 `cancel(A)` 返回 `CONFLICT` 且 B 保持活跃）全路径的按次唯一 `runId` 发现与 `agent.executions.cancel`、仅前台 `awaiting-approval`、未订阅与子智能体待审批的直接 `agent.interactions.respond`、`agentId`/`kinds` 筛选、首页 `summary` 规则，以及多字节 UTF-8 摘要在 `remoteLimits.recordBytes` 预算内的分页截断与完整遍历。
- AC3 — `src/main/data/services/__tests__/AgentSessionMessageService.test.ts` 验证 `listPendingApprovalParts` 与批量 `listPendingApprovalIdsBySessionIds` 命中 `agent_session_message_part_approval_requested_idx`（经 `EXPLAIN QUERY PLAN` 核验）并强制执行会话类型、未删除会话、非空 `agentId` 和未删除智能体谓词。
- AC4 — `src/main/ai/toolApproval/__tests__/ToolApprovalRegistry.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` 验证内存与 SQLite 之间 `'message'` 呈现审批去重、`'application'` 排除，以及不递增 `historyRevision` 的 `pendingInteractionCount` 更新。
- AC5 — `src/main/services/remoteAccess/__tests__/agentAttention.test.ts`、`src/main/data/services/__tests__/PinService.test.ts` 与 `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts` 验证智能体、会话、置顶、删消息、`createSessionWithDelivery`、离线 `setLocalModel`、审批与流变更在 `agents`/`sessions`/`attention` 域上的修订推进、未变更轮询的 O(1) 缓存复用（零所有者重扫），以及溢出或纪元不匹配时的 `truncated: true` 降级。
- AC6 — `src/main/services/remoteAccess/__tests__/agentAttention.test.ts` 验证同步待办处理器对已撤销授权设备返回 `GRANT_REVOKED`。
