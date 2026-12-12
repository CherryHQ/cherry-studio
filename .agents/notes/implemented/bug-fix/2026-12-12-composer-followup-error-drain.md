# Agent Note: Composer follow-up queue drains on terminal error

Status: implemented

English | [中文](2026-12-12-composer-followup-error-drain.zh.md)

## Problem

`ComposerFollowupQueueService.maybeDrain` only auto-drained the queued head when the observed `topic.stream.statuses` entry was `done` with a `lastCompletedAt` timestamp. A live agent turn interrupted by a provider error (e.g. HTTP 429) settles the stream as `error`, which carries no `lastCompletedAt`. The queued follow-up therefore starved: it stayed in main-process memory, never dispatched, and the next manual send raced the stale queue (dock flicker, unexpected extra turn, perceived frozen conversation, issue #26769).

## Decision

`maybeDrain` treats a settled terminal as drainable: `done` still requires `lastCompletedAt`, while `error` drains regardless of it. `aborted` (user Stop) never auto-drains; its persisted user rows stay resendable and the user decides. Dispatch failure still pauses the queue via the existing `send()` path instead of looping.

The agent runtime FIFO already schedules its queued turn on `turn-terminal: error` (same as success), so no state-machine change was needed there; this note locks that behavior with a regression test.

## Alternatives considered

- Drop the queue on error: rejected, the queued user row would vanish without ever being answered, matching the reported symptom.
- Keep starving on error and require manual resend: rejected, the queue is invisible-blocked and the next send races it.
- Auto-retry with backoff inside the queue: rejected, provider retry policy belongs to the stream/transport layer, not the FIFO; one immediate drain lets the fresh turn surface the provider error normally.

## Consequences

An errored live turn now dispatches the queued head once, preserving FIFO order. A persistently failing provider surfaces one error per queued item instead of sticking the session. User Stop behavior is unchanged.

## Verification

- Regression — `pnpm vitest run src/main/ai/__tests__/ComposerFollowupQueueService.test.ts`: drains head on `error`, does not auto-drain on `aborted`.
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts -t "live turn errors"`: error terminal still schedules the queued-turn drain and stays busy through it.
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`: 192 passed.
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: 251 passed.
