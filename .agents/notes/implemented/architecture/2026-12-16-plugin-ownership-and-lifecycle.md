# Agent Note: Plugin ownership, service dependencies and failure contracts

Status: implemented

English | [中文](2026-12-16-plugin-ownership-and-lifecycle.zh.md)

The [first-release proposal](../../proposed/simplification/2026-12-29-plugin-contribution-declarations.md) would retire the executable UI manifest and its lazy command worker. It preserves declarative UI, programmatic commands, atomic window publication and activation cleanup.

## Problem

Disabling a package must preserve individual MCP choices, stop new calls and remove UI entries from every window. Before the refactor those outcomes depended on several independent writes. A failed second MCP update could leave the installation disabled, one server active and windows uninformed. A renderer could observe a menu before a later shortcut fails validation. An old RPC could report success after disposal.

This proposal applies the [module boundaries](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md) to the [renderer contribution mechanism](../../implemented/architecture/2026-12-16-renderer-contribution-architecture.md) and [package projections](../../implemented/architecture/2026-12-12-skill-mcp-plugin-migration.md). The tables distinguish current implementations from proposed responsibilities. Source declarations define the signatures. External packages remain limited to approved static UI metadata. Executable command tests use a trusted host fixture.

## Decision

The [official plugin proposal](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) extends these ownership rules to separately verified native packages and hosted MCP endpoints. The static import restriction still applies to ordinary packages.

### Ownership — Who writes each fact, and who can only observe it?

| Fact and identity | Writer | Read-only consumers | State and lifetime |
| --- | --- | --- | --- |
| Package source, revision and user enablement by `pluginId` | [PluginManagerService](../../../../src/main/features/plugins/PluginManagerService.ts) | Window host, settings UI, execution host | Built-ins use Preference, installed packages use installation rows. User choices persist across restarts. The catalog revision orders events within one main process. Determine source from the catalog even when no instance exists. |
| MCP choice by server ID | [MCP data service](../../../../src/main/data/services/McpServerService.ts) | MCP catalog, tool filters, connection admission | Settings writes user intent. Catalog, tools and connections read effective availability. Parent changes never overwrite the choice. |
| Backend instance by `(pluginId, generation)` | [PluginRegistryService](../../../../src/main/services/plugins/PluginRegistryService.ts) | Plugin settings UI, Workspace, RPC callers | Each activation owns its hooks, providers, RPC handlers and cleanup. Static packages have no execution state. |
| Published contributions by window and plugin | Window host using [UiPluginRegistry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) | Menus, shortcuts, command lookup and React views | Readers share one immutable snapshot. Disabling removes active entries. Unregistering also releases static settings and locale registrations. |
| Invocation and dispatch phase | [CommandService](../../../../src/renderer/services/command/CommandService.ts) in a window, backend session for RPC | Menu and shortcut callers, RPC clients | A view owns its handler until unmount. Each call owns its cancellation. One caller cannot cancel shared activation. |
| Environment and Fork publication | [Workspace](../../../../src/main/ai/agents/WorkspaceEnvironmentService.ts) selects a provider. [Fork](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) owns the journal and commit. | Workspace catalog, session list, Fork dialog | The provider creates and compensates external resources. Recovery retains unresolved cleanup across restarts. |

#### Service dependencies and shutdown

Arrows point from caller to dependency. Only the first block describes container dependencies. A method call does not require another managed service.

```text
WhenReady
  PluginManagerService -> PluginRegistryService
                       -> McpCatalogService
                       -> McpRuntimeService

Main calls
  plugin IPC -> PluginManagerService -> PluginInstallationService
  RPC IPC -> PluginRegistryService -> ActivationSession
  AgentSessionForkOperations -> WorkspaceEnvironmentService -> PluginRegistryService

Renderer calls
  CherryPluginUiHostProvider -> UiPluginRegistry
  Menu / Keybinding -> read-only contribution index
  Selected action -> CommandService.execute
  PluginScopeProvider -> BoundPluginScope -> rendererPluginApi (api.window / api.agent)
```

