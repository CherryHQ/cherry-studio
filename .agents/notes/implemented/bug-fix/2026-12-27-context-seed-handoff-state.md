# Agent Note: Make reference-history handoff an explicit one-shot seed state

Status: implemented

English | [中文](2026-12-27-context-seed-handoff-state.zh.md)

## Problem

Pi Durable bootstrap history was gated by `projectionState.referenceHistory` plus `!hasContextModelInput()`. Fresh branches received `referenceHistory: true` even with no cutoff, and Goal Mode slash commands are locally handled, so `hasContextModelInput()` stayed false after native assistant turns and auto-compaction. A later slash command or user prompt then re-serialized the visible product history as a new `cherry.reference-context` entry, and a manual `/compact` could pin that entry as `head`, exceeding the model context window.

## Decision

`handoffStatus` and `handoffCutoffMessageId` are the only state for one-shot product-history handoff. Producers set `pending` only when a cutoff exists; `projectionState.referenceHistory` is deleted from the schema and stripped from persisted rows by migration. `readSessionHistory` and `resolveTurnHandover` gate full history only on a pending handoff with a cutoff.

Pi Durable replaces `initializeContext` with two operations: `seedReference(seedId, text)` returns `written`, `already-present`, or `history-exists`, and refuses to write once committed native user input, assistant output, compaction, or prior reference context exists; `syncDelta(deltaId, text)` admits cross-agent delta text at any point, idempotent per `deltaId`. A confirmed seed — written, already present, or declined — settles `handoffStatus` to `delivered`. A declined seed returns `handoffSuppressed` so the host does not attach a `data-handoff` divider, and `contextMode` is passed explicitly as `seed` or `delta` instead of being inferred from request-id strings or serialized headers.

## Alternatives considered

Keeping the runtime scan as an optional `initial` mode beside the legacy flag leaves two authorities for the same fact and still lets other paths create contradictory state. Making the product timeline authoritative on every turn removes the state but loses native continuation, prefix caching, and native compaction. Clearing the flag lazily on read would leave persisted dirty rows dependent on heuristics forever.

## Consequences

Fresh goal-mode sessions and legacy rows cannot replay product history into a native conversation that already has history. The reference seed remains a model-only entry after delivery; an upstream compaction fix for pinning control entries as `head` stays separate. Cross-agent delta syncs remain allowed after native turns and compaction.

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/runtime.test.ts`: seed acceptance, duplicate seed refusal, refusal after native user input or compaction, and allowed delta sync.
- Regression — `src/main/ai/agentSession/__tests__/sessionHistory.test.ts`: fresh Pi Durable branch with a locally handled `/goal` command and visible product rows does not replay reference history.
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts`: a declined seed reports `handoffSuppressed` and does not leak stale history into the native request.
- Regression — `src/main/data/db/__tests__/agentThreadModelUpgrade.test.ts`: the migration removes `projection_state.referenceHistory` while preserving handoff fields.
