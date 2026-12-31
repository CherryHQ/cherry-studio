# Agent Note: 面向外部订阅与内部信号的 Agent-Native MCP Events 支持

Status: implemented

[English](2026-12-16-mcp-events-agent-native.md) | 中文

## 问题

Cherry Studio 的 Agent 已经具备基于时间的调度能力（`SchedulerService` / `JobManager` / `cron`）和会话内的被动资源监听，但面对外部 MCP Server 或应用内部子系统发出的异步领域事件，仍无法在不写死循环轮询或等待人类再次开口的情况下自主发现、订阅并作出响应。

如果只做一个类似 Zapier 的静态 Webhook 配置表单，就无法发挥 Agent-Native 的工作流价值：让 Agent 在会话中按需查看事件 Schema、为当前目标建立有边界的临时守望并在完成后退订，或通过对话创建带有 Prompt 注入隔离和循环熔断的常驻触发器。

## 决策

### 协议边界

通过 `@modelcontextprotocol/{client,core,server}@2.5.0` 的 `extensions` API，严格在 `2026-07-28` 连接上实现 Beta 版 [MCP Events 规范](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx)（`io.modelcontextprotocol/events`，SEP-3415）。支持 `events/list`、`events/poll`、`events/stream`、`notifications/events/{active,event,heartbeat,error,terminated,list_changed}`、`subscriptions/listen`（`eventsListChanged: true`）以及顶层 `x-mcp-header` 校验（仅限原始类型与合规 RFC 9110 token）。

明确延后客户端 `webhook` 投递模式（`events/subscribe` / `events/unsubscribe`），因为桌面端没有公网 HTTPS 回调入口；在目录发现与订阅创建阶段，对仅支持 `webhook` 的事件类型明确标注不支持原因并拒绝。

### 双模式 Agent-Native 订阅

1. **会话级临时守望（`once` | `ttl` | 主动 `unwatch`）**：Agent 通过 `cherry-tools` 暴露的 `mcp_events_list`、`mcp_events_watch` 与 `mcp_events_unwatch` 按需发现事件 Schema，避免把全部事件定义塞入初始系统提示词。事件到达后通过 `AgentSessionDeliveryService` 唤醒原 `AgentSession` 并保留完整工作上下文；`once` 订阅在触发一次后自动退订。
2. **Agent 级常驻触发（`persistent`）**：基于 `job_schedule`（`type = 'mcp.event'`、`trigger.kind = 'external'`、`trigger.driver = 'mcp_event'`）管理并通过 `startAgentSessionRun` 派发执行（默认每次触发独立新会话，支持通过 `AgentSessionService` 受约束的关联实现可选 `reuseSession` 粘性会话及 Workspace Memory 持久化），与会话级守望一同呈现在会话详情（Session Details）的 MCP 连接器面板并提供暂停、恢复与删除控制；只读投影（`/mcp-event-subscriptions`、`/mcp-tasks`）及变更失效信号由 DataApi 提供。

### 持久化与投递引擎

`McpEventSubscriptionService`（`Phase.WhenReady`）将订阅定义与 SEP-3415 协议检查点状态（`serverKey`、`cursor`、`recentEventIds` 与防崩溃 `pendingBatch`）直接持久化至现有 `job_schedule` 表（`type = 'mcp.event'`、`trigger.kind = 'external'`、`trigger.driver = 'mcp_event'`，高频游标与待发批次通过 `JobScheduleService.setMetadataTx(..., { silent: true })` 写入且不新增任何 SQLite 表），接入备份/恢复的 pause/drain 静默协议，并将每次实际触发执行记入 `job` 表（`type = 'mcp.event'`、`recovery = 'external'`）：

- 启动与唤醒时自动连接存在活跃订阅的 MCP Server；当服务被禁用、移除或修改配置（`serverKey` 变更导致旧 `cursor` 失效）时，立即关闭流并暂停对应订阅。
- 优先采用 `push`（`events/stream`）并配合 `heartbeatMs` 超时看门狗与指数退避重连；不支持或断流降级时切换 `poll`（`events/poll`），遵守 `nextPollMs`（强制 ≥1,000 ms 下限）并在 `hasMore: true` 时立即排空积压批次。

