# Agent Note: Expose Agent details, enriched models, and runtime controls over Remote Access

Status: implemented

English | [中文](2026-12-28-remote-agent-controls.zh.md)

## Problem

Remote Access previously exposed only minimal Agent list items (`agentId`, `name`, `emoji`, `avatar`, `model`), stripped model capability, effort, service-tier, and icon metadata from `agent.models.list`, and provided no remote RPCs to inspect an Agent's configuration, update Agent-level controls, switch models/effort/ACP config options on existing Sessions, or prepare controls for idle local Sessions.

## Decision

Reuse the existing Agent grant without adding a new `connection.hello` capability flag, and add a modular `packages/remote-protocol/src/agent/controls.ts` table with six idempotent control RPCs: `agent.agents.get`, `agent.agents.updateControls`, `agent.sessions.setModel`, `agent.sessions.setEffort`, `agent.sessions.setConfigOption`, and `agent.sessions.prepareControls`. Enrich `agent.agents.list`, `agent.models.list` (`modelOptionSchema`), `agent.sessions.create` (optional `effort`), and `sessionSchema.controls` using optional fields on `.looseObject()` schemas so v0/v1 peers remain compatible.

Keep all validation, persistence, busy checks, and risk-confirmation gates in Main Owner Services (`AgentSessionService.updateLocalModel` / `updateLocalModelTx` and `ensureTraceIdTx` preserving `updatedAt`, and `AgentSessionRuntimeService` owning `setSessionModel`, ACP-only `prepareLocalSessionControls`, `saveLocalSessionEffortOverride`, `setIdleLocalThoughtLevel`, `assertFullAccessConfirmation`, `setLocalConfigOption`, and immutable-snapshot `onLocalSessionUpdated`). Thin `remoteAccess` handlers (`agentControlHandlers.ts`) route `agent.sessions.setEffort` across built-in (`claude-code`, `pi-durable`) and Local (`claude`, `codex`, `cursor`, `acp`) sessions, reject `model: null` defaults on built-in agents, map owner `ConfirmationRequiredError` to `CONFLICT` with `{ confirmationRequired: true }` when `confirmedFullAccess` or `confirmedRisk` is omitted, recheck grants across async awaits, and delegate mapping to exhaustive `controlMappers.ts`. Note that session-creation `effort` overrides live in `CacheService` (`local_agent.session_overrides`, debounced persist cache) rather than SQLite, so idempotent `agent.sessions.create` retries safely backfill a missing override without overwriting later edits.

Protect wire privacy and budgets explicitly: `agentLocalRuntimeSummarySchema` uses a strict allowlist (never exposing `env`, `args`, `executableOverride`, account data, or host paths), `instructions` cap at `AGENT_INSTRUCTIONS_MAX_BYTES` (16 KiB UTF-8) with `instructionsTruncated`, resource refs (`mcps`, `skills`, `knowledgeBases`) cap at 200 entries, `agent.sessions.list` omits `controls`, and `boundSessionControls` compacts `session.controls` to at most 6 KiB UTF-8 so `session.updated` batches stay under 16 KiB without bumping `historyRevision`.

## Alternatives considered

- Adding a flat per-feature `connection.hello` controls version flag was rejected to prevent hello flag sprawl (following [Remote Task API](2026-11-12-remote-task-api.md)), since additive metadata is presence-driven and new methods degrade via JSON-RPC `METHOD_NOT_FOUND` on older hosts.
- Routing control edits through `commandId` receipts was rejected because desired-state settings edits are idempotent and would consume the 10,000-receipt per-device journal budget.
- Placing confirmation gates or model-switching logic inside `remoteAccess` handlers was rejected because it would duplicate business rules outside Main domain owners.
- Including `controls` on every `agent.sessions.list` item was rejected because verbose ACP `configOptions` would exhaust the 62 KiB page budget.

## Verification

- AC1 — `packages/remote-protocol/src/agent/controls.ts`, `packages/remote-protocol/src/agent/methods.ts`, `packages/remote-protocol/src/agent/resources.ts`, `packages/remote-protocol/src/agent.ts`, and `packages/remote-protocol/tests/controls.test.ts` verify all 6 query control RPC schemas, optional `agent.sessions.create` `effort`, and v0/v1 schema compatibility without introducing a new `connection.hello` capability flag.
- AC2 — `src/main/services/remoteAccess/agentControlHandlers.ts`, `src/main/services/remoteAccess/controlMappers.ts`, and `src/main/services/remoteAccess/__tests__/agentControls.test.ts` verify `agent.agents.get` redacts secrets and host paths, enforces the `agentLocalRuntimeSummarySchema` allowlist, and bounds instructions to 16 KiB UTF-8 with `instructionsTruncated`.
- AC3 — `src/main/services/remoteAccess/agentQueries.ts`, `src/main/services/remoteAccess/controlMappers.ts`, `src/main/services/remoteAccess/__tests__/agentControls.test.ts`, and `src/main/services/remoteAccess/__tests__/agent.test.ts` verify enriched `agent.agents.list` and `agent.models.list` metadata (`agentType`, `presetId`, `modelDefaultKind`, `permissionMode`, `source`, `iconModelId`, `providerIconHint`, `effort`, `serviceTier`, `capabilities`).
- AC4 — `src/main/ai/agentSession/AgentSessionRuntimeService.ts`, `src/main/services/remoteAccess/agentControlHandlers.ts`, `src/main/services/remoteAccess/sessionSyncBridge.ts`, and `src/main/services/remoteAccess/__tests__/agentControls.test.ts` verify `agent.agents.updateControls` validation, `confirmedFullAccess` enforcement, unsupported-mode rejection, and `session.updated` broadcast without bumping `historyRevision`.
- AC5 — `src/main/data/services/AgentSessionService.ts`, `src/main/ai/agentSession/AgentSessionRuntimeService.ts`, `src/main/services/remoteAccess/agentControlHandlers.ts`, `src/main/services/remoteAccess/agentHandlers.ts`, `src/main/data/services/__tests__/AgentSessionService.test.ts`, `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`, and `src/main/services/remoteAccess/__tests__/agentControls.test.ts` verify `agent.sessions.setModel`, `setEffort`, `setConfigOption` (with `confirmedRisk`), window-free `prepareControls`, `agent.sessions.create` `effort`, busy `CONFLICT` guards, `updatedAt` preservation, and async `GRANT_REVOKED` checks.
- AC6 — `src/main/services/remoteAccess/agentQueries.ts`, `src/main/services/remoteAccess/controlMappers.ts`, `src/main/services/remoteAccess/agentJournal.ts`, `src/main/services/remoteAccess/__tests__/agentControls.test.ts`, and `packages/remote-protocol/tests/controls.test.ts` verify `agent.sessions.list` omits `controls`, `boundSessionControls` keeps `session.controls` within 6 KiB UTF-8 (for 16 KiB event batches), and `@cherrystudio/remote-protocol-v0` consumers continue parsing events and checkpoints.

## Consequences

No new `connection.hello` capability flag is added; clients rely on additive response field presence, handle JSON-RPC `METHOD_NOT_FOUND` when calling the new control RPCs against older hosts, and must fetch `agent.sessions.get` (or subscribe) rather than relying on `agent.sessions.list` for `session.controls`. Because `boundSessionControls` may trim tail `configOptions` when payloads exceed 6 KiB UTF-8, clients should handle `configOptionsTruncated` gracefully. Mobile client UI adoption depends on publishing the minor `@cherrystudio/remote-protocol` release.
