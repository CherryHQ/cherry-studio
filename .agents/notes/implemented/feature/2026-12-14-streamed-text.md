# Agent Note: Streamed text presentation

Status: implemented

English | [中文](2026-12-14-streamed-text.zh.md)

## Problem

The initial message snapshot and final queued text could appear in a single frame. Reasoning, translations and diagnostic reports received differently sized batches and could bypass pacing.

## Decision

Live Markdown and plain text share a renderer clock. Each answer queues whole graphemes, words or phrases. The display rate follows the backlog. When generation ends, the queue keeps its pace or speeds up to catch up. Each frame earns a limited number of graphemes, with a larger allowance for unusually large snapshots. A delayed frame can no longer release the entire queue just because a deadline passed. The original source stays available to persistence and tool execution.

Transient highlights use source offsets and ranges over existing text nodes. In chat, inline and fenced code fade in over 150 ms per grapheme using the existing syntax colors. Decode draws substitute glyphs on a canvas. Completed history renders immediately. The renderer preserves the [idle translation contract](../bug-fix/2026-11-27-translate-idle-rendering.md).

## Alternatives considered

A provider throttle would delay other consumers. Animating each incoming batch would still expose gaps between arrivals. Inserting spans into rendered Markdown would interfere with selection and line wrapping.

## Consequences

Markdown can commit a block after the source updates. The live region waits for two quiet frames before clearing its busy state. Effects only examine the moving suffix. A single clock serves concurrent streams and stops when no work remains.

## Verification

- AC1 — `useSmoothStream.test.ts` covers uneven arrivals, a stalled frame at completion, large final bursts, corrections, cancellation and concurrent streams.
- AC2 — `streamUnits.test.ts` covers CJK punctuation, whole phrases, technical tokens and split fences. `AppMarkdown.test.tsx` checks incomplete inline runs and tables.
- AC3 — `PlaceholderBlock.test.tsx` and `StreamText.test.tsx` check the wait threshold and the atomic live region. Electron reduced-motion playback left the text readable without animated highlights or overlays.
- AC4 — Electron replay of a local SSE response covered chat, Chinese prose and fenced code. The final answer retained the baseline dimensions. Focused renderer tests cover agent, selection, translation, Doctor and resource creation views.
