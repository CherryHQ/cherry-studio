# Agent Note: Remember GitHub list preferences across page visits

Status: implemented

English | [中文](2026-12-25-github-list-preferences-and-reentry.zh.md)

## Problem

Issue and Review PR kept their sorting, filters, and grouping in page state, so recreating a page lost those choices. A warm list cache could also skip fetching when the user returned to an already-open tab.

## Decision

Save each page's sorting and filters through the existing cache service, keyed by GitHub host and login. Store each page's grouping as a profile-wide display preference. Restore the authenticated query before the first list request. On return, display the matching cached list immediately and refresh it in the background. Keep the visible list on refresh failure. While a retained list's account is being confirmed, defer edits that could save query preferences to the wrong account.

## Alternatives considered

- One profile-wide query would apply account-specific repository and filter choices to other accounts.
- Fetching fresh data before displaying the cache would hide usable rows during a slow refresh. Using the cache's freshness window to skip the request would leave the list stale on return.

## Consequences

Returning to either page initiates a refresh even when its cached data is fresh. Successful refreshes update the visible list, and failed refreshes keep the existing rows. Previously loaded PR pages are refreshed together so a return to the list preserves its loaded depth. Search text stays with the current visit.

## Verification

- Regression — restarted isolated browser and Electron profiles with synthetic GitHub responses and observed the saved controls and the first request for Issue and Review PR.
- Deferred authentication and list responses during tab return and page recreation. Both views displayed cached rows before the response, and a failed refresh retained existing rows.
- GitHub plugin regressions cover first-request restoration, host and account isolation, late responses, and PR pagination during refresh.
