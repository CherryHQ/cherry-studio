# Agent Note: Manage remote Agent session lifecycle and organization

Status: implemented

English | [中文](2026-12-28-remote-session-management.zh.md)

## Problem

Remote Access only exposed `agent.sessions.list`, `agent.sessions.get`, and `agent.sessions.create`. Paired clients could not rename, pin, mark completed, soft-delete, restore, switch Workspace on an empty Session, or filter conversations by search text and trash state. Session summaries also omitted `pinned`, `completedAt`, `linkedSource`, `lastActivityAt`, and `deletedAt`, forcing mobile clients to diverge from desktop session organization.

## Bounded context and domain model

Remote session management spans four cooperating bounded contexts:

- **Remote Protocol & Transport (`@cherrystudio/remote-protocol/agent`)**: Wire contract for additive `AgentSession` summary projections (`pinned`, `completedAt`, `linkedSource`, `lastActivityAt`, `deletedAt`), direct idempotent session-organization RPCs (`agent.sessions.update`, `agent.sessions.setWorkspace`), durable `commandId`-backed lifecycle commands (`agent.sessions.delete`, `agent.sessions.restore`), and `agent.sessions.list` search/trash filters. No new `connection.hello` capability flag is introduced; clients negotiate via additive field presence and JSON-RPC `METHOD_NOT_FOUND`.
- **Session Persistence & Transcript History (`AgentSessionService`, `AgentSessionMessageService`, `PinService`, `AgentTaskConversationService`)**: SQLite aggregates for conversations, transcript messages (with a per-session virtual `root` row), polymorphic pins, and task-to-conversation links (`isBound` / `hasDelivered`). Distinguishes two independent revision clocks:
  - `idleRevision` (`agent_session.updatedAt`) guards `agent.messages.send` optimistic concurrency across session-level mutations.
  - `historyRevision` (`max(agent_session_message.updatedAt)` clamped against `agent_session.createdAt`, monotonically advanced on the virtual `root` row for structural deletions/truncations/branch switches) versions immutable durable transcript snapshots for `agent.messages.list` and `history.committed`.
- **Agent Lifecycle Coordination (`AgentLifecycleService`, `AgentService`)**: Serializes per-session and per-agent locks, runtime/terminal quiescing, Recycle Bin soft-delete/restore, workspace switching admission, and write-quiesce pauses (`AgentLifecyclePausedError`).
- **Remote Live Projection (`RemoteAgentHub`, `AgentSubscriptions`, `sessionSyncBridge`, `agentQueries`)**: Projects read models in batches (pins + transcript history revisions in two batch queries, zero N+1), streams `session.updated` without bumping `historyRevision`, and evicts journals with `RESET_REQUIRED` on deletion or orphaning.

## Ownership and boundaries

| Owner | Writes / Enforces | Consumers |
| --- | --- | --- |
| `@cherrystudio/remote-protocol/agent` (`sessionManagement.ts`, `resources.ts`, `methods.ts`) | Wire schemas, strict input validation (`title` <= 255, `search` <= 256), loose additive `sessionSchema`, `CommandReceipt` contracts | Desktop Remote Access handlers, mobile/remote clients |
| `AgentSessionService` | Atomic metadata writes (`updateMetadata` preserving `updatedAt` and `completedAt`), `listByCursor` (`search`, `inTrash`, SQL-level `requireAgent`), `setWorkspace`, `restore(..., { requireActiveAgent })`, post-commit `onSessionUpdated` / `onSessionsDeleted` | Desktop UI, `AgentLifecycleService`, `sessionSyncBridge`, `agentQueries` |
| `AgentSessionMessageService` & `agentSessionMessageTree` | Durable transcript messages, per-session `root` timestamp initialization and monotonic structural advancement (`touchAgentSessionHistoryRevisionTx`), batch `getHistoryRevisionTimestamps` | `agentQueries`, `agentJournal`, `AgentSessionMessageBackend` |
| `PinService` | Transactional `pinTx` / `unpinByEntityTx`, batch `getPinnedEntityIds`, post-commit `onPinChanged` | `AgentSessionService`, `agentQueries`, `sessionSyncBridge` |
| `AgentLifecycleService` & `AgentService` | Busy-session guards (`AgentSessionArchiveBusyError`), write-pause guards (`AgentLifecyclePausedError`), `archiveConversation`, `restoreConversation`, `setSessionWorkspace`, orphan/delete notification coverage | Desktop UI, `agentSessionManagementHandlers` |
| `AgentJobsService` & `McpEventSubscriptionService` | `agent_task_conversation` bind/unbind/delete transactions and post-commit `agentSessionService.notifySessionUpdated(sessionId, false)` | `sessionSyncBridge`, remote subscribers |
| `agentSessionManagementHandlers` & `sessionSyncBridge` | Agent grant enforcement, error mapping to remote failure reasons, durable `commandId` receipts, journal publish/evict wiring | `RemoteConnection` JSON-RPC dispatcher |

