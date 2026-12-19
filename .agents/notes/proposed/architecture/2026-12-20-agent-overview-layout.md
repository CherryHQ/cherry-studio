# Agent Note: Agent overview layout and plugin placement

Status: proposed

English | [中文](2026-12-20-agent-overview-layout.zh.md)

## Problem

The [session details card](../../implemented/feature/2026-11-08-agent-session-details-card.md) nests horizontal padding around context usage. Panel order below 50 grants a shortcut, and moving or hiding the workspace moves unrelated plugin content. Customization omits shortcuts, extensions and subscription usage.

## Proposal

Keep the toolbar popup. The host owns row geometry, separators and disclosure headers. Plugins supply localized metadata, actions and detail bodies. Explicit shortcut declarations control eligibility alongside panel readiness. Migrate VCS and GitHub together. Preserve legacy header and detail components in isolated host containers and omit empty contributions.

Use stable, namespaced identifiers in the existing section preference. Let people reorder and hide shortcuts within navigation and reorder and hide sections independently. Keep unavailable plugin choices until reset. Preserve automatic disclosure for active work and the separate context presentations outside the card.

## Alternatives considered

Changing padding alone leaves plugin ordering implicit. A new schema for every detail body would duplicate existing interactive views and data fetching.

## Acceptance criteria

- AC1 — Context, navigation and workspace share an icon edge in narrow and wide windows. Expanded usage retains its breakdown and cost when available (verification: Electron)
- AC2 — Only explicitly contributed, ready shortcuts appear. Workspace visibility and order do not move plugin sections, and empty plugins leave no divider (verification: renderer)
- AC3 — Customization covers shortcuts, plugin entries and subscription usage. Existing choices survive new entries and temporary plugin absence. Reset restores defaults (verification: renderer)
- AC4 — Active tasks and automatic disclosure remain usable. Subscription errors offer retry and context outside the overview retains its presentation (verification: renderer)

## Risks

Older panels relying on implicit shortcuts need to opt in. They remain accessible through the workbench. Legacy bodies can still style their internals. Avoid a second data request to decide visibility.