Keep the existing [manager dependencies](../../../../src/main/features/plugins/PluginManagerService.ts). The manager stops accepting changes before dependencies shut down. The manager reserves built-in IDs from the bootstrap list even before registration. It reads Preference to decide which modules to activate at startup and after clearing data. It combines that choice with the runtime snapshot from `getRuntime`. Activation failure changes runtime status while preserving user intent. Initial catalog publication follows reconciliation. The registry never calls back into the manager for installation policy. Consumers that need ready providers must wait for reconciliation or subscribe to activation and retry pending cleanup.

The SDK exports types, authoring helpers and local disposal primitives. The host supplies IPC, persistence, authorization and scheduling. The [server](../../../../plugins/vcs/src/server/surfaces.ts) declares version control slots. The [host controls](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx) bind to the publisher. Other providers can use the same contract.

#### Interface evidence and proposed responsibilities

| Boundary | Current behavior in source | Required guarantee and verification |
| --- | --- | --- |
| Installation and catalog | The [manager](../../../../src/main/features/plugins/PluginManagerService.ts) returns the [SDK](../../../../packages/plugin-sdk/src/shared/index.ts) type `PluginDescriptorSummary` from `setEnabled`. The [IPC route](../../../../src/shared/ipc/schemas/plugin.ts) validates output with `pluginDescriptorSummarySchema`. The manager stamps lists and updates with a process-local `revision`. The runtime owns `generation`. | The manager publishes installation changes. Windows must distinguish events across reinstall independently of activation generation. Reinstall with the same ID and deliver an old list late (I2, I5). |
| RPC identity | The [IPC handlers](../../../../src/main/ipc/handlers/plugin.ts) forward calls to the [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) and scope cancellation to the sender and `callId`. Window destruction and release to the pool abort pending calls. | Derive sender identity from IPC context and bind the generation at admission. Reuse a call ID in two windows to check cancellation ownership (I5). Complete a call after disable to check result ownership (I6). |
| Environment and transaction | [Workspace](../../../../src/main/ai/agents/WorkspaceEnvironmentService.ts) and [Fork](../../../../src/main/ai/agentSession/fork/AgentSessionForkOperations.ts) share the `withForkProvisioner` boundary. The [environment adapter](../../../../src/main/ai/agentSession/fork/environment.ts) uses operations supplied by Workspace. | Workspace selects the provider and keeps the operation alive through compensation. Fork alone owns commit and the recovery journal. Check the journal and external resources after disable or crash (I4, I6). |
| Manifest and SDK | The [manager](../../../../src/main/features/plugins/PluginManagerService.ts) excludes external executable manifests in `readUiManifest`. The [IPC route](../../../../src/shared/ipc/schemas/plugin.ts) declares output as `z.unknown()`. The [window host](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) parses it again with the [manifest parser](../../../../src/renderer/services/plugins/pluginManifest.ts). | Keep checks at both file and IPC boundaries. Public locations and execution profiles must match host permissions. Test trusted fixtures separately from external packages (I7). |
| Window contributions | The [UI registry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) owns each plugin activation. [One projection](../../../../src/renderer/services/plugins/uiContributions.ts) derives slots, panels, themes, settings, translations and the [command index](../../../../src/renderer/services/command/contributions.ts) from those records. | Only the window host may replace published contributions. Menus and shortcuts read the same index version without retaining component references. If the final entry fails, inspect every notification as well as the final state (I3). |

**Tracing a command.** Start with the `resource.context` case in the [manifest tests](../../../../src/renderer/services/plugins/__tests__/pluginActivation.test.ts) for inputs the host accepts. Then read the lazy activation and unload case in the same file. The former checks menu resolution. The latter checks that commands and shortcuts share activation. Neither establishes executable support for installed packages. See the [VCS server](../../../../plugins/vcs/src/server/index.ts) and [host controls](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx) for a package using host controls across both processes.

### Invariants — What survives a change of state or owner?

