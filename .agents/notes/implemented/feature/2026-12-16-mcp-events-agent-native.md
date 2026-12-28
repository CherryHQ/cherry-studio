# Agent Note: Agent-Native MCP Events for external subscriptions and internal signals

Status: implemented

English | [中文](2026-12-16-mcp-events-agent-native.zh.md)

## Problem

Cherry Studio agents can schedule time-based jobs (`SchedulerService` / `JobManager` / `cron`) and watch MCP resources passively during a session, yet they cannot discover, subscribe to, and react to asynchronous domain events emitted by external MCP servers or internal subsystems without polling loops or manual human re-prompting.

Adding a static Zapier-style webhook form alone misses the agent-native workflow where an agent inspects event schemas on demand, sets a scoped temporary watch that wakes its active session until a goal finishes, or establishes a durable standing trigger with prompt-injection isolation and loop protection.

## Decision

### Protocol boundary

Target the Beta [MCP Events specification](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) (`io.modelcontextprotocol/events`, SEP-3415) strictly on `2026-07-28` connections via `@modelcontextprotocol/{client,core,server}@2.5.0` `extensions`. Implement `events/list`, `events/poll`, `events/stream`, `notifications/events/{active,event,heartbeat,error,terminated,list_changed}`, `subscriptions/listen` (`eventsListChanged: true`), and top-level `x-mcp-header` validation (strict primitive types and RFC 9110 tokens).

Client-side `webhook` delivery (`events/subscribe` / `events/unsubscribe`) is explicitly deferred because desktop applications lack a public HTTPS callback URL; event types that advertise only `webhook` are marked unsupported in discovery and rejected with a clear explanation.

### Two-mode agent-native subscriptions

