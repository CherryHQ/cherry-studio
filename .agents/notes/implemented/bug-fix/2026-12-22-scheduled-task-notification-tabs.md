# Agent Note: Reuse scheduled task tabs for notifications

Status: implemented

English | [中文](2026-12-22-scheduled-task-notification-tabs.zh.md)

## Problem

Notifications open `/settings/scheduled-tasks/<taskId>`. Settings can take over an unrelated tab. After the router redirects to `/app/scheduled-tasks`, exact URL matching misses that tab on the next click.

## Decision

Keep the producer URL. The renderer handles legacy detail links before Settings and focuses a pin only when both `taskId` and the optional `runId` match. Otherwise it reuses the active or first unpinned task tab, including dormant legacy detail and index tabs, or opens an ordinary tab.

## Alternatives considered

Sending the canonical URL would make notifications indistinguishable from ordinary run links. Waiting for a redirect would miss dormant tabs whose routers have yet to mount.

## Consequences

All legacy detail links through this dispatcher share the reuse rule. Canonical links retain ordinary navigation. A different target can open alongside a pin because rewriting the pin would persist the new destination.

## Verification

- Regression — `useMainWindowNavigation.test.tsx` checks repeated activations, task and run changes, pin protection, dormant tab reuse and ordinary canonical links.
