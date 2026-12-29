---
description: How VCS and GitHub declare host-provided modules, plugin dependencies, and development tools
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - plugins/github/vite.config.ts
  - plugins/github/build.mjs
  - plugins/github/plugin.json
  - plugins/github/src/server/official.ts
  - plugins/github/src/slots.ts
  - packages/plugin-sdk/src/server/surfaces.ts
  - src/shared/utils/pluginSurfaces.ts
  - src/renderer/components/plugins/surfaceModule.tsx
  - plugins/github/src/worker/ReviewSummary.tsx
  - packages/plugin-sdk/src/ui/scope.ts
  - packages/plugin-sdk/src/ui/query.ts
  - packages/plugin-sdk/src/server/cache.ts
  - packages/plugin-sdk/src/worker/index.ts
  - packages/ui/src/components/primitives/portal-container.tsx
  - src/main/services/plugins/registerBuiltinPlugins.ts
  - src/main/services/plugins/pluginPersistCache.ts
  - src/main/services/plugins/SurfacePublication.ts
  - src/renderer/services/SurfaceWorker.ts
  - src/renderer/components/plugins/versionControl/addVersionControls.tsx
  - plugins/vcs/plugin.json
  - plugins/vcs/src/server/surfaces.ts
  - plugins/vcs/vite.config.ts
  - src/renderer/services/plugins/pluginUiQuery.ts
  - src/main/features/plugins/PluginManagerService.ts
  - src/main/features/plugins/package/community.ts
  - scripts/official-plugins/trial.sh
  - scripts/official-plugins/trialCheck.mjs
  - scripts/official-plugins/package.ts
  - scripts/official-plugins/registry.ts
---

# Plugin dependencies

English | [中文](README.zh.md)

When adding an import to [VCS](../../../../plugins/vcs/package.json) or [GitHub](../../../../plugins/github/package.json), decide who supplies the module at runtime.

## Ownership & ACL

- **Plugin SDK contract (`packages/plugin-sdk`)**: Owns the sealed host-facing subpath exports and React plugin scope (`packages/plugin-sdk/src/ui/scope.ts`), keeping `src/shared`, `src/ui`, and `src/server` isolated from forbidden runtime or host imports.
- **Version control slots** — [Git](../../../../plugins/vcs/src/server/surfaces.ts) selects the controls, labels, order and settings. The [renderer](../../../../src/renderer/components/plugins/versionControl/addVersionControls.tsx) binds each control to the publishing plugin’s RPC client. Disabling the plugin withdraws its contributions.
- **External package & skill manager (`src/main/features/plugins/PluginManagerService.ts`)**: Owns `plugin.json` discovery, preview/consent binding (sender, access digest, commit, TTL), package containment checks, official plugin activation, and MCP/skill projection (`src/main/features/plugins/projection/`).
- **Host-shared UI context (`packages/ui/src/components/primitives/portal-container.tsx`)**: Supplies shared React portal and UI contexts via required `peerDependencies` rather than per-plugin bundled copies.

## Choose a dependency field

| Field | When to use it | Examples |
| --- | --- | --- |
| `peerDependencies` | The host supplies the runtime or context that the plugin joins. | `react`, `@cherrystudio/plugin-sdk`, `@cherrystudio/ui` |
| `dependencies` | The plugin uses the library internally and can choose its own compatible version. | `lucide-react`, `swr`, `@tanstack/react-virtual`, `zod` |
| `devDependencies` | The plugin needs the package for local development, type checking or tests. | TypeScript, Vitest, React for local tests |

The [Git build](../../../../plugins/vcs/vite.config.ts) bundles `zod` and uses the host SDK as its only peer. The renderer shares the [control contract](../../../../plugins/vcs/src/contract/controls.ts) for RPC types, events and form validation. The Git executable and repository operations stay on the server side.

Declare plugin-specific libraries in the plugin manifest. Use the [Plugin SDK](../../../../packages/plugin-sdk/README.md) for shared queries, events and storage. The host enforces generation and cache epochs, invalidation and eviction across slots.

## What the host loads

