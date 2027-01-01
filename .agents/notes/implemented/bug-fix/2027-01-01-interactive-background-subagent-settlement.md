# Agent Note: Settle interactive replies before background subagents complete

Status: implemented

English | [中文](2027-01-01-interactive-background-subagent-settlement.zh.md)

## Problem

Under Section 12 of the [boundary ownership note](../simplification/2026-11-05-agent-runtime-boundary-ownership.md), Main held any launching reply open while `pendingResultToolCallIds` remained non-empty. For interactive conversations delegating long background subagents (`run_in_background: true` or `background: true`), that kept `execution` in `turn`, kept `isAgentSessionRuntimeBusy` true, and left the topic stream live after the parent's foreground reply finished.

On Claude Code, normal follow-up sends queued indefinitely behind the live stream while the composer showed Pause (which closed the session and cancelled the background subagent); only steering with `⌘+Enter` broke the hold by rolling the reply. On Pi Durable, because the foreground run had already ended, both `followUp` and `steer` were rejected as unavailable and fell back into `runtimeState.queue`, which waits for `idle`, locking both normal sends and steers until the subagent finished or was stopped.

## Decision

Add `holdForBackgroundResults: boolean` (default `false`) to `AgentSessionRuntimeReply` and optional propagation on `begin-turn`, `run-placed`, `autonomous-turn-started`, and `createAgentSessionRuntimeState`. Introduce `isReplyHeldByBackground(reply)` as `reply.holdForBackgroundResults && reply.pendingResultToolCallIds?.length !== 0` and use it in `reply-results`, `runtime-terminal`, `flush-transition`, and `isAgentSessionRuntimeAwaitingBackground`.

`AgentSessionRuntimeService` sets `holdForBackgroundResults: turn.headless === true` at every turn creation site. Interactive replies therefore settle immediately upon foreground completion while background occupancy keeps the connection alive, the status capsule (`AgentBackgroundTaskSegment`) exposes running state and per-task stop controls, and background notifications reuse the existing reply via `startBackgroundContinuationTurn()`, matching the background shell continuity recorded in the archived [background reply continuity note](../../archived/bug-fix/2026-11-09-agent-background-reply-continuity.md). Headless replies (channels, scheduled tasks, cross-session deliveries, delivery recovery) retain the held-reply behavior from Section 12.

To prevent cross-session headless deliveries from seeing an interactive session as `foreground`-idle while background work holds an interactive connection (which would trigger a `rebuild` and block inside `waitForBackgroundWorkRelease`), `AgentSessionDeliveryService.dispatchOne()` checks `scope: 'runtime'` instead of `scope: 'foreground'`. `AgentSessionRuntimeService` fires `onRuntimeIdle` when background occupancy clears (via `background-work-state: false` or connection disconnect) and foreground is idle so blocked deliveries resume automatically.

## Alternatives considered

- Keep interactive replies open and bypass the composer queue when `isAgentSessionRuntimeAwaitingBackground` is true: requires threading a new waiting state through stream state, `ComposerFollowupQueueService`, `AgentComposer`, and `PiDurableRuntimeConnection.threadInput`, while leaving the composer Pause button able to cancel background tasks by mistake.
- Remove `pendingResultToolCallIds` from runtime adapters: breaks `ClaudeSdkConnection` MCP gateway `turnSignal` lifetime, disconnect salvage decisions, and `isIdleForStop()`, as well as headless held-reply semantics.

## Consequences

This partially supersedes Section 12 of the [boundary ownership note](../simplification/2026-11-05-agent-runtime-boundary-ownership.md) for interactive turns only; headless turns retain Section 12's held-reply contract. During interactive background subagent execution, the composer action button returns to Send immediately after the parent's foreground reply finishes, and stopping a single background task moves to the `AgentBackgroundTaskSegment` capsule above the composer. When a user sends and finishes a second turn before an earlier background subagent returns, the notification appends to the latest admitted reply without creating a third assistant row. No runtime-package contract, SDK patch, dependency, or database migration changes.

## Verification

- Regression — `src/main/ai/agentSession/__tests__/agentSessionRuntimeState.test.ts`: interactive replies (`holdForBackgroundResults: false`) settle on foreground `runtime-terminal(success)` and `flush-transition` even with pending or unknown `pendingResultToolCallIds`, while headless replies (`holdForBackgroundResults: true`) remain held until drainage.
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`: interactive background subagents settle foreground busy state while keeping `runtime`/`idle`/`archive` busy with `background_work`, allow immediate follow-up sends and mid-stream steers, write staggered completions back without orphan assistant rows or duplicate charges, recover readiness on `stopBackgroundTask` and `stopSession`, and preserve headless held-reply semantics.
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionDeliveryService.test.ts`: cross-session headless delivery defers while `scope: 'runtime'` reports `background_work` even when `foreground` is idle, then dispatches once `onRuntimeIdle` fires.
