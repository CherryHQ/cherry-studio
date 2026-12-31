# Agent Note: Remote session model selection for desktop Local Agents

Status: implemented

English | [中文](2026-12-04-remote-local-agent-model-selection.zh.md)

## Problem

Remote `agent.models.list` only queried `user_model` with `AGENT_RUNTIME_CAPABILITIES.local.isModelCompatible = () => false`, so remote clients always saw an empty list for desktop Local Agents and could only follow the Agent default. In addition, `agent_session.model` has a foreign key to `user_model(id)` and cannot store native Local Agent model identifiers or isolate a session-scoped Cherry Gateway selection from the shared `agent_provider_binding.model`.

## Decision

- Keep the remote wire protocol unchanged. Advertise selectable native Local Agent models under `local-agent:<providerId>` (disjoint from Cherry Gateway providers because `isGatewayRoutableModel` rejects provider IDs containing `:`), and expose eligible Cherry Gateway models only for active launch-bound, gateway-endpoint, and default-profile `deepseek-harness` presets. In `agent.agents.list`, surface saved managed `deepseek-harness` gateway defaults from `PreferenceService` alongside binding-stored defaults.
- Suppress ACP `current-only`, empty, and failed native probes from `agent.models.list` so clients fall back to "Follow Agent model" unless switchable choices exist, and cache successful probes for 30 seconds across search and pagination.
- On `agent.sessions.create`, bypass the list cache for native selections (evicting stale cache entries if a bypassed refresh probe fails; or refresh Cloud entitlement for Cherry Cloud selections), verify inside the SQLite write transaction that the binding is still enabled with the same `providerId` and `providerCatalogFingerprint`, reject stale or unsupported choices with `MODEL_UNAVAILABLE`, and persist the session choice on `agent_session.local_model` without mutating `agent_provider_binding.model`.
- Resolve `agent_session.local_model` ahead of the Agent binding on interactive launches (and ignore it when `headless: true` so scheduled/agent-to-agent turns consistently follow the Agent default across launch, `{{model_name}}` prompt resolution, reconcile, and `localContext` admission). Carry `sessionModelOverride` provenance on `LocalLaunchTarget` so DeepSeek Harness follow-Agent native launches keep managed key-rotation refreshes and ACP resumes only force selection on conflicting `activeModel` when an explicit session override is active. Session-scoped DeepSeek Harness gateway patches replace cloned route models (`replaceRouteModels: true`, `includeCatalog: false`) without `modelSwitch`, while `AcpConnection.selectModel` enforces `authorizedGatewayModel`.
- Clear stale `agent_session.local_model` selections atomically in SQLite write transactions on affected cleanup boundaries: `clearSessionsUsingLocalModelsTx` when referenced Cherry models or providers are deleted or reconciled away (`ModelService`, `ProviderService`), and `AgentService.updateAgent` when `presetId`/`executableOverride` changes, when `deepseek-harness` loses managed gateway capability (clearing `'cherry'`), or when `args`/`env` changes allocate a new `providerId` (clearing `'native'`). Reject direct `agentSessionService.update` `model` overrides on `local` sessions and clear `model` when reassigning orphaned sessions to a `local` agent. `RemoteAccessService` clears the local model discovery cache on stop/teardown.

## Alternatives considered

- Adding native Local Agent IDs to `user_model` or removing its foreign key from `agent_session.model`. Rejected because Local Agent catalogs are dynamic runtime state tied to local CLIs and accounts rather than Cherry provider rows.
- Mutating `agent_provider_binding.model` or global DeepSeek Harness preferences at session start. Rejected because concurrent or subsequent sessions would inherit or overwrite each other's model choices.

## Consequences

- Existing mobile clients can select native and Cherry Gateway models on new desktop Local Agent sessions without any mobile release or protocol bump.
- Existing `agent_session` rows default `local_model` to `NULL` and continue following their parent Agent binding; reassigning a session to another Agent clears `local_model`.

## Verification

- Regression — `pnpm test:main src/main/services/remoteAccess/__tests__/agent.test.ts`: covers the full Local Agent preset gateway capability matrix, Codex TOML literal filtering, ACP `current-only` and empty/failed probe suppression, `deepseek-harness` route stripping, TTL cache reuse, fresh creation-time validation and failed `bypassCache` eviction, TOCTOU fingerprint rejection, idempotent replay, and Agent default isolation.
- Regression — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.workspace.test.ts src/main/data/services/__tests__/AgentSessionService.test.ts src/main/data/services/__tests__/ModelService.test.ts src/main/data/services/__tests__/ProviderService.delete.test.ts`: covers per-session `localModel` resolution, `localBindingMatches` stability across Agent default edits, fork preservation, reassignment/rebinding clearing, orphan `model` cleanup, and Cherry model/provider deletion cleanup.
- Regression — `pnpm test:main src/main/ai/runtime/__tests__/connections.test.ts src/main/ai/runtime/claudeCode/__tests__/LocalClaudeConnection.test.ts src/main/ai/runtime/cursor/__tests__/CursorConnection.test.ts src/main/services/deepSeekHarness/__tests__/DeepSeekHarnessService.test.ts`: covers first-turn and resume model propagation across Codex, Claude Code, Cursor, ACP, and session-scoped DeepSeek Harness overrides (single-model gateway overlay and `authorizedGatewayModel` switch rejection).
- Regression — `pnpm db:migrations:check` and `pnpm test:main src/main/data/db/__tests__/agentSessionTreeConstraints.test.ts src/main/data/db/__tests__/applyMigrations.populated.test.ts`: verifies SQLite schema migration `0051_slim_blade.sql` and populated-DB upgrades.