1. **Session-scoped ephemeral watch** (`once` | `ttl` | manual `unwatch`): Agents inspect event capabilities lazily via `cherry-tools` (`mcp_events_list`, `mcp_events_watch`, `mcp_events_unwatch`) instead of inflating the initial system prompt with every server's event schemas. Matching events wake the originating `AgentSession` via `AgentSessionDeliveryService` while preserving full working context; `once` subscriptions auto-unsubscribe upon firing.
2. **Agent-scoped standing trigger** (`persistent`): Managed on `job_schedule` (`type = 'mcp.event'`, `trigger.kind = 'external'`, `trigger.driver = 'mcp_event'`) and dispatches through `startAgentSessionRun` (fresh session per fire by default, optional `reuseSession` sticky binding via `AgentSessionService`'s constrained relation, and workspace memory persistence) while surfacing alongside session watches inside Session Details (MCP Connectors) with pause, resume, and delete controls; DataApi exposes read-only projections (`/mcp-event-subscriptions`, `/mcp-tasks`) and invalidation signals.

### Persistence and delivery engine

`McpEventSubscriptionService` (in `Phase.WhenReady`) persists subscription definitions and SEP-3415 protocol checkpoint state (`serverKey`, `cursor`, `recentEventIds`, and crash-safe `pendingBatch`) onto existing `job_schedule` rows (`type = 'mcp.event'`, `trigger.kind = 'external'`, `trigger.driver = 'mcp_event'`, using `JobScheduleService.setMetadataTx(..., { silent: true })` for high-frequency cursor/batch checkpoints with zero new SQLite tables), participates in backup/restore pause-and-drain quiescence, and records every admitted trigger fire in `job` (`type = 'mcp.event'`, `recovery = 'external'`):

- Auto-connect servers with active subscriptions on startup and wake; tear down active streams and pause subscriptions immediately when a server is disabled, removed, or reconfigured (`serverKey` change invalidates prior `cursor` state).
- Prefer `push` (`events/stream`) with `heartbeatMs` stall detection and exponential reconnect backoff; fall back to `poll` (`events/poll`) honoring server `nextPollMs` (with a 1,000 ms floor) and draining `hasMore: true` batches before sleeping.

### Context engineering and tainted-trigger safety

- **Coalescing and deduplication**: Deduplicate occurrences by `eventId` within a rolling window and coalesce rapid bursts over a configurable debounce window (default `3–10s`) into a single `<mcp-events-batch>` wakeup.
- **Gap recovery**: Surface `truncated: true` explicitly in the wakeup envelope so the agent knows upstream history was skipped and can query current state via MCP tools.
- **Tainted framing**: Extend `scheduledTriggerFraming.ts` to separate the trusted trigger envelope (server, event name, subscription goal, truncation flag) from `<untrusted-mcp-event-payload>` data blocks, instructing the agent to treat payloads as untrusted data and stop watching once its goal completes.
- **Approval and least privilege**: Creating any external subscription via `mcp_events_watch` requires interactive user approval (refused in unattended/no-approval modes). Event-triggered turns default to read-only tools plus `notify` auto-pass, gating file writes, shell execution, and external mutations behind explicit per-subscription grants or approval prompts.
- **Circuit breaker**: Pause a subscription automatically and alert the user after `15` consecutive unattended triggers without human intervention.

### Internal dogfooding

Invert event ownership through an internal `InternalEventRegistry` (`registerEvent` / `registerEventSource` + TypeScript `CherryInternalEventRegistry` declaration merging, mirroring `JobRegistry`) backing the shared `2026-07-28` `EventsServerExtension` mounted directly on `cherry-tools` (symmetrically alongside `TasksServerExtension`, avoiding an event-only builtin MCP switch):

1. `workspace.file_changed` registered by `FileObservationService` as a demand-driven `registerEventSource` (supports optional `{ path, recursive }` watcher activation per subscription and automatic `Disposable` teardown).
2. `terminal.exited` (push publisher) and `terminal.output_matched` (demand-driven regex matcher over live terminal output with optional `resourceId` / `conversationId` filters) registered by `TerminalService`.
3. `knowledge.index_ready` and `channel.connected` registered by `KnowledgeService` and `ChannelManager`.

## Alternatives considered

- Wait for an official `@modelcontextprotocol/ext-events` npm package or PR `#3209` release before starting: blocks both client support and internal event dogfooding indefinitely while SEP-3415 wire schemas are already published and SDK `2.5.0` `extensions` provides the required hooks.
- Inject all `events/list` descriptors into the system prompt at session start: bloats context tokens even when the session never watches external events; lazy discovery via `mcp_events_list` mirrors the MCP Skills proposal.
- Run every event-triggered turn with full agent permissions: exposes desktop workspaces to prompt injection from untrusted email/issue/chat payloads.

## Consequences

- `io.modelcontextprotocol/events` is currently Beta (`schema/beta/schema.ts`) and upstream PR `#3209` is unmerged; isolating wire codecs in `src/main/ai/mcp/extensions/events/` prevents Beta wire adjustments from leaking into persistence or agent tools.
- Maintaining long-lived `events/stream` connections for background triggers increases idle connection count and power usage on laptops; `heartbeatMs` watchdogs, backoff caps, and selective auto-connect (only for servers with active subscriptions) are required.
- Even with read-only defaults and 15-turn circuit breakers, misconfigured standing triggers can consume model quota rapidly if debounce and rate limits are not enforced per subscription.

## Verification

- AC1 — `src/main/ai/mcp/extensions/events/client.ts`, `src/main/ai/mcp/extensions/events/schemas.ts`, `src/main/ai/mcp/extensions/events/__tests__/eventsExtension.test.ts`, `src/main/ai/mcp/connections/ClientMcpConnection.ts`, and `src/main/ai/mcp/connections/__tests__/ClientMcpConnection.events.test.ts` implement and test `events/list`, `subscriptions/listen`, `x-mcp-header` validation, `events/stream` / `events/poll`, and webhook-only rejection.
- AC2 — `src/main/ai/mcp/events/McpEventSubscriptionService.ts`, `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts`, and `src/main/services/__tests__/LegacyBackupManager.test.ts` verify `job_schedule` persistence, checkpoint recovery, `nextPollMs` 1,000 ms floor, `hasMore` draining, backup pause/drain, and teardown on server disable or `serverKey` change.
- AC3 — `src/main/ai/mcp/events/McpEventSubscriptionService.ts` and `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts` verify `eventId` deduplication, `<mcp-events-batch>` burst coalescing, and `truncated: true` gap surfacing.
- AC4 — `src/main/ai/mcp/servers/mcpEvents.ts`, `src/main/ai/mcp/servers/__tests__/cherryMcpEventTools.test.ts`, and `src/main/ai/agentSession/AgentSessionDeliveryService.ts` verify `mcp_events_list` / `mcp_events_watch` / `mcp_events_unwatch`, interactive approval gating, unattended rejection, session wakeup, and `once`/`ttl` auto-unsubscription.
- AC5 — `src/main/ai/mcp/events/McpEventSubscriptionService.ts`, `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts`, `src/main/data/api/handlers/mcpAutomations.ts`, `src/renderer/pages/agents/components/AgentRightPane/SessionMcpConnectorsSection.tsx`, and `src/renderer/pages/agents/components/AgentRightPane/__tests__/SessionMcpConnectorsSection.test.tsx` verify standing `persistent` triggers, `reuseSession`, `readonly_notify` enforcement, Session Details controls, and Kill Switch stop.
- AC6 — `src/main/ai/agents/scheduledTriggerFraming.ts`, `src/main/ai/agents/__tests__/scheduledTriggerFraming.mcpEvents.test.ts`, and `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts` verify `<untrusted-mcp-event-payload>` framing, read-only + `notify` defaults, and the 15-trigger circuit breaker.
- AC7 — `src/main/ai/mcp/events/internalEventRegistry.ts`, `src/main/ai/mcp/extensions/events/server.ts`, `src/main/ai/mcp/servers/cherryInternalEvents.ts`, and `src/main/ai/mcp/servers/__tests__/cherryInternalEvents.test.ts` verify `workspace.file_changed`, `terminal.exited`, `terminal.output_matched`, `knowledge.index_ready`, and `channel.connected` over the shared SEP-3415 server extension.
- AC8 — `src/renderer/pages/agents/components/AgentRightPane/SessionMcpConnectorsSection.tsx`, `src/renderer/pages/agents/components/AgentRightPane/__tests__/SessionMcpConnectorsSection.test.tsx`, `src/renderer/components/chat/messages/blocks/McpWakeupMessageCard.tsx`, `src/renderer/components/chat/messages/blocks/__tests__/McpWakeupMessageCard.test.tsx`, and `src/renderer/i18n/locales/en-us.json` cover event/subscription UI status states and localized copy.
- AC9 — `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts`, `src/main/ai/mcp/servers/__tests__/cherryInternalEvents.test.ts`, and `src/renderer/components/chat/messages/blocks/__tests__/McpWakeupMessageCard.test.tsx` exercise internal event subscription, coalesced wakeup delivery, and circuit-breaker / Kill Switch handling.
- AC10 — `docs/dev/references/ai/mcp-skills-client.md`, `scripts/docsGovernance/verify-agent-note-format.ts`, and `scripts/docsGovernance/verify-agent-note-transitions.ts` cover bilingual note format, transition validation, and affected MCP documentation.
