# Agent Note: Message header visibility

Status: implemented

English | [中文](2026-12-19-message-header-visibility.zh.md)

## Problem

Every assistant message repeats an avatar, a name and a model above its body. In a conversation with one assistant, that row adds no information after the first reply. Issue #12917 asks for native controls over these elements because custom CSS breaks when the component structure changes.

## Decision

The global preference `chat.message.show_header` defaults to `true`. It takes effect only in bubble style. Plain style has no bubbles to separate the two sides, so it always keeps its headers, and the switch stays in place, dimmed, with its value preserved.

When the header is hidden, the message time moves to the footer after the actions. The avatar and name move to a capsule in the middle of the conversation top bar, in chat and work alike, so the conversation still says who is answering. While headers are shown, the top bar is unchanged.

With topics grouped by assistant, the capsule also holds the topic name. An unnamed topic adds nothing, because a placeholder there reads like a real name. The assistant name and the topic name are each limited to 160px. As the bar narrows, the topic name shortens and then disappears, then the assistant name shortens, and finally only the avatar remains. The capsule moves off center rather than cover the buttons beside it. When any text is cut or hidden, one tooltip shows the full names on hover and keyboard focus.

Side-by-side replies and multi-select keep a simplified header with the model and the context mark, because these layouts need them to tell messages apart. A message delivered from another session keeps its sender in multi-select.

The goal round label sits above the message body instead of in the header, because it explains a reply that has no user message above it. Imported replies that are merged for display keep the footer, so their time stays available too.

In settings, the switch is a child option of message style. A panel directly below the message style row holds the switch and a preview that only displays the current result. The preview renders a sample conversation with the chat's own message component, top bar layout and capsule, so it follows later changes to them. Its top bar is always present, so the switch does not change its height. This layout is the repository pattern for child options and is defined in the `cherry-settings-ui` skill.

## Alternatives considered

Pull request #25679 proposes seven independent choices for avatars, provider name, backgrounds and timestamps, selected by clicking inside the preview. It covers more of the issue, but adds many combinations to support and a new kind of settings control to learn. One switch covers the common request for a quieter conversation.

Keeping the existing button at the left of the top bar would need less code, but it competes with the topic name for space and is easy to miss. A capsule beside a separate topic title splits who and what across the bar.

Applying the switch to plain style would leave consecutive messages without a visible boundary. Removing the header from side-by-side replies would hide which model wrote each answer.

## Consequences

Individual elements cannot be hidden separately, so the issue stays open for the remaining requests. The capsule names the current assistant, so after a switch it does not say who wrote older replies. The time is unavailable while a reply is still streaming, because the footer appears after it finishes. `MessageHeader` now takes separate `showHeader` and `showAuthor` inputs.

## Verification

- AC1 — `ChatPreferenceSections.test.tsx` covers the preference write and the dimmed switch that keeps its value in plain style.
- AC2 — `MessageGroup.test.tsx` covers hidden headers for single and folded replies in bubble style and full headers in plain style.
- AC3 — `MessageGroup.test.tsx` and `MessageHeader.test.tsx` cover the simplified header in side-by-side replies and multi-select, including the sender of a delivered message and the context mark.
- AC4 — `MessageFrame.headerVisibility.test.tsx` renders the real header and footer and checks that the time appears once and the goal round label stays in both states. `MessageGroup.test.tsx` covers the footer of merged imported replies.
- AC5 — `MessageStylePreview.test.tsx` checks that the preview matches the selected style and header setting, and that the assistant moves between its message and the top bar.
- AC6 — `Chat.test.tsx` and `AgentChatWorkspaceIdentity.test.tsx` cover when the capsule appears, what it names, and that the top bar is otherwise unchanged.
- AC7 — `ConversationIdentityCapsule.test.tsx` covers the narrowing order, recovery when the bar widens, and the tooltip. Narrow windows were also measured in the running app for overlap and overflow, because the test environment has no layout.
