---
description: How VCS and GitHub declare host-provided modules, plugin dependencies, and development tools
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - plugins/github/vite.config.ts
  - plugins/github/build.mjs
  - plugins/github/plugin.json
  - plugins/github/src/server/official.ts
  - plugins/github/src/server/reviewMcp.ts
  - plugins/github/src/server/surfaces.tsx
  - plugins/github/src/page.html
  - packages/plugin-sdk/src/server/index.ts
  - src/main/services/plugins/HostedMcpServer.ts
  - src/main/ai/mcp/hostedMount.ts
  - plugins/github/src/slots.ts
  - packages/plugin-sdk/src/server/surfaces.ts
  - src/shared/utils/pluginSurfaces.ts
  - src/shared/utils/pluginWorkerSlots.ts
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

Git and GitHub install separately from the [signed catalog](publishing.md) with the official installer and host SDK `^1.0.0`. Remote PR pages work without Git. Enable Git for branches, changes, worktrees and diffs. The [upgrade](../../../../migrations/sqlite-drizzle/0068_official_git_worktrees.sql) preserves paths and sessions, transferring unambiguous worktree ownership to `cherry.git`. [Fork recovery](../ai/agent-session-fork.md#publication-and-failure-cleanup) retries pending rollbacks with the same checks when Git activates. Reconfigure Git after installation.

The [manager](../../../../src/main/features/plugins/PluginManagerService.ts) offers compatible packages under **Plugins → Install Plugin → Official** and **Check for updates**. Review permissions before confirming. Installations start disabled. See [update recovery](publishing.md#verify-an-update).

The [build](../../../../plugins/github/vite.config.ts) bundles private dependencies. Cherry supplies the SDK and GenUI JSX runtime. GitHub's sole [Server](../../../../plugins/github/src/server/official.ts) publishes settings, actions and summaries.

Verified names, descriptions and icons survive disabling. Packages declare [defaults](../../../../plugins/github/src/slots.ts) and [placements](../../../../packages/plugin-sdk/README.md#publish-a-standalone-badge). Users reselect shortcuts and badges. Repositories stay put.

Server TSX composes the badge, Overview header and summary from one snapshot. Cherry applies the theme and validates `actionRef`. Use `summaryCount` for counts. A fixed shortcut requires `panel` and `header.route`. For a dynamic header, return `SurfaceSnapshot.header`.

A plugin with a `panel` or `launchpad` entry ships one `com.cherryai.studio/apps/index.html` with local CSS. The [Server](../../../../plugins/github/src/server/surfaces.tsx) supplies a `route` through a launcher, a fixed header or a bound action. The host checks the placement and opens the verified HTML in an isolated WebView. The [page](../../../../plugins/github/src/page.html) uses `route` from `/model` to select the view. Adding a view requires no new file or route table.

Official manifests reject `native.ui`, renderer stylesheets and `contributes.mcpServers`.

### Mount a plugin's MCP tools

Enable GitHub and Git, sign in with `gh` and select `cherry.github / review` for one Agent. It and its subagents can [read a PR by number](../../../../plugins/github/src/server/reviewMcp.ts) in that workspace with the page closed. [Registration](../../../../packages/plugin-sdk/README.md#register-an-official-mcp-server) grants no mount. See [approval rules](../ai/tool-approval.md#mcp-approval-contract).

One connection serves Tools, Events, Skills, Tasks, Resources and Prompts. Main verifies the Agent’s mount for delivery, Skill selection, prompt insertion and bounded resource previews. Handlers request roots only when needed. Main and Renderer import [MCP types](../../../../packages/protocol/src/domain/mcp.ts) directly. Plugins get the same catalog and ownership types from the SDK. Credentials stay in the host.

### Interactive plugin slots

For local filtering, return the document with `viewProps.summary` or `viewProps.header`. The [GitHub build](../../../../plugins/github/build.mjs) bundles TSX, React, its matching `react-reconciler` and the [Worker SDK](../../../../packages/plugin-sdk/README.md#add-local-interaction-to-a-slot). Local `onClick` affects one mount. Cherry draws business buttons from the document and requires matching IDs, labels and `actionRef` values.

`pnpm plugin:schemas <directory>` covers static and interactive packages. Declare `native.server`. For a Worker, request `ui.worker` in `hostAccess`, set `workers.protocol` to `1` and declare each contribution ID with its standalone module at `./com.cherryai.studio/workers/summary.mjs` or `./com.cherryai.studio/workers/header.mjs`.

Validation checks the [protocol](../../../../src/shared/utils/pluginWorkerSlots.ts), paths and code without execution. Activation matches approved entries to slots and IDs registered by `setup(ctx)`. Fixed-route headers cannot use Workers.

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

Trial and release use the same `build` and [manifest](../../../../plugins/github/plugin.json). The replay checks keyboard and mouse filtering, focus and unchanged read and selection counts. `bash scripts/official-plugins/trial.sh --static` withholds Worker approval for that same package.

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
