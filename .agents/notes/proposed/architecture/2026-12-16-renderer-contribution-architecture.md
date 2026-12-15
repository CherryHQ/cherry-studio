# Agent Note: Unified renderer contribution kernel, package boundaries, and fork target orchestration

Status: proposed

English | [中文](2026-12-16-renderer-contribution-architecture.zh.md)

## Problem

Cherry Studio's renderer currently spans three disconnected extension mechanisms across [Renderer Architecture](../../../../docs/dev/references/architecture/renderer.md) and [module boundaries](2026-12-02-plugin-module-boundaries.md):

1. **Static command/menu registry**: [menus.ts](../../../../src/shared/utils/command/menus.ts) fixes `MenuLocation` and `MENU_CONTRIBUTIONS` at compile time, has no dynamic registration, `Disposable` teardown, first-class submenu target, `toggled` expression, or `disabledReason`, and [CommandContextKeyProvider.tsx](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx) rebuilds and broadcasts an entire `Map` on any key change.
2. **Closure-bound chat/agent `ActionRegistry`**: [sessionItemActions.tsx](../../../../src/renderer/components/chat/actions/sessionItemActions.tsx), [messageMenuBarActions.tsx](../../../../src/renderer/components/chat/messages/frame/messageMenuBarActions.tsx), and [topicContextMenuActions.tsx](../../../../src/renderer/components/chat/actions/topicContextMenuActions.tsx) resolve against [actionRegistry.ts](../../../../src/renderer/components/chat/actions/actionRegistry.ts) using 30-field component-closure contexts, hardcoded `children` arrays, and zero reactivity, while [ResourceListActionContextMenu.tsx](../../../../src/renderer/components/chat/actions/ResourceListActionContextMenu.tsx) bolts those items onto [CommandMenus.tsx](../../../../src/renderer/components/command/CommandMenus.tsx) through placeholder `location="webcontents.context"` and `actionsToCommandMenuExtraItems`.
3. **Unbridged plugin UI runtime and misplaced slots**: [uiPluginRegistry.ts](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) collects `ctx.commands` without routing them into host menus/shortcuts or passing serializable command targets, has no declarative menu/keybinding contribution path (`onCommand` lazy activation or static manifest parity), forces non-view data sources like `agentDiffSourceSlot` in [plugin-sdk agent UI](../../../../packages/plugin-sdk/src/ui/agent/index.ts) through React slot terminology, and lacks Orca-style guardrails (`execution` profile checks, hook failure modes, outbound surface/gesture/ownership gates, and non-React options schemas for third-party plugins).
4. **Siloed workspace capability lookup and unconfigurable Session Fork target**: [WorkspaceEnvironmentAction.tsx](../../../../src/renderer/pages/agents/components/WorkspaceEnvironmentAction.tsx) keeps `useWorkspaceEnvironmentBarData` local to empty-session bars rather than sharing a cross-window catalog with `SessionItem` context menus and `MessageFooter`, while [AgentSessionForkOperations.ts](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) and [AgentSessionForkService.ts](../../../../src/main/data/services/AgentSessionForkService.ts) always inherit the source session's environment with no host-managed target choice (`currentDir` vs newly provisioned isolated environment), WAL-backed plugin rollback, or `ForkSessionDialog`.

This note partially refines §3 of [module boundaries](2026-12-02-plugin-module-boundaries.md) (unifying the renderer contribution kernel, package boundaries, and execution guardrails) and extends [plugin-derived workspaces](2026-12-03-plugin-derived-workspaces.md) (shared cross-window workspace capability catalog and transactional Session Fork target orchestration), building on [Renderer Architecture](../../../../docs/dev/references/architecture/renderer.md) and [Shared Layer Architecture](../../../../docs/dev/references/architecture/shared-layer.md).

## Proposal

### 1. Three core renderer engines plus generic `ExtensionPoint<T>`

