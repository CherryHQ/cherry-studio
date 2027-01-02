# Agent Note: Preserve chat completions around empty sub2api timing events

Status: implemented

English | [中文](2026-12-27-sub2api-timing.zh.md)

## Problem

Some OpenAI-compatible relays insert `{"type":"sub2api.timing","delta":""}` between chat chunks. This metadata has neither `choices` nor `error`. SDK validation interrupts the reply before the next chunk arrives ([#30453](https://github.com/CherryHQ/cherry-studio/issues/30453)).

## Decision

The existing chat SSE filter replaces this exact standalone payload with a traceable SSE comment. It accepts both `data:` and `data: ` prefixes and waits for the event delimiter. The bounded matcher passes through incomplete events, additional fields and nonempty deltas.

## Alternatives considered

Skipping all chunks without `choices` could hide provider errors. Parsing every SSE event as JSON would require buffering arbitrary message bodies before the SDK receives them.

## Consequences

Other JSON serializations and unknown relay events still reach SDK validation. A timing event alone cannot complete a reply.

## Verification

- Regression — `sseKeepaliveFilter.test.ts` exercises byte splits, line endings and lookalikes. `sseKeepalive.integration.test.ts` checks a local HTTP stream through the chat agent and the failed trace for a timing-only response.
