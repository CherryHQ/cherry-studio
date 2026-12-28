# Agent Note: Expose in-flight follow-up queue and steering over Remote Access

Status: implemented

English | [中文](2026-12-28-remote-followup-steering.zh.md)

## Problem

Remote clients could only submit turns through `agent.messages.send` with `expectedIdleRevision`, which rejects requests while an Agent Session is executing. Desktop already supported queueing and steering follow-up inputs across two runtime-specific backends—durable SQLite staging for `pi-durable` sessions and the in-memory `ComposerFollowupQueueService` for other local Agent runtimes—but neither was exposed on the remote wire protocol. Remote clients could not inspect queued follow-ups, edit, reorder, or withdraw pending items, pause/resume queue draining, or steer an in-flight turn without risking lost temporary uploads, stale overwrites, or spurious `historyRevision` churn.

## Decision

Add a uniform, sessionId-keyed follow-up contract in `packages/remote-protocol/src/agent/followups.ts` under the existing Agent grant without introducing a new `connection.hello` capability flag: `agent.followups.list`, six durable `commandId`-backed mutations (`enqueue`, `steer`, `edit`, `reorder`, `withdraw`, `setPaused`), and an optional bounded `sessionSchema.followups` summary (`revision`, `count`, `paused`, `persistence`, `canPause`, `canSteer`). All wire schemas use `.looseObject()` with opaque attachment metadata (`followupAttachmentSchema`: `attachmentId`, `filename`, `mediaType`, optional `byteLength` and `sha256`) so host filesystem paths and internal `topicId` / `contextId` identifiers never cross the wire, older v1 clients remain backward-compatible, and newer clients degrade cleanly via additive field/event presence and JSON-RPC `METHOD_NOT_FOUND` on older hosts.

In the Main process, encapsulate both backends behind `AgentFollowupService` (`src/main/ai/agentSession/AgentFollowupService.ts`) and wire thin RPC handlers in `src/main/services/remoteAccess/agentFollowupHandlers.ts` and change notifications in `src/main/services/remoteAccess/sessionSyncBridge.ts`:

- `AgentSessionMessageService.saveMessageTx` skips `touchUpdatedAtTx` when `stageFollowup: true`, keeping `session.updatedAt` and `historyRevision` unchanged until a staged follow-up is promoted; `sessionSyncBridge.ts` publishes `session.updated` with `messagesChanged = false` on queue changes.
- `ComposerFollowupQueueService` tracks monotonic `queueRevision` across empty cycles and per-item `revision` with atomic CAS `updateItem`, and acquires/disposes `FileManager.retainTemporaryEntry` handles for pre-published remote attachments so queued uploads are never garbage-collected before dispatch.
- `AgentSessionRuntimeService` exposes `onFollowupsChanged`, `getFollowupQueueRevision`, `canSteerFollowups`, and per-session serialized headless `editFollowupAtomic` (without stealing a live Desktop composer edit hold), falls back to SQLite `stagedFollowups` after cold restart, and includes `queued_followups` in `getSessionBusyState(..., { scope: 'archive' })` so archiving a session with unsent queued items fails with `CONFLICT`.
- Capability differences are surfaced explicitly rather than hidden: `pi-durable` reports `persistence: 'durable'` and `canPause: false` and rejects `setPaused({ paused: true })` with `CONFLICT` (`details.code: 'PAUSE_UNSUPPORTED'`), while composer-backed sessions report `persistence: 'memory'` and `canPause: true`.

## Alternatives considered

- Adding a flat `connection.hello` capability flag for follow-ups was rejected to prevent hello flag sprawl (following [Remote Task API](2026-11-12-remote-task-api.md)), since additive methods and queue metadata degrade cleanly via field presence (`sessionSchema.followups`) and JSON-RPC `METHOD_NOT_FOUND`.
- Exposing separate RPC sets for `pi-durable` and composer-backed sessions was rejected because remote clients should program against one queue contract with explicit capability flags (`persistence`, `canPause`, `canSteer`) instead of encoding host runtime types.
- Allowing `agent.sessions.archive` to silently drop queued composer follow-ups was rejected because unsent user messages would be lost without acknowledgement; rejecting with `CONFLICT` preserves explicit user intent.
- Bumping `historyRevision` on every follow-up queue mutation was rejected because it would force remote clients to refetch message history even though no committed message changed.

## Verification

- AC1 — `packages/remote-protocol/src/agent/followups.ts`, `packages/remote-protocol/src/agent/resources.ts`, and `packages/remote-protocol/tests/followups.test.ts` define and verify `sessionSchema.followups`, opaque `followupAttachmentSchema`, all 7 follow-up RPC schemas, canonical command encoding, and v1 backward compatibility without modifying `connection.hello`.
- AC2 — `src/main/ai/ComposerFollowupQueueService.ts`, `src/main/ai/agentSession/AgentSessionRuntimeService.ts`, `src/main/ai/__tests__/ComposerFollowupQueueService.test.ts`, and `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts` implement and verify monotonic `queueRevision`, per-item `revision` with CAS `updateItem`, `FileManager.retainTemporaryEntry` retention/disposal, and `queued_followups` archive busy guards.
- AC3 — `src/main/data/services/AgentSessionMessageService.ts`, `src/main/ai/agentSession/AgentSessionRuntimeService.ts`, `src/main/data/services/__tests__/AgentSessionSubmission.test.ts`, and `src/main/services/remoteAccess/__tests__/agentFollowups.test.ts` verify `stageFollowup` preserves `session.updatedAt` until promotion, headless `editFollowupAtomic` respects live edit locks, cold-restart `stagedFollowups` fallback works, and `pi-durable` returns `CONFLICT` (`PAUSE_UNSUPPORTED`) for `paused: true`.
- AC4 — `src/main/ai/agentSession/AgentFollowupService.ts`, `src/main/services/remoteAccess/agentFollowupHandlers.ts`, `src/main/services/remoteAccess/agentHandlers.ts`, and `src/main/services/remoteAccess/__tests__/agentFollowups.test.ts` verify all 7 RPCs across both backends, durable `commandId` replay and `IDEMPOTENCY_CONFLICT`, optimistic revision/order/execution `CONFLICT` guards, and upload attachment retention/edits.
- AC5 — `src/main/services/remoteAccess/sessionSyncBridge.ts`, `src/main/services/remoteAccess/agentQueries.ts`, and `src/main/services/remoteAccess/__tests__/agentFollowups.test.ts` verify `session.updated` reflects follow-up summary changes without bumping `historyRevision` and keeps older clients compatible.
- AC6 — `packages/remote-protocol/README.md`, `.changeset/remote-protocol-followup-steering.md`, and this bilingual Agent Note pass `pnpm docs:check`, `pnpm docs:check-pairing`, and `pnpm exec changeset status --since=origin/main`.

## Consequences

Memory-backed composer follow-ups remain process-scoped and do not survive Desktop restarts, which clients surface through `persistence: 'memory'`. Archiving a session with queued composer follow-ups now requires clearing or withdrawing the queue first rather than discarding items implicitly. Mobile and other remote clients consuming `@cherrystudio/remote-protocol` can adopt follow-up queue and steering UI progressively via additive `sessionSchema.followups` presence and JSON-RPC `METHOD_NOT_FOUND` on older hosts, without adding a new `connection.hello` flag.
