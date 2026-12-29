# Agent Note: 管理远程智能体会话生命周期与组织

Status: implemented

[English](2026-12-28-remote-session-management.md) | 中文

## 问题

Remote Access 此前仅暴露 `agent.sessions.list`、`agent.sessions.get` 和 `agent.sessions.create`。已配对客户端无法重命名、置顶、标记完成、软删除、恢复会话，也无法在空会话上切换工作区，或按搜索文本与回收站状态筛选对话。会话摘要同样缺少 `pinned`、`completedAt`、`linkedSource`、`lastActivityAt` 和 `deletedAt`，导致移动端与桌面端的会话组织状态不一致。

## 限界上下文与领域模型

远程会话管理跨越四个协同工作的限界上下文：

- **远程协议与传输（`@cherrystudio/remote-protocol/agent`）**：定义增量 `AgentSession` 摘要投影（`pinned`、`completedAt`、`linkedSource`、`lastActivityAt`、`deletedAt`）、直接幂等的会话组织 RPC（`agent.sessions.update`、`agent.sessions.setWorkspace`）、持久化 `commandId` 生命周期命令（`agent.sessions.delete`、`agent.sessions.restore`）以及 `agent.sessions.list` 的搜索与回收站筛选。不新增 `connection.hello` 能力标志；客户端通过增量字段存在性与 JSON-RPC `METHOD_NOT_FOUND` 完成兼容降级。
- **会话持久化与转录历史（`AgentSessionService`、`AgentSessionMessageService`、`PinService`、`AgentTaskConversationService`）**：管理对话、转录消息（含每个会话的虚拟 `root` 行）、多态置顶以及任务-对话链接（`isBound` / `hasDelivered`）的 SQLite 聚合，并区分两条独立的修订时钟：
  - `idleRevision`（`agent_session.updatedAt`）保护 `agent.messages.send` 在会话级变更下的乐观并发控制。
  - `historyRevision`（`max(agent_session_message.updatedAt)` 与 `agent_session.createdAt` 取较大值，并在结构性删除/截断/切换分支时于虚拟 `root` 行单调递增）为 `agent.messages.list` 与 `history.committed` 标定不可变的持久化转录快照版本。
- **智能体生命周期协调（`AgentLifecycleService`、`AgentService`）**：串行化会话与智能体级锁、运行时/终端静默、回收站软删除与恢复、工作区切换准入以及写入暂停守卫（`AgentLifecyclePausedError`）。
- **远程实时投影（`RemoteAgentHub`、`AgentSubscriptions`、`sessionSyncBridge`、`agentQueries`）**：批量投影读模型（置顶与转录历史修订各自单次批量查询，无 N+1），在不递增 `historyRevision` 的前提下推送 `session.updated`，并在删除或孤儿化时以 `RESET_REQUIRED` 驱逐日志与订阅。

## 所有权与边界

| 所有者 | 写入 / 强制执行 | 消费方 |
| --- | --- | --- |
| `@cherrystudio/remote-protocol/agent`（`sessionManagement.ts`、`resources.ts`、`methods.ts`） | 线协议模式、严格入参校验（`title` <= 255、`search` <= 256）、宽松增量 `sessionSchema`、`CommandReceipt` 契约 | 桌面端 Remote Access 处理器、移动端/远程客户端 |
| `AgentSessionService` | 原子元数据更新（`updateMetadata` 保持 `updatedAt` 与既有 `completedAt`）、`listByCursor`（`search`、`inTrash`、SQL 级 `requireAgent`）、`setWorkspace`、`restore(..., { requireActiveAgent })`、提交后事件 `onSessionUpdated` / `onSessionsDeleted` | 桌面端界面、`AgentLifecycleService`、`sessionSyncBridge`、`agentQueries` |
| `AgentSessionMessageService` 与 `agentSessionMessageTree` | 持久化转录消息、每会话 `root` 时间戳初始化与结构性变更单调推进（`touchAgentSessionHistoryRevisionTx`）、批量 `getHistoryRevisionTimestamps` | `agentQueries`、`agentJournal`、`AgentSessionMessageBackend` |
| `PinService` | 事务内 `pinTx` / `unpinByEntityTx`、批量 `getPinnedEntityIds`、提交后 `onPinChanged` | `AgentSessionService`、`agentQueries`、`sessionSyncBridge` |
| `AgentLifecycleService` 与 `AgentService` | 忙碌会话守卫（`AgentSessionArchiveBusyError`）、写入暂停守卫（`AgentLifecyclePausedError`）、`archiveConversation`、`restoreConversation`、`setSessionWorkspace`、孤儿/删除通知覆盖 | 桌面端界面、`agentSessionManagementHandlers` |
| `AgentJobsService` 与 `McpEventSubscriptionService` | `agent_task_conversation` 绑定/解绑/删除事务以及提交后 `agentSessionService.notifySessionUpdated(sessionId, false)` | `sessionSyncBridge`、远程订阅者 |
| `agentSessionManagementHandlers` 与 `sessionSyncBridge` | 智能体授权校验、错误到远程失败原因的映射、持久化 `commandId` 回执、日志发布与驱逐桥接 | `RemoteConnection` JSON-RPC 分发器 |