### 上下文工程与污点触发安全模型

- **去重与防风暴折叠**：在滚动窗口内按 `eventId` 去重，并在可配置防抖窗口（默认 `3–10s`）内将高频突发事件合并为单条 `<mcp-events-batch>` 唤醒消息。
- **断层自愈提示**：当出现 `truncated: true` 时在唤醒信封中显式告知 Agent 期间存在事件截断，引导其调用服务端查询工具补齐最新状态。
- **污点隔离 Framing**：扩展 `scheduledTriggerFraming.ts`，严格区隔可信触发信封（来源服务、事件名、订阅目标、是否截断）与 `<untrusted-mcp-event-payload>` 不可信载荷，提示 Agent 将其视作外部数据并在目标完成后主动退订。
- **订阅审批与最小权限**：通过 `mcp_events_watch` 新建外部事件订阅必须经由人工交互审批（无人/免审批模式下拒绝动态新建）；事件唤醒回合默认仅放行只读工具与 `notify`，文件写入、命令执行和外部写操作需在订阅权限档位中显式授权或触发审批。
- **自动熔断**：默认连续 `15` 次无人工介入自动触发后，自动暂停该订阅并向用户发出告警，阻断自激死循环。

### 应用内部 Dogfooding

通过倒置的 `InternalEventRegistry`（提供 `registerEvent` / `registerEventSource` 与对齐 `JobRegistry` 范式的 `CherryInternalEventRegistry` TypeScript 声明合并）驱动共享的 `2026-07-28` `EventsServerExtension`，并直接与 `TasksServerExtension` 对称挂载在 `cherry-tools` 上（遵循开闭原则，不再在 `factory.ts` 单独枚举事件专用的内置 MCP）：

1. `workspace.file_changed`：由 `FileObservationService` 以按需 `registerEventSource` 注册（支持按订阅 `{ path, recursive }` 参数按需开启监听，并在取消订阅或停用时通过 `Disposable` 自动清理）。
2. `terminal.exited`（推送发布者）与 `terminal.output_matched`（基于终端实时输出流、支持正则 `pattern` 与可选 `resourceId` / `conversationId` 过滤的按需匹配源）：由 `TerminalService` 注册。
3. `knowledge.index_ready` 与 `channel.connected`：分别由 `KnowledgeService` 与 `ChannelManager` 注册。

## 考虑过的替代方案

- 等待官方发布 `@modelcontextprotocol/ext-events` npm 包或 PR `#3209` 合入后再启动：会无限期阻塞客户端支持与内部事件自用验证，而 SEP-3415 线协议 Schema 已发布且 SDK `2.5.0` `extensions` 已提供必要扩展点。
- 会话启动时把所有 `events/list` 描述全量注入系统提示词：即使会话从不使用事件也会浪费大量上下文 token；通过 `mcp_events_list` 懒加载发现与 MCP Skills 提案保持一致。
- 事件唤醒回合默认继承 Agent 全量写与执行权限：会让外部邮件/Issue 等不可信事件载荷直接获得触发本地高危操作的能力。

## 影响

- `io.modelcontextprotocol/events` 目前处于 Beta 阶段（`schema/beta/schema.ts`）且上游 PR `#3209` 尚未合入；将线协议编解码隔离在 `src/main/ai/mcp/extensions/events/` 可避免后续微调扩散到存储层或 Agent 工具层。
- 为后台常驻触发维持长连接 `events/stream` 会增加桌面端空闲连接数与唤醒功耗，需要依托 `heartbeatMs` 看门狗、退避上限与按需建连（仅连接存在活跃订阅的服务）控制开销。
- 即使存在只读默认策略与 15 次熔断上限，若未对单条订阅实施防抖与限频，误配置的常驻触发器仍可能快速消耗模型配额。

## 验证

