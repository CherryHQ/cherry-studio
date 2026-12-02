# Agent Note: Unify runtime ownership via branch contexts and retire legacy Pi

Status: proposed

English | [中文](2026-11-12-session-runtime-binding.zh.md)

## Problem

Agent execution previously routed through the mutable `agent.type` column even when a session branch already had an authoritative native context and backend (`context -> backend.locator.kind`). Reassigning a session across Agents or changing an Agent's type could therefore open an existing native history with the wrong driver. Meanwhile, maintaining two Pi engines (`pi` and `pi-durable`) duplicated runtime adapters, command catalogs, and history migration paths after `pi-durable` became the default for fresh conversations and `sessionHistory` (`referenceHistory`) enabled product-history continuation on fresh Durable contexts.

The inspected baseline is `ff0761fdb3d8db0fc76be58b61bb2214eb0bacad`. Built-in general Agents (`cherry-assistant`, `cherry-support`) and the creation wizard already default to `pi-durable`, `AgentEditDialog` no longer displays runtime metadata, and `local` CLI Agents coexist alongside `claude-code` and `pi-durable`. However, `AgentChatContextProvider`, `AgentSessionRuntimeService`, `AgentSessionForkOperations`, `skillCommands`, and `doctorIncident` still select drivers from `agent.type`, and `packages/agent-runtime-pi` plus `src/main/ai/runtime/pi` remain live.

