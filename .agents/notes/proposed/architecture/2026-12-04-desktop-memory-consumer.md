# Agent Note: Desktop as a consumer of the memory package

Status: proposed

English | [中文](2026-12-04-desktop-memory-consumer.zh.md)

## Problem

The [portable memory package](../../implemented/architecture/2026-11-23-memory-package.md) and the desktop main process make the same product decisions independently. For example, only the package received the calendar-date fix. A desktop change can also miss every mobile consumer.

## Proposal

Make `packages/memory` the owner of memory entry formats, date and evidence rules, controlled commits, recovery, extraction, organization and recall behavior. Desktop imports the workspace dependency. Retain desktop entry points for the editor, runtimes, migration and jobs. Adapt Electron authority, filesystem operations, SQLite history and progress, model calls and wakeups at those boundaries. Keep existing files, recovery manifests and pending work readable throughout the cutover. Reconcile pending steps already on disk at the first desktop upgrade with their original before and after hashes. For later writes, a matching result also needs durable evidence identifying the batch that published it. When redoing a completed clear would exceed the 20 MiB backup limit, atomically replace the oldest eligible backup with the new recovery manifest. A failed replacement must leave a complete recoverable original.

Build a versioned tarball from this same workspace package. The mobile maintainer pins it and upgrades through a mobile PR. The two apps can ship on independent schedules.

## Alternatives considered

Copying a fix to another repository relies on maintainers finding every copy. Publishing each desktop commit directly into a running client would bypass its normal integration and release checks.

## Acceptance criteria

- AC1 — Desktop and an installed tarball interpret entries, corrections and relative dates through the same code (verification: desktop unit tests and packaged artifact)
- AC2 — Desktop controlled reads, commits, clear and recovery use the shared rules with the existing on-disk files, authorizations and backup history. Quota cleanup retains each `partial` manifest and its original bytes until recovery completes (verification: desktop store upgrade regression, editor and migration tests)
- AC3 — Desktop preview, background extraction, organization and recall use the shared decisions with the existing conversation, model and job services (verification: desktop maintenance and recall tests)
- AC4 — A standalone consumer installs a fixed-version tarball built from the workspace and runs the memory workflow using the React Native export (verification: packaged artifact)

## Risks

Old backups can contain the only recoverable original. Changes in selected history or permissions can invalidate pending results. Check both through the normal desktop entry points before removing a desktop implementation.
