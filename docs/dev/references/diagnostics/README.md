---
description: Opt-in main-process performance instrumentation gated by CS_DIAGNOSTICS, with signals and CPU profile capture
sources:
  - src/main/core/diagnostics.ts
---

# Performance Diagnostics

English | [中文](README.zh.md)

Opt-in performance instrumentation for the main process, gated by the `CS_DIAGNOSTICS` env var. Default off → zero overhead in a normal run.

The facility lives in [`src/main/core/diagnostics.ts`](../../../../src/main/core/diagnostics.ts); individual probes live next to the code they measure and check the same `DIAGNOSTICS_ENABLED` flag.

## Ownership & ACL

- **Diagnostics core (`src/main/core/diagnostics.ts`)**: Owns `DIAGNOSTICS_ENABLED` (`!!process.env.CS_DIAGNOSTICS`), centralized `SLOW_THRESHOLD_MS` (`dbQuery`, `ipcHandler`, `dataApiRequest`), `CpuProfiler`, `EventLoopLagSampler`, and `formatPhaseProfile`.
- **Co-located probes**: Subsystem owners (`BaseService`, `LifecycleManager`, `DbService`, `IpcApiService`, `WindowManager`, `ApiServer`, `LoggerService`) host their own `DIAGNOSTICS_ENABLED`-gated probes and emit `[Diagnostics/...]` entries under `application.getPath('app.logs')` (`app.<date>.log` and `boot-whenReady.cpuprofile`).
- **Zero-overhead ACL**: Diagnostics is strictly opt-in from the main-process environment; disabled runs execute zero sampling or slow-event work, and probes never alter production behavior or expose dev-only handler timings in production responses.

## Invariants

- `INV-DIAGNOSTICS-01` — Main-process performance instrumentation is strictly opt-in behind `DIAGNOSTICS_ENABLED` (`CS_DIAGNOSTICS`); when unset, normal runs incur zero diagnostic overhead and emit no profiler or slow-event output. (Enforced by: `src/main/core/diagnostics.ts#DIAGNOSTICS_ENABLED`, `src/main/data/api/core/__tests__/ApiServer.test.ts`)
- `INV-DIAGNOSTICS-02` — All slow-event thresholds are centralized in `SLOW_THRESHOLD_MS` (`dbQuery`, `ipcHandler`, `dataApiRequest`), and DataApi diagnostics record only monotonic request duration without leaking dev-only handler timings in production. (Enforced by: `src/main/core/diagnostics.ts#SLOW_THRESHOLD_MS`, `src/main/data/api/core/__tests__/ApiServer.test.ts`)
- `INV-DIAGNOSTICS-03` — `CpuProfiler` samples at 1000µs and always disconnects its V8 inspector session in a `finally` block, while `EventLoopLagSampler` unrefs its timer so instrumentation never keeps the process alive. (Enforced by: `src/main/core/diagnostics.ts#CpuProfiler`, `src/main/core/diagnostics.ts#EventLoopLagSampler`)

## Deprecated & Anti-patterns

- **No unguarded probes or inline slow thresholds**: Gate every probe with `if (DIAGNOSTICS_ENABLED)` and add new slow-event limits to `SLOW_THRESHOLD_MS` instead of hardcoding milliseconds.
- **No lowering `CpuProfiler` sampling below 1000µs**: 100µs oversamples ~10x and adds ~135ms of inspector overhead that skews `whenReady` startup attribution.
- **No attributing parallel-layer CPU cost from `_doInit` wall-clock numbers**: `Promise.allSettled` layers mix sibling synchronous work into awaited spans; use `boot-whenReady.cpuprofile` self-time instead.
- **No assuming bare `ipcMain` handlers or drizzle's `logger` provide slow-event timings**: Bare `ipcMain.handle/on` bypasses `[Diagnostics/ipc]`, and slow-query instrumentation wraps `better-sqlite3` (`prepare`/`exec`) because drizzle's `logger` has no timing.

## Enable

Diagnostics is controlled entirely by the `CS_DIAGNOSTICS` env var reaching the **main process**; all signals turn on together. The packaged build is not special — the same production binary runs with extra instrumentation when the flag is present.

### Dev

```bash
CS_DIAGNOSTICS=1 pnpm dev
```

### Packaged build (non-dev)

Double-clicking from Finder / Dock / Start Menu does **not** pass shell env vars, so diagnostics stays off. Launch the app binary **from a terminal** so the variable reaches the main process:

```bash
# macOS
CS_DIAGNOSTICS=1 "/Applications/Cherry Studio.app/Contents/MacOS/Cherry Studio"

# Windows (PowerShell) — adjust the path to your install location
$env:CS_DIAGNOSTICS=1; & "$env:LOCALAPPDATA\Programs\Cherry Studio\Cherry Studio.exe"

# Linux (AppImage; or the installed binary, whose path varies by distro)
CS_DIAGNOSTICS=1 "./Cherry Studio-<version>-<arch>.AppImage"
```

