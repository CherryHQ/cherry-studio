# Agent Note: One host extension contract for built-in and packaged plugins

Status: proposed

English | [中文](2026-12-28-plugin-host-extensions.zh.md)

## Problem

A user installs GitHub, enables it and opens Create project. GitHub appears above Git with a puzzle piece, and the sidebar shows a PR badge before the user has chosen it. The independent package must preserve the intended layout without requiring the desktop to ship a second GitHub implementation.

## Current behavior and evidence

At `bf2119fcb98f` the [built-in registration](../../../../plugins/github/src/ui/index.ts) and the [packaged provider](../../../../plugins/github/src/server/surfaces.tsx) reach the same registry. Switching the summary Worker on or off produces the same declaration. The built-in UI imports three SVGs. The packaged build removed that import path without moving the artwork. The [archive reader](../../../../src/main/features/plugins/package/official/archive.ts) already accepts `assets/*.svg`, but the [manifest projection](../../../../src/main/features/plugins/package/official/manifest.ts) returns only the ID, version and extension. Release tags `v2.2.10` through `v2.2.12` include the static registration. Only the [trial](../../../../scripts/official-plugins/trialMain.ts) currently wires the signed installer.

| Probe | Result |
| --- | --- |
| Pass the original workspace `order`, badge `defaultVisible`, settings `descriptionKey` or a panel through the [publication schema](../../../../src/shared/utils/pluginSurfaces.ts). | Each is rejected. The [adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) enables the badge and derives a panel from `summary ?? header`. The panel loses its independent title, workspace condition and overview shortcut. |
| Compare Git (10) with GitHub (20) after packaging drops GitHub's order. | [Registration](../../../../src/renderer/services/plugins/pluginActivation.ts) defaults to 100. The [wizard](../../../../src/renderer/components/resourceCatalog/dialogs/workspace/WorkspaceCreateDialog.tsx) sorts again with 0. |
| Inspect the regular and Worker archives, then try a badge with `routes: []`. | Both [builds](../../../../plugins/github/vite.config.ts) omit SVGs. The locale filter also drops `plugin.description` and `setup.*`. Empty routes fail validation. Inventing a route requires a matching HTML file in [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts). |
| Open the picker with the CLI missing, then with the user signed out. | Both become the same failure. [WorkspaceSource](../../../../src/renderer/components/plugins/WorkspaceSource.tsx) offers only Retry. The packaged settings form also loses the [status card](../../../../plugins/github/src/ui/GitHubSettingsCard.tsx). |
| Compare a private repository and the PR badge with the [built-in picker](../../../../plugins/github/src/ui/GitHubRepoWorkspaceSource.tsx) and [badge](../../../../plugins/github/src/ui/GitHubPrSidebarBadge.tsx). | The packaged choice drops the owner avatar, privacy marker and suggested project icon. The badge reduces the review to a status label and tone. |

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
3. A badge, summary, settings section or workspace source can stand alone without a page. A page requires a declared route and verified HTML. A summary alone creates neither a launcher nor a panel.
4. Package artwork, a repository avatar and a semantic icon in a document have separate sources. No image or saved preference identifies a live business target.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Builtin[Built-in Git] --> Registry[Host slot registry]
  Browse[Open official catalog] --> Check[Host verifies and selects compatible offers]
  Check -->|User confirms download| Package[Verify archive and preview permissions]
  Package -->|User confirms installation| Catalog[Installed disabled with identity and artwork]
  Catalog -->|User enables| Server[Active server publication]
  Server -->|Validated contributions| Registry
  Registry -->|Availability and preferences| Entry[Visible entry]
  Catalog -->|Default artwork| Entry
  Entry -->|Compact content| View[Host control or GenUI]
  Entry -->|Repository choice| Wizard[Workspace wizard]
  View -->|Bound selection| Gate[Host checks current target]
  Entry -->|Explicit page| Gate
  Gate -->|Valid route| Page[Isolated WebView]
  Gate -->|Stale| Refresh[Refresh and wait for a new gesture]
