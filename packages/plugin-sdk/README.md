# `@cherrystudio/plugin-sdk`

Contract-only package defining Cherry Studio's plugin runtime boundaries, typed Hook Tokens, typed Slot Tokens, oRPC helpers, and domain provider SPIs.

## Architectural invariants (Second-Plugin Test)

Before changing any file in this package, verify that adding a second unrelated plugin (for example, a different VCS tool, a different code hosting vendor, or a non-coding domain plugin) requires **zero** edits to core SDK files:

1. **Core subpaths stay domain- and plugin-agnostic**: `src/shared/index.ts`, `src/server/index.ts`, and `src/ui/index.ts` must never reference concrete plugin IDs, vendor names, or domain-specific prefixes.
2. **Domain SPIs stay vendor-agnostic**: `src/server/vcs/` and `src/server/codeHosting/` model abstract capabilities only (never single-vendor concepts such as `gh-cli` or `non-git`).
3. **Extensibility via Tokens and declaration merging**: add new hooks with `define*Hook`, new UI slots with `defineSlot` under domain subpaths (such as `src/ui/agent/`), and new server providers by augmenting `ServerProviderMap` from their own subpath. Never introduce monolithic global maps (`ServerHookMap`, `UiSlotMap`).
4. **Automatic plugin-scoped namespacing**: context keys (`plugin.<pluginId>.<key>`), i18n namespaces (`plugin:<pluginId>`), and persist caches (`plugin:<pluginId>:<key>`) are always scoped by `pluginId` in the host bridge rather than prefix allowlists.
5. **Fixture-only foundation tests**: keep unit and boundary tests free of real product plugin names; `tests/boundary/dependencies.test.ts` mechanically enforces dependency allowlists, sealed exports, and zero concrete leaks.
