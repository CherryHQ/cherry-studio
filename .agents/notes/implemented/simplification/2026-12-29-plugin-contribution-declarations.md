# Agent Note: Give each plugin declaration one owner before first release

Status: implemented

English | [中文](2026-12-29-plugin-contribution-declarations.zh.md)

## Problem

A GitHub author adds a review page. The build must ship it, the Server must offer it, and the host must decide where the user can open it. Two copies of the route list can drift. Tests against the former React entry can pass without exercising the package a user installs.

## Current behavior and evidence

At `9ed8408bdebe`, GitHub had two UI entry points and two page lists. The Worker ID and hook registrations also had multiple writers. Executable UI manifests had only test callers. Of 54 individual tool rows, the two Agent settings consumers immediately filtered out 43 internal tools.

The [packaged Server](../../../../plugins/github/src/server/official.ts) now registers GitHub's surfaces. [Local UI activation](../../../../src/renderer/services/plugins/pluginActivation.ts) handles non-executable manifests and sandboxed pages. The [Agent editor](../../../../src/renderer/components/resourceCatalog/dialogs/components/builtinTools.ts) and [configuration tool](../../../../src/main/ai/agents/agentConfigTool.ts) read the same [configurable tools and groups](../../../../src/shared/ai/builtinPluginTools.ts).

## Bounded context and domain model

| Fact | Authoritative writer | Consumer and lifetime |
| --- | --- | --- |
| Package identity, engines, entry points, requested access and Worker protocol | Plugin manifest | Installer and host verify a specific signed archive before execution. |
| Page destination | Plugin Server | Placements and actions carry a route. The page renders the requested view. |
| Placement and handler | Plugin Server in `setup(ctx)` | An activation owns its registrations. A window renders only the current publication. |
| Configurable built-in tool | Shared settings catalog keyed by server and tool | The editor and configuration tool share the same IDs across Agent runtimes. Main owns execution and approval. |

## Ownership and boundaries

The [single-entry decision](2026-12-30-official-plugin-page-entry.md) retires the shared route list. Explicit placements and activation checks remain in force.

The [host extension contract](../architecture/2026-12-28-plugin-host-extensions.md) owns placement, artwork and preferences. The [window lifecycle](../architecture/2026-12-16-plugin-ownership-and-lifecycle.md) owns atomic publication and disposal. The [built-in catalog decision](../architecture/2026-12-24-agent-builtin-plugin-tool-catalog.md) owns synchronous settings and covers only user choices.

[Hosted MCP](../architecture/2026-12-29-official-plugin-hosted-mcp.md) follows the same rule. A plugin registers a server once, the user mounts it per Agent and `tools/list` supplies the tools. Neither the installation manifest nor the built-in catalog needs that list.

## Invariants

1. Deriving a value once in the plugin leaves host verification independent. Verify archive bytes, engine ranges, protocol, explicit placements and effective `hostAccess`.
2. A page file grants no placement. A hook error policy grants no access. A visible tool row grants no execution rights.
3. Keep contribution IDs and `disabledTools` keys stable. An internal tool stays hidden until explicitly added to settings.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
    R[GitHub page source] --> B[apps/index.html]
    M[Manifest with Worker ID] --> S[Server bundle]
    M --> V[Host verifies signed archive]
    B --> V
    S --> V
    V --> H[Run Server setup privately]
    H --> C[Check entry, slots and grants]
    C -->|valid| P[Commit and publish once]
    C -->|invalid| D[Discard candidate registrations]
