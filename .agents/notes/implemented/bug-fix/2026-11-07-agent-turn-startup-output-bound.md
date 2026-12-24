# Agent Note: Bound Agent turns before meaningful output

Status: implemented

English | [中文](2026-11-07-agent-turn-startup-output-bound.zh.md)

## Problem

Agent turns could sit with zero model output for minutes. The only bound was a 120-minute per-item idle timer applied after source acquisition, so acquisition could wait indefinitely. Its expiry surfaced as `paused` rather than a visible timeout error.

The [chat stream idle decision](2026-10-29-chat-stream-idle-bound.md) continues to own the long inter-item allowance. This decision adds a separate startup bound for gated Agent executions without shortening that allowance for productive streams or other callers.

## Decision

`AiStreamManager` gives first meaningful output a 90-second budget only for `runtime.kind === 'agent-session'` with no explicit `requestOptions.timeout`. The monotonic epoch is the execution's `startedAt`, including elapsed time before the execution loop arms the deadline. Acquisition and consumption race the abort signal; late sources are cancelled without consumption, and non-cooperative cancellation cannot delay the visible failure.

An explicit meaningful-output whitelist accepts nonempty untrimmed text/reasoning and tool-input deltas; tool input, approval control and result events, including valid empty inputs/results; nonempty `data-agent-plan` updates (excluding `removed: true`, empty objects, empty `entries`, and blank entry/markdown content); and usable file/source URLs or document titles. Message sources apply the corresponding checks to both authoritative snapshots and live `AgentPartChange` events (`part-append`, `part-correct`, `part-add`, and `part-put`), while ignoring `part-open`, `part-finish`, empty payloads, other `data-*` parts, `input-streaming` without input, and projection-only `approval-requested` parts. Administrative controls, boundaries, empty starts/skeletons, other `data-*` parts and heartbeats do not retire startup. Normal empty completion remains success. Meaningful output permanently retires startup and leaves the existing idle policy in place.

When native Agent inference crosses the in-process gateway (either the HTTP proxy stream or object transports), upstream progress that cannot be represented on the wire (partial tool arguments) is reported in-process to the execution holding the startup deadline. Gateway and execution share the same output predicate, so protocol buffering cannot time out a productive model. Runtimes that emit model progress without projecting visible message parts (specifically Codex main-thread `item/reasoning/summaryTextDelta`, `item/reasoning/textDelta`, and nonempty completed `reasoning` items) emit `model-progress` to `AgentSessionRuntimeService`, which calls the same `notifyUpstreamOutput` entry point. In-turn Codex automatic `contextCompaction` emits `compaction-complete` with a `done` anchor instead of host-authored `'Conversation context compacted.'` text so post-compaction notices cannot disarm the deadline. Preparatory inference — the compaction summary running before the reply — therefore does not disarm the deadline: progress arriving while connection or compaction preparation suspends the budget is ignored (for upstream notifications, runtime `model-progress`, and message-source live/snapshot output), and ending preparation resumes the remaining budget.

Connection setup, compaction and pending approvals suspend the remaining startup budget. All overlapping and repeated preparation phases share an aggregate 120-minute cap; ending preparation resumes the remainder rather than granting a fresh budget, and exhausting the cap resumes countdown even if preparation remains active. The preparation sink is optional and in-process. An authoritative `approval-requested` snapshot contributes suspension-only tool-call bookkeeping: it does not count as output, publish an approval, change approval timers or create pending/published approval anchors. The existing control-chunk path remains the only approval publication path.

Owned startup expiry surfaces as an error with `request_timeout`, using the existing visible error and manual recovery path, with no automatic retry. Genuine user cancellation and already-observed provider errors retain their classification. A synchronous terminal claim prevents late publication and duplicate terminal dispatch. Home and internal prompt streams retain the 120-minute fallback; the gateway's 20-minute override and other explicit overrides retain their existing behavior.

## Alternatives considered

