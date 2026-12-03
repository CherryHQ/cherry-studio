# `@cherrystudio/plugin-sdk`

Contract-only host platform SDK defining Cherry Studio's plugin runtime boundaries, typed Hook Tokens, typed Slot Tokens, typed Provider Tokens, oRPC helpers, and anchored host extension points.

## Architectural invariants (Second-Plugin Test & Zero Drift)

Before changing any file in this package, verify that adding a second unrelated plugin (for example, a different VCS tool, a different code hosting vendor, or a non-coding domain plugin) requires **zero** edits to `packages/plugin-sdk`:

1. **Host-owned contracts only**: `packages/plugin-sdk` exports only host runtime primitives and host-owned surfaces that have active host call sites (never speculative unanchored hooks, and never business-domain SPIs such as VCS or code hosting — those live in their owning plugin's `./contract` subpath).
2. **Single source of truth via `@cherrystudio/protocol`**: shared public value types and enums (such as right-panel presets/readiness and session scope projections) live in `packages/protocol` (zero runtime dependencies) and are consumed by both host code (`src/renderer`, `src/main`) and `packages/plugin-sdk` via `import type` / `export type`, preventing drift without making host core depend on `plugin-sdk`.
3. **Unified Token extensibility**: add hooks with `define*Hook`, UI slots with `defineSlot`, and server providers with `defineProvider<T>(id)` (exported from `.` so `./contract` subpaths stay runtime-neutral). Never introduce monolithic global maps (`ServerHookMap`, `UiSlotMap`, `ServerProviderMap`).
4. **Automatic plugin-scoped namespacing**: context keys (`plugin.<pluginId>.<key>`), i18n namespaces (`plugin:<pluginId>`), and persist caches (`plugin:<pluginId>:<key>`) are always scoped by `pluginId` in the host bridge rather than prefix allowlists.
5. **Fixture-only foundation tests**: keep unit and boundary tests free of real product plugin names; `tests/boundary/dependencies.test.ts` mechanically enforces dependency allowlists, sealed exports, zero runtime protocol imports, and zero domain or concrete plugin leaks across every file in `src/`.
