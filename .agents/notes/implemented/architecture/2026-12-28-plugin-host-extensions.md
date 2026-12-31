# Agent Note: One host extension contract for built-in and packaged plugins

Status: implemented

English | [中文](2026-12-28-plugin-host-extensions.zh.md)

The [plugin discovery decision](../feature/2026-12-30-official-plugin-discovery.md) moves browsing to Discover and supplies release information before download. This note retains the consent and activation boundary.

The [first-release decision](../simplification/2026-12-29-plugin-contribution-declarations.md) removes the unused GitHub UI entry and gives the Worker ID one source. The [page decision](../simplification/2026-12-30-official-plugin-page-entry.md) gives destinations to the plugin. Explicit placements, verified artwork and user preferences remain required.

The [online update decision](2026-12-29-official-plugin-online-updates.md) adds offers for installed plugins while preserving the first-install flow, explicit placement and user preferences.

The [first-release contract](../simplification/2026-12-28-official-plugin-contract-v1.md) removes implicit panels and launchers. The host still owns placement and user overrides.

The [official Git decision](2026-12-28-git-official-package.md) retires the built-in Git exception. Git and GitHub install independently. The existing repository operations and worktree safety guarantees still apply.

The [retired built-in migration decision](2026-12-31-retired-builtin-official-migration.md) automatically downloads, verifies, installs and enables `cherry.git` and `cherry.github` on startup for profiles upgrading from `v2.2.12` with `builtin.vcs` or `builtin.github` enabled. Fresh profiles and profiles where they were disabled still require explicit installation from Discover.

## Problem

The first packaged GitHub build showed a puzzle piece above Git in Create project. The sidebar showed a PR badge before the user opted in. The independent package must preserve the intended layout without requiring the desktop to ship a second GitHub implementation.

## Current behavior and evidence

