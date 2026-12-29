# Agent Note: Confirm deletion of an individual agent reply

Status: implemented

English | [中文](2026-12-29-agent-reply-delete-confirmation.zh.md)

## Problem

[PR #24093](https://github.com/CherryHQ/cherry-studio/pull/24093) withheld deletion because removing an application message did not remove the runtime's copy. Users still need to remove an unwanted reply from the visible conversation. The [runtime ownership boundary](../../../../docs/dev/references/ai/agent-session-runtime.md) remains unchanged.

## Bounded context and domain model

A visible reply is an application message in an Agent session. It has a stored message ID even when the timeline presents it in several segments. The runtime transcript is a separate record that the runtime uses for later turns.

## Ownership and boundaries

The renderer resolves the stored message ID and asks for confirmation. Main owns the application-message deletion and its storage guards. The Agent runtime owns the native transcript; this action does not write to it.

## Invariants

Cancelling the confirmation makes no write. Confirmation targets one stored reply, not its timeline segment or the adjacent user message. Read-only views cannot delete replies, and bulk deletion still excludes them.

## Lifecycle, failure, and recovery

After Main accepts the deletion, the refreshed message list omits the reply. Reopening the conversation does not restore it. If a storage guard rejects the deletion, the reply remains visible and the renderer reports the error.

## Falsifiable assumptions and revisit conditions

The existing deletion operation must remove the application reply without erasing native history. Revisit the action if a deleted reply reappears on reopening or if the runtime adds a supported way to remove an individual reply from its context.

## Alternatives considered

- Keep the action hidden: preserves the ownership boundary but offers no way to remove one reply from the conversation.
- Add a persistent hide flag: creates a second visibility state instead of using the existing deletion operation.
- Rewrite native history: violates runtime ownership and exceeds the requested scope.

## Decision

Use the shared Delete action for one reply in a writable Agent conversation. Require confirmation even when ordinary confirmation is disabled, and explain that deleting the visible record does not erase runtime context. Route a split timeline reply to its stored source message. Keep existing storage guards and exclude assistant replies from bulk deletion.

## Consequences

The reply stays absent after reopening the conversation, but the runtime may still provide it to the model. User-message deletion and ordinary Assistant deletion are unchanged.

## Verification

- Regression — `MessageMenuBar.deleteAffordance.test.tsx` and `agentMessageListAdapter.test.tsx`: exercise mandatory confirmation, cancellation, errors, split reply identity and batch exclusion.
- Regression — Electron with a loopback provider and Pi Durable: cancellation preserves the reply, confirmation removes only the reply, reopening keeps it absent, and the next request still includes the runtime's copy.
