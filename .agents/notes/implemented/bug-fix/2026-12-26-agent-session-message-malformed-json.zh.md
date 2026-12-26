# Agent Note: agent_session_message 损坏 JSON 的按列非破坏性降级

Status: implemented

[English](2026-12-26-agent-session-message-malformed-json.md) | 中文

## 问题

针对 `#30321`，当 `agent_session_message` 的四个 JSON 文本列（`data`、`message_snapshot`、`stats`、`delivery`）中任意一列出现截断、语法非法或类型不符的 JSON 时，复现出两层叠加故障：

1. **Drizzle 列解码层**：`agentSessionMessageTable` 将这四个列声明为 `text({ mode: 'json' })`，其 `SQLiteTextJson.mapFromDriverValue` 会直接调用未受保护的 `JSON.parse(value)`。单个损坏的 `stats`、`message_snapshot` 或 `delivery` 值即可导致整次会话查询以 `SyntaxError: Unexpected end of JSON input` 中止。
2. **SQLite SQL 表达式层**：当 `agent_session_message.data` 本身损坏时，在行数据到达 Drizzle 之前，SQLite 就会在路径遍历、历史、检索、成本写入与删除查询中因未受保护的 `json_extract(data, ...)`、`json_type(data, ...)`、`json_set(data, ...)`、`json_remove(data, ...)` 和 `json(...)` 调用抛出 `SqliteError: malformed JSON`。

因此，仅一列损坏就会阻塞消息列表读取、消息详情查看、继续对话、行修复以及行删除。

## 决策

- **零 schema 漂移的安全 Drizzle JSON 列辅助函数（`src/main/data/db/schemas/_safeJsonColumn.ts`、`src/main/data/db/schemas/agentSessionMessage.ts`）**：新增基于 Drizzle `customType` 的 `safeJsonText<T>()`（`dataType: () => 'text'`、`toDriver: JSON.stringify`，零迁移漂移，且刻意不引入 `@logger`/`electron` 依赖，确保 `drizzle-kit` 可在纯 Node 环境下加载 schema 文件）。仅替换 `agent_session_message` 的四个 JSON 列：`data`（`notNull`，回退值 `() => ({})`，校验器 `isPlainJsonObject`）以及 `message_snapshot`、`stats`、`delivery`（可空，回退值 `() => null`，校验器 `isNullablePlainJsonObject`）。非字符串值、JSON 语法错误及非对象 JSON 形态（如 `[]` 或 `123`）均按列降级，不再抛错。
- **查询与写入链路上的 SQL `json_valid` / `json_type` 守卫（`src/main/data/services/agentSessionMessageTree.ts`、`src/main/data/services/AgentSessionMessageService.ts`）**：通过 `json_valid(...)` 与 `json_type(...) = 'object'` 辅助表达式（`safeDataObjectSql`、`notStagedFollowupSql`、`isStagedFollowupSql`、`notLocallyHandledSql`，以及路径遍历、历史、实体字节数估算、检索、成本持久化与删除路径中的受保护投影）包裹 SQLite JSON 表达式，避免损坏的 `data` 中止 SQLite 求值，并让 `json_set`/`json_remove` 写入能够安全覆盖损坏的 `data`。保留 `getSessionCost` 原样不动，确保其 SQL 谓词继续按原字面量命中现有部分索引。
- **非破坏性读取与正常路径零额外开销的行级诊断**：读路径绝不自动改写 SQLite 行数据；正常路径不执行额外查询。主整行读取路径（`readStoredAgentSessionPath`、`listSessionMessages`、`listApprovalMessages`、`findExistingMessageRow`）使用 `captureMalformedJsonReads(...)` 包裹 Drizzle 解码；仅当实际捕获到损坏事件时，才由 `reportMalformedAgentSessionMessageRows` 通过 SQL `json_valid`/`json_type` 复查受影响行，并经 `loggerService.withContext('AgentSessionMessageService')` 输出包含 `sessionId`、`messageId`、`malformedColumns` 与 `recovery` 修复建议的结构化告警。兜底的 `setMalformedJsonReadListener` 覆盖其余读取路径且不重复告警。
- **严格范围边界**：保持 `agent_session_message_part.payload`、`agent_session_tool_output.output`、`mcp_server`、`src/shared/`、`src/renderer/` 与 `migrations/` 不变；后续正常的编辑、覆盖写入或删除操作会修复或移除受影响行。

