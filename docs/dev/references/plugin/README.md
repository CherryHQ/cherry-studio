---
description: How VCS and GitHub declare host-provided modules, plugin dependencies, and development tools
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - plugins/github/vite.config.ts
  - plugins/github/buildLive.mjs
  - plugins/github/src/server/official.ts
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
  - src/renderer/services/plugins/registerBuiltinUiPlugins.ts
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

When adding an import to [VCS](../../../../plugins/vcs/package.json) or [GitHub](../../../../plugins/github/package.json), decide who supplies the module at runtime. A package can appear in both the app and the plugin without requiring a shared instance.

## Ownership & ACL

- **Plugin SDK contract (`packages/plugin-sdk`)**: Owns the sealed host-facing subpath exports and React plugin scope (`packages/plugin-sdk/src/ui/scope.ts`), keeping `src/shared`, `src/ui`, and `src/server` isolated from forbidden runtime or host imports.
- **Built-in plugin registration (`src/main/services/plugins/registerBuiltinPlugins.ts`, `src/renderer/services/plugins/registerBuiltinUiPlugins.ts`)**: Statically wires built-in workspace plugins (`plugins/vcs`, `plugins/github`) into main and renderer; `electron.vite.config.ts` resolves workspace packages at build time.
- **External package & skill manager (`src/main/features/plugins/PluginManagerService.ts`)**: Owns `plugin.json` discovery, preview/consent binding (sender, access digest, commit, TTL), package containment checks, official plugin activation, and MCP/skill projection (`src/main/features/plugins/projection/`).
- **Host-shared UI context (`packages/ui/src/components/primitives/portal-container.tsx`)**: Supplies shared React portal and UI contexts via required `peerDependencies` rather than per-plugin bundled copies.

## Choose a dependency field

| Field | When to use it | Examples |
| --- | --- | --- |
| `peerDependencies` | The host supplies the runtime or context that the plugin joins. | `react`, `@cherrystudio/plugin-sdk`, `@cherrystudio/ui` |
| `dependencies` | The plugin uses the library internally and can choose its own compatible version. | `lucide-react`, `swr`, `@tanstack/react-virtual`, `zod` |
| `devDependencies` | The plugin needs the package for local development, type checking or tests. | TypeScript, Vitest, React for local tests |

Keep all three host peers required for the built-in plugins. Both render components in the host React tree. A separate SDK copy creates its own [plugin scope](../../../../packages/plugin-sdk/src/ui/scope.ts), so hooks such as `usePluginRpcClient` cannot read the host's provider. A separate UI copy similarly loses the host's [portal contexts](../../../../packages/ui/src/components/primitives/portal-container.tsx). A server entry that runs without UI does not make those peers optional for the UI entry.

Declare direct imports for plugin-local UI or domain libraries in the plugin's own manifest even when the app already uses the library (for example, a virtualized list or icon set). By contrast, cross-slot query caching, semantic event synchronization, and lifecycle-fenced storage (`usePluginQuery`, `usePluginEvent`, `useSharedCache`, `usePersistCache`, `ctx.cache`) are platform consistency primitives owned by the host and exposed through the [Plugin SDK](../../../../packages/plugin-sdk/README.md) so the host enforces `(generation, cacheEpoch)` barriers, Clear Cache invalidation, and bounded per-plugin eviction centrally while plugin authors focus on business logic.

## What the host loads

The app currently registers VCS and GitHub through static [server](../../../../src/main/services/plugins/registerBuiltinPlugins.ts) and [UI](../../../../src/renderer/services/plugins/registerBuiltinUiPlugins.ts) imports. The [app build](../../../../electron.vite.config.ts) resolves their workspace modules. Declaring a peer alone neither excludes a module from a bundle nor provides a runtime loader.

The [external package loader](../../../../src/main/features/plugins/PluginManagerService.ts) reads UI contributions from `plugin.json`. It does not resolve arbitrary npm imports for installed UI plugins. An independently distributed plugin would need to package its private dependencies and resolve shared modules, including their subpaths, through a compatible host.