- SDK `chunkMs`: measures SDK chunks rather than meaningful output and cannot uniformly cover native connection/source acquisition.
- Shorten the shared idle constant: interrupts legitimate long reasoning and post-output waits across other callers.
- Change the gateway's 20-minute constant: misses ordinary Agent turns and changes a separate explicit policy.
- Renderer-only affordance: cannot bound Main-owned acquisition, persist the failure or settle a turn after its window closes.
- Per-provider settings: add configuration and provider-specific policy without fixing the common execution boundary.

## Consequences

Silent pre-output reasoning and heartbeats are indistinguishable from a stall at this layer. A legitimate slow reasoning phase can now fail visibly and needs a manual retry. Preparation has a finite aggregate exemption. Native closing/admission barriers remain owned by the runtime and are not cleared to manufacture retry availability. There are no new settings, IPC schemas, database changes or locale keys.

## Verification

- Regression — `packages/agent-runtime-codex/tests/session.test.ts`: main-thread reasoning deltas and nonempty completed `reasoning` items emit `reasoning-progress` (empty deltas/skeletons do not); in-turn `contextCompaction` and `thread/compacted` emit `{ type: 'compaction-complete', compacted: true }` without host-authored `'Conversation context compacted.'` text.
- Regression — `src/main/ai/runtime/codex/__tests__/codexStartupBound.test.ts`: real `connectCodexAppServer` + `CodexSession.open` + `CodexSessionHost` + `AgentSessionRuntimeService` + `AiStreamManager` over SQLite verifies direct-login Codex turns survive >90 s of main-thread reasoning deltas and `turn/plan/updated`, while in-turn auto-compaction emits a `done` anchor without host text, ignores reasoning progress during compaction, and expires at the exact remaining startup budget.
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`: live and snapshot `data-agent-plan` handling disarms only on nonempty plans and rejects `removed: true`, `{}`, empty `entries`, and blank entry/markdown content.
- Regression — `src/main/ai/streamManager/__tests__/StartupDeadline.test.ts`: exact expiry, permanent output disarm, nested/repeated suspension with remaining-budget accounting, aggregate preparation cap and disposal.
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts` and `src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts`: in-process progress retires a zero-chunk deadline, session/assistant matching and fallback, unchanged ungated and post-output idle behavior, plus buffered tool argument progress over 91 seconds, control filtering and ordinary-request isolation.
- Regression — `src/main/features/apiGateway/__tests__/proxyStream.startupBoundary.test.ts`: the real gateway and a real manager in one run — 91 buffered tool-argument deltas keep a zero-chunk Agent execution alive past the budget, while the same fixture without upstream output still expires at 90 s.
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`: gated acquisition/consumption, meaningful output, snapshot-only approval suspension without publication/timing/terminal anchors, real approval publication without snapshot duplicates, error classification, single terminal dispatch, late-source cancellation, explicit overrides and retained post-output idle behavior.
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts`: paired connection/compaction reporting, replay/cleanup, error persistence and native teardown ownership.
- Regression — `src/main/ai/streamManager/__tests__/AiStreamManager.test.ts`: live `AgentPartChange` (`onPartChange`) disarm on `part-open`/`part-append`, `part-correct`, `part-add`, and `part-put` (including `terminalPatch`) without snapshots or controls; non-meaningful live patches still expire at 90 s; compaction preparation ignores live `part-append` and snapshots while snapshot-only approval suspension still disarms on live `part-put` (`output-available`) or `part-append`.
- Regression — `src/main/features/apiGateway/__tests__/objectStream.startup.test.ts`: object-transport gateway requests report buffered meaningful `tool-input-delta` chunks to `notifyUpstreamOutput` with session and assistant identity while ignoring non-output chunks.
- Regression — `src/main/utils/__tests__/withIdleTimeout.test.ts`: pending first read and existing per-item idle contract; `src/main/ai/runtime/aiSdk/loop/__tests__/agentLoop.test.ts` and `src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts`: affected consumer coverage. The two requested groups pass with 266 and 127 tests respectively.
- Electron — `tests/e2e/smoke/agentStartupOutputBound.test.ts`: updated to use `type: 'pi-durable'` (matching the current Agent schema) and passed `pnpm typecheck:e2e`. Isolated Electron smoke execution was NOT RUN on the current head because no built `out/` app is present in this worktree.
