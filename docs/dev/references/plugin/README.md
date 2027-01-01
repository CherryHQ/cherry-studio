---
description: How VCS and GitHub declare host-provided modules, plugin dependencies, and development tools
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - plugins/github/vite.config.ts
  - packages/plugin-cli/src/vite.ts
  - plugins/github/plugin.json
  - plugins/github/src/server/official.ts
  - plugins/github/src/server/reviewMcp.ts
  - plugins/github/src/server/surfaces.tsx
  - plugins/github/src/ui/GitHubApp.tsx
  - plugins/github/src/server/pageContract.ts
  - plugins/github/src/server/pages.ts
  - plugins/vcs/src/server/worktreeBadge.tsx
  - packages/plugin-sdk/src/page/index.ts
  - packages/plugin-sdk/src/page/react.ts
  - packages/ui/src/diff.tsx
  - packages/plugin-sdk/src/server/index.ts
  - src/main/services/plugins/HostedMcpServer.ts
  - src/main/ai/mcp/hostedMount.ts
  - plugins/github/src/slots.ts
  - packages/plugin-sdk/src/server/surfaces.ts
  - src/shared/utils/pluginSurfaces.ts
  - packages/agent-plugin-format/src/workerSlots.ts
  - src/renderer/components/plugins/surfaceModule.tsx
  - plugins/github/src/worker/ReviewSummary.tsx
  - packages/plugin-sdk/package.json
  - src/renderer/components/plugins/PluginSurface.tsx
  - src/renderer/components/plugins/PluginPage.tsx
  - src/renderer/utils/pluginUi.ts
  - src/renderer/utils/agentPluginSlots.ts
  - src/renderer/hooks/plugins/pluginScope.ts
  - src/renderer/hooks/plugins/agentScope.ts
  - src/renderer/types/plugin.ts
  - src/main/services/plugins/pluginCache.ts
  - packages/plugin-sdk/src/server/cache.ts
  - packages/plugin-sdk/src/worker/index.ts
  - packages/ui/src/components/primitives/portal-container.tsx
  - src/main/services/plugins/registerBuiltinPlugins.ts
  - src/main/services/plugins/pluginPersistCache.ts
  - src/main/services/plugins/SurfacePublication.ts
  - src/renderer/services/SurfaceWorker.ts
  - src/renderer/components/plugins/versionControl/addVersionControls.tsx
  - src/main/features/plugins/package/official/legacyBuiltins.ts
  - plugins/vcs/plugin.json
  - plugins/vcs/src/server/surfaces.ts
  - plugins/vcs/vite.config.ts
  - plugins/github/src/server/githubQueries.ts
  - src/main/features/plugins/PluginManagerService.ts
  - packages/agent-plugin-format/src/community.ts
  - scripts/official-plugins/trial.sh
  - scripts/official-plugins/trialCheck.mjs
  - scripts/official-plugins/package.ts
  - scripts/official-plugins/registry.ts
---

# Plugin dependencies

English | [中文](README.zh.md)

For [community plugins](authoring.md), [VCS](../../../../plugins/vcs/package.json) and [GitHub](../../../../plugins/github/package.json), identify who supplies each runtime import.

## Ownership & ACL

- **Plugin SDK** — [Public entries](../../../../packages/plugin-sdk/package.json) cover Server registration, domain clients, GenUI, the Worker runtime and isolated pages. Desktop React providers stay inside the renderer.
- **Version control** — [Git](../../../../plugins/vcs/src/server/surfaces.ts) publishes its [worktree badge](../../../../plugins/vcs/src/server/worktreeBadge.tsx) as GenUI and chooses controls, labels, order and settings. The [renderer](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx) binds shared controls to the publishing plugin’s RPC client. Disabling the plugin withdraws its contributions.
- **External package & skill manager (`src/main/features/plugins/PluginManagerService.ts`)**: Owns `plugin.json` discovery, preview/consent binding (sender, access digest, commit, TTL), package containment checks, official plugin activation, and MCP/skill projection (`src/main/features/plugins/projection/`).
- **Host renderer** — The [slot adapter](../../../../src/renderer/components/plugins/surfaceModule.tsx) binds Server contributions to [Agent slots](../../../../src/renderer/utils/agentPluginSlots.ts) and a [plugin scope](../../../../src/renderer/hooks/plugins/pluginScope.ts). The host imports no React components from Git or GitHub.

