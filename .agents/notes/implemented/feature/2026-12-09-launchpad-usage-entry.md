# Agent Note: Launchpad access to usage analytics

Status: implemented

English | [中文](2026-12-09-launchpad-usage-entry.zh.md)

## Problem

Usage statistics live only under Settings › Usage, which is deep and cannot be pinned. Users who track token, request and cost usage need quick, first-class access from the launchpad and the sidebar.

## Decision

The launchpad includes a `usage` tile that opens `/app/usage` and can be pinned through the existing sidebar shortcut mechanism. `/app/usage` renders the same `UsageSettings` component as Settings › Usage; the Settings route stays in place. The tile and title reuse the existing `settings.usage.title` translation, so no new keys are added and usage records, aggregation, IPC and tables are unchanged. Partially superseded: the Launchpad no longer shows the usage tile, Settings › Usage is back in the Settings menu, and `/app/usage` stays only for existing sidebar pins — see [Usage: Settings entry instead of a Launchpad tile](2026-12-21-usage-settings-entry.md).

## Alternatives considered

Duplicating the usage page would let the two copies diverge. A permanent sidebar entry or reordering Settings adds persistent navigation surface without a user choice. Auto-pinning, a one-time guide, or a new translation key add machinery or localization work for behavior the existing shortcut mechanism already provides.

## Consequences

The usage overview, charts and entries render identically from both entry points. Tab titles, the navigation allow-list and assistant-initiated routes recognize `/app/usage` alongside the existing app routes. Pinning and unpinning use the existing sidebar shortcut store; Settings › Usage is unchanged.

## Verification

- AC1 — superseded: src/renderer/pages/launchpad/__tests__/LaunchpadPage.test.tsx now catches a usage tile that reappears.
- AC2 — src/renderer/components/app/sidebarShortcuts/__tests__/providers.test.tsx: catches a wrong `settings.usage.title` label or a missing active state on `/app/usage`.
- AC3 — src/renderer/utils/__tests__/routeTitle.test.ts: catches a missing route title or top-level recognition for `/app/usage`.
- AC4 — tests/e2e/smoke/settingsUsage.test.ts: exercises an existing sidebar pin that opens the usage page.
- AC5 — tests/e2e/smoke/settingsUsage.test.ts: records light and dark screenshots of the usage page.
