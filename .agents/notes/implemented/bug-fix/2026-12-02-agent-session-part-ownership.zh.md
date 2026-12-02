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

1. **共享契约类型 + 不透明 `MessagePartBody`**：在 [messagePartBody.ts](../../../../src/shared/data/types/messagePartBody.ts) 中定义品牌标识类型（`MessagePartId`、`AgentReplyId`、`NativeSourceId`、`ToolCallId`）与结构接口 `ReadonlyMessagePartBody`，并在运行时由不透明类 [MessagePartBody](../../../../src/main/data/services/MessagePartBody.ts)（基于 `ReadonlyMap<MessagePartId, PositionedMessagePart>`）实现。收窄 `replaceAgentSessionMessagePartsTx` 与 `AgentSessionMessageService.replaceMessageParts` 的参数签名为可辨识联合类型（`{ body: MessagePartBody }` 或 `{ parts, partIds?: never; positions?: never }`），在编译期消除松散平行数组。
2. **按回复隔离的 `ReplyLedger`**：将 [RootMessageProjection](../../../../src/main/ai/agentSession/RootMessageProjection.ts) 重构为按 `AgentReplyId` 路由的轻量路由器，由每个 [ReplyLedger](../../../../src/main/ai/agentSession/ReplyLedger.ts) 独占维护一张权威槽位表 `slots: Map<MessagePartId, PartSlot>`，槽位所有权 `PartOwner`（`source | pending-tool | extra`）互斥，且审批记录按 `MessagePartId` 隔离。
3. **`LocalInvariantError`**：引入 [LocalInvariantError](../../../../src/main/data/services/LocalInvariantError.ts)，固定携带 `errorSource = 'local' as const` 与防脱敏抹除的诊断格式（`in session "...", message "...", part "..."`），确保日志脱敏后仍可定位会话与消息 ID。
4. **本地持久化错误边界**：在 [PersistenceListener](../../../../src/main/ai/streamManager/listeners/PersistenceListener.ts) 序列化持久化失败错误时统一附加 `errorSource: 'local' as const`，再传入 `toExecutionFailure` 与 `onPersistFailed`。

## 考虑过的替代方案

保留松散平行数组 `parts[]` / `partIds[]` / `positions[]`，并在 `RootMessageProjection` 中做局部去重修补（如 [PR #26165](https://github.com/CherryHQ/cherry-studio/pull/26165) 的做法）。由于会话级分散映射仍会在多组旧消息合并与跨消息 `pendingTools` 查询路径上漏出重复 ID，且无法在编译期阻止平行数组再次漂移，故未采用该方案。

## 影响

- 向持久化层传入显式片段 ID 或位置的调用方必须构造 `MessagePartBody`；恢复或对账遇到重复键时必须显式声明 `DuplicatePartIdPolicy`（`'error' | 'keep-first' | 'keep-last'`）。
- 现有 `RootMessageProjection` 调用方改为读取 `partBody(messageId)`，不再使用 `partPlacement`。

## 验证

- Regression — `pnpm test:main`（`MessagePartBody.test.ts`、`agentSessionMessageTree.test.ts`、`AgentSessionMessageService.test.ts`、`RootMessageProjection.test.ts`、`AgentSessionRuntimeService.projection.test.ts`、`ChildThreadProjection.test.ts`、`transcriptReplay.test.ts`、`AiStreamManager.test.ts`，共 8 个文件 490/490 全部通过）：验证松散数组的 `@ts-expect-error` 编译期断言、重复键触发 `LocalInvariantError`、复用 `toolCallId` 与多组旧消息合并、跨轮次等待中工具隔离以及 `replaceMessageParts` 的 `MessagePartBody` 持久化契约。
- Regression — `pnpm test:renderer src/renderer/utils/__tests__/errorClassifier.test.ts`（1 个文件 184/184 通过）：验证在 `streamStage === 'response-stream'` 时携带 `errorSource: 'local'` 不会被误判为供应商错误。
- Static checks — `pnpm exec tsrs --noEmit -p tsconfig.node.json --composite false` 与 `tsconfig.web.json`（0 错误），以及全部新增和修改文件的 `oxfmt`、`oxlint --deny-warnings` 与 `eslint`（0 错误 0 警告）。
