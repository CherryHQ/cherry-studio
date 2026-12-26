# Agent Note: Agent overview layout and plugin placement

Status: implemented

English | [中文](2026-12-20-agent-overview-layout.zh.md)

## Problem

The [session details card](../feature/2026-11-08-agent-session-details-card.md) nests horizontal padding around context usage. Panel order below 50 grants a shortcut, and moving or hiding the workspace moves unrelated plugin content. Customization omits shortcuts, extensions and subscription usage.

## Decision

The toolbar popup owns headings, separators, indentation and expansion. VCS and GitHub declare shortcuts through `overview`. The host shows only ready entries. Plugins can use `renderSection` for a standard group or keep their existing bodies. Empty contributions occupy no space.

Navigation and details have independent ordering. Stable IDs in `agent.details.sections` preserve order and visibility while plugins are absent. Running tasks and requests for attention expand automatically. Manual choices take precedence within the current session. MCP tasks align with their connector while retaining their association.

## Alternatives considered

Changing padding alone leaves plugin ordering implicit. A new schema for every detail body would duplicate existing interactive views and data fetching.

## Consequences

Older plugins remain available in the workbench. Plugins that relied on panel order for a shortcut must opt in. Legacy bodies retain control of their internal styles.

## Verification

- AC1 — In an Electron fixture at 760 and 1323 px, navigation, workspace and context icons shared a 12 px inset. Expanding context showed categories and cost.
- AC2 — Renderer tests cover shortcut declarations, readiness, empty contributions and placement independent of workspace visibility.
- AC3 — Customization tests cover visibility and ordering across navigation, plugins and quota, temporary absence and reset.
- AC4 — Renderer tests exercise task actions, reopening, session changes, quota retry and context in the composer.
