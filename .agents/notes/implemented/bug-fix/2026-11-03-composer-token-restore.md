# Agent Note: Composer rebuild preserves draft token positions

Status: implemented

English | [中文](2026-11-03-composer-token-restore.zh.md)

## Problem

Rebuilding composer editor content from `{ text, tokens: draftTokens ?? [] }` relies on a token seed that is only read once at mount (`ChatComposer`'s `useState` initializer over the draft cache). When the editor is rebuilt later — for example after navigating to Settings and back — `text` is current while the seed is empty, so a knowledge or MCP-resource chip's folded `promptText` is materialized as plain prose. The token sync effect then re-adds the chip, leaving the instruction sentence standing in the draft as user text, and the corrupted pair is reproduced on every subsequent rebuild. Reported in #23454. A stale non-empty seed has the same failure mode after a restored file is removed and a knowledge base is selected (#25845).

## Decision

`resolveComposerRestoreTokens(text, draftTokens, liveTokens)` fills the gap at rebuild time: when the seed is empty, live tokens whose `promptText` occurs in `text` are restored as serialized tokens at the offset where the text occurs. A non-empty seed is used verbatim. The chat composer updates its normal draft seed with the serialized token positions from the same editor update as the text, including updates from managed chip changes. Plain-text replacement clears the seed. Message editing continues to use its explicit restore seed.

## Alternatives considered

- Always rebuild from the live tokens: rejected — `draftTokens` is authoritative for edited-message restore, where live selection state may disagree with the persisted draft.
- Strip unclaimed prompt-text copies from `text` to heal already-corrupted drafts: rejected — that sentence may be user-typed content (quoting this very bug), and silently deleting user text is worse than leaving a stray sentence that clearing the input resets.

## Consequences

Drafts corrupted before this fix keep their stray sentence until the input is cleared. The chat composer restores new drafts from matching text and token positions. A selected knowledge base still contributes its model-facing instruction and scope to the submitted message.

## Verification

- Regression — `pnpm test:renderer src/renderer/components/composer/__tests__/ComposerSurface.test.tsx -t "rebuilds a chip from the live token"`: renders a rebuilt composer whose `text` embeds the knowledge prompt text with an empty seed and asserts the chip node is restored instead of prose.
- `pnpm test:renderer` over `ComposerSurface.test.tsx`, `composerDraft.test.ts`, `composerInputAdapter.test.ts`: 214 passed.
- Regression — `pnpm test:renderer src/renderer/components/composer/variants/__tests__/ChatComposer.test.tsx -t "keeps knowledge instructions out"`: restores a file draft, replaces the file with a knowledge chip, rebuilds the actual editor twice, then checks the sent message projection and knowledge scope.