```

Validate the candidate set before replacing its owner. A duplicate contribution or missing declared page rejects the candidate. Keep the previous generation only while authorized. Missing optional artwork falls back locally. On disable or replacement, retire views, bindings, choice handles and page callers together. Retain catalog identity and preferences. An accepted clone or Agent turn continues under its own owner.

## Falsifiable assumptions and revisit conditions

A second plugin should publish only a build-status badge, with no HTML, Worker, GitHub fields or host patch. If it needs any of those, find the hidden dependency before expanding the SDK. If a change to a filter re-registers a slot or loses a pin, the lifetime boundary is wrong.

## Alternatives considered

A GitHub glyph in GenUI would leave ordering and settings broken. Mapping built-in preferences to another owner adds permanent exceptions for a one-time layout change. Shipping a dormant copy would retain the coupling to desktop releases. Loading external React revives the [retired renderer dependency](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md).

## Proposal

### Share the existing slot contract

Keep `defineSlot`, [domain slot tokens](../../../../packages/plugin-sdk/src/ui/agent/index.ts), `ctx.slots.register` and the [registry](../../../../src/renderer/services/plugins/uiContributions.ts). Define the serializable part of each slot once. Both registration paths use it. The [server declaration](../../../../packages/plugin-sdk/src/server/surfaces.ts) carries these values without redefining the slot or its defaults. Share public value types through `@cherrystudio/protocol` under the [SDK ownership rules](../../../../packages/plugin-sdk/README.md). Keep React components, resolvers and service callbacks with their executors.

The server registers one group. The window attaches host-owned renderers to existing tokens. Only data crosses IPC. The following subset uses the package logo by default.

```ts
ctx.registerSurfaces({
  declaration: {
    routes: [{ id: 'detail' }],
    badge: { id: 'pr-status', labelKey: 'sidebar.badge.pr_status.label', order: 20, defaultVisible: false },
    summary: { id: 'github-pr-summary', labelKey: 'details.pr.list_title', icon: 'pull-request' },
    panel: { id: 'github-pr', titleKey: 'panel.title', order: 40, overview: { order: 40 }, requiresWorkspace: true },
    i18n
  },
  identity, read, readPage
})
```

The server supplies the repository choices. A single scoped read feeds the badge, header and summary, including the fallback for a separately [approved Worker](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md). A refresh changes content only. The host checks `scope.workspacePath` before offering this panel or its overview shortcut. With no valid selection, the overview shortcut opens the summary. Only a bound selection opens a PR detail page.

### Remove the competing defaults

- Remove the wizard's second sort, forced badge visibility, implicit panel creation and minimum route count. Keep the existing route checks for declared pages and actions.
- Keep `displayName` and optional `description` from verified `plugin.json` for the catalog. Use the plugin ID when the display name is absent. The catalog can show them and the default icon without activating the server.
- Bundle the default `icon.svg` and entry overrides `pr-review.svg` and `issues.svg` under `com.cherryai.studio/assets/`. Resolve only verified package images. [PluginIcon](../../../../src/renderer/components/plugins/PluginIcon.tsx) tries entry artwork, plugin artwork, then the host fallback. Keep semantic glyphs for controls. No arbitrary paths, remote brand URLs or HTML insertion.
- Include the description and setup translations. Settings and the wizard share one account-level status without requiring a session. Show it above the existing settings form. Distinguish missing CLI, signed out and temporary failure. The host offers a recheck. Never execute a displayed setup command.
- Carry optional avatar, privacy indication and suggested project icon with each display choice. Respect a manually chosen icon. Continue to resolve preflight, retry and clone through [opaque choice handles](../../../../src/main/services/plugins/WorkspaceChoices.ts). Reject a stale choice even when another host offers the same name.

## Compatibility and migration

The [publication contract](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md) retains activation, scoped reads, page approval and accepted work. Keep Git built in. Remove GitHub from desktop server and UI registration, host aliases and style scans. Only the installed `cherry.github` package can contribute GitHub features. Normalize legacy package declarations once on admission. Require a compatible host range for new fields.

Keep pins, badge choices and overview layout scoped to their original plugin and contribution IDs. A new address uses its own defaults. Do not copy old preferences, credentials, grants or storage. Preserve existing repositories at their host-owned path and leave previous data intact. This narrows the earlier [distribution migration](../../implemented/architecture/2026-12-18-official-plugin-distribution-and-server.md) and replaces only the GitHub bootstrap in the [Git integration decision](../../implemented/feature/2026-12-03-git-github-plugins.md).

### Install by explicit choice

Opening the official catalog in Plugins asks main to verify the signed index with the host pin. Show compatible, unrevoked releases for this desktop, SDK, platform and channel. An empty or unavailable index leaves Git usable. Startup and ordinary settings visits never fetch a package.

Show ID, version and download size before the user authorizes the download. Main chooses the source, verifies the bytes and returns a short-lived permission preview bound to the requesting window. Cancellation drops that preview. Installation requires a second confirmation of the same release and capabilities. Install disabled. Only the user's Enable switch can start a newly installed server. Reuse normal startup recovery thereafter. Worker approval stays separate. Never accept a key, arbitrary URL or executable from the renderer.

## Acceptance criteria

- AC1 — A badge-only package activates with zero HTML files and opens zero pages. The same holds for a lone read-only summary, settings section or workspace source. A missing declared page still prevents partial publication. (verification: SDK fixture and main publication tests)
- AC2 — The server fallback and Worker show Git before GitHub, the expected logo, distinct inbox and Issues artwork and a recognizable disabled catalog entry. Missing optional artwork affects only that icon. (verification: archive inspection and matched Electron screenshots in both themes)
- AC3 — With fresh preferences the PR badge starts hidden. Enabling it shows the PR number and check state from the same read as the summary. The panel uses its own title, requires a workspace and has an independent overview shortcut. Opening that shortcut with no selection shows the summary. (verification: renderer slots and Electron trial with explicit badge opt-in)
- AC4 — A clean desktop registers Git alone among the two integrations. No host bundle imports GitHub. A stale pin or badge choice cannot address another plugin. Existing repositories stay in place. (verification: desktop build, registry and preference tests)
- AC5 — Missing CLI, signed out and temporary failure have distinct recovery paths. Recheck after login loads the repositories. A private repository shows its owner avatar and privacy marker. The avatar suggests a project icon without replacing a manual choice. Switching accounts invalidates the choice. (verification: provider and workspace tests plus Electron trial)
- AC6 — A legacy package still opens its declared pages. A host outside the supported range keeps its compatible release. The replacement produces the same slot addresses with and without Worker approval. (verification: package compatibility and activation tests)
- AC7 — Browsing lists only verified compatible offers. No archive is fetched before download consent. Cancellation, an expired preview or a different window cannot install. Confirming installation leaves the plugin disabled and recognizable until the user enables it. (verification: IPC and settings tests plus a signed Electron fixture)
- AC8 — A missing, invalid or incompatible catalog offers no installation. A retry can recover. Disabling and restarting do not restore a built-in GitHub or silently enable the package. (verification: trust tests and desktop replay)

## Risks

Users must install GitHub and reselect any desired shortcuts. Before rollout, publish a compatible signed release. Without it the installer cannot offer GitHub. Measure the archive and reuse verified artwork across mounts.
