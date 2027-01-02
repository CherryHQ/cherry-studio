# Agent Note: Profile log selection during preboot

Status: implemented

English | [中文](2026-12-14-profile-log-selection.zh.md)

## Problem

Packaged Windows and Linux can select an existing profile after log writers have opened. The directory can hold unrelated logs. Writer construction can also fail after Electron has accepted the path.

## Decision

[Preboot](../../../../src/main/core/preboot/userDataLocation.ts) keeps the selected profile while restoring the original log path if writer setup fails. [LoggerService](../../../../src/main/core/logger/LoggerService.ts) rejects nonregular rotation files for every date, checks current files for write access, and constructs both writers before replacing the startup writers. [Log cleanup](../../../../src/main/services/cacheCleanup/logs.ts) recognizes only root-level app and app-error rotation names. Manual cleanup also recognizes mini-app activity logs in their per-app directories; automatic retention does not descend into child directories.

## Alternatives considered

Checking directory access alone misses read-only files and paths the rotator interprets as templates. A dated suffix alone can match another application’s logs.

## Consequences

The synchronous check can create empty log files. It cannot prevent changes between checking the files and the asynchronous open. Manual cleanup preserves unrelated log names and nested directories.

## Verification

- Regression — The preboot tests read real rotating files through an early logger context. They cover invalid paths, a literal date token, a read-only file, current and future symlinks (including size shards), and a failure while constructing the second writer. Cache cleanup tests preserve unrelated and nested dated logs during manual and automatic cleanup, and verify automatic sweeps do not enumerate inaccessible descendants.
