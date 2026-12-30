# Agent Note: Personal Assistant L3 IM Bridge, Playbook Rule Proposals, and MCP Event Wakeup

Status: proposed

English | [中文](2026-12-28-pa-sota-l3-channels-playbook-events.zh.md)

## Problem

After L1 (`#29973`) and L2 (`#30608`) stabilized desktop Personal Assistant (PA) orchestration, three high-leverage capabilities remained outside the loop:

1. **Remote IM access & approvals**: Cherry Studio already ships eight IM adapters (`ChannelManager` / `ChannelMessageHandler`), but ordinary channel routing creates isolated per-chat sessions, rejects messages when busy (`requireIdle`), streams raw assistant text (internal in PA), and cannot surface or resolve background worker tool approvals and questions.
2. **Structured project rule learning**: High-signal user corrections (`steer_work` and declined worker approvals with reasons) were discarded after the turn instead of offering a reviewable way to promote recurring constraints into `assistant_project.instructions`.
3. **External event-driven wakeup**: `McpEventSubscriptionService` already debounces, deduplicates, and circuit-breaks MCP events, but targeting a bound PA coordinator either spawned a disconnected ordinary session or was rejected by `createTrustedTurn`'s `wakeupKind` guard, bypassing PA's P2 scheduler priority and public `notice` Briefing outlet.

## Proposal

Extend PA cleanly in three additive layers stacked on `feat/pa-sota-l2` without breaking existing ordinary channel or MCP event behavior:

1. **`PaChannelBridge` bidirectional IM bridge**:
   - Expose `<AgentChannels>` inside a `Channels` tab in `SharedAssistantSettings` bound to Global PA's `agentId`.
   - Intercept Global PA channel traffic in `ChannelMessageHandler` and route inbound text + attachments (via Main-trusted channel uploads) through `CoordinatorService.submit` into Global PA's fixed `mainSessionId`, mapping `/new` to `/clear` so context rotates without changing `mainSessionId`.
   - Enforce an explicit owner chat allowlist (`allowed_chat_ids` / `allowed_channel_ids`, plus optional `allowed_user_ids`), rejecting any chat that is not explicitly allowlisted with a `/whoami` hint so unsolicited private or group chats can never inject prompts.
   - Maintain an idempotent Main-side outbound publication cursor driven by `onPaOutput` / `onTurnTerminal` / `onCoordinatorApprovalsChanged` (working even when zero Electron windows are open) to push new `answer`, `progress`, `notice`, file artifacts, and numbered `[Approval #n]` / `[Question #n]` cards, resolved remotely via `/approvals`, `/ok`, `/deny`, and `/answer`.
2. **Project Playbook rule proposals (`Propose, Never Auto-Mutate`)**:
   - Add nullable JSON column `rule_proposals` on `assistant_project` (`0069_pa_project_rule_proposals.sql`), capturing deduplicated candidate rules (max 10) from `steer_work` corrections and declined worker approvals with user feedback (`>= 4` chars).
   - Expose `POST /pa/projects/:workspaceId/proposals/:proposalId` (`accept` | `dismiss`) and inline review controls in `WorkspaceProjectSettings`; only explicit user acceptance appends the rule to `instructions` and advances `revision`.
3. **External MCP Events → PA scheduler wakeup**:
   - Route `McpEventSubscriptionService.runFlushBatch` for bound coordinator agents into `admitPaMcpEventBatch` (`paEventWake.ts`), deferring as `'busy'` whenever P0 user input or P1 work has priority so batches coalesce cleanly under load while keeping `MCP_EVENTS_CIRCUIT_BREAKER_LIMIT = 15`.
   - Authorize verified coordinator `wakeupKind: 'mcp-events'` turns in `paAccess.createTrustedTurn` and `AssistantPublicationService` to remain silent or emit `send_to_user({ kind: 'notice' })` Briefings, and expose `mcp_events` (`catalog`, `list`, `subscribe`, `unsubscribe`) in `createCoordinatorTools`.

## Alternatives considered

- **Reusing `ChannelAdapterListener` on PA turns**: Rejected because PA's raw assistant text is internal and asynchronous worker completions / scheduled notices arrive on later headless turns with no live inbound IM listener.
- **Auto-appending corrections straight into `assistant_project.instructions`**: Rejected because unreviewed automatic writes cause prompt bloat and semantic drift; explicit user acceptance keeps project rules clean and auditable.
- **Subscribing `PaChannelBridge` to `dataApiDataChange`**: Rejected because `dataApiDataChange` is strictly fenced for renderer window convergence and drops signals when zero windows are open.

## Acceptance criteria

- AC1 — Inbound IM messages and attachments for Global PA route into the fixed `mainSessionId` via `CoordinatorService.submit`, enforce the 1:1 owner chat allowlist, and map `/new` to `/clear` without creating an ordinary session (verification: unit)
- AC2 — `PaChannelBridge` pushes new PA `answer`, `progress`, `notice`, and file artifacts to connected Global PA IM chats idempotently without replaying pre-boot history and without requiring an open renderer window (verification: unit)
- AC3 — Pending PA tool approvals and worker questions push numbered prompts to connected Global PA IM chats and settle via `/approvals`, `/ok`, `/deny`, and `/answer` on `ToolApprovalRegistry` (verification: unit)
- AC4 — `SharedAssistantSettings` renders a `Channels` tab hosting `<AgentChannels>` bound to Global PA's `agentId` (verification: renderer)
- AC5 — Project `steer_work` corrections and declined worker approvals with user reasons record deduplicated `ruleProposals` on `assistant_project`, which can be accepted (appending to `instructions` and bumping `revision`) or dismissed via DataApi and `WorkspaceProjectSettings` (verification: unit, renderer)
- AC6 — `McpEventSubscriptionService` routes bound PA coordinator subscriptions through `admitPaMcpEventBatch` with P2 deferral behind P0/P1 work, verified `mcp-events` turns can publish `kind: 'notice'` Briefings, and `mcp_events` lets PA manage its subscriptions (verification: unit)

## Risks

- Text-based `/ok` / `/deny` / `/answer` commands rely on the current numbered pending list; concurrent approvals resolved on Desktop while the user types `/ok 1` are guarded by `approvalId` snapshot mapping per chat so stale indices never approve a newly arrived tool call.
- Enabling IM access to Global PA expands the input surface; requiring an explicit `allowed_chat_ids` / `allowed_channel_ids` allowlist before accepting any message prevents accidental group-chat or stranger prompt injection.
- Event-driven wakeup turns share PA's coordinator session; enforcing P2 deferral and `McpEventSubscriptionService`'s 15-turn consecutive auto-fire circuit breaker prevents runaway event loops from starving interactive user turns.