## Invariants

1. **Transcript revision isolation**: Non-transcript metadata writes (`agent.sessions.update`, `agent.sessions.setWorkspace`, Desktop rename via `AgentSessionService.update`, `TopicNamingService` auto-rename, pin/unpin, `linkedSource` transitions, description, reorder, and `AiUsageRecordService.refreshMessageProjection` stats backfills) never advance `historyRevision` or drift `agent_session_message.updatedAt` past `agent_session.updatedAt`. `session.updated`, `agent.sessions.get`, `agent.sessions.list`, checkpoints, and `agent.messages.list` read the same transcript-derived `historyRevision`, so history paging succeeds with the exact `historyRevision` advertised before and after metadata updates, while structural transcript mutations (`saveMessage`, `replaceMessageParts`, `applyToolApprovalDecision`, `deleteMessage`, `truncate`, `selectBranch`) monotonically advance `historyRevision` and expire stale revisions with `REVISION_EXPIRED`.
2. **Atomic, idempotent metadata updates**: `agent.sessions.update` executes rename (`isNameManuallyEdited = true`), pin/unpin, and completion inside one synchronous SQLite write transaction, suppressing no-op writes and preserving existing `completedAt` on repeated `completed: true` calls.
3. **Recycle-Bin-only remote deletion & live-agent restore boundary**: Remote `agent.sessions.delete` performs soft-delete only (permanent purge stays Desktop-only), returns the exact committed `deletedAt` timestamp, rejects busy sessions with `CONFLICT`, and evicts active remote journals/subscriptions with `RESET_REQUIRED`. Remote `agent.sessions.restore` validates live, non-trashed Agent ownership atomically inside `restore`'s write transaction (closing the async workspace-restore TOCTOU window) and rejects active, missing, background, orphan, or archived-Agent sessions with `NOT_FOUND`.
4. **Empty-session workspace anti-spoofing**: `agent.sessions.setWorkspace` requires explicit `workspaceSelectionSchema` (`system` or `registered`), rejects non-empty sessions with `CONFLICT`, rejects unknown or system-as-registered workspace IDs with `NOT_FOUND`, and rejects paused lifecycle writes with `TARGET_UNAVAILABLE`.
5. **Orphan exclusion & pagination integrity**: `agent.sessions.list` excludes orphan (`agentId IS NULL`) and background sessions in SQL so pages never shorten spuriously, escapes SQL `LIKE` wildcards (`%`, `_`, `\`), excludes `notInArray(pin)` only for active lists so trashed sessions with stale pin rows remain discoverable with `pinned: false`, and returns an empty page for `inTrash: true` + `taskId`.
6. **Complete eviction & live-sync coverage**: Soft-delete, permanent delete, workspace cascade, retention purge, and permanent Agent deletion that orphans retained conversations all emit post-commit `onSessionsDeleted` to evict active remote subscriptions. Every `agent_task_conversation` mutation (task create/update/bind/delete and MCP standing event subscription delete/rebind/invalid-session recovery) emits post-commit `notifySessionUpdated(sessionId, false)` so `linkedSource` stays live.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Active["Active Conversation"] -->|"agent.sessions.update"| Active
  Active -->|"agent.sessions.setWorkspace (empty)"| Active
  Active -->|"agent.sessions.delete (idle)"| Trashed["Recycle Bin (deletedAt set)"]
  Active -->|"agent.sessions.delete (busy)"| Conflict["Rejected receipt: CONFLICT"]
  Active -->|"Lifecycle paused"| Unavailable["TARGET_UNAVAILABLE"]
  Trashed -->|"onSessionsDeleted"| Evict["Evict journal + RESET_REQUIRED"]
  Trashed -->|"agent.sessions.subscribe"| NotFound["NOT_FOUND"]
  Trashed -->|"agent.sessions.restore (live Agent)"| Restored["Active Conversation"]
  Restored -->|"agent.sessions.subscribe"| FreshEpoch["Fresh streamEpoch checkpoint"]
  Trashed -->|"agent.sessions.restore (archived/deleted Agent)"| NotFound
```

- **Command idempotency**: `agent.sessions.delete` and `agent.sessions.restore` record durable receipts keyed by `(deviceId, grantId, commandId)`. Identical retries replay the stored receipt; mismatched `sessionId` returns `IDEMPOTENCY_CONFLICT`.
- **Write quiescence & shutdown**: When `AgentLifecycleService` ingress is paused or shutting down (e.g. backup/restore), `AgentLifecyclePausedError` maps cleanly to `TARGET_UNAVAILABLE` (direct error for `setWorkspace`; rejected receipt for `delete` / `restore`).
- **Subscription recovery**: Deleting a session or permanently deleting its owning Agent (orphaning retained sessions) disposes the journal and delivers `agent.subscriptions.resetRequired` (`RESET_REQUIRED`), deferring delivery across `TOKEN_EXPIRED` grace windows via `pendingResets`. Once restored, subscribing starts a fresh `streamEpoch`.

## Falsifiable assumptions and revisit conditions

- **Assumption 1 — `agent_session_message.updatedAt` (including the virtual `root` row) captures every durable transcript change without needing a new `agent_session` column**: Falsified if a future transcript mutation writes without updating any `agent_session_message` row or calling `touchAgentSessionHistoryRevisionTx`, or if SQLite `MAX(updated_at)` per-session scans show measurable latency on sessions with tens of thousands of messages; revisit by adding a persisted `history_updated_at` column via Drizzle migration or a `(session_id, updated_at)` index.
- **Assumption 2 — `connection.hello` capability negotiation is unnecessary for additive session management**: Falsified if clients must branch UI visibility before issuing any session RPC and cannot infer support from additive `sessionSchema` fields plus `METHOD_NOT_FOUND`; revisit only under a versioned protocol bump.
- **Assumption 3 — On-demand LLM `autoRename` and permanent trash purge stay out of v1**: Falsified if remote clients require manual re-triggering of LLM naming or remote permanent deletion; revisit as separate scoped protocol additions with explicit preconditions and confirmation UX.

## Alternatives considered

- **Coupling `historyRevision` to `agent_session.updatedAt` and preserving `updatedAt` in more writers**: Rejected because `updatedAt` backs `idleRevision` (`agent.messages.send` optimistic concurrency) and Desktop ordering semantics; preserving it everywhere would break `idleRevision` conflict detection on workspace/description/reorder/Desktop-rename writes, while masking it only in `agentJournal` caused `agent.messages.list` to fail with `REVISION_EXPIRED`.
- **Adding a `history_updated_at` column via SQLite migration**: Rejected for this slice because every session already owns a unique `role = 'root'` message row indexed by `agent_session_message_root_uniq`; deriving `historyRevision` from `max(agent_session_message.updated_at)` avoids migration conflicts while supporting pre-existing databases immediately.
- **Adding a flat per-feature `connection.hello` flag**: Rejected to prevent `connection.hello` flag sprawl (per [2026-11-12-remote-task-api.md](2026-11-12-remote-task-api.md)); additive `sessionSchema` fields and `METHOD_NOT_FOUND` suffice.
- **Wrapping `agent.sessions.update` and `agent.sessions.setWorkspace` in `commandId` receipts**: Rejected because both operations are state-convergent and should not consume per-device command receipt budgets.
- **Exposing permanent purge or on-demand LLM `autoRename` over Remote Access in v1**: Rejected/deferred per amended Issue #30655 to avoid irreversible remote data loss and keep v1 scoped to automatic post-turn naming already owned by Main.

## Decision

Expose `agent.sessions.update`, `agent.sessions.delete`, `agent.sessions.restore`, and `agent.sessions.setWorkspace`, together with `search` and `inTrash` filters on `agent.sessions.list` and additive `sessionSchema` metadata (`pinned`, `completedAt`, `linkedSource`, `lastActivityAt`, `deletedAt`), under the existing Agent grant without adding a new `connection.hello` flag.

Separate `historyRevision` from `agent_session.updatedAt` at the transcript owner boundary (`AgentSessionMessageService` / `agentSessionMessageTree`) so `idleRevision` keeps its existing session-mutation conflict semantics while `historyRevision` stays invariant across every non-transcript metadata write (`setWorkspace`, Desktop rename, `TopicNamingService` auto-rename, `updateMetadata`, pin, `linkedSource` transitions) and advances monotonically on all transcript writes and structural mutations. Route all lifecycle operations through Main Owner Services (`AgentSessionService`, `AgentLifecycleService`, `PinService`, `AgentService`, `AgentJobsService`, `McpEventSubscriptionService`) with complete post-commit eviction and live-sync notification coverage.

## Consequences

- Older hosts without the new session-management RPCs retain existing session discovery and creation flows and return JSON-RPC `METHOD_NOT_FOUND` for new methods, while older v0/v1 clients ignore additive `sessionSchema` fields.
- Mobile clients rely on additive field presence and handle `METHOD_NOT_FOUND` on older hosts, coordinating package adoption with the `@cherrystudio/remote-protocol` minor release.
- `agent.messages.list` remains permanently usable with any subscriber-advertised `historyRevision` across workspace switches and Desktop/remote/auto renames, while `agent.messages.send` continues to reject stale `expectedIdleRevision` values after session-level changes.
- Permanent trash purge and on-demand manual LLM auto-rename remain outside v1.

## Verification

- AC1 — `packages/remote-protocol/tests/sessionManagement.test.ts`, `src/main/data/services/__tests__/PinService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`: verify additive `sessionSchema` projections, batch pin + history-revision lookup without N+1, no new `connection.hello` flag, and v0/v1 backward compatibility.
- AC2 — `src/main/data/services/__tests__/AgentSessionService.test.ts`, `src/main/ai/mcp/events/__tests__/McpEventSubscriptionService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`: verify atomic `agent.sessions.update` rename/pin/completion, `completedAt` retry idempotency, `historyRevision` preservation and valid `agent.messages.list` paging across `updateMetadata`, `setWorkspace`, Desktop rename, and auto-rename, structural `deleteMessage` revision expiry, live `linkedSource` sync across task and MCP event subscription mutations, and auth/ownership guards.
- AC3 — `packages/remote-protocol/tests/sessionManagement.test.ts` and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`: verify durable `commandId` idempotency, Recycle Bin soft-delete/restore semantics, exact committed `deletedAt`, busy `CONFLICT`, pause `TARGET_UNAVAILABLE`, `NOT_FOUND` guards, and atomic live-agent restore TOCTOU protection.
- AC4 — `src/main/data/services/__tests__/AgentSessionService.test.ts` and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`: verify post-commit `onSessionsDeleted` eviction, `RESET_REQUIRED` delivery on session delete and permanent Agent deletion (orphaning retained conversations), `NOT_FOUND` while trashed, and fresh `streamEpoch` after restore.
- AC5 — `src/main/ai/agents/__tests__/AgentLifecycleService.workspace.test.ts`, `packages/remote-protocol/tests/sessionManagement.test.ts`, `src/main/services/remoteAccess/__tests__/agent.test.ts`, and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`: verify `agent.sessions.setWorkspace` on empty sessions, `CONFLICT` on non-empty sessions, `NOT_FOUND` anti-spoofing, `TARGET_UNAVAILABLE` pause guard, `idleRevision` advancement, and `historyRevision` preservation.
- AC6 — `src/main/data/services/__tests__/AgentSessionService.test.ts` and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts`: verify `search` with SQL `LIKE` wildcard escaping (`%`, `_`, `\`), `inTrash` including stale-pin visibility (`pinned: false`), `taskId` + `inTrash` empty results, and SQL-level orphan exclusion without short pages.
