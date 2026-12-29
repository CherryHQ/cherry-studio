# Agent Note: Give official plugins one WebView entry

Status: proposed

English | [中文](2026-12-30-official-plugin-page-entry.zh.md)

## Problem

A GitHub review and an issue list open different views of one application. Naming an HTML file after every destination makes a plugin rebuild the same document for each view.

## Current behavior and evidence

At `24a788d24aa3`, a clean GitHub build emits four identical 16,278-byte files for `create`, `detail`, `inbox` and `issues`. [The page](../../../../plugins/github/src/page.html) already switches views using the model's `route`. The [declaration decision](../../implemented/simplification/2026-12-29-plugin-contribution-declarations.md) brought the lists together but left file selection tied to each route.

## Bounded context and domain model

An entry is one HTML document in a signed package. A placement is a place the user can open it from. A route is a plugin-owned destination within the document. Each open gets its own guest and request lifetime.

## Ownership and boundaries

Packaging owns the entry path. The Server supplies destinations through launchers, a fixed header or a bound action. The host controls openings and the page bridge under the [surface contract](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md). The plugin interprets the destination.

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
```

Reject a candidate that offers a panel or launcher without its entry before publishing any contribution. A corrected package can try again. A stale selection cannot fall back to a launcher.

## Falsifiable assumptions and revisit conditions

Revisit the single entry if an official plugin needs distinct document security policies for separate views. Additional routes alone do not require separate documents.

## Alternatives considered

A shared route list still duplicates HTML. A fallback from a missing route file to a default page hides packaging errors and keeps two ways to resolve the same request.

## Proposal

Use the optional fixed file `com.cherryai.studio/apps/index.html`. Remove `SurfaceDeclaration.routes` and the GitHub build list. Keep `route` on explicit entry points and actions as opaque data. Only the plugin decides which view and data to show.

## Compatibility and migration

Replace the pre-release official package layout and SDK together. Reject per-route files and old route tables. Keep community archive inspection, existing slot IDs, Worker grants and approval checks unchanged.

## Acceptance criteria

- AC1 — A GitHub build ships one HTML file matching the source. An official archive containing another HTML path is rejected. Community preview still accepts its existing resources. (verification: packaging tests)
- AC2 — A missing entry blocks page placements before publication. A page-free contribution still works. Unknown launchers, stale selections and old route tables fail. (verification: host and renderer tests)
- AC3 — Inbox, issues, PR details and creation use one document. The signed update and restart trial loads the approved version without restoring old selections. (verification: Electron and plugin tests)

## Risks

An unsupported internal destination can surface only when the plugin handles it. Exercise every shipped entry through the installed package and reject unknown destinations in the Server.
