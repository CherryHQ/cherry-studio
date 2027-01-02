# Agent Note: First-class local runtime entity and unified local agent profiles

Status: implemented

English | [中文](2026-12-31-first-class-local-runtime.zh.md)

## Problem

Local CLI runtimes (`type = 'local'`) previously conflated two distinct responsibilities on a single `agent` row:

1. **Runtime service host ("Base Local Singleton")**: owned CLI installation linkage, launch target (`executable`, `args`, `env`), encrypted credentials (`encrypted_env`), login state (`account`), runtime enablement, and archival lifecycle.
2. **Conversational Agent profile**: owned prompt, memory, avatar, skills, knowledge bases, MCP servers, channels, scheduled tasks, and built-in Cherry tools.

Because `agent_provider` had no lifecycle columns of its own (`name`, `enabled`, `deleted_at`, runtime defaults), the prior implementation in [Custom local runtime agent profiles](../feature/2026-12-30-local-agent-custom-runtime.md) introduced an immutable JSON flag (`configuration.local_profile: true`) to split local agents into two classes: **Base Local Singletons** (`local_profile !== true`) and **Custom Local Profiles** (`local_profile === true`).

That split caused concrete product and architectural failures:

- **Arbitrary capability restriction on the default agent**: Base Local Singletons hard-hid Cherry built-in tools (`workspace`, `schedules`, `gen-ui`) in both `BuiltinDomainProvider` and `BuiltinToolsField` (leaving only Browser Control, i.e., `1 / 1` when no KB was linked), locked avatar customization, and hid per-agent model/browser controls in `AgentEditDialog` — even though Skills, MCP, Knowledge Bases, Channels, and Scheduled Tasks were editable on the same dialog.
- **Parasitic provider lifecycle**: `AgentProviderService.activeBaseProviderIds` derived runtime enablement by scanning for a non-deleted, enabled Base `agent` row; disabling a runtime in Settings archived an `agent` row and its conversations; changing launch settings required rotating `agent_provider` and manually rebinding sibling Custom Profiles; permanent deletion required Base-protection guards and custom-ACP orphan cascades.
- **Blocked multi-profile independence**: deleting or customizing the initial auto-created local agent could not be decoupled from the underlying runtime and its credentials.

## Bounded context and domain model

| Concept | Identity and lifetime |
| --- | --- |
| Local Runtime (`local_runtime`) | First-class managed local CLI/SDK connection with stable UUID `id`, `name`, optional `preset_id`, `current_provider_id` (FK to `agent_provider`), `enabled`, `default_model`, timestamps, and nullable `deleted_at`. Owned by Settings -> Local Agents. |
| Provider Launch Snapshot (`agent_provider`) | Immutable launch-target and credential snapshot (`preset_id`, `executable`, `args`, `env`, `encrypted_env`, `account`) referenced by `local_runtime.current_provider_id` and historical `agent_session_context.local_provider_id`. Rotated on launch-target changes; garbage-collected once unreferenced. |
| Agent Runtime Binding (`agent_provider_binding`) | 1:1 row per local `agent` linking `agent_id` (PK, cascade delete) to `runtime_id` (FK to `local_runtime`, restrict delete), with per-agent `enabled` and nullable `model` override. Browser access is governed uniformly by the built-in Browser Control tool (`mcp__browser` in `disabledTools`) and global browser setting rather than a separate binding policy. |
| Local Agent (`agent`, `type = 'local'`) | Equal conversational Agent profile with UUIDv4 `id`, data directory, customizable avatar (defaulting to `LocalAgentIcon` when untouched), prompt, memory, skills, knowledge bases, MCP servers, channels, tasks, and unified Cherry built-in tools. No `local_profile` flag exists. |

## Ownership and boundaries

