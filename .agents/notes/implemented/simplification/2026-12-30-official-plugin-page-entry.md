# Agent Note: Give official plugins one WebView entry

Status: implemented

English | [中文](2026-12-30-official-plugin-page-entry.zh.md)

## Problem

A GitHub review and an issue list open different views of one application. Naming an HTML file after every destination makes a plugin rebuild the same document for each view.

## Current behavior and evidence

At `24a788d24aa3`, a clean GitHub build emits four identical 16,278-byte files for `create`, `detail`, `inbox` and `issues`. [The page](https://github.com/CherryHQ/cherry-studio/blob/24a788d24aa3/plugins/github/src/page.html) already switches views using the model's `route`. The [declaration decision](2026-12-29-plugin-contribution-declarations.md) brought the lists together but left file selection tied to each route.

## Bounded context and domain model

An entry is one HTML document in a signed package. A placement is a place the user can open it from. A route is a plugin-owned destination within the document. Each open gets its own guest and request lifetime.

## Ownership and boundaries

Packaging owns the entry path. The Server supplies destinations through launchers, a fixed header or a bound action. The host controls openings and the page bridge under the [surface contract](../architecture/2026-12-27-plugin-ui-surfaces.md). The plugin interprets the destination.

## Invariants

1. A document grants no placement or command permission. A plugin without page placements needs no HTML.
2. Only a declared launcher, a fixed header with a panel, or a current selection can open a view. A route can never select a file.
3. Page models, approvals and revocation stay scoped to the caller and activation.

## Lifecycle, failure, and recovery

```mermaid
flowchart LR
    A[Verified apps/index.html] --> C{Page placement?}
    S[Server setup] --> C
    C -->|Missing required HTML| F[Discard candidate]
    C -->|Valid| P[Publish]
    P --> D{Bound destination?}
    D -->|No| R[Reject open]
    D -->|Yes| W[Isolated WebView]
    W --> M[Plugin renders the requested view]
    M -->|Unhandled React render error| X[Host closes the guest and retires approvals]
    X -->|User retries| D
```

Reject a candidate that offers a panel or launcher without its entry before publishing any contribution. A corrected package can try again. A stale selection cannot fall back to a launcher.

## Falsifiable assumptions and revisit conditions

Revisit the single entry if an official plugin needs distinct document security policies for separate views. Additional routes alone do not require separate documents.

## Alternatives considered

A shared route list still duplicates HTML. A fallback from a missing route file to a default page hides packaging errors and keeps two ways to resolve the same request.

## Decision

The [build](../../../../plugins/github/vite.config.ts) emits `com.cherryai.studio/apps/index.html`. [Activation](../../../../src/main/services/plugins/SurfacePublication.ts) requires that document for panels and launchers. The registry remembers failed registrations even when setup catches the error. The [Server](../../../../plugins/github/src/server/surfaces.tsx) supplies a `route` through a placement or a bound action. The host passes the destination to `readPage` and the guest model. Only the plugin decides which data and view to show.

For a React entry the CLI mounts the default export inside the [SDK error boundary](../../../../packages/plugin-sdk/src/page/react.ts) in the WebView. The desktop and guest have separate React trees. An uncaught render error requests closure with `window.close()`. The [host](../../../../src/renderer/components/plugins/PluginPage.tsx) immediately retires the approval and offers **Retry**. Only an explicit retry opens a new guest for the original destination. Commands never replay. State held only in the failed document is lost. Model read failures still allow an in-place retry.

## Compatibility and migration

Rebuild pre-release official packages with one document and remove `SurfaceDeclaration.routes`. The host rejects per-route HTML and old route tables. Community archive inspection and slot IDs stay unchanged. The host validates Workers under the [Worker contract](../architecture/2026-12-27-plugin-slot-web-worker.md).

## Consequences

Adding a view no longer changes the package layout. The host cannot know which internal destinations a plugin supports. The Server must reject unknown destinations before loading their data.

## Verification

- AC1 — The [CLI build test](../../../../packages/plugin-cli/tests/vite.test.ts) checks the single self-contained page and rejects unresolved resources. It also triggers a render failure in a bundled React page. `PluginPage.test.tsx` checks late approval results and manual recovery. The package and community tests reject extra official HTML while accepting a named community page.
- AC2 — `SurfacePublication.test.ts` and `PluginSurfaceSlots.test.tsx` cover independent placements, a missing document, mismatched launchers, stale selections and old route tables. `PluginManagerService.test.ts` confirms that catching a missing entry during setup cannot publish a previously registered MCP server.
- AC3 — On macOS arm64, `trial.sh --verify` opened the inbox, issues, review and creation views and observed one confirmed creation across a crash and restart. `trial.sh --updates` rejected an old click, showed 1.1.0 and 1.3.0 in two windows and opened PR 17 with version 1.4.0 after restart. The GitHub provider test rejects an unknown destination even for a valid review.
