# Agent Note: Composer follow-up queue drains on terminal error

Status: implemented

English | [中文](2026-12-12-composer-followup-error-drain.zh.md)

## Problem

`ComposerFollowupQueueService.maybeDrain` (main-process composer-owned follow-ups, not the Pi Durable native queue) only auto-drained the queued head when the observed `topic.stream.statuses` entry was `done` with a `lastCompletedAt` timestamp. A live agent-session turn interrupted by a provider error (e.g. HTTP 429) settles the stream as `error`, which creates no new completion timestamp (it can retain an earlier one via `prev.lastCompletedAt` carry-forward in `ChatStreamLifecycle`). The queued follow-up therefore starved: it stayed in main-process memory, never dispatched, and the next manual send raced the stale queue (dock flicker, unexpected extra turn, perceived frozen conversation). Connected Pi Durable follow-ups bypass `enqueueFollowup` and are out of scope here; their native queue is expected to stay queued after a provider failure. Issue #26769 reports a similar symptom (disappearing queue and persistent freeze after a provider failure in the default agent), but that attribution is **not** established for this queue: the reported v2.2.6 release used a renderer-owned composer queue and selected Pi Durable by default, and no reproduction traces the reported default-agent freeze through `ComposerFollowupQueueService`. #26769 is therefore treated as related, not as fixed by this change; this decision covers composer-owned follow-ups only.

## Decision

`maybeDrain` treats a settled terminal as drainable with guards: `done` still requires `lastCompletedAt`; `error` drains only for agent-session streams (`agent-session:*` scope or status topic) with empty `awaitingApprovalAnchors`. Multi-model chat `error` never auto-drains — the aggregate reports `error` even when the user pressed Stop on a still-streaming sibling (`computeTopicStatus`), so draining it would send after explicit cancellation. Explicit cancellation is also preserved as a separate signal: `abort()` / `pauseRuntimeTurn()` set `abortRequested` on the stream, broadcast on the topic status snapshot, and `maybeDrain` never auto-drains a snapshot carrying it whatever the aggregate recomputed to (`error`, or `done` for a mixed done/aborted turn) — this guards agent-session topics too if a turn ever settles mixed. `error` with pending approvals never auto-drains either — starting a new stream would replace the approval snapshot and reject the approval response. `aborted` (user Stop) never auto-drains; its persisted user rows stay resendable and the user decides. Dispatch failure still pauses the queue via the existing `send()` path instead of looping.

The agent runtime FIFO already schedules its queued turn on `turn-terminal: error` (same as success), so no state-machine change was needed there; this note locks that behavior with a regression test.

## Alternatives considered

- Drop the queue on error: rejected, the queued user row would vanish without ever being answered, matching the starvation symptom above.
- Keep starving on error and require manual resend: rejected, the queue is invisible-blocked and the next send races it.
- Auto-retry with backoff inside the queue: rejected, provider retry policy belongs to the stream/transport layer, not the FIFO; one immediate drain lets the fresh turn surface the provider error normally.

## Consequences

An errored agent-session turn now dispatches the queued head once, preserving FIFO order. Chat topics keep `done`-only draining so explicit Stop is never violated. A persistently failing provider surfaces one error per queued agent item instead of sticking the session. User Stop behavior is unchanged.

## Verification

- Regression — `pnpm vitest run src/main/ai/__tests__/ComposerFollowupQueueService.test.ts`: drains head on agent-session `error`, does not auto-drain on chat `error`, `aborted`, `error` with approval anchors, or any snapshot with `abortRequested` (failed-sibling-then-Stop, mixed done/aborted).
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts -t "live turn errors"`: error terminal still schedules the queued-turn drain, opens the next stream with `taskIds: ['user-2']` exactly once, and stays busy through it.
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`: 195 passed, including the failed-sibling-then-Stop sequence through the real status calculation (`abortRequested` survives the `error` fold; a pure error carries no signal).
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: 290 passed.
- Fault evidence — cancellation guard (contract: explicit Stop must never auto-send; source: user-Stop semantics and the mixed-fold regression): temporarily removing `if (status?.abortRequested) return` from `maybeDrain` failed `does not auto-drain an agent turn the user stopped after a sibling failed (error + abortRequested)` and `does not auto-drain a done turn the user stopped (mixed done/aborted folds into done)` at `expect(dispatch).not.toHaveBeenCalled()` (dispatch called once; 2 failed, 22 passed); restored implementation passes 24/24.
- Fault evidence — queued-turn launch (contract: an `error` terminal must open the next stream for the queued user message; source: the runtime FIFO drain requirement): temporarily skipping the `startRuntimeTurn` call in `prepareReply` after `turn-stream-attaching` failed `schedules the queued follow-up drain when the live turn errors (e.g. 429)` at `expect(user2Launches).toHaveLength(1)` (0 launches) while the busy and launch-idle assertions still passed; restored implementation passes and asserts `taskIds: ['user-2']` exactly once.
