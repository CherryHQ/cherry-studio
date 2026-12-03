# `@cherrystudio/protocol`

Zero-runtime leaf package holding public value types and enums shared by Cherry Studio's host (`src/main`, `src/renderer`) and `@cherrystudio/plugin-sdk` so both depend on one source of truth without concept-ownership inversion or type drift.

## Closed top-level layout (`src/`)

- `src/domain/` (`@cherrystudio/protocol/domain/*`): cross-process domain projections shared by Main, Renderer, and `@cherrystudio/plugin-sdk` (single `.ts` file per topic by default).
- `src/ui/` (`@cherrystudio/protocol/ui/*`): client-only UI shell contracts shared by Renderer and `@cherrystudio/plugin-sdk/ui/*`. Main process (`src/main/**`, `tsconfig.node.json`) and server SDK code are mechanically forbidden from importing `@cherrystudio/protocol/ui/**`.

## Rules

1. **Zero runtime code and zero runtime dependencies**: every exported subpath contains pure TypeScript types only (`dependencies`, `peerDependencies`, and `optionalDependencies` remain empty; mechanically enforced by `tests/boundary/dependencies.test.ts` and `.oxlintrc.json`).
2. **Public projections only**: add a type here only when both host code and `@cherrystudio/plugin-sdk` actively consume it. Never put Drizzle/SQLite schemas, internal host state, React components, Node APIs, or concrete plugin/domain SPIs here.
3. **Opaque to plugins**: packages under `plugins/*` import `@cherrystudio/plugin-sdk` public exports rather than importing `@cherrystudio/protocol` directly.
