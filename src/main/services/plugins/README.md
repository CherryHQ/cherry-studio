# Main-Process Plugin Host (`src/main/services/plugins/`)

`PluginRegistryService` owns server registration and activation sessions, including hooks, providers and RPC dispatch. An RPC belongs to its sending window and activation generation. Closing or pooling a window cancels its calls.

[PluginManagerService](../../features/plugins/PluginManagerService.ts) reserves built-in IDs from the bootstrap list. It combines the user’s Preference with `getRuntime()` to describe each built-in and reads installation rows for external packages. Only the manager publishes catalog revisions. These order changes within a main process, including reinstalls that reset the activation generation.

## Rules

1. **Concrete plugins enter in one file only**: `registerBuiltinPlugins.ts` is the sole file under `src/main/**` allowed by `.oxlintrc.json` to import `@cherrystudio/plugin-*` packages.
2. **Zero concrete plugin or domain leaks**: `PluginRegistryService.ts` and `src/main/ipc/handlers/plugin.ts` must pass the Second-Plugin Test (no hardcoded plugin IDs, domain prefixes, or vendor checks; mechanically enforced by `packages/plugin-sdk/tests/boundary/dependencies.test.ts`). Cross-plugin collaboration uses `defineProvider<T>(id)` tokens via `ctx.getProviders(token)`.
3. **Fixture-only host tests**: write `PluginRegistryService.test.ts` against synthetic `fixture.*` plugins rather than real product plugins.