Reject monolithic central UI `kind` unions (`'slot' | 'panel' | 'previewer' | 'status-item'`). The renderer contribution kernel exposes strictly **three orthogonal runtime engines** (alongside per-plugin `i18n` and `settings`), separated by whether a capability needs its own cross-domain execution/evaluation engine:

| Engine / Primitive | Ownership | Core semantics |
|---|---|---|
| `CommandService` (+ `KeybindingService`) | Host-owned command dispatcher (`src/renderer/services/command/`) | Built-in strongly typed `BuiltinCommandId` + namespaced `plugin.<pluginId>.<id>`, serializable `CommandTarget` DTOs (`structuredClone`-safe), `FocusScope` + explicit invocation routing, `onCommand` lazy plugin activation, command-owned dialogs (Native OS Menu safe), and allowlisted non-transactional `replaces` with 2 s timeout fallback |
| `MenuRegistryService` + `ContextKeyStore` | Host-owned menu & context evaluation (`src/renderer/services/command/`) | Formal `MenuId`s (`agent.session.context`, `agent.message.footer`, `agent.message.context`, `topic.context`, `command.palette`, etc.), first-class `Submenu` `MenuId`s with `collapseSingle: true`, `command` / `submenu` / `dynamic` items, four-state items (`visible` via `when`, `enabled` via `precondition`, `disabledReason`, `toggled`), zero closed-menu subscriptions, referenced-key-only `ContextKeyStore` subscriptions (`extractReferencedKeys`), and per-open `createOverlay` row context |
| `ExtensionRegistry` (`ExtensionPoint<T>`) | Domain-typed generic token registry (`defineExtensionPoint<T>(id, policy?)`) | Replaces ad-hoc `SlotToken` wrapping non-view providers (e.g., `agentDiffSourceSlot` becomes pure data-source point `agentDiffSourcePoint`); kernel stores, orders, enforces `maxPerPlugin` / `cardinality` quotas, and manages `Disposable` teardown without knowing `T` |

Rendering mode differences belong in **UI-bearing contribution payloads**, never in a central core `kind` switch:

```ts
export type ViewRenderer<TProps> =
  | { readonly mode: 'schema'; readonly schema: DeclarativeOptionsSchema }
  | { readonly mode: 'declarative'; readonly entry: string }
  | { readonly mode: 'component'; readonly component: ComponentType<TProps> }
  | { readonly mode: 'webview'; readonly entry: string; readonly whenHidden?: 'close' | 'keep' }
```

Only Bucket 0 built-ins may submit `mode: 'component'`; third-party plugins use `schema`, `declarative`, or `webview` (`whenHidden` defaults to `'close'`), and host `<SlotOutlet>` wraps every mounted contribution in an `ErrorBoundary` and `PluginScopeProvider`.

### 2. Package boundaries, service dependency DAG, and file placement

Preserve the closed top-level directory layout and downward DAG from [Renderer Architecture](../../../../docs/dev/references/architecture/renderer.md) and [Shared Layer Architecture](../../../../docs/dev/references/architecture/shared-layer.md). Neither core `command/` services nor `@shared` may import `@cherrystudio/plugin-sdk`.

