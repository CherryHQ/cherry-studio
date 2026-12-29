# Agent Note: 管理远程智能体会话生命周期与组织

Status: implemented

[English](2026-12-28-remote-session-management.md) | 中文

## Problem

Remote Access 此前仅暴露 `agent.sessions.list`、`agent.sessions.get` 和 `agent.sessions.create`。已配对客户端无法重命名、置顶、标记完成、软删除、恢复会话，也无法在空会话上切换工作区，或按搜索文本与回收站状态筛选对话。会话摘要同样缺少 `pinned`、`completedAt`、`linkedSource`、`lastActivityAt` 和 `deletedAt`，导致移动端与桌面端的会话组织状态不一致。

## 决策

在现有智能体授权下暴露新的远程会话生命周期与组织 RPC，不新增 `connection.hello` 能力标志，并在 `packages/remote-protocol/src/agent/sessionManagement.ts` 中集中定义描述符。客户端依赖 `sessionSchema` 增量字段的存在性以及旧宿主返回的 JSON-RPC `METHOD_NOT_FOUND` 进行兼容降级。

以增量方式扩展 `sessionSchema`，增加可选字段 `pinned`、`completedAt`、`linkedSource`、`lastActivityAt` 和 `deletedAt`。在 `buildSessionSummaries` 中通过单次批量查询（`pinService.getPinnedEntityIds`）投影置顶状态以避免 N+1 查询，并在 `listByCursor` 与 `readById` 中保持 `linkedSource` 一致。

所有生命周期变更均经由主进程 Owner Services 执行，确保桌面端、Remote Access 及后续调用方共享同一不变量边界：

- `agent.sessions.update` 是直接幂等 RPC，委托给 `agentSessionService.updateMetadata`，在单个 SQLite 写事务内原子执行重命名（标记 `isNameManuallyEdited`）、置顶/取消置顶（`pinService.pinTx` / `unpinByEntityTx`）与完成状态更新，且在元数据编辑期间保持 `updatedAt`（及 `historyRevision`）不变，并在重复完成请求时保留既有 `completedAt`。桌面端与远程端的置顶变更，以及影响 `linkedSource` 的任务链接删除与复用绑定/解绑变更，均通过 `pinService.onPinChanged`、`agentSessionService.onSessionUpdated` 和 `sessionSyncBridge` 在不递增 `historyRevision` 的前提下同步至活跃订阅者。
- `agent.sessions.setWorkspace` 是直接幂等 RPC，接收显式 `workspaceSelectionSchema`（`system` 或 `registered`）并委托给 `AgentLifecycleService.setSessionWorkspace`；非空会话返回 `CONFLICT`，未知或伪造的工作区返回 `NOT_FOUND`，生命周期写入暂停（`AgentLifecyclePausedError`）时返回 `TARGET_UNAVAILABLE`。
- `agent.sessions.delete` 与 `agent.sessions.restore` 是带持久化 `commandId` 的命令方法，分别委托给 `AgentLifecycleService.archiveConversation` 和 `restoreConversation`。远程删除仅限移入回收站的软删除，永久清理保留在桌面端。会话忙碌时拒绝并返回 `CONFLICT`，写入暂停时返回 `TARGET_UNAVAILABLE`，缺失、已入回收站、后台、孤儿或所属智能体已归档的会话返回 `NOT_FOUND`。
- 事务提交后的 `agentSessionService.onSessionsDeleted` 会在 `RemoteAgentHub` 中驱逐对应会话日志，并向活跃订阅发送原因为 `RESET_REQUIRED` 的 `agent.subscriptions.resetRequired`。后续订阅在恢复前返回 `NOT_FOUND`，恢复后重新订阅会分配新的 `streamEpoch`。
- `agent.sessions.list` 新增可选的 `search` 与 `inTrash` 筛选参数，由 `AgentSessionService.listByCursor` 配合 SQL 级 `requireAgent: true` 实现，避免孤儿会话导致短分页；同时传入 `inTrash: true` 与 `taskId` 时返回空页。

## Alternatives considered

