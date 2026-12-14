# Agent Note: Streamed text presentation

Status: proposed

English | [中文](2026-12-14-streamed-text.zh.md)

## Problem

An initial message snapshot can appear all at once. The renderer also releases its remaining queue in a single frame on completion. Reasoning, inline translations and diagnostic reports receive differently sized batches and can skip pacing altogether.

## Proposal

Share a renderer clock and a display queue across live Markdown and plain text. Pace whole graphemes, words or phrases according to content. Apply transient effects only to the advancing text. Keep complete source, copy, persistence, speech and tool execution independent of display timing. Preserve the [idle translation contract](../../implemented/bug-fix/2026-11-27-translate-idle-rendering.md).

## Alternatives considered

A provider throttle delays unrelated consumers and cannot account for rendering cost. Animating each incoming batch leaves the gaps between batches visible.

## Acceptance criteria

- AC1 — Bursts reveal progressively and the queue drains within about 300 ms of completion. Reset, correction and cancellation leave the correct text and stop idle frames (verification: renderer)
- AC2 — CJK words advance by grapheme, phrases wait for a boundary and technical text avoids phrase splitting (verification: unit)
- AC3 — Short waits remain invisible. Reduced motion preserves readable text and completion is announced once (verification: renderer)
- AC4 — Chat, agents, selection, translation, Doctor and resource creation use appropriate presentation without changing settled rendering. Finished answers have no tuning controls (verification: Electron)

## Risks

Virtualization can replace text nodes. Timing belongs to answer offsets. Long answers require bounded work on the moving text. A request can complete before the display queue drains, so actions must account for both states.