| Package / Layer | Admission rule | Additions in this architecture | Must not contain |
|---|---|---|---|
| `@cherrystudio/protocol` (`packages/protocol/`) | Zero-runtime pure TypeScript types consumed by both host and `plugin-sdk` | `src/domain/commandTarget.ts` (`CommandTarget`), `src/ui/menu.ts` (`MenuId`, controlled `IconToken`, `MenuContributionDescriptor`, `DeclarativeOptionsSchema`) | Runtime code, Zod, React, host internals, or concrete domain SPIs |
| `@shared` (`src/shared/`) | Actively used by both `main` and `renderer`; stateless/immutable only | Pure `extractReferencedKeys(expr)` in [contextExpr.ts](../../../../src/shared/utils/command/contextExpr.ts), multi-state `CommandMenuState` (`disabledReason`, `toggled`), `MenuRegistry` `submenu`/`collapseSingle`/`dynamic` blueprints, `ai.agent.session.fork` `targetEnvironment` schema in [ai.ts](../../../../src/shared/ipc/schemas/ai.ts) | Exported singleton instances or renderer-only catalogs |
| `@cherrystudio/plugin-sdk` (`packages/plugin-sdk/`) | Domain-agnostic host contracts passing the Second-Plugin Test | `defineExtensionPoint`, `ExecutionProfile` (`data` / `declarative` / `sandboxed-ui` / `trusted-worker`), `HookOnErrorMode`; `defineMenu`, `UiPluginContext` (`commands`, `menus`, `keybindings`, `contribute`, `i18n`); Agent Menu/Point tokens + `source` on `AgentWorkspaceProvisioner.provision` + dual-track `schema` / `intent` / `sourceWorkingDirectory` on `agentWorkspaceProvisionerOptionsSlot` | `@renderer/*` / `@main/*` / `@shared/*` imports, concrete plugin IDs, or monolithic `kind` switches |
| `src/renderer/` | Renderer singletons, UI shells, hooks, projections, and domain contributions | `services/command/` (`ContextKeyStore`, `CommandService`, `MenuRegistryService`), `services/plugins/pluginContributionBridge.ts`, `services/agents/WorkspaceEnvironmentCatalogService.ts`, `components/plugins/SlotOutlet.tsx` + `DeclarativeOptionsRenderer.tsx`, `pages/agents/contributions/`, `pages/agents/components/ForkSessionDialog.tsx` | Direct `plugins/*` imports outside `registerBuiltinUiPlugins.ts`, or `services/command/` importing `plugin-sdk` |
| `plugins/*` | Concrete built-in plugin implementations | `WorktreeBaseRefPicker` / `GitBranchStatusPill` / `worktreeProvisioner` consuming `plugin-sdk` subpaths only | `@renderer/*`, `@main/*`, `@shared/*`, or direct `@cherrystudio/protocol` imports |

Service and consumer dependencies inside `src/renderer/` form an acyclic downward graph:

```text
Layer 2: pages/<domain>/contributions/ (e.g. agents Fork/Session/Message + ForkSessionDialog)
            │                      │
            ▼                      ▼
Layer 3: components/command/   services/agents/WorkspaceEnvironmentCatalogService.ts
         hooks/command/         (IPC broadcasts only; 0 deps on command/ or plugins/)
            │
            ▼
         services/plugins/pluginContributionBridge.ts  (only bridge to @cherrystudio/plugin-sdk)
            │
            ▼
         services/command/  (ContextKeyStore, CommandService, MenuRegistryService; 0 plugin-sdk deps)
            │
            ▼
Layer 4: @shared/utils/command, @shared/types/command, @cherrystudio/protocol/ui/*, @cherrystudio/ui
```

Legacy `src/renderer/components/chat/actions/{actionRegistry,actionTypes,actionMenuItems,ActionMenu}` and placeholder `location="webcontents.context"` are retired once `sessionItemActions`, `messageMenuBarActions`, and `topicContextMenuActions` migrate onto formal `MenuId`s and domain command handlers. Oxlint (`oxlint.config.mts`) and package boundary tests mechanically enforce zero imports of `plugin-sdk` or `services/plugins/` inside `services/command/`, `hooks/command/`, and `components/command/`, and zero imports of `command/` or `plugins/` inside `services/agents/`.

### 3. Execution, hook, and HostBridge guardrails (VS Code + Orca alignment)

