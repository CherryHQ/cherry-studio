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

`ProcessManager` is a business service under `src/main/services/process/`, not part of the core lifecycle infrastructure. It owns external child processes started directly by Cherry Studio, provides a registry of `ChildProcessHandle` instances, and participates in the lifecycle system as the shutdown safety net for handles that remain active when the application stops.

Readiness probes, configuration rollback, diagnostics, and discovery of externally started processes stay in the business service. Those behaviors differ by executable and are not part of the generic process lifecycle.

## Scope

Each host owns a separate instance of [`ProcessRegistry`](../../../../src/main/utils/ProcessRegistry.ts). The registry enforces unique IDs, releases only the matching entry, and closes admission before dispatching shutdown. It has no Electron or application-container dependencies. The owner supplies the stop operation and decides what confirms cleanup.

Main uses the following layers:

```text
ProcessManager (lifecycle service)
  └── ProcessRegistry
        └── ChildProcessHandle
              └── Node.js ChildProcess created through crossPlatformSpawn()
```

Current production owners are:

| Owner | Managed process | Owner-specific responsibility |
| --- | --- | --- |
| `CodeBuddyWebUiService` | Cherry-launched CodeBuddy Web UI | Discover external servers without taking ownership, authenticate and probe owned servers |
| `LocalAgentWebUiService` | One Web UI per agent preset | Per-agent credentials, pairing links and readiness checks |
| `OpenClawService` | OpenClaw gateway | Health polling, diagnostics, and fallback discovery for externally started gateways |
| `OvmsManager` | OVMS server | Windows-only availability checks and fallback discovery for externally started OVMS processes |
| `HermesDashboardService` | Hermes Dashboard | Health polling and `HERMES_HOME` projection |
| `DeepSeekHarnessService` | DeepSeek Harness Web UI | Readiness output parsing, credentials, and configuration rollback |

The module does not own processes whose lifecycle is already controlled by another subsystem. For example, MCP SDK transports own their stdio children, and the Claude Agent SDK owns Claude Code spawning and cancellation.

## Public API

Consumers import through the process barrel:

```ts
import { type ChildProcessHandle, type ProcessLogChunk, ProcessState } from '@main/services/process'
```

### Services with a prepared environment

CodeBuddy Web UI, local agent Web UIs, OpenClaw, Hermes Dashboard and DeepSeek Harness use `ProcessManager.spawn(id, command, args, options)`.
It registers the child and returns its Node.js streams immediately so the owner can observe readiness and drain diagnostics.
The supplied environment is complete. Merging the shell environment again would restore credentials or proxy settings the owner removed.
The manager releases the registration on startup failure or exit. OpenClaw retains its gateway-specific force-stop and port checks.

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

- `id` is unique within `ProcessManager` until the handle is unregistered.
- `env` is merged over the user's shell environment. An `undefined` value explicitly removes that variable from the spawned environment.
- `detached` enables process-tree termination and calls `unref()` after spawn.
- `killTimeoutMs` is the total graceful-plus-forced termination budget. The default is 4 seconds so shutdown remains inside the lifecycle service ceiling.
- `skipOnStop` excludes a handle from the manager's application-shutdown sweep. The owning service must provide another reliable owner before using it.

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

Each `ProcessLogChunk` carries one decoded stdout or stderr data event. It may contain part of a line or several lines. Output can drain after exit until the next start. Events from a previous launch cannot change the replacement process or feed its logs.

Callbacks belong to the individual handle. `ProcessManager` does not publish a global process event hub. Registering
`onError` also makes that consumer responsible for logging any error detail, so it can redact process-specific secrets.

## State Model

```text
Idle ── start ──> Starting ── spawn ──> Running ── stop ──> Stopping ── exit ──> Stopped
                       │                    │                                      │
                       └── error ───────────┴──────────────────────────────────> Crashed

Stopped / Crashed ── start ──> Starting
```

`Starting` is a real in-flight state, not a log-only transition:

