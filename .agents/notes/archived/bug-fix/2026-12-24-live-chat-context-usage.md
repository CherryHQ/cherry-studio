# Agent Note: Show reported context usage during a Chat reply

Status: implemented

English | [中文](2026-12-24-live-chat-context-usage.zh.md)

## Problem

[Issue #28728](https://github.com/CherryHQ/cherry-studio/issues/28728) describes a gap during generation. A tool step can report context usage before the assistant message is saved. Chat looked only at the saved row, so the meter stayed hidden during the next step.

## Decision

Use the current live reply while it owns the active message. A pending placeholder with the same ID can supply the model ID. Only the reply supplies the count. Show a waiting hint until a count arrives, then hand the meter back to history when the live reply leaves the projection.

## Alternatives considered

Counting streamed text would miss the prompt and tool input. Reusing the previous reply would show a stale measurement, especially after a branch switch. The [response-based meter](../../archived/bug-fix/2026-12-01-chat-context-usage-rollback.md) already has a reliable source at step boundaries.

## Consequences

The meter updates when a step reports usage. Providers that report only at the end show the hint until then. This display change leaves request options, stored counts and compaction unchanged.

## Verification

- Regression — In Electron, a local Chat Completions provider returned 2,100 tokens for a tool step and 4,200 for the final step with a 10,000-token window. While the second step streamed, the original composer showed no meter and the updated composer showed 21%. Both finished at 42%. A separate reply with no intermediate count showed the waiting hint. Cancelling cleared it.