- **Static declarations and lazy activation**: Manifest `contributes` entries (`commands`, `menus`, `submenus`, `keybindings`, `settings`, `themes`, `i18n`) hydrate `MenuRegistryService`, `KeybindingService`, and `CommandService` with zero plugin code execution; running an unactivated plugin command invokes `ensureActivated('onCommand:' + commandId)` before dispatch.
- **Execution-profile & schema parity**: Enforce `execution: 'data' | 'declarative' | 'sandboxed-ui' | 'trusted-worker'` during manifest load so lower-privilege plugins cannot register code hooks, runtime handlers, or component views; generate manifest schemas and `engines` floor metadata from single-source Zod schemas.
- **Closed hook error semantics**: Main-process hooks declare `onError: 'pass' | 'deny'` (fail-closed errors name the denying plugin) and await only plugins whose manifest explicitly declares that hook.
- **Outbound HostBridge hardening**: Enforce allowed surfaces (`worker`, `panel`, `editor`), `.strict()` parameter validation, transient user activation (recent input gesture + rate limiting) for navigation/save/send calls, ownership-based confirmation (mutations on host or foreign-owned resources prompt the user), and `plugin:<id>` audit attribution; expose synchronous capability checks (`has` + API version).
- **Controlled command override (`replaces`) and declarative state**: Restrict `replaces` to an explicit non-transactional UI/navigation allowlist (never core `fork`, `delete`, or persistence commands) with a 2 s timeout auto-fallback to the built-in handler, non-reentrant built-in invocation, first-installed precedence, and a Settings toggle. Future declarative panels (`mode: 'declarative'`) expose scoped `atom(key, init, { persist: 'memory' | 'plugin' | 'workspace' | 'storage', version, migrate })`.

### 4. Shared workspace capability catalog and transactional Session Fork orchestration

Because `driver.fork(...)` requires `targetCwd` on disk before native runtime checkpoints execute, and plugins cannot participate in host DB atomicity through menus or `session.fork.before` hooks, Session Fork target selection uses host-owned coordination:

1. **Cross-window `WorkspaceEnvironmentCatalogService`**: Extract `useWorkspaceEnvironmentBarData` from [WorkspaceEnvironmentAction.tsx](../../../../src/renderer/pages/agents/components/WorkspaceEnvironmentAction.tsx) into a shared per-`workspaceId` projection (`{ provisioners, environments }`) refreshed by Main IPC broadcasts (`agent.workspace.environment.changed` and `plugin.state.changed`), feeding empty-session bars, `SessionItem` context menus, `MessageFooter`, and `ForkSessionDialog` with zero duplicate per-row `isApplicable` probes.
2. **Fork target contract and UI projection**:
   - Extend `ai.agent.session.fork` ([ai.ts](../../../../src/shared/ipc/schemas/ai.ts)) with optional `targetEnvironment`: `{ kind: 'inherit' } | { kind: 'workspace-root' } | { kind: 'existing'; environmentId: string } | { kind: 'provision'; pluginId: string; provisionerId: string; options: unknown }` (defaulting to `'inherit'`).
   - Host projects cached `provisioners` as dynamic menu items under `MenuId = 'agent.session.forkTargets'` (`collapseSingle: true`), mounted in both `agent.session.context` and `agent.message.footer`. Selecting a direct option executes `agent.session.fork` silently; choosing customizable options opens `ForkSessionDialog` embedding `<SlotOutlet>` for `agentWorkspaceProvisionerOptionsSlot` (extended with optional `intent: 'create' | 'fork'`, `sourceWorkingDirectory`, and dual-track `schema`) plus provisioning progress and cancel.
   - Extend `AgentWorkspaceProvisioner.provision` with optional read-only `source?: { kind: 'fork'; workingDirectory: string; environmentState?: TState }` so `plugins/vcs` resolves the source session's current branch/state cleanly.
3. **Host Saga in [AgentSessionForkOperations.ts](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts)**:
   - Include `targetEnvironment` (or an explicit `operationId`) in fork deduplication keys so concurrent forks to different environments do not collide.
   - Run boundary checks and `optionsSchema` validation first; acquire `PluginRegistryService.runPluginOperation` lifecycle protection before invoking `provision`; persist created environment identity (`{ pluginId, provisionerId, path, state }`) in the durable `AgentSessionForkResources` WAL before executing `driver.fork(targetCwd)`.
   - On crash before DB commit, `recoverOnce()` (running during `onInit()` before plugins activate) **retains** uncommitted journals holding a provisioned environment and triggers `rollback` once the owning plugin activates rather than dropping the journal silently.
   - Commit the new `agent_workspace_environment`, new `agent_session` (pointing to the chosen `environmentId` or `null`), cloned messages/contexts/checkpoints, and `entityWrites` inside [AgentSessionForkService.ts](../../../../src/main/data/services/AgentSessionForkService.ts)'s single `withWriteTx` after `source_changed` verification; on cancel or failure, `cleanup()` jointly removes fork artifacts and runs `provisioner.rollback`.
   - Preserve semantic orthogonality: runtime fork rewinds **conversation history** to `messageId`, whereas workspace provisioning selects the **working directory baseline** (e.g. chosen `baseRef`); it does not silently revert workspace files to a past message timestamp.

