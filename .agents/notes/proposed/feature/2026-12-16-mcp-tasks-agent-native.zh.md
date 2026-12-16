# Agent Note: 面向外部与内部服务的 Agent-Native MCP Tasks 支持

Status: proposed

[English](2026-12-16-mcp-tasks-agent-native.md) | 中文

## 问题

Cherry Studio 当前把每次 MCP `tools/call` 都当作受限于短请求超时（默认 60 秒，长运行模式上限 10 分钟）的同步 RPC。耗时较长的外部操作、需要人工确认的挂起流程以及多分钟级的内置工具（`to_markdown` 扫描件 OCR、`generate_image` 生图、渠道扫码登录）会阻塞当前对话回合，无法跨越应用重启恢复，并在断连或取消时丢失进度。

另一方面，如果只在 `callTool()` 内部盲目延长超时或死等到底，既浪费回合并发度，也会在工具等待人类输入时卡住整个模型交互。此外，Cherry Studio 同时运行 Pi Durable（固定 `2026-07-28`）、Claude Code（经由 2025 代际 `type: 'sdk'` 桥接）和 AI SDK 三套运行时，若仅依赖某一运行时的私有能力，会导致任务控制和交互恢复机制割裂。

## 提案

### 协议边界

基于 `@modelcontextprotocol/client`、`@modelcontextprotocol/core` 和 `@modelcontextprotocol/server` `2.5.0` 的 `extensions` API（`ClientExtension`、`ServerExtension`、`ctx.acceptResultType('tools/call', 'task')` 与显式 Schema `request()`），在 `2026-07-28` 协议修订上实现稳定版 [MCP Tasks 规范](https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html)（`io.modelcontextprotocol/tasks`，SEP-2663）。明确不兼容 `2025-11-25` 旧版 tasks（`tasks/result` / `tasks/list`）；旧版与未声明扩展的服务端维持原有同步调用行为，不发送扩展请求。

支持 `resultType: "task"`（`CreateTaskResult`）、`tasks/get`、`tasks/update`、`tasks/cancel` 以及通过 `subscriptions/listen`（`taskIds`）推送的 `notifications/tasks`；在不可推送或未确认订阅时按服务端建议的 `pollIntervalMs` 轮询（强制 ≥1,000 ms 下限），并严格遵守 `ttlMs` 保留期限。

### 运行时归属、持久化与快慢分离脱离

由主进程（`McpRuntimeService`、`McpTaskService`、`ClientMcpConnection`，以及通过 `JobService` 与同步 `withWriteTx` 访问的现有 SQLite `job` 表 `type = 'mcp.task'`、`recovery = 'external'`，配合 `CacheService` 实时进度）统一负责任务生命周期、轮询、取消和重启恢复：

- 每条 `mcp.task` 任务通过 `idempotencyKey = mcp-task:${serverId}:${serverKey}:${remoteTaskId}`（由 `job_idempotency_key_partial_uq` 保证活跃唯一）绑定结构化 `input`（`serverId`、`serverName`、`serverKey`、`remoteTaskId`、`toolName`、`agentId`、`sessionId`、`topicId`、`ttlMs`）、`metadata`（`taskStatus`、`pollIntervalMs`、`expiresAt`、`pendingInputRequests`、`questionDigest`、`detached`、`cancelRequestedAt`、`pendingWakeStatus`、`wakeSentAt`、`lastWokeStatus`）及终态 `output`/`error`；稳定运行期的 `statusMessage` 实时进度写入 `CacheService`（`jobs.progress.${taskId}`）以避免频繁写库。当服务配置变更（`serverKey` 改变）时，使旧任务句柄立即失效，防止任务 ID 被重放至重新配置后的新服务端。
- 应用启动恢复时，自动扫描尚未进入终态且未超过 `ttlMs` 的任务继续跟踪，并将完成结果或待输入请求路由回原属会话。
- **快慢分离自动脱离**：Agent 会话发起的任务先等待一个有界的快路径窗口（默认 `15s`）。窗口内完成则直接返回 `CallToolResult`；超时未完成则脱离当前调用，向 Agent 返回结构化 Task 句柄（`taskId`、`status`、`statusMessage`、`ttlMs`），释放当前回合以便并发处理其他工作。Assistant 聊天维持透明等待并展示实时 `statusMessage` 进度，用户中止时同步发送 `tasks/cancel`。
- **会话唤醒**：脱离后的任务到达终态（`completed`、`failed`、`cancelled`）或进入 `input_required` 时，通过 `AgentSessionDeliveryService`（`kick(sessionId)`）向原 `AgentSession` 投递受信任的系统唤醒消息，复用空闲排队与崩溃恢复能力。

### 跨运行时统一操控

鉴于 Claude Code 的 `type: 'sdk'` 桥接采用 2025 代际传输，而 Pi Durable 固定 `2026-07-28`，在 `cherry-tools` 暴露限定当前 `sessionId` 的 `mcp_task_list`、`mcp_task_status` 和 `mcp_task_cancel` 工具，使 Pi Durable、Claude Code 和 AI SDK 获得完全一致的任务查看与取消能力。

### 分级 `input_required` 路由与网关兼容

在 `ClientMcpConnection` 中把 `McpInteractionContext` 从单次请求的 `AsyncLocalStorage` 解耦，使脱离后的任务在跨回合与重启后仍可响应 `input_required`：