## 考虑过的替代方案

- **读取时跳过或丢弃损坏行**：否决——隐藏整条消息会破坏父子消息树遍历，丢失仍完好保存在 `agent_session_message_part` 中的消息分片，并导致用户无法查看、编辑或删除受影响轮次。
- **在读路径中自动修复（回写）损坏列**：否决——读查询应保持严格只读；读期间意外发起写事务可能引入锁竞争并破坏损坏现场的排查证据；显式的用户/服务写操作（`updateSessionMessage`、`saveSessionCost`、`deleteSessionMessage`）已能完成修复或删除。
- **修改列 DDL 或新增启动迁移以清洗存量行**：否决——`safeJsonText` 保留 `text` DDL 且零迁移漂移，而一次性迁移也无法防护未来再次出现的存储损坏。
- **泛化改造所有表的 JSON 列（`mcp_server`、`agent_session_message_part`、`agent_session_tool_output`）或修改 `_columnHelpers.ts`**：否决——为控制本轮改动半径、避免与 `mcp_server` 相关并行改动产生合并冲突，并避免在不变量不同的表中静默吞掉负载损坏。

## 影响

- `data`、`message_snapshot`、`stats` 或 `delivery` 损坏不再阻塞智能体会话的读取、续写、检索、更新或删除；同会话中的正常消息及 `agent_session_message_part` 内容仍可正常访问并通过 `AgentSessionMessageEntitySchema.parse`。
- 当 `data` 降级为 `{}` 时，原先存储在该损坏 JSON 对象中的主进程权威标记（`stagedFollowup`、`locallyHandled`、`nativePlaced`、`deliveryReplyAnchor`、`localTurnUsage`、`localSessionCost`）在该行视作缺失；后续写操作（`updateSessionMessage`、`saveSessionCost` 等）会覆盖原损坏文本。
- 本改动提供的是读端韧性与可恢复性；最初在持久化 SQLite 存储中产生截断 JSON 的上游写入侧根因尚未查明，若后续出现新损坏仍需继续排查。
- 范围外的相邻面——`agent_session_message_part.payload`、`agent_session_tool_output.output`、`mcp_server`，以及 `AgentSessionContextService.ts` 中的后台 GC 查询 `readDurableStoreRetentionTx`——仍假设 JSON 合法，若出现类似损坏需单独评估。

## 验证

- Regression — `src/main/data/db/schemas/__tests__/_safeJsonColumn.test.ts`：验证合法 JSON 往返、截断/空串/非对象/非字符串值的按列回退、嵌套 `captureMalformedJsonReads` 隔离与异常透传，以及 `agentSessionMessageTable` 上 SQLite `text` 类型、可空性和 `keyAsName` 元数据保持不变。
- Regression — `src/main/data/services/__tests__/AgentSessionMessageService.test.ts`：在修复前复现全部四列故障（`stats`/`message_snapshot`/`delivery` 报 `SyntaxError`，`data` 报 `SqliteError`），并验证修复后的降级行为、行级 `sessionId`/`messageId`/`malformedColumns`/`recovery` 告警、会话续写（`readAgentSessionPath`、`saveMessage`）、`search`、`saveSessionCost`、`updateSessionMessage` 修复与干净重读以及 `deleteSessionMessage`。
- Regression — `src/main/data/api/handlers/__tests__/agentSessionMessages.test.ts`：验证 `stats` 与 `data` 损坏场景下的 Data API `list.GET`、`detail.GET`（含 `deferToolOutputs: true`）、`AgentSessionMessageEntitySchema.parse`、结构化告警日志、`detail.PATCH` 与 `detail.DELETE`。
- Regression — `pnpm exec vitest run --project main src/main/data/db/schemas/__tests__/_safeJsonColumn.test.ts src/main/data/db/schemas/__tests__/_columnHelpers.test.ts src/main/data/services/__tests__/agentSessionMessageTree.test.ts src/main/data/api/handlers/__tests__/agentSessionMessages.test.ts src/main/data/services/__tests__/AgentSessionMessageService.test.ts`：确认全部 5 个受影响主进程测试文件（211/211 用例）在不削弱既有断言的前提下通过。
- Regression — `pnpm db:migrations:check`：确认 `migrations/` 未变动且零 Drizzle schema 或迁移漂移。
