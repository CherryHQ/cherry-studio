# Agent Note: agent_session_message 损坏 JSON 的按列非破坏性降级

Status: implemented

[English](2026-12-26-agent-session-message-malformed-json.md) | 中文

## 问题

针对 `#30321`，当 `agent_session_message` 的四个 JSON 文本列（`data`、`message_snapshot`、`stats`、`delivery`）中任意一列出现截断、语法非法或类型不符的 JSON 时，复现出两层叠加故障：

1. **Drizzle 列解码层**：`agentSessionMessageTable` 将这四个列声明为 `text({ mode: 'json' })`，其 `SQLiteTextJson.mapFromDriverValue` 会直接调用未受保护的 `JSON.parse(value)`。单个损坏的 `stats`、`message_snapshot` 或 `delivery` 值即可导致整次会话查询以 `SyntaxError: Unexpected end of JSON input` 中止。
2. **SQLite SQL 表达式层**：当 `agent_session_message.data` 本身损坏时，在行数据到达 Drizzle 之前，SQLite 就会在路径遍历、历史、检索、成本写入与删除查询中因未受保护的 `json_extract(data, ...)`、`json_type(data, ...)`、`json_set(data, ...)`、`json_remove(data, ...)` 和 `json(...)` 调用抛出 `SqliteError: malformed JSON`。

因此，仅一列损坏就会阻塞消息列表读取、消息详情查看、继续对话、行修复以及行删除。

## 决策

- **零 schema 漂移的安全 Drizzle JSON 列辅助函数（`src/main/data/db/schemas/_safeJsonColumn.ts`、`src/main/data/db/schemas/agentSessionMessage.ts`）**：新增基于 Drizzle `customType` 的 `safeJsonText<T>()`（`dataType: () => 'text'`、`toDriver: JSON.stringify`，零迁移漂移，且刻意不引入 `@logger`/`electron` 依赖，确保 `drizzle-kit` 可在纯 Node 环境下加载 schema 文件）。仅替换 `agent_session_message` 的四个 JSON 列：`data`（`notNull`，回退值 `() => ({})`，校验器 `isPlainJsonObject`）以及 `message_snapshot`、`stats`、`delivery`（可空，回退值 `() => null`，校验器 `isNullablePlainJsonObject`）。导出共享的 `decodeSafeJsonDriverValue` / `isSafeJsonDriverValueMalformed`，使非 `STRICT` SQLite TEXT 列中允许存放的合法 UTF-8 `Uint8Array`/`Buffer` BLOB 经 `TextDecoder('utf-8', { fatal: true })` 解码以兼容基线 Drizzle 行为；非法 UTF-8、非字符串值、JSON 语法错误（含内嵌 NUL）及非对象 JSON 形态均按列降级，不再抛错。
- **查询与写入链路上的 SQL `json_valid` / `json_type` 守卫（`src/main/data/services/agentSessionMessageTree.ts`、`src/main/data/services/AgentSessionMessageService.ts`）**：通过 `json_valid(...)` 与 `json_type(...) = 'object'` 辅助表达式（`safeDataObjectSql`、`notStagedFollowupSql`、`isStagedFollowupSql`、`notLocallyHandledSql`，以及路径遍历、历史、实体字节数估算、检索、成本持久化与删除路径中的受保护投影）包裹 SQLite JSON 表达式，避免损坏的 `data` 中止 SQLite 求值，并让 `json_set`/`json_remove` 写入能够安全覆盖损坏的 `data`。保留 `getSessionCost` 原样不动，确保其 SQL 谓词继续按原字面量命中现有部分索引。
- **非破坏性读取、JS 同构行级诊断与隐私安全告警**：读路径绝不自动改写 SQLite 行数据；正常路径不执行额外查询。`agentSessionMessageTree.ts`、`AgentSessionMessageService.ts` 与 `AiUsageRecordService.ts` 中的读写路径使用 `captureMalformedJsonReads(...)` 包裹 Drizzle 解码；仅当实际捕获到损坏事件时，才由 `reportMalformedAgentSessionMessageRows` 通过 `sql<unknown>` 拉回四列原始驱动值并复用 `isSafeJsonDriverValueMalformed` 逐列判定（消除 SQLite `json_valid`/`json_type` 在内嵌 NUL 文本与合法 UTF-8 BLOB 上与 JS 的语义分叉）。函数支持可选 `sessionId` 以覆盖跨会话查询，并输出包含 `sessionId`、`messageId`、`malformedColumns` 与 `recovery` 修复建议的结构化告警（且在 `rebuildMessageUsageProjectionTx` 等覆写修复前完成输出）。`MalformedJsonReadEvent` 中移除 V8 原始 `errorMessage`，防止已存储的消息元数据片段随异常文本泄露至持久日志；兜底的 `setMalformedJsonReadListener` 覆盖其余未捕获读取且不重复告警，已诊断行上的 `.returning()` 也包裹捕获以避免重复发出匿名告警。
- **保留历史头像引用与删除路径的关系列投递结算**：在 `replaceAgentSessionMessageFileRefsTx` 中先以 `captureMalformedJsonReads` 读取 `message_snapshot` 再删除文件引用；仅当确实解码失败（区别于合法 SQL `NULL`）时保留既有 `role='author_avatar'` 行，避免仅改 `parts` 的更新误释放 `delete_when_unreferenced` 上传头像。在 `upsertMessage` 中，调用方未传入的 `messageSnapshot`/`delivery` 不再写回降级后的 `null`。在 `prepareSessionDeletionTx` 与 `prepareRetainedSessionAgentDeletionTx` 中，对于 `delivery_status IN ('accepted', 'delivering')` 但 `delivery` 信封不可读的活跃行，改用存活的关系列结算（`delivery_status='failed'`、`delivery_turn_ref=null`）并记录显式告警，避免归档接收会话或删除保留会话的 Agent 后永久锁死发送会话（`hasUnsettledWorkTx`）。
- **严格范围边界**：保持 `agent_session_message_part.payload`、`agent_session_tool_output.output`、`mcp_server`、`src/main/ai/agentSession/AgentSessionDeliveryService.ts`、`src/shared/`、`src/renderer/` 与 `migrations/` 不变；后续正常的编辑、覆盖写入或删除操作会修复或移除受影响行。

