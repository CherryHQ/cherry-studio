# Agent Note: A busy agent turn was diagnosed as a network interruption

Status: implemented

English | [中文](2026-12-05-agent-session-busy-diagnosis.zh.md)

## Problem

A follow-up sent in a Work (Agent) conversation while the session still considers a previous turn active failed immediately with `RequestError` code `-32600` and `data.code = turn.agent_busy` ("another turn is already in progress"). The failure travels through `AiStreamManager` as an `AI stream error` with `failure.reason = execution_failed` and no provider HTTP status, so the renderer fell back to `error.diagnosis.stream` — "Response interrupted, check network stability or retry". Retrying repeats the same rejection, and the session stays unusable until the busy flag clears or the app restarts (reported in #26463 with three consecutive rejections; provider 401/403/429 entries in the same window suggest a failed turn left the session busy).

Two defects combined: the busy signal had no diagnosis of its own, and a `failed` delivery (`reply-delivery-failed`) kept the session busy permanently.

#28140 is the same wedge reached through a provider error instead of a native busy rejection: after an `agent generate error` (`AI_APICallError` wrapping `AI_TypeValidationError`/`ZodError` from gateway response-shape validation), the session stayed busy permanently — stop and slash commands were rejected with `AgentSessionEditError: busy`, and deleting the conversation was rejected by the archive busy guard, so recovery required restarting the app.

## Decision

A session-busy rejection is now a first-class `busy` diagnosis that wins over the transport buckets:

- `src/main/ai/utils/serializeError.ts` preserves the top-level `code`, so `-32600` survives the main→renderer boundary (`data` already carried `turn.agent_busy`).
- `src/shared/utils/errorCategory.ts` adds `busy` to `ERROR_CATEGORIES` and `isBusyErrorMessage()`, matching `turn.agent_busy`, `another turn is already in progress`, `session is still busy`, `still generating`, and `unavailable or busy`. It is checked before the `stream`/`network` branches.
- `src/renderer/utils/errorClassifier.ts` detects busy structurally (`code === -32600`, `data` contains `agent_busy`) as well as textually and returns `error.diagnosis.busy` with no settings redirect, before the `streamStage === 'response-stream'` → `stream` fallback.
- `src/shared/ai/executionFailure.ts` maps `busy` to the `internal` reason and feeds `code`/`data` into classification, so persistence never records `stream_interrupted` for it.
- `src/main/ai/streamManager/AiStreamManager.ts` tags busy serialized errors with `providerErrorCategory: 'busy'` and skips `streamStage = 'response-stream'` on both the pre-stream and in-stream error paths.
- `src/main/ai/agentSession/AgentSessionRuntimeService.ts` `markTurnTerminal` now terminalizes `failed` deliveries instead of early-returning, so a `reply-delivery-failed` turn releases `isSessionBusy` instead of wedging the session. The failed turn is retained (`retainedFailedTurns`, with its delivery error) so an explicit close retries its final persistence with the same reply ID instead of dropping it; when the turn never built a projection, close preserves the parts already stored by the terminal-error marker and attaches the delivery error if none is stored. An in-place busy retry retargets the runtime entry's branch anchor from the deleted rejected reply to its replacement before `beginTurn`, so the live connection is reused instead of closed.
- `src/renderer/pages/agents/useAgentChatRuntimeState.ts` Retry acknowledgement only evicts the exact cached entry it consumed, so a busy terminal event delivered before acknowledgement can publish the newly persisted row for the next Retry.
- `error.diagnosis.busy` copy (en + zh) tells the user the conversation is still busy with the previous turn and to wait or stop it before retrying; the toast presentation is `info` with a retry action.

## Alternatives considered

- Map busy onto `bad_request` or `server`: rejected because both point at provider settings or a later retry for a provider outage, while a busy session needs wait/stop semantics and no settings navigation.
- Leave busy in the `stream` bucket: rejected — that is the reported bug, sending users to check their network for a session-state condition.
- Auto-close the runtime connection when admission reports busy: rejected because a legitimately running previous turn would be killed; the explicit user Stop remains the reset path, and the busy message now names it.
- Silently re-queue a fresh turn that hits native busy as a follow-up: rejected because the user/assistant placeholder rows are already persisted at that point, so re-queuing risks duplicate user rows; the explicit busy message plus retry is the safer contract.

## Consequences

Busy rejections report "still busy — wait or stop, then retry" with a retry toast and no provider-settings redirect; transport errors keep their existing `stream`/`network` diagnoses. Failed deliveries settle to idle, so one failed turn no longer wedges the session busy. Once a failed turn terminalizes, the session is idle in every busy scope (foreground, archive, and edit), so user Stop, idle-required slash commands, and archive/delete accept again without an app restart; the same guards still reject genuinely live turns. The classifier still requires a busy signal (code, `agent_busy` data, or busy phrasing) alongside a bare `-32600`, so unrelated JSON-RPC invalid-request errors are unaffected.

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts src/renderer/utils/__tests__/errorClassifier.test.ts src/shared/ai/__tests__/executionFailure.test.ts`: 748 tests pass, including busy cases asserting `turn.agent_busy` / `another turn is already in progress` classify as `busy` and never as `stream`, even with `streamStage: 'response-stream'`.
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/agentSessionRuntimeState.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: 325 tests pass with `failed` deliveries now terminalizable.
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts src/renderer/pages/agents/__tests__/useAgentChatRuntimeState.test.tsx src/main/data/services/__tests__/LocalAgent.test.ts`: 275 tests pass.
- Regression — `pnpm vitest run AgentSessionRuntimeService.test.ts AgentSessionRuntimeService.handoff.test.ts AgentSessionRuntimeService.projection.test.ts`: 393 tests pass, including the #28140 cases: a failed delivery terminalizing releases foreground/archive/idle busy, keeps the reply retained for close-time persistence, lets user Stop close and persist it as `error`, and lets idle `/clear` run instead of rejecting `busy`.
- Regression — `pnpm vitest run ConversationOwnerDeletion.integration.test.ts AgentLifecycleService.workspace.test.ts ErrorBlock.test.tsx`: 263 pass, 1 skipped.
- Regression — `pnpm typecheck:node` and `pnpm typecheck:web` pass; `pnpm oxlint` passes on all changed files; `pnpm oxfmt` applied.
- Review follow-up (#29799): retained failed turns keep their delivery error and preserve already-stored parts on close when no projection exists; busy-retry dispatch retargets the branch anchor to the replacement reply; renderer Retry only evicts the exact cached entry it consumed. Covered by `AgentSessionRuntimeService.test.ts` (301), `AgentChatContextProvider.test.ts` (33), and `useAgentChatRuntimeState.test.tsx` (67) passing; the renderer case names the stale row again when the identity guard is removed.