The [standalone GitHub build](../../../../plugins/github/vite.config.ts) bundles private dependencies into a single server entry. The host supplies the SDK, including the GenUI JSX runtime. The [server](../../../../plugins/github/src/server/official.ts) publishes settings, actions and live summaries.

Plugins compose the Overview header and summary in server TSX from the same snapshot. The host renders the components with the current theme and validates each `actionRef`. Declare `header.route` for a fixed shortcut. Omit it to return `SurfaceSnapshot.header` instead. Set `summaryCount` to display the number of items next to the summary title.

Detailed views use local HTML under `com.cherryai.studio/apps/` in isolated WebViews. The package includes no React entry or stylesheet for the host renderer. Keep the built-in registration in production until the isolated trial verifies feature parity.

### Interactive plugin slots

For local filtering, return the server document and matching `viewProps.summary` or `viewProps.header` together. Write React TSX in a separate [Worker SDK](../../../../packages/plugin-sdk/README.md#add-local-interaction-to-a-slot) entry. The [GitHub build](../../../../plugins/github/buildLive.mjs) bundles React, its matching `react-reconciler` and the adapter. Cherry renders controls. Local `onClick` affects one mount. Business buttons must match the slot document’s ID, label and `actionRef`. Cherry renders their content from that document.

Official extension 1.1 requires a server, an SDK range within `^1.1.0`, `hostAccess` including `ui.worker` and `workers.protocol` set to `1`. Declare each slot’s contribution ID and standalone module at `./com.cherryai.studio/workers/summary.mjs` or `./com.cherryai.studio/workers/header.mjs`. Running `pnpm plugin:schemas --worker <directory>` generates local schemas without changing published 1.0 schemas or community packages.

Beyond installation consent, trusted startup must approve the plugin ID and exact archive digest. Only the isolated trial does so today. Workers lack DOM, Node, preload and plugin context. Review potential browser network and origin storage access.

Limits are 512 KiB per entry, 65,536 UTF-16 code units per slot’s serialized props and 262,144 units plus 1,024 projected elements per frame. Each [renderer](../../../../src/renderer/services/SurfaceWorker.ts) allows eight concurrent mounts at 60 frames/second each. Badges and fixed shortcuts skip Workers. Missing approval, crashes, invalid frames or three-second timeouts preserve the server document. Failed reads disable actions. Collapsing a section stops its Worker.

### Run the packaged GitHub trial

On macOS arm64, run these commands from the repository root. The trial checks that Electron can open an in-memory SQLite database. If Electron is missing or the check fails, the script runs `pnpm rebuild:electron` and checks again before copying the app.

```sh
pnpm install
pnpm build:utility-process
bash scripts/official-plugins/trial.sh --verify
```

The [trial build](../../../../scripts/official-plugins/trial.config.ts) excludes the built-in GitHub plugin on both sides. A disposable profile installs a locally signed package. The [replay](../../../../scripts/official-plugins/trialCheck.mjs) uses a local Git repository, a fixture `gh` and a loopback model. The create action writes only a fixture record. The replay checks the saved Agent reply for a successful turn and verifies that the approved command starts exactly once and completes, even across crash recovery and restart.

The default `build:live` replay toggles failed checks by mouse and keyboard, verifying focus without reads or selections. Compare the standard 1.0 package manually with `bash scripts/official-plugins/trial.sh --static`.

The replay checks that a long Git diagnostic still lets progress through. Cancelling one workspace preparation during authentication leaves the other running until the login changes. Allow one normal refresh interval with no plugin page open. The replay checks settings, both launchpad pages, the badge and summary, quoting, the Agent turn, PR creation, crash recovery, restart and disable. It prints the run directory under `.context/official-plugins/`. Inspect `captures/` there. Omit `--verify` to launch manually with the printed `start` command. Delete that run directory after closing the trial to reclaim the copied app and profile.

## Invariants

- `INV-PLUGIN-01` — `@cherrystudio/plugin-sdk` exposes only its sealed host-owned subpath exports, keeps `src/shared`, `src/ui`, and `src/server` isolated from forbidden runtime or host imports, and keeps direct dependencies aligned with `pnpm-lock.yaml`. (Enforced by: `packages/plugin-sdk/tests/boundary/dependencies.test.ts`)
- `INV-PLUGIN-02` — Built-in plugins (`plugins/vcs`, `plugins/github`) enforce standalone server and UI TypeScript boundaries with no host path aliases, no DOM globals on server entries, and no Node globals on UI entries. (Enforced by: `plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`, `plugins/github/src/server/__tests__/moduleBoundaries.test.ts`)
- `INV-PLUGIN-03` — `PluginManagerService` binds official plugin install consent to a single sender, access digest, and commit, rejects expired or revoked previews, and refuses to overwrite conflicting archive bytes on disk. (Enforced by: `src/main/features/plugins/__tests__/PluginManagerService.test.ts`)
- `INV-PLUGIN-04` — Plugin-managed MCP servers project read-only `sourcePluginEnabled` from their owning plugin, disable UI activation toggles while the parent plugin is disabled, and strip the read-only field from outgoing DTOs and service writes. (Enforced by: `src/main/data/services/__tests__/McpServerService.test.ts`)
- `INV-PLUGIN-05` — Community and official plugin packaging channels stay strictly isolated: `--community` rejects reserved `cherry.*`, `builtin.*`, and `@cherrystudio/*` namespaces while official verification rejects community tarballs, both without executing package code. (Enforced by: `scripts/official-plugins/community.test.ts`)
- `INV-PLUGIN-06` — Community registry pinning rejects byte modifications to an already-pinned version, retains identity bindings across unlisting without triggering emergency revocation, and keeps host community previews read-only without native execution. (Enforced by: `scripts/official-plugins/registry.test.ts`)
- `INV-PLUGIN-07` — Host-managed plugin UI caches (`useSharedCache`, `usePersistCache`) isolate state per `(pluginId, key)`, keep `useSharedCache` mounts read-only via host `CacheService`, enforce exact UTF-8 disk byte quotas on main `persist-cache.json`, and fence writes behind host `(generation, cacheEpoch)` barriers. (Enforced by: `src/renderer/components/plugins/__tests__/PluginCacheBridges.test.tsx`, `src/main/services/plugins/__tests__/pluginPersistCache.test.ts`)
- `INV-PLUGIN-08` — Server-side `ctx.cache` shares a single out-of-band host `cacheEpoch` across singleton namespaces per plugin, maintains L1/L2 memory-and-persist coherence, and fences pre-clear or stale in-flight commits without storing epoch sentinels inside bounded cache maps. (Enforced by: `packages/plugin-sdk/tests/unit/cache.test.ts`, `plugins/github/src/server/__tests__/githubAdapter.test.ts`)
- `INV-PLUGIN-09` — Schema-typed plugin events (`defineEvents`) validate payloads once per boundary with O(N) structured-cloneability checks and deliver host `usePluginQuery` revalidations backed by the host SWR runtime with bounded per-plugin LRU eviction and barrier-driven aborts. (Enforced by: `packages/plugin-sdk/tests/unit/events.test.ts`, `src/renderer/components/plugins/__tests__/PluginQuery.test.tsx`)

## Deprecated & Anti-patterns

- **Bundling host peers into a window entry**: Keep `react`, `@cherrystudio/plugin-sdk` and `@cherrystudio/ui` as required peers for the built-in UI. Separate instances break `usePluginRpcClient` scope and host portal contexts.
- **Relying on undeclared host imports or host path aliases**: Declare every direct import in the plugin's own `package.json`, and never use Cherry host path aliases, DOM globals in server entries, or Node globals in UI entries.
- **Expecting `PluginManagerService` to resolve arbitrary npm imports for UI plugins**: External UI plugins are declared through `plugin.json`; independently distributed plugins must bundle private dependencies and resolve shared host modules explicitly.
- **Bypassing preview consent binding or overwriting conflicting archives**: Official plugin installs must honor sender, digest, and commit preview locks and refuse to clobber mismatched bytes on disk.
