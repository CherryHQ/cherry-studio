# Agent Note: A busy agent turn was diagnosed as a network interruption

Status: implemented

English | [中文](2026-12-05-agent-session-busy-diagnosis.zh.md)

## Problem

A follow-up sent in a Work (Agent) conversation while the session still considers a previous turn active failed immediately with `RequestError` code `-32600` and `data.code = turn.agent_busy` ("another turn is already in progress"). The failure travels through `AiStreamManager` as an `AI stream error` with `failure.reason = execution_failed` and no provider HTTP status, so the renderer fell back to `error.diagnosis.stream` — "Response interrupted, check network stability or retry". Retrying repeats the same rejection, and the session stays unusable until the busy flag clears or the app restarts (reported in #26463 with three consecutive rejections; provider 401/403/429 entries in the same window suggest a failed turn left the session busy).

Two defects combined: the busy signal had no diagnosis of its own, and a `failed` delivery (`reply-delivery-failed`) kept the session busy permanently.

## Decision

A session-busy rejection is now a first-class `busy` diagnosis that wins over the transport buckets:

- `src/main/ai/utils/serializeError.ts` preserves the top-level `code`, so `-32600` survives the main→renderer boundary (`data` already carried `turn.agent_busy`).
- `src/shared/utils/errorCategory.ts` adds `busy` to `ERROR_CATEGORIES` and `isBusyErrorMessage()`, matching `turn.agent_busy`, `another turn is already in progress`, `session is still busy`, `still generating`, and `unavailable or busy`. It is checked before the `stream`/`network` branches, but generic phrasing only counts without a structured HTTP status; the structural `agent_busy` code remains authoritative.
- `src/renderer/utils/errorClassifier.ts` detects busy structurally (`code === -32600`, `data` contains `agent_busy`) as well as textually and returns `error.diagnosis.busy` with no settings redirect. Historical note: the #26463 report came from a build whose fallback rendered the busy failure as `error.diagnosis.stream`; the classifier on the base this change froze on had no automatic `streamStage === 'response-stream'` → `stream` conversion, so the busy branch (not a fallback removal) is what keeps the diagnosis correct.
- `src/shared/ai/executionFailure.ts` maps `busy` to the `internal` reason and feeds `code`/`data` into classification, so persistence never records `stream_interrupted` for it. A statusless busy failure stays a `runtime`-sourced failure, and a real HTTP status overrides a declared `busy` tag.
- `src/main/ai/streamManager/AiStreamManager.ts` tags busy serialized errors with `providerErrorCategory: 'busy'` and skips `streamStage = 'response-stream'` on both the pre-stream and in-stream error paths. It never overwrites an authoritative provider category or HTTP status with generic busy wording; only statusless or structurally proven (`agent_busy` / `-32600`) busy signals are tagged.
- `src/main/ai/agentSession/AgentSessionRuntimeService.ts` `markTurnTerminal` now terminalizes `failed` deliveries instead of early-returning, so a `reply-delivery-failed` turn releases `isSessionBusy` instead of wedging the session. The retained failed turn keeps its delivery-failure diagnostic, and the close-time retry attaches it like the normal close path instead of overwriting it with bare projected parts. Until that close-time write lands, the retained reply stays visible to backup/restore write gates (`entryCanWrite`/`drainInFlight`) even though the session itself is idle.
- `error.diagnosis.busy` copy (en + zh) tells the user the conversation is still busy with the previous turn and to wait or stop it before retrying; the toast presentation is `info` with a retry action.

## Alternatives considered

- Map busy onto `bad_request` or `server`: rejected because both point at provider settings or a later retry for a provider outage, while a busy session needs wait/stop semantics and no settings navigation.
- Leave busy in the `stream` bucket: rejected — that is the reported bug, sending users to check their network for a session-state condition.
- Auto-close the runtime connection when admission reports busy: rejected because a legitimately running previous turn would be killed; the explicit user Stop remains the reset path, and the busy message now names it.
- Silently re-queue a fresh turn that hits native busy as a follow-up: rejected because the user/assistant placeholder rows are already persisted at that point, so re-queuing risks duplicate user rows; the explicit busy message plus retry is the safer contract.

## Consequences

Busy rejections report "still busy — wait or stop, then retry" with a retry toast and no provider-settings redirect; transport errors keep their existing `stream`/`network` diagnoses. Failed deliveries settle to idle, so one failed turn no longer wedges the session busy. The classifier still requires a busy signal (code, `agent_busy` data, or busy phrasing) alongside a bare `-32600`, so unrelated JSON-RPC invalid-request errors are unaffected. Generic busy phrasing without the structural signal only counts when no HTTP status is present, so provider 400/503 errors quoting busy wording keep their status diagnosis and are never treated as never-admitted replies. A Work Retry is bound to its own turn's persisted ids from the admission ack, so a concurrent turn's busy finish cannot redirect it to another input, and a blocked retry surfaces its actual reason instead of a fabricated busy error.

## Verification

- Regression — `pnpm vitest run src/shared/utils/__tests__/errorCategory.test.ts src/shared/utils/__tests__/errorCategoryServiceTier.test.ts src/renderer/utils/__tests__/errorClassifier.test.ts src/shared/ai/__tests__/executionFailure.test.ts src/renderer/services/__tests__/toast.test.ts`: 869 tests pass, including busy cases (`turn.agent_busy` never `stream`, provider 503/400 status wins over generic busy wording, statusless busy stays `runtime`-sourced), structured `insufficient_quota` codes staying `quota` at 429, and a rebuilt toast keeping the new failure's own recovery action.
- Regression — `pnpm vitest run src/renderer/pages/agents/__tests__/useAgentChatRuntimeState.test.tsx`: 87 tests pass, including the production queued-retry shape (`injected` ack carrying the predecessor's execution), cross-turn queued-retry binding, fast repeated busy rejection identity retention, and blocked-retry reason preservation.
- Regression — `pnpm vitest run src/main/data/services/__tests__/LocalAgent.test.ts`: busy-rejected row reuse, no reuse while a sibling branch is selected, and admitted-partial and provider-503 replies are never dropped as never-admitted.
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`: 37 tests pass, including a `failed` delivery that becomes terminalizable and retained for close retry while remaining visible to the backup drain after `markTurnTerminal` releases foreground-busy.
- Regression — `pnpm vitest run src/main/ai/streamManager/__tests__/AiStreamManager.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: 507 tests pass.
- Regression — `pnpm typecheck:node` and `pnpm typecheck:web` pass; `pnpm i18n:check`, `pnpm docs:check-notes`, `pnpm oxlint`, and `pnpm oxfmt --check` pass on the changed files.
