# Agent Note: Expose Agent details, enriched models, and runtime controls over Remote Access

Status: implemented

English | [中文](2026-12-28-remote-agent-controls.zh.md)

## Problem

Remote Access previously exposed only minimal Agent list items (`agentId`, `name`, `emoji`, `avatar`, `model`), stripped model capability, effort, service-tier, and icon metadata from `agent.models.list`, and provided no remote RPCs to inspect an Agent's configuration, update Agent-level controls, switch models/effort/ACP config options on existing Sessions, or prepare controls for idle Local Sessions. Mobile and paired remote clients therefore could not inspect or steer Agent/Session execution controls without opening the Desktop UI.

## Bounded context and domain model

Remote Agent controls span four bounded contexts with explicit identity and projection boundaries:

1. **Wire Protocol Context (`@cherrystudio/remote-protocol/agent`)**:
   - Owns the additive wire contracts (`controlMethods` in `packages/remote-protocol/src/agent/controls.ts` and enriched `.looseObject()` resource schemas in `packages/remote-protocol/src/agent/resources.ts`).
   - Distinguishes desired-state control RPCs (`kind: 'query'`, idempotent, no `commandId` receipt) from durable side-effecting commands (`agent.sessions.create`, `agent.messages.send`).
   - Models model identity via `{ providerId, modelId }` with explicit `source: 'cherry' | 'local-native'`, optional `iconModelId` / `providerIconHint`, and optional `effort` (`controlId`, `options`, `defaultValue`), `serviceTier`, and `capabilities`.
   - Models Session runtime controls via `sessionSchema.controls` (`model`, `modelOverride`, `modelSelection`, `permissionMode`, `reasoningEffort`, `serviceTier`, `localState`, `effort`, bounded `configOptions`, `configOptionsTruncated`).
2. **Remote Access Anti-Corruption Layer (`src/main/services/remoteAccess/`)**:
   - Thin RPC handlers (`agentControlHandlers.ts`, `agentHandlers.ts`), read projections (`agentQueries.ts`, `localAgentModels.ts`), exhaustive wire mappers (`controlMappers.ts`), and domain-event bridge (`sessionSyncBridge.ts` -> `agentJournal.ts`).
   - Translates between wire DTOs and Main domain owners, enforces Agent grant checks before and after every async await, redacts secrets/host paths via allowlists, and compacts `session.controls` to fit wire event budgets.
3. **Agent & Session Persistence Context (`src/main/data/services/`)**:
   - `AgentService` owns durable Agent configuration (`model`, `configuration.permission_mode`, `configuration.reasoning_effort`, `configuration.service_tier`, and Local bindings via `AgentProviderService`).
   - `AgentSessionService` owns durable Session rows, including `updateLocalModel` / `updateLocalModelTx`, `update` (model-only patches), and `ensureTraceIdTx` — all preserving `updatedAt` so control writes never advance `historyRevision`.
   - `ModelService.findByIdsTx` provides batch model lookup so `agent.agents.list` avoids N+1 queries.
4. **Session Runtime & Local Harness Context (`src/main/ai/agentSession/`, `src/main/ai/runtime/`, `packages/agent-runtime*`)**:
   - `AgentSessionRuntimeService` owns live and idle runtime control state: `setSessionModel`, ACP-only `prepareLocalSessionControls`, `assertFullAccessConfirmation`, `setLocalConfigOption`, `setLocalThoughtLevel`, `setIdleLocalThoughtLevel`, `saveLocalSessionEffortOverride`, immutable-snapshot `onLocalSessionUpdated`, and first-connect override restoration (`restoreLocalSessionOverrides`).
   - Local runtime adapters (`@cherrystudio/agent-runtime-claude-code`, `@cherrystudio/agent-runtime-codex`, `@cherrystudio/agent-runtime-cursor`, ACP `LocalConnection`) own native model catalogs (`RuntimeModelOption` with canonical `resolvedModel` and `effort.id`), live `setThoughtLevel` / `selectModel` / `setConfigOption`, and `LocalConnection.syncLocalModelTarget`.
   - Transient idle Local session overrides (`thoughtLevel`, `configOptions`) live in `CacheService` (`local_agent.session_overrides`, debounced persistent cache capped at 500 entries) rather than SQLite.

