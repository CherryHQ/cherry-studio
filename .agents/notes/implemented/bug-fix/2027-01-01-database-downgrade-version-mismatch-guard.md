# Agent Note: Guard startup against a database migrated by a newer release

Status: implemented

English | [中文](2027-01-01-database-downgrade-version-mismatch-guard.zh.md)

## Problem

Opening a profile with an older Cherry Studio build after the profile was migrated by a newer
release aborted startup with a bare fatal error. The desktop showed only the generic "Unable to
Start" dialog offering Exit / Restart, with no path to resolve it.

Root cause: Drizzle stamps `__drizzle_migrations.created_at` from the migration journal `when` it
applies. The startup migration path only detects the "database behind this build" direction
(`hasPendingDatabaseUpgrade`). When the database was migrated by a *newer* build, the newest
applied timestamp outlives every entry in this build's journal, so:

- no migration runs (there is nothing this build can apply),
- the seeder re-runs and queries columns this build's schema never had — e.g.
  `mcp_server.disabled_tools`, removed by a newer migration — and aborts with
  `SQLITE_ERROR: no such column: "disabled_tools"` inside `BuiltinMcpServerSeeder`,
- the failure surfaces only as a fatal `DbService` initialization error.

Reported as #31540 (v2.2.3 / v2.2.8 failing on profiles migrated by v2.2.12).

## Decision

Add a `hasNewerDatabase(sqlite, migrationsFolder)` check in `DbService.migrateDb`, before the
pending-upgrade branch. It compares the newest `__drizzle_migrations.created_at` against the
newest `when` in this build's `meta/_journal.json`; when the applied timestamp is newer, the
database came from a newer release and cannot be migrated or seeded by this build.

On detection, `migrateDb` throws `DatabaseVersionMismatchError`, carrying the newest applied
timestamp. `Application.handleFatalServiceError` recognizes this cause and shows a targeted
"Update Required" dialog — "Open Download Page" or "Exit" — instead of the generic Exit/Restart
loop. `onInit` closes the SQLite connection before rethrowing, so the profile is left untouched.

## Alternatives considered

- Auto-downgrade the newer schema to this build's schema: rejected — the newer schema may hold data
  and relations this build cannot read, and silently rewriting a newer profile's schema risks data
  loss. The profile is intact; the correct action is to raise the application version.
- Attempt to run the newer migrations anyway: impossible — this build's journal does not contain
  them, and the seeder would still query columns that no longer exist here.
- Reuse the generic fatal dialog: rejected — Exit/Restart loops forever because restarting the same
  build re-enters the same failure, and the user gets no way to learn an update is required.

## Consequences

- A profile migrated by a newer release produces an actionable dialog pointing to the update flow
  instead of an opaque startup crash.
- The generic fatal path is unchanged for every other service-init failure.
- The check only reads `__drizzle_migrations` and the migration journal; no user data is written.
- A database without migration records (fresh profile) is unaffected and starts normally.

## Verification

- Regression — `src/main/data/db/__tests__/databaseUpgrade.test.ts`: `hasNewerDatabase` returns false for a database without migration records and for a database matching this build's journal, and true for a database whose newest applied timestamp exceeds the journal.
- Regression — `src/main/data/db/__tests__/DbService.lifecycle.test.ts`: `DbService._doInit` rejects with `DatabaseVersionMismatchError` on a future-applied database and closes the connection before rethrowing.
