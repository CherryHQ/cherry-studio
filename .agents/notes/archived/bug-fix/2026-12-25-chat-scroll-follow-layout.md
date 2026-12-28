# Agent Note: Coalesce chat scroll-follow layout reads

Status: implemented

English | [中文](2026-12-25-chat-scroll-follow-layout.zh.md)

## Problem

While a reply streamed, the chat virtualizer followed the live edge by measuring the scroller on every content mutation and ResizeObserver pass. Each instant bottom follow read `clientHeight` and `scrollHeight` through `getRealBottom`, forcing style recalculation and layout in the mutation microtask. A renderer CPU profile during streaming showed `getEffectiveScrollSize` as the largest self-time function (~37%) with hundreds of style/layout passes in a few seconds. Expanded standalone stream surfaces had the same mutation-driven follow pattern in `StreamFollow`.

## Decision

Keep instant bottom follow geometry-free unless the path needs geometry for smooth animation or middle-click autoscroll suppression. In the common streaming path, `stickToEffectiveBottom` now calls virtua's `scrollToIndex(last, { align: 'end' })` directly, relying on virtua's cached offsets instead of measuring the scroller before scrolling. Geometry reads remain for smooth bottom navigation and active or candidate autoscroll, where the result controls animation state or autoscroll suppression.

Coalesce text-character mutation follow into one animation frame instead of running it synchronously inside the MutationObserver microtask. Structural `childList` additions of element nodes flush synchronously before paint so new messages and blocks remain immediate. A ResizeObserver pass flushes and cancels the pending frame because it already runs after layout, preserving the exact live edge and avoiding a duplicate follow. In following mode the ResizeObserver callback skips the scroll-to-bottom button geometry check because the live edge follow already hides the button. `StreamFollow` uses the same mutation rAF coalescing with a synchronous ResizeObserver flush.

## Alternatives considered

- Coalesce mutations to rAF only: reduces call count but still forces layout in the common case, and would leave expanded stream surfaces measuring per mutation.
- Remove MutationObserver: loses follow for overflow growth when virtua's measured wrapper height has not changed yet.
- Replace `scrollToIndex` with a direct `scrollTop = scrollHeight` write: still forces layout and discards virtua's measurement ownership.
- Throttle by time instead of animation frames: adds timing-dependent jitter and test nondeterminism.

## Consequences

Instant following no longer reads scroller geometry on every streamed update, while reading mode, smooth navigation, middle-click autoscroll, and freeze-spacer paths keep their exact measurement behavior. A pending mutation follow may run one frame later when no ResizeObserver pass flushes it; `StreamFollow` and the chat list flush on ResizeObserver before paint. No persistent contract or stored data changes.

## Verification

- Regression — `chatVirtualizerRuntime.test.tsx`: multiple streamed text mutations schedule one follow frame, call `scrollToIndex` once, and read `scrollHeight` zero times in instant following before and after the frame.
- Regression — `chatVirtualizerRuntime.test.tsx`: structural content additions reconcile synchronously without measuring geometry; a ResizeObserver pass flushes the pending follow synchronously, cancels the animation frame, and does not duplicate `scrollToIndex`.
- Regression — `StreamText.test.tsx`: multiple streamed mutations in `StreamFollow` do not scroll or measure before the frame and scroll once when the frame runs.
- Regression — existing `chatVirtualizerRuntime`, `resendFollow`, `StreamText`, and integration suites cover freeze preservation, smooth bottom navigation, autoscroll suppression, wheel takeover, and streaming follow behavior.