## Ownership and boundaries

- **Authoritative writers**:
  - Agent-level defaults (`model`, `permission_mode`, `reasoning_effort`, `service_tier`, `localRuntime` model): written exclusively by `AgentService.updateAgent`.
  - Session-level model overrides: written exclusively through `AgentSessionRuntimeService.setSessionModel` (delegating SQLite writes to `AgentSessionService.update` / `updateLocalModel` and live ACP switches to `selectLocalSessionModel` + `LocalConnection.syncLocalModelTarget`).
  - Session-level effort and ACP config options: built-in (`claude-code`, `pi-durable`) effort routes through `AgentService.updateAgent` (`configuration.reasoning_effort`); Local (`claude`, `codex`, `cursor`, `acp`) effort and config options route exclusively through `AgentSessionRuntimeService` (`setLocalThoughtLevel`, `setIdleLocalThoughtLevel`, `saveLocalSessionEffortOverride`, `setLocalConfigOption`).
  - Risk confirmation gates (`bypassPermissions`, risky `configOptions`): owned by `AgentSessionRuntimeService` (`assertFullAccessConfirmation`, `assertLocalConfigOptionAllowed` throwing `ConfirmationRequiredError`), never duplicated inside `remoteAccess`.
- **Forbidden crossings**:
  - `remoteAccess` must never hook renderer IPC events; live control synchronization subscribes only to Main domain owner events (`agentSessionService.onSessionUpdated`, `agentService.onAgentUpdated`, `runtime.onLocalSessionUpdated`) via `sessionSyncBridge.ts`.
  - `agentDetailSchema` and `agentLocalRuntimeSummarySchema` must never expose `env`, `encryptedEnv`, `args`, `executableOverride`, account credentials, MCP headers/commands, or host filesystem paths.

## Invariants

- **INV-REMOTE-CTRL-01 (No history revision drift on control edits)**: Control-only mutations (`agent.agents.updateControls`, `agent.sessions.setModel`, `agent.sessions.setEffort`, `agent.sessions.setConfigOption`, `agent.sessions.prepareControls`) never advance `sessions.updatedAt` or `session.historyRevision`; `agentJournal.publishSession(false)` reuses the prior `historyRevision` and deep-equal suppresses no-op frames.
- **INV-REMOTE-CTRL-02 (Strict allowlist & bounded wire budgets)**: `agentLocalRuntimeSummarySchema` exports only allowlisted fields; `agentDetailSchema.instructions` caps at `AGENT_INSTRUCTIONS_MAX_BYTES` (16 KiB UTF-8, setting `instructionsTruncated`); resource refs (`mcps`, `skills`, `knowledgeBases`) cap at 200 items each; `agent.sessions.list` omits `controls`; `boundSessionControls` keeps `session.controls` within 6,144 bytes UTF-8 (stripping descriptions first, then trimming tail `configOptions` with `configOptionsTruncated: true`) so `session.updated` batches stay under 16 KiB.
- **INV-REMOTE-CTRL-03 (Authoritative busy & risk confirmation gates)**: Every session control writer rejects mutations with `CONFLICT` while `getSessionBusyState(..., { scope: 'foreground' }).busy` or `AiStreamManager.hasUnsettledTopicWork` is active. Setting `permissionMode: 'bypassPermissions'` without `confirmedFullAccess: true`, or selecting a `requiresConfirmation: true` / `confirmationValue` option without `confirmedRisk: true`, throws `ConfirmationRequiredError` mapped to `CONFLICT` with `{ confirmationRequired: true }`.
- **INV-REMOTE-CTRL-04 (Post-await grant enforcement)**: Every control handler that performs async I/O (`resolveRemoteAgentAvatar`, `syncEntitledModelsIfStale`, `verifyLocalNativeModel`, `probeLocalNativeModels`, `setSessionModel`, `setLocalThoughtLevel`, `setLocalConfigOption`, `prepareLocalSessionControls`) rechecks `ctx.access.requireAgent()` before mutating or returning, rejecting mid-flight revocations with `GRANT_REVOKED`.
- **INV-REMOTE-CTRL-05 (Runtime parity & canonical effort identity)**:
  - `agent.sessions.prepareControls` warms connections only for enabled ACP Local sessions; built-in and non-ACP Local (`claude`, `codex`, `cursor`) sessions return `{ session }` immediately without spawning a connection.
  - Built-in Agents reject `model: null` on `agent.agents.updateControls` (`CONFLICT`), while built-in Sessions accept `model: null` on `agent.sessions.setModel` to inherit the Agent default.
  - Cursor's dynamic effort parameter ID (`effort`, `reasoning`, `reasoning_effort`, `thinking`) propagates from `listCursorModels` (`RuntimeModelOption.effort.id`) into `LocalAgentModelCatalogSchema` and `modelOptionSchema.effort.controlId`, and accepted Cursor aliases are canonicalized before persistence (falling back to `''` wildcard when uncached) so `restoreLocalSessionOverrides` always matches `CursorConnection.setThoughtLevel` on first connect.
  - Claude alias models (`sonnet` <-> `claude-sonnet-*`) match across `id` and `resolvedModel` during idle validation, idle projection, live `setEffort`, and `restoreLocalSessionOverrides`; both `claude` and `codex` accept `'default'` resets while idle; idle Local sessions routed to Cherry Gateway models never leak or accept native effort overrides; omitting optional `modelId` on connected Local `setEffort` resolves the active `thoughtLevel.modelId`.
  - Managed DeepSeek Harness live gateway aliases (`DEEPSEEK_HARNESS_GATEWAY_ROUTE`) project their Cherry Gateway model identity rather than raw routing JSON.
  - `publishLocalSessionInfo` retains `structuredClone` snapshots so in-place connection mutations cannot suppress subsequent `session.updated` emissions.