## 考虑过的替代方案

- **读取时跳过或丢弃损坏行**：否决——隐藏整条消息会破坏父子消息树遍历，丢失仍完好保存在 `agent_session_message_part` 中的消息分片，并导致用户无法查看、编辑或删除受影响轮次。
- **在读路径中自动修复（回写）损坏列**：否决——读查询应保持严格只读；读期间意外发起写事务可能引入锁竞争并破坏损坏现场的排查证据；显式的用户/服务写操作（`updateSessionMessage`、`saveSessionCost`、`deleteSessionMessage`）已能完成修复或删除。
- **修改列 DDL 或新增启动迁移以清洗存量行**：否决——`safeJsonText` 保留 `text` DDL 且零迁移漂移，而一次性迁移也无法防护未来再次出现的存储损坏。
- **泛化改造所有表的 JSON 列（`mcp_server`、`agent_session_message_part`、`agent_session_tool_output`）或修改 `_columnHelpers.ts`**：否决——为控制本轮改动半径、避免与 `mcp_server` 相关并行改动产生合并冲突，并避免在不变量不同的表中静默吞掉负载损坏。

## 影响

- `data`、`message_snapshot`、`stats` 或 `delivery` 损坏不再阻塞智能体会话的读取、续写、检索、更新或删除；同会话中的正常消息及 `agent_session_message_part` 内容仍可正常访问并通过 `AgentSessionMessageEntitySchema.parse`。以 SQLite BLOB 存放的合法 UTF-8 JSON 可继续正常解码并推进投递队列。
- 当 `message_snapshot` 解码失败时，仅改 `parts` 的编辑和未传快照的 upsert 会保留既有 `author_avatar` 文件引用；归档接收会话或删除保留会话的 Agent 时，不可读信封的活跃投递会通过关系列结算为失败（并告警说明信封内 `outcome`/`error`、completion 回执与 `scheduledRun` 报告无法更新）。
- 当 `data` 降级为 `{}` 时，原先存储在该损坏 JSON 对象中的主进程权威标记（`stagedFollowup`、`locallyHandled`、`nativePlaced`、`deliveryReplyAnchor`、`localTurnUsage`、`localSessionCost`）在该行视作缺失；后续写操作（`updateSessionMessage`、`saveSessionCost` 等）会覆盖原损坏文本。
- 本改动提供的是读端韧性与可恢复性；最初在持久化 SQLite 存储中产生截断 JSON 的上游写入侧根因尚未查明，若后续出现新损坏仍需继续排查。
- 未归档的活跃会话中真正截断（非 BLOB）的 `delivery` 信封仍会在 `AgentSessionDeliveryService.dispatchOne` 中停止队列（与基线失败语义一致，保持在本单范围外）。范围外的相邻面——`agent_session_message_part.payload`、`agent_session_tool_output.output`、`mcp_server`，以及 `AgentSessionContextService.ts` 中的后台 GC 查询 `readDurableStoreRetentionTx`——仍假设 JSON 合法，若出现类似损坏需单独评估。