### 5. Phased implementation plan

1. **Layer 1 (Core Renderer Kernel)**: Build `services/command/` (`ContextKeyStore`, `CommandService`, `MenuRegistryService`), `extractReferencedKeys`, and `packages/protocol` pure UI types; wire `CommandMenus` and `CommandProvider` with zero `plugin-sdk` dependency.
2. **Layer 2 (Plugin Bridge & Guardrails)**: Implement `ExtensionPoint<T>` renaming `agentDiffSourcePoint`, connect `PluginContributionBridge`, static manifest activation/`onCommand`, `execution` profile enforcement, `whenHidden`, `replaces` fallback, and outbound HostBridge surface/activation/ownership gates.
3. **Layer 3 (Retire `ActionRegistry`)**: Migrate `SessionItem`, `MessageFooter`, and `Topic` menus to formal `MenuId`s and domain command handlers, deleting `actionRegistry.ts`, `actionsToCommandMenuExtraItems`, and placeholder `webcontents.context`.
4. **Layer 4 (Shared Catalog & Fork Target Orchestration)**: Ship `WorkspaceEnvironmentCatalogService` with cross-window invalidation, `agent.session.forkTargets` + `ForkSessionDialog`, and transactional `AgentSessionForkOperations` provisioning + crash recovery.

## Alternatives considered

- **Keep a closed `ContributionKind` union (`'slot' | 'panel' | 'previewer' | 'status-item'`) in core SDK and bridge routing**: rejected because the kernel runs identical storage/quota/disposal code for those shapes, turning business UI placement into a monolithic core switch that breaks Open/Closed and fails the Second-Plugin Test.
- **Let VCS/isolation plugins register `Fork in Worktree` menu actions or run `session.fork.before` hooks**: rejected because plugins lack access to host fork eligibility/checkpoint state, duplicate entries per isolation provider, fail Native OS menu parity cleanly, and escape WAL + atomic `withWriteTx` + joint rollback.
- **Keep `ActionRegistry` bolted onto `CommandContextMenu` via `extraItems`**: rejected because 30-callback closure contexts cannot receive declarative plugin or `onCommand` contributions safely across render/window/sandbox boundaries.
- **Hardcode Git worktrees in host `fork`/`create` flows (Orca model) rather than VCS-agnostic `AgentWorkspaceProvisioner`**: rejected because it couples core host schemas and transactions to Git instead of supporting arbitrary workspace environments (`jj`, CoW clones, containers).
- **Retain whole-`Map` React Context broadcasting in [CommandContextKeyProvider.tsx](../../../../src/renderer/components/command/CommandContextKeyProvider.tsx)**: rejected because connecting list-level `session.*` and plugin context keys would re-introduce list subscription re-render storms.

## Acceptance criteria

