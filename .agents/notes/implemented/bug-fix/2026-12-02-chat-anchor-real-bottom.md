# Agent Note: Match current turn highlighting to the real conversation bottom

Status: implemented

English | [中文](2026-12-02-chat-anchor-real-bottom.zh.md)

## Problem

In #25505, the current-turn rail could highlight an earlier turn while the last turn was visible. Temporary follow padding extends the scroll range beyond the conversation content. The renderer used the full DOM range to decide when to move its reading line to the bottom.

## Decision

Use the virtualizer's distance from the real content bottom in the rail. The virtualizer already owns the temporary inset. The rail retains its top reading line elsewhere and keeps the existing following-mode behavior.

## Alternatives considered

- Subtract padding in the message list. That would duplicate scroll geometry and require the list to track a virtualizer-owned value.
- Update only saved scroll positions. That addresses persistence, while the rail also needs the right geometry within an open conversation.

## Consequences

The last visible turn wins at the real content bottom while the temporary spacer is still present. This change leaves scroll-position persistence to its existing owner.

## Verification

- Regression — the MessageList test positions the last turn at the real bottom with a spacer and verifies the rail highlights it. The virtualizer test verifies that the real bottom is unchanged by the spacer. The MessageAnchorLine tests also pass.
