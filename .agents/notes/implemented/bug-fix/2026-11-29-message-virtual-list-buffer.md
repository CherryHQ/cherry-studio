# Agent Note: Decouple the message virtualizer buffer from the pagination overscan

Status: implemented

English | [中文](2026-11-29-message-virtual-list-buffer.zh.md)

## Problem

Issue #18356: once a topic accumulates about 20k tokens, scrolling, pagination, and message interactions in the chat view noticeably lag and drop frames, worsening as the topic grows; the same scenario was smooth in v1. The lag scales with mounted DOM weight and is worse at 1.4x UI zoom.

`MessageVirtualList` passed virtua `bufferSize={Math.max(200, overscan * (estimateSize ?? 200))}`. With the shared defaults (`estimateSize: 400`, `overscan: 6` in `DEFAULT_MESSAGE_LIST_CONFIG`), that configures a 2400px virtua buffer — twelve times virtua's recommended 200px default. The extra window keeps several heavy `MessageGroup` subtrees (markdown, code highlighting, tool blocks, images) mounted offscreen on every long topic, so each scroll frame pays layout and raster cost for content the user cannot see. The `overscan` item count was simultaneously serving two unrelated jobs: the `onReachTop` pagination-prefetch threshold and the pixel render window.

## Decision

Pass an explicit pixel buffer to virtua, defaulting to `MESSAGE_VIRTUAL_LIST_DEFAULT_BUFFER_SIZE_PX = 400` — twice virtua's 200px default and one-sixth of the previous effective 2400px. In virtua 0.56.1 the configured buffer expands the rendered range beyond the viewport on both sides while idle, and only in the direction of travel while scrolling, so 400px is configured headroom (ahead of the viewport during a scroll), not 400px guaranteed mounted on each side at all times. No production caller passes `bufferSize` today: the sole production caller, `MessageList`, relies on this default, so the optional prop is a component-level override that a future surface would need to wire through its caller. `overscan` now only gates the `onReachTop` top-reach threshold, and `DEFAULT_MESSAGE_LIST_CONFIG` keeps `estimateSize: 400` and `overscan: 6`.

Selection survival is part of the same decision: groups intersecting a live text selection stay mounted via `keepMounted` until the selection clears or collapses, because Copy and Quote read the live DOM range. An enclosing range (e.g. select-all) pins every loaded group; a spacer-only range over the top padding pins none.

## Alternatives considered

- Keep `overscan * estimateSize`: rejected; it conflates a pagination threshold with a pixel window and is the reported failure — any future `overscan` increase for prefetching would silently re-inflate the mounted DOM.
- Drop to virtua's 200px default: rejected as the fixed default because chat items are tall (a long assistant reply can exceed the viewport); 400px provides more headroom ahead during a scroll (in the direction of travel) than the 200px default while staying far below the previous 2400px.
- Scale the buffer with UI zoom: rejected for this fix; zoom changes painted cost, not the number of mounted groups, and the dominant cost was group count.
- Virtualize inside a single tall message group (`content-visibility` or per-message items): deferred — this change does not address jank inside one tall group, and deferring it does not rule that jank out. No frame-time measurement is recorded for either the offscreen-group or the intra-group failure mode (see Consequences); revisit if profiling after this change shows intra-item jank dominating.

## Consequences

The configured virtua buffer for long topics drops from 2400px to 400px, so the rendered window beyond the viewport (both sides at rest; ahead only while scrolling) is far smaller than before. No same-workload frame-time measurement is recorded for this change, so no scrolling-speed improvement is claimed; the verified change is the smaller configured window. The 400px value is virtua's configured buffer, not a guaranteed 400px mounted on each side: at rest virtua expands the rendered range on both sides, and while scrolling only ahead in the direction of travel. No production caller overrides `bufferSize` today (`MessageList` uses the default), so if blank flashes appear for unusually tall groups, a maintainer would first need to wire a per-surface value through that caller — the `MessageVirtualList` prop exists at component level — instead of re-coupling the value to `overscan`. The pagination prefetch point (`overscan` items from the top) is unchanged.

During a live selection the runtime deliberately keeps offscreen groups mounted (every loaded group for an enclosing range) so intermediate groups inside the selection cannot drop out of the live DOM range that Copy and Quote read. The cost is those extra mounted groups only for the duration of the selection; normal virtualization resumes when it clears.

## Verification

- Regression — `pnpm exec vitest run src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.test.tsx src/renderer/components/chat/messages/list/__tests__/MessageVirtualList.test.tsx src/renderer/components/chat/messages/list/__tests__/chatVirtualizerRuntime.integration.test.tsx` on the rebased head: 124 passed. The default buffer equals `MESSAGE_VIRTUAL_LIST_DEFAULT_BUFFER_SIZE_PX` and stays decoupled from `overscan * estimateSize`; an explicit `bufferSize` passes through to virtua; the pagination threshold is unchanged while selection retention pins every group intersecting a multi-group selection (forward and reverse), ancestor/enclosing ranges, and open-ended ranges after prepends.
- Deliberate fault (selection retention) — temporarily pinning only the two endpoint groups instead of the full min–max span failed both multi-group cases with `expected [0, 2] to deeply equal [0, 1, 2]`; restoring the span fill passed. The spacer-only case failed before the row-intersection fix with `expected [0, 1, 2] to deeply equal []` when the encompassing check tested the scroller; checking mounted rows instead passes it (zero pins) alongside an enclosing range pinning `[0, 1, 2]`.
