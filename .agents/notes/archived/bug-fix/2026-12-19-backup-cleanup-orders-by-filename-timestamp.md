# Agent Note: Backup retention orders deletions by the file-name timestamp

Status: implemented

English | [中文](2026-12-19-backup-cleanup-orders-by-filename-timestamp.zh.md)

## Problem

`cleanupOldBackups` is the single retention pass behind local, WebDAV, and S3 backups: it lists the backups and deletes everything past `maxBackups`. It reused the list built for the UI, which is sorted by mtime with no tie-breaker, so the deletion decision inherited every weakness of mtime. A backup whose mtime was rewritten by an external copy, a restore, or a bad clock could be deleted while an older one survived, and a future mtime made the oldest backup immortal. Equal mtimes fell back to directory enumeration order, so which backup died depended on the file system. Locally the list was built with `fs.stat`, which follows symlinks: a link adopted its target's mtime and consumed a retention slot, and a dangling link rejected the whole listing with `ENOENT`, so retention silently did nothing. Retention is off by default (`max_backups` is `0` for every backend); only users who set a retention count were exposed. Reproduced with real filesystem fixtures: the newest backup was deleted in every distorted case.

## Decision

Retention candidates are ordered by the timestamp encoded in the backup file name (`cherry-studio.<YYYYMMDDHHmmss[SSS]>.<host>.<device>.zip`), newest first. The name is the creation time the app itself writes and no external tool rewrites it. The 14-digit seconds form and the 17-digit milliseconds form compare with the seconds form padded to milliseconds. mtime, newest first, is the secondary key and the file name is the final deterministic tie-breaker. The UI list order is unchanged. `listLocalBackupFiles` now uses `lstat`, so a symlink is not a backup entry, and an `lstat` failure on one entry is logged and skipped instead of failing the listing. WebDAV and S3 go through the same function, so remote retention no longer depends on server-reported modification times.

## Alternatives considered

Keep mtime and only add a tie-breaker: it fixes the synthetic equal-mtime case and none of the real ones, where the mtime is wrong. Parse the timestamp into a `Date`: equal-length digit strings already compare correctly as strings, and padding handles the mixed lengths without date or timezone handling. Preserve mtimes on copy: the app does not control external tools or remote servers. Keep symlinks listed by trying `stat` after `lstat`: more code to keep an entry that is not a backup in the retention set, on the side that deletes real backups.

## Consequences

A symlink in the local backup directory no longer appears in the backup list and never takes part in retention. This is a UI-visible change: a link used to show up, sorted by its target's mtime. It is the conservative direction: a link is never deleted, and a dangling one no longer hides every real backup. An entry that cannot be `lstat`-ed (removed after `readdir`, locked) is skipped with a warning, so the list can be briefly incomplete while a sync client rewrites the directory. A seconds-level and a milliseconds-level backup from the same second compare as equal by name and are then ordered by mtime. Renaming a backup file still changes its retention rank, because the name is now the source of truth. The UI list is still sorted by mtime, so when an mtime is distorted the displayed order can differ from the retention priority.

## Verification

- Regression — `src/main/services/__tests__/LegacyBackupManager.retention.test.ts` (real filesystem fixtures): the newest backup by file name survives `maxBackups: 1` despite having the oldest mtime; three backups sharing one mtime keep the two newest by name under either enumeration order; a future mtime no longer keeps the oldest backup; the control case, where names and mtimes agree, still deletes the oldest first.
- Regression — same file: a 14-digit seconds name ranks among 17-digit names by the padded timestamp; a 14-digit name and the same-second 17-digit name fall back to mtime, then to the file name.
- Regression — same file: a symlink entry is neither listed, nor counted, nor deleted, and its target stays intact; a dangling symlink no longer rejects the listing; an entry that vanishes between `readdir` and `lstat` is skipped instead of failing the whole listing.
- Regression — same file: WebDAV and S3 retention keep the newest backup by name when the server-reported modification times disagree.