This note aligns with [Issue #25795](https://github.com/CherryHQ/cherry-studio/issues/25795) and supplements [the runtime contract](./2026-10-17-agent-runtime-contract.md) and [history operation boundaries](./2026-11-08-agent-history-operation-boundaries.md).

## Proposal

### 1. Resolve runtime ownership from branch contexts without a third column

Do not add a `runtime_type` column to `agent_session`. Existing `agent_session_context -> agent_runtime_backend.locator.kind` already records native execution ownership for branches with native data. Resolve the effective session runtime through one shared rule:

- If the selected branch has an attached live context (`pi-durable`, `claude-code`, or `local`), route through that backend's kind.
- If the branch has no attached context (or only a retired `pi` backend), fall back to the Agent's `type`.

Apply this rule consistently across dispatch (`AgentChatContextProvider`), runtime connection/commands/goals/slash commands (`AgentSessionRuntimeService`), fork and edit-and-resend (`AgentSessionForkOperations`), skill command expansion (`skillCommands`), and diagnostic transcripts (`doctorIncident`). Expose the derived live branch runtime as an optional read-model field (`AgentSessionEntity.runtimeType`, no database column) from `AgentSessionService` so renderer runtime gating (Claude Code binary checks, model filtering, slash command defaults) prefers the branch runtime over `agent.type`. Keep optimistic concurrency checks comparing against the Agent row's own `type` separately from execution routing.

When the user reassigns a Session to an Agent with a different runtime, the next turn must execute on the target Agent's runtime. The Session ID and message tree carry forward. The target runtime starts a fresh native context and receives the selected branch's applicable message history via `referenceHistory`. Existing native thread IDs and checkpoints still belong to their original backends. The reassignment keeps the Agent and execution binding consistent, so a concurrent send cannot enter an old connection after the switch.

This proposal covers reassignment between Claude Code and Pi Durable. Local CLI Agents retain the existing restriction on reassigning Sessions with messages.

Turns already in the Session at a runtime switch become reference history. They remain visible and contribute context to future turns. Native fork and edit-and-resend are available on eligible turns created by the target runtime after the switch. Switching back starts another native context with the same history rule.

Reassignment releases the old execution bindings' storage claims in the database. The scheduled orphan sweep reclaims eligible storage. It preserves a Claude Code transcript while any other binding or open connection claims it. It keeps a Pi Durable store while any context still needs native access or its runtime still owns it or has work to recover.

### 2. Migrate legacy `pi` (and retired `dsh`) to `pi-durable`

Upgrade `RetiredAgentRuntimeSeeder` (version `2`) to run one synchronous `BEGIN IMMEDIATE` transaction before normal reads:

- Normalize `type = 'dsh'` and `type = 'pi'` Agents (including soft-deleted rows) to `pi-durable`, preserving IDs, models, instructions, configuration, tool settings, and `updatedAt`. Never modify `local` or `claude-code` Agents.
- Detach active branch anchors (`anchor_message_id = null`) on contexts belonging to `{ version: 1, kind: 'pi' }` backends without deleting the context/backend rows or mutating `backend.locator.kind`. Historical `input_context_id` references and native thread IDs remain intact.
- Clear obsolete `agent-runtime-migration:*` markers and legacy Pi-only `conversation-import:session:*` `$.initialization` entries.

When a migrated `pi` session sends a new message, `prepareDurableBranch` reserves a fresh `pi-durable` backend/context with `checkpointMapping: { referenceHistory: true }`. If a restored backup still has an attached retired `pi` branch context, `prepareDurableBranch` detaches it cleanly and allocates a fresh Durable context instead of failing. On the first Durable turn, `readSessionHistory` injects the active product history prefix once. Historical `pi` checkpoints are not mutated into Durable checkpoints, so native fork/edit remains disabled on legacy `pi` messages and enabled on new Durable turns.

Keep `{ version: 1, kind: 'pi' }` in `AgentRuntimeLocator` and `AgentSessionContextService` locator validation so historical backend rows remain readable.

### 3. Remove `packages/agent-runtime-pi`, `src/main/ai/runtime/pi`, and dead UI

- Move shared Pi helpers used by `pi-durable` (`PiChildTasks`, `PiMessageMetadata`, `PiTurnUsage`, `gatewayModelBinding`, `legacyToolPolicy`, `piBehaviorHost`, `piConnectionSignature`, `piCommandCatalog`, `piMcpExtension`, `piPrompt`, `piSdk`, `piShell`, `piShellTimeout`, `piApprovalFacts`, `piSubagentModelMatch`, `piToolCallForm`, `replayHistory`, `childTaskStatus`) into `src/main/ai/runtime/piDurable/`, preserving fail-closed `legacy-dsh:` MCP disabled-tool resolution.
- Move `piBuiltinCommands` and `piCommandCatalog` into `@cherrystudio/agent-runtime-pi-durable` (exposing `./commands`).
- Delete `packages/agent-runtime-pi`, the legacy non-durable `pi` runtime driver/connection/fork/import/migration modules, `'pi'` from `AGENT_TYPES`, and the unused `AgentRuntimeOption.tsx` component.
- Retain `claude-code` (`cherry-doctor` and existing Claude Code / Claude subscription workflows) and `local` CLI runtimes.

## Alternatives considered

- Persist `agent_session.runtime_type`: rejected because it duplicates `agent_runtime_backend.locator.kind`, adds a third state to synchronize across Agent/Session/Backend, and requires an extra schema migration.
- Mutate `agent_runtime_backend.locator.kind` from `pi` to `pi-durable`: rejected because Pi JSONL stores and checkpoints are incompatible with Durable SQLite stores.
- Implement a custom cross-runtime handoff protocol (`agent_session_message.handoff`): deferred and out of scope; `sessionHistory` (`referenceHistory`) already handles continuing product history on a fresh Durable context.
- Keep `packages/agent-runtime-pi` indefinitely: rejected because the user explicitly wants to maintain a single Pi engine (`pi-durable`).

## Acceptance criteria

- AC1 — Dispatch, warm connection, slash commands, goals, skill commands, diagnostics, and fork/edit resolve the execution driver from the active branch's live `context -> backend.locator.kind` when present, falling back to `agent.type` when no live context exists. (verification: implementer, focused Main unit/integration tests)
- AC2 — Running `RetiredAgentRuntimeSeeder` v2 on a populated SQLite database upgrades `pi` and `dsh` Agents (including soft-deleted rows) to `pi-durable`, leaves `claude-code` and `local` Agents untouched, detaches `pi` branch anchors without deleting historical context/backend rows or mutating `locator.kind`, and clears obsolete migration/import initialization state idempotently. (verification: implementer, real SQLite seeder and migration tests)
- AC3 — Migrated `pi` sessions remain readable, do not allow legacy `pi` checkpoints to impersonate Durable checkpoints, and continue cleanly on a fresh `pi-durable` context with prior product history injected via `referenceHistory` (including when an unmigrated attached `pi` context is encountered after backup restore). (verification: implementer, real SQLite `durableContext` and `sessionHistory` tests)
- AC4 — `packages/agent-runtime-pi`, `src/main/ai/runtime/pi`, `'pi'` in `AGENT_TYPES`, and unused `AgentRuntimeOption.tsx` are removed; `pi-durable`, `claude-code`, and `local` drivers, prompt preview, conversation import, and validation/lint/typecheck tooling remain green. (verification: implementer, targeted Vitest, `typecheck`, scoped lint, and docs checks)
- AC5 — Reassigning a Session between Claude Code and Pi Durable preserves the Session and messages. The next turn runs on the target runtime and receives history from the selected branch. The originally assigned runtime does not accept new turns after the switch, even when its connection was already open. (verification: implementer, SQLite integration tests and Electron)
- AC6 — After a runtime switch, earlier turns remain readable and reject native fork and edit-and-resend. Eligible new turns support both operations, including after switching back to a previously used runtime. (verification: implementer, SQLite integration tests)
- AC7 — Reassignment leaves the old native files on disk. The scheduled orphan sweep can reclaim unclaimed Claude Code transcripts and unreferenced Pi Durable stores without removing message history, live connections, or storage still needed by another Session or fork. (verification: implementer, SQLite and temporary filesystem integration tests)

## Risks

- Migrated `pi` sessions continue via product-level `referenceHistory` rather than native Pi JSONL resumption, so native fork/edit-and-resend on pre-migration `pi` turns is intentionally unavailable (new Durable turns support full native fork/edit).
- Historical databases restored from older backups may still contain `agent.type = 'pi'` or attached `pi` contexts until seeders run; defensive normalization in `AgentService` and `prepareDurableBranch` guards against crashes on those rows.
- Removing a workspace package requires updating root `package.json`, `vitest.config.ts`, `eslint.config.mjs`, `.oxlintrc.json`, and `scripts/validation/plan.mjs` in lockstep.
