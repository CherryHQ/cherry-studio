# `@cherrystudio/protocol`

Zero-runtime leaf package holding public value types and enums shared by Cherry Studio's host (`src/main`, `src/renderer`) and `@cherrystudio/plugin-sdk` so both depend on one source of truth without concept-ownership inversion or type drift.

## Closed top-level layout (`src/`)

- `src/domain/` (`@cherrystudio/protocol/domain/*`): cross-process business domain projections shared by Main, Renderer, and `@cherrystudio/plugin-sdk` (single `.ts` file per topic by default).
- `src/plugin/` (`@cherrystudio/protocol/plugin/*`): cross-process plugin host contracts (event envelopes, slot contributions, and surface interaction shapes) shared by Main, Renderer, and `@cherrystudio/plugin-sdk`.
- `src/ui/` (`@cherrystudio/protocol/ui/*`): client-only UI shell contracts consumed directly by the desktop renderer. Main process (`src/main/**`, `tsconfig.node.json`) and server SDK code are mechanically forbidden from importing `@cherrystudio/protocol/ui/**`.

## Rules

1. **Zero runtime code and zero runtime dependencies**: every exported subpath contains pure TypeScript types only (`dependencies`, `peerDependencies`, and `optionalDependencies` remain empty; mechanically enforced by `tests/boundary/dependencies.test.ts` and `.oxlintrc.json`).
2. **Public projections only**: add a domain type here only when both host code and `@cherrystudio/plugin-sdk` actively consume it. Keep renderer slot tokens and React scope types inside the renderer. Never put Drizzle/SQLite schemas, internal host state, React components, Node APIs, or concrete plugin/domain SPIs here.
3. **Opaque to plugins**: packages under `plugins/*` import `@cherrystudio/plugin-sdk` public exports rather than importing `@cherrystudio/protocol` directly.

## MCP

[The MCP domain](src/domain/mcp.ts) owns the public Cherry server identity, Agent and session IDs, catalog entries, progress, logs, event subscriptions and task details. The plugin SDK exports those types. Main and Renderer use the same definitions alongside host validation. Keep credentials, executable paths, grants and connection objects in the host.

This domain file derives wire fields from type-only imports of `@modelcontextprotocol/core` and its `ext/events`, `ext/skills` and `ext/tasks` schemas. Main and the plugin server SDK take `McpServerFactory` directly from `@modelcontextprotocol/server`. The official plugin linker supplies the runtime modules.

## Plugin contracts

[Plugin events](src/plugin/event.ts) and [plugin surfaces](src/plugin/surfaces.ts) own the pure cross-process plugin host contracts shared between `@cherrystudio/plugin-sdk` (`packages/plugin-sdk/src/shared/index.ts`, `packages/plugin-sdk/src/server/surfaces.ts`) and host runtime Zod validation (`src/shared/utils/pluginSurfaces.ts`, `src/main/services/plugins/surfaceBindings.ts`, and `src/shared/ipc/schemas/plugin.ts`). Keeping these value shapes under `src/plugin/` keeps business `src/domain/` clean and preserves `@cherrystudio/plugin-sdk`'s zero-`zod` public package boundary while allowing host Zod schemas to enforce compile-time bidirectional exactness against the protocol types.
