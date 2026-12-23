# DB Restore Promotion

Offline-merge + preboot-promotion primitives for the backup restore flow.
For full/slim restore, the backup pipeline imports backup rows into a detached `work.sqlite`
(a `VACUUM INTO` copy of live), stages file resources, writes a `staged` journal, and relaunches;
the preboot promotion gate then swaps `work.sqlite` in by atomic rename during the
zero-connection window. The live DB is never written during a full/slim restore.
Configuration restore validates a JSON payload and applies additive upserts to the live DB
inside one `DbService.withWriteTx` transaction, creating no journal, `work.sqlite`, staging
tree, or aside file.

Before Sentry initialization or asynchronous preboot work, active restores redirect Chromium's `sessionData` to a temporary directory under `feature.backup.restore.session`. This prevents session initialization from opening `Local Storage` while promotion replaces it. The isolated launch consumes the terminal journal and relaunches without bootstrapping; the next normal launch cleans up the temporary session and opens the restored profile. An unresolved journal stops the isolated launch rather than triggering an automatic relaunch loop.

**No barrel** — consumers deep-import specific files (same convention as `src/main/core/preboot/`).

## Modules

| File | Exports | Role |
|---|---|---|
| `restoreJournal.ts` | `RestoreJournal(Schema)`, `PROMOTION_STEP_ORDER`, `readRestoreJournal` / `writeRestoreJournal` / `removeRestoreJournal`, `hasPendingRestore` | Crash-safe journal contract (sidecar `restore-journal.json`, `feature.backup.restore.file`; MUST stay in the DB's directory — journal dir-fsyncs are what make a commit-step marker imply the DB rename is durable) |
| `checkpoint.ts` | `checkpointTruncateAssert` | Asserted `wal_checkpoint(TRUNCATE)` — shared by both fingerprint sides |
| `hashDbFile.ts` | `hashDbFile` | Streaming sha256 of the DB main file — shared by both fingerprint sides |
| `snapshot.ts` | `snapshotTo` | `VACUUM INTO` snapshot (produces the merge base `work.sqlite`) |
| `appliedChain.ts` | `readAppliedChain`, `isMigrationChainPrefix` | Reads the recorded chain and checks its compatibility at staging and preboot |
| `configurationBackup.ts` | `captureConfiguration`, `validateConfigurationPayload`, `applyConfigurationTx` | Configuration payload capture, validation, and additive merge |

`DbService.createSnapshot` / `DbService.checkpointTruncate` are readiness guards delegating to `snapshotTo` / `checkpointTruncateAssert` on the live connection.

## Journal state machine

```
staged ──gate passed──▶ promoting ──▶ completed (work promoted, integrity ok)
   │                        └───────▶ failed    (crash rollback / integrity failure)
   └──gate refused─▶ expired  (fingerprint/chain mismatch, work sidecar unsealable,
                               add-target conflict)
```

- `staged` — written by the backup staging pipeline after offline merge + verification.
- `promoting` — set by the preboot gate; `step` is the write-ahead marker (see `PROMOTION_STEP_ORDER`; ordering comparisons MUST use `indexOf` on that table, never string comparison).
- Markers are recovery hints, not ground truth: around the commit boundary the gate decides from filesystem reality (`work` / `live` / `aside` existence) — a landed commit rename with a lagging or unwritable marker resumes forward, an interrupted revert (cleared aside) finishes the revert.
- Terminal states (`completed` / `failed` / `expired`) remain durable through the stranded-DB safety check, then the preboot gate logs and removes them before database boot continues.
- A rejected promoted DB is parked as `restore-staging/<restoreId>/failed.sqlite` until rollback completes, then removed with the staging tree. Historical `work-failed-<UUID>.sqlite` files in the userData root are included in orphaned-data cleanup only when no restore journal remains; deletion rechecks the journal and excludes directories and symbolic links.

## Ownership

| Artifact | Owner |
|---|---|
| `restore-journal.json` read/write primitives | this module |
| Journal state transitions during promotion | promotion gate (`src/main/core/preboot/backupRestoreGate.ts`) |
| `restore-staging/` tree content (`feature.backup.restore.staging`) | BackupService |
| Terminal-journal deletion (after the stranded-DB check) | Preboot gate shell |
| Quarantined corrupt journals (`restore-journal.json.corrupt-<epoch>`) GC | BackupService (kept for forensics, alongside terminal journals) |
| Quarantined staging roots (`restore-staging.corrupt-<epoch>`) | Promotion gate (on a corrupt journal the staging root is renamed beside `restore-staging/`, never removed, so an undo aside parked inside survives — if the rename fails the root is left in place); no GC yet — kept for manual recovery until a full data reset wipes it |
| Undo-aside retention/GC | BackupService |
| Configuration payload validation / additive merge | `configurationBackup.ts` |

## Writer requirements (staging side)

Before writing a `staged` journal:

1. **Capture `db.fingerprint` on the live connection, before snapshotting**: with every main-side writer quiesced (drain verdict in hand), run `DbService.checkpointTruncate()` then `hashDbFile(livePath)`, and carry the captured value into the `staged` journal when it is eventually written. Sequence: drain verdict → `checkpointTruncate()` → `hashDbFile(livePath)` → `DbService.createSnapshot` (`VACUUM INTO` is a read transaction — it leaves the live main file untouched, so the hash stays valid and `work.sqlite` is built from exactly the fingerprinted state). Do NOT open a second runtime connection for the checkpoint: the app's single better-sqlite3 connection is what makes `busy==0 && log==checkpointed` trivially hold, and a parallel connection is the one thing that could make the checkpoint see a reader (the gate's fresh `new Database(livePath)` exists only because no DbService is alive at preboot). If the assert throws during staging, treat it as a quiesce leak / foreign connection and abort the restore attempt (fail-closed). The write gate must hold from capture until relaunch — any live write after capture flips the hash and the gate expires the restore.
2. **Seal `work.sqlite`**: `checkpointTruncateAssert` + close ALL connections + assert no `-wal`/`-shm` remains. A dirty exit leaves committed restore data in the WAL; the gate renames only the main file, so unsealed WAL content would be silently lost (the gate re-seals defensively, but sealing is the writer's contract).
3. **`chain` MUST come from `readAppliedChain(work)`** — never from the app's bundled migration list: drizzle's `migrate()` silently no-ops on an ahead-of-code DB, so the bundled list can be a strict subset of what the DB actually applied.
4. **Add targets (`blob-add` / `dir-add` / `note-add` livePath) must not pre-exist**: the gate preflights this at admission and expires the restore on any conflict; a conflicted target is never clobbered by apply nor deleted by rollback.

Both restore stages compare the recorded chain with the bundled migrations in order. At the 0042 timestamp, the app also accepts known SQL revisions earlier than its bundled revision. Every other entry requires an exact match.