## 验证

- Regression — `src/main/data/db/schemas/__tests__/_safeJsonColumn.test.ts`：验证合法 JSON 往返、截断/空串/非对象/非字符串值的按列回退、合法 UTF-8 JSON `Buffer` 解码、非法 UTF-8/损坏 BLOB 回退、内嵌 NUL 拒绝、告警事件不含 `errorMessage` 及特征明文子串、嵌套 `captureMalformedJsonReads` 隔离与异常透传，以及 `agentSessionMessageTable` 上 SQLite `text` 类型、可空性和 `keyAsName` 元数据保持不变。
- Regression — `src/main/data/services/__tests__/AgentSessionMessageService.test.ts`：覆盖全部四列（`data`、`message_snapshot`、`stats`、`delivery`）、`message_snapshot` 损坏时仅改 `parts` 的 `updateSessionMessage` 与未传快照 `saveMessage` 保留 `author_avatar` 引用（且头像不进入 `fileEntryService.findCleanupCandidates`）、归档与 `prepareRetainedSessionAgentDeletionTx` 对损坏 `delivery` 活跃投递的关系列结算与发送方解锁（`hasUnsettledWork === false`）、合法 UTF-8 SQLite BLOB 投递信封无告警解码、内嵌 NUL `stats` 的行级 `messageId` 上报，以及告警不包含特征明文。
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.test.ts`：验证经 Drizzle 解码的真实 SQLite BLOB 队首 `accepted` 投递可正常推进队列并继续执行后续健康 TEXT 投递。
- Regression — `src/main/data/services/__tests__/AiUsageRecordService.test.ts`：验证 `recordInvocation` / `rebuildMessageUsageProjectionTx` 在覆写损坏 `agent_session_message.stats` 前输出 `sessionId`、`messageId`、`malformedColumns: ['stats']` 与 `recovery`，且重读统计干净无告警。
- Regression — `src/main/data/api/handlers/__tests__/agentSessionMessages.test.ts`：验证 `stats` 与 `data` 损坏场景下的 Data API `list.GET`、`detail.GET`（含 `deferToolOutputs: true`）、`AgentSessionMessageEntitySchema.parse`、结构化告警日志、`detail.PATCH` 与 `detail.DELETE`。
- Regression — `pnpm db:migrations:check`：确认 `migrations/` 未变动且零 Drizzle schema 或迁移漂移。
