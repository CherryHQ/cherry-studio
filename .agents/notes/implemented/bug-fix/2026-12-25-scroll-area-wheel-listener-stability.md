# Agent Note: Keep ScrollArea wheel listener stable during content resize

Status: implemented

English | [中文](2026-12-25-scroll-area-wheel-listener-stability.zh.md)

## Problem

During streaming replies the message content height changes on every chunk. Radix `ScrollAreaScrollbarImpl` registers a document-level `wheel` listener in an effect whose dependencies include `maxScrollPos = sizes.content - sizes.viewport`. Each content height change therefore removes and re-adds a `document.addEventListener('wheel')` listener for every scroll area scrollbar. An instrumented streaming probe measured 238 `wheel@document` additions and removals during a single 160-chunk stream, inflating JS event listener churn and Blink/Oilpan garbage until GC.

## Decision

Extend the existing `@radix-ui/react-scroll-area@1.4.0` patch to keep `maxScrollPos` in a ref and read `maxScrollPosRef.current` inside the wheel handler. Remove `maxScrollPos` from the effect's dependency list so the document wheel listener is registered once per mounted scrollbar and survives content height changes. The handler still evaluates the latest scroll range when a wheel event reaches the scrollbar thumb, preserving behavior.

## Alternatives considered

- Wrap ScrollArea locally: `maxScrollPos` is internal to Radix's ScrollAreaScrollbarImpl, so the wrapper cannot stabilize its effect.
- Remove the document wheel listener: breaks wheel handling while the pointer is over the scrollbar thumb.
- Throttle or debounce content-size updates: changes scrollbar geometry and can add visible lag.

## Consequences

Content resize no longer churns document wheel listeners; pointer wheel behavior over scrollbars is unchanged. The patch joins the existing ScrollArea patch and must be reviewed on future Radix upgrades. This fixes listener churn, not the separate transient Blink/Oilpan allocation growth observed during streaming.

## Verification

- Regression — local memory probe with a 160-chunk × 40ms streaming reply: `wheel@document` additions 238 → 2; total `addEventListener`/`removeEventListener` calls 291/269 → 55/33; `JSEventListeners` growth during streaming +~680 → +68 before GC; embedder heap peak remains transient and returns near baseline after GC.
- Regression — `MessageVirtualList.test.tsx`, `chatVirtualizerRuntime.test.tsx`, and `StreamText.test.tsx`: 124/124 passed with the patched dependency.
- `pnpm install --ignore-scripts --frozen-lockfile` and update of the patch hash in `pnpm-lock.yaml`: passed.
