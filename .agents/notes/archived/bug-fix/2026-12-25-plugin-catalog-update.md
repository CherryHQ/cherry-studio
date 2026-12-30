# Agent Note: Refresh plugin metadata without losing catalog entries

Status: implemented

English | [中文](2026-12-25-plugin-catalog-update.zh.md)

## Problem

The state event carries a version and runtime state but omits the display name and components. Applying only that summary left search and component counts stale after local updates (#30008).

## Decision

Before the initial catalog arrives, request a fresh catalog. Once loaded, apply the summary immediately and read the complete item with `plugin.get`. Accept only the latest read for that plugin and invalidate it on uninstall.

## Alternatives considered

A version check misses same-version replacements. Mutating an empty cache during the initial fetch can make SWR discard the full list and retain only the updated item.

## Consequences

Loaded catalogs normally need one item read per update. A missing item or failed read triggers a full refresh.

## Verification

- Regression — `PluginsSettings.test.tsx` covers renames, component counts, failed reads, late responses after uninstall and both initial request completion orders with a second plugin.
