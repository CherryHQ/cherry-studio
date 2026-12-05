# Agent Note: Settle unresumable Pi Durable turns when the saved model is removed

Status: implemented

English | [中文](2026-12-05-pi-durable-deleted-model-recovery.zh.md)

## Problem

Pi Durable recovery previously built a full executable desktop host and `ModelRuntime` for every store root with unfinished work before calling `Harness.resume()`. When a turn was interrupted and its saved model, provider, or owning agent was permanently deleted or incompatible, desktop preparation threw before native recovery could run. Because the turn never settled cleanly, `needsRecoveryCheck` stayed set, pending replies remained stuck in `pending`, and reopening a session after selecting another model either kept hitting the old model failure or risked resuming the interrupted turn under the wrong model.

## Decision

Partition native recovery by root executability before preparing desktop hosts:

- Patch `@earendil-works/pi-durable` (`GenerationTask`, `CompactionTask`, `Harness`, scheduler) so missing models during interrupted/retry resume fail fast via `failNoModel()` while preserving `detail` on `SubmissionRecord`, and add optional `abortFailure` on `Harness.abortTask()` so host-driven cancellation records `unanswered / no_model` with `detail` without running unstarted/interrupted tool handlers.
- Ignore dormant `queued` follow-ups in `readDurableWork()`, track per-thread `threadModelRefs`, and teach `@cherrystudio/agent-runtime-pi-durable` `behavior/harness.ts` to abort unresumable subagents cleanly on `bind()` without failing the parent root.
- Classify native `no_model` outcomes as `model_not_found` (`providerErrorCategory: 'model'`, non-retryable) in `nativeSubmission.ts`.
- Inspect each pending root's executability in `DurableBackend` (`inspectDurableRootExecutability` and `PiBehaviorHost` subagent check). Unresumable roots run without constructing full desktop hosts or invoking tools: disarming active goals, aborting their subtree tasks with `no_model`, preserving partial assistant text, committed tool results, and queued `pi.inbox` follow-ups, flushing pending child archives, clearing `recoveryIndex` state, settling product `pending` replies to `error`, and clearing `needsRecoveryCheck` when no active work remains. Switching a session to a new model settles its unresumable turn before connecting on the replacement model.

## Alternatives considered

- Constructing a stub/substituted model inside `ModelRuntime` during recovery so `Harness.resume()` runs on a different model was rejected because an interrupted turn or pending tool round would silently execute under a model the user did not choose for that turn.
- Deleting the native store or resetting `needsRecoveryCheck` directly from Main DB state was rejected because it would abandon committed conversation history, partial assistant output, and queued follow-ups, and leave native SQLite tasks/submissions in an inconsistent non-terminal state.

## Consequences

- Interrupted turns whose model or provider was deleted settle deterministically on the next recovery or reopen into `model_not_found`, preserving transcript history, partial output, committed tool results, and queued follow-ups.
- Healthy sibling roots in a shared native store continue resuming normally, and parent roots survive subagent model deletion with the subagent settled as `no_model`.
- Transient unavailability (`blockedSessions`, `!canWrite()`, SQLite read failures) does not terminalize turns; only permanent metadata absence (`NOT_FOUND` / missing agent / Pi-incompatible model) does.

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/unresumableModelRecovery.test.ts`: verifies `abortTask` with `no_model` across `prepare`, `request`, `retry`, `tools`, and `yield`, `failNoModel` fast-fail with `detail`, dormant `queued` exclusion in `readDurableWork()`, and isolated subagent `{ unavailableModel }` settlement.
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`: verifies deleted-model crash recovery (`pending` to `error` `model_not_found`), model switching before/after recovery, queued follow-up retention, multi-root store isolation, subagent missing-model isolation, armed goal cleanup, and transient write guards.
- Regression — `src/main/ai/runtime/piDurable/DurableBackend.retired.test.ts`, `src/main/ai/runtime/piDurable/PiDurableRuntimeDriver.test.ts`, `src/main/ai/runtime/pi/piBehaviorHost.test.ts`: verify retired backend reclamation, effective model preflight, and subagent catalog fallback remain intact.