## Choose a dependency field

| Field | When to use it | Examples |
| --- | --- | --- |
| `peerDependencies` | The host supplies the Server module at runtime. | `@cherrystudio/plugin-sdk` |
| `dependencies` | The plugin bundles a private library or imports a workspace contract. | `zod`, `@cherrystudio/plugin-vcs` |
| `devDependencies` | Compile, bundle and test the plugin. | TypeScript, Vitest, `react` and `react-reconciler` for the self-contained GitHub Worker |

[Git](../../../../plugins/vcs/vite.config.ts) bundles `zod` with one peer, the SDK. The [contract](../../../../packages/plugin-sdk/src/shared/versionControl.ts) uses [shared types](../../../../packages/protocol/src/domain/versionControl.ts). Git supplies choices, validates input and runs commands. The renderer returns IDs unchanged and refreshes affected views on plugin events.

GitHub’s [Worker](../../../../plugins/github/src/worker/ReviewSummary.tsx) uses `@cherrystudio/plugin-sdk/gen-ui/worker`. The [host](../../../../src/renderer/components/plugins/PluginSurface.tsx) renders with `@cherrystudio/ui/gen-ui`. The [WebView](../../../../plugins/github/src/ui/GitHubApp.tsx) bundles React and public `@cherrystudio/ui` components, fonts and CSS. Git uses host controls and GenUI.

Declare dependencies in `package.json`, entries and permissions in `plugin.json`. The [SDK](../../../../packages/plugin-sdk/README.md) isolates plugin events, storage and caches.

## What the host loads

