# Agent Note: Give each plugin declaration one owner before first release

Status: proposed

English | [中文](2026-12-29-plugin-contribution-declarations.zh.md)

## Problem

A GitHub author adds a review page. The build must ship it, the Server must offer it, and the host must decide where the user can open it. Two copies of the route list can drift. Tests against the former React entry can pass without exercising the package a user installs.

## Current behavior and evidence

At `9ed8408bdebe`, six declarations have overlapping sources or no production caller.

| Area | Evidence |
| --- | --- |
| GitHub UI | The private `./ui` entry in [package.json](../../../../plugins/github/package.json) repeats seven placements. The [official entry](../../../../plugins/github/src/server/official.ts) calls `ctx.registerSurfaces`. The desktop imports no `githubUiPlugin`. The build still reads three SVGs from `src/ui/assets`. |
| Local UI | [Main](../../../../src/main/features/plugins/PluginManagerService.ts) excludes local `trusted-worker` UI and returns `surfaces` for official packages. Only tests call [registerManifest](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) with a worker activator. |
| Built-in tools | Of 54 individual [catalog entries](../../../../src/shared/ai/builtinPluginTools.ts), 43 are internal. The [Agent editor](../../../../src/renderer/components/resourceCatalog/dialogs/components/builtinTools.ts) and [configuration tool](../../../../src/main/ai/agents/agentConfigTool.ts) select the other 11 before applying their own rules. Browser and Computer Use have separate group rows. |
| Worker | [plugin.json](../../../../plugins/github/plugin.json) and [slots](../../../../plugins/github/src/slots.ts) both spell `github-pr-summary`. The [Worker build](../../../../plugins/github/build.mjs) already reads its entry from the manifest. |
| Pages | The [build](../../../../plugins/github/vite.config.ts) and [Server](../../../../plugins/github/src/server/surfaces.tsx) independently enumerate `detail`, `inbox`, `issues` and `create`. |
| Hooks | [Git](../../../../plugins/vcs/src/server/index.ts) and [GitHub](../../../../plugins/github/src/server/index.ts) list hooks with `onError: 'pass'` and tap the same tokens in setup. The [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) looks up both this list and the independent access grant. |

## Bounded context and domain model

| Fact | Authoritative writer | Consumer and lifetime |
| --- | --- | --- |
| Package identity, engines, entry points, requested access and Worker protocol | Plugin manifest | Installer and host verify a specific signed archive before execution. |
| Page ID within a package | GitHub route list | Build emits one file per ID. The Server publishes the same set for that release. |
| Placement and handler | Plugin Server in `setup(ctx)` | An activation owns its registrations. A window renders only the current publication. |
| Configurable built-in tool | Shared settings catalog keyed by server and tool | The editor and configuration tool share the same IDs across Agent runtimes. Main owns execution and approval. |

## Ownership and boundaries

The [host extension contract](../../implemented/architecture/2026-12-28-plugin-host-extensions.md) owns placement, artwork and preferences. The [window lifecycle](../../implemented/architecture/2026-12-16-plugin-ownership-and-lifecycle.md) keeps atomic publication and disposal when the executable UI manifest path goes away. The [built-in catalog decision](../../implemented/architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md) still owns synchronous settings. Its requirement to mirror internal tools ends when the new consumer tests pass.

[Hosted MCP](../architecture/2026-12-29-official-plugin-hosted-mcp.md) follows the same rule. A plugin registers a server once, the user mounts it per Agent and `tools/list` supplies the tools. Neither the installation manifest nor the built-in catalog needs that list.

## Invariants

1. Deriving a value once in the plugin leaves host verification independent. Verify archive bytes, engine ranges, protocol, explicit placements and effective `hostAccess`.
2. A page file grants no placement. A hook error policy grants no access. A visible tool row grants no execution rights.
3. Keep contribution IDs and `disabledTools` keys stable. An internal tool stays hidden until explicitly added to settings.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
    R[GitHub route IDs] --> B[HTML files]
    R --> S[Server bundle]
    M[Manifest with Worker ID] --> S
    M --> V[Host verifies signed archive]
    B --> V
    S --> V
    V --> H[Run Server setup privately]
    H --> C[Check pages, slots and grants]
    C -->|valid| P[Commit and publish once]
    C -->|invalid| D[Discard candidate registrations]
