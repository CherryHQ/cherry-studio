# Agent Note: Attach session context to message error reports

Status: implemented

English | [中文](2026-11-29-error-report-session-context.zh.md)

## Problem

Error reports could include the affected conversation's last 24 hours and any persisted traces in the same time range. The relevant history could be older, and the failed HTTP exchange was often absent when developer mode was off.

## Decision

The [existing opt-in](../bug-fix/2026-11-20-problem-report-chat-consent.md) attaches the saved branch up to the selected failed message and whatever provider exchanges Cherry captured for that execution. The main process checks the message's ownership and error status. Older history remains eligible within the archive budget, with space reserved for provider exchanges and a recent message.

The main process collects standard Trace spans by default. Outside developer mode, the persisted projection contains execution metadata. Developer mode exposes the Trace viewer. Request and response bodies are associated with HTTP spans and remain in memory. Successful executions release their capture. Failed exchanges remain available until the same message is retried, local traces are cleared, or the app restarts. The internal gateway uses the owning Agent reply for correlation.

## Alternatives considered

- A parallel capture and retention pipeline would duplicate Trace instrumentation and execution correlation.
- Enabling verbose third-party SDK tracing for all users would retain prompts, tool content, and raw HTTP data outside the report's capture boundary.
- Exporting native history files would depend on each runtime's storage format and could collect other branches or local tool data.

## Consequences

On opt-in, the report includes the selected failure’s HTTP spans from TraceStorageService alongside the saved conversation branch. The report excludes the broad Trace archive and verbose log levels that can contain request data. Prefilled errors use the safe provider summary. The attachment removes structured HTTP credentials and sanitizes persisted error text. Prompts and tool content remain part of the opt-in. The manifest identifies an unavailable attachment, and individual exchanges identify unavailable or incomplete bodies. Provider calls outside Cherry's transport cannot supply captured HTTP bodies. Failed submissions retain the archive for retry and local save.

## Verification

- AC1 — `DiagnosticUploadPanel.test.tsx`, `ErrorDetailModal.test.tsx` report handoff, and Electron opt-out ZIP verified the unchecked control, error identity, and absence of history, body attachments, and traces.
- AC2 — `DiagnosticBundleService.test.ts` verified the archive for both conversation types, including old history and refusal to attach an unrelated topic. Electron ZIPs contained the selected ordinary Chat and Pi Agent conversations.
- AC3 — In Electron with developer mode off, ordinary Chat and Pi Durable Agent sent a request to a local HTTP 400 fixture. Each ZIP contained the matching outbound body and redacted response. `customFetch.test.ts` verified parallel executions and an older failure across a retry.
- AC4 — `customFetch.test.ts` verified partial responses and complete large bodies. `DiagnosticBundleService.test.ts` verified unavailable context, package preservation, and reuse on retry.
- AC5 — `customFetch.test.ts` verified retention across later requests and elapsed time, credential redaction, unchanged response bytes, and upstream cancellation. Electron ZIP inspection verified that credentials embedded in native error text were removed.
- AC6 — With developer mode off, the local Electron HTTP 400 fixture produced JSONL Trace files containing metadata. The Chat and Pi Durable opt-in ZIPs contained the corresponding HTTP span with its request and redacted response. The opt-out ZIP contained no Trace attachment. Switching developer mode exposed the viewer and loaded the already-collected HTTP span. `TraceStorageService.test.ts` asserts that default persistence strips bodies and event payloads.
