# Agent Note: Message header visibility

Status: implemented

English | [中文](2026-12-19-message-header-visibility.zh.md)

## Problem

Every assistant message repeats an avatar, a name and a model above its body. In a conversation with one assistant, that row adds no information after the first reply. Issue #12917 asks for native controls over these elements because custom CSS breaks when the component structure changes.

## Decision

The global preference `chat.message.show_header` defaults to `true`. It takes effect only in bubble style. Plain style has no bubbles to separate the two sides, so it always keeps its headers, and the switch stays in place, dimmed, with its value preserved.

When the header is hidden, the message time moves to the footer after the actions. Side-by-side replies and multi-select keep a simplified header with the model and the context mark, because these layouts need them to tell messages apart. A message delivered from another session keeps its sender in multi-select.

The goal round label sits above the message body instead of in the header, because it explains a reply that has no user message above it. Imported replies that are merged for display keep the footer, so their time stays available too.

In settings, the switch is a child option of message style. A panel directly below the message style row holds the switch and a preview that only displays the current result. The preview renders a sample conversation with the chat's own message component, so it follows later changes to messages. This layout is the repository pattern for child options and is defined in the `cherry-settings-ui` skill.

## Alternatives considered

Pull request #25679 proposes seven independent choices for avatars, provider name, backgrounds and timestamps, selected by clicking inside the preview. It covers more of the issue, but adds many combinations to support and a new kind of settings control to learn. One switch covers the common request for a quieter conversation.

Applying the switch to plain style would leave consecutive messages without a visible boundary. Removing the header from side-by-side replies would hide which model wrote each answer.

## Consequences

Individual elements cannot be hidden separately, so the issue stays open for the remaining requests. The time is unavailable while a reply is still streaming, because the footer appears after it finishes. `MessageHeader` now takes separate `showHeader` and `showAuthor` inputs.

## Verification

- AC1 — `ChatPreferenceSections.test.tsx` covers the preference write and the dimmed switch that keeps its value in plain style.
- AC2 — `MessageGroup.test.tsx` covers hidden headers for single and folded replies in bubble style and full headers in plain style.
- AC3 — `MessageGroup.test.tsx` and `MessageHeader.test.tsx` cover the simplified header in side-by-side replies and multi-select, including the sender of a delivered message and the context mark.
- AC4 — `MessageFrame.headerVisibility.test.tsx` renders the real header and footer and checks that the time appears once and the goal round label stays in both states. `MessageGroup.test.tsx` covers the footer of merged imported replies.
- AC5 — `MessageStylePreview.test.tsx` checks that the preview matches the selected style and header setting.
