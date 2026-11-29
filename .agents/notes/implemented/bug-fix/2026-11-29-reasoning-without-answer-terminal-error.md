# Agent Note: Reasoning without answer ends as retryable error

Status: implemented

English | [中文](2026-11-29-reasoning-without-answer-terminal-error.zh.md)

## Problem

Issue #19314 reports ordinary chat where DeepSeek V4 Pro, DeepSeek Flash variants, and Doubao Seed 2.1 Pro finish the visible reasoning phase but leave the final-answer area blank until the user regenerates. Logs near affected turns contain `AI stream error`, `streamOpen IPC failed TOPIC_BUSY`, and `net::ERR_CERT_DATABASE_CHANGED`, without an established causal signal. A later occurrence holds 27 thinking-only assistant messages plus empty parts while status stays pending.

## Decision

A clean stream end carrying reasoning content but no user-visible answer is a terminal error, not `success`. `PersistenceBackend` owns `hasRenderableAnswer` (non-empty text or any non-reasoning tool/file/data part; `data-retry` excluded), `isReasoningWithoutAnswer`, and the shared retryable `emptyAnswerError` (`EmptyResponseError`, `streamStage: response-stream`, `isRetryable: true`, `providerErrorCategory: stream`). `AiStreamManager.runExecutionLoop` routes reasoning-without-answer to `onExecutionError` instead of `onExecutionDone`. `PersistenceListener.onDone` applies the same fallback for direct callers. Empty turns without reasoning keep the existing `done` path so agent control flows are unchanged. `useChatWriteActions` treats legacy reasoning-only `success` rows as failed for in-place `retryMessageId` retry. `ERR_CERT_DATABASE_CHANGED` is explicit in `NETWORK_ERROR_CODES.tls_cert`; the existing `ERR_CERT_*` classifier already maps it to `proxy`.

## Alternatives considered

- Parse tools out of `reasoning_content`: rejected for this issue because that is the Agent DSML gap (#19312, `deepseekDsmlParserPlugin` text-only); this fix must fail visibly instead of inventing tool calls.
- Treat completely empty turns as errors: rejected because agent control flows close streams with no parts and existing `AiStreamManager` contracts expect `done`; only reasoning-without-answer converts.
- Persist reasoning-only as `success` with an empty text placeholder: rejected because it preserves the silent blank bubble this repair removes.

## Consequences

Reasoning-only terminal turns persist as `error` with a `data-error` part and render the error block with retry instead of a blank bubble. Tool-only agent turns, file attachments, and empty agent control turns still succeed. Legacy reasoning-only `success` rows retry in place. Certificate database changes classify as retryable proxy/tls-cert failures.

## Verification

- Regression — `src/main/ai/streamManager/persistence/__tests__/PersistenceBackend.test.ts`: `hasRenderableAnswer`, `isReasoningWithoutAnswer`, and `emptyAnswerError` shape; reasoning-only is blank, tool/file parts count as answers.
- Regression — `src/main/ai/streamManager/listeners/__tests__/PersistenceListener.test.ts`: `onDone` with reasoning-only persists as `error` with `EmptyResponseError`.
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`: all 185 tests pass with the guard narrowed to reasoning-without-answer.
- Regression — `src/main/services/network/__tests__/probes.test.ts` and `src/shared/utils/__tests__/errorCategory.test.ts`: `ERR_CERT_DATABASE_CHANGED` maps to `tls_cert`/`proxy`.
- Regression — `src/renderer/utils/message/__tests__/partsHelpers.test.ts`, `src/renderer/pages/home/hooks/__tests__/useChatWriteActions.test.tsx`, and `src/renderer/services/aiTransport/__tests__/StreamDispatchService.test.ts`: renderer predicate and existing regenerate contracts pass.
- Regression — `pnpm exec oxlint` on all touched source files: clean.
