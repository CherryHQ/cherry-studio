# Agent Note: Verified sidebar badge cache

Status: implemented

English | [中文](2027-01-01-verified-sidebar-badge-cache.zh.md)

## Problem

Agent session badges briefly disappear when the sidebar recreates its plugin readers. Reopening the application also starts with an empty badge list. A preview can contain private pull request or branch information, so showing a snapshot before confirming the current identity can reveal another account’s data.

## Decision

The [surface host](../../../../src/main/services/plugins/SurfacePublication.ts) delivers a read-only preview after a participating provider confirms a stable identity for the current read. The [plugin registry](../../../../src/main/services/plugins/PluginRegistryService.ts) keeps up to 256 badge presentations per plugin for at most 24 hours in its disposable disk cache. Scope and verified identity determine the cache key. Action bindings still come from the current live read.

The [renderer](../../../../src/renderer/services/SurfaceViews.ts) accepts previews for the current request and discards previews on cache clear. The host checks its cache epoch and orders successful saves and deletions by read start time across windows sharing a cache key. GitHub waits for the final verified host when a linked worktree can resolve across multiple hosts. Alternate-host authentication runs under the shared query lifetime and failures remain local to their candidate. The Create PR entry stays available when an independent PR lookup fails.

## Alternatives considered

Keeping a renderer snapshot by session would display it sooner, with a risk of showing the previous account’s badge. Retaining the live reader would keep subscriptions and actions open while the sidebar is hidden. The host preview preserves presentation while using the existing release and authorization boundaries.

## Consequences

An initial preview waits for identity verification. A verified preview may show the last successful badge during a transient lookup failure. Clear Cache removes this preview source, and the renderer waits for a new eligible read before displaying a cached badge again. Installed plugin packages need support for the optional cache callback.

## Verification

- Regression — `PluginRegistryService.test.ts` and `PluginSurface.test.tsx`: Cold restoration, account isolation, cache clear fences, and read-only previews before live actions.
- Regression — `surfaces.test.ts`: The Create PR entry survives a failed PR lookup, and worktrees save under the final verified GitHub host.
- Regression — `SurfacePublication.test.ts` and `githubAdapter.test.ts`: Late cross-window reads preserve newer badge writes and deletes. Closing the initiating window or losing an alternate login leaves other valid PR results available.
