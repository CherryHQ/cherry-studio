# Agent Note: Agent-Native MCP Tasks for external and internal servers

Status: implemented

English | [中文](2026-12-16-mcp-tasks-agent-native.zh.md)

## Problem

Cherry Studio currently treats every MCP `tools/call` as a single synchronous RPC governed by a short per-request timeout (60s default, capped at 10m under long-running mode). Long-running external operations, human-in-the-loop pauses, and multi-minute internal tools (scanned PDF OCR via `to_markdown`, slow image generation via `generate_image`, and channel QR login) block the active turn, cannot survive app restarts, and lose in-flight progress when aborted or disconnected.

Conversely, simply extending timeouts or blocking inside `callTool()` until completion wastes turn concurrency and strands the model when an operation waits for human input. Because Cherry Studio exposes MCP servers across Pi Durable (`2026-07-28`), Claude Code (`type: 'sdk'` 2025-era bridge), and AI SDK runtimes, relying only on runtime-specific client behavior would fracture task control and interactive recovery.

## Decision

### Protocol boundary

Target the stable [MCP Tasks specification](https://modelcontextprotocol.github.io/ext-tasks/specification/2026-07-28/tasks.html) (`io.modelcontextprotocol/tasks`, SEP-2663) on protocol revision `2026-07-28` using the `@modelcontextprotocol/client`, `@modelcontextprotocol/core`, and `@modelcontextprotocol/server` `2.5.0` `extensions` APIs (`ClientExtension`, `ServerExtension`, `ctx.acceptResultType('tools/call', 'task')`, and explicit-schema `request()`). Explicitly drop `2025-11-25` tasks (`tasks/result` / `tasks/list`); legacy and non-advertising servers retain synchronous behavior without extension calls.

Support `resultType: "task"` (`CreateTaskResult`), `tasks/get`, `tasks/update`, `tasks/cancel`, and `notifications/tasks` over `subscriptions/listen` (`taskIds`), polling at the server-suggested `pollIntervalMs` (enforcing a 1,000 ms floor) when push status notifications are unavailable or unacknowledged, and honoring `ttlMs` retention bounds.

### Runtime ownership, persistence, and fast/slow auto-detach

Main process (`McpRuntimeService`, `McpTaskService`, `ClientMcpConnection`, and `JobService` / `CacheService` over the existing SQLite `job` table with `type = 'mcp.task'`, `recovery = 'external'`, and synchronous `withWriteTx`) owns task lifecycle, polling, cancellation, and restart recovery:

- Bind every `mcp.task` `job` row via `idempotencyKey = mcp-task:${serverId}:${serverKey}:${remoteTaskId}` (enforced by `job_idempotency_key_partial_uq`) plus structured `input` (`serverId`, `serverName`, `serverKey`, `remoteTaskId`, `toolName`, `agentId`, `sessionId`, `topicId`, `ttlMs`), `metadata` (`taskStatus`, `pollIntervalMs`, `expiresAt`, `pendingInputRequests`, `questionDigest`, `detached`, `cancelRequestedAt`, `pendingWakeStatus`, `wakeSentAt`, `lastWokeStatus`), and terminal `output`/`error`. Live `statusMessage` progress is published via `CacheService` (`jobs.progress.${taskId}`) to avoid repetitive SQLite writes during steady polling. Changing server configuration (`serverKey`) invalidates old task handles so remote IDs are never replayed against a reconfigured endpoint.
- On app startup/recovery, resume non-terminal tasks whose `ttlMs` has not elapsed and route their completion or pending input to the owning session.
- **Fast/slow auto-detach**: Agent sessions await an initiated task for a bounded fast-path window (default `15s`). If the task completes within the window, return the final `CallToolResult` directly; otherwise detach and return a structured Task handle (`taskId`, `status`, `statusMessage`, `ttlMs`) so the agent can run concurrent work or end its turn. Assistant chat retains transparent waiting with live `statusMessage` progress and issues `tasks/cancel` when the user aborts.
- **Session wakeup**: When a detached task reaches a terminal state (`completed`, `failed`, `cancelled`) or enters `input_required`, enqueue a trusted system delivery to the originating `AgentSession` via `AgentSessionDeliveryService` (`kick(sessionId)`), reusing idle-turn queuing and crash recovery.

### Cross-runtime agent control

Because Claude Code's `type: 'sdk'` bridge uses a 2025-era transport while Pi Durable pins `2026-07-28`, expose session-scoped `mcp_task_list`, `mcp_task_status`, and `mcp_task_cancel` tools on `cherry-tools` (fail-closed to the caller's `sessionId`). Pi Durable, Claude Code, and AI SDK agents therefore observe identical task handles, status snapshots, and cancellation primitives.