```

Opening the review inbox uses an explicit launchpad entry and its verified HTML. If the next archive lacks the declared page or an approved Worker targets the wrong slot ID, fail preparation before any new slot or hook becomes visible. Dispose the candidate. Recover only an authorized committed release under the [online update rules](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md). A corrected archive can retry through the same path.

## Falsifiable assumptions and revisit conditions

If an installed plugin can actually load executable UI JSON in production, reproduce that use case and identify its supported registration path before deleting the loader. If Agent settings need to enumerate internal tools, identify the consumer and its permission model before expanding the catalog.

## Alternatives considered

A full static inventory can catch omissions before setup. It also requires a matching catalog edit for every internal tool and cannot prove that a handler works. Keep checks on actual archives, grants and visible choices. Generating another inventory or fetching settings through IPC adds a dependency without serving another consumer.

## Proposal

1. **GitHub UI.** Remove `plugins/github/src/ui/index.ts`, the private `./ui` export and registration-only wiring. Move behavior checks to packaged surfaces before retiring fixtures. Keep the SVGs, locales, settings, page, Worker and shared code used by the build. The packaged Server is GitHub's only registration path.
2. **Local UI.** Remove the `trusted-worker` branch from the [UI schema](../../../../src/shared/utils/pluginManifest.ts), including executable commands, menus, submenus, keybindings and hooks. Delete [compileEntries](../../../../src/renderer/services/plugins/pluginManifest.ts), `registerManifest` and the [workerActions](../../../../src/renderer/services/plugins/pluginActivation.ts) adapter. Exercise `data`, `declarative` and `sandboxed-ui` through `plugin.ui_manifest`. Forbid `allowCommandReplacement` in static settings. Retain programmatic UI commands, the Server's `trusted-worker` execution check and verified slot Workers.
3. **Built-in tools.** Keep only user-configurable rows and groups. Remove `internal()`, `exposure` and both filters on that field. Replace [full parity](../../../../src/main/services/plugins/__tests__/builtinPluginTools.test.ts) with unique, correctly owned visible entries and group checks. Keep [main's complete inventory](../../../../src/main/services/plugins/builtinPluginCatalog.ts), read-only classification, policy and preferences.
4. **Worker.** Read `extensions['com.cherryai.studio'].workers.summary.id` from `plugin.json` for the summary slot. No default ID. Keep the independent [slot match](../../../../src/shared/utils/pluginSurfaces.ts) and Worker approval. A valid static GenUI document remains available when Worker execution lacks approval.
5. **Pages.** Share one data-only list of route IDs between the build and Server. Emit `apps/<id>.html` and derive `routes` from it without running the Server at build time. Keep launchpads explicit and [check every declared page](../../../../src/main/services/plugins/SurfacePublication.ts) at activation.
6. **Hooks.** Remove [ServerPluginModule.hooks](../../../../packages/plugin-sdk/src/server/index.ts) and the registry's duplicate lookup. Register each handler with `ctx.hooks.tap(token, handler)`. For an override use `ctx.hooks.tap(token, handler, { onError: 'deny' })`. Validate the token ID and any supplied policy at registration. [HookRegistry](../../../../src/main/services/plugins/HookRegistry.ts) owns defaults of `pass` for observe/collect and `deny` for transform/policy. Accept only `pass` or `deny`. Keep the activation-owned disposable.

For protected hooks, [access control](../../../../src/main/features/plugins/package/official/access.ts) rejects undeclared access at registration. Check the effective grant and generation before invocation and discard revoked or stale results after awaiting. Error handling only governs handler failure. Git and GitHub keep `agent.context.provide` in the manifest.

## Compatibility and migration

These development contracts have never shipped. Update the SDK, host, plugins and fixtures together. No aliases, dual reads, feature probes, migration or version bump for development builds. Reject unsupported executable UI manifests without converting them. Keep independently supported local UI, community preview and imported MCP data.

## Acceptance criteria

- AC1 — The private package no longer exports `./ui`. Enabling the package without a desktop UI import shows both launchpads, header, summary, badge after opt-in, workspace source and panel once in their applicable contexts. All three packaged SVGs render. Disabling the plugin removes the entries. (verification: GitHub build tests and isolated Electron trial)
- AC2 — The UI schema rejects `trusted-worker` and no executable UI manifest publishes a contribution. Valid local themes, declarative panels, sandboxed pages and workspace options load and unload through IPC. Reserved settings stay blocked and programmatic commands still work. (verification: PluginManagerService, pluginActivation and AgentWorkbench tests)
- AC3 — Adding an internal tool needs no catalog edit and exposes no new setting or configuration ID. Wrong owners and duplicate rows fail validation. Both runtimes retain the same visible IDs, knowledge filtering, groups and saved opt-outs. (verification: built-in catalog, Agent editor and agentConfigTool tests)
- AC4 — Changing only the manifest summary ID in a fixture changes the packaged slot ID. An approved Worker bound to the wrong ID is rejected. With Worker approval withheld, the valid summary still renders as GenUI. (verification: package build and surface publication tests)
- AC5 — Adding a route to the fixture list alone adds the corresponding HTML file and published route. GitHub exposes only `inbox` and `issues` in the launchpad. Removing a declared file rejects the candidate without publishing partial changes. (verification: archive and activation tests)
- AC6 — The SDK drops `ServerPluginModule.hooks`. Git and GitHub tap each hook once. A thrown handler follows its mode default or explicit override. Invalid policies and undeclared protected hooks fail preparation. Revocation during a call drops its result and disposal stops further calls. (verification: SDK types, HookRegistry and PluginRegistryService tests)

## Risks

Tests tied to the old UI entry can conceal missing package behavior. Port the observable cases before dropping those fixtures. A visible-only catalog cannot flag an intended new setting that was never added. Require a consumer test for each new user choice.
