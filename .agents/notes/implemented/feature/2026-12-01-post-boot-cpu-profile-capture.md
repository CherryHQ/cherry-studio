# Agent Note: Post-bootstrap CPU profile capture

Status: implemented

English | [中文](2026-12-01-post-boot-cpu-profile-capture.zh.md)

## Problem

Issue #26120 reports a sustained single-core main-process spin — roughly 17 minutes — while booting with an
interrupted agent/assistant backlog. The report ships without a main-process CPU profile, so the hot stack is unknown
and no fix can be justified by evidence.

Main-process profiling exists, but only for the startup sequence: `LifecycleManager` profiles the window that ends at
`whenReady` and writes `boot-whenReady.cpuprofile`. A stall that starts after the window is shown, or that outlives the
`allReady` notification, therefore leaves no attribution at all — the reporter can observe the spin and still not say
which function burns the CPU.

## Decision

- `startPostBootDiagnostics(filePath)` in `src/main/core/diagnostics.ts` starts the existing `CpuProfiler` once, in
  `Application.bootstrap()` immediately before `lifecycleManager.allReady()`, and writes
  `post-boot.cpuprofile` next to `boot-whenReady.cpuprofile` under `app.logs`.
- The capture is bounded to a single 300,000 ms window per launch and stops at the earlier of window expiry or orderly
  shutdown. Repeated or concurrent stops join one write-and-disconnect; the owned timer is cleared either way.
- It is gated by the existing `DIAGNOSTICS_ENABLED` (`CS_DIAGNOSTICS`) flag. When diagnostics are disabled the code
  is a no-op before path resolution, inspector construction, and timer creation.
- The 1,000 µs sampling interval is retained, and `boot-whenReady.cpuprofile` is unchanged.
- Capture start, write, and failure are logged as `[Diagnostics/post-boot]`. A diagnostic failure is logged and never
  suppresses `allReady()` or service teardown; an inspector session acquired by a failed start is released.

300,000 ms is a scheduled observation budget, not a preemptive deadline: a timer cannot interrupt a synchronously
blocked main thread. A freeze that outlasts the window still ends with whatever samples V8 buffered when the stop runs,
and the docs say so rather than promising that the profile always lands during a freeze.

## Alternatives considered

- **A permanent CPU watchdog or sustained-CPU detector.** Needs a threshold nobody has measured, and adds standing
  overhead to every launch instead of an opt-in window.
- **Per-job start/end instrumentation.** Names the suspect before the profile has said anything; the profile is cheaper
  and does not pre-commit to the backlog hypothesis.
- **Raising the sampling rate to 100 µs.** The earlier boot-phase work measured ~10x inspector overhead (≈135 ms) at
  that rate, which drowned out the sub-100 ms deltas it was meant to expose.
- **Instrumenting only when a backlog is detected.** Requires exactly the detection heuristic the issue is questioning.
- **Extending the existing `boot-whenReady` window to cover `allReady()`.** Merges two phases into one file, so a
  reviewer cannot tell whether a sample belongs to boot or to the backlog replay.

## Consequences

- Diagnostics-enabled launches keep one inspector session open for up to five minutes after ready. The cost is the V8
  sampler (low single-digit percent), not a polling loop, and it disappears when the flag is off.
- `post-boot.cpuprofile` can be several megabytes; it lives under `app.logs` with the other diagnostic artifacts.
- A stall that begins later than five minutes after ready is out of the window.
- Nothing here attributes or fixes the reported spin, and no retry limit, purge timeout, or `recovery=skip` escape
  hatch is introduced. Issue #26120 stays open until a profile names the hot stack.

## Verification

- Regression — `node node_modules/vitest/vitest.mjs run --project main src/main/core/__tests__/diagnostics.test.ts src/main/core/application/__tests__/Application.diagnostics.test.ts`: disabled bootstrap acquires no inspector session, resolves no path, creates no timer and writes no file; enabled bootstrap keeps the capture active at 299,999 ms and writes once at 300,000 ms; an early shutdown writes once and clears the timer; inspector start failure and profile write failure are logged without blocking `allReady()` or teardown.
- Regression — the same run includes a real `node:inspector` exercise: a `postBootSentinelWorkload` scheduled from `onAllReady()` is absent from `boot-whenReady.cpuprofile` and present in `post-boot.cpuprofile`.
- Regression — `pnpm typecheck:node`, `pnpm exec oxlint --deny-warnings`, and scoped `pnpm exec eslint` on the changed files pass.
- Regression — not covered: a packaged Electron launch with `CS_DIAGNOSTICS=1` and the reporter's Linux/Wayland backlog scenario were not executed; both are left to the reporter's next capture.
