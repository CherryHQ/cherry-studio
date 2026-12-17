# Agent Note: Reconcile a forked migration ledger before migrating

Status: implemented

English | [中文](2026-12-03-migration-ledger-reconciliation.zh.md)

## Problem

drizzle's SQLite migrator decides what to run from a single value: the newest `created_at` in `__drizzle_migrations`. It never compares the recorded chain with the bundled one. A database written by an internal build whose later migrations were later squashed into a release migration (`A B C` → `A M`) therefore breaks on the next release: `M` re-runs DDL the schema already has and the whole migration transaction rolls back, or a changed migration whose timestamp is older than the recorded tip is silently skipped. Either way `DbService` fails during init and the user sees the startup-failure dialog instead of their data.

## Decision

`runMigrations` checks the complete applied sequence from `__drizzle_migrations` before `migrate()`. Drizzle handles prefix relations in either direction. A database behind the bundled chain migrates forward normally. A database ahead of it keeps its current chain.

On a fork, the runner compares the live schema with an in-memory replay of the bundled chain. The comparison preserves composite foreign key groups and index collation and order. Unexpected unique indexes, triggers that survive boot, and required columns without defaults can change writes and cause the runner to reject the fork. Any bundled migration without a matching ledger entry must consist of additive schema changes that the replay can verify. This avoids treating an unapplied data repair as complete.

An incompatible or unverified fork throws `MigrationChainMismatchError` before any writes. A verified fork skips Drizzle and replaces only the ledger in an immediate transaction after foreign key validation and custom SQL replay. A failure in either step preserves the original ledger.

## Alternatives considered

- Fail on every fork and never repair. This leaves installations whose schema is already correct permanently unable to boot, even though no data is at risk.
- Compare hashes and re-run the bundled chain. Re-running is exactly the duplicate-DDL failure being fixed.
- Maintain a registry of every internal release chain. It must be extended for each squash and still cannot cover one-off internal builds.
- Repair whenever the ledger forked. Rewriting the ledger without proving the schema would make drizzle skip migrations whose effects are missing.

## Consequences

Databases with a verifiable schema-only fork start normally and retain their chat data. A fork with an unverified data migration or incompatible write constraints stops with an error that identifies the divergence. The in-memory replay runs only on forks.

## Verification

- `migrationChain.test.ts` covers squashed forks and prefix compatibility. Split composite foreign keys and different index collations cause refusal. A later foreign key check failure preserves the original ledger.
- `applyMigrations.test.ts` covers a production-chain fork with a missing `0043` data repair, an extra unique index or trigger, and a missing table. These cases retain the original ledger. A compatible production-chain fork still reconciles.
- Regression — `applyMigrations.populated.test.ts`, `restorePromotion.test.ts`, `appliedChain.test.ts`, `LegacyBackupManager.test.ts`, `backupRestoreGate.test.ts`, and `DbService.restoreApis.test.ts`: existing migration, restore, and backup behavior is unchanged.
