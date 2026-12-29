# Agent Note: Manage remote Agent session lifecycle and organization

Status: implemented

English | [中文](2026-12-28-remote-session-management.zh.md)

## Problem

Remote Access only exposed `agent.sessions.list`, `agent.sessions.get`, and `agent.sessions.create`. Paired clients could not rename, pin, mark completed, soft-delete, restore, switch Workspace on an empty Session, or filter conversations by search text and trash state. Session summaries also omitted `pinned`, `completedAt`, `linkedSource`, `lastActivityAt`, and `deletedAt`, forcing mobile clients to diverge from desktop session organization.

## Decision

Expose the new remote Session lifecycle and organization RPCs under the existing Agent grant without adding a new `connection.hello` capability flag, grouping the descriptors in `packages/remote-protocol/src/agent/sessionManagement.ts`. Clients rely on additive `sessionSchema` field presence and JSON-RPC `METHOD_NOT_FOUND` on older hosts.

Extend `sessionSchema` additively with optional `pinned`, `completedAt`, `linkedSource`, `lastActivityAt`, and `deletedAt`. Project pins in `buildSessionSummaries` with a single batch query (`pinService.getPinnedEntityIds`) to avoid N+1 lookups, and expose `linkedSource` consistently across `listByCursor` and `readById`.

Route all lifecycle mutations through Main Owner Services so Desktop, Remote Access, and future callers share one invariant boundary:

- `agent.sessions.update` is a direct idempotent RPC delegating to `agentSessionService.updateMetadata`, applying rename (marking `isNameManuallyEdited`), pin/unpin (`pinService.pinTx` / `unpinByEntityTx`), and completion atomically in one SQLite write transaction while preserving `updatedAt` (and `historyRevision`) across metadata edits and preserving existing `completedAt` on repeated completion requests. Desktop and remote pin changes, as well as task-link deletions and reuse bind/unbind transitions that alter `linkedSource`, propagate to active subscribers through `pinService.onPinChanged`, `agentSessionService.onSessionUpdated`, and `sessionSyncBridge` without bumping `historyRevision`.
- `agent.sessions.setWorkspace` is a direct idempotent RPC taking explicit `workspaceSelectionSchema` (`system` or `registered`) and delegating to `AgentLifecycleService.setSessionWorkspace`, rejecting non-empty sessions with `CONFLICT`, unknown or spoofed workspaces with `NOT_FOUND`, and paused lifecycle writes (`AgentLifecyclePausedError`) with `TARGET_UNAVAILABLE`.
- `agent.sessions.delete` and `agent.sessions.restore` are durable `commandId`-backed command methods delegating to `AgentLifecycleService.archiveConversation` and `restoreConversation`. Remote deletion is scoped to Recycle Bin soft-delete only; permanent purge remains Desktop-only. Busy sessions reject with `CONFLICT`, paused writes reject with `TARGET_UNAVAILABLE`, and missing, trashed, background, orphan, or archived-Agent sessions reject with `NOT_FOUND`.
- Post-commit `agentSessionService.onSessionsDeleted` evicts the session journal in `RemoteAgentHub` and triggers `agent.subscriptions.resetRequired` with reason `RESET_REQUIRED` on active subscriptions. Subsequent subscribes return `NOT_FOUND` until restore, after which subscribing opens a fresh `streamEpoch`.
- `agent.sessions.list` adds optional `search` and `inTrash` filters backed by `AgentSessionService.listByCursor` with SQL-level `requireAgent: true` so orphan sessions never produce short pages; combining `inTrash: true` with `taskId` returns an empty page.

## Alternatives considered