## 不变量

1. **转录修订隔离**：任何非转录元数据写入（`agent.sessions.update`、`agent.sessions.setWorkspace`、桌面端 `AgentSessionService.update` 重命名、`TopicNamingService` 自动命名、置顶/取消置顶、`linkedSource` 状态变化、描述与排序变更，以及 `AiUsageRecordService.refreshMessageProjection` 的用量统计回填）均不推进 `historyRevision`，也不会让 `agent_session_message.updatedAt` 偏离 `agent_session.updatedAt`。`session.updated`、`agent.sessions.get`、`agent.sessions.list`、检查点与 `agent.messages.list` 读取同一转录派生 `historyRevision`，确保元数据更新前后使用所通告 `historyRevision` 分页读取消息均成功；而转录内容或结构变更（`saveMessage`、`replaceMessageParts`、`applyToolApprovalDecision`、`deleteMessage`、`truncate`、`selectBranch`）单调递增 `historyRevision`，使旧修订返回 `REVISION_EXPIRED`。
2. **原子且幂等的元数据更新**：`agent.sessions.update` 在单个同步 SQLite 写事务内完成重命名（置 `isNameManuallyEdited = true`）、置顶/取消置顶与完成标记，抑制无变更写入，并在重复 `completed: true` 时保留原 `completedAt`。
3. **仅回收站软删除与活跃智能体恢复边界**：远程 `agent.sessions.delete` 仅执行软删除（永久清理保留在桌面端），返回事务提交的准确 `deletedAt` 时间戳，忙碌会话返回 `CONFLICT`，并以 `RESET_REQUIRED` 驱逐活跃远程日志与订阅。远程 `agent.sessions.restore` 在 `restore` 写事务内原子校验所属智能体未归档（消除异步恢复工作区期间的 TOCTOU 竞态），并对活跃、缺失、后台、孤儿或所属智能体已归档的会话返回 `NOT_FOUND`。
4. **空会话工作区防伪造**：`agent.sessions.setWorkspace` 要求显式 `workspaceSelectionSchema`（`system` 或 `registered`），非空会话返回 `CONFLICT`，未知或伪造系统工作区 ID 返回 `NOT_FOUND`，生命周期写入暂停返回 `TARGET_UNAVAILABLE`。
5. **孤儿排除与分页完整性**：`agent.sessions.list` 在 SQL 层排除孤儿（`agentId IS NULL`）与后台会话以避免短分页，转义 SQL `LIKE` 通配符（`%`、`_`、`\`），仅在活跃列表应用 `notInArray(pin)` 以确保携带残留置顶行的回收站会话仍可见且投影 `pinned: false`，且 `inTrash: true` 与 `taskId` 组合返回空页。
6. **完整驱逐与实时同步覆盖**：软删除、永久删除、工作区级联删除、过期清理以及保留对话但导致其孤儿化的永久删除智能体均在提交后触发 `onSessionsDeleted` 驱逐活跃订阅。所有 `agent_task_conversation` 变更（任务创建/更新/绑定/删除及 MCP 常驻事件订阅删除/重绑/失效会话恢复）均在提交后触发 `notifySessionUpdated(sessionId, false)` 以保持 `linkedSource` 实时同步。

## 生命周期、失败与恢复

```mermaid
flowchart TD
  Active["Active Conversation"] -->|"agent.sessions.update"| Active
  Active -->|"agent.sessions.setWorkspace (empty)"| Active
  Active -->|"agent.sessions.delete (idle)"| Trashed["Recycle Bin (deletedAt set)"]
  Active -->|"agent.sessions.delete (busy)"| Conflict["Rejected receipt: CONFLICT"]
  Active -->|"Lifecycle paused"| Unavailable["TARGET_UNAVAILABLE"]
  Trashed -->|"onSessionsDeleted"| Evict["Evict journal + RESET_REQUIRED"]
  Trashed -->|"agent.sessions.subscribe"| NotFound["NOT_FOUND"]
  Trashed -->|"agent.sessions.restore (live Agent)"| Restored["Active Conversation"]
  Restored -->|"agent.sessions.subscribe"| FreshEpoch["Fresh streamEpoch checkpoint"]
  Trashed -->|"agent.sessions.restore (archived/deleted Agent)"| NotFound