Git and GitHub install separately via the [signed catalog](publishing.md) with SDK `^1.0.0`. Profiles upgrading from `v2.2.12` with built-in Git or GitHub enabled auto-install and enable their official successors on startup (offline retries; uninstall stays settled). Remote PR pages work without Git. Enable Git for branches, changes, worktrees and diffs. The [upgrade](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql) preserves paths and sessions, transferring unambiguous worktree ownership to `cherry.git`. [Fork recovery](../ai/agent-session-fork.md#publication-and-failure-cleanup) retries pending rollbacks on activation. Reconfigure Git after installation.

**Extensions → Plugins → Get More** lists [official releases](../../../../src/main/features/plugins/PluginManagerService.ts), prompting app upgrades for incompatible ones and **Update** for updates. Details preview local changelogs, metadata, and permissions (**Technical details** lists engine ranges and IDs). Check name, version, and permissions before installing; plugins start disabled. See [update recovery](publishing.md#verify-an-update).

The [build](../../../../plugins/github/vite.config.ts) bundles private dependencies. Cherry supplies the SDK and GenUI JSX runtime. GitHub's sole [Server](../../../../plugins/github/src/server/official.ts) publishes settings, actions and summaries.

Verified names, descriptions and icons survive disabling. Packages declare [defaults](../../../../plugins/github/src/slots.ts) and [placements](../../../../packages/plugin-sdk/README.md#publish-a-standalone-badge). Users reselect shortcuts and badges. Repositories stay put.

Server TSX shares one themed snapshot across mounted slots. Cherry validates `actionRef`. Use `summaryCount` for numbers or read-only GenUI, `SurfaceSnapshot.header` for dynamic actions and `panel` with `header.route` for shortcuts.

[`definePluginConfig`](../../../../plugins/github/vite.config.ts) requires `server`. `workers` and `page` are optional. The [CLI](../../../../packages/plugin-cli/src/vite.ts) validates Workers and inlines scripts, CSS and fonts in `com.cherryai.studio/apps/index.html`.

`page: { react: 'src/ui/GitHubApp.tsx' }` mounts the [default export](../../../../plugins/github/src/ui/GitHubApp.tsx) by `route` inside the SDK error boundary. On failure, the [host](../../../../src/renderer/components/plugins/PluginPage.tsx) clears approvals and offers **Retry**. Scripts render themselves.

WebViews and Servers share a [contract](../../../../plugins/github/src/server/pageContract.ts). The [SDK](../../../../packages/plugin-sdk/README.md#build-an-isolated-page) binds calls to the current model. The [Server](../../../../plugins/github/src/server/pages.ts) checks method, input, route and target before reads or approvals.

Each [activation](../../../../packages/plugin-sdk/README.md#share-reads-and-save-snapshots) shares `ctx.query`. [GitHub](../../../../plugins/github/src/server/githubQueries.ts) invalidates affected queries after writes. Readers reload on revision changes. Use `usePageInvalidation` for manual refresh and [`shouldRefresh`](../../../../plugins/github/src/server/surfaces.tsx) for independent events. [Git](../../../../plugins/vcs/src/server/changesReader.ts) shares native status and file reads on summary demand.

Use `ctx.cache` for disposable snapshots. Clear Cache removes them and refreshes live queries. It preserves drafts, selections and the account and PR links in `ctx.storage` that authorize [review sessions](../../../../plugins/github/src/server/pageAgent.ts). Clear Data resets plugin state.

[Sidebar badge snapshots](../../../../src/main/services/plugins/SurfacePublication.ts) can survive a restart. A provider opts in through `reader.setBadgeCacheKey` after verifying a restart-stable identity for the current read. The host keeps at most 256 presentations per plugin for up to 24 hours, scoped to the session, workspace, environment, locale and verified identity. Cached badges are read-only. A transient badge lookup failure can keep the verified preview visible while other slots continue to update. Clear Cache and Clear Data also remove these snapshots.

Both channels reject `native.ui`, renderer stylesheets and `contributes.mcpServers`.

### Mount a plugin's MCP tools

Enable GitHub and Git, sign in with `gh` and select `cherry.github / review` for one Agent. It and its subagents can [read a PR by number](../../../../plugins/github/src/server/reviewMcp.ts) in that workspace with the page closed. [Registration](../../../../packages/plugin-sdk/README.md#register-an-official-mcp-server) grants no mount. See [approval rules](../ai/tool-approval.md#mcp-approval-contract).

One connection serves Tools, Events, Skills, Tasks, Resources and Prompts. Main verifies the Agent’s mount for delivery, Skill selection, prompt insertion and bounded resource previews. Handlers request roots only when needed. Main and Renderer import [MCP types](../../../../packages/protocol/src/domain/mcp.ts) directly. Plugins get the same catalog and ownership types from the SDK. Credentials stay in the host.

### Interactive plugin slots

Pair the fallback with `viewProps.summary` or `viewProps.header`. [Bundle](../../../../plugins/github/vite.config.ts) TSX, React, matching `react-reconciler` and the [Worker SDK](../../../../packages/plugin-sdk/README.md#add-local-interaction-to-a-slot). Local `onClick` and `onChange` affect one mount. Bound buttons preserve Server IDs, labels, `actionRef` and fact order. Omit children to reuse the [Server layout](../../../../packages/plugin-sdk/README.md#author-a-genui-document).

[Forms](../../../../packages/plugin-sdk/README.md#bind-a-slot-form-to-an-operation) work without Workers. Cherry submits declared fields with defaults and explicit clears. The Server rechecks write targets. For an inline row, bind `summaryInline.hint` to the primary `actionRef`. Hovering or focusing a sibling menu leaves that preview closed. Git opens the native comparison and uses a separate confirmation dialog for all local changes. A suggestion uses `ctx.model` only after the user chooses a commit action.

`pnpm plugin:schemas <directory>` covers static and interactive packages. Declare `native.server`. For a Worker, include the v1 marker `ui.worker` in `hostAccess`, set `workers.protocol` to `1` and declare each contribution ID with its standalone module at `./com.cherryai.studio/workers/summary.mjs` or `./com.cherryai.studio/workers/header.mjs`.

Validation checks the [protocol](../../../../packages/agent-plugin-format/src/workerSlots.ts), paths and code without execution. Activation matches verified entries to slots and IDs registered by `setup(ctx)`. Fixed-route headers cannot use Workers.

Enabling a verified official package also enables its declared Workers. Cherry keeps the marker in the signed digest and excludes it from permission prompts. Each host action still requires its own grant. [Live update approval](publishing.md#approve-live-updates) only governs replacement of a running package. Workers lack DOM, Node, preload and plugin context. Review potential browser network and origin storage access.

Allow 512 KiB per entry, 65,536 UTF-16 units per props payload and 262,144 units plus 1,024 elements per frame. Each [renderer](../../../../src/renderer/services/SurfaceWorker.ts) supports eight mounts at 60 fps each. Badges and fixed shortcuts skip Workers. Crashes, invalid frames or three-second timeouts preserve the server document. Failed reads disable actions. Collapsing a section stops its Worker.

### Run the packaged GitHub trial

Use the [packaged trial](publishing.md#run-the-packaged-github-trial) on macOS arm64 to verify installation, review, offline restart and worktree preservation with local fixtures.

## Invariants

- `INV-PLUGIN-01` — `@cherrystudio/plugin-sdk` exposes only its sealed host-owned subpath exports, keeps `src/shared`, `src/worker`, and `src/server` isolated from forbidden runtime or host imports, and keeps direct dependencies aligned with `pnpm-lock.yaml`. (Enforced by: `packages/plugin-sdk/tests/boundary/dependencies.test.ts`)
- `INV-PLUGIN-02` — Git and GitHub type-check their Servers separately from the GitHub Worker. Neither environment can import host path aliases. Servers have no DOM globals. The Worker has neither `window` nor Node globals. (Enforced by: `plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`, `plugins/github/src/server/__tests__/moduleBoundaries.test.ts`)
- `INV-PLUGIN-03` — `PluginManagerService` binds official plugin install consent to a single sender, access digest, and commit, rejects expired or revoked previews, and refuses to overwrite conflicting archive bytes on disk. (Enforced by: `src/main/features/plugins/__tests__/PluginManagerService.test.ts`)
- `INV-PLUGIN-04` — Plugin-managed MCP servers project read-only `sourcePluginEnabled` from their owning plugin, disable UI activation toggles while the parent plugin is disabled, and strip the read-only field from outgoing DTOs and service writes. (Enforced by: `src/main/data/services/__tests__/McpServerService.test.ts`)
- `INV-PLUGIN-05` — Community and official plugin packaging channels stay strictly isolated: `--community` rejects reserved `cherry.*`, `builtin.*`, and `@cherrystudio/*` namespaces while official verification rejects community tarballs, both without executing package code. (Enforced by: `scripts/official-plugins/community.test.ts`)
- `INV-PLUGIN-06` — Community registry pinning rejects byte modifications to an already-pinned version, retains identity bindings across unlisting without triggering emergency revocation, and keeps host community previews read-only without native execution. (Enforced by: `scripts/official-plugins/registry.test.ts`)
- `INV-PLUGIN-07` — Host-managed plugin UI caches (`useSharedCache`, `usePersistCache`) isolate state per `(pluginId, key)`, keep `useSharedCache` mounts read-only via host `CacheService`, enforce exact UTF-8 disk byte quotas on main `persist-cache.json`, and fence writes behind host `(generation, cacheEpoch)` barriers. (Enforced by: `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx`, `src/main/services/plugins/__tests__/pluginPersistCache.test.ts`)
- `INV-PLUGIN-08` — Each activation has an isolated `ctx.query`. Clear Cache fences in-flight work, resets active queries and retires `ctx.cache` handles without deleting durable state. (Enforced by: `src/main/services/plugins/__tests__/PluginRegistryService.test.ts`, `plugins/github/src/server/__tests__/surfaces.test.ts`)
- `INV-PLUGIN-09` — Typed events validate payloads at the boundary. Git invalidates a checkout before emitting its change event. GitHub observers notify the affected views without a second event-driven fetch. (Enforced by: `packages/plugin-sdk/tests/unit/events.test.ts`, `plugins/vcs/src/server/__tests__/refs.test.ts`, `plugins/github/src/server/__tests__/githubAdapter.test.ts`)

## Deprecated & Anti-patterns

- **Importing Server or desktop code into a page** — Use type-only imports for the page contract. Import runtime bindings from `@cherrystudio/plugin-sdk/page` and components from public UI package entries.
- **Relying on the host to resolve arbitrary npm imports** — Declare direct dependencies in the plugin’s `package.json` and bundle private libraries. Keep host path aliases out of Server and Worker code. Servers have no DOM access. Workers have neither Node globals nor `window`.
- **Expecting the host to load an external React component** — Register contributions with `ctx.registerSurfaces` in the Server. Bundle interactive views with the Worker runtime and ship isolated pages as HTML.
- **Bypassing preview consent binding or overwriting conflicting archives**: Official plugin installs must honor sender, digest, and commit preview locks and refuse to clobber mismatched bytes on disk.
