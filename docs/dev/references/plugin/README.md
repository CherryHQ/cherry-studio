---
description: How VCS and GitHub declare host-provided modules, plugin dependencies, and development tools
sources:
  - plugins/vcs/package.json
  - plugins/github/package.json
  - packages/plugin-sdk/src/ui/scope.ts
  - packages/ui/src/components/primitives/portal-container.tsx
  - src/main/services/plugins/registerBuiltinPlugins.ts
  - src/renderer/services/plugins/registerBuiltinUiPlugins.ts
  - src/main/features/plugins/PluginManagerService.ts
  - src/main/features/plugins/package/community.ts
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

Keep all three host peers required. Both plugins render components in the host React tree. A separate SDK copy creates its own [plugin scope](../../../../packages/plugin-sdk/src/ui/scope.ts), so hooks such as `usePluginRpcClient` cannot read the host's provider. A separate UI copy similarly loses the host's [portal contexts](../../../../packages/ui/src/components/primitives/portal-container.tsx). A server entry that runs without UI does not make those peers optional for the UI entry.

Declare direct imports in the plugin's own manifest even when the app already uses the library. For example, the branch picker owns its SWR cache and virtual list. Neither library needs to be exposed through the [Plugin SDK](../../../../packages/plugin-sdk/README.md).

Declare a plugin dependency in `package.json` and import only its `./contract` export. For example, GitHub bundles the public tokens and helpers from `@cherrystudio/plugin-vcs/contract`. Keep relative imports inside the directory of the exported entry. The host supplies the shared SDK. Use `ctx.getProviders(token)` at the point of use because the provider can be disabled or absent. The build dependency grants no access and triggers no installation.

## What the host loads

The app currently registers VCS and GitHub through static [server](../../../../src/main/services/plugins/registerBuiltinPlugins.ts) and [UI](../../../../src/renderer/services/plugins/registerBuiltinUiPlugins.ts) imports. The [app build](../../../../electron.vite.config.ts) resolves their workspace modules. Declaring a peer alone neither excludes a module from a bundle nor provides a runtime loader.

The [plugin manager](../../../../src/main/features/plugins/PluginManagerService.ts) reads declarative UI contributions from `plugin.json`. Installed packages cannot ask the host to resolve arbitrary npm imports.

Official native loading requires an explicitly configured trust client. The plugin owns the build tool and source layout. Run `node --run build` in `plugins/github` to build GitHub with its [Vite configuration](../../../../plugins/github/vite.config.ts). In the plugin's Vite configuration, import `cherryPlugin` from `@cherrystudio/plugin-cli/vite` and add `cherryPlugin()` to the plugins array. Run Vite with `--mode server` or `--mode ui` from the plugin directory. The [adapter](../../../../packages/plugin-cli/src/vite.ts) checks contract imports against the package's dependencies before bundling. It keeps the modules listed by `allowedImports(side)` from [`@cherrystudio/plugin-sdk/build`](../../../../packages/plugin-sdk/src/shared/hostImports.ts) external. The linker uses the same list independently of Vite.

From the repository root, run `node --import tsx scripts/official-plugins/cli.ts pack plugins/github/dist artifacts` to package the finished tree offline with `libnpmpack`. Other tools can produce the same layout with one flat ESM file per declared entry and optional scoped UI CSS. The [linker](../../../../src/main/features/plugins/package/official/link.ts) checks external modules and the CSS scope during packaging, verification, signing and activation. The [runtime](../../../../src/main/features/plugins/package/official/runtime.ts) binds each entry to host module instances. Native code runs with host privileges. The import checks provide no sandbox.

Keep UI styles inside one `@scope ([data-cherry-plugin="cherry.github"])` block, using your manifest ID. The scope limits selectors. For `@property`, `@keyframes` and named `@layer` blocks, prefix definitions and references with `pluginCssPrefix(pluginId)` from `@cherrystudio/plugin-cli/vite`. For example, use `--cherry_github__size` and `cherry_github__spin`. The suffix accepts ASCII letters, digits and hyphens. Nested `@media`, `@supports`, `@container`, `@starting-style` and `@scope` rules are allowed. The linker rejects other at-rules.

The linker checks named and default imports against host exports. After changing a non-Node host module’s exports, run `UPDATE_PLUGIN_EXPORTS=1 pnpm exec vitest run packages/plugin-cli/tests/hostExports.test.ts` and review the [generated names](../../../../src/main/features/plugins/package/official/hostExports.json). CI compares them with the host modules. The runtime checks bindings again before executing the entry.

When the package has a UI, the main window must validate its contributions before the manager commits activation. Each participating [window registry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) publishes its own contributions and scoped styles for the committed generation and removes them on disable or teardown. The host rejects the official GitHub package while the built-in GitHub plugin remains registered.

## Invariants

- `INV-PLUGIN-01` — `@cherrystudio/plugin-sdk` exposes only its sealed host-owned subpath exports, keeps `src/shared`, `src/ui`, and `src/server` isolated from forbidden runtime or host imports, and keeps direct dependencies aligned with `pnpm-lock.yaml`. (Enforced by: `packages/plugin-sdk/tests/boundary/dependencies.test.ts`)
- `INV-PLUGIN-02` — Built-in plugins (`plugins/vcs`, `plugins/github`) enforce standalone server and UI TypeScript boundaries with no host path aliases, no DOM globals on server entries, and no Node globals on UI entries. (Enforced by: `plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts`, `plugins/github/src/server/__tests__/moduleBoundaries.test.ts`)
- `INV-PLUGIN-03` — `PluginManagerService` binds official plugin install consent to a single sender, access digest, and commit, rejects expired or revoked previews, and refuses to overwrite conflicting archive bytes on disk. (Enforced by: `src/main/features/plugins/__tests__/PluginManagerService.test.ts`)
- `INV-PLUGIN-04` — Plugin-managed MCP servers project read-only `sourcePluginEnabled` from their owning plugin, disable UI activation toggles while the parent plugin is disabled, and strip the read-only field from outgoing DTOs and service writes. (Enforced by: `src/main/data/services/__tests__/McpServerService.test.ts`)
- `INV-PLUGIN-05` — Community and official plugin packaging channels stay strictly isolated: `--community` rejects reserved `cherry.*`, `builtin.*`, and `@cherrystudio/*` namespaces while official verification rejects community tarballs, both without executing package code. (Enforced by: `scripts/official-plugins/community.test.ts`)
- `INV-PLUGIN-06` — Community registry pinning rejects byte modifications to an already-pinned version, retains identity bindings across unlisting without triggering emergency revocation, and keeps host community previews read-only without native execution. (Enforced by: `scripts/official-plugins/registry.test.ts`)

## Deprecated & Anti-patterns

- **Bundling separate copies of host peers**: Never drop `react`, `@cherrystudio/plugin-sdk`, or `@cherrystudio/ui` from required `peerDependencies` (or mark them optional because a server entry runs without UI); separate instances break `usePluginRpcClient` scope and host portal contexts.
- **Relying on undeclared host imports or host path aliases**: Declare every direct import in the plugin's own `package.json`, and never use Cherry host path aliases, DOM globals in server entries, or Node globals in UI entries.
- **Expecting `PluginManagerService` to resolve arbitrary npm imports for UI plugins**: External UI plugins are declared through `plugin.json`; independently distributed plugins must bundle private dependencies and resolve shared host modules explicitly.
- **Bypassing preview consent binding or overwriting conflicting archives**: Official plugin installs must honor sender, digest, and commit preview locks and refuse to clobber mismatched bytes on disk.
