# Agent Note: Clamp frozen viewport when collapse outruns natural content

Status: implemented

English | [中文](2027-01-01-chat-scroll-collapsed-viewport-clamp.zh.md)

## Problem

In reading mode the message-list runtime freezes a semantic anchor and adds temporary bottom `freezeSpacer` range. When an expanded thinking/tool disclosure collapses, the frozen target can exceed the new natural content bottom, but `reassertFreeze` restored the old scrollTop while the spacer kept the old scroll range, leaving the viewport on blank space until a real user scroll cleared the spacer. Automatic collapse on agent-task settlement hit the same path when the list was already reading, including when the frozen element was unmounted. Existing runtime tests codified the old out-of-range restore.

## Decision

Reconcile the frozen viewport through one helper shared by the resize and non-user scroll paths. Keep the existing in-range behavior unchanged. When the frozen target exceeds the new natural content bottom (`max(0, naturalHeight - clientHeight)`) beyond the 2px tolerance, clear the spacer, set `scrollTop` to that natural bottom (0 when content is shorter than the viewport), update the anchor's viewport coordinates and baseline, and keep reading mode instead of resuming follow.

A clicked expanding disclosure (`[data-expands-down]` trigger with `aria-expanded="false"`) may keep only the exact needed temporary slack while its opening content reflows. The exception ends when the natural height recovers to its pre-toggle height, a deeper unrelated shrink appears, a new capture/gesture/navigation/following transition occurs, or a 400ms timeout fires; an out-of-range target then clamps.

## Alternatives considered

- Keep the old phantom slack and wait for a user scroll: this preserves the reported blank-screen and no-scroll-back bug.
- Clamp every shrink immediately: breaks the #30415 expansion transient, where the live preview unmounts before the accordion grows and the clicked header would shift down.
- Remove all in-range temporary slack: changes the existing resend-follow and scrollbar-drag reading-range contract and widens the regression surface beyond this bug.

## Consequences

A collapse leaves content visible immediately without requiring a scroll; a clicked header stays fixed only while content below still fills the viewport, otherwise it yields to the clamp. Reading mode is retained; only deliberate return to the bottom, the latest button, or a new send resumes follow. In-range shrink keeps its existing temporary-range behavior, and expansion still shows bounded transient slack while its content grows back.

## Verification

- Regression — `src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.test.tsx`: four out-of-range shrink cases clamp to the new bottom with zero spacer; added short-content clamp to the top, unmounted-anchor automatic collapse, bounded expansion slack with deeper-shrink termination, and timeout termination; existing gesture, scrollbar, navigation, and in-range reading tests pass.
- Regression — `src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.integration.test.tsx`: the #30415 live-disclosure transient expansion keeps 34px slack then clears on growth; the remaining real-Virtua list tests pass.
- Regression — `src/renderer/components/chat/messages/list/__tests__/resendFollow.test.tsx`, `MessageVirtualList.test.tsx`, `src/renderer/pages/agents/messages/__tests__/agentMessageListAdapter.scrollFollow.test.tsx`, and `src/renderer/components/chat/messages/blocks/__tests__/MessageProcessGroup.test.tsx`: in-range reading geometry, scrollbar ownership, and follow handoff remain unchanged.