```

Opening the review inbox uses an explicit launchpad entry and the shared document. If the next archive lacks the required HTML or an approved Worker targets the wrong slot ID, fail preparation before any new slot or hook becomes visible. Dispose the candidate. Recover only an authorized committed release under the [online update rules](../architecture/2026-12-29-official-plugin-online-updates.md). A corrected archive can retry through the same path.

## Falsifiable assumptions and revisit conditions

If a new executable UI use case cannot use the Server, a verified Worker or a sandboxed page, review the missing capability and its trust boundary. If Agent settings need to enumerate internal tools, identify the consumer and its permission model before expanding the catalog.

## Alternatives considered

A full static inventory can catch omissions before setup. It also requires a matching catalog edit for every internal tool and cannot prove that a handler works. Keep checks on actual archives, grants and visible choices. Generating another inventory or fetching settings through IPC adds a dependency without serving another consumer.

## Decision

1. **GitHub UI.** The private [package](../../../../plugins/github/package.json) has no `./ui` export. Its Server registers placements once through `ctx.registerSurfaces`. The packaged UI retains its artwork, locales, settings, pages and summary Worker.
2. **Local UI.** The [UI schema](../../../../src/shared/utils/pluginManifest.ts) accepts `data`, `declarative` and `sandboxed-ui` through `plugin.ui_manifest`. It rejects executable `trusted-worker` UI and reserved `allowCommandReplacement` settings. Programmatic commands, the Server execution check and verified slot Workers remain independent.
3. **Built-in tools.** Settings list only configurable tools and groups. [Main's complete inventory](../../../../src/main/services/plugins/builtinPluginCatalog.ts) owns execution. The catalog tests check unique entries, ownership and group membership. Read-only classification, policy and preferences remain separate.
4. **Worker.** [Slots](../../../../plugins/github/src/slots.ts) read `extensions['com.cherryai.studio'].workers.summary.id` from `plugin.json` without a fallback. The host independently [checks the slot](../../../../src/shared/utils/pluginSurfaces.ts) and execution approval. A valid static GenUI summary remains available without Worker approval.
5. **Pages.** The [build](../../../../plugins/github/vite.config.ts) emits `apps/index.html`. The [Server](../../../../plugins/github/src/server/surfaces.tsx) chooses destinations. [Activation](../../../../src/main/services/plugins/SurfacePublication.ts) requires the document for a panel or launcher.
6. **Hooks.** The [SDK](../../../../packages/plugin-sdk/src/server/index.ts) takes a handler and its optional policy at `ctx.hooks.tap(token, handler, { onError: 'deny' })`. [HookRegistry](../../../../src/main/services/plugins/HookRegistry.ts) validates the token ID and accepts only `pass` or `deny`. Observe and collect default to `pass`, transform and policy to `deny`. The activation owns the disposable.

[Access control](../../../../src/main/features/plugins/package/official/access.ts) rejects undeclared protected hooks during registration. Invocation checks the effective grant and activation generation, then discards revoked or stale results. The policy covers handler failure only. Git and GitHub retain `agent.context.provide` in their manifests.

## Compatibility and migration

The SDK, host, plugins and fixtures share one first-release contract. There are no aliases, dual reads, feature probes, migrations or development version bumps. Unsupported executable UI manifests fail validation. Independent local UI, community preview and imported MCP data remain supported.

## Consequences

Registration tests exercise the installed package. GitHub packages its icons from `src/assets` and bundles React with its Worker. The [renderer adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) mounts the Server’s contributions using internal slot tokens. A visible-only catalog cannot detect an omitted user choice, so every new setting needs a consumer test.

## Verification

- AC1 — GitHub's `build.test.ts` and `trial.sh --verify` exercised both launchpads, header, summary, opt-in badge, workspace source and panel. The trial compared all three rendered images with the package bytes and checked removal after disable.
- AC2 — `PluginManagerService.test.ts`, `pluginActivation.test.ts`, `uiPluginRegistry.test.ts` and `AgentWorkbench.test.tsx` checked IPC, supported local UI lifetimes, forbidden manifests and settings, and programmatic commands.
- AC3 — `builtinPluginTools.test.ts`, Agent editor tests and `agentConfigTools.integration.test.ts` checked visible IDs, ownership, duplicates, group and knowledge filtering and saved choices in both runtimes.
- AC4 — GitHub's `build.test.ts` changed only the manifest Worker ID. `SurfacePublication.test.ts` and `PluginManagerService.test.ts` checked mismatched IDs and the static summary without Worker approval.
- AC5 — The GitHub build test checks one document and two launchers. Archive tests reject per-route HTML. Activation tests reject a missing entry before publication.
- AC6 — SDK type checks, Git and GitHub tests, `HookRegistry.test.ts` and `PluginRegistryService.test.ts` covered single registration, failure defaults and overrides, invalid policies, undeclared access, in-flight revocation and disposal.
