# Agent Note: Restore quarantine preserves the staging tree

Status: implemented

English | [中文](2026-12-19-restore-quarantine-preserves-staging.zh.md)

## Problem

On a corrupt restore journal (`restore-journal.json` that is unreadable, unparsable, or fails schema validation) the preboot gate's `quarantineCorruptJournal` cannot trust any restoreId, so it renamed the journal aside and removed the whole `restore-staging/` root. In production the undo aside lives inside that tree (`restore-staging/<restoreId>/aside/`), so when the journal is corrupt while a crash has left the live database moved aside and not yet replaced, that removal deleted the only copy of the user's data — and nothing refused the boot: `isLiveDbStranded` is false on a corrupt journal, so the app started on an empty database. This is hardening rather than a crash-reachable defect: the journal is written atomically (temp file, fsync, rename, parent-directory fsync), so a crash leaves a valid journal and corruption needs an independent second fault such as a non-ENOENT read error or external damage. The fix covers the case where that fault lands on an already-stranded profile.

## Decision

`quarantineCorruptJournal` still clears the canonical staging root, but by renaming it to the sibling `restore-staging.corrupt-<epoch>` instead of removing it, and it logs the quarantine path. The rename goes through `renameDurable`, so a transient Windows handle lock inside the tree is retried before the rename is given up; when it still fails, the root is left in place and only logged, because that tree may hold the only copy of the live database and no failure path may remove it. Leaving the canonical root behind is safe: the journal is already renamed away, so `hasPendingRestore` is false and `cleanupTerminalRestoreArtifacts` returns early; the next user-initiated restore removes the root before staging. A missing staging root stays a no-op. The journal quarantine is unchanged and shares the same `<epoch>`. No existing cleanup treats the quarantine directories as staging or removes them: `cleanupTerminalRestoreArtifacts` deletes only `restore-staging/<restoreId>` under the canonical root, the stale-artifact sweep enumerates the backup temp directory, the failed-restore sweep matches only `work-failed-<uuid>.sqlite` files, and backups copy `Data/`, not the user data root. They are kept for manual recovery until a full data reset wipes them.

## Alternatives considered

Roll the tree back as if it were active staging: without a journal no restoreId or step is trustworthy, so there is no safe way to choose which renames to undo. Let `isLiveDbStranded` find the aside by probing every `restore-staging*/<id>/aside`: it would refuse the boot, but a filesystem probe over quarantined directories is a behavior change beyond this repair. Garbage-collect old `restore-staging.corrupt-*` directories on an age or size budget: nothing owns that policy, and automatically deleting the only recoverable copy is the outcome this change exists to prevent. Fall back to `rmSync` when the quarantine rename fails, mirroring the adjacent journal quarantine: that pattern suits a forensics-only JSON file, but on a tree that may hold the only copy of the live database it destroys the data in exactly the Windows scanner-lock case `renameDurable` was written for, so the root is left in place instead.

## Consequences

Each corrupt-journal event leaves a database-sized directory in the user data root, named in the error log; when even the retried rename fails, the canonical `restore-staging/` root stays behind instead, also logged. The data goes from destroyed to recoverable by hand, but the boot still continues on an empty database. A full data reset removes the quarantine directories: `shouldWipe` accepts the anchored `restore-staging.corrupt-<digits>` shape, so a user-named lookalike is untouched. Garbage collection of quarantined staging roots and journals remains a BackupService follow-up.

## Verification

- Regression — `src/main/data/db/restore/__tests__/restorePromotion.test.ts`: with a corrupt journal, the live database missing and the aside parked inside the staging tree, the gate resolves, the old and work databases stay readable under `restore-staging.corrupt-<epoch>/<restoreId>/`, the canonical root is gone, the log carries the quarantine path, and a later gate pass leaves the quarantine untouched. On the previous `rmSync` this failed with `expected exactly one quarantined staging root, got 0`.
- Regression — `src/main/data/db/restore/__tests__/restorePromotion.test.ts`: an injected `EPERM` on the quarantine rename leaves the root and its aside in place and logs the failure, and a corrupt journal with no staging root is a no-op whose log does not claim a staging quarantine. The previous `rmSync` fallback failed with `Cannot open database because the directory does not exist` — the aside was gone.
- Regression — `src/main/services/__tests__/dataReset.test.ts` and `src/main/services/__tests__/dataReset.paths.test.ts`: a full reset wipes `restore-staging.corrupt-<timestamp>` and keeps the user-named `restore-staging.corrupt-mine`; before `shouldWipe` accepted that shape the quarantine survived the reset (`expected false to be true`).
