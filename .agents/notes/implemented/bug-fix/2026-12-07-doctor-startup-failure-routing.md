# Agent Note: Route missed startup failures to Doctor

Status: implemented

English | [中文](2026-12-07-doctor-startup-failure-routing.zh.md)

## Problem

Doctor was reachable only from two paths: the post-bootstrap safety net (`startApp().catch`) and the fail-fast `DbService` dialog. Three startup-failure classes exited without a Doctor hand-off:

- A synchronous preboot throw — in practice `fs.mkdirSync` in `prepareBackupRestoreSession` — ran at module scope, after `startApp()` was defined but outside its promise chain, so it escaped the safety net as an uncaught exception.
- A second renderer crash within 60 seconds called `application.forceExit(1)` with no explanation or repair path.
- A `failed` or `expired` restore journal showed a modal that only offered acknowledgement, although Doctor reads that journal.

Availability was also decided by `existsSync`, so a staged but non-executable payload counted as available, and `launchDoctor` returned before the child had actually spawned, so the caller could not tell a failed launch from a successful one.

## Decision

- Move the module-scope preboot block into the top of `startApp()`, before `runDataReset()`, without changing its order. An async function body runs synchronously until the first `await`, so single-instance acquisition, path-registry freezing, and privileged-scheme registration keep their timing, while a synchronous throw now rejects `startApp()` and reaches `showStartupFailureDialog`.
- On a repeated renderer crash, show a Doctor-aware dialog and exit only after it resolves. When the app is already quitting, exit immediately without a dialog.
- On a failed or expired restore journal, offer Continue and Run Doctor when Doctor is available; choosing Doctor cleans the terminal restore artifacts, launches Doctor with the journal state as the reason, and exits. Without Doctor, the previous error box is unchanged.
- Decide availability with an executable-file check (regular file, plus the POSIX exec bit) and make `launchDoctor` resolve only after the `spawn` event, so dialog code awaits a real outcome.
- Pass the startup error message, the service error, and the renderer crash reason through to Doctor's `--reason`.

## Alternatives considered

- Install a global `uncaughtException` handler. It would also capture errors raised long after startup, where a modal plus exit is the wrong response, and it would hide failures that should crash loudly.
- Keep the preboot block at module scope and wrap each call in its own `try/catch`. Seven duplicated handlers would still need a common dialog helper, and the safety net would stop being the single failure boundary.
- Open Doctor automatically when a restore fails. Doctor inspects and may rewrite data, so it stays behind explicit user consent.

The `graceful` default for lifecycle services is intentionally unchanged: those failures are already reported and recovered by their consumers.

## Consequences

The startup dialog now appears for preboot failures, and its reason line names the failing step. The renderer crash dialog appears at most once per crash loop and adds no delay to normal reload-after-one-minute behavior. Doctor hand-off for a failed restore consumes the journal first, so a relaunch cannot loop back into the same prompt; the stranded-database case still throws before cleanup and is handled by the fail-fast path. A staged binary that is not executable now reports as unavailable instead of failing inside `spawn`.

## Verification

- Regression — `vitest run --project main` on `doctorLauncher.test.ts`, `MainWindowService.test.ts`, and `backupRestoreGate.test.ts`: availability ignores a non-executable fixture, `launchDoctor` resolves true after spawn and false on spawn error, both dialogs forward `--reason`, the repeated-crash path shows the dialog and still exits, quitting skips it, and a failed restore offers Continue/Run Doctor.
- Regression — Manual isolated-data launch: normal boot and quit; injected preboot throw reaches the startup dialog with the reason; two forced renderer crashes show the crash dialog; a staged failed journal shows the restore dialog with both buttons, and Run Doctor spawns the binary with `--reason Restore failed: failed`, cleans the journal, and exits the app.