- 否决了在 `connection.hello` 中新增扁平的按功能会话管理版本标志的方案，以防止 `connection.hello` 标志蔓延（遵循 [2026-11-12-remote-task-api.md](2026-11-12-remote-task-api.md)），因为 `sessionSchema` 增量字段由字段存在性驱动，新增方法在旧宿主上通过 JSON-RPC `METHOD_NOT_FOUND` 降级。
- 否决了将 `agent.sessions.update` 和 `agent.sessions.setWorkspace` 包装为 `commandId` 命令回执的方案，因为这两类操作天然状态收敛，不应消耗单设备的回执额度。
- 否决了通过 Remote Access 暴露永久清理会话的方案，以避免远程误操作造成不可逆数据丢失；永久清理仍仅限桌面端。
- 按需手动触发 LLM 自动重命名的 RPC（`agent.sessions.autoRename`）推迟到后续版本，因为主进程已支持回合结束后自动 AI 命名并通过 `session.updated` 同步。

## 验证

- AC1 — `packages/remote-protocol/src/agent/resources.ts`、`packages/remote-protocol/tests/sessionManagement.test.ts`、`src/main/data/services/PinService.ts`、`src/main/data/services/__tests__/PinService.test.ts`、`src/main/services/remoteAccess/agentQueries.ts` 和 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` 在不新增 `connection.hello` 标志的前提下，通过批量置顶查询投影增量 `sessionSchema` 字段，并验证 v0/v1 向后兼容性。
- AC2 — `packages/remote-protocol/src/agent/sessionManagement.ts`、`src/main/data/services/AgentSessionService.ts`、`src/main/data/services/AgentTaskConversationService.ts`、`src/main/ai/agents/AgentLifecycleService.ts`、`src/main/ai/agents/AgentJobsService.ts`、`src/main/data/services/__tests__/AgentSessionService.test.ts`、`src/main/ai/agents/__tests__/AgentLifecycleService.workspace.test.ts`、`src/main/services/remoteAccess/agentSessionManagementHandlers.ts`、`src/main/services/remoteAccess/sessionSyncBridge.ts` 和 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` 实现并测试 `agent.sessions.update` 的原子重命名/置顶/完成更新、`completedAt` 重试幂等性、元数据编辑时的 `updatedAt` / `historyRevision` 保持、`session.updated` 实时同步（含 `linkedSource` 变化）、鉴权守卫及 `NOT_FOUND` 守卫。
- AC3 — `src/main/ai/agents/AgentLifecycleService.ts`、`src/main/services/remoteAccess/agentSessionManagementHandlers.ts`、`packages/remote-protocol/tests/sessionManagement.test.ts` 和 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` 强制执行持久化 `commandId` 幂等性、回收站软删除与恢复语义、忙碌 `CONFLICT`、暂停 `TARGET_UNAVAILABLE` 及 `NOT_FOUND` 归属守卫。
- AC4 — `src/main/data/services/AgentSessionService.ts`、`src/main/services/remoteAccess/agentJournal.ts`、`src/main/services/remoteAccess/agentSubscriptions.ts`、`src/main/services/remoteAccess/sessionSyncBridge.ts`、`src/main/data/services/__tests__/AgentSessionService.test.ts` 和 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` 在提交后触发 `onSessionsDeleted`、驱逐日志、向活跃订阅发送 `RESET_REQUIRED`，并在恢复后开启新的 `streamEpoch`。
- AC5 — `src/main/ai/agents/AgentLifecycleService.ts`、`src/main/services/remoteAccess/agentSessionManagementHandlers.ts`、`packages/remote-protocol/tests/sessionManagement.test.ts` 和 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` 支持空会话执行 `agent.sessions.setWorkspace`，并强制执行 `CONFLICT`、`NOT_FOUND` 防伪造以及 `TARGET_UNAVAILABLE` 暂停守卫。
- AC6 — `packages/remote-protocol/src/agent/methods.ts`、`src/main/data/services/AgentSessionService.ts`、`src/main/services/remoteAccess/agentQueries.ts`、`src/main/data/services/__tests__/AgentSessionService.test.ts` 和 `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` 实现并测试 `search`、`inTrash`、`taskId` + `inTrash` 空结果以及不产生短分页的 SQL 级孤儿排除。

## 后果

未实现新会话管理 RPC 的旧宿主保留现有会话查询与创建流程，并在收到新方法调用时返回 JSON-RPC `METHOD_NOT_FOUND`；旧客户端会忽略增量的 `sessionSchema` 字段。移动端依赖增量字段存在性并在旧宿主上处理 `METHOD_NOT_FOUND`，同时与 `@cherrystudio/remote-protocol` 次版本发布协调更新。回收站永久清理与按需手动自动重命名仍不在 v1 范围内。