- AC1 — `src/main/ai/mcp/extensions/events/client.ts`、`src/main/ai/mcp/extensions/events/schemas.ts`、`src/main/ai/mcp/extensions/events/__tests__/eventsExtension.test.ts`、`src/main/ai/mcp/connections/ClientMcpConnection.ts` 与 `src/main/ai/mcp/connections/__tests__/ClientMcpConnection.events.test.ts` 实现并验证了 `events/list`、`subscriptions/listen`、`x-mcp-header` 校验、`events/stream` / `events/poll` 及仅限 webhook 事件的拒绝。
- AC2 — `src/main/ai/mcp/events/McpEventSubscriptionService.ts`、`src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts` 与 `src/main/services/__tests__/LegacyBackupManager.test.ts` 验证了 `job_schedule` 持久化、检查点重启恢复、`nextPollMs` 1,000 ms 下限、`hasMore` 排空、备份静默以及服务停用或 `serverKey` 变更时停流。
- AC3 — `src/main/ai/mcp/events/McpEventSubscriptionService.ts` 与 `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts` 验证了 `eventId` 去重、`<mcp-events-batch>` 折叠与 `truncated: true` 断层透出。
- AC4 — `src/main/ai/mcp/servers/mcpEvents.ts`、`src/main/ai/mcp/servers/__tests__/cherryMcpEventTools.test.ts` 与 `src/main/ai/agentSession/AgentSessionDeliveryService.ts` 验证了 `mcp_events_list` / `mcp_events_watch` / `mcp_events_unwatch`、人工审批门控、无人模式拒绝、会话唤醒及 `once`/`ttl` 自动退订。
- AC5 — `src/main/ai/mcp/events/McpEventSubscriptionService.ts`、`src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts`、`src/main/data/api/handlers/mcpAutomations.ts`、`src/renderer/pages/agents/components/AgentRightPane/SessionMcpConnectorsSection.tsx` 与 `src/renderer/pages/agents/components/AgentRightPane/__tests__/SessionMcpConnectorsSection.test.tsx` 验证了常驻 `persistent` 触发、`reuseSession`、`readonly_notify` 约束、会话详情控制与 Kill Switch。
- AC6 — `src/main/ai/agents/scheduledTriggerFraming.ts`、`src/main/ai/agents/__tests__/scheduledTriggerFraming.mcpEvents.test.ts` 与 `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts` 验证了 `<untrusted-mcp-event-payload>` 污点隔离、只读与 `notify` 默认策略及连续 15 次触发熔断。
- AC7 — `src/main/ai/mcp/events/internalEventRegistry.ts`、`src/main/ai/mcp/extensions/events/server.ts`、`src/main/ai/mcp/servers/cherryInternalEvents.ts` 与 `src/main/ai/mcp/servers/__tests__/cherryInternalEvents.test.ts` 验证了 `workspace.file_changed`、`terminal.exited`、`terminal.output_matched`、`knowledge.index_ready` 与 `channel.connected` 通过共享 SEP-3415 Server 扩展发布。
- AC8 — `src/renderer/pages/agents/components/AgentRightPane/SessionMcpConnectorsSection.tsx`、`src/renderer/pages/agents/components/AgentRightPane/__tests__/SessionMcpConnectorsSection.test.tsx`、`src/renderer/components/chat/messages/blocks/McpWakeupMessageCard.tsx`、`src/renderer/components/chat/messages/blocks/__tests__/McpWakeupMessageCard.test.tsx` 与 `src/renderer/i18n/locales/en-us.json` 覆盖了事件与订阅健康状态展示及多语言文案。
- AC9 — `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts`、`src/main/ai/mcp/servers/__tests__/cherryInternalEvents.test.ts` 与 `src/renderer/components/chat/messages/blocks/__tests__/McpWakeupMessageCard.test.tsx` 覆盖了内部事件订阅、合并唤醒投递及熔断器 / Kill Switch 触发。
- AC10 — `docs/dev/references/ai/mcp-skills-client.md`、`scripts/docsGovernance/verify-agent-note-format.ts` 与 `scripts/docsGovernance/verify-agent-note-transitions.ts` 覆盖了双语笔记格式、迁移校验与受影响的 MCP 文档。
