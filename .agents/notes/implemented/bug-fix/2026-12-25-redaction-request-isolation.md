# Agent Note: Isolate privacy redaction by provider call

Status: implemented

English | [中文](2026-12-25-redaction-request-isolation.zh.md)

## Problem

The [privacy redaction contract](../../proposed/feature/2026-12-23-privacy-redaction.md) covers outbound text and local restoration. In Electron, a request marked as redacted still sent the system email in Responses instructions. A later tool step sent locally restored arguments back to the provider. After clearing context, an echoed literal could resolve to an old email. An expired audit could still reveal its original.

## Decision

Collect readable fields on every provider call, including instructions and tool history. Reserve literal tokens across all fields before allocating replacements. The session owns token numbering. Each call can restore only its own replacements and finalizes its audit once, including on interruption. Count a completed tool call once even when argument deltas preceded it.

Treat an incomplete rule scan as a failure. Strict mode blocks transmission. Fail-open mode keeps known replacements and reports degradation. Use the complete rule match and the matched value's offsets for assignments.

Write hits in bounded batches within the request transaction. Store only the scheme and mask in connection previews. Apply retention to reads and reveals immediately. Main also removes expired rows on startup, hourly and when the preference changes.

## Alternatives considered

Clearing the session map on a UI event would miss reopened chats and could break an in-flight reply. A cleanup timer alone leaves expired values accessible between sweeps. A single bulk insert exceeded SQLite's parameter limit with 3,000 distinct hits.

## Consequences

Opaque provider data stays intact. A literal can force a fresh token for a known value. Fail-open can send an unscanned suffix. Summary totals and charts share UTC calendar dates, including today. Retention still uses elapsed time.

## Verification

- Regression — `redaction.aimock.integration.test.ts` checks the provider request body, streamed reply and replayed tool history through `AiService`.
- Regression — `privacyRedactionFeature.test.ts` covers overlapping replies, literal collisions, interrupted streams and incomplete scans.
- Regression — `engine.test.ts` checks full matches and quoted assignment values.
- Regression — `RedactionAuditService.test.ts` exercises 3,000 hits, date boundaries, reveal restrictions and cleanup with production migrations.
- Regression — Electron with a local provider confirmed masked instructions and tool replay, preserved literals, one audit per interrupted call and removal after shortening retention.
