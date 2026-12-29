---
description: Entry point for the job and scheduler docs — doc map and quick navigation for JobManager and SchedulerService
sources:
  - src/main/core/job
  - src/main/core/scheduler
---

# Job & Scheduler

English | [中文](README.zh.md)

Cherry Studio unified background job + time-scheduling system.

## Ownership & ACL

- **`JobManager` (`src/main/core/job/`)**: Main-process lifecycle service owning SQLite `jobTable` and `jobScheduleTable` as the single source of truth, the six-state job machine, DB-driven dispatch, 60 s startup recovery, pause/drain write quiescing, and compile-time `JobRegistry` declaration merging.
- **`SchedulerService` (`src/main/core/scheduler/`)**: Stateless main-process lifecycle service owning declarative `cron`, `interval`, and `once` callbacks; unaware of jobs, consumed by `JobManager` and cross-service transient timers.
- **Main-only mutation ACL**: Business modules register handlers in `onInit` and perform job/schedule writes in main (`enqueue`/`enqueueTx`, `registerJobScheduleTx` + `syncJobScheduleTimerById`). Renderer observes job state read-only (`useJob`, `useJobProgress`, GET-only DataApi) and initiates work only via domain IpcApi routes.
- **Timer scope boundaries**: Service-private GC or self-check loops use `BaseService.registerInterval()`; runtime-driven protocol heartbeats stay as raw `setInterval`/`setTimeout` inside their owning module.

## Invariants

- `INV-JOB-01` — Startup recovery honors each job's persisted recovery policy (`abandon`, `retry`, `singleton`) and never resets or cancels jobs already executing in the current process, preventing double-dispatch across the quiet window. (Enforced by: `src/main/core/job/__tests__/JobManager.integration.test.ts`, `src/main/core/job/runtime/__tests__/recovery.test.ts`)
- `INV-JOB-02` — Queue concurrency caps count only `running` rows under serialized write transactions (`DbService.withWriteTx`), while resource serialization across restarts requires a handler-owned Layer 3 business mutex rather than queue `concurrency=1` alone. (Enforced by: `src/main/core/job/__tests__/JobManager.integration.test.ts`, `src/main/core/job/__tests__/JobManager.pause.test.ts`)
- `INV-JOB-03` — `SchedulerService` enforces unique schedule IDs (re-registration replaces the previous entry), keeps unregistration idempotent, and disposes owned timers cleanly on unregister or service stop. (Enforced by: `src/main/core/scheduler/__tests__/SchedulerService.test.ts`)

## Deprecated & Anti-patterns

- **No parallel persistent schedulers or private job queues**: `jobTable` and `jobScheduleTable` are the sole durable queue/schedule tables; do not build custom DB-backed schedulers or approximate cron schedules with 24 h `setInterval`.
- **No relying on queue `concurrency=1` as a cross-restart mutex**: Always pair Layer 2 queue concurrency with a handler-owned Layer 3 business mutex when serializing external/storage resources across restarts.
- **No handler registration in `onAllReady` or renderer-driven job mutations**: Register handlers in `onInit` so startup recovery does not cancel unregistered rows; never expose raw `JobManager` enqueue/cancel endpoints through DataApi.
- **No colliding with `JobManager` scheduler ID prefixes or self-pausing from a job**: Avoid `schedule:*`, `job:*`, and `retry:*` IDs on `SchedulerService`, re-register direct `SchedulerService` timers in `onReady`, and never run `pause()`/`drainInFlight()` inside a `JobManager` handler (self-deadlock).

## Documentation map

| Doc | What it covers | Audience |
|---|---|---|
| [overview.md](./overview.md) | Architecture, two-service separation, DB-driven dispatch | New contributors |
| [scheduler-usage.md](./scheduler-usage.md) | Decision tree: SchedulerService vs `registerInterval` vs raw `setInterval` | All consumers |
| [concurrency-and-locks.md](./concurrency-and-locks.md) | Four-layer lock model + business-level resource locks | Handler authors |
| [handler-authoring.md](./handler-authoring.md) | How to write a JobHandler (recovery / retry / catchUp / progress) | Handler authors |
| [migration-checklist.md](./migration-checklist.md) | Step-by-step checklist for migrating existing services | Service migrators |
| [scheduled-tasks-page.md](./scheduled-tasks-page.md) | Task page usage, conversation selection, pagination, and shortcut upgrades | Feature contributors |
| [Scheduled tasks page Spec](../../../../.agents/notes/implemented/feature/2026-10-31-scheduled-tasks-page.md) | Proposed: dedicated sidebar page, task groups, and associated conversations | Product and implementation contributors |

## Quick navigation

- Need to enqueue background work? → see [overview.md / "When to use JobManager"](./overview.md)
- Need to schedule a callback (cron / interval / one-shot)? → see [scheduler-usage.md](./scheduler-usage.md)
- Migrating from a custom queue? → see [migration-checklist.md](./migration-checklist.md)
- Handler tripping over concurrent base writes? → see [concurrency-and-locks.md](./concurrency-and-locks.md)
- How does startup recovery work (60 s quiet window, mid-flight shutdown)? → see [overview.md / Startup Recovery](./overview.md#startup-recovery)
- Where do handlers get registered, and why is fire-and-forget `onAllReady` not a registration boundary? → see [handler-authoring.md / Registration timing](./handler-authoring.md#registration-timing)
