# Agent Note: Make reference-history handoff an explicit one-shot seed state

Status: implemented

English | [中文](2026-12-27-context-seed-handoff-state.zh.md)

## Problem

Pi Durable bootstrap history was gated by `projectionState.referenceHistory` plus `!hasContextModelInput()`. Fresh branches received `referenceHistory: true` even with no cutoff, and Goal Mode slash commands are locally handled, so `hasContextModelInput()` stayed false after native assistant turns and auto-compaction. A later slash command or user prompt then re-serialized the visible product history as a new `cherry.reference-context` entry, and a manual `/compact` could pin that entry as `head`, exceeding the model context window.

## Decision

`handoffStatus` and `handoffCutoffMessageId` are the only state for one-shot product-history handoff. Producers set `pending` only when a cutoff exists (`hasVisibleHistory`); `projectionState.referenceHistory` is deleted from the schema and stripped from persisted rows by migration, and `AgentSessionMessageService.hasContextModelInput` and the special-case `hasImportedToolHistoryTx` fallback are removed. `resolveTurnHandover` and `resolvePendingSeedDirective` own all handoff decisions (including Pi Durable slash commands), while `readHistoryForDirective` serializes the directed slice without re-gating on context or message proxy predicates.

Pi Durable replaces `initializeContext` with two operations serialized through `entry.admission`: `seedReference(seedId, text)` atomically checks submission request IDs, active runs, queued inbox entries, and committed native history inside `native.commit()` before admitting a `cherry.reference-context` write with `data: { seedId, headEligible: false }`, returning `written`, `already-present`, or `history-exists`; `syncDelta(deltaId, text)` admits cross-agent delta text at any point with `data: { deltaId, headEligible: false }`, idempotent per `deltaId`. A confirmed seed — written, already present, or declined — settles `handoffStatus` to `delivered`. A declined seed returns `handoffSuppressed` so the host does not attach a `data-handoff` divider, and `contextMode` is passed explicitly as `seed` or `delta` instead of being inferred from request-id strings or serialized headers. The pinned `@earendil-works/pi-durable` patch excludes `cherry.reference-context` and any entry with `data.headEligible === false` from compaction `selectCut` candidates so compaction summarizes reference entries instead of pinning them as `head`.

## Alternatives considered

Keeping the runtime scan as an optional `initial` mode beside the legacy flag leaves two authorities for the same fact and still lets other paths create contradictory state. Making the product timeline authoritative on every turn removes the state but loses native continuation, prefix caching, and native compaction. Clearing the flag lazily on read would leave persisted dirty rows dependent on heuristics forever.

## Consequences

Fresh goal-mode sessions and legacy rows cannot replay product history into a native conversation that already has history. `seedReference` cannot race concurrent native commits, `hasContextModelInput` no longer participates in handoff gating, and compaction summarizes `cherry.reference-context` seed/delta entries rather than pinning them as `head`. Cross-agent delta syncs remain allowed after native turns and compaction.

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/runtime.test.ts`: seed acceptance, duplicate seed refusal, atomic concurrent seed serialization, refusal after native user input or compaction, allowed delta sync, and compaction never selecting `cherry.reference-context` seed/delta entries as `head`.
- Regression — `src/main/ai/agentSession/__tests__/sessionHistory.test.ts`: fresh Pi Durable branch with a locally handled `/goal` command and visible product rows does not replay reference history, and `readHistoryForDirective` serializes strictly from its directive.
- Regression — `src/main/ai/agentSession/__tests__/sessionTransition.test.ts`: imported history with tool rows resolves a pending handoff cutoff and stops replaying after delivery without `hasContextModelInput`.
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`: a declined seed reports `handoffSuppressed` and does not leak stale history into the native request.
- Regression — `src/main/data/db/__tests__/agentThreadModelUpgrade.test.ts`: the migration removes `projection_state.referenceHistory` while preserving handoff fields.
