# Agent Note: Derive Goal Mode turn origins from Durable history

Status: implemented

English | [中文](2026-12-21-pi-durable-goal-round-origin.zh.md)

## Problem

The Pi Durable connection labeled autonomous turns with a mutable `nextOrigin` field that the behavior layer updated only after emitting the `goal-round` event. Native observations can report an active turn before that event reaches the host sink, so the first Goal Mode round was reported as `background-work`. AgentSessionRuntimeService then reused the previous assistant reply identity and projection, merging the round output into the older bubble and dropping the Goal round badge. A late event could also stay queued for a later turn.

## Decision

Derive the autonomous turn origin from the same per-conversation history fold that identifies a turn's starting marker. `DurableObservation` carries an optional `turnOrigin` only when the latest user or marker entry is a `goal-round` marker. PiDurableRuntimeConnection maps that value to `AutonomousTurnOrigin` and keeps `background-work` as the default for other autonomous turns. The event-ordering side channel is removed.

## Alternatives considered

- Reordering goal-round emission before `turns.start` still depends on the start result: a start refused as busy would publish an origin for a turn that never began.
- Delaying `beginAutonomous` until the behavior event arrives adds another timing assumption because observation and behavior delivery have no ordering guarantee.
- Adding goal metadata to the generic `InputState` contract couples every runtime to a Pi Durable input marker.

## Consequences

Durable observations carry one optional display-only field derived from committed history. A goal round starts with its own assistant reply and badge when the previous reply is idle, awaiting persistence, or restored after reopen. Background work, notifications, and child turns keep their existing origin. The first goal round is now visible to session busy checks while it runs.

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/projection.test.ts`: a goal-round marker reports round 1 and a later user turn clears the origin.
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`: goal rounds report `goal-round` origin with round 1; goal completion and `/clear` tests pass.
- Required checks — the package test project, projection file, native connection file, scoped lint and format, and Node and package typechecks pass.
