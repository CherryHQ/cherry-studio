# Agent Note: Composer rebuild restores live tokens when the draft seed is empty

Status: implemented

English | [中文](2026-11-03-composer-token-restore.zh.md)

## Problem

Rebuilding composer editor content from `{ text, tokens: draftTokens ?? [] }` relied on a token seed that was only read once at mount (`ChatComposer`'s `useState` initializer over the draft cache). When the editor is rebuilt later — for example after navigating to Settings and back — `text` is current while the seed is empty or stale, so a chip's folded `promptText` is materialized as plain prose. The token sync effect then re-adds managed chips, leaving their instruction sentences standing in the draft as user text, and the corrupted pair is reproduced on every subsequent rebuild. Reported in #23454.

The empty-seed fallback (`resolveComposerRestoreTokens`, #23457) only restores the file and knowledge kinds reported through the composer's live `tokens` prop, so quote, reference, link, note-reference, `webviewAnnotation`, and `messagePart` chips inserted after mount still degrade to prose. Since v2.2.6 keeps `/app/chat` alive under `<Activity>`, the lossy rebuild is written straight back to the draft cache with no remount reseed. Reported in #26416 (empty seed) and #25845 (stale seed).

## Decision

`ChatComposer.handleTokensChange` keeps the restore seed paired with the text it was serialized with: every editor update stores the live input-kind tokens into `draftTokens` (mirroring `AgentComposer`, which already did this), so a later rebuild restores every chip, including unmanaged kinds. The empty-seed `resolveComposerRestoreTokens` fallback is retained for restores that predate the pairing (edited-message drafts, first mount from cache).

## Alternatives considered

- Always rebuild from the live tokens: rejected — `draftTokens` is authoritative for edited-message restore, where live selection state may disagree with the persisted draft.
- Strip unclaimed prompt-text copies from `text` to heal already-corrupted drafts: rejected — that sentence may be user-typed content (quoting this very bug), and silently deleting user text is worse than leaving a stray sentence that clearing the input resets.
- Avoid destroying the tiptap instance across `Activity` hide/show: rejected — reaches into the editor kernel and `TabRouter` keep-alive behavior for a problem the seed pairing already fixes.
- Reseed from `getDraft()` when the slot reappears: rejected — after a lossy rebuild the serialization is already corrupt.

## Consequences

Token-only edits still persist through the revision counter. The text-sync effect early-returns when the serialized text is unchanged, so seed updates never rebuild the editor. Drafts corrupted before this fix keep their stray sentence until the input is cleared; new corruption no longer occurs on rebuild.

## Verification

- Regression — `pnpm vitest run --project renderer src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx`: 174 passed.
- `pnpm vitest run --project renderer src/renderer/components/composer/__tests__/ComposerSurface.test.tsx src/renderer/components/composer/variants/__tests__/agentDraftCache.test.ts`: 200 passed.
- `oxlint` and `oxfmt --check` on the touched source files: clean.