### Graded `input_required` routing and gateway compatibility

Decouple `McpInteractionContext` from single-request `AsyncLocalStorage` in `ClientMcpConnection` so a detached task can service `input_required` across turns and restarts:

- `roots/list`: auto-respond with the session's authorized roots via `tasks/update`.
- `sampling/createMessage`: auto-fulfill using the session's configured model and sampling policy via `tasks/update`.
- `elicitation/create` (`form` / `url`): keep the task suspended in `input_required` without a 10-minute single-RPC timeout, render an interactive desktop card bound to `toolName` and a `question_digest` check to prevent confused-deputy approvals, optionally notify bound IM channels via `AgentChannelService`, and submit user responses via `tasks/update` (or `tasks/cancel` on user decline/abort).

In `ModernMcpProxy`, transparently await tasks to completion for downstream gateway clients that do not advertise `io.modelcontextprotocol/tasks`.

### Internal dogfooding

Adopt the shared `ServerExtension` for `io.modelcontextprotocol/tasks` on Cherry Studio's internal MCP servers and upgrade three high-latency built-in workflows:

1. `to_markdown` scanned-PDF OCR pipeline (`cherryDocumentTools.ts`): fast path for text PDFs; task-backed progress and cancellation for OCR.
2. `generate_image` (`cherryBuiltinTools.ts`): task-backed asynchronous generation for slow image providers.
3. Channel QR authentication (`createAgentChannelAndWaitForQr` in `cherryAutonomyTools.ts`): return a task handle after emitting the QR code and settle to `completed` once the scan succeeds.

## Alternatives considered

- Adopt `@modelcontextprotocol/ext-tasks` (`0.2.x`) to support both `2025-11-25` and `2026-07-28` tasks: requires bypassing SDK codecs with custom `rawDispatch` and maintaining legacy task shapes that upstream Claude Code `2.1.347` and ChatGPT `2026-07-28` codecs explicitly drop. Rejected in favor of SDK `2.5.0` `extensions` + `2026-07-28` only.
- Transparently block `callTool()` until completion everywhere: fixes timeouts but keeps turns blocked, prevents parallel agent execution, and loses the agent-native handle/wakeup model.
- Rely solely on Claude Code CLI native SEP-2663 support: leaves Pi Durable, AI SDK, Assistant chat, and `type: 'sdk'` `cherry-tools` bridges without unified task persistence, graded `input_required` routing, or session delivery wakeup.

## Consequences

- SDK `2.5.0` `extensions` APIs are marked `@experimental` upstream and may shift before `2.6.0`; isolating protocol wiring inside `src/main/ai/mcp/extensions/tasks/` bounds future migration cost.
- `AgentSessionDeliveryService` wakeup messages alter turn history; if a server never honors `tasks/cancel` or omits `ttlMs`, local retention must still expire stale records deterministically.
- `elicitation/create` delivered asynchronously over IM channels introduces a cross-surface spoofing risk if `toolName` and `question_digest` checks are bypassed.

## Verification

