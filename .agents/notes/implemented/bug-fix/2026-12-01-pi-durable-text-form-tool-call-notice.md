# Agent Note: Surface no-tool-executed notice for text-form tool calls in Pi Durable

Status: implemented

English | [中文](2026-12-01-pi-durable-text-form-tool-call-notice.zh.md)

## Problem

With the `pi-durable` runtime and a local model that never emits structured `tool_calls`, the model writes a JSON tool call as plain text in its reply and narrates fabricated command output ([Issue #26028](https://github.com/CherryHQ/cherry-studio/issues/26028)). Although the request carries the full tool schema, Pi Durable only executes structured calls, so nothing runs — yet every interactive and non-interactive product surface presented that prose identically to a completed tool run.

## Decision

Record one product-only fact — `providerMetadata.cherry.toolExecutionNotice = 'no-tool-executed'` — on the first visible text part of the committed final answer. Interactive message rendering displays a localized warning alert above that text part; non-interactive text egress (cross-session delivery result rows, scheduled task results, and channel replies) prepends the localized notice once, and `AgentSessionDeliveryService` defers delivery finalization while pending reply settlement finishes. The notice is never written into the native `pi-durable` transcript, and `readSessionHistory` strips `toolExecutionNotice` when projecting product history onto a fresh native binding.

Emit the notice only when all four conservative conditions hold so normal prose, real tool runs, and illustrative discussions stay unaffected:

- The native run completed normally and recorded zero executed or attempted structured tool calls or tool results across the entire run (`paused`, truncated, and errored turns are excluded).
- Tools were actually offered at the historical request that produced the committed answer, resolved from positional `pi.system` / `contextSources.tools` entries (including inherited offers and post-`beforeRequest` effective declarations) rather than current settings on recovery.
- The final visible assistant text (excluding thinking/reasoning blocks) contains a standalone complete JSON object — raw or inside a plain or `json` fenced code block — whose `name` or `tool` field matches an offered tool name (case-sensitive) and whose `arguments` field is a plain JSON object.
- The owning user input(s) are not an explicit example, format-demonstration, quotation, or no-execution request.

## Alternatives considered

- Parsing the text-form JSON call and executing it — widens the execution surface and runs untrusted model prose with no structured tool-call contract or approval path.
- Adding a new message part type or layout element — `providerMetadata.cherry` already carries per-part product metadata without shifting part identity or requiring every part consumer to handle a new union member.
- Adding a prompt instruction telling the model not to fabricate tool output — prompt text is not a product contract and cannot change what product surfaces show when a model ignores it.
- Failing the turn with an error — the model produced a completed text answer rather than a runtime or transport failure, only without executing any tool.

## Consequences

The classifier inspects only final visible assistant text and the owning user input(s), so identical answers to `"run pwd"` and `"show me the JSON for running pwd, do not run it"` are separated by input heuristics; novel example or no-execution phrasings outside those patterns can still receive the notice. Unclosed code fences, XML tool tags, non-JSON fences, stringified `arguments`, field aliases, and prose-only fabricated claims remain intentionally undetected.

Exports, doctor diagnostics, notification previews, MCP evidence, and other runtimes are out of scope and tracked separately. Making a non-tool-calling local model emit real structured `tool_calls` is outside this fix.

## Verification

- Regression — `packages/agent-runtime-pi-durable/tests/replyHistory.test.ts` (5 passed): `resolves inherited historical tool offers, disables tools on later turns, and proves zero vs non-zero tool activity per run` and `uses effective post-beforeRequest tool declarations via runtime.readReply`.
- Regression — `src/shared/data/types/__tests__/uiParts.test.ts` (42 passed): `accepts toolExecutionNotice when set to no-tool-executed and rejects arbitrary strings` and `writes toolExecutionNotice onto a TextUIPart while preserving text, state, and existing metadata`.
- Regression — `src/main/ai/runtime/piDurable/PiDurableRuntimeConnection.native.test.ts` (134 passed, 1 Windows-only skipped): `Case 1 (%s): marks fabricated text-form tool calls and prepends notice on delivery` (`standalone`, `fenced`), `Case 2: executes real write tool calls without regressing or emitting a false notice`, `Case 3: enforces conservative classification, example exclusion, and non-success terminal gates`, and `Case 4: isolates runs across turns, recovers with historical offers after tool removal, and keeps native transcript clean`.
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.projection.test.ts` (`applies toolExecutionNotice when Stop races a completed Durable run`, `holds delivery settlement for a followed completed reply and decorates it once drained`, `applies toolExecutionNotice during native-run-complete before subsequent turn events proceed`), `AgentSessionDeliveryService.test.ts` (`defers delivery finalization while reply settlement is pending and finalizes once released`), and `sessionHistory.test.ts` (`strips product toolExecutionNotice from reference history while keeping assistant text and other metadata`).
- Regression — `src/main/ai/agents/__tests__/runAgentTask.test.ts` (`starts task execution result with the no-tool-executed notice when flagged and leaves unflagged replies unchanged`) and `src/main/ai/streamManager/listeners/__tests__/ChannelAdapterListener.test.ts` (`prepends the no-tool-executed notice once before sanitizing final channel delivery without affecting live updates`); 10-file `main` run: 793 passed, 1 Windows-only skipped.
- Regression — `src/renderer/components/chat/messages/blocks/__tests__/MessagePartsRenderer.test.tsx` (112 passed): `renders the localized no-tool-executed alert above a flagged assistant text part and omits it otherwise`.
