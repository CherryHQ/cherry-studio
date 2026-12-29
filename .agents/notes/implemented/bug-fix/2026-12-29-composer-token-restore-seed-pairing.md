# Agent Note: Keep the composer restore seed paired with its serialized text

Status: implemented

English | [中文](2026-12-29-composer-token-restore-seed-pairing.zh.md)

## Problem

Rebuilding composer editor content from `{ text, tokens: resolveComposerRestoreTokens(text, draftTokens, tokens) }` (surface mount and the text-sync effect in `ComposerSurfaceRuntime`) relies on `draftTokens`, a seed `ChatComposer` only read once at mount from the draft cache. Chips inserted after mount — quote, reference, link, note-reference, `webviewAnnotation`, `messagePart` — live only in the editor, so a later rebuild (surface remount, or an external `text` change such as switching topics or restoring an edited message) holds current text with an empty or stale seed and materializes the chip's folded `promptText` as plain prose. The empty-seed fallback from [the original restore-seed decision](../../archived/bug-fix/2026-11-03-composer-token-restore.md) (#23457) only restores the file and knowledge kinds reported through the live `tokens` prop, and a non-empty stale seed bypasses it entirely: when the managed knowledge sync prepends its chip it reports new text (with shifted offsets) without an `onTokensChange` report, leaving the seed holding only the quote at its old offset. The token sync then re-adds managed chips beside the stray sentence, and the lossy draft is written back to the draft cache. Reported in #26416 (empty seed) and #25845 (stale seed).

Plain page switches no longer rebuild the editor since #29524 (`KeepAliveActivity` retains the live editor for hidden routes), so the remaining rebuild triggers are remounts and external text changes — the seed pairing below covers those, and the empty-seed symptom no longer reproduces by merely leaving and re-entering Chat.

## Decision

The ordinary-draft refactor (#30358, see [composer draft ownership](../../implemented/architecture/2026-12-27-composer-draft-ownership.md)) makes the pairing structural:

- `ChatComposer` derives `text` and `draftTokens` from one cached ordinary-draft snapshot (or the temporary edit draft), never from separately mirrored state.
- Every editor document change — including managed knowledge syncs that suppress `onTokensChange` — publishes one coherent `{ text, tokens }` serialization through `onDraftChange`/`handleDocumentChange`, and `publishDraft` writes that snapshot synchronously, so the moved quote keeps its new offset beside the prepended knowledge chip.
- `handleTokensChange` therefore only reconciles tool-owned state (and updates temporary edit drafts); it no longer owns the restore seed.
- The empty-seed `resolveComposerRestoreTokens` fallback is retained for restores that predate the pairing (edited-message drafts, first mount from cache).

## Alternatives considered

- Always rebuild from the live tokens: rejected — `draftTokens` is authoritative for edited-message restore, where live selection state may disagree with the persisted draft.
- Strip unclaimed prompt-text copies from `text` to heal already-corrupted drafts: rejected — that sentence may be user-typed content (quoting this very bug), and silently deleting user text is worse than leaving a stray sentence that clearing the input resets.
- Avoid destroying the tiptap instance across `Activity` hide/show: rejected as the fix for this bug — #29524 retains the editor for hidden routes, but remount and external-text rebuilds still occur, and it reaches into the editor kernel/`TabRouter` behavior.
- Reseed from `getDraft()` when the slot reappears: rejected — after a lossy rebuild the serialization is already corrupt.

## Consequences

Token-only edits publish through the same synchronous snapshot write as text edits. The text-sync effect early-returns when the serialized text is unchanged, so snapshot updates never rebuild the editor. Drafts corrupted before this fix keep their stray sentence until the input is cleared; new corruption no longer occurs on rebuild. This PR's earlier seed-mirroring implementation was superseded by #30358 during its rebase onto `main`; the regression test below pins the invariant on the new path.

## Verification

- Regression — `pnpm vitest run --project renderer src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`: passed, including `keeps the restore seed paired when the surface syncs a knowledge chip itself` (mixed quote + knowledge rebuild without an `onTokensChange` report).
- `pnpm vitest run --project renderer src/renderer/components/composer/__tests__/ComposerSurface.test.tsx src/renderer/components/composer/variants/__tests__/agentDraftCache.test.ts src/renderer/components/composer/__tests__/composerDraft.test.ts`: passed.
- `oxlint` and `oxfmt --check` on the touched source files: clean.
