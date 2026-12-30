# Agent Note: Decouple ACP session events from desktop naming

Status: implemented

English | [中文](2026-12-24-acp-session-events.zh.md)

## Problem

`@cherrystudio/agent-runtime-acp` kept a desktop-named fork (`desktopUpdates.ts`, `AcpDesktopEvents`, `DesktopOptions`, `initializeDesktop`, and `if (desktop)` branches in `runtime.ts`) even though the synchronous incremental event sink has no Electron or desktop dependency. External `createAcpRuntime` callers could not use the sink and did not advertise `session` capabilities (`compaction`, `notices`, boolean `configOptions`) or receive native-turn and background-task routing.

## Decision

Rename `desktopUpdates.ts` to `sessionEvents.ts` (`AcpSessionEvents`, `bindSessionEvents`), fold `clientInfo`, `events`, `denyMutation`, `harness`, and `capabilities` into `AcpRuntimeOptions`, and remove `DesktopOptions`, `initializeDesktop`, and `if (desktop)` branching from `packages/agent-runtime-acp/src/`. Advertise `session` capabilities (`configOptions.boolean`, `notices`, `compaction`) and wire native-turn and background-task routing uniformly for all `createAcpRuntime` and `connectAcpStdio` consumers.

## Alternatives considered

Moving `desktopUpdates.ts` into `src/main/ai/runtime/acp/` would remove the code from the package, but external SDK callers would lose harness protocol handling for compaction state, native-turn overlap buffering, and post-settle continuation.

## Consequences

`AcpDesktopEvents` is replaced by `AcpSessionEvents` in `@cherrystudio/agent-runtime-acp/v1`. Callers using the synchronous event sink receive `session-events-mode` if they invoke `handle.observe()`.

## Verification

- Regression — `pnpm test:agent-runtime-acp packages/agent-runtime-acp/tests/runtime.test.ts packages/agent-runtime-acp/tests/lifecycle.test.ts packages/agent-runtime-acp/tests/desktopWire.test.ts`: verifies direct `createAcpRuntime({ events: 'per-session' })` delivery of `AcpSessionEvents`, `session` capability advertisement, and compaction events (85/85 tests passed).
- Regression — `pnpm test:main src/main/ai/runtime/acp/__tests__/kimiProtocol.test.ts src/main/ai/runtime/acp/__tests__/codeBuddyProtocol.test.ts src/main/ai/runtime/acp/__tests__/qwenPromptSuggestion.test.ts src/main/ai/runtime/acp/__tests__/grokProtocol.test.ts src/main/ai/runtime/acp/__tests__/acpSteerAdapters.test.ts`: verifies desktop ACP protocol consumers continue passing with `AcpSessionEvents` and `connectAcpStdio`.
