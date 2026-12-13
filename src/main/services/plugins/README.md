# Main-Process Plugin Host (`src/main/services/plugins/`)

`PluginRegistryService` owns server-side plugin registration, installation/runtime lifecycle states, monotonic `generation` anti-zombie fencing, typed `HookRegistry`, provider lookup, and oRPC dispatch over `IpcApi`.

## Rules

1. **Concrete plugins enter in one file only**: `registerBuiltinPlugins.ts` is the sole file under `src/main/**` allowed by `.oxlintrc.json` to import `@cherrystudio/plugin-*` packages.
2. **Zero concrete plugin or domain leaks**: `PluginRegistryService.ts` and `src/main/ipc/handlers/plugin.ts` must pass the Second-Plugin Test (no hardcoded plugin IDs, domain prefixes, or vendor checks; mechanically enforced by `packages/plugin-sdk/tests/boundary/dependencies.test.ts`). Cross-plugin collaboration uses `defineProvider<T>(id)` tokens via `ctx.getProviders(token)`.
3. **Fixture-only host tests**: write `PluginRegistryService.test.ts` against synthetic `fixture.*` plugins rather than real product plugins.
