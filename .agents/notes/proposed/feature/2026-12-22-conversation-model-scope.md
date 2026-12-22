# Agent Note: Keep conversation picks separate from shared model defaults

Status: proposed

English | [中文](2026-12-22-conversation-model-scope.zh.md)

## Problem

Two topics can use the same Assistant. The [Chat selector](../../../../src/renderer/components/composer/variants/chat/useChatMentionedModels.ts) seeds a topic from history but can forward a later pick to the shared model callback. In [Agent sessions](../../implemented/bug-fix/2026-11-14-agent-session-model-ownership.md), the desktop top bar intentionally also updates the Agent default. A user choosing a model for one conversation may not expect to redirect other conversations or scheduled work.

## Proposal

Make the scope explicit. A conversation picker changes the provider-qualified model for that topic or session only. Keep editing shared defaults in the Assistant or Agent settings. This is a proposed change to the top bar, not a claim that its current behavior is accidental. If adopted, reconcile that exception with the existing ownership note.

Use the existing history, draft and session override as the durable sources. Do not add a second profile store. A newer explicit choice wins over late hydration. Invalidate callbacks when leaving a topic, even on a quick return to the same ID. Keep multi-select, attachments, existing confirmation checks and the model already captured by an admitted turn.

## Alternatives considered

- Keep changing both scopes and show a warning. This still redirects unselected sessions.
- Cache by topic ID only. A late callback from the first visit can still overwrite the next visit.

## Acceptance criteria

- AC1 — Switch between topics A and B using different providers with the same model name. Returning to A restores its saved choice without writing the shared Assistant default. (verification: renderer, owner: Chat composer)
- AC2 — Late history, drafts and callbacks cannot replace a newer pick after A → B → A. A topic without a default can still submit an explicit selection. (verification: renderer, owner: Chat composer)
- AC3 — Both Agent pickers update only the confirmed session. Switching sessions during confirmation cancels the change. Siblings, active turns and scheduled work keep their original targets. (verification: Electron, owner: Agent sessions)

## Risks

People who rely on quick default changes need a visible route to settings. Retain explicit editing of shared defaults rather than silently removing it.
