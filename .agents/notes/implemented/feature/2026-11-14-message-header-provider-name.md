# Agent Note: Show the producing provider beside the model in reply headers

Status: implemented

English | [中文](2026-11-14-message-header-provider-name.zh.md)

## Problem

Assistant replies from the same model look identical when different providers serve them. Each reply already records the producing provider's ID, but the header only shows the model name.

## Decision

The reply header shows `model | provider`, including the visible reply in Fold. It resolves the provider by the ID recorded on the reply. The model label remains visible when the provider cannot be found. Long labels truncate on one line and expose their full text on hover.

The message list shares one provider catalog with its headers, token details and image capture. It refreshes the catalog after a provider is created, renamed or deleted. Editable instances use their saved names and canonical presets use their localized labels, matching Provider Settings.

## Alternatives considered

- Store the provider name on the message snapshot. This would preserve historical names across renames and deletions, but requires changes to message creation and leaves existing messages without a name.
- Show the provider only on hover. This keeps headers shorter but requires pointing at individual replies to distinguish them.
- Put the provider on every Fold tab. This would help identify replies before switching, at the cost of wider tabs.

## Consequences

Renaming a provider changes the label on previous replies. Deleting it leaves those replies with just the model name. Images use the same single-line label as the chat.

## Verification

- Regression — `MessageHeader.test.tsx` checks that the reply's provider wins over the assistant's current provider, with a model-only fallback when the recorded provider is absent.
- Regression — `MessageList.test.tsx` checks that a renamed provider updates an open reply, a deleted name disappears even if its reply was offscreen, and topic capture includes provider names on offscreen replies.
