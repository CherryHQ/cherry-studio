---
description: Registry ownership, startup state, and bounded shutdown for app-owned external child processes
sources:
  - src/main/services/process/
  - src/main/utils/ProcessRegistry.ts
  - src/main/services/CodeBuddyWebUiService.ts
  - src/main/services/LocalAgentWebUiService.ts
  - src/main/services/OpenClawService.ts
  - src/main/services/OvmsManager.ts
  - src/main/services/HermesDashboardService.ts
  - src/main/services/deepSeekHarness/DeepSeekHarnessService.ts
---

# Process Manager

English | [中文](README.zh.md)

`ProcessManager` is a business service under `src/main/services/process/`, not part of core lifecycle infrastructure. It owns external child processes started directly by Cherry Studio, provides a registry of `ChildProcessHandle` instances, and acts as the lifecycle shutdown safety net for handles still active on app stop.

Local Web services share launch and stop handling. Each service defines readiness, rollback, diagnostics and external discovery.

## Ownership & ACL

- **`ProcessManager` (`src/main/services/process/ProcessManager.ts`)**: Business lifecycle service owning handle registration (`register`), pre-prepared environment launch (`spawn`), lookup (`get`), unregistration (`unregister`), and app-stop cleanup (`onStop`) for Cherry-launched external child processes.
- **`ProcessRegistry` (`src/main/utils/ProcessRegistry.ts`)**: Electron-free ownership registry enforcing unique IDs, identity-checked release (preventing retired handles from removing replacements), and admission closure on shutdown.
- **`ChildProcessHandle` (`src/main/services/process/ChildProcessHandle.ts`)**: Owns per-child state transitions (`Idle` → `Starting` → `Running` → `Stopping` → `Stopped`/`Crashed`), concurrent `start()`/`stop()` coalescing, per-handle callbacks, and single-deadline `killTimeoutMs` process-tree termination.
- [`LocalWebProcess`](../../../../src/main/services/process/LocalWebProcess.ts) serializes starts and stops per process ID, enforces readiness deadlines and cleans up failed launches. Agent presets run independently. Crashes never trigger automatic restarts.
- **Owning business services (`CodeBuddyWebUiService`, `LocalAgentWebUiService`, `OpenClawService`, `OvmsManager`, `HermesDashboardService`, `DeepSeekHarnessService`)**: Declare `@DependsOn(['ProcessManager'])` and own readiness probes, credential redaction, config rollback, and external-process discovery.

## Invariants

- `INV-PROCESS-MANAGER-01` — `ProcessManager` enforces unique registration IDs, rejects new registrations and starts once shutdown begins, and never lets a retired handle remove a replacement registered under the same ID. (Enforced by: `src/main/services/process/__tests__/ProcessManager.test.ts`)
- `INV-PROCESS-MANAGER-02` — `ChildProcessHandle` treats `Starting` as a real in-flight state: concurrent `start()` calls join the same transition without spawning duplicate children, and `stop()` during shell-environment resolution cancels launch before spawn. (Enforced by: `src/main/services/process/__tests__/ChildProcessHandle.test.ts`)
- `INV-PROCESS-MANAGER-03` — `ProcessManager.spawn()` preserves caller-prepared environments verbatim without re-merging shell variables and releases the handle on exit without waiting for inherited stdio streams to close. (Enforced by: `src/main/services/process/__tests__/ProcessManager.test.ts`)
- `INV-PROCESS-MANAGER-04` — Shutdown enforces the single `killTimeoutMs` total deadline across graceful and forced process-tree termination so one stuck child cannot exceed the lifecycle shutdown budget. (Enforced by: `src/main/services/process/__tests__/ChildProcessHandle.test.ts`, `src/main/utils/__tests__/processRunner.killProcessTree.test.ts`)
- `INV-PROCESS-MANAGER-05` — `TerminalService` retains replay bindings and mutation receipts solely for duplicate fencing without gating new admissions; live Hosts, pipes, and PTYs have no fixed numeric cap, only transient pending-admission backpressure. (Enforced by: `src/main/services/terminal/__tests__/TerminalService.native.test.ts`)

## Scope

Each host owns a separate [`ProcessRegistry`](../../../../src/main/utils/ProcessRegistry.ts) instance. It enforces unique IDs, releases only the matching entry, and closes admission before dispatching shutdown, with no Electron or container dependencies. The owner supplies the stop operation and decides what confirms cleanup.

