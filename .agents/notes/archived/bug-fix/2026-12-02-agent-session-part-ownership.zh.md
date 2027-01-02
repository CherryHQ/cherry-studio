# Agent Note: 在智能体会话回复中强制执行单所有权消息片段 ID

Status: implemented

[English](2026-12-02-agent-session-part-ownership.md) | 中文

## 问题

[Issue #26157](https://github.com/CherryHQ/cherry-studio/issues/26157) 报告智能体会话持久化失败并抛出 `"Agent session message part IDs must be unique"`，且该错误在界面中被误判为模型供应商/请求错误。导致重复 ID 与误判的根因有三点：

1. 单条回复的消息片段被拆散在 `RootMessageProjection` 内部互不协调的会话级存储中（`replySources`、`pendingTools`、`extras` 以及审批淘汰记录）。跨步骤/重试复用的 `toolCallId`、重复的 `data-*` ID、多组旧消息合并以及跨轮次的 `pendingTools` 查询都可能在同一条回复内产出重复的 `partId`。
2. 持久化接口（`replaceAgentSessionMessagePartsTx`、`AgentSessionMessageService.replaceMessageParts` 与 `AgentSessionMessageBackend`）接收松散的平行数组 `parts[]`、`partIds[]` 与 `positions[]`，编译期无法约束三者长度、顺序和唯一性不漂移。
3. `PersistenceListener` 在序列化数据库/不变量错误时未标记 `errorSource: 'local'`，导致下游错误分类在 `streamStage === 'response-stream'` 时将其当作模型流错误处理。

## 决策

在四个边界强制约束单所有权片段标识与持久化错误分类：

1. **领域无关基础容器与模块内领域标识隔离**：在 `src/main/utils/` 保留通用的 `MessagePartId`、`ReadonlyMessagePartBody`、[MessagePartBody](../../../../src/main/utils/MessagePartBody.ts) 与通用 `LocalInvariantError` 基类（固定 `errorSource = 'local' as const` 与防脱敏抹除格式），同时将智能体会话投影标识（`AgentReplyId`、`NativeSourceId`、`ToolCallId`）留在 [ReplyLedger](../../../../src/main/ai/agentSession/ReplyLedger.ts)，并将 `AgentSessionPartInvariantError` 归入 [agentSessionMessageTree](../../../../src/main/data/services/agentSessionMessageTree.ts)。通过可辨识联合约束 `replaceAgentSessionMessagePartsTx`、`AgentSessionMessageService.replaceMessageParts` 与 `SaveAgentSessionMessageParams`（传 `partBody` 时禁止 `message.data.parts`），彻底消除 [AgentSessionMessageBackend](../../../../src/main/ai/agentSession/persistence/AgentSessionMessageBackend.ts) 与 `AgentSessionRuntimeService.saveReply` 终态保存处的平行数组下标重配对。
2. **按回复隔离的 `ReplyLedger`**：将 [RootMessageProjection](../../../../src/main/ai/agentSession/RootMessageProjection.ts) 重构为按 `AgentReplyId` 路由的轻量路由器并支持 O(1) 的 `committed(messageId, parts)` 确认。每个 [ReplyLedger](../../../../src/main/ai/agentSession/ReplyLedger.ts) 独占维护一张权威槽位表 `slots: Map<MessagePartId, PartSlot>` 与互斥所有权 `PartOwner`（`source | pending-tool | extra`）；以 `approvalId` 为主键维护独立的 `pendingApprovals`，确保未决审批卡在快照接管、增量接管与原生消息撤回中均不丢失；保证 `mergeSources()` 对 `sourceOrder` 去重，并以稀疏 `(MessagePartId | null)[]` 原生槽位数组在重叠 checkpoint 恢复后保留原始 `event.part` 下标。
3. **按 `part_id` 区分的工具输出归档**：通过 Drizzle 迁移 `0045` 为 `agent_session_tool_output` 增加 `part_id` 列（默认 `''`）并将主键扩展为 `(message_id, tool_call_id, part_id)`（`agentSessionMessage.ts`），写入、hydration 与输出读取接口均优先按 `partId` 匹配并向下兼容旧的 `part_id = ''` 归档行，避免同回复复用 `toolCallId` 时后写覆盖先写。
4. **本地持久化错误边界**：在 [PersistenceListener](../../../../src/main/ai/streamManager/listeners/PersistenceListener.ts) 序列化持久化失败错误时单次附加 `errorSource: 'local' as const`，并在 `agentSessionRuntimeState.ts` 中将 `reply-delivery-failed` / `report-delivery-failure` 类型收敛为 `SerializedError`，避免 Work 广播路径二次序列化普通对象丢失本地错误来源。

## 考虑过的替代方案

保留松散平行数组 `parts[]` / `partIds[]` / `positions[]`，并在 `RootMessageProjection` 中做局部去重修补（如 [PR #26165](https://github.com/CherryHQ/cherry-studio/pull/26165) 的做法）。由于会话级分散映射仍会在多组旧消息合并与跨消息 `pendingTools` 查询路径上漏出重复 ID，且无法在编译期阻止平行数组再次漂移，故未采用该方案。

## 影响

- 向持久化层传入显式片段 ID 或位置的调用方必须构造 `MessagePartBody`；恢复或对账遇到重复键时必须显式声明 `DuplicatePartIdPolicy`（`'reject' | 'keep-first'`）。
- 现有 `RootMessageProjection` 调用方改为读取 `partBody(messageId)`，不再使用 `partPlacement`。

## 验证

- 迁移检查 — `pnpm db:migrations:check` 与 `pnpm db:migrations:generate` 通过且无残留差异；`agentSessionMessagePartMigration.test.ts`（4 条用例）验证带存量数据的 `0045` 表重建可保留旧 `part_id = ''` 归档输出并支持按 `(message_id, tool_call_id, part_id)` 写入多行。
- 回归测试 — `pnpm test:main`（`MessagePartBody.test.ts`、`agentSessionMessageTree.test.ts`、`AgentSessionMessageService.test.ts`、`agentSessionMessagePartMigration.test.ts`、`RootMessageProjection.test.ts`、`agentSessionRuntimeState.test.ts`、`AgentSessionRuntimeService.projection.test.ts`、`AgentSessionRuntimeService.test.ts`、`AgentSessionMessageBackend.test.ts`、`ChildThreadProjection.test.ts`、`AgentSessionArchivePersistence.integration.test.ts`、`PersistenceListener.test.ts`、`AiStreamManager.test.ts`，共 13 个文件 783/783 全部通过）：验证松散数组与双轨入参的 `@ts-expect-error` 编译期拦截、`AgentSessionPartInvariantError` 抛出、未决审批卡在快照/增量接管与消息撤回下的保留、复用 `toolCallId` 按 `partId` 归档回读与旧 `part_id = ''` 兼容、共存/重叠 checkpoint 恢复后回放与保存，以及 `PersistenceListener` 失败经 Work 广播端到端保留 `errorSource: 'local'`。
- 静态检查 — `pnpm typecheck:node` 与 `tsconfig.web.json`（0 错误），全部修改文件的 `oxfmt`、`oxlint --deny-warnings` 与 `eslint`（0 错误 0 警告），以及 `pnpm docs:check`。
