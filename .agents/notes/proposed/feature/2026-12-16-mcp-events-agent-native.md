# Agent Note: Agent-Native MCP Events for external subscriptions and internal signals

Status: proposed

English | [中文](2026-12-16-mcp-events-agent-native.zh.md)

## Problem

Cherry Studio agents can schedule time-based jobs (`SchedulerService` / `JobManager` / `cron`) and watch MCP resources passively during a session, yet they cannot discover, subscribe to, and react to asynchronous domain events emitted by external MCP servers or internal subsystems without polling loops or manual human re-prompting.

Adding a static Zapier-style webhook form alone misses the agent-native workflow where an agent inspects event schemas on demand, sets a scoped temporary watch that wakes its active session until a goal finishes, or establishes a durable standing trigger with prompt-injection isolation and loop protection.

## Proposal

### Protocol boundary

Target the Beta [MCP Events specification](https://github.com/modelcontextprotocol/ext-events/blob/main/specification/beta/events/events.mdx) (`io.modelcontextprotocol/events`, SEP-3415) strictly on `2026-07-28` connections via `@modelcontextprotocol/{client,core,server}@2.5.0` `extensions`. Implement `events/list`, `events/poll`, `events/stream`, `notifications/events/{active,event,heartbeat,error,terminated,list_changed}`, `subscriptions/listen` (`eventsListChanged: true`), and top-level `x-mcp-header` validation (strict primitive types and RFC 9110 tokens).

Client-side `webhook` delivery (`events/subscribe` / `events/unsubscribe`) is explicitly deferred because desktop applications lack a public HTTPS callback URL; event types that advertise only `webhook` are marked unsupported in discovery and rejected with a clear explanation.

### Two-mode agent-native subscriptions

1. **Session-scoped ephemeral watch** (`once` | `ttl` | manual `unwatch`): Agents inspect event capabilities lazily via `cherry-tools` (`mcp_events_list`, `mcp_events_watch`, `mcp_events_unwatch`) instead of inflating the initial system prompt with every server's event schemas. Matching events wake the originating `AgentSession` via `AgentSessionDeliveryService` while preserving full working context; `once` subscriptions auto-unsubscribe upon firing.
2. **Agent-scoped standing trigger** (`persistent`): Integrates with `AgentJobsService` and `runAgentTask` (fresh session per fire by default, optional `reuseSession` sticky binding, and workspace memory persistence) and surfaces alongside Cron/Heartbeat schedules in the Scheduled Tasks / Automations UI with a global and per-subscription Kill Switch.

### Persistence and delivery engine

`McpEventSubscriptionService` (in `Phase.WhenReady`) persists subscription definitions onto existing `job_schedule` rows (`type = 'mcp.event'`, `trigger.kind = 'mcp_event'`, `recovery = 'external'`), records every admitted trigger fire in `job` (`type = 'mcp.event'`), and keeps only high-frequency SEP-3415 protocol checkpoint state (`cursor`, `recentEventIds`, `pendingBatch`) in a 1:1 satellite table `mcp_event_cursor` (`scheduleId` PK/FK → `job_schedule.id ON DELETE CASCADE`; nullable `serverId` FK → `mcp_server.id ON DELETE CASCADE` for external servers, `NULL` for internal host events):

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

## Acceptance criteria

- AC1 — `ClientMcpConnection`, `McpCatalogService`, and `McpRuntimeService` support `events/list`, `subscriptions/listen` (`eventsListChanged`), `x-mcp-header` validation, and `events/stream` / `events/poll` on `2026-07-28` servers while surfacing `webhook`-only event types as unsupported. (verification: unit)
- AC2 — `McpEventSubscriptionService` persists subscriptions onto `job_schedule` (`type = 'mcp.event'`), records admitted fires in `job`, and tracks `serverKey`, `cursor`, `recentEventIds`, and crash-safe `pendingBatch` in `mcp_event_cursor` (`ON DELETE CASCADE` from `job_schedule.id` and `mcp_server.id`), recovers active streams across restarts, honors `nextPollMs` (1,000 ms floor) and `hasMore` draining, and stops cleanly on server disable or `serverKey` change. (verification: unit)
- AC3 — Coalescing and gap handling merge rapid bursts into `<mcp-events-batch>`, suppress duplicate `eventId` entries, and surface `truncated: true` explicitly to the awakened turn. (verification: unit)
- AC4 — `mcp_events_list`, `mcp_events_watch`, and `mcp_events_unwatch` in `cherry-tools` require interactive approval for watch creation, reject unattended dynamic subscriptions, wake the originating `AgentSession` via `AgentSessionDeliveryService`, and auto-unsubscribe `once` / expired `ttl` watches. (verification: unit)
- AC5 — Standing `persistent` event triggers execute through `runAgentTask` with fresh-session default and optional `reuseSession`, and integrate into the Scheduled Tasks / Automations UI with pause and Kill Switch controls. (verification: unit | renderer)
- AC6 — Event-triggered turns isolate `<untrusted-mcp-event-payload>` via `scheduledTriggerFraming.ts`, enforce read-only + `notify` defaults unless explicitly elevated, and trip the circuit breaker after `15` consecutive unattended triggers. (verification: unit)
- AC7 — Internal `workspace.file_changed`, `terminal.exited` / `terminal.output_matched`, `knowledge.index_ready`, and `channel.connected` events emit through the shared SEP-3415 Server extension. (verification: unit)
- AC8 — Renderer Automations and MCP Server catalog UIs display event descriptors, subscription health (`active` / `paused` / `circuit_open` / `error`), and localized `i18next` copy across locales. (verification: renderer | Electron)
- AC9 — End-to-end Electron verification covers an agent setting a watch on internal `workspace.file_changed` or a `2026-07-28` fixture server, receiving coalesced wakeup delivery, and triggering the circuit breaker / Kill Switch. (verification: Electron)
- AC10 — Bilingual Spec/implemented notes and affected MCP/scheduler/security docs pass repository documentation gates. (verification: docs gate)

## Risks

- `io.modelcontextprotocol/events` is currently Beta (`schema/beta/schema.ts`) and upstream PR `#3209` is unmerged; isolating wire codecs in `src/main/ai/mcp/extensions/events/` prevents Beta wire adjustments from leaking into persistence or agent tools.
- Maintaining long-lived `events/stream` connections for background triggers increases idle connection count and power usage on laptops; `heartbeatMs` watchdogs, backoff caps, and selective auto-connect (only for servers with active subscriptions) are required.
- Even with read-only defaults and 15-turn circuit breakers, misconfigured standing triggers can consume model quota rapidly if debounce and rate limits are not enforced per subscription.
