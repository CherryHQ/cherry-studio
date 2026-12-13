# Agent Note: Composer follow-up queue drains on terminal error

Status: implemented

English | [中文](2026-12-12-composer-followup-error-drain.zh.md)

## Problem

`ComposerFollowupQueueService.maybeDrain` (main-process composer-owned follow-ups, not the Pi Durable native queue) only auto-drained the queued head when the observed `topic.stream.statuses` entry was `done` with a `lastCompletedAt` timestamp. A live agent-session turn interrupted by a provider error (e.g. HTTP 429) settles the stream as `error`, which creates no new completion timestamp (it can retain an earlier one via `prev.lastCompletedAt` carry-forward in `ChatStreamLifecycle`). The queued follow-up therefore starved: it stayed in main-process memory, never dispatched, and the next manual send raced the stale queue (dock flicker, unexpected extra turn, perceived frozen conversation, issue #26769). Connected Pi Durable follow-ups bypass `enqueueFollowup` and are out of scope here; their native queue is expected to stay queued after a provider failure.

## Decision

`maybeDrain` treats a settled terminal as drainable with guards: `done` still requires `lastCompletedAt`; `error` drains only for agent-session streams (`agent-session:*` scope or status topic) with empty `awaitingApprovalAnchors`. Multi-model chat `error` never auto-drains — the aggregate reports `error` even when the user pressed Stop on a still-streaming sibling (`computeTopicStatus`), so draining it would send after explicit cancellation. Explicit cancellation is also preserved as a separate signal: `abort()` / `pauseRuntimeTurn()` set `abortRequested` on the stream, broadcast on the topic status snapshot, and `maybeDrain` never auto-drains a snapshot carrying it whatever the aggregate recomputed to (`error`, or `done` for a mixed done/aborted turn) — this guards agent-session topics too if a turn ever settles mixed. `error` with pending approvals never auto-drains either — starting a new stream would replace the approval snapshot and reject the approval response. `aborted` (user Stop) never auto-drains; its persisted user rows stay resendable and the user decides. Dispatch failure still pauses the queue via the existing `send()` path instead of looping.

The agent runtime FIFO already schedules its queued turn on `turn-terminal: error` (same as success), so no state-machine change was needed there; this note locks that behavior with a regression test.

## Alternatives considered

- Drop the queue on error: rejected, the queued user row would vanish without ever being answered, matching the reported symptom.
- Keep starving on error and require manual resend: rejected, the queue is invisible-blocked and the next send races it.
- Auto-retry with backoff inside the queue: rejected, provider retry policy belongs to the stream/transport layer, not the FIFO; one immediate drain lets the fresh turn surface the provider error normally.

## Consequences

An errored agent-session turn now dispatches the queued head once, preserving FIFO order. Chat topics keep `done`-only draining so explicit Stop is never violated. A persistently failing provider surfaces one error per queued agent item instead of sticking the session. User Stop behavior is unchanged.

## Verification

- Regression — `pnpm vitest run src/main/ai/__tests__/ComposerFollowupQueueService.test.ts`: drains head on agent-session `error`, does not auto-drain on chat `error`, `aborted`, `error` with approval anchors, or any snapshot with `abortRequested` (failed-sibling-then-Stop, mixed done/aborted).
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts -t "live turn errors"`: error terminal still schedules the queued-turn drain, opens the next stream with `taskIds: ['user-2']` exactly once, and stays busy through it.
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`: 194 passed, including the failed-sibling-then-Stop sequence through the real status calculation (`abortRequested` survives the `error` fold; a pure error carries no signal).
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: 251 passed.