| ID | Transition | Required observation | Evidence required |
| --- | --- | --- | --- |
| I1 | Enable, disable, upgrade | A managed server is available only when its own preference and its parent allow it. Changing the parent cannot change the preference. A failed stop cannot make new calls admissible. | AC1, AC2 |
| I2 | Uninstall, reinstall with the same ID | A delayed removal, manifest or RPC result from the old installation cannot affect the new one. A failed update may keep the prior snapshot only while it remains authorized. | AC4, AC6 |
| I3 | Invalid last entry, throwing cleanup | No subscriber sees a partial candidate. A failed cleanup leaves no registration that prevents reuse of the ID. | AC5, AC6 |
| I4 | Crash after commit or resource creation | Restart reconstructs availability from committed intent. Unpublished Fork resources stay in the recovery journal until safely resolved. No retry assumes an uncertain write failed. | AC2, AC4, AC8 |
| I5 | Two windows race, then one closes | Equal call IDs remain distinct. A window cannot cancel another's work. An older list response cannot undo a newer event. | AC3, AC6 |
| I6 | Timeout, revocation, shutdown | At most one action starts. A revoked instance cannot publish success. Tracked Fork compensation retains usable handles until it finishes. | AC4, AC7, AC8 |
| I7 | A second implementation joins | Existing consumers still use the public location and provider contracts. Data supplied by an external package cannot grant execution rights. | AC8, AC9, AC10 |

#### How Main preserves these guarantees

**Enablement.** Serialize changes per plugin. Commit intent once, then publish the committed revision even if stopping a connection fails. Reconcile failed stops on retry and startup. Apply the [Skill preference rule](../../archived/bug-fix/2026-12-14-plugin-skill-enable-preference.md) to MCP. Standalone servers use the user choice. Managed servers also require an enabled parent. Missing parents fail closed. Apply this predicate to single reads, list filters, counts and connection admission. Preserve the stored choice during upgrades. Keep database transactions synchronous and perform process I/O outside them.

**RPC.** Key live calls by sender and call ID. Reject duplicate live keys. Completion removes only its own record. On disable, close admission before aborting calls. Discard late success from a revoked generation. Report uncertain outcomes for dispatched writes and never retry them blindly. Window close cancels that window's calls only. A delayed response from a previous activation cannot complete a new call.

**Fork.** The callback spans provisioning, publication and any compensation. Workspace binds the provider and context for the entire callback. Fork sees only domain operations. On disable, abort new work, allow tracked compensation to finish, then invalidate handles and release the session. Recovery after a crash uses the journal. An unavailable provider leaves cleanup pending.

#### Publication and disposal in a window

1. **Parse at entry.** Main verifies package integrity, origin and execution profile. The renderer decodes the static IPC result. Derive the permitted location type and runtime validator from one explicit public subset of `MenuId`. Include `resource.context`, reject `resource.other`, and keep internal locations private. When a UI call invokes window or agent capabilities, [`PluginScopeProvider`](../../../../packages/plugin-sdk/src/ui/scope.ts) binds one immutable `pluginId` scope and [`rendererPluginApi`](../../../../src/renderer/services/plugins/rendererPluginApi.ts) validates inputs and checks the activation lifetime.
2. **Compile before publication.** Resolve local IDs, command references, conditions, shortcuts, ownership and quotas in pure functions. Check collisions against the current snapshot before swapping. A rejected candidate emits no change. Preserve the prior valid snapshot only while its source and grants remain authorized.
3. **Publish once per window.** Apply only newer revisions, including removal. Retain the last revision after removal to reject stale replies. Reconcile list responses with events by revision. Prepare the UI snapshot and the command, shortcut and menu indexes before notifying their readers. Failed setup publishes no entries or locale changes. Report a failing subscriber independently so other readers and the removal handle survive. Existing React views retain local handlers. Cherry and native menus read the same projection.
4. **Dispatch once.** Check the view before invoking its handler. Strip `viewId` from plugin targets. A replacement that times out before dispatch may fall back. After dispatch, request cancellation and report uncertain completion if needed. Never start the default action merely because the timer expired. Keep transactional commands outside the replacement allowlist.
5. **Release by owner.** Detach the instance first. Release active resources in reverse order. On unregister, finish static cleanup, index removal and notification even when a callback throws. Report collected errors last. A late activation releases its own worker and cannot install a handler into a newer instance.

### Subtraction — Which write paths disappear?

This change adds no new authoritative store or global service. The manager assigns catalog revisions. Windows remember the latest revision solely to reject stale responses. Dropping and rebuilding menu, command and shortcut indexes from one snapshot must yield identical query results.

