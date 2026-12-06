# Agent Note: Decouple the message virtualizer buffer from the pagination overscan

Status: implemented

English | [中文](2026-11-29-message-virtual-list-buffer.zh.md)

## Problem

Issue #18356: once a topic accumulates about 20k tokens, scrolling, pagination, and message interactions in the chat view noticeably lag and drop frames, worsening as the topic grows; the same scenario was smooth in v1. The lag scales with mounted DOM weight and is worse at 1.4x UI zoom.

`MessageVirtualList` passed virtua `bufferSize={Math.max(200, overscan * (estimateSize ?? 200))}`. With the shared defaults (`estimateSize: 400`, `overscan: 6` in `DEFAULT_MESSAGE_LIST_CONFIG`), that renders 2400px above and below the viewport — twelve times virtua's recommended 200px default. The extra window keeps several heavy `MessageGroup` subtrees (markdown, code highlighting, tool blocks, images) mounted offscreen on every long topic, so each scroll frame pays layout and raster cost for content the user cannot see. The `overscan` item count was simultaneously serving two unrelated jobs: the `onReachTop` pagination-prefetch threshold and the pixel render window.

## Decision

Pass an explicit pixel buffer to virtua, defaulting to `MESSAGE_VIRTUAL_LIST_DEFAULT_BUFFER_SIZE_PX = 400` — roughly one average message group of headroom on each side, twice virtua's default to cover tall chat items without blank flashes on fast scroll, and six times smaller than the previous 2400px. `MessageVirtualList` accepts an optional `bufferSize` override per surface; `overscan` now only gates the `onReachTop` top-reach threshold, and `DEFAULT_MESSAGE_LIST_CONFIG` keeps `estimateSize: 400` and `overscan: 6`.

## Alternatives considered

- Keep `overscan * estimateSize`: rejected; it conflates a pagination threshold with a pixel window and is the reported failure — any future `overscan` increase for prefetching would silently re-inflate the mounted DOM.
- Drop to virtua's 200px default: rejected as the fixed default because chat items are tall (a long assistant reply can exceed the viewport); 400px keeps about one average group mounted as fast-scroll headroom.
- Scale the buffer with UI zoom: rejected for this fix; zoom changes painted cost, not the number of mounted groups, and the dominant cost was group count.
- Virtualize inside a single tall message group (`content-visibility` or per-message items): deferred; worthwhile if profiling shows intra-item jank dominating after this change, but the measured failure was offscreen groups, not the visible one.

## Consequences

Long topics mount roughly one group of offscreen headroom per side instead of several, so scroll frames, pagination, and message interactions no longer degrade with topic length. Fast scrolling keeps 400px of pre-rendered content per side; if blank flashes appear for unusually tall groups on some surface, raise that surface's `bufferSize` prop instead of re-coupling the value to `overscan`. The pagination prefetch point is unchanged.

## Verification

- Regression — `pnpm vitest run src/renderer/components/chat/messages/list/__tests__/MessageVirtualList.test.tsx`: the default buffer equals `MESSAGE_VIRTUAL_LIST_DEFAULT_BUFFER_SIZE_PX` and stays decoupled from `overscan * estimateSize`; an explicit `bufferSize` passes through to virtua.
- Regression — `pnpm vitest run src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.integration.test.tsx src/renderer/components/chat/messages/__tests__/MessageList.test.tsx src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.test.tsx`: runtime behavior, pagination threshold, and list rendering unchanged.
- Regression — `npx oxlint` on the three touched files: clean.
- Full `src/renderer/components/chat/messages` suite: 1395/1397 pass; the 2 `ErrorBlock.test.tsx` failures reproduce on the clean tree and are unrelated (AI-diagnosis UI).