Git and GitHub install independently from the [signed catalog](publishing.md). Both packages require a desktop with the official installer and host SDK `^1.0.0`. GitHub can read remote pull requests without Git. Enable Git for local branches, changes, worktrees and review diffs. The [upgrade](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql) reassigns existing built-in worktree records to `cherry.git` when ownership is unambiguous. It preserves paths and sessions. [Fork recovery](../ai/agent-session-fork.md#publication-and-failure-cleanup) applies the same ownership checks to pending rollbacks and retries when Git activates. Users choose whether to install and enable Git, then configure it again.

Open **Plugins → Install Plugin → Official** for a first install or **Check for updates** in the plugin’s settings. The [manager](../../../../src/main/features/plugins/PluginManagerService.ts) lists compatible releases. Download and review permissions before confirming. New installations start disabled. See [update verification](publishing.md#verify-an-update) for pending updates, retries and offline recovery.

The [GitHub build](../../../../plugins/github/vite.config.ts) bundles private dependencies into one server entry. The host supplies the SDK and GenUI JSX runtime. The [server](../../../../plugins/github/src/server/official.ts) publishes settings, actions and live summaries.

The manifest and verified package assets supply the name, description and icons even while disabled. [Slot defaults](../../../../plugins/github/src/slots.ts) belong to the package. Users choose shortcuts and badges again. Existing repositories stay in place. Use the [slot API](../../../../packages/plugin-sdk/README.md#publish-a-standalone-badge) to declare each placement.

Plugins compose the sidebar badge, Overview header and summary in server TSX from the same snapshot. The host renders the components with the current theme and validates each `actionRef`. Each `routes` entry declares only a page ID. Declare `launchpad` entries separately. A fixed shortcut needs a `panel` and a `header.route` that names a declared page. Omit `header.route` to return `SurfaceSnapshot.header`. Set `summaryCount` to display the number of items next to the summary title.

Detail pages load local HTML from `com.cherryai.studio/apps/` in isolated WebViews. Keep custom CSS inside the page. Official packages reject `native.ui`, separate renderer stylesheets and hosted MCP declarations.

### Interactive plugin slots

For local filtering, return the server document and matching `viewProps.summary` or `viewProps.header` together. Write React TSX in a separate [Worker SDK](../../../../packages/plugin-sdk/README.md#add-local-interaction-to-a-slot) entry. The [GitHub build](../../../../plugins/github/build.mjs) bundles React, its matching `react-reconciler` and the adapter. Cherry renders controls. Local `onClick` affects one mount. Business buttons must match the slot document’s ID, label and `actionRef`. Cherry renders their content from that document.

Run `pnpm plugin:schemas <directory>` for one official schema covering static and interactive slots. Every official plugin declares `native.server`. To add a Worker, request `ui.worker` in `hostAccess` and set `workers.protocol` to `1`. Declare each slot’s contribution ID and standalone module at `./com.cherryai.studio/workers/summary.mjs` or `./com.cherryai.studio/workers/header.mjs`.

The host requires both the user’s `ui.worker` grant and a [signed approval](publishing.md) matching the catalog sequence, plugin ID, version and archive integrity. Withdrawing either stops the Worker and restores the static document. Refreshing the catalog can restore an approved Worker in an open window. Workers lack DOM, Node, preload and plugin context. Review potential browser network and origin storage access.

Limits are 512 KiB per entry, 65,536 UTF-16 code units per slot’s serialized props and 262,144 units plus 1,024 projected elements per frame. Each [renderer](../../../../src/renderer/services/SurfaceWorker.ts) allows eight concurrent mounts at 60 frames/second each. Badges and fixed shortcuts skip Workers. Missing approval, crashes, invalid frames or three-second timeouts preserve the server document. Failed reads disable actions. Collapsing a section stops its Worker.

### Run the packaged GitHub trial

Run from the repository root on macOS arm64. If Electron is missing or cannot open in-memory SQLite, the script runs `pnpm rebuild:electron` and retries.

```sh
pnpm install
pnpm build:utility-process
bash scripts/official-plugins/trial.sh --verify
```

The [trial build](../../../../scripts/official-plugins/trial.config.ts) rejects bundled Git or GitHub implementations. The [replay](../../../../scripts/official-plugins/trialCheck.mjs) installs GitHub first, verifies remote reads with Git absent, then installs Git. For each plugin, it cancels a download preview, confirms installation and separately enables the disabled package. It uses a local repository, fixture `gh` and a loopback model. The approved command writes one fixture record across crash recovery and restart.

The trial and release both run `build` with the [checked-in manifest](../../../../plugins/github/plugin.json). The server supplies the summary document and the props for the bundled Worker from the same PRs. The replay checks mouse and keyboard filtering, focus and unchanged read and selection counts. Run `bash scripts/official-plugins/trial.sh --static` to withhold Worker approval for the same package and try the fallback.

The replay covers long Git diagnostics, concurrent cancellation, login changes, a background refresh, settings, launchpad pages, badges, summaries, quoting, an Agent turn, PR creation, offline restart and disablement. After restart it checks branch switching, diffs and worktree preservation through data clearing and uninstall. Inspect `captures/` in the printed run directory. Omit `--verify` for a manual `start` command. After closing the trial, delete its directory under `.context/official-plugins/`.

## Invariants

- `INV-PLUGIN-01` — `@cherrystudio/plugin-sdk` exposes only its sealed host-owned subpath exports, keeps `src/shared`, `src/ui`, and `src/server` isolated from forbidden runtime or host imports, and keeps direct dependencies aligned with `pnpm-lock.yaml`. (Enforced by: `packages/plugin-sdk/tests/boundary/dependencies.test.ts`)
- `INV-PLUGIN-02` — Workspace packages (`plugins/vcs`, `plugins/github`) type-check each server and any optional UI separately with no host path aliases, no DOM globals on server entries, and no Node globals on UI entries. (Enforced by: `plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`, `plugins/github/src/server/__tests__/moduleBoundaries.test.ts`)
- `INV-PLUGIN-03` — `PluginManagerService` binds official plugin install consent to a single sender, access digest, and commit, rejects expired or revoked previews, and refuses to overwrite conflicting archive bytes on disk. (Enforced by: `src/main/features/plugins/__tests__/PluginManagerService.test.ts`)
- `INV-PLUGIN-04` — Plugin-managed MCP servers project read-only `sourcePluginEnabled` from their owning plugin, disable UI activation toggles while the parent plugin is disabled, and strip the read-only field from outgoing DTOs and service writes. (Enforced by: `src/main/data/services/__tests__/McpServerService.test.ts`)
- `INV-PLUGIN-05` — Community and official plugin packaging channels stay strictly isolated: `--community` rejects reserved `cherry.*`, `builtin.*`, and `@cherrystudio/*` namespaces while official verification rejects community tarballs, both without executing package code. (Enforced by: `scripts/official-plugins/community.test.ts`)
- `INV-PLUGIN-06` — Community registry pinning rejects byte modifications to an already-pinned version, retains identity bindings across unlisting without triggering emergency revocation, and keeps host community previews read-only without native execution. (Enforced by: `scripts/official-plugins/registry.test.ts`)
- `INV-PLUGIN-07` — Host-managed plugin UI caches (`useSharedCache`, `usePersistCache`) isolate state per `(pluginId, key)`, keep `useSharedCache` mounts read-only via host `CacheService`, enforce exact UTF-8 disk byte quotas on main `persist-cache.json`, and fence writes behind host `(generation, cacheEpoch)` barriers. (Enforced by: `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx`, `src/main/services/plugins/__tests__/pluginPersistCache.test.ts`)
- `INV-PLUGIN-08` — Server-side `ctx.cache` shares a single out-of-band host `cacheEpoch` across singleton namespaces per plugin, maintains L1/L2 memory-and-persist coherence, and fences pre-clear or stale in-flight commits without storing epoch sentinels inside bounded cache maps. (Enforced by: `packages/plugin-sdk/tests/unit/cache.test.ts`, `plugins/github/src/server/__tests__/githubAdapter.test.ts`)
- `INV-PLUGIN-09` — Schema-typed plugin events (`defineEvents`) validate payloads once per boundary with O(N) structured-cloneability checks and deliver host `usePluginQuery` revalidations backed by the host SWR runtime with bounded per-plugin LRU eviction and barrier-driven aborts. (Enforced by: `packages/plugin-sdk/tests/unit/events.test.ts`, `src/renderer/components/plugins/__tests__/PluginQuery.test.tsx`)

## Deprecated & Anti-patterns

- **Importing server code into a window** — Use the host’s React, SDK and [portal contexts](../../../../packages/ui/src/components/primitives/portal-container.tsx). Import only the named control contract through the [adapter](../../../../src/renderer/components/plugins/versionControl/contract.ts).
- **Relying on undeclared host imports or host path aliases**: Declare every direct import in the plugin's own `package.json`, and never use Cherry host path aliases, DOM globals in server entries, or Node globals in UI entries.
- **Expecting `PluginManagerService` to resolve arbitrary npm imports for UI plugins**: External UI plugins are declared through `plugin.json`; independently distributed plugins must bundle private dependencies and resolve shared host modules explicitly.
- **Bypassing preview consent binding or overwriting conflicting archives**: Official plugin installs must honor sender, digest, and commit preview locks and refuse to clobber mismatched bytes on disk.