| Existing path | Replacement and deletion condition |
| --- | --- |
| [Manager](../../../../src/main/features/plugins/PluginManagerService.ts) and [Registry](../../../../src/main/services/plugins/PluginRegistryService.ts) both broadcast installation changes | The manager serializes changes and publishes the catalog. The registry retains activation events and no longer stores `installState`. |
| Separate installation sync and generated setup functions | The window reconciles revisions. The [manifest parser](../../../../src/renderer/services/plugins/pluginManifest.ts) returns descriptors. [Activation](../../../../src/renderer/services/plugins/pluginActivation.ts) runs built-in setup and owns lazy trusted workers and disposal. |
| Contribution bridge, SDK registry and shortcut service | [Import checks](../../../../scripts/lint/__tests__/plugin-isolation-boundary.test.ts) restrict index writes to the window registry. Menus and shortcuts only read the index. |
| SDK hook and RPC registries and unused server manifest loader | Main owns the [hook registry](../../../../src/main/services/plugins/HookRegistry.ts). Each activation owns its RPC router. The SDK provides contracts and a stateless invocation helper. |
| Direct provider lookup from [Fork](../../../../src/main/ai/agentSession/fork/environment.ts) | Route creation and recovery through Workspace. Remove direct SDK runtime imports from Fork after disable and recovery tests pass. |

### Enforcement — Which checks catch a regression?

| Guard | Existing evidence | Required change and failure signal |
| --- | --- | --- |
| Types · I3, I7 | [MenuId](../../../../packages/protocol/src/ui/menu.ts) constrains the public locations inferred from the [manifest validator](../../../../src/shared/utils/pluginManifest.ts). | Derive the public location union from the validator and constrain it to `MenuId`. Compile negative fixtures for an internal location, a read-only consumer attempting to publish contributions, and a static package declaring executable commands. A fixture that suddenly compiles must fail CI. |
| Imports · I4, I7 | [SDK dependencies](../../../../packages/plugin-sdk/tests/boundary/dependencies.test.ts) and [plugin import rules](../../../../scripts/lint/__tests__/plugin-isolation-boundary.test.ts) already restrict dependencies. | Reject a Registry import of Manager and a Fork import of the plugin runtime. Check concrete imports against the two bootstrap files. Verify the failure with a temporary forbidden import. |
| SQLite and restart · I1, I4 | [Package integration tests](../../../../src/main/features/plugins/__tests__/PluginManagerService.test.ts) cover Skill preferences. [Fork tests](../../../../src/main/ai/agentSession/fork/__tests__/publication.test.ts) cover compensation. | With production migrations, disable one of two MCP servers, interrupt parent disable and reopen. Compare direct reads, filtered counts and actual admission. Stop the provider between creation and publication and inspect the journal after recovery. |
| Host and SDK · I2, I3, I5, I6 | [Registry tests](../../../../src/main/services/plugins/__tests__/PluginRegistryService.test.ts) cover stale setup. [UI tests](../../../../src/renderer/services/plugins/__tests__/pluginActivation.test.ts) cover lazy activation. | Hold activation and RPC completion behind explicit barriers. Throw during cleanup, reinstall, release the old responses and record every observer notification. Use a virtual clock on both sides of dispatch. |
| Electron · I5, I7 | Unit fixtures can force equal IDs but cannot verify real window ownership. | Use two windows, close one during a call and verify the surviving window's result. Inspect both menu presentations before and after removal. Separately verify that an installed package requesting executable mode is rejected. |

### Evolution — What changes for the next two plugins?

Use the existing [VCS server](../../../../plugins/vcs/src/server/index.ts) and [host controls](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx) as the first implementation. The next two examples are design tests, not shipped plugins.

| Addition | Plugin author changes | Host changes allowed | Failure of the design |
| --- | --- | --- | --- |
| Second plugin, a workspace provider | Implement [the provisioner contract](../../../../packages/plugin-sdk/src/server/agent/index.ts) with a distinct provider ID and rollback. Supply options through the existing slot if needed. | Publish metadata for existing controls through a [server declaration](../../../../packages/plugin-sdk/src/server/surfaces.ts). | A provider-specific branch in Fork, a new Registry map, or a new transaction hook. |
| Third plugin, an installed declarative panel | Supply a package manifest with an existing panel location, localized strings and a declarative view. | No production host changes. Install through the existing package flow. | A bootstrap import, an executable loader, a dedicated IPC route or per-plugin cleanup code. |