### Output

Both dev and packaged runs write to the **app logs directory** exposed as `application.getPath('app.logs')`. With `CS_DEV_PROFILE_ROOT`, unpackaged runs use `{profileRoot}/logs`; otherwise development diverts the platform location with the same suffix as `userData` (`Dev` by default, replaced by `CS_DEV_USER_DATA_SUFFIX`). For example, macOS packaged runs use `~/Library/Logs/CherryStudio/` and default development runs use `~/Library/Logs/CherryStudioDev/`. Signals stream into `app.<date>.log`, and the CPU profile lands beside it as `boot-whenReady.cpuprofile`.

## Signals

| Signal | Log tag | Where | What it tells you |
|--------|---------|-------|-------------------|
| Per-service init timing | `[Diagnostics/_doInit]` | `BaseService._doInit` | `onInit` vs `onReady` duration per service. Wall-clock — in a parallel layer it absorbs sibling sync work (see Caveats). |
| Phase service spans | `[Diagnostics]` | `LifecycleManager.startPhase` | Each service's start/end offset from the phase epoch. A whole layer ending at the same instant ⇒ one service holds the thread. |
| Event-loop lag | `[Diagnostics]` | `LifecycleManager.startPhase` | `totalLag` high ⇒ loop blocked by sync work; near-zero over a long span ⇒ IO/macrotask bound. `fires=0` ⇒ pure microtask cascade (timer never ran). |
| whenReady CPU profile | `[Diagnostics] CPU profile written to …` | `LifecycleManager.startPhase` | V8 sampling profile of the whenReady phase. Self-time by function — the only reliable attribution when startup is one microtask chain. |
| Slow DB queries | `[Diagnostics/slow-query]` | `DbService.installSlowQueryProbe` | Any query >15ms: duration, row count, SQL, caller stack. Covers single statements, multi-statement `exec` blocks, and transaction interiors. |
| Slow IpcApi requests | `[Diagnostics/ipc-api]` | `IpcApiService.handleRequest` | Any IpcApi request >50ms: total dispatch duration + typed route. |
| Slow legacy IPC handlers | `[Diagnostics/ipc]` | `BaseService.ipcHandle` | Any handler registered through the legacy BaseService helper that exceeds 50ms. Bare `ipcMain.handle/on` registrations are not covered. |
| Window creation | `[Diagnostics/window]` | `WindowManager.createWindow` | Per window: synchronous construction cost, then `ready-to-show` paint latency from the same start. |
| Slow DataApi requests | `[Diagnostics/dataapi]` | `ApiServer.handleRequest` | Any DataApi request >50ms: duration + `method path`. Duration is measured monotonically (`performance.now()`) and only computed when enabled. |
| Verbose logging | — | `LoggerService` (main + renderer) | The flag makes the logger behave exactly as in dev: file level drops to `silly`, console output turns on, and the `CSLOGGER_*` filters become active in the packaged build. See [Logging](../logging/usage-and-error-reporting.md#filtering-logs-with-environment-variables). |

The `slow-*` thresholds are defined in one place — `SLOW_THRESHOLD_MS` in `src/main/core/diagnostics.ts`.

## Reading the CPU profile

Written to `boot-whenReady.cpuprofile` in the app logs directory (next to `app.<date>.log`; `application.getPath('app.logs')`). Open in Chrome DevTools (Performance → Load profile) or VS Code's built-in `.cpuprofile` viewer. Sort by **self time** for true CPU attribution.

Sampling interval is 1000µs (V8 default). Do not lower it — 100µs oversamples ~10x and adds ~135ms of inspector overhead that only taxes the profiled whenReady phase, drowning out sub-100ms deltas.

## Caveats

- **Per-service `_doInit` timing is contaminated in parallel layers.** Services in one layer run via `Promise.allSettled`; `await this.onReady()` yields a microtask during which a sibling's synchronous body runs to completion and is billed to whichever service is being measured. Trust the CPU profile's self-time for real attribution, not the per-service numbers.
- **The slow-query probe wraps better-sqlite3, not drizzle.** drizzle's own `logger` option logs every statement (including transaction interiors) but carries no timing, so it cannot flag *slow* queries. The probe instead wraps the better-sqlite3 connection's `prepare` and `exec` — every path drizzle issues queries through.

## Adding a new diagnostic

1. Import the flag where the code lives: `import { DIAGNOSTICS_ENABLED } from '@main/core/diagnostics'`.
2. Guard the probe: `if (DIAGNOSTICS_ENABLED) { … }` — the disabled path must stay zero-cost. For a slow-event probe, add a threshold to `SLOW_THRESHOLD_MS` instead of hardcoding ms.
3. Tag logs `[Diagnostics/<name>]` so they grep together.
4. Add a row to the Signals table above.
