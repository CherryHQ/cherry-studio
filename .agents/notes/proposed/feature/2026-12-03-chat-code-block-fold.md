# Agent Note: Fold code blocks in chat replies

Status: proposed

English | [中文](2026-12-03-chat-code-block-fold.zh.md)

## Problem

The code-block height control switches long source between a bounded scrolling area and full height. A reader skimming a reply cannot hide the whole body, and short blocks have no height control. [Issue #10833](https://github.com/CherryHQ/cherry-studio/issues/10833)

## Proposal

Give each ordinary fenced code block in an assistant reply a header action that hides its body and reveals it again. Leave the header visible and keep copying the complete code available. Expose the folded state to assistive technology and keep keyboard focus on the toggle. Short and long blocks both support folding.

Keep fold state in the current message view, keyed by logical block. Each block starts visible, and folding one block leaves other blocks alone. Source appends, arrival of the closing fence, and streaming completion keep the same logical block folded even if its renderer remounts. A different message or a removed block ends that state. Showing the block restores the existing scroll-height choice and reveals the latest source. Keep the existing height setting and height control available when the body is visible.

Offer this control in source-reading mode. Entering edit or preview shows its body, and returning to reading restores the reading fold choice without losing edits or undo history. Keep the edit, execution and specialized preview flows on their existing controls, and leave file previews and Notes editing outside this change. Keep the behavior independent of the viewer backend so it can carry forward with the [message code-block surfaces Spec](../architecture/2026-10-26-message-code-block-surfaces.md).

If the [consecutive code-block tabs proposal](2026-10-31-consecutive-code-block-tabs.md) ships, each block keeps its own fold state independently of the selected tab.

## Alternatives considered

- Cycle the current control through hidden, bounded and full-height states. That combines two independent choices and makes the next click depend on the current height mode.
- Store fold choices in settings or message metadata. The request calls for a temporary reading action and does not require persistence.

## Acceptance criteria

The renderer implementer owns these checks and the Electron replay.

- AC1 — A short or long fenced source block in an assistant reply can be folded to its header and shown again. Adjacent blocks keep their state, and the focused toggle exposes its expanded state. (verification: renderer | Electron)
- AC2 — Showing a folded block restores its prior bounded or full-height mode. Copying from the folded header returns all source text. (verification: renderer | Electron)
- AC3 — The real message Markdown flow keeps the same logical block folded through source appends, closing fence and stream completion. Opening it shows the latest source. A different message starts visible. (verification: renderer)
- AC4 — Existing file preview and Notes editor retain their controls. Switching from folded reading to editing or a preview shows its body, and returning preserves the fold choice and editor history. (verification: renderer | Electron)

## Risks

A public toggle adds another header action in narrow conversations. Check discoverability alongside copy and height controls, and verify that showing the body refreshes viewer dimensions after folding.
