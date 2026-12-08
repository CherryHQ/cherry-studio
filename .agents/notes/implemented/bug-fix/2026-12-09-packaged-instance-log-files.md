# Agent Note: Isolate packaged main logs by startup

Status: implemented

English | [中文](2026-12-09-packaged-instance-log-files.zh.md)

## Problem

Packaged Cherry Studio processes can share the platform log directory even with separate user data directories. When both rotating transports open the same dated basename in append mode, the two processes write to the same inode and interleave their records. [Issue #26820](https://github.com/CherryHQ/cherry-studio/issues/26820)

## Decision

Each packaged startup shares one `p<PID>-<startup-ms>` identifier across its general and warning transports. They write `app.YYYY-MM-DD.p<PID>-<startup-ms>.jsonl` and `app-error.YYYY-MM-DD.p<PID>-<startup-ms>.jsonl` directly in the platform log directory. The date is local and rotation at `10m` appends `.1`, `.2`, and so on. Development uses the existing `.log` naming and audit backstop. In packaged builds, `LogRetentionService` handles retention across startups.

## Alternatives considered

- Adding the identifier to a `.log` filename would allow a concurrently running older version to pick the new file in its real-time diagnosis.
- One directory per startup would require additional discovery and directory cleanup.
- Naming logs by application version would still let concurrent copies of the same version share an inode.

## Consequences

Older versions continue to query their `.log` files in the shared root. Packaged real-time queries read the current startup. Diagnostic bundles and System Doctor warning scans recognize both generations across the requested history. Doctor incident lookup prioritizes the current startup and uses remaining file capacity for session evidence in older files. Cleanup recognizes packaged filenames directly in the root while protecting files stamped today. External tools that match only `*.log` miss the new packaged logs.

## Verification

- Regression — `LoggerService.test.ts`: actual rotating transports in a temporary root verify per-startup markers in both file families, packaged audit suppression, and development filenames and audit files.
- Regression — `assistant.test.ts` and `doctorIncident.test.ts`: newer foreign files exercise current-startup selection and the incident history allowance.
- Regression — `sourceCollector.test.ts`, `logFileSource.test.ts`, and `CacheCleanupService.test.ts`: real files cover historical lookup, archive basenames, numeric shard order, and retention boundaries.