- Adding a flat per-feature `connection.hello` session-management version flag was rejected to prevent `connection.hello` flag sprawl (following [2026-11-12-remote-task-api.md](2026-11-12-remote-task-api.md)), since additive `sessionSchema` fields are presence-driven and new methods degrade via JSON-RPC `METHOD_NOT_FOUND` on older hosts.
- Wrapping `agent.sessions.update` and `agent.sessions.setWorkspace` in `commandId` command receipts was rejected because both operations are naturally state-convergent and should not consume the per-device receipt budget.
- Exposing permanent session purge over Remote Access was rejected to prevent irreversible remote data loss; permanent purge remains Desktop-only.
- Adding an on-demand manual LLM auto-rename RPC (`agent.sessions.autoRename`) was deferred to a follow-up because automatic post-turn AI naming already runs in Main and propagates via `session.updated`.

## Verification

- AC1 — `packages/remote-protocol/src/agent/resources.ts`, `packages/remote-protocol/tests/sessionManagement.test.ts`, `src/main/data/services/PinService.ts`, `src/main/data/services/__tests__/PinService.test.ts`, `src/main/services/remoteAccess/agentQueries.ts`, and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` project additive `sessionSchema` fields with batch pin lookup without adding a `connection.hello` flag, and verify v0/v1 backward compatibility.
- AC2 — `packages/remote-protocol/src/agent/sessionManagement.ts`, `src/main/data/services/AgentSessionService.ts`, `src/main/data/services/AgentTaskConversationService.ts`, `src/main/ai/agents/AgentLifecycleService.ts`, `src/main/ai/agents/AgentJobsService.ts`, `src/main/data/services/__tests__/AgentSessionService.test.ts`, `src/main/ai/agents/__tests__/AgentLifecycleService.workspace.test.ts`, `src/main/services/remoteAccess/agentSessionManagementHandlers.ts`, `src/main/services/remoteAccess/sessionSyncBridge.ts`, and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` implement and test atomic `agent.sessions.update` rename/pin/completion, `completedAt` retry idempotency, `updatedAt` / `historyRevision` preservation across metadata edits, live `session.updated` sync (including `linkedSource` transitions), authorization guards, and `NOT_FOUND` guards.
- AC3 — `src/main/ai/agents/AgentLifecycleService.ts`, `src/main/services/remoteAccess/agentSessionManagementHandlers.ts`, `packages/remote-protocol/tests/sessionManagement.test.ts`, and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` enforce durable `commandId` idempotency, Recycle Bin soft-delete/restore semantics, busy `CONFLICT`, pause `TARGET_UNAVAILABLE`, and `NOT_FOUND` ownership guards.
- AC4 — `src/main/data/services/AgentSessionService.ts`, `src/main/services/remoteAccess/agentJournal.ts`, `src/main/services/remoteAccess/agentSubscriptions.ts`, `src/main/services/remoteAccess/sessionSyncBridge.ts`, `src/main/data/services/__tests__/AgentSessionService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` emit post-commit `onSessionsDeleted`, evict journals, send `RESET_REQUIRED` to active subscribers, and start a fresh `streamEpoch` after restore.
- AC5 — `src/main/ai/agents/AgentLifecycleService.ts`, `src/main/services/remoteAccess/agentSessionManagementHandlers.ts`, `packages/remote-protocol/tests/sessionManagement.test.ts`, and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` allow `agent.sessions.setWorkspace` on empty sessions and enforce `CONFLICT`, `NOT_FOUND` anti-spoofing, and `TARGET_UNAVAILABLE` pause guards.
- AC6 — `packages/remote-protocol/src/agent/methods.ts`, `src/main/data/services/AgentSessionService.ts`, `src/main/services/remoteAccess/agentQueries.ts`, `src/main/data/services/__tests__/AgentSessionService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentSessionManagement.test.ts` implement and test `search`, `inTrash`, `taskId` + `inTrash` empty results, and SQL-level orphan exclusion without short pages.

## Consequences

Older hosts without the new session-management RPCs retain existing session discovery and creation flows and return JSON-RPC `METHOD_NOT_FOUND` for new methods, while older clients ignore additive `sessionSchema` fields. Mobile clients rely on additive field presence and handle `METHOD_NOT_FOUND` on older hosts, coordinating package adoption with the `@cherrystudio/remote-protocol` minor release. Permanent trash purge and on-demand manual auto-rename remain outside v1.
