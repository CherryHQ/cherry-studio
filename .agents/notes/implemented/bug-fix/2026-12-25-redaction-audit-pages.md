# Agent Note: Keep redaction audit pages current

Status: implemented

English | [中文](2026-12-25-redaction-audit-pages.zh.md)

## Problem

The audit console stopped at the first 50 rows. Cleanup deleted records while the open list still offered them. On a request switch the previous detail could briefly offer reveal and whitelist actions for the wrong hit.

## Decision

Fetch 51 rows at each offset and display 50. The extra row signals another page for the current filters. Keep a local SWR cache for the visible page and refresh the overview, list and open detail on DataApi notifications. Disable previous-key data for request details.

The trend, request groups and details share UTC dates. Hiding a tab or window clears revealed originals and invalidates pending reveals. Returning from configuration reloads statistics so a failed refresh cannot display cleared history. Source summaries report counts even when a scan degrades.

## Alternatives considered

An unfiltered total cannot predict the last filtered page. Refreshing only the active query left a deleted preview visible on returning to a cached view. Disabling request deduplication alone still allowed the stale preview to render before the fresh read.

## Consequences

Revisiting a list page costs a local read. Changing filters resets pagination. If cleanup empties the last page, the first page becomes visible again. Offset pages reflect current ordering, so new records can move rows between pages.

## Verification

- Regression — `AuditConsoleSection.test.tsx` checks navigation, cleanup, pending detail actions and returning to an inactive value list with a delayed read.
- Regression — Electron showed both last rows of a 52-row fixture. Cleanup removed an open detail's hits and brought a one-row last page back to a full first page.
- Regression — `AuditConsoleSection.test.tsx` covers UTC day boundaries and hiding a view during a reveal. `RedactionSettings.test.tsx` exercises a failed reload after clearing history and a successful retry. `OverviewHeroCard.test.tsx` checks a degraded source with zero matches.