## Lifecycle, failure, and recovery

- **Idle -> Connected (First Connect / Reconnect)**:
  1. Client reads `agent.models.list` (learning `source`, `effort.controlId`, `options`, `defaultValue`, `capabilities`) and optionally sets idle controls via `agent.sessions.create({ effort })`, `agent.sessions.setModel`, `agent.sessions.setEffort`, or `agent.sessions.setConfigOption` (for cached non-`liveOnly` ACP options).
  2. Idle effort overrides persist to `local_agent.session_overrides` with canonical `configId` (or `''` wildcard for ACP/uncached Cursor) and fire `onLocalSessionUpdated` -> `session.updated` without bumping `historyRevision`. `localIdleView` applies the same wildcard and alias-matching predicate as `restoreLocalSessionOverrides`.
  3. On first connect (or `agent.sessions.prepareControls` for ACP), `ensureConnection` starts the driver, runs `restoreLocalSessionOverrides` (applying saved `thoughtLevel` and `configOptions` when valid for the live connection), applies configured permission mode, and publishes an immutable `LocalAgentSessionView` snapshot.
- **Connected Live Mutation**:
  - Live ACP `setSessionModel` invokes `selectLocalSessionModel`, persists `updateLocalModel`, and calls `connection.syncLocalModelTarget` so subsequent `reconcile()` sees `'current'` instead of tearing down the connection.
  - Switching a Local session between native and Cherry Gateway models (or clearing via `model: null`) reconciles/rebuilds the connection cleanly and suppresses stale native effort projection.
- **Failure & Recovery Modes**:
  - **Busy session / unsettled stream**: Rejected with `CONFLICT`; no partial DB or cache write occurs.
  - **Grant revoked mid-flight**: Post-await `requireAgent()` throws `GRANT_REVOKED` before mutation or response emission.
  - **Native model probe failure / Cherry Cloud refresh failure**: Returns `TARGET_UNAVAILABLE` / `MODEL_UNAVAILABLE` without corrupting existing configuration.
  - **Stale option or mismatched `modelId`**: Rejected with `CONFLICT`; live connection state remains unchanged.
  - **Idempotent `agent.sessions.create` replay after cache loss**: Because `local_agent.session_overrides` is a debounced cache outside SQLite, replayed creates backfill a missing effort override without overwriting later user edits.
  - **ACP `liveOnly` options while idle**: Filtered out of idle projections and rejected with `TARGET_UNAVAILABLE` until `agent.sessions.prepareControls` connects the session.

