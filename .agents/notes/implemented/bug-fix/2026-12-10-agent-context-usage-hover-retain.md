# Agent Note: Keep confirmed Agent context usage on hover refresh

Status: implemented

English | [中文](2026-12-10-agent-context-usage-hover-retain.zh.md)

## Problem

In an Agent conversation, hovering the composer context-usage ring while a turn was running replaced a confirmed reading with an unknown value. `AgentComposerContextUsage` requests `ai.agent.session.refresh_context_usage` on every pointer-enter, and `AgentSessionRuntimeService.persistContextUsage` stored the result unconditionally. A transient `unknown`/`unsupported`/`rejected` from `inspectContextUsage` or `getContextUsage` therefore overwrote the cached confirmed value. The renderer maps non-confirmed results to `null`, so the ring disappeared and Session details → Context switched to unknown mid-turn.

## Decision

Keep-last-valid for the same model. `persistContextUsage` in `AgentSessionRuntimeService` and `ChildThreadProjection` no longer overwrite a cached confirmed reading with a non-confirmed result for the same session and model. A non-confirmed result is still stored when no confirmed reading exists, and explicit `invalidateContextUsage` or `stop()` deletion still clears the value. Explicit native invalidations still clear the cache: ACP model switches, Claude Code `model-changed` / `compacted` / `reset`, and Pi Durable `committed` (a native commit, including automatic compaction, changing the measured history). Superseded Pi Durable passive reads return `context-changed` and retain the last confirmed reading. `AgentComposerContextUsage` skips the on-demand refresh while a confirmed percentage is already visible, matching the existing `AgentDetailsContent` guard.

## Alternatives considered

- Renderer-only last-value cache: rejected because the shared cache is the source of truth for both the ring and the details panel; fixing persistence removes the flicker for all readers.
- Removing hover refresh entirely: rejected because the refresh is still needed when no reading exists yet.
- Retaining stale values across model changes or compaction boundaries: rejected; model mismatch and explicit invalidation still clear the cache.

## Consequences

Hovering the ring no longer invalidates mid-turn context usage. The composer ring and Session details panel stay consistent on the last confirmed percentage until a new confirmed reading arrives. First-load unknown and post-invalidation unknown behavior is unchanged.

## Verification

- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts -t "context usage"`: 12 passed, including new retain-confirmed cases for `unknown`, `unsupported`, and `rejected`.
- Regression — `pnpm vitest run src/main/ai/agentSession/__tests__/ChildThreadProjection.test.ts src/renderer/hooks/agent/__tests__/useAgentSessionContextUsage.test.ts`: 46 passed.
- Regression — `pnpm vitest run src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx src/renderer/pages/agents/components/AgentRightPane/__tests__/AgentRightPane.test.tsx`: 298 passed.