- Concurrent `start()` calls join the same promise and cannot create two children.
- `start()` resolves only after the child emits `spawn` and rejects on startup `error`.
- `stop()` called while shell-environment resolution is pending cancels startup before spawn. If launch has already begun, it joins the start transition and then stops the spawned child.
- `unregister()` called during startup joins the transition before deciding whether removal is safe.

An exit while stopping produces `Stopped`. A non-zero exit outside an intentional stop produces `Crashed`; a clean exit produces `Stopped`.

## Registration and Ownership

Register a handle before starting it:

```ts
const pm = application.get('ProcessManager')
const handle = pm.register({
  id: 'example-server',
  command: executablePath,
  args: ['serve'],
  cwd: workingDirectory,
  detached: !isWin,
  stdio: ['ignore', 'pipe', 'pipe']
})

handle.onLog = (chunk) => captureStartupDiagnostic(chunk)
handle.onExited = (code, signal) => handleUnexpectedExit(code, signal)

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
3. The business service starts the handle and performs process-specific readiness checks.
4. A failed spawn, failed readiness check, or normal service stop must end with the inactive handle unregistered.
5. `unregister()` waits for a pending start. It rejects removal if the handle is still active and never removes a replacement with the same ID.
6. `ProcessManager.onStop()` stops every active registered handle that is not marked `skipOnStop`.

Do not leave a failed-readiness child registered. A later retry would correctly fail duplicate-ID registration even if the old child remained alive. A service may unregister an unexpected terminal exit immediately or clean up the terminal handle before its next registration attempt.

## Shutdown Contract

`stop()` is idempotent and joins an in-flight stop. For a running process it:

1. Enters `Stopping`.
2. Sends graceful termination and waits for 75% of `killTimeoutMs`.
3. Sends forced termination if necessary.
4. Uses only the remaining time in the original total deadline to confirm exit.
5. Rejects if forced termination or exit remains unconfirmed at the deadline.

The stop promise settles after the child emits `exit`, with `close` retained as a fallback. Lifecycle completion does not wait for inherited stdout or stderr held open by a descendant; buffered output can still arrive until those streams close. A startup error ends the launch. After spawn, an error reports a failed operation and the handle retains ownership until exit or close. A stop timeout leaves the handle available for retry. The deadline covers both signal delivery (including Windows `taskkill`) and the exit wait.

On Windows, and for detached children on other platforms, termination targets the process tree. Prepared launches set `forceOnWindows` to skip the graceful wait for headless console trees. Non-detached Unix children receive `SIGTERM` followed by `SIGKILL`.

The manager logs a stop failure and continues stopping the remaining handles so one stuck executable does not prevent cleanup attempts for the others.

## Service Integration

A lifecycle service that owns a managed process should declare the same-phase dependency and retain the returned handle when it needs status or callbacks:

```ts
@Injectable('ExampleService')
@ServicePhase(Phase.WhenReady)
@DependsOn(['ProcessManager'])
export class ExampleService extends BaseService {
  private handle: ChildProcessHandle | null = null

  async startServer(): Promise<void> {
    const pm = application.get('ProcessManager')
    const existing = pm.get('example-server')
    if (existing) {
      await existing.stop()
      await pm.unregister(existing.id)
    }

    const handle = pm.register({ id: 'example-server', command: executablePath })
    this.handle = handle
    await handle.start()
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

Use the manager only for the generic spawn and shutdown contract. Keep protocol readiness, output interpretation, retries, and external-process fallback in the owning service.

## Utility Processes

[Utility Process Manager](../utility-process/README.md) owns Electron utility processes, including their typed requests and ready handshake. External child processes use `ProcessManager`.

## Checklist

- Use a stable, unique registration ID.
- Attach startup callbacks before calling `start()`.
- Await `start()` before reporting the process as running.
- Stop and unregister after failed readiness, normal stop, or terminal exit.
- Reserve discovery by port or process name for externally started processes.
- Keep the total kill deadline within the owning lifecycle service's shutdown budget.
- Add focused handle, manager, and owning-service tests for lifecycle changes.