## Falsifiable assumptions and revisit conditions

- **Assumption 1**: Additive `.looseObject()` fields plus JSON-RPC `METHOD_NOT_FOUND` probing suffice for mobile/desktop version negotiation without a new `connection.hello` flag. *Revisit if* a future control change introduces incompatible semantics on an existing method name that cannot be detected by field presence or `METHOD_NOT_FOUND`.
- **Assumption 2**: 6,144 bytes UTF-8 for `session.controls` leaves ample headroom inside the 16 KiB `agent.events` batch budget alongside session metadata and framing. *Revisit if* ACP servers routinely require > 16 options or non-truncatable structured option payloads that clients cannot inspect via a dedicated detail RPC.
- **Assumption 3**: Storing transient idle Local effort/config overrides in `CacheService` (`local_agent.session_overrides`, 500-entry LRU) is sufficient because overrides are ephemeral pre-connect preferences and idempotent create replay backfills misses. *Revisit if* multi-device sync or guaranteed crash durability across cache wipes is required (at which point move overrides to a SQLite column/table).
- **Assumption 4**: Cursor SDK effort parameters remain drawn from `['effort', 'reasoning', 'reasoning_effort', 'thinking']` (or explicitly surfaced in `RuntimeModelOption.effort.id`). *Revisit if* `@cursor/sdk` introduces a non-enum or multi-parameter effort schema.

## Alternatives considered

- **Adding a flat `agentControlsVersion: 1` flag to `connection.hello`**: Rejected to prevent hello flag sprawl (consistent with [Remote Task API](2026-11-12-remote-task-api.md) and the `#30737` no-new-hello-flags policy); additive metadata is presence-driven and new RPCs degrade via `METHOD_NOT_FOUND` on older hosts.
- **Routing control edits through `commandId` receipts**: Rejected because desired-state control edits are naturally idempotent and receipts would consume the 10,000-receipt per-device journal budget.
- **Placing risk confirmation or model-switching logic inside `remoteAccess` handlers**: Rejected because duplicating business rules outside `AgentSessionRuntimeService` and `AgentService` causes Desktop/Remote drift.
- **Including `controls` on every `agent.sessions.list` item**: Rejected because verbose ACP `configOptions` would exhaust the 62 KiB page budget.
- **Persisting caller-supplied Cursor effort aliases verbatim**: Rejected because `CursorConnection.setThoughtLevel` requires exact dynamic parameter ID equality (`reasoning_effort` vs `effort`), causing silent override loss on first connect.

## Decision

Implement the modular `packages/remote-protocol/src/agent/controls.ts` table with six idempotent query RPCs (`agent.agents.get`, `agent.agents.updateControls`, `agent.sessions.setModel`, `agent.sessions.setEffort`, `agent.sessions.setConfigOption`, `agent.sessions.prepareControls`), enrich `agent.agents.list`, `agent.models.list` (including `effort.controlId`), `agent.sessions.create` (optional `effort`), and `sessionSchema.controls` using optional fields on `.looseObject()` schemas without adding a `connection.hello` flag, keep all authoritative mutations, busy guards, risk confirmation gates, and override restoration inside Main Owner Services (`AgentService`, `AgentSessionService`, `AgentSessionRuntimeService`), propagate canonical `resolvedModel` and `effort.id` from Local runtime adapters (`@cherrystudio/agent-runtime`, `@cherrystudio/agent-runtime-claude-code`, `@cherrystudio/agent-runtime-cursor`), and enforce strict allowlist redaction and 6 KiB / 16 KiB UTF-8 wire budgets.

## Compatibility and migration