- `roots/list`：自动以会话已授权的工作区 roots 通过 `tasks/update` 应答。
- `sampling/createMessage`：按会话模型与策略后台自动完成并通过 `tasks/update` 应答。
- `elicitation/create`（`form` / `url`）：保持任务挂起在 `input_required` 状态（不受 10 分钟单次 RPC 超时限制），在桌面端渲染绑定 `toolName` 与 `question_digest` 校验的交互卡片防止混淆审批，必要时通过 `AgentChannelService` 向已绑定 IM 渠道推送提醒，用户确认后经 `tasks/update` 恢复执行（拒绝或中止时发送 `tasks/cancel`）。

`ModernMcpProxy` 面对未声明 `io.modelcontextprotocol/tasks` 的下游网关客户端时，透明等待任务完成再返回标准结果。

### 应用内部 Dogfooding

基于同一套 `ServerExtension` 改造 Cherry Studio 内部高耗时工具：

1. `to_markdown` 扫描件 PDF OCR 管线（`cherryDocumentTools.ts`）：纯文本 PDF 走快路径，扫描件 OCR 返回 Task 并支持阶段进度与取消。
2. `generate_image`（`cherryBuiltinTools.ts`）：慢速生图提供异步 Task 支持，允许 Agent 并行生图与写作。
3. 渠道扫码绑定（`cherryAutonomyTools.ts` 的 `createAgentChannelAndWaitForQr`）：输出二维码后以 Task 持续等待扫码，扫码成功自动进入 `completed` 并唤醒 Agent。

## 考虑过的替代方案

- 引入 `@modelcontextprotocol/ext-tasks`（`0.2.x`）同时兼容 `2025-11-25` 与 `2026-07-28` tasks：需要绕开 SDK 编解码器自行实现 `rawDispatch`，且上游 Claude Code `2.1.347` 与 ChatGPT `2026-07-28` 编解码器均已明确剔除旧版 tasks。放弃该方案，改用 SDK `2.5.0` `extensions` 仅支持 `2026-07-28`。
- 全局都在 `callTool()` 内透明阻塞等到完成：能缓解超时，但无法释放并发回合，也失去了 Agent-Native 的句柄控制与唤醒模型。
- 仅依赖 Claude Code CLI 原生 SEP-2663 支持：会导致 Pi Durable、AI SDK、Assistant 聊天及 `type: 'sdk'` `cherry-tools` 无法获得统一的持久化、分级 `input_required` 路由与唤醒能力。

## 验收标准

- AC1 — `ClientMcpConnection` 与 `McpRuntimeService` 通过 SDK `2.5.0` `extensions` 在 `2026-07-28` 服务端协商 `io.modelcontextprotocol/tasks` 并接受 `tools/call` 的 `resultType: "task"`，旧版和未声明能力的服务保持同步调用。（验证：unit）
- AC2 — 活跃任务持久化为 SQLite `job` 行（`type = 'mcp.task'`、`recovery = 'external'`），绑定 `mcp-task:${serverId}:${serverKey}:${remoteTaskId}` 幂等隔离键并通过 `CacheService` 广播实时 `statusMessage`，在 `ttlMs` 内支持服务重启恢复，强制执行 `1,000 ms` 轮询下限，并拒绝 `serverKey` 已变更的旧句柄。（验证：unit）
- AC3 — Agent 工具调用在 `15s` 快路径窗口内直接返回结果，超时自动脱离返回 Task 句柄并在终态时经由 `AgentSessionDeliveryService` 唤醒原 `AgentSession`；Assistant 聊天维持带进度的透明等待并在中止时发送 `tasks/cancel`。（验证：unit）
- AC4 — `cherry-tools` 的 `mcp_task_list`、`mcp_task_status` 和 `mcp_task_cancel` 严格限制在调用方 `sessionId` 作用域内，并在 Pi Durable、Claude Code 和 AI SDK 运行时表现一致。（验证：unit）
- AC5 — 脱离任务的 `input_required` 自动处理已授权的 `roots/list` 与 `sampling/createMessage`，并将 `elicitation/create` 路由至带 `toolName` 与 `question_digest` 校验的桌面交互卡片及可选渠道提醒，提交后通过 `tasks/update` 续跑。（验证：unit | renderer）
- AC6 — `ModernMcpProxy` 对未声明 `io.modelcontextprotocol/tasks` 的下游网关客户端透明等待任务至终态。（验证：unit）
- AC7 — 内置 `to_markdown`（扫描件 PDF OCR）、`generate_image` 与渠道扫码登录通过共享 Server Tasks 扩展支持 `2026-07-28` 任务执行，且文本 PDF `to_markdown` 快路径无回归。（验证：unit）
- AC8 — Renderer 任务界面通过各语言 `i18next` 文案展示异步任务状态、实时 `statusMessage`、`input_required` 交互与取消控制。（验证：renderer | Electron）
- AC9 — Electron 端到端验证使用真实 `2026-07-28` MCP 测试夹具覆盖慢任务脱离、`input_required` 续跑、任务取消与重启恢复。（验证：Electron）
- AC10 — 双语 Spec/已实现文档与受影响的 MCP/数据架构文档通过仓库文档校验门禁。（验证：docs gate）

## 风险

- SDK `2.5.0` 的 `extensions` API 在上游仍标记为 `@experimental`，`2.6.0` 前可能微调；将协议适配收口在 `src/main/ai/mcp/extensions/tasks/` 可控制后续迁移范围。
- `AgentSessionDeliveryService` 唤醒消息会进入会话历史；若远端服务不响应 `tasks/cancel` 或未提供 `ttlMs`，本地仍需按确定性策略清理过期记录。
- 跨 IM 渠道异步触发 `elicitation/create` 存在身份混淆风险，必须严格校验 `toolName` 与 `question_digest`。
