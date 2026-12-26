# Agent Note: Reasoning without answer ends as retryable error

Status: implemented

English | [中文](2026-11-29-reasoning-without-answer-terminal-error.zh.md)

## Problem

Issue #19314 reports ordinary chat where DeepSeek V4 Pro, DeepSeek Flash variants, and Doubao Seed 2.1 Pro finish the visible reasoning phase but leave the final-answer area blank until the user regenerates. Logs near affected turns contain `AI stream error`, `streamOpen IPC failed TOPIC_BUSY`, and `net::ERR_CERT_DATABASE_CHANGED`, without an established causal signal. A later occurrence holds 27 thinking-only assistant messages plus empty parts while status stays pending.

## Decision

A clean stream end carrying reasoning content but no user-visible answer is a terminal error, not `success`. The shared owner in `@shared/data/types/uiParts` defines `hasRenderableTurnContent` (any visible/actionable turn output, reasoning included), `hasRenderableAnswer` (non-empty text or visible tool/file/data cards; reasoning alone never counts; `step-start` / `source-*` step boundaries, citations and hidden `data-*` timeline markers such as `data-compaction-anchor`, `data-clear`, `data-knowledge-scope`, `data-agent-task-event`, `data-citation`, `data-conversation-reset`, `data-agent-session-fork`, and transient `data-retry` never count) and `isReasoningWithoutAnswer`. `PersistenceBackend` and the renderer predicate delegate to it. There is one empty-turn owner: `PersistenceListener.onDone` downgrades a turn with no renderable content or with reasoning-but-no-answer to `error` using the established `turn.no_content` terminal sentinel (`error.turn.no_content` in all locales), and `AiStreamManager.dispatchToListeners` propagates that downgrade as `onError` to later listeners — no separate manager guard or second error vocabulary. Explicit control-only turns (`allowEmptySuccess`, such as `/compact`) stay exempt. Tool-only agent turns and file attachments still succeed because they carry a renderable answer. `useChatWriteActions` and `MessageService.resetAssistantForRetry` share the same `hasRenderableAnswer` eligibility, so legacy reasoning-only `success` rows (including `step-start` boundaries and blank text) retry in place via `retryMessageId` instead of being rejected as "not failed". `ERR_CERT_DATABASE_CHANGED` is explicit in `NETWORK_ERROR_CODES.tls_cert`; the existing `ERR_CERT_*` classifier already maps it to `proxy`.

## Alternatives considered

- Parse tools out of `reasoning_content`: rejected for this issue because that is the Agent DSML gap (#19312, `deepseekDsmlParserPlugin` text-only); this fix must fail visibly instead of inventing tool calls.
- A separate `AiStreamManager` guard with its own `empty_response_after_reasoning` error: rejected after main landed the unified empty-turn downgrade (#21340); reasoning-without-answer now folds into that single `turn.no_content` owner instead of competing with it. Completely empty turns are handled by that same owner, with explicit control-only turns exempt via `allowEmptySuccess`.
- Persist reasoning-only as `success` with an empty text placeholder: rejected because it preserves the silent blank bubble this repair removes.

## Consequences

Reasoning-only terminal turns persist as `error` with a `data-error` part and render the error block with retry instead of a blank bubble. Tool-only agent turns and file attachments still succeed; empty turns downgrade through the same owner unless explicitly exempted as control-only. Legacy reasoning-only `success` rows retry in place. Certificate database changes classify as retryable proxy/tls-cert failures.

## Verification

- Regression — `src/shared/data/types/__tests__/uiParts.test.ts`: shared `hasRenderableAnswer` / `isReasoningWithoutAnswer`; `step-start`, `source-*`, and hidden markers are blank, tool/file parts count as answers.
- Regression — `src/main/ai/streamManager/persistence/__tests__/PersistenceBackend.test.ts`: `hasRenderableAnswer` / `isReasoningWithoutAnswer` delegation; reasoning plus `step-start` is blank, tool/file parts count as answers.
- Regression — `src/main/ai/streamManager/listeners/__tests__/PersistenceListener.test.ts`: `onDone` with reasoning-only (including `step-start` boundary) persists as `error` with the `turn.no_content` sentinel.
- Regression — `src/main/data/services/__tests__/MessageService.test.ts`: `resetAssistantForRetry` retries legacy reasoning-only `success` in place and still rejects visible-answer `success`.
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`: a streamed reasoning-only turn (`reasoning-*` chunks plus a `start-step` boundary, then `finish`) downgrades through the manager — persisted as `error`, observer receives `onError` (`turn.no_content`) instead of `onDone`, execution ends `error`.
- Regression — `src/main/services/network/__tests__/probes.test.ts` and `src/shared/utils/__tests__/errorCategory.test.ts`: `ERR_CERT_DATABASE_CHANGED` maps to `tls_cert`/`proxy`.
- Regression — `src/renderer/utils/message/__tests__/partsHelpers.test.ts`, `src/renderer/pages/home/hooks/__tests__/useChatWriteActions.test.tsx` (including legacy reasoning-only in-place retry), and `src/renderer/services/aiTransport/__tests__/StreamDispatchService.test.ts`: renderer predicate and existing regenerate contracts pass.
- Regression — `pnpm exec oxlint` on all touched source files: clean.