```

- **命令幂等性**：`agent.sessions.delete` 与 `agent.sessions.restore` 按 `(deviceId, grantId, commandId)` 记录持久化回执。相同请求重放返回既有回执；`sessionId` 不一致时返回 `IDEMPOTENCY_CONFLICT`。
- **写入静默与停机**：当 `AgentLifecycleService` 入口暂停或正在停机（如备份/恢复）时，`AgentLifecyclePausedError` 统一映射为 `TARGET_UNAVAILABLE`（`setWorkspace` 直接返回错误，`delete` / `restore` 返回拒绝回执）。
- **订阅恢复**：删除会话或永久删除所属智能体导致会话孤儿化时，销毁日志并发送原因为 `RESET_REQUIRED` 的 `agent.subscriptions.resetRequired`；若处于 `TOKEN_EXPIRED` 宽限期则通过 `pendingResets` 延迟投递。恢复后重新订阅会分配新的 `streamEpoch`。

## 可证伪的假设与重新评估条件

- **假设 1 — `agent_session_message.updatedAt`（含虚拟 `root` 行）足以记录全部持久化转录变更而无需新增 `agent_session` 列**：若未来出现不更新任何 `agent_session_message` 行且未调用 `touchAgentSessionHistoryRevisionTx` 的转录写入，或超长会话（数万条消息）上的 `MAX(updated_at)` 聚合产生可观测延迟，则该假设被证伪；届时通过 Drizzle 迁移新增持久化 `history_updated_at` 列或 `(session_id, updated_at)` 索引。
- **假设 2 — 增量会话管理无需在 `connection.hello` 中协商能力标志**：若客户端必须在发出任何会话 RPC 之前区分宿主能力且无法仅依赖 `sessionSchema` 增量字段与 `METHOD_NOT_FOUND`，则该假设被证伪；届时仅在协议主/次版本升级下重新评估。
- **假设 3 — 按需手动 LLM `autoRename` 与远程永久清理留在 v1 范围之外**：若远程客户端明确需要手动触发 LLM 命名或远程永久删除，则作为独立作用域协议扩展引入，并配套显式前置条件与确认交互。

## 备选方案

- **继续将 `historyRevision` 绑定至 `agent_session.updatedAt` 并在更多写入方保留 `updatedAt`**：否决。`updatedAt` 同时驱动 `idleRevision`（`agent.messages.send` 乐观并发检查）与桌面端排序语义；全面保留会破坏工作区/描述/排序/桌面重命名后的 `idleRevision` 冲突检测，而仅在 `agentJournal` 掩盖则会导致 `agent.messages.list` 报错 `REVISION_EXPIRED`。
- **通过 SQLite 迁移新增 `history_updated_at` 列**：本切片未采用。每个会话已拥有由唯一部分索引 `agent_session_message_root_uniq` 覆盖的 `role = 'root'` 消息行；基于 `max(agent_session_message.updated_at)` 派生 `historyRevision` 可避免迁移冲突并直接兼容存量数据库。
- **在 `connection.hello` 中新增扁平的按功能能力标志**：否决，以避免 `connection.hello` 标志蔓延（遵循 [2026-11-12-remote-task-api.md](2026-11-12-remote-task-api.md)）；增量 `sessionSchema` 字段与 `METHOD_NOT_FOUND` 已足够。
- **为 `agent.sessions.update` 与 `agent.sessions.setWorkspace` 包装 `commandId` 命令回执**：否决，因为这两类操作天然状态收敛，不应消耗单设备的命令回执额度。
- **在 v1 中暴露远程永久清理或按需 LLM `autoRename`**：按修订后的 Issue #30655 否决/延后，以防止远程误操作造成不可逆数据丢失，并将 v1 聚焦于主进程既有的回合后自动命名。

## 决策

在现有智能体授权下暴露 `agent.sessions.update`、`agent.sessions.delete`、`agent.sessions.restore`、`agent.sessions.setWorkspace`，连同 `agent.sessions.list` 的 `search` / `inTrash` 筛选及增量 `sessionSchema` 元数据（`pinned`、`completedAt`、`linkedSource`、`lastActivityAt`、`deletedAt`），不新增 `connection.hello` 标志。

在转录所有者边界（`AgentSessionMessageService` / `agentSessionMessageTree`）将 `historyRevision` 与 `agent_session.updatedAt` 解耦：保持 `idleRevision` 既有的会话变更冲突语义，同时确保 `historyRevision` 在所有非转录元数据写入（`setWorkspace`、桌面重命名、`TopicNamingService` 自动命名、`updateMetadata`、置顶、`linkedSource` 变化）期间保持不变，并在所有转录写入与结构性变更时单调递增。全部生命周期变更经由主进程 Owner Services（`AgentSessionService`、`AgentLifecycleService`、`PinService`、`AgentService`、`AgentJobsService`、`McpEventSubscriptionService`）执行，具备完整的提交后驱逐与实时同步通知覆盖。

## 后果

- 未实现新会话管理 RPC 的旧宿主保留既有会话发现与创建流程，并对新方法返回 JSON-RPC `METHOD_NOT_FOUND`；旧版 v0/v1 客户端会忽略增量 `sessionSchema` 字段。
- 移动端依据增量字段存在性并在旧宿主上处理 `METHOD_NOT_FOUND`，同时与 `@cherrystudio/remote-protocol` 次版本发布协调适配。
- 在工作区切换以及桌面端/远程/自动重命名之后，使用订阅通告的 `historyRevision` 调用 `agent.messages.list` 始终有效，而 `agent.messages.send` 仍会在会话级状态变更后拒绝过期的 `expectedIdleRevision`。
- 回收站永久清理与按需手动 LLM 自动重命名仍位于 v1 之外。

## 验证

- AC1 — `packages/remote-protocol/tests/sessionManagement.test.ts`、`src/main/data/services/__tests__/PinService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`：验证增量 `sessionSchema` 投影、无 N+1 的批量置顶与历史修订查询、无新增 `connection.hello` 标志以及 v0/v1 向后兼容。
- AC2 — `src/main/data/services/__tests__/AgentSessionService.test.ts`、`src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`：验证 `agent.sessions.update` 原子重命名/置顶/完成、`completedAt` 重试幂等性、`updateMetadata` / `setWorkspace` / 桌面重命名 / 自动重命名下的 `historyRevision` 保持与 `agent.messages.list` 有效分页、结构性 `deleteMessage` 修订过期、任务与 MCP 事件订阅变更下的 `linkedSource` 实时同步，以及鉴权与归属守卫。
- AC3 — `packages/remote-protocol/tests/sessionManagement.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`：验证持久化 `commandId` 幂等性、回收站软删除与恢复语义、事务提交的准确 `deletedAt`、忙碌 `CONFLICT`、暂停 `TARGET_UNAVAILABLE`、`NOT_FOUND` 守卫，以及原子活跃智能体恢复 TOCTOU 防护。
- AC4 — `src/main/data/services/__tests__/AgentSessionService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`：验证提交后 `onSessionsDeleted` 驱逐、会话删除与永久删除智能体（孤儿化保留对话）时的 `RESET_REQUIRED` 投递、回收站期间订阅 `NOT_FOUND` 以及恢复后的新 `streamEpoch`。
- AC5 — `src/main/ai/agents/__tests__/AgentLifecycleService.workspace.test.ts`、`packages/remote-protocol/tests/sessionManagement.test.ts`、`src/main/services/remoteAccess/__tests__/agent.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`：验证空会话 `agent.sessions.setWorkspace`、非空会话 `CONFLICT`、防伪造 `NOT_FOUND`、暂停 `TARGET_UNAVAILABLE`、`idleRevision` 推进及 `historyRevision` 保持。
- AC6 — `src/main/data/services/__tests__/AgentSessionService.test.ts` 与 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`：验证 `search` 的 SQL `LIKE` 通配符转义（`%`、`_`、`\`）、含残留置顶行的 `inTrash` 可见性（`pinned: false`）、`taskId` + `inTrash` 空结果以及不产生短分页的 SQL 级孤儿排除。
