# Agent Note: A busy agent turn was diagnosed as a network interruption

Status: implemented

English | [中文](2026-12-05-agent-session-busy-diagnosis.zh.md)

## Problem

A follow-up sent in a Work (Agent) conversation while the session still considers a previous turn active failed immediately with `RequestError` code `-32600` and `data.code = turn.agent_busy` ("another turn is already in progress"). The failure travels through `AiStreamManager` as an `AI stream error` with `failure.reason = execution_failed` and no provider HTTP status, so the renderer fell back to `error.diagnosis.stream` — "Response interrupted, check network stability or retry". Retrying repeats the same rejection, and the session stays unusable until the busy flag clears or the app restarts (reported in #26463 with three consecutive rejections; provider 401/403/429 entries in the same window suggest a failed turn left the session busy).

Two defects combined: the busy signal had no diagnosis of its own, and a `failed` delivery (`reply-delivery-failed`) kept the session busy permanently.

## Decision

A session-busy rejection is now a first-class `busy` diagnosis that wins over the transport buckets:

- `src/main/ai/utils/serializeError.ts` preserves the top-level `code`, so `-32600` survives the main→renderer boundary (`data` already carried `turn.agent_busy`).
- `src/shared/utils/errorCategory.ts` adds `busy` to `ERROR_CATEGORIES` and `isBusyErrorMessage()`, matching `turn.agent_busy`, `another turn is already in progress`, `session is still busy`, `still generating`, and `unavailable or busy`. It is checked before the `stream`/`network` branches.
- `src/renderer/utils/errorClassifier.ts` detects busy structurally (`code === -32600`, `data` contains `agent_busy`) as well as textually and returns `error.diagnosis.busy` with no settings redirect, before the `streamStage === 'response-stream'` → `stream` fallback.
- `src/shared/ai/executionFailure.ts` maps `busy` to the `internal` reason and feeds `code`/`data` into classification, so persistence never records `stream_interrupted` for it.
- `src/main/ai/streamManager/AiStreamManager.ts` tags busy serialized errors with `providerErrorCategory: 'busy'` and skips `streamStage = 'response-stream'` on both the pre-stream and in-stream error paths.
- `src/main/ai/agentSession/AgentSessionRuntimeService.ts` `markTurnTerminal` now terminalizes `failed` deliveries instead of early-returning, so a `reply-delivery-failed` turn releases `isSessionBusy` instead of wedging the session.
- `error.diagnosis.busy` copy (en + zh) tells the user the conversation is still busy with the previous turn and to wait or stop it before retrying; the toast presentation is `info` with a retry action.

## Alternatives considered

- Map busy onto `bad_request` or `server`: rejected because both point at provider settings or a later retry for a provider outage, while a busy session needs wait/stop semantics and no settings navigation.
- Leave busy in the `stream` bucket: rejected — that is the reported bug, sending users to check their network for a session-state condition.
- Auto-close the runtime connection when admission reports busy: rejected because a legitimately running previous turn would be killed; the explicit user Stop remains the reset path, and the busy message now names it.
- Silently re-queue a fresh turn that hits native busy as a follow-up: rejected because the user/assistant placeholder rows are already persisted at that point, so re-queuing risks duplicate user rows; the explicit busy message plus retry is the safer contract.

## Consequences

Busy rejections report "still busy — wait or stop, then retry" with a retry toast and no provider-settings redirect; transport errors keep their existing `stream`/`network` diagnoses. Failed deliveries settle to idle, so one failed turn no longer wedges the session busy. The classifier still requires a busy signal (code, `agent_busy` data, or busy phrasing) alongside a bare `-32600`, so unrelated JSON-RPC invalid-request errors are unaffected.

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts src/renderer/utils/__tests__/errorClassifier.test.ts src/shared/ai/__tests__/executionFailure.test.ts`: 432 tests pass, including new busy cases asserting `turn.agent_busy` / `another turn is already in progress` classify as `busy` and never as `stream`, even with `streamStage: 'response-stream'`.
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/agentSessionRuntimeState.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: 264 tests pass with `failed` deliveries now terminalizable.
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts src/main/ai/agentSession/__tests__/agentSessionRuntimeState.test.ts`: 449 tests pass.
- Regression — `pnpm oxlint` passes on all changed files; `pnpm oxfmt` applied.
