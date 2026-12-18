# Agent Note: Agent-Native MCP Tasks for external and internal servers

Status: proposed

English | [中文](2026-12-16-mcp-tasks-agent-native.zh.md)

## Problem

Cherry Studio currently treats every MCP `tools/call` as a single synchronous RPC governed by a short per-request timeout (60s default, capped at 10m under long-running mode). Long-running external operations, human-in-the-loop pauses, and multi-minute internal tools (scanned PDF OCR via `to_markdown`, slow image generation via `generate_image`, and channel QR login) block the active turn, cannot survive app restarts, and lose in-flight progress when aborted or disconnected.

Conversely, simply extending timeouts or blocking inside `callTool()` until completion wastes turn concurrency and strands the model when an operation waits for human input. Because Cherry Studio exposes MCP servers across Pi Durable (`2026-07-28`), Claude Code (`type: 'sdk'` 2025-era bridge), and AI SDK runtimes, relying only on runtime-specific client behavior would fracture task control and interactive recovery.

## Proposal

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

## Acceptance criteria

- AC1 — `ClientMcpConnection` and `McpRuntimeService` negotiate `io.modelcontextprotocol/tasks` on `2026-07-28` servers via SDK `2.5.0` `extensions`, accept `resultType: "task"` on `tools/call`, and leave legacy/non-advertising servers on ordinary synchronous calls. (verification: unit)
- AC2 — Active tasks are persisted as `job` rows (`type = 'mcp.task'`, `recovery = 'external'`) with `mcp-task:${serverId}:${serverKey}:${remoteTaskId}` idempotency isolation and `CacheService` live `statusMessage` progress, resume tracking across service restarts while within `ttlMs`, enforce a `1,000 ms` polling floor, and reject handles whose `serverKey` changed. (verification: unit)
- AC3 — Agent tool calls complete inline within the `15s` fast-path window and detach into a structured Task handle afterward, waking the originating `AgentSession` via `AgentSessionDeliveryService` when settled while Assistant chat transparently awaits with progress and `tasks/cancel` on abort. (verification: unit)
- AC4 — `mcp_task_list`, `mcp_task_status`, and `mcp_task_cancel` in `cherry-tools` restrict access to the caller's `sessionId` and operate identically across Pi Durable, Claude Code, and AI SDK runtimes. (verification: unit)
- AC5 — Detached `input_required` tasks auto-fulfill `roots/list` and `sampling/createMessage` where authorized, and route `elicitation/create` to desktop UI cards (verified by `toolName` and `question_digest`) and optional channel alerts before resuming via `tasks/update`. (verification: unit | renderer)
- AC6 — `ModernMcpProxy` awaits task execution to a standard result for downstream gateway clients that do not declare `io.modelcontextprotocol/tasks`. (verification: unit)
- AC7 — Built-in `to_markdown` (scanned PDF OCR), `generate_image`, and channel QR login expose `2026-07-28` task execution through the shared server Tasks extension without regressing fast-path text `to_markdown`. (verification: unit)
- AC8 — Renderer task UI displays asynchronous task status, live `statusMessage`, `input_required` prompts, and cancel controls using `i18next` keys across locales. (verification: renderer | Electron)
- AC9 — End-to-end Electron verification exercises an agent detaching a slow task, handling `input_required` resumption, cancelling a task, and surviving a mid-task restart with a real `2026-07-28` MCP fixture. (verification: Electron)
- AC10 — Bilingual Spec/implemented notes and affected MCP/data architecture docs pass repository documentation gates. (verification: docs gate)

## Risks

- SDK `2.5.0` `extensions` APIs are marked `@experimental` upstream and may shift before `2.6.0`; isolating protocol wiring inside `src/main/ai/mcp/extensions/tasks/` bounds future migration cost.
- `AgentSessionDeliveryService` wakeup messages alter turn history; if a server never honors `tasks/cancel` or omits `ttlMs`, local retention must still expire stale records deterministically.
- `elicitation/create` delivered asynchronously over IM channels introduces a cross-surface spoofing risk if `toolName` and `question_digest` checks are bypassed.