- No SQLite schema migration is required; existing `sessions.local_model`, `sessions.model`, `agents.configuration`, and `CacheService` `local_agent.session_overrides` keys are reused directly.
- All new protocol fields are optional on `.looseObject()` schemas; `@cherrystudio/remote-protocol-v0` consumers continue parsing checkpoints and `session.updated` event batches cleanly.
- Older desktops without these methods return JSON-RPC `METHOD_NOT_FOUND` and omit additive fields; newer clients feature-detect by field presence and graceful `METHOD_NOT_FOUND` handling.
- Workspace package releases are tracked via changesets for `@cherrystudio/remote-protocol` (minor) and `@cherrystudio/agent-runtime`, `@cherrystudio/agent-runtime-claude-code`, and `@cherrystudio/agent-runtime-cursor` (patch).

## Consequences

No new `connection.hello` capability flag is added; clients rely on additive field presence, handle JSON-RPC `METHOD_NOT_FOUND` against older hosts, and fetch `agent.sessions.get` (or subscribe) rather than relying on `agent.sessions.list` for `session.controls`. When `session.controls` exceeds 6 KiB UTF-8, `boundSessionControls` strips descriptions and trims tail `configOptions` with `configOptionsTruncated: true`, so clients must handle partial option lists gracefully. Mobile client UI adoption depends on publishing the minor `@cherrystudio/remote-protocol` release.

## Verification

- AC1 — `packages/remote-protocol/tests/controls.test.ts` (`pnpm test:remote-protocol`): verifies all 6 idempotent query control RPC schemas, optional `agent.sessions.create` `effort`, optional `modelOptionSchema.effort.controlId`, and v0/v1 schema compatibility without introducing a new `connection.hello` capability flag.
- AC2 — `src/main/services/remoteAccess/__tests__/agentControls.test.ts` (`pnpm test:main`): verifies `agent.agents.get` redacts secrets and host paths, enforces the `agentLocalRuntimeSummarySchema` allowlist, and bounds instructions to 16 KiB UTF-8 with `instructionsTruncated`.
- AC3 — `src/main/services/remoteAccess/__tests__/agentControls.test.ts` and `src/main/services/remoteAccess/__tests__/agent.test.ts` (`pnpm test:main`): verify enriched `agent.agents.list` and `agent.models.list` metadata (`agentType`, `presetId`, `modelDefaultKind`, `permissionMode`, `source`, `iconModelId`, `providerIconHint`, `effort.controlId`, `effort`, `serviceTier`, `capabilities`), Claude `resolvedModel` icon identity, and batched `findByIdsTx` lookups.
- AC4 — `src/main/services/remoteAccess/__tests__/agentControls.test.ts` (`pnpm test:main`): verifies `agent.agents.updateControls` validation, `confirmedFullAccess` enforcement, unsupported-mode and built-in `model: null` rejection, idle local `permission_mode` reflection, and `session.updated` broadcast preserving `historyRevision`.
- AC5 — `packages/agent-runtime-cursor/tests/cursorSession.test.ts`, `src/main/data/services/__tests__/AgentSessionService.test.ts`, `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`, `src/main/ai/runtime/__tests__/LocalConnection.modelTarget.test.ts`, and `src/main/services/remoteAccess/__tests__/agentControls.test.ts`: verify `agent.sessions.setModel`, `setEffort` (across built-in, connected/idle ACP, Claude aliases, Codex `default` reset, Cherry Gateway rejection, omitted optional `modelId`, and Cursor dynamic `effort.id` canonicalization through real `CursorConnection.setThoughtLevel` on first connect), `setConfigOption` (with `confirmedRisk`), ACP-only `prepareControls`, `agent.sessions.create` `effort` backfill & Cursor alias canonicalization, busy `CONFLICT` guards, `updatedAt` preservation, and post-await `GRANT_REVOKED` checks.
- AC6 — `src/main/services/remoteAccess/__tests__/agentControls.test.ts` and `packages/remote-protocol/tests/controls.test.ts`: verify `agent.sessions.list` omits `controls`, `boundSessionControls` keeps `session.controls` within 6 KiB UTF-8 (for 16 KiB event batches), and `@cherrystudio/remote-protocol-v0` consumers continue parsing events and checkpoints.
