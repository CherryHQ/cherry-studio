# Agent Note: New Topic shortcuts while editing

Status: implemented

English | [中文](2026-12-19-topic-create-input-focus.zh.md)

## Problem

Pressing `Ctrl+N` or `Cmd+N` while typing could switch to an empty topic, taking the conversation and unsent draft out of view.

## Decision

Apply `!input.focused` to the `topic.create` keybinding. Default and customized shortcuts follow the same focus rule in Chat and Agent. The New Topic button remains available.

## Alternatives considered

Checking for draft content would let the shortcut switch topics in an empty editor and require each composer to decide what counts as a draft.

## Consequences

An automatically focused empty editor also blocks the shortcut. Move focus outside the editor before pressing it again.

## Verification

- Regression — `keybindings.test.ts` checks default and customized shortcuts on all three platforms. `CommandProvider.test.tsx` checks draft contents, event cancellation and dispatch after focus moves to a button.
