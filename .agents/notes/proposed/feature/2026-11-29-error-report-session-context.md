# Agent Note: Attach session context to message error reports

Status: proposed

English | [中文](2026-11-29-error-report-session-context.zh.md)

## Problem

The report opened from a message error can include the affected conversation's last 24 hours when the user opts in. Persisted traces are collected by time range, and provider HTTP body tracing requires developer mode. A report may therefore include earlier or unrelated requests while missing the exchange that failed. A conversation that began more than 24 hours earlier can also lose the context needed to reproduce the error.

## Proposal

Keep the [existing opt-in](../../implemented/bug-fix/2026-11-20-problem-report-chat-consent.md) for sensitive attachments. In the report opened from a message error, explain that this option includes the conversation history and the failed turn's model requests and responses. Pass the topic and source message IDs through the report flow. The main process validates that the message belongs to the topic or Agent session and resolves the specific execution attempt from that identity.

Use Cherry's saved message history along the branch ending at the selected error. Include history older than 24 hours when it fits the bundle budget. Exclude sibling branches and messages added after the error. Reserve space for the failed exchange and the newest messages when the bundle reaches its limit, and record omissions in the manifest.

Collect the standard Trace in the main process by default. Developer mode controls the visibility of that Trace in the frontend. Associate provider HTTP spans with the owning topic, source message and execution attempt, including retries and tool continuations. Reuse the existing provider transport instrumentation after outgoing transforms and before response parsing. Keep bounded body previews on the matching Trace spans in memory, release them after a successful attempt, and expire failed previews after 24 hours or an application restart. Persist only trace metadata suitable for default collection. Report unavailable, partial or truncated bodies explicitly, and preserve streaming and cancellation.

Cover built-in AI SDK calls and native Agent calls that use Cherry's internal gateway, including Pi, Pi Durable, and Claude Code in gateway mode. Route gateway calls using trusted session and turn metadata. For a native runtime that calls a provider outside Cherry's transport, retain its Cherry-visible history and mark the HTTP bodies unavailable until its runtime exposes an appropriate capture interface.

For message error reports, DiagnosticBundleService reads the matched failed execution spans after opt-in and sends them with the conversation history. Include provider bodies only through this explicitly selected attachment. Exclude the broad persisted trace export on this path, since it can contain raw bodies from other turns and sessions. The attachment excludes headers and credential-bearing fields and never goes through application logs or automatic telemetry. A failed upload retries the same archive under the existing report lifecycle.

## Alternatives considered

- A parallel capture and retention pipeline would duplicate the Trace transport and execution correlation.
- Enabling verbose third-party SDK tracing for all users would persist prompts, tool content, and raw HTTP data outside the report's capture boundary.
- Exporting native history files would couple the bundle to each runtime's storage format and may include unrelated branches or local tool data beyond the selected conversation.

## Acceptance criteria

- AC1 — A report from a message error offers an unchecked option that explains both the conversation and HTTP attachments. Leaving it unchecked uploads neither attachment nor the broad trace archive. (verification: renderer and unit, owner: diagnostics implementation)
- AC2 — An opted-in archive contains the selected error's saved message branch, including messages older than 24 hours when space permits, and excludes later messages, sibling branches, and other conversations. A mismatched message and topic cannot produce an attachment. (verification: unit, owner: diagnostics implementation)
- AC3 — With developer mode off, a simulated provider error produces an archive with the final outgoing request body and the received response body for the selected failed attempt. Retries, parallel turns, and reporting an older error preserve the association. (verification: Electron and unit, owner: provider transport implementation)
- AC4 — A truncated stream, a missing response, an evicted capture, or a provider call outside Cherry's transport has an explicit attachment status. The report remains submittable and retries reuse its archive. (verification: unit, owner: diagnostics implementation)
- AC5 — Diagnostic capture obeys its byte and retention bounds, excludes credential fields from the attachment, and leaves stream delivery and cancellation behavior intact. (verification: unit, owner: provider transport implementation)
- AC6 — With developer mode off, normal execution produces a Trace without exposing the frontend viewer. Default trace files exclude raw payloads, and the diagnostic attachment includes only spans for the identified failed execution. (verification: Electron and unit, owner: observability implementation)

## Risks

Prompts, tool input or output, and response text can contain secrets even after structured credential fields are removed. The upload option must disclose that it attaches this content. Capturing before the user opens the report requires local retention, with the proposed 24-hour expiry and hard byte bounds limiting exposure. Native runtime providers beyond the Cherry transport need separately verified support.
