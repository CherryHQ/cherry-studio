# Agent Note: Confirm deletion of an individual agent reply

Status: implemented

English | [中文](2026-12-29-agent-reply-delete-confirmation.zh.md)

## Problem

[PR #24093](https://github.com/CherryHQ/cherry-studio/pull/24093) withheld deletion because removing an application message did not remove the runtime's copy. Users still need to remove an unwanted reply from the visible conversation. The [runtime ownership boundary](../../../../docs/dev/references/ai/agent-session-runtime.md) remains unchanged.

## Decision

Use the shared Delete action for one reply in a writable Agent conversation. Require confirmation even when ordinary confirmation is disabled, and explain that deleting the visible record does not erase runtime context. Route a split timeline reply to its stored source message. Keep existing storage guards and exclude assistant replies from bulk deletion.

## Alternatives considered

- Keep the action hidden: preserves the ownership boundary but offers no way to remove one reply from the conversation.
- Add a persistent hide flag: creates a second visibility state instead of using the existing deletion operation.
- Rewrite native history: violates runtime ownership and exceeds the requested scope.

## Consequences

The reply stays absent after reopening the conversation, but the runtime may still provide it to the model. User-message deletion and ordinary Assistant deletion are unchanged.

## Verification

- Regression — `MessageMenuBar.deleteAffordance.test.tsx` and `agentMessageListAdapter.test.tsx`: exercise mandatory confirmation, cancellation, errors, split reply identity and batch exclusion.
- Regression — Electron with a loopback provider and Pi Durable: cancellation preserves the reply, confirmation removes only the reply, reopening keeps it absent, and the next request still includes the runtime's copy.