The following observations describe the baseline at `bf2119fcb98f`. The [built-in registration](https://github.com/CherryHQ/cherry-studio/blob/bf2119fcb98ff94a500adc1fc03b0db9ac1d8dc3/plugins/github/src/ui/index.ts) and the [packaged provider](../../../../plugins/github/src/server/surfaces.tsx) reach the same registry. Switching the summary Worker on or off produces the same declaration. The built-in UI imports three SVGs. The packaged build removed that import path without moving the artwork. The [archive reader](../../../../packages/agent-plugin-format/src/archive.ts) already accepts `assets/*.svg`, but the [manifest projection](../../../../packages/agent-plugin-format/src/manifest.ts) returns only the ID, version and extension. Release tags `v2.2.10` through `v2.2.12` include the static registration. At that revision only the [trial](../../../../scripts/official-plugins/trialMain.ts) connected the signed installer.

| Probe | Result |
| --- | --- |
| Pass the original workspace `order`, badge `defaultVisible`, settings `descriptionKey` or a panel through the [publication schema](../../../../src/shared/utils/pluginSurfaces.ts). | Each is rejected. The [adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) enables the badge and derives a panel from `summary ?? header`. The panel loses its independent title, workspace condition and overview shortcut. |
| Compare Git (10) with GitHub (20) after packaging drops GitHub's order. | [Registration](../../../../src/renderer/services/plugins/pluginActivation.ts) defaults to 100. The [wizard](../../../../src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceCreateDialog.tsx) sorts again with 0. |
| Inspect the regular and Worker archives, then try a badge with `routes: []`. | Both [builds](../../../../plugins/github/vite.config.ts) omit SVGs. The locale filter also drops `plugin.description` and `setup.*`. Empty routes fail validation. Inventing a route requires a matching HTML file in [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts). |
| Open the picker with the CLI missing, then with the user signed out. | Both become the same failure. [WorkspaceSource](../../../../src/renderer/components/plugins/WorkspaceSource.tsx) offers only Retry. The packaged settings form also loses the [status card](https://github.com/CherryHQ/cherry-studio/blob/bf2119fcb98ff94a500adc1fc03b0db9ac1d8dc3/plugins/github/src/ui/GitHubSettingsCard.tsx). |
| Compare a private repository and the PR badge with the [built-in picker](https://github.com/CherryHQ/cherry-studio/blob/bf2119fcb98ff94a500adc1fc03b0db9ac1d8dc3/plugins/github/src/ui/GitHubRepoWorkspaceSource.tsx) and [badge](https://github.com/CherryHQ/cherry-studio/blob/bf2119fcb98ff94a500adc1fc03b0db9ac1d8dc3/plugins/github/src/ui/GitHubPrSidebarBadge.tsx). | The packaged choice drops the owner avatar, privacy marker and suggested project icon. The badge reduces the review to a status label and tone. |

## Bounded context and domain model

A **slot** is a place the host offers. A **contribution** is the plugin's named entry there. Its durable address combines plugin, slot and local contribution ID. A **publication** is the set accepted for one activation generation. A **mount** is one appearance of a view. Pins and visibility outlive both publication and mount.

A **route** names a packaged destination. Several entries can open it. Changing the route, title, language, renderer or row order must not rename a contribution. The workspace source, a repository offered by it and an accepted clone are three different identities.

## Ownership and boundaries

| Owner | Writes | Consumer |
| --- | --- | --- |
| Plugin author and build | Package identity and artwork, typed slot declarations, localized defaults and references to bundled entries | Package reader and activation |
| Plugin server | Scoped business facts, setup guidance, choices and action targets | Host publication and workspace wizard |
| Host domain and registry | Permitted slot shapes, unique ownership, availability, ordering and user overrides | Launchpad, settings, sidebar, overview, panel and wizard |
| [GenUI content protocol](2026-12-28-gen-ui-content-protocol.md) | Meaning of a display tree and its gestures | A host control inside an already chosen slot |
| WebView | Page layout, CSS and temporary selection | Its isolated page, with host approval for effects |

## Invariants

1. One active owner per contribution. Only the host attaches controls to the window. A declaration cannot grant execution rights.
2. Apply the user's saved choice before an explicit contribution default, then the slot default. The registry orders entries once. Overview participation is explicit and independent of panel order.
3. A badge, summary, settings section or workspace source can stand alone without a page. A panel or launcher requires a verified `apps/index.html`. A summary alone creates neither a launcher nor a panel.
4. Package artwork, a repository avatar and a semantic icon in a document have separate sources. No image or saved preference identifies a live business target.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Resume[Authorized installed release] -->|Offline restart| Server
  Browse[Open official catalog] --> Check[Host verifies and selects compatible offers]
  Check -->|Unavailable or invalid| Retry[No new offer]
  Retry -->|Retry| Check
  Check -->|User confirms download| Package[Verify archive and preview permissions]
  Package -->|Cancelled or expired| Discard[Discard preview]
  Package -->|User confirms installation| Catalog[Installed disabled with identity and artwork]
  Catalog -->|User enables| Server[Active server publication]
  Server -->|Validated contributions| Registry[Host slot registry]
  Registry -->|Availability and preferences| Entry[Visible entry]
  Catalog -->|Default artwork| Entry
  Entry -->|Compact content| View[Host control or GenUI]
  Entry -->|Repository choice| Wizard[Workspace wizard]
  View -->|Bound selection| Gate[Host checks current target]
  Entry -->|Explicit page| Gate
  Gate -->|Authorized destination| Page[Isolated WebView with apps/index.html]
  Gate -->|Stale| Refresh[Refresh and wait for a new gesture]
```

Validate the candidate set before replacing its owner. A duplicate contribution or missing required document rejects the candidate. Keep the previous generation only while authorized. Missing optional artwork falls back locally. On disable or replacement, retire views, bindings, choice handles and page callers together. Retain catalog identity and preferences. An accepted clone or Agent turn continues under its own owner.

## Falsifiable assumptions and revisit conditions

A second plugin should publish only a build-status badge, with no HTML, Worker, GitHub fields or host patch. If it needs any of those, find the hidden dependency before expanding the SDK. If a change to a filter re-registers a slot or loses a pin, the lifetime boundary is wrong.

## Alternatives considered

A GitHub glyph in GenUI would leave ordering and settings broken. Mapping built-in preferences to another owner adds permanent exceptions for a one-time layout change. Shipping a dormant copy would retain the coupling to desktop releases. Loading external React revives the [retired renderer dependency](2026-12-18-official-plugin-distribution-and-server.md).

## Decision

### Share the existing slot contract

Built-in plugins keep `defineSlot`, [domain slot tokens](../../../../src/renderer/utils/agentPluginSlots.ts) and `ctx.slots.register`. The [server declaration](../../../../packages/plugin-sdk/src/server/surfaces.ts) shares [serializable slot fields](../../../../packages/protocol/src/domain/pluginSlots.ts) with them under the [SDK ownership rules](../../../../packages/plugin-sdk/README.md). The [registry](../../../../src/renderer/services/plugins/uiContributions.ts) applies user overrides. React components, resolvers and service callbacks stay with their executors.

The server registers one group. The window attaches host-owned renderers to existing tokens. Only data crosses IPC. The following subset uses the package logo by default.

```ts
ctx.registerSurfaces({
  declaration: {
    badge: { id: 'pr-status', labelKey: 'sidebar.badge.pr_status.label', order: 20, defaultVisible: false },
    summary: { id: 'github-pr-summary', labelKey: 'details.pr.list_title', icon: 'pull-request' },
    panel: { id: 'github-pr', titleKey: 'panel.title', order: 40, overview: { order: 40 }, requiresWorkspace: true },
    i18n
  },
  identity, read, readPage
})
```

The server supplies the repository choices. A single scoped read feeds the badge, header and summary, including the fallback for a [declared Worker](2026-12-27-plugin-slot-web-worker.md). A refresh changes content only. The host checks `scope.workspacePath` before offering this panel or its overview shortcut. With no valid selection, the overview shortcut opens the summary. Only a bound selection opens a PR detail page.

### Slot defaults and package assets

- The wizard uses registry order. A plugin opts into panels and launchers separately. The host checks the document and action bindings. The plugin resolves the destination.
- The catalog reads `displayName`, optional `description` and the default logo from the verified package even when disabled. The plugin ID supplies a missing name.
- GitHub bundles `icon.svg`, `pr-review.svg` and `issues.svg` in `com.cherryai.studio/assets/`. The [adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) resolves declared images from the verified archive, then the plugin logo and the host fallback. Semantic glyphs remain available for controls. A declaration cannot supply arbitrary paths, remote brand URLs or HTML.
- Settings and the wizard use the same account-level guidance with localized descriptions. Missing CLI, signed out and temporary errors have distinct recovery instructions. The host can recheck status without a session and never executes the displayed commands.
- A repository choice can show its owner avatar and privacy. An icon suggestion respects a manual choice. Preflight, retry and clone use [opaque choice handles](../../../../src/main/services/plugins/WorkspaceChoices.ts). A stale choice cannot select a same-named repository on another host.

## Compatibility and migration

The [publication contract](2026-12-27-plugin-ui-surfaces.md) retains activation, scoped reads, page approval and accepted work. The desktop excludes both implementations from registration and bundling. Active packages publish their entries. The host rejects legacy slot labels and route tables. Only explicit `panel` and `launchpad` entries create those placements. New fields require a compatible host range.

Pins, badge choices and overview layout stay scoped to their original plugin and contribution IDs. A new address uses its own defaults. Existing repositories stay at their host-owned paths. The host does not copy old preferences, credentials, grants or storage across owners. This narrows the earlier [distribution migration](2026-12-18-official-plugin-distribution-and-server.md) and replaces only the GitHub bootstrap in the [Git integration decision](../feature/2026-12-03-git-github-plugins.md).

### Install by explicit choice

Opening the [official catalog](../../../../src/renderer/pages/marketplace/MarketplacePlugins.tsx) asks main to verify the signed index against the host pin. It lists unrevoked releases compatible with the desktop, SDK, platform and channel. An unavailable index blocks new installations. An enabled package may resume offline after local verification. Startup and ordinary settings visits never fetch a package.

Users see an Official badge, version and size before downloading. The permission review and success notification use the display name from the verified package, then the catalog name, and finally the plugin ID. The host binds consent to the verified identity regardless of the displayed name. Main chooses the source, verifies the bytes and returns a short-lived permission preview bound to the requesting window. Cancellation drops that preview. Installation requires a second confirmation of the same release and capabilities. The installed plugin starts disabled. The user's Enable switch starts the server for the first time. Normal startup recovery applies thereafter. Enabling the verified plugin also enables its declared Workers. The renderer cannot select a key, an arbitrary URL or an executable.

## Consequences

Both plugins need compatible signed releases in the public catalog before desktop rollout. Users install and enable each explicitly, then choose shortcuts and badges. Each package owns its artwork and translations.

## Verification

The [desktop replay](https://github.com/CherryHQ/cherry-studio/pull/30637/artifacts/1) uses a temporary signing key, local catalog, fixture CLI and a fresh profile. It proves the install and activation paths, not public availability.

- AC1 — `SurfacePublication.test.ts` publishes a badge, summary, settings section or workspace source independently with no HTML, refuses navigation and rejects a missing required document.
- AC2 — `build.test.ts` and `PluginSurfaceSlots.test.tsx` check packaged artwork and per-entry fallback. In the [desktop comparisons](https://github.com/CherryHQ/cherry-studio/pull/30636/artifacts/1) Git appears first, GitHub shows its logo and the disabled entry retains its identity. Both server and Worker runs used the same slot IDs.
- AC3 — `PluginSurfaceSlots.test.tsx` checks badge defaults, panel title, workspace availability and independent overview order. With no selection the panel probe showed the summary and opened zero pages. Opting in showed PR 42 with two failed checks from the shared reading.
- AC4 — The trial build rejects desktop imports of GitHub. `PluginRegistryService.test.ts` checks the registered servers and separate repository and worktree roots. A fresh profile shows Git without GitHub. Preferences stay with the original owner.
- AC5 — GitHub's `surfaces.test.ts` distinguishes missing CLI, signed out and temporary errors. Recheck after login showed the private repository and avatar. `WorkspaceSelector.test.tsx` preserves a manual icon and `PluginSurfaceSlots.test.tsx` drops a choice on account reset.
- AC6 — The host opens pages through explicit placements and rejects implicit ones. `officialManifest.test.ts`, `officialDownload.test.ts` and `PluginManagerService.test.ts` exercise engine ranges, eligible versions and Worker activation. The GitHub package uses the same [slot IDs](../../../../plugins/github/src/slots.ts) for the Worker and its fallback.
- AC7 — `PluginManagerService.test.ts` rejects cancelled, expired and cross-window previews. The [installer trace](https://github.com/CherryHQ/cherry-studio/pull/30635/artifacts/1) showed only catalog requests before Download. Install left the switch off until explicit enablement.
- AC8 — Incompatible releases were filtered before download. Missing and invalid catalogs offered no package. Retry loaded the restored signed fixture. Disable and restart did not restore GitHub.
