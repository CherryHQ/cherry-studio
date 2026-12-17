# Renderer Plugin Bridges (`src/renderer/components/plugins/`)

Bridges `@cherrystudio/plugin-sdk/ui` hooks, error-isolated slot adapters, `CommandContextKeyProvider` scoping, and `plugin:<pluginId>` i18n loading into Cherry Studio's renderer.

## Rules

1. **Concrete UI plugins enter in one file only**: `src/renderer/services/plugins/registerBuiltinUiPlugins.ts` is the sole renderer file allowed by `.oxlintrc.json` to import `@cherrystudio/plugin-*` packages.
2. **Automatic plugin scoping**: `CherryPluginUiHostProvider.tsx` must remain domain-agnostic; plugin context keys (`plugin.<pluginId>.<key>`), i18n namespaces (`plugin:<pluginId>`), and persist caches (`plugin:<pluginId>:<key>`) are scoped by `pluginId` without hardcoded domain prefix lists.
3. **Domain slot bridges stay separate**: keep domain-specific slot adapters (such as `usePluginRightPanelCapabilities.tsx` consuming `@cherrystudio/plugin-sdk/ui/agent`) separate from the universal `CherryPluginUiHostProvider.tsx`.