```text
ProcessManager (lifecycle service)
  └── ProcessRegistry
        └── ChildProcessHandle
              └── Node.js ChildProcess created through crossPlatformSpawn()
```

Current production owners:

| Owner | Managed process | Owner-specific responsibility |
| --- | --- | --- |
| `CodeBuddyWebUiService` | Cherry-launched CodeBuddy Web UI | Discover external servers without taking ownership, authenticate and probe owned servers |
| `LocalAgentWebUiService` | One Web UI per agent preset | Per-agent credentials, pairing links and readiness checks |
| `OpenClawService` | OpenClaw gateway | Health polling, diagnostics, and fallback discovery for externally started gateways |
| `OvmsManager` | OVMS server | Windows-only availability checks and fallback discovery for externally started OVMS processes |
| `HermesDashboardService` | Hermes Dashboard | Health polling and `HERMES_HOME` projection |
| `DeepSeekHarnessService` | DeepSeek Harness Web UI | Readiness output parsing, credentials, and configuration rollback |

This module does not own processes controlled by another subsystem (e.g., MCP SDK stdio transports or Claude Agent SDK Claude Code processes).

## Public API

Import through the process barrel:

```ts
import { type ChildProcessHandle, type ProcessLogChunk, ProcessState } from '@main/services/process'
```

### Services with a prepared environment

CodeBuddy, local agent Web UIs, OpenClaw, Hermes Dashboard and DeepSeek Harness use `LocalWebProcess` to call `ProcessManager.spawn(id, command, args, options)`. Streams are available immediately. Pass the complete environment unchanged. Merging shell variables could restore removed credentials or proxy settings.

Stopping cancels queued starts, active starts and probes. Handles release on spawn failure or exit. Late events cannot affect replacements. External CodeBuddy and OpenClaw servers survive stop and shutdown. OpenClaw keeps its force-stop and port checks.

### Registration options

```ts
interface ChildProcessOptions {
  id: string
  command: string
  args?: string[]
  cwd?: string
  detached?: boolean
  env?: NodeJS.ProcessEnv
  forceOnWindows?: boolean
  killTimeoutMs?: number
  stdio?: StdioOptions
  skipOnStop?: boolean
}
```

- `id` is unique within `ProcessManager` until unregistered.
- `env` merges over the user's shell environment; `undefined` explicitly removes that variable.
- `detached` enables process-tree termination and calls `unref()` after spawn.
- `killTimeoutMs` is the total graceful-plus-forced termination budget (default 4 seconds to stay within the lifecycle ceiling).
- `skipOnStop` excludes a handle from application-shutdown sweep; the owning service must provide another reliable owner.

### Handle surface

`ChildProcessHandle` exposes:

```ts
readonly id: string
readonly state: ProcessState
readonly pid: number | undefined
readonly skipOnStop: boolean
start(): Promise<void>
stop(): Promise<void>
restart(): Promise<void>
onStarted?: (pid: number) => void
onExited?: (code: number | null, signal: NodeJS.Signals | null) => void
onError?: (error: Error) => void
onLog?: (chunk: ProcessLogChunk) => void
```

Each `ProcessLogChunk` carries one decoded stdout/stderr data event (partial line or multiple lines). Output may drain after exit until the next start; events from a previous launch cannot mutate the replacement process or feed its logs.

Callbacks belong to each handle — `ProcessManager` has no global process event hub. Registering `onError` makes the consumer responsible for logging error details so it can redact process-specific secrets.

## State Model

```text
Idle ── start ──> Starting ── spawn ──> Running ── stop ──> Stopping ── exit ──> Stopped
                       │                    │                                      │
                       └── error ───────────┴──────────────────────────────────> Crashed

Stopped / Crashed ── start ──> Starting
```

`Starting` is a real in-flight state:

- Concurrent `start()` calls join the same promise and cannot create two children.
- `start()` resolves only after `spawn` and rejects on startup `error`.
- `stop()` during shell-environment resolution cancels startup before spawn; once launch begins, it joins `start()` and then stops the spawned child.
- `unregister()` during startup joins the transition before deciding whether removal is safe.

An exit while stopping produces `Stopped`. A non-zero exit outside an intentional stop produces `Crashed`; a clean exit produces `Stopped`.

## Registration and Ownership

Register a handle before starting it, attach callbacks, and always stop + unregister on startup or readiness failure:

```ts
const pm = application.get('ProcessManager')
const handle = pm.register({ id: 'example-server', command, args: ['serve'], detached: !isWin })
handle.onLog = captureStartupDiagnostic
handle.onExited = handleUnexpectedExit
try {
  await handle.start()
  await waitForServiceReady()
} catch (error) {
  await handle.stop()
  await pm.unregister(handle.id)
  throw error
}
```

The registry is the ownership boundary:

1. `register()` rejects duplicate IDs.
2. Once `ProcessManager` begins stopping, it rejects new registrations and registered handles reject new starts.
3. The business service starts the handle and runs process-specific readiness checks.
4. Failed spawn, failed readiness, or normal stop must end with the inactive handle unregistered.
5. `unregister()` waits for a pending start, rejects removal if still active, and never removes a replacement with the same ID.
6. `ProcessManager.onStop()` stops every active registered handle not marked `skipOnStop`.

Do not leave a failed-readiness child registered, or a later retry will reject duplicate-ID registration. A service may unregister an unexpected terminal exit immediately or before its next registration attempt.

## Shutdown Contract

`stop()` is idempotent and joins an in-flight stop. For a running process it:

1. Enters `Stopping`.
2. Sends graceful termination and waits up to 75% of `killTimeoutMs`.
3. Sends forced termination if still alive.
4. Uses only the remaining time in the original total deadline to confirm exit.
5. Rejects if forced termination or exit remains unconfirmed at the deadline.

`stop()` settles on `exit`, with `close` as fallback, without waiting for inherited stdout/stderr held open by descendants (buffered output can still arrive until streams close). A startup error ends the launch; post-spawn errors retain ownership until exit or close, and a stop timeout leaves the handle retryable. The deadline covers both signal delivery (including Windows `taskkill`) and the exit wait.

On Windows and for detached children elsewhere, termination targets the process tree; prepared launches set `forceOnWindows` to skip the graceful wait for headless console trees. Non-detached Unix children receive `SIGTERM` then `SIGKILL`.

The manager logs a stop failure and continues stopping remaining handles so one stuck executable does not block cleanup of others.

## Service Integration

Lifecycle services owning a managed process declare `@DependsOn(['ProcessManager'])` in the same phase, stop/unregister any existing handle before registering a new one, and clean up on stop:

```ts
@Injectable('ExampleService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['ProcessManager'])
export class ExampleService extends BaseService {
  private handle: ChildProcessHandle | null = null

  async startServer(): Promise<void> {
    const pm = application.get('ProcessManager')
    const existing = pm.get('example-server')
    if (existing) { await existing.stop(); await pm.unregister(existing.id) }
    this.handle = pm.register({ id: 'example-server', command: executablePath })
    await this.handle.start()
  }

  async stopServer(): Promise<void> {
    const handle = this.handle
    if (!handle) return
    await handle.stop()
    await application.get('ProcessManager').unregister(handle.id)
    if (this.handle === handle) this.handle = null
  }
}
```

Local Web services can repeat protocol checks with `pollWebPage` or read complete URLs from stdout with `readWebUrl`.

## Utility Processes

[Utility Process Manager](../utility-process/README.md) owns Electron utility processes (typed requests and ready handshake); external child processes use `ProcessManager`.

## Deprecated & Anti-patterns

- **Tracking Electron utility processes or SDK-owned children in `ProcessManager`**: Use [Utility Process Manager](../utility-process/README.md) for Electron utility processes, and leave MCP SDK stdio transports or Claude Agent SDK processes to their owning subsystems.
- **Leaving failed-readiness handles registered or adding a global process event hub**: Always `stop()` and `unregister()` after spawn or readiness failure so retries do not hit duplicate-ID errors; keep callbacks scoped per handle so consumers can redact secrets.
- **Re-merging shell variables on `ProcessManager.spawn()`**: Never overlay user shell env onto caller-prepared environments passed to `spawn()`, which would restore stripped credentials or proxy settings.
- **Blocking stop on inherited stdio or using `skipOnStop` without another owner**: `stop()` settles on `exit` (with `close` fallback) within one `killTimeoutMs` deadline; never wait on descendant-held pipes or set `skipOnStop` without a reliable shutdown owner.

## Checklist

- Use a stable, unique registration ID.
- Attach startup callbacks before calling `start()`.
- Await `start()` before reporting the process as running.
- Stop and unregister after failed readiness, normal stop, or terminal exit.
- Reserve discovery by port or process name for externally started processes.
- Keep the total kill deadline within the owning lifecycle service's shutdown budget.
- Add focused handle, manager, and owning-service tests for lifecycle changes.