- AC1 — `src/main/ai/mcp/extensions/tasks/client.ts`, `src/main/ai/mcp/extensions/tasks/schemas.ts`, `src/main/ai/mcp/extensions/tasks/__tests__/tasksExtension.test.ts`, `src/main/ai/mcp/connections/ClientMcpConnection.ts`, and `src/main/ai/mcp/connections/__tests__/ClientMcpConnection.tasks.test.ts` negotiate `io.modelcontextprotocol/tasks` on `2026-07-28`, accept `resultType: "task"`, and keep non-advertising servers synchronous.
- AC2 — `src/main/ai/mcp/tasks/McpTaskService.ts` and `src/main/ai/mcp/tasks/__tests__/McpTaskService.test.ts` verify `job` (`type = "mcp.task"`) persistence, `mcp-task:${serverId}:${serverKey}:${remoteTaskId}` idempotency isolation, `CacheService` progress updates, restart recovery within `ttlMs`, 1,000 ms polling floor, and `serverKey` invalidation.
- AC3 — `src/main/ai/mcp/McpRuntimeService.ts`, `src/main/ai/mcp/tasks/McpTaskService.ts`, `src/main/ai/mcp/tasks/__tests__/McpTaskService.test.ts`, and `src/main/ai/agentSession/AgentSessionDeliveryService.ts` verify the 15s fast-path inline return, slow-path task handle detachment, session delivery wakeup, and Assistant chat transparent waiting with `tasks/cancel` on abort.
- AC4 — `src/main/ai/mcp/servers/__tests__/cherryMcpTaskTools.test.ts`, `src/main/ai/mcp/createMcpBridgeServer.ts`, `src/main/ai/mcp/__tests__/createMcpBridgeServer.test.ts`, and `src/main/ai/runtime/piDurable/durableMcp.test.ts` verify session-scoped `mcp_task_list`, `mcp_task_status`, and `mcp_task_cancel` across runtimes.
- AC5 — `src/main/ai/mcp/tasks/McpTaskService.ts`, `src/main/ai/mcp/tasks/__tests__/McpTaskService.test.ts`, `src/renderer/components/mcp/McpTaskRespondDialog.tsx`, and `src/renderer/components/mcp/__tests__/McpTaskRespondDialog.test.tsx` verify automatic `roots/list` and `sampling/createMessage` fulfillment, `elicitation/create` UI cards with `toolName`/`question_digest` verification, and resumption via `tasks/update`.
- AC6 — `src/main/features/apiGateway/ModernMcpProxy.ts` and `src/main/features/apiGateway/routes/__tests__/mcp.test.ts` verify transparent task awaiting for downstream gateway clients without `io.modelcontextprotocol/tasks`.
- AC7 — `src/main/ai/mcp/extensions/tasks/server.ts`, `src/main/ai/mcp/servers/builtinTaskStore.ts`, `src/main/ai/mcp/servers/__tests__/cherryBuiltinTasks.test.ts`, `src/main/ai/mcp/servers/__tests__/cherryDocumentTools.test.ts`, `src/main/ai/mcp/servers/__tests__/cherryBuiltinTools.test.ts`, and `src/main/ai/mcp/servers/__tests__/cherryAutonomyTools.test.ts` verify `2026-07-28` task execution for scanned-PDF `to_markdown`, `generate_image`, and channel QR auth without regressing fast-path text `to_markdown`.
- AC8 — `src/renderer/components/chat/messages/tools/mcp/mcpTaskCard.ts`, `src/renderer/components/chat/messages/tools/mcp/MessageMcpTool.tsx`, `src/renderer/components/chat/messages/tools/__tests__/MessageMcpTool.test.tsx`, `src/renderer/components/mcp/McpTaskRespondDialog.tsx`, `src/renderer/components/mcp/__tests__/McpTaskRespondDialog.test.tsx`, and `src/renderer/i18n/locales/en-us.json` cover async task status, live `statusMessage`, `input_required` prompts, cancel controls, and localized copy.
- AC9 — `src/main/ai/mcp/connections/__tests__/ClientMcpConnection.tasks.test.ts`, `src/main/ai/mcp/tasks/__tests__/McpTaskService.test.ts`, and `src/renderer/components/chat/messages/blocks/__tests__/McpWakeupMessageCard.test.tsx` exercise task detachment, `input_required` resumption, cancellation, and restart recovery against `2026-07-28` protocol fixtures.
- AC10 — `docs/dev/references/ai/mcp-skills-client.md`, `scripts/docsGovernance/verify-agent-note-format.ts`, and `scripts/docsGovernance/verify-agent-note-transitions.ts` cover bilingual note format, transition validation, and affected MCP documentation.
