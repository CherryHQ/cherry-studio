---
name: cherry-doctor
description: Repair a Cherry Studio installation that cannot boot.
---

# Cherry Studio repair procedure

1. Read `doctor-context.json` (path is given in the prompt). It names the user data directory, database file, backup archive, preflight findings, and the exact repair scope.
2. Inspect the evidence: `PRAGMA quick_check`, `__drizzle_migrations`, the tables named in the findings, `Data/restore-journal.json`, and the newest `app-error` log entries.
3. State a single root cause in `FINDINGS.md` with the evidence that supports it. If two causes are plausible, write both and test the cheaper one first.
4. Apply the narrowest fix. Acceptable repairs include: removing a stale lock or restore journal that blocks startup, repairing the schema or rows that the evidence identifies, correcting a broken migration record, and replacing a corrupt preference value. A corrupt database that cannot be repaired in place may be rebuilt from its readable tables, but only after preserving the original file next to the backup.
5. After the fix, verify directly: reopen the database, run `PRAGMA quick_check`, and confirm the startup-critical tables are readable. Record the result in `PROGRESS.md` and `COMMANDS.md`.
6. Stop. Do not start Cherry Studio yourself; the doctor verifies the launch and decides whether to roll back.
