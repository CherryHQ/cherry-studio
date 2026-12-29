# Agent Note: Keep the composer restore seed paired with its serialized text

Status: implemented

English | [中文](2026-12-29-composer-token-restore-seed-pairing.zh.md)

## Problem

Rebuilding composer editor content from `{ text, tokens: resolveComposerRestoreTokens(text, draftTokens, tokens) }` (surface mount and the text-sync effect in `ComposerSurfaceRuntime`) relies on `draftTokens`, a seed `ChatComposer` only read once at mount from the draft cache. Chips inserted after mount — quote, reference, link, note-reference, `webviewAnnotation`, `messagePart` — live only in the editor, so a later rebuild (surface remount, or an external `text` change such as switching topics or restoring an edited message) holds current text with an empty or stale seed and materializes the chip's folded `promptText` as plain prose. The empty-seed fallback from [the original restore-seed decision](../../archived/bug-fix/2026-11-03-composer-token-restore.md) (#23457) only restores the file and knowledge kinds reported through the live `tokens` prop, and a non-empty stale seed bypasses it entirely: when the managed knowledge sync prepends its chip it reports new text (with shifted offsets) without an `onTokensChange` report, leaving the seed holding only the quote at its old offset. The token sync then re-adds managed chips beside the stray sentence, and the lossy draft is written back to the draft cache. Reported in #26416 (empty seed) and #25845 (stale seed).

Plain page switches no longer rebuild the editor since #29524 (`KeepAliveActivity` retains the live editor for hidden routes), so the remaining rebuild triggers are remounts and external text changes — the seed pairing below covers those, and the empty-seed symptom no longer reproduces by merely leaving and re-entering Chat.

## Decision

`ChatComposer` keeps the restore seed paired with the text it was serialized with, mirroring `AgentComposer`:

- `handleTokensChange` stores the live input-kind tokens (`isComposerInputTokenKind`) into `draftTokens` on every editor update.
- `onTextChange` adopts the surface's own tokens for the reported text (`surfaceGetDraftRef`, guarded by `areComposerSerializedTokensEqual`) when the surface syncs a chip itself (knowledge bases), so managed-sync text never outruns the seed.
- `draftTokens` is a draft-cache effect dependency, so seed-only changes persist. The empty-seed `resolveComposerRestoreTokens` fallback is retained for restores that predate the pairing (edited-message drafts, first mount from cache).

## Alternatives considered

- Always rebuild from the live tokens: rejected — `draftTokens` is authoritative for edited-message restore, where live selection state may disagree with the persisted draft.
- Strip unclaimed prompt-text copies from `text` to heal already-corrupted drafts: rejected — that sentence may be user-typed content (quoting this very bug), and silently deleting user text is worse than leaving a stray sentence that clearing the input resets.
- Avoid destroying the tiptap instance across `Activity` hide/show: rejected as the fix for this bug — #29524 retains the editor for hidden routes, but remount and external-text rebuilds still occur, and it reaches into the editor kernel/`TabRouter` behavior.
- Reseed from `getDraft()` when the slot reappears: rejected — after a lossy rebuild the serialization is already corrupt.

## Consequences

Token-only edits still persist through the revision counter. The text-sync effect early-returns when the serialized text is unchanged, so seed updates never rebuild the editor. Drafts corrupted before this fix keep their stray sentence until the input is cleared; new corruption no longer occurs on rebuild.

## Verification

- Regression — `pnpm vitest run --project renderer src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`: 274 passed, including `keeps draftTokens paired with the text when the surface syncs a knowledge chip itself` (mixed quote + knowledge rebuild) and `leaves draftTokens alone when the reported text is not the surface draft`.
- `pnpm vitest run --project renderer src/renderer/components/composer/__tests__/ComposerSurface.test.tsx src/renderer/components/composer/variants/__tests__/agentDraftCache.test.ts src/renderer/components/composer/__tests__/composerDraft.test.ts`: 234 passed.
- `oxlint` and `oxfmt --check` on the touched source files: clean.