- AC1 — Zero-runtime `@cherrystudio/protocol` additions (`CommandTarget`, `MenuId`, `MenuContributionDescriptor`, `DeclarativeOptionsSchema`) and domain-agnostic `@cherrystudio/plugin-sdk` extension primitives pass boundary dependency tests with zero VCS/concrete-plugin leaks, and Oxlint enforces zero `plugin-sdk` or `services/plugins/` imports in `services/command/`, `hooks/command/`, and `components/command/` (verification: unit, lint)
- AC2 — `ContextKeyStore` notifies subscribers only when expressions reference a changed key (`extractReferencedKeys`), supports per-open row `createOverlay` evaluation, and maintains zero subscriptions for closed context/footer menus (verification: unit, renderer)
- AC3 — `MenuRegistryService` and `CommandService` evaluate formal `MenuId`s, first-class `Submenu`s with `collapseSingle`, dynamic projections, and four-state metadata (`visible`, `enabled`, `disabledReason`, `toggled`) across both Cherry and Native OS menus while dispatching serializable `CommandTarget`s and awaiting `onCommand` lazy activation (verification: unit, renderer)
- AC4 — `UiPluginRegistry` and `PluginContributionBridge` unify static manifest declarations and runtime `setup` contributions with `Disposable` teardown, `execution` profile validation, per-plugin contribution quotas, `whenHidden` panel disposal, and `agentDiffSourcePoint` migrated off `Slot` semantics (verification: unit, renderer)
- AC5 — Outbound HostBridge enforces allowed execution surfaces, `.strict()` params, transient user activation, ownership confirmation on foreign mutations, and `replaces` guardrails (allowlisted non-transactional commands only, 2 s fallback timeout, non-reentrant built-in call, Settings toggle, refusal on transactional commands) (verification: unit)
- AC6 — `SessionItem` context menus, `MessageFooter` menus, and `Topic` context menus consume formal `MenuId`s and domain command handlers, removing `ActionRegistry`, `actionsToCommandMenuExtraItems`, and placeholder `webcontents.context` (verification: renderer)
- AC7 — `WorkspaceEnvironmentCatalogService` caches `{ provisioners, environments }` per `workspaceId`, refreshes across all renderer windows on Main `agent.workspace.environment.changed` and `plugin.state.changed` broadcasts, and eliminates duplicate per-row applicability probes (verification: unit, Electron)
- AC8 — `agent.session.forkTargets` projects `currentDir` vs available `provisioners` cleanly inside `agent.session.context` and `agent.message.footer` (`collapseSingle: true` when non-applicable), and customizable choices open `ForkSessionDialog` embedding `agentWorkspaceProvisionerOptionsSlot` (`intent: 'fork'`, `sourceWorkingDirectory`) with progress and cancel controls (verification: renderer)
- AC9 — `AgentSessionForkOperations` provisions `targetEnvironment` with `source.workingDirectory` inside WAL-protected `AgentSessionForkResources` (retaining uncommitted journals until owning plugin activation on crash recovery), commits `agent_workspace_environment` + `agent_session` + `entityWrites` in one `withWriteTx`, and invokes `provisioner.rollback` alongside artifact cleanup on cancel or failure (verification: unit)
- AC10 — Bilingual Spec triplet, cross-links in sibling architecture notes, link integrity, and formatting pass `pnpm docs:check-notes`, `pnpm docs:check-pairing`, and `pnpm docs:check` (verification: docs gate)

## Risks

- **Native OS menu sync evaluation vs cold `workspaceId` cache**: macOS/Windows native context menus must resolve synchronously on click; if an inactive workspace's `provisioners` entry has not been warmed yet, projecting onto `agent.session.forkTargets` falls back cleanly to a single `Fork` item that opens `ForkSessionDialog` after loading capabilities instead of blocking or mutating the open menu.
- **Crash recovery ordering across plugin startup**: `AgentSessionForkOperations.recoverOnce()` runs during Main initialization before plugins activate; retaining provisioned-environment journals until plugin activation avoids orphan directories without stalling Main startup, provided rollback remains idempotent.
- **Transient dual maintenance during incremental PRs**: migrating `sessionItemActions`, `messageMenuBarActions`, and `topicContextMenuActions` across separate PRs temporarily keeps legacy callers alive until Layer 3 completes; migrate one menu owner completely per PR so `ActionRegistry` retires cleanly.
- **Unserializable leakage in legacy closures**: legacy handlers passing callbacks or JSX nodes into command invocations will fail `structuredClone` gates unless dialogs and error feedback remain cleanly inside Command handlers rather than menu descriptors.