| Owner | Responsibility |
| --- | --- |
| [agentProvider.ts](../../../../src/main/data/db/schemas/agentProvider.ts) & [0074_first_class_local_runtime.sql](../../../../migrations/sqlite-drizzle/0074_first_class_local_runtime.sql) | Define `local_runtime`, update `agent_provider_binding` to reference `runtime_id` with nullable `model` override, backfill existing Base/Custom rows into `local_runtime`, and remove `configuration.local_profile`. |
| [AgentProviderService.ts](../../../../src/main/data/services/AgentProviderService.ts) & [localRuntimes.ts](../../../../src/main/data/api/handlers/localRuntimes.ts) | Authoritative SQLite owner and DataApi read projection (`/local-runtimes`, `/local-runtimes/:runtimeId`) for `local_runtime`, `agent_provider`, and `agent_provider_binding`: CRUD, launch snapshot rotation (updating `local_runtime.current_provider_id` without sibling rebinding), effective projection resolution, and pruning soft-deleted runtimes and unreferenced snapshots. |
| [AgentService.ts](../../../../src/main/data/services/AgentService.ts) & [AgentLifecycleService.ts](../../../../src/main/ai/agents/AgentLifecycleService.ts) | Manage all agents uniformly without Base/Custom branching or Base-delete cascades. |
| [ai.ts](../../../../src/main/ipc/handlers/ai.ts) & [LocalAgentAuthService.ts](../../../../src/main/services/localRuntime/LocalAgentAuthService.ts) | Expose runtime lifecycle commands (`ai.local_runtimes.*`) and `runtimeId`-aware CLI check/login/model/terminal operations; auto-create one default local agent on first runtime enable when no active agent uses that runtime. |
| [BuiltinDomainProvider.ts](../../../../src/main/ai/mcp/gateway/providers/BuiltinDomainProvider.ts) & [builtinTools.ts](../../../../src/renderer/components/resourceCatalog/dialogs/components/builtinTools.ts) | Expose the full Cherry built-in tool catalog (`browser`, `computer-use`, `workspace`, `schedules`, `files`, `web-search`, `image-generation`, `gen-ui`, `extensions` CLI/skill management, plus `knowledge` when bound/selected) to every `supportsSessionMcp` local agent, governed strictly by `disabledTools`, global preferences, and live CLI `permissionMode`. |
| [LocalAgentDirectory.tsx](../../../../src/renderer/pages/localAgents/components/LocalAgentDirectory.tsx) & [AgentEditDialog.tsx](../../../../src/renderer/components/resourceCatalog/dialogs/edit/AgentEditDialog.tsx) | Separate runtime management (`/local-runtimes`, toggle `enabled` without archiving agents) from equal agent editing (full built-in tools including Browser Control, avatar picker, per-agent model override). |

## Invariants

- **First-class runtime lifecycle**: `local_runtime` owns `enabled`, `deleted_at`, `name`, `default_model`, and `current_provider_id`. Disabling a runtime sets `local_runtime.enabled = false`, stops active connections/WebUI, and pauses bound agents' schedules without soft-deleting any `agent` or archiving conversations.
- **Stable runtime identity with snapshot isolation**: Rotating `agent_provider` on launch-config changes updates only `local_runtime.current_provider_id`. `local_runtime.id` never changes, no sibling `agent_provider_binding` rows need rewriting, and `agent_session_context.local_provider_id` continues to detect launch-target cutovers and trigger fresh handoffs.
- **Unified local agents (no `local_profile`)**: Every `type = 'local'` agent has identical schema, lifecycle, avatar customization (falling back to `LocalAgentIcon` only when untouched via `usesLocalRuntimeDefaultAvatar`), edit controls, and Cherry built-in tool eligibility. Deleting or archiving any local agent never disables or deletes its `local_runtime` or affects sibling agents.
- **Opt-out built-in tools with zero-gateway short-circuit**: Every local agent with `supportsSessionMcp` can toggle the full Cherry built-in tool catalog (`browser`, `computer-use`, `workspace`, `schedules`, `files`, `web-search`, `image-generation`, `gen-ui`, `extensions` CLI/skill management, and `knowledge` when linked/selected). Automation (`browser` + `computer-use`) reads live runtime `permissionMode()` rather than static `agent.configuration.permission_mode`, enforcing read-only browser / no desktop control in `plan` mode and live bypass propagation. Disabling all gateway capabilities keeps `hasPotentialTools() === false` so blank sessions still omit the Session MCP Gateway and preserve ACP `without-mcp` sharing.
- **Referential safety and automatic cleanup**: `agent_provider_binding.runtime_id` uses `ON DELETE RESTRICT`. Deleting a custom ACP runtime hard-deletes it immediately when zero bindings reference it, or soft-deletes and disables it when bindings exist; once the last referencing agent is permanently deleted, `pruneUnreferencedTx` removes the soft-deleted runtime and unreferenced `agent_provider` snapshots.