A genuinely new capability such as a new privileged action requires a domain owner, an input contract, an authorization rule and a negative test before exposure. Adding another implementation of an existing capability changes none of those contracts.

## Alternatives considered

- A global lifecycle container would duplicate the existing activation session and still leave user intent ambiguous. Keep local resource ownership.
- Per-entry undo can restore the final state but cannot retract observations already delivered. Validate the whole candidate first.
- Waiting for every RPC on shutdown lets one uncooperative handler block shutdown. Reserve mandatory draining for tracked operations with compensation.

## Verification

- AC1 — `migrations/sqlite-drizzle/0065_plugin_ownership.sql`, `src/main/data/services/McpServerService.ts`, and `src/main/features/plugins/PluginManagerService.ts` project effective MCP activation from user preference and parent plugin enablement; covered by `src/main/data/services/__tests__/McpServerService.test.ts` and `src/main/features/plugins/__tests__/PluginManagerService.test.ts`.
- AC2 — `src/main/features/plugins/PluginManagerService.ts` serializes per-plugin mutations, commits intent before publishing monotonic `catalogRevision`, and reconciles pending stops; covered by `src/main/features/plugins/__tests__/PluginManagerService.test.ts`.
- AC3 — `src/main/ipc/handlers/plugin.ts` and `src/main/services/plugins/PluginRegistryService.ts` key live RPC calls by sender and `callId`, isolating cancellation and window closure per sender; covered by `src/main/services/plugins/__tests__/PluginRegistryService.test.ts`.
- AC4 — `src/main/services/plugins/PluginRegistryService.ts` fences activation generations so late RPC completions after disable/re-enable cannot publish success or drop replacement calls; covered by `src/main/services/plugins/__tests__/PluginRegistryService.test.ts`.
- AC5 — `src/renderer/services/plugins/uiPluginRegistry.ts` and `src/renderer/services/plugins/pluginActivation.ts` isolate throwing cleanup and release activated workers cleanly across repeated register/unregister cycles; covered by `src/renderer/services/plugins/__tests__/uiPluginRegistry.test.ts` and `src/renderer/services/plugins/__tests__/pluginActivation.test.ts`.
- AC6 — `src/renderer/services/plugins/uiPluginRegistry.ts` tracks per-plugin `revisions` to reject stale list/removal events and compiles candidates before atomic publication; covered by `src/renderer/services/plugins/__tests__/uiPluginRegistry.test.ts`.
- AC7 — `src/renderer/services/command/CommandService.ts` validates active views, strips `viewId` from plugin targets, and enforces single-dispatch fallback and timeout rules; covered by `src/renderer/services/command/__tests__/contributions.test.ts`.
- AC8 — `src/main/ai/agents/WorkspaceEnvironmentService.ts` (`withForkProvisioner`), `src/main/ai/agentSession/fork/AgentSessionForkOperations.ts`, and `src/main/ai/agentSession/fork/environment.ts` isolate Fork compensation and journal recovery from direct plugin runtime imports; covered by `src/main/ai/agentSession/fork/__tests__/publication.test.ts` and `scripts/lint/__tests__/plugin-isolation-boundary.test.ts`.
- AC9 — `packages/protocol/src/ui/menu.ts`, `src/shared/utils/pluginManifest.ts`, and `src/main/features/plugins/PluginManagerService.ts` constrain public menu locations (`resource.context`) and reject external executable manifests; covered by `src/renderer/services/plugins/__tests__/pluginActivation.test.ts` and `src/main/features/plugins/__tests__/PluginManagerService.test.ts`.
- AC10 — `packages/plugin-sdk/tests/boundary/dependencies.test.ts`, `scripts/lint/__tests__/plugin-isolation-boundary.test.ts`, and `src/renderer/services/plugins/__tests__/uiPluginRegistry.test.ts` verify dependency boundaries, bootstrap isolation, and deterministic index rebuilding.

## Consequences

Older MCP rows may already have lost the user's choice. Preserve known disabled values and never infer consent from parent activation. A revision must remain ordered across uninstall and reinstall for as long as stale responses can arrive. Test startup with a delayed provider before moving activation ownership. Keep the previous SDK facade until built-in consumers and package boundary tests pass.
