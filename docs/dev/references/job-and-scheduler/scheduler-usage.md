---
description: Decision tree for choosing JobManager, SchedulerService, BaseService.registerInterval, or a raw timer
sources:
  - src/main/core/scheduler/SchedulerService.ts
  - src/main/core/job/JobManager.ts
  - src/main/core/lifecycle/BaseService.ts
---

# Scheduler Usage — Decision Tree

The project has three mechanisms for "fire a callback periodically / later". Picking the wrong one creates the problem the v2 unification was designed to fix: scattered ad-hoc timers with no observability and no central control.

## TL;DR table

| Need | Use |
|---|---|
| Persistent recurring background work with state machine, retry, observability | **JobManager** — `registerJobSchedule()` |
| Cron / interval / one-shot callback **across services**, no persistence | **SchedulerService** — `registerSchedule()` |
| Service-private GC / self-check / cache sweep, single interval, no observability | **`BaseService.registerInterval()`** |
| Timer that reacts to runtime state (protocol heartbeats, streaming keep-alive) | **Raw `setInterval` / `setTimeout`** inside the owning module |

## The three questions

Walk the questions in order. The first "yes" picks the mechanism.

### 1. Does the work need to survive process restart with state machine + retry + cancel?

Yes → **JobManager**. Build a `JobHandler`, register it, then call `application.get('JobManager').registerJobSchedule({ type, trigger, jobInputTemplate, catchUpPolicy })`.

You get: persistent schedule row in `jobScheduleTable`; recovery on next process start; retry backoff; user-visible status; DataApi listing; renderer progress hooks. See [handler-authoring.md](./handler-authoring.md).

### 2. Does the work fire on a cron expression OR fire across multiple services (cross-cutting timer)?

Yes → **SchedulerService**. Call `scheduler.registerSchedule(id, trigger, callback)`. Returns a `Disposable`.

You get: cron / interval / once triggers in one API; pause/resume/triggerNow for cron schedules; correct timezone via Intl; auto-unrefed timers; no SQLite touches; no persistence.

Re-register in your service's `onReady` — SchedulerService does not persist anything.

### 3. Is the work a service-private internal tick (GC, expiry sweep, refresh) with no need for external observability?

Yes → **`BaseService.registerInterval()`**. Already wired into the lifecycle (auto-unref, exception isolation, auto-cleanup on `onStop` / `onDestroy`).

Why not SchedulerService here? `registerInterval` is the project convention for "service-internal implementation detail". It keeps timer ownership inside the service, which is the right scope for GC / self-check — those callbacks are not interesting to anyone else.

### 4. Otherwise: timer that reacts to runtime state.

Use raw `setInterval` / `setTimeout` inside the owning module. The classic example is a protocol heartbeat whose interval is dictated by the server's `hello` frame and may change on reconnect. SchedulerService's `Trigger` type is deliberately closed to keep its surface small — heartbeats stay outside it.

This is a **conscious design boundary**, not a deficiency. The rationale: SchedulerService accepts only declarative triggers (`cron` / `interval` / `once`); a heartbeat whose cadence is dictated by the peer is fundamentally a state-machine concern that belongs to the owning module. Forcing it through SchedulerService would require imperative reschedule APIs that pollute the simple surface.

## Common mistakes

- **Reaching for SchedulerService when `registerInterval` would suffice.** SchedulerService is for cross-cutting / cron / user-visible schedules. A service that just needs "sweep every 5 minutes for its own caches" should use `registerInterval`. SchedulerService adds nothing here and the timer becomes harder to reason about.
- **Reaching for raw `setInterval` for a cron-style cadence.** "Once per day at 03:00 in user's timezone" is what `croner` solves. Don't write a 86_400_000 ms interval — it drifts and ignores DST.
- **Building your own persistent schedule table.** The project has exactly one: `jobScheduleTable`, owned by JobManager. Need persistence? Build a JobHandler. **Hard constraint**: SchedulerService is the project's single general-purpose scheduler — every recurring task should reach time via JobManager (persistent) or SchedulerService (transient), never via a private parallel scheduler.
- **Forgetting that SchedulerService is stateless.** It does not survive restart. Re-register in `onReady` if you call it directly.

## Trigger lifetime semantics

A cron trigger holds one or more expressions in `exprs` and fires whenever any of them is due. Expressions due at the same moment fire once, and `limit` counts fires across all of them. The schedule has one timer, which waits at most 30 seconds before it reads the wall clock again, as Croner does: timers measure elapsed time on a clock that can stop during system sleep. After a wake, a schedule whose due times passed fires once and then waits for its next due time. For a `skip-missed` schedule, JobManager drops that late fire unless one of its due times lies within the minute before the fire, and reports the due times it leaves unrun through `onMissed`. A due time reached while the schedule is paused, or while its previous callback still runs, is skipped and does not count toward `limit`; resuming also skips the due times passed while paused. The timer keeps its due time when the wall clock moves back, so a fired due time does not repeat; a restart re-arms from the current time. Inside a DST fall-back hour each wall-clock time fires once.

`SchedulerService.getNextRun(id)` returns the next automatic fire for every trigger kind. Cron returns the due time its timer waits for, the earliest across its expressions, or `null` once its `limit` is spent; once returns its configured epoch until the timer self-cleans, and interval returns the due time of the chained timeout. While an interval callback is still running, its next timeout cannot be installed yet; the query predicts the due time as `now + interval`, which becomes concrete when the callback settles.

The three triggers (`cron` / `interval` / `once`) differ in how their entry survives across a callback. Both subtleties are observable from inside the callback.

### `once`: self-clean *before* invoke

When a `once` timer fires, SchedulerService removes its schedule entry from the internal map **before** invoking the callback. The motivating consequence: a callback may re-register a schedule with the same id without conflict.

```typescript
scheduler.registerSchedule('reminder.foo', { kind: 'once', at: Date.now() + 1000 }, () => {
  // Safe: the previous entry was removed before we got here.
  scheduler.registerSchedule('reminder.foo', { kind: 'once', at: Date.now() + 5000 }, () => { /* ... */ })
})
```

If you need "fire once, then maybe fire again later" semantics this is the path. Note that the schedule id is *also* removed if the callback throws — `once` is always one-shot from SchedulerService's perspective.

### `interval`: re-arm safety check

After each tick, SchedulerService re-checks that the schedule entry is still in its map *before* re-arming the next interval. Consequence: a callback can synchronously call `scheduler.unregister(id)` and the loop will stop cleanly, without a final stray tick.

```typescript
scheduler.registerSchedule('healthcheck.foo', { kind: 'interval', ms: 30_000 }, async () => {
  if (await everythingIsTerminal()) {
    scheduler.unregister('healthcheck.foo')
    return // No further tick.
  }
  // ...
})
```

The check compares the exact interval entry, not only `map.has(id)`. Unregistering stops the old loop; re-registering the same id transfers ownership to the new entry, so the old callback cannot re-arm or overwrite it when it settles.

## SchedulerService internal ID conventions

JobManager owns these prefixes — third-party callers should avoid them to prevent collisions:

| Prefix | Owner | Purpose |
|---|---|---|
| `schedule:${scheduleId}` | JobManager | Repeatable schedule armed from `jobScheduleTable` |
| `job:${jobId}` | JobManager | One-shot timer for a `delayed` job's `scheduledAt` |
| `retry:${jobId}:${nextAttempt}` | JobManager | Retry backoff timer (attempt number prevents same-jobId collision) |

When a business module uses SchedulerService directly, pick a namespaced id (e.g. `myservice.cleanup`) to avoid collision with future JobManager prefixes.
