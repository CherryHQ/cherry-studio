# Agent Note: Reconcile a forked migration ledger before migrating

Status: implemented

English | [中文](2026-12-03-migration-ledger-reconciliation.zh.md)

## Problem

drizzle's SQLite migrator decides what to run from a single value: the newest `created_at` in `__drizzle_migrations`. It never compares the recorded chain with the bundled one. A database written by an internal build whose later migrations were later squashed into a release migration (`A B C` → `A M`) therefore breaks on the next release: `M` re-runs DDL the schema already has and the whole migration transaction rolls back, or a changed migration whose timestamp is older than the recorded tip is silently skipped. Either way `DbService` fails during init and the user sees the startup-failure dialog instead of their data.

## Decision

`applyMigrations` runs a ledger gate before `migrate()`. The gate reads the complete applied sequence from `__drizzle_migrations`, not just the tip. A prefix relation in either direction is left to drizzle: a database behind the bundled chain migrates forward normally, and a database ahead of it is already handled as a no-op.

On a true fork, the bundled chain is replayed into an in-memory database and its resulting schema is compared with the live schema — tables, columns with type/nullability/default/primary key, foreign keys, CHECK constraints, indexes, views, and triggers. Only when every object this build expects already exists, and no extra live column is `NOT NULL` without a default (a column this build never writes), does the gate rewrite `__drizzle_migrations` to the bundled chain. That rewrite is one immediate transaction that touches no other table; if the follow-up `migrate()` throws, the original ledger rows are restored before the error propagates.

Any other divergence throws `MigrationChainMismatchError` before anything is written, reporting the first differing migration index and the concrete incompatibility. The database file is unchanged, so a backup or the out-of-app repair path can still act on it.

## Alternatives considered

- Fail on every fork and never repair. This leaves installations whose schema is already correct permanently unable to boot, even though no data is at risk.
- Compare hashes and re-run the bundled chain. Re-running is exactly the duplicate-DDL failure being fixed.
- Maintain a registry of every internal release chain. It must be extended for each squash and still cannot cover one-off internal builds.
- Repair whenever the ledger forked. Rewriting the ledger without proving the schema would make drizzle skip migrations whose effects are missing.

## Consequences

Databases forked by an internal build whose schema already contains the bundled effects start normally, and their chat data is preserved. A genuinely diverged database fails with a specific, non-destructive error instead of an opaque SQLite constraint failure. The gate costs one in-memory replay of the bundled chain, and only when the ledger actually forked. It never alters schema objects, so the only persistent change is the ledger rewrite. A build that adds a required column refuses a fork lacking it rather than booting into write failures.

## Verification

- Regression — `migrationChain.test.ts`: a squashed fork is rewritten with existing rows kept, a fork missing bundled effects is refused with its ledger untouched, a fork lacking a required column is refused, and prefix or ahead-of-build databases are left to drizzle.
- Regression — `applyMigrations.test.ts`: a real production chain forked by an unreleased build is rewritten and stays idempotent, and dropping a bundled table makes the next run refuse while keeping the forked ledger row.
- Regression — `applyMigrations.populated.test.ts`, `restorePromotion.test.ts`, `appliedChain.test.ts`, `LegacyBackupManager.test.ts`, `backupRestoreGate.test.ts`, and `DbService.restoreApis.test.ts`: existing migration, restore, and backup behavior is unchanged.