## Lifecycle, failure, and recovery

- **First-time runtime enable**: Enabling a preset or custom ACP `local_runtime` creates/enables the `local_runtime` row and, if zero active agents bind to it, creates one default local agent named after the runtime so onboarding remains one-click. Re-enabling an already-used runtime re-activates existing bound agents without creating duplicates.
- **Launch settings change**: Updating `executableOverride`, `args`, `env`, or `encryptedEnv` on a `local_runtime` inside `withWriteTx` mints a new `agent_provider` row (preserving old rows referenced by `agent_session_context`), updates `local_runtime.current_provider_id`, clears incompatible `agent_session.local_model` overrides on bound agents, invalidates ACP capability cache and warm connections, and prunes unreferenced snapshots.
- **Authentication / logout**: Updates `account` and/or `encryptedEnv` in-place on `local_runtime.current_provider_id` (guarded by `expected` precondition) so all agents bound to that runtime immediately share the updated login state.
- **Runtime disable / custom ACP delete**: Disabling sets `local_runtime.enabled = false`, stops managed WebUI and live connections, and sets bound agents' scheduled tasks to `'disabled'`. Deleting a custom ACP runtime with bound agents marks `local_runtime.deleted_at` and disables it (rather than cascade-deleting user agents); when those agents are later permanently deleted, `pruneUnreferencedTx` cleans up the soft-deleted runtime and snapshots.
- **Migration recovery**: `0074_first_class_local_runtime.sql` creates `local_runtime`, backfills one runtime per distinct `agent_provider_binding.provider_id` (preserving custom ACP Base IDs for existing shortcuts and `agentOrder`), conservatively migrates legacy `browser_control` restrictions (`'disabled'`, `'readonly'`, and implicit custom-ACP opt-out) into `agent.disabled_tools` (`mcp__browser`), rebuilds `agent_provider_binding` to reference `runtime_id` with nullable `model`, strips `configuration.local_profile`, and leaves `agent_provider` and `agent_session_context` rows untouched.

## Falsifiable assumptions and revisit conditions

