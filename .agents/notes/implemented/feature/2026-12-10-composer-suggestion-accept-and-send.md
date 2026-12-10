# Agent Note: Accept and send a prompt suggestion with one shortcut

Status: implemented

English | [中文](2026-12-10-composer-suggestion-accept-and-send.zh.md)

## Problem

The composer shows an inline next-prompt suggestion while the agent is idle. Accepting it and sending it took two actions: `Tab` filled the draft, then `Enter` sent it. The hint at the right edge of the suggestion rendered a filled `Tab` key chip followed by a short localized word, which reads as a button; because the overlay is `pointer-events-none`, clicking it does nothing. Users who clicked it concluded the feature was broken.

The product direction was decided in #27109: add an accept-and-send shortcut and stop the hint from reading as a click target. The clickable send bubble after acceptance, an opt-in preference, and a documentation-only fix were explicitly excluded.

## Decision

`CommandOrControl+Enter` — `Cmd+Return` on macOS, `Ctrl+Enter` on Windows and Linux — sends the visible suggestion as a literal draft in one step. Both composer surfaces carry the branch: the cold fallback `<textarea>` in `ComposerSurface` and the Tiptap runtime in `ComposerSurfaceRuntime`.

The branch yields to whichever send, newline or steer shortcut currently owns the combination, so a user who rebound their send key to `CommandOrControl+Enter` keeps that behaviour and an empty composer still does not send a suggestion. It reuses the guards already in the suggestion block (IME composition, read-only surface, empty document, closed quick panel) and the surface's existing blocked-send feedback, and it sends through `onSendDraft({ text, tokens: [] })` rather than writing the editor and calling `submitDraft`.

Active renderer commands bound to the same shortcut take precedence over accept-and-send.

The hint is now one localized sentence (`Press Tab to accept` / `按 Tab 采纳`) rendered as secondary text with no key chip, so it no longer looks interactive. All 18 renderer catalogs carry the sentence; `pnpm i18n:sync` does not retranslate existing values, so each locale was edited rather than synced.

## Alternatives considered

Making the hint a real button needs an accept callback on both surfaces, a cold-to-runtime focus handoff, and a decision about the Tab focus order; the product direction asked for an unambiguous label, and the label is unambiguous without any of that. Writing the suggestion into the editor before sending is blocked by the empty-draft send guard and risks leaving sent text behind when the draft is cleared in the same tick. Restoring the draft when a send fails adds a retry path for a case the existing toast already reports.

## Consequences

`Tab` still accepts without sending, plain `Enter` still sends, `Escape` still dismisses. Users who did not enable suggestions see no change. A failed send after the shortcut keeps the composer empty: the suggestion is dismissed and the draft was never written, and the surface reports the failure through its existing feedback instead of restoring text.

## Verification

- AC1 — `src/renderer/components/composer/__tests__/ComposerSurface.coldInput.test.tsx` (`sends the literal suggestion only once with Cmd+Return from the cold textarea`, `sends the literal suggestion with keypad Cmd+Enter from the real editor`): the cold textarea and the real Tiptap editor each send the suggestion text once, keep `<button>` and `**bold**` literal, dismiss the hint, and leave a draft typed afterwards intact.
- AC2 — same file (`renders a non-interactive, localized Tab instruction in en-US/zh-CN`): the hint renders from the real catalogs with no `kbd`, `button`, `[tabindex]` or `[role="button"]` inside, no `aria-hidden`, no click effect and no added tab stop.
- AC3 — same file (`leaves Cmd+Return to the configured send shortcut…`, `inserts a line break when Cmd+Return is bound to newline…`, the steer case, `shows the ordinary blocked-send feedback…`): yielding to send, newline and steer, the blocked-send path, `repeat`, QuickPanel, read-only and IME guards.
- AC4 — `src/renderer/components/composer/__tests__/ComposerSurface.lazy.test.tsx` (`sends the literal suggestion on Windows Ctrl+Enter and ignores Meta+Enter`) and `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx`: the `win32` platform mock exercises the `ctrlKey` binding on the cold surface, and the agent composer case proves the send reaches the business send boundary from an empty composer.
