# Agent Note: Single Agent history boundary model for fork, edit, and reference history

Status: implemented

English | [中文](2026-12-27-agent-session-history-boundary-model.zh.md)

## Problem

The arbitrary-message fork and rebuild-edit change touched several existing layers that independently encoded history eligibility:

- `agentSessionRunHistory` decided unplaced inputs, withdrawal and edit boundaries.
- `historyActions` and `AgentSessionForkOperations` each decided which rows could fork or edit.
- `sessionHistory` kept its own pending/delivery/paused and part-metadata filters.
- Renderer availability, permission snapshots, menu routing and user-row actions each rechecked message status or role.

That duplication produced concrete defects: a paused withdrawn user input was treated as ready, a forked user marker leaked into edit validation, failed/paused replies did not refresh subscription state, and availability could be true without any reachable control.

## Decision

Use shared, single-purpose classification helpers and let Main own product verdicts:

1. `src/main/data/services/agentSessionRunHistory.ts` owns the Main-only row facts: withdrawn user input, pending assistant, settled assistant reply, task-run successful reply, and reference-history eligibility. Data-layer run history, reference history, fork operations and Main history modeling consume those predicates; they stay in Main instead of expanding the cross-process shared layer.
2. `src/main/ai/agentSession/historyModel.ts` owns the Fork and Edit availability verdict for a message boundary. `resolveForkAvailability` / `resolveEditAvailability` are the single source for `historyActions`; fork operations reuse `isForkableMessageRow`. Native checkpoint validation stays a separate runtime capability decision inside `historyActions`.
3. `src/shared/data/types/uiParts.ts` owns editable and model-history metadata classification (`isEditableMetadataPart`, `stripEditDraftMetadata`, `stripModelHistoryMetadata`). Reference history, edit validation and draft construction consume the same helpers instead of maintaining local part filters.
4. Renderer views consume Main's `historyActions` verdict. `agentSessionForkAvailability` and `AgentMessagePermissions` no longer duplicate assistant status or pending rules; only presentation-level timeline slicing (`isRunBoundary`) remains local. The user-message Fork action is registered as a primary toolbar action alongside user edit so the verdict has a reachable control in standard and simplified presentations.
5. Task-run fork uses the same native-or-rebuild policy as interactive fork and selects the newest successful assistant reply through `isTaskRunForkReply`, rather than reimplementing a native-only predicate in `findTaskRunForkPoint`.

## Alternatives considered

- Keep per-layer predicates and add tests for each call site. Rejected because the same state matrix would keep drifting whenever a new message state or part type is introduced.
- Move every decision into the renderer Data API entity. Rejected because native checkpoint validation and fork policy need Main-owned runtime facts and file checks.
- Merge edit validation and reference-history part filters into one allowlist. Rejected because historical display metadata (`data-handoff`) is retained in an edit draft while reference history omits rendered error/fork metadata.

## Consequences

- A new history state or metadata part is classified once in shared helpers, and Main's verdict is the only product decision consumed by renderer actions.
- Presentation still owns timeline slicing (`isRunBoundary`) and the choice to hide a disabled user-message action; those are UI concerns, not history eligibility.
- Native checkpoint probing and branch transition planning remain owned by runtime/context modules; history modeling does not duplicate driver-specific native-history validation.

## Verification

- Regression — Main row classification: `pnpm exec vitest run --project main src/main/data/services/__tests__/agentSessionRunHistory.test.ts`.
- Regression — Operation behavior: `pnpm exec vitest run --project main src/main/ai/agentSession/fork/__tests__/historyActions.test.ts src/main/ai/agentSession/fork/__tests__/publication.test.ts src/main/ai/agentSession/__tests__/sessionHistory.test.ts src/main/ai/agentSession/__tests__/localEditRebuild.test.ts`.
- Regression — Renderer consumption: `pnpm exec vitest run --project renderer src/renderer/components/chat/messages/frame/__tests__/messageMenuBarActions.test.tsx src/renderer/pages/agents/messages/__tests__/agentMessageEditing.test.tsx src/renderer/pages/agents/messages/__tests__/agentMessageListAdapter.test.tsx`.
- Regression — Full agent-session regression: `pnpm exec vitest run --project main src/main/ai/agentSession` plus `pnpm typecheck:node` and `pnpm typecheck:web`.
