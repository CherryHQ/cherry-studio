# Agent Note: Silent compaction for upgraded databases

Status: proposed

English | [中文](2026-12-04-silent-database-compaction.zh.md)

## Problem

Migration `0042` leaves reusable pages behind after moving large tool outputs. Already-upgraded profiles need a way to return that space without a startup rewrite.

## Proposal

- At an ordinary shutdown, schedule detached maintenance for profiles with the canonical `0042` migration and a freelist of at least 512 MiB and 20 percent. Check the existing database even when the current release applies zero migrations.
- Build and verify a compact candidate after the application exits. On the next ordinary startup, cancel an unfinished request or install its ready candidate before opening SQLite.
- Keep the live file on failure. Protect concurrent starts with an atomic request marker, and decline promotion when the source has changed or recovery takes precedence. Update installation takes priority over scheduling.

## Alternatives considered

- A numbered migration cannot VACUUM inside the migrator transaction. A synchronous rewrite after migration would hold up startup.
- Rewriting migration history would miss already-upgraded profiles.

## Acceptance criteria

- AC1 — An eligible profile already on `0044` frees database space with identical tool output and migration history (verification: unit — database maintenance tests)
- AC2 — Opening during preparation leaves the live database available without waiting for the worker (verification: unit — database maintenance tests)
- AC3 — A changed source or failed candidate leaves recent writes intact (verification: unit — database maintenance tests)
- AC4 — The built desktop entry runs maintenance in an isolated process after exit (verification: Windows Electron build smoke)

## Risks

The compact candidate temporarily uses extra disk space. A launch during preparation can defer reclamation until a later quit and launch. The automatic path uses the same profile-ownership assumption as backup promotion.
