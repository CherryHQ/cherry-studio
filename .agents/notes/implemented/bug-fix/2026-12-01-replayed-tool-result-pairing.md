# Agent Note: Pair replayed tool results within the assistant turn

Status: implemented

English | [中文](2026-12-01-replayed-tool-result-pairing.zh.md)

## Problem

A tool result could survive history sanitization when its call ID appeared anywhere earlier in the transcript. A duplicate or late result could therefore add a response part without a call in the same turn, matching the failure mode reported in [#26038](https://github.com/CherryHQ/cherry-studio/issues/26038).

## Decision

A result consumes one matching call ID before the next user or assistant message. Keep the first matching result. The existing repair inserts a named placeholder for a call whose result is missing.

## Alternatives considered

- Deduplicate separately in each provider adapter. Both history adapters and durable compaction use the shared sanitizer, so an adapter-only repair leaves other consumers with malformed history.

## Consequences

Valid parallel results retain their order and content. Duplicate, unidentifiable and late results are removed from replay.

## Verification

- Regression — `ensureValidHistory.test.ts` covers duplicate results, missing IDs and late results across user and assistant boundaries. `adapter.test.ts` captures two calls and two matching responses in a Gemini SDK request.
