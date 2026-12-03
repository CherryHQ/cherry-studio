# `@cherrystudio/plugin-sdk`

Contract-only host platform SDK defining Cherry Studio's plugin runtime boundaries, typed Hook Tokens, typed Slot Tokens, typed Provider Tokens, oRPC helpers, and host-owned extension points (`session`, `agent`).

## Architectural invariants (Second-Plugin Test)

Before changing any file in this package, verify that adding a second unrelated plugin (for example, a different VCS tool, a different code hosting vendor, or a non-coding domain plugin) requires **zero** edits to `packages/plugin-sdk`:

1. **Host-owned contracts only**: `packages/plugin-sdk` exports only host runtime primitives and host-owned surfaces (`.`, `./server`, `./server/session`, `./server/agent`, `./ui`, `./ui/agent`). Business-domain provider SPIs belong in their owning domain plugin's pure `./contract` subpath (for example `@cherrystudio/plugin-vcs/contract`), never in `packages/plugin-sdk`.
2. **Unified Token extensibility**: add hooks with `define*Hook`, UI slots with `defineSlot`, and server providers with `defineProvider<T>(id)` (exported from `.` so `./contract` subpaths stay runtime-neutral). Never introduce monolithic global maps (`ServerHookMap`, `UiSlotMap`, `ServerProviderMap`).
3. **Automatic plugin-scoped namespacing**: context keys (`plugin.<pluginId>.<key>`), i18n namespaces (`plugin:<pluginId>`), and persist caches (`plugin:<pluginId>:<key>`) are always scoped by `pluginId` in the host bridge rather than prefix allowlists.
4. **Fixture-only foundation tests**: keep unit and boundary tests free of real product plugin names; `tests/boundary/dependencies.test.ts` mechanically enforces dependency allowlists, sealed exports, and zero domain or concrete plugin leaks across every file in `src/`.
