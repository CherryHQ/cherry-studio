# Agent Note: Recover failed JobManager schedule timer installations

Status: implemented

English | [中文](2026-12-22-job-schedule-timer-recovery.zh.md)

## Problem

JobManager persists schedule mutations before installing their timers. A transient installation error can leave an enabled schedule without an automatic fire until the next startup recovery or explicit timer sync. The committed configuration survives the failure, so retrying the business command is unsafe and may be unnecessary.

## Decision

JobManager records the affected schedule ID when reading a committed schedule for timer sync or installing its timer throws, and retries after 60 seconds. Each attempt re-reads the persisted row and uses the normal installation path. Disabling or deleting a schedule cancels pending recovery after the database mutation succeeds. Successful installation and service shutdown also cancel it. A first read failure after a committed resume retains its original command error and queues timer recovery. Recovery defers installation during write quiesce and resumes on the last pause release. Startup recovery re-reads the schedule by ID after catch-up so an older snapshot cannot overwrite a newer trigger. The existing installation-error contract for synchronous commands and post-commit timer sync remains in force, including [task read-model notifications](2026-10-28-agent-task-update-notify.md).

## Alternatives considered

- Periodically scan enabled schedules without installed timers. This adds steady-state work and risks re-installing intentionally absent timers, including spent one-shots.
- Retry installation immediately after an exception. A persistent failure would cause a tight retry loop on the main process.
- Depend on another business command or a restart. The configuration is already committed, and an enabled schedule can remain stranded for the life of the process.

## Consequences

Only failed schedules pay for additional timer attempts. A recurring installation failure leaves automatic runs unavailable until an attempt succeeds. Existing trigger semantics, startup catch-up, and job execution retry behavior are preserved. The pending IDs are process-local since startup recovery already rebuilds persisted schedules after restart.

## Verification

- Regression — `CHERRY_RELEASE_JS_ONLY=true pnpm test:main src/main/core/job/__tests__/JobManager.schedule.test.ts src/main/core/job/__tests__/JobManager.pause.test.ts --no-cache` passed all 83 tests. On the original implementation, the new repeated-failure case still had no `nextRun` after two minutes, and a never-fired overdue one-shot did not run after backup release. The repaired suite verifies the latest persisted trigger, recovery after backup release, retry cancellation on pause and delete, and preserving the phase of a replacement interval.
- Regression — Temporarily removing retry timeout cancellation caused the pause and delete cases to read the database again and the replacement interval to miss its expected next fire. Restoring cancellation made these cases pass again.
- Regression — Injecting failures into the database writes for pause and delete previously discarded the pending retry even though the schedule remained enabled. A read failure immediately after committing a resume likewise left the enabled schedule without a timer. All three cases now recover and fire using the committed schedule.
- Regression — During suspended startup catch-up, replacing an interval with a one-shot whose initial timer installation fails previously allowed the old interval to enqueue four jobs in 60 seconds. Startup now re-reads the committed trigger and fires only the replacement one-shot at its due time.
