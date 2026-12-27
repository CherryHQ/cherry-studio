# Agent Note: Guard migration journal timestamp order in CI

Status: implemented

English | [中文](2026-12-19-migration-journal-order-guard.zh.md)

## Problem

Drizzle decides whether a migration still has to run from timestamps alone: `migrate()` applies a journal entry only when its `when` exceeds the newest `created_at` recorded in `__drizzle_migrations`, and `created_at` is written from `when` (`drizzle-orm` `sqlite-core/dialect.js`, `migrator.js`). An entry stamped at or before its predecessor therefore never runs on a database that already applied the predecessor, while a fresh database runs everything — silent schema drift that surfaces only as `no such table` at runtime. `when` comes from drizzle-kit's `+new Date()` at generate time, so a machine clock that is behind, a migration cherry-picked across machines, or a conflict resolved by keeping the older file instead of regenerating can produce it. Neither `drizzle-kit check` (it reads `_journal.json` but validates only the snapshot chain) nor the generate-and-diff step compares timestamps, so CI stays green.

## Decision

`scripts/db/check-migration-journal.ts` reads `migrations/sqlite-drizzle/meta/_journal.json` and fails when `idx` is not `0..n-1` or when any entry's `when` is not strictly greater than its predecessor's. With `--future` it also fails when the last entry is stamped more than 24 hours ahead of `Date.now()`. `pnpm db:migrations:check` runs it with `--future` after `drizzle-kit check`; `pnpm db:migrations:generate` goes through `scripts/db/generate-migrations.ts`, which forwards the generate flags to drizzle-kit (pnpm appends them to the end of a script string, so an `&&`-chain would hand them to the check) and runs the journal check before and after it. The check also rejects an entry without an integer `idx`/`when`, and its regenerate instruction removes the `_journal.json` entry as well: drizzle-kit numbers a new migration after the last journal entry regardless of deleted files, and the migrator fails on the entry's missing `.sql`. The validation plan's `migrations` task already executes `db:migrations:check`, so CI picks the guard up with no workflow change.

## Alternatives considered

Rewriting the journal on generate to force monotonic timestamps hides the clock problem and diverges from what drizzle-kit produced. Comparing the SQL file name's timestamp with `when` catches renames, which drizzle-kit reports loudly anyway because `readMigrationFiles` resolves the file by `tag`. Checking the future stamp in the generate hook was dropped because the machine that stamped a future entry is the one whose clock cannot be trusted. Changing the upgrade-detection formula was rejected: it is equivalent to drizzle's own rule, and a second rule would fork into false upgrades.

## Consequences

The timestamp comparison is between journal entries only, so it is deterministic and independent of the runner clock; `when` is epoch milliseconds, so the comparison is UTC by construction and messages print `toISOString()`. The future check is the only clock-dependent part: it runs in CI, where runners are NTP-synced, with a 24-hour tolerance, so a drift of hours cannot trip it, and a failure stops only the `migrations` task rather than any test. A developer whose clock is behind now sees the failure at `pnpm db:migrations:generate`, with the regenerate instruction, instead of shipping a migration that upgraded databases skip. A future-stamped entry is caught before merge because after merge it cannot be repaired without rewriting a shipped migration.

## Verification

- Regression — `scripts/__tests__/check-migration-journal.test.ts`: a strictly increasing journal passes; an entry stamped before its predecessor, two entries sharing a timestamp, and an `idx` gap fail; a future stamp fails only with `now` supplied and only beyond the tolerance.
- Regression — CLI on the real journal (`main@87ad7947`, 64 entries): `pnpm db:migrations:check` exits 0; a temporarily non-monotonic copy exits 1 naming both entries; a temporarily future-stamped last entry exits 0 without `--future` and 1 with it.
