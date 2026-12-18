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
---

# Plugin dependencies

English | [中文](README.zh.md)

When adding an import to [VCS](../../../../plugins/vcs/package.json) or [GitHub](../../../../plugins/github/package.json), decide who supplies the module at runtime. A package can appear in both the app and the plugin without requiring a shared instance.

## Choose a dependency field

| Field | When to use it | Examples |
| --- | --- | --- |
| `peerDependencies` | The host supplies the runtime or context that the plugin joins. | `react`, `@cherrystudio/plugin-sdk`, `@cherrystudio/ui` |
| `dependencies` | The plugin uses the library internally and can choose its own compatible version. | `lucide-react`, `swr`, `@tanstack/react-virtual`, `zod` |
| `devDependencies` | The plugin needs the package for local development, type checking or tests. | TypeScript, Vitest, React for local tests |

Keep all three host peers required. Both plugins render components in the host React tree. A separate SDK copy creates its own [plugin scope](../../../../packages/plugin-sdk/src/ui/scope.ts), so hooks such as `usePluginRpcClient` cannot read the host's provider. A separate UI copy similarly loses the host's [portal contexts](../../../../packages/ui/src/components/primitives/portal-container.tsx). A server entry that runs without UI does not make those peers optional for the UI entry.

Declare direct imports in the plugin's own manifest even when the app already uses the library. For example, the branch picker owns its SWR cache and virtual list. Neither library needs to be exposed through the [Plugin SDK](../../../../packages/plugin-sdk/README.md).

## What the host loads

The app currently registers VCS and GitHub through static [server](../../../../src/main/services/plugins/registerBuiltinPlugins.ts) and [UI](../../../../src/renderer/services/plugins/registerBuiltinUiPlugins.ts) imports. The [app build](../../../../electron.vite.config.ts) resolves their workspace modules. Declaring a peer alone neither excludes a module from a bundle nor provides a runtime loader.

The [plugin manager](../../../../src/main/features/plugins/PluginManagerService.ts) reads declarative UI contributions from `plugin.json`. Installed packages cannot ask the host to resolve arbitrary npm imports.

Official native loading requires an explicitly configured trust client. The [builder](../../../../scripts/official-plugins/build.ts) bundles private dependencies. The [linker](../../../../src/main/features/plugins/package/official/link.ts) checks the same public imports during build and activation. The [runtime](../../../../src/main/features/plugins/package/official/runtime.ts) binds each entry to host module instances. Native code runs with host privileges. The import checks provide no sandbox.

When the package has a UI, the main window must validate its contributions before the manager commits activation. Each participating [window registry](../../../../src/renderer/services/plugins/uiPluginRegistry.ts) publishes its own contributions and scoped styles for the committed generation and removes them on disable or teardown. The host rejects the official GitHub package while the built-in GitHub plugin remains registered.