- **Assumption**: Reusing the migrated custom ACP Base `agent.id` as `local_runtime.id` cannot collide with any other migrated runtime ID. *If falsified* (e.g., a corrupted DB where an `agent.id` equals another group's `provider_id`), fall back to deterministic collision-safe ID derivation in the migration SQL.
- **Assumption**: Auto-created local agents exposing the unified Cherry built-in tool catalog (`workspace`, `schedules`, `gen-ui`) over the single in-process `SessionMcpGateway` do not regress cold-start latency or context size because `SessionMcpGateway` folds catalogs > 10 tools behind `tool_search`/`tool_invoke` and runs in-process without stdio shims. *If falsified* on a specific CLI harness, pre-populate `disabledTools` on newly auto-created agents for that harness while keeping all switches visible and toggleable in the UI.

## Alternatives considered

- **Keep Base/Custom split and only unhide built-in tools on Base agents**: Rejected because it leaves the root data-model defect intact — login/runtime lifecycle remains coupled to a privileged `agent` row, disabling a runtime still archives an agent and its chats, and Base-vs-Custom special cases stay scattered across services and UI.
- **Extend `agent_provider` directly with `name`, `enabled`, `deleted_at`, and `superseded_by` instead of adding `local_runtime`**: Rejected because `agent_provider` rotates its primary key on every launch-config edit so `agent_session_context.local_provider_id` detects cutovers; mixing stable runtime identity with mutable/historical launch snapshots breaks stable runtime URLs/shortcuts and complicates uniqueness and filtering.
- **Mutate `agent_provider` in-place and add a separate launch revision column to `agent_session_context`**: Rejected because it requires rebuilding `agent_session_context` (a large high-traffic table) and rewriting thread-ownership cutover logic, whereas keeping `agent_provider` as the launch snapshot leaves `agent_session_context` completely untouched.

## Decision

Partially supersede [Custom local runtime agent profiles](../feature/2026-12-30-local-agent-custom-runtime.md) — specifically replacing its Base Local Singleton vs Custom Local Profile split, `configuration.local_profile`, D1 Base builtin-domain restriction, and D3 Base-delete cascade while retaining its single `SessionMcpGateway`, D2 signature splitting, and `AgentGlobalSkillService` opt-in local skill default:

1. Added `local_runtime` table and migrated `agent_provider_binding` from `provider_id` to `runtime_id` (nullable `model` override) via `migrations/sqlite-drizzle/0074_first_class_local_runtime.sql` while stripping `configuration.local_profile`.
2. Exposed read-only `/local-runtimes` and `/local-runtimes/:runtimeId` DataApi endpoints and `ai.local_runtimes.*` IpcApi lifecycle commands (`create`, `update`, `delete`, `select_model`), plus `runtimeId` support on `ai.local_agents.*` operations.
3. Refactored `AgentProviderService`, `AgentService`, `AgentLifecycleService`, `AiUsageRecordService`, `RedactionAuditService`, `BuiltinDomainProvider`, and `AcpConnection` to eliminate all Base/Custom branching.
4. Refactored `LocalAgentDirectory`, `AgentEditDialog`, `BuiltinToolsField`, `ResourceCreateWizard`, and avatar/sidebar surfaces to manage runtimes via `/local-runtimes` and treat every local agent equally.

## Compatibility and migration

- Shipped migrations remain untouched; appended migration `0074_first_class_local_runtime.sql` creates `local_runtime`, backfills existing preset and custom ACP runtimes from `agent_provider_binding` + `agent` + `agent_provider`, rebuilds `agent_provider_binding` to reference `runtime_id`, and removes `configuration.local_profile`.
- Existing `agent` rows (both former Base singletons and former Custom Local Profiles) survive intact with all sessions, messages, tasks, channels, skills, knowledge bases, and MCP bindings preserved.
- Existing `agent_provider` encrypted credentials (`encrypted_env`), `account` records, and `agent_session_context.local_provider_id` links require zero re-encryption or session migration.
- Existing `/settings/local-agents?id=<presetId|customId>` routes and sidebar shortcuts resolve seamlessly via `presetId`, `runtimeId`, or fallback `agentId -> agent.localRuntime.runtimeId`.

## Consequences

- Every local agent (including auto-created preset agents such as Google Antigravity) exposes the unified Cherry built-in tool catalog (`11` items without KB — Browser Control, Computer Use, Workspace, Schedules, Files, Web Search, Image Generation, Gen UI — `13` with KB, `0 / 0` on OpenClaw, plus `extensions` CLI/skill management over the gateway), editable avatar with `LocalAgentIcon` default fallback, and per-agent model override.
- Runtime credentials, login state, launch configuration, and enablement live cleanly on `local_runtime` + `agent_provider` snapshots; disabling a runtime never archives agents or chats, and deleting any agent never disturbs its runtime or siblings.
- `AgentProviderService`, `AgentService`, `BuiltinDomainProvider`, `AcpConnection`, and renderer UI shed all `local_profile` / Base-vs-Custom branching and Base-delete cascade complexity.
- Auto-created local agents on `supportsSessionMcp` runtimes now mount `SessionMcpGateway` by default unless the user disables built-in Cherry tools; disabling all gateway tools still short-circuits gateway acquisition and restores ACP `without-mcp` process sharing.

## Verification

- AC1 — `pnpm db:migrations:check` and `pnpm test:main src/main/data/db/__tests__/firstClassLocalRuntimeMigration.test.ts src/main/data/db/__tests__/applyMigrations.test.ts src/main/data/db/__tests__/applyMigrations.populated.test.ts`: verifies `0074_first_class_local_runtime.sql` migrates preset Base, archived Base, custom ACP Base, Custom Local Profile, and active `agent_session_context` rows into `local_runtime` + `agent_provider_binding(runtime_id)` with zero foreign-key violations and removes `configuration.local_profile`.
- AC2 — `pnpm test:main src/main/ai/mcp/gateway/__tests__/providers.test.ts src/main/ai/mcp/servers/__tests__/automationRepl.test.ts src/main/ai/agents/builtin/__tests__/builtinAgentCapabilities.test.ts src/main/ai/runtime/acp/__tests__/AcpConnection.customProfile.test.ts` and `pnpm test:renderer src/renderer/components/resourceCatalog/dialogs/components/__tests__/BuiltinToolsField.test.tsx src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx`: verifies unified Cherry built-in domains (`browser`, `computer-use`, `workspace`, `schedules`, `files`, `web-search`, `image-generation`, `gen-ui`, `extensions` CLI/skill management, plus `knowledge` when linked/selected) and live `permissionMode()` automation enforcement across all local agents without Base/Custom branching.
- AC3 — `pnpm test:main src/main/data/services/__tests__/LocalAgent.test.ts src/main/data/services/__tests__/AgentService.customLocal.test.ts src/main/ipc/handlers/__tests__/ai.test.ts`: verifies disabling a `local_runtime` sets `enabled: false`, hides bound agents from selectable lists, pauses bound schedules without archiving agents/chats, and re-enabling restores availability without duplicating agents.
- AC4 — `pnpm test:main src/main/data/services/__tests__/LocalAgent.test.ts src/main/data/services/__tests__/AgentService.customLocal.test.ts src/main/ai/agentSession/__tests__/threadOwnershipCutover.test.ts`: verifies updating launch settings rotates `local_runtime.current_provider_id` to a new `agent_provider` snapshot while keeping `local_runtime.id` stable, preserving historical `agent_session_context.local_provider_id` rows for handoff detection, and propagating immediately to all bound agents.
- AC5 — `pnpm test:main src/main/data/services/__tests__/LocalAgent.test.ts src/main/data/services/__tests__/AgentService.customLocal.test.ts`: verifies deleting/archiving any local agent leaves `local_runtime`, credentials, and siblings intact, while deleting a custom ACP runtime hard-deletes when unbound or soft-deletes when bound and auto-prunes after the last referencing agent is permanently deleted.
- AC6 — `pnpm test:renderer src/renderer/pages/localAgents/components/__tests__/LocalAgentDirectory.test.tsx src/renderer/components/resourceCatalog/dialogs/create/__tests__/ResourceCreateWizard.test.tsx src/renderer/components/resourceCatalog/dialogs/create/steps/__tests__/BasicInfoStep.test.tsx src/renderer/components/resourceCatalog/dialogs/edit/__tests__/EditDialogs.test.tsx src/renderer/components/chat/resourceList/base/__tests__/resourceEntityIcon.test.tsx`: verifies `/local-runtimes` directory management, `ai.local_runtimes.*` commands, wizard runtime selection, and equal local agent editing with default `LocalAgentIcon` fallback.
