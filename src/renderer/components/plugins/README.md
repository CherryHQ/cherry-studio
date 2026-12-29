# Renderer Plugin Bridges (`src/renderer/components/plugins/`)

Bridges `@cherrystudio/plugin-sdk/host` assembly providers (`PluginUiHostProvider`, `PluginScopeProvider`, `useOptionalPluginUiHostBridge`), error-isolated slot adapters, `CommandContextKeyProvider` scoping, and `plugin:<pluginId>` i18n loading into Cherry Studio's renderer.

## Rules

1. **Version control contracts** — Only [the adapter](versionControl/contract.ts) imports `@cherrystudio/plugin-vcs/controls`. The host renders the declared controls in the publisher’s scope. Keep plugin implementations out of the renderer bundle.
2. **Automatic plugin scoping & host entrypoint separation**: `CherryPluginUiHostProvider.tsx` must remain domain-agnostic; plugin context keys (`plugin.<pluginId>.<key>`), i18n namespaces (`plugin:<pluginId>`), persist caches (`plugin:<pluginId>:<key>`), and capability hooks (`useWindow()`, `useAgent()`, `useWorkspace()`, `usePluginRpcClient()`, `usePluginEvent()`) bind per `pluginId` inside `<PluginScopeProvider>` from `@cherrystudio/plugin-sdk/host` without hardcoded domain prefix lists or retired host escape hatches (`PluginHostBridge`, `PluginSessionHost`, `useHostActions`).
3. **Domain slot bridges stay separate**: keep domain-specific slot adapters (such as `usePluginRightPanelCapabilities.tsx` consuming `@cherrystudio/plugin-sdk/host` and `@cherrystudio/plugin-sdk/ui/agent`) separate from the universal `CherryPluginUiHostProvider.tsx`.
