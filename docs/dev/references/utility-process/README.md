---
description: Utility Process domain contract — ownership, error/cancellation model, compiled invariants, anti-patterns, and navigation
sources:
  - src/main/core/utilityProcess
  - src/main/core/paths/pathRegistry.ts
  - electron.vite.entries.config.ts
---

# Utility Process Reference

English | [中文](README.zh.md)

`src/main/core/utilityProcess/` isolates trusted but crash-prone work (native model runtimes, native libraries, heavy workers) in an Electron utility process instead of the main process. It is a **crash and native-library isolation boundary, not an OS security sandbox** — the child is a full Node context and must never run untrusted code.

## Ownership & ACL

- **Host manager (`@ref src/main/core/utilityProcess/UtilityProcessManager.ts#UtilityProcessManager`)**: `Phase.WhenReady` lifecycle service owning definition registration, lazy cached clients (`client()`), independently owned instances (`createInstance()`), spawning, wire protocol, request/stream correlation, cancellation, circuit breaker, maintenance gates (`withStopped`), and parallel shutdown.
- **Definition & child runtime (`@ref src/main/core/utilityProcess/defineUtilityProcess.ts#defineUtilityProcess`, `@ref src/main/core/utilityProcess/runtime/serveUtilityProcess.ts#serveUtilityProcess`)**: Consumers define frozen contracts and standalone entry files under `utilityEntries/`, registered in `electron.vite.entries.config.ts` (`pnpm build:utility-process`), and own handler logic, resource keys, and recovery UX.
- **Build & import boundary**: Direct imports are restricted by Oxlint `import-boundaries/no-restricted-paths` and transitive imports by `scripts/utilityProcessEntryGuard.ts`; child bundles cannot import `@application`, `@logger`, `@data/*`, `ipc`, or `host/**`.
- **Network & paths**: Entry bundles resolve read-only from `app.utility_process` (`out/utility-process/<entry>.js`); child network requests use `electron.net.fetch()` to inherit app proxy settings.

## Domain model

Cancellation policies and infrastructure error codes are closed compile-time unions (`@ref src/main/core/utilityProcess/types.ts#UtilityProcessCancellation`, `@ref src/main/core/utilityProcess/UtilityProcessError.ts#UtilityProcessErrorCode`):

```ts type-equiv from="src/main/core/utilityProcess/types.ts#UtilityProcessCancellation"
type ProcessCancellationMode = 'terminate' | 'cooperative'
```

```ts type-equiv from="src/main/core/utilityProcess/UtilityProcessError.ts#UtilityProcessErrorCode"
type ProcessErrorCode =
  | 'PROCESS_START_FAILED'
  | 'PROCESS_EXITED'
  | 'PROCESS_PROTOCOL_ERROR'
  | 'PROCESS_REMOTE_ERROR'
  | 'PROCESS_SERIALIZATION_FAILED'
  | 'PROCESS_BLOCKED'
  | 'PROCESS_CIRCUIT_OPEN'
  | 'PROCESS_STOP_FAILED'
```

- **Lazy single-generation execution**: Neither `client()` nor `createInstance()` spawns until the first `request()` or `openStream()`. `client()` caches one host per registered definition; `createInstance()` owns an independent host with optional `createInitData` override and `restart: 'never'`.
- **Bounded bidirectional streams**: `openStream()` exchanges flat scalar `metadata` + optional `Uint8Array` views under explicit per-direction byte, frame, and pending-write limits with a single output iterator.
- **Hermetic environment**: Children inherit only `NODE_ENV`, `PATH`, locale/TZ, Cherry temp dirs, and required OS loader variables — never `HOME`, proxy variables, tokens, or `NODE_OPTIONS`.

## Invariants

- `INV-UTILITY-PROCESS-01` — Utility processes provide crash and native-library isolation for trusted same-build code (never an OS security sandbox); definitions are frozen and validated before registration, and `client()` rejects unregistered definitions. (Enforced by: `src/main/core/utilityProcess/__tests__/defineUtilityProcess.test.ts`, `src/main/core/utilityProcess/__tests__/UtilityProcessManager.test.ts`)
- `INV-UTILITY-PROCESS-02` — Child processes spawn with a hermetic baseline environment (`PATH`, locale, `TZ`, `NODE_ENV`, Cherry temp dir, and OS loader essentials); `HOME`, proxy variables, tokens, and `NODE_OPTIONS` are never inherited, and `createEnv()` may only add non-reserved keys. (Enforced by: `src/main/core/utilityProcess/__tests__/environment.test.ts`)
- `INV-UTILITY-PROCESS-03` — Core restarts processes, never in-flight work: requests never auto-retry or replay, three consecutive infrastructure failures open the circuit breaker (`PROCESS_CIRCUIT_OPEN`) until explicit `stop({ resetFailures: true })`, and `restart: 'never'` instances permit at most one generation. (Enforced by: `src/main/core/utilityProcess/__tests__/ProcessHost.breaker.test.ts`, `src/main/core/utilityProcess/__tests__/UtilityProcessManager.test.ts`)
- `INV-UTILITY-PROCESS-04` — Cancellation rethrows the caller's `signal.reason` rather than `UtilityProcessError`; `terminate` mode waits for confirmed process exit before releasing the queue, and queued requests cancelled before dispatch never kill another request's process. (Enforced by: `src/main/core/utilityProcess/__tests__/ProcessHost.cancellation.test.ts`)
- `INV-UTILITY-PROCESS-05` — Maintenance operations (`withStopped`) serialize per definition and execute only after confirmed child exit while failing concurrent requests with `PROCESS_BLOCKED`; parallel host shutdown enforces a single shared stop budget. (Enforced by: `src/main/core/utilityProcess/__tests__/ProcessHost.stop.test.ts`)
- `INV-UTILITY-PROCESS-06` — Bounded streams enforce per-direction byte, frame, and pending-write capacity with a single output iterator, and `closed` resolves only after handler close acknowledgement or confirmed process exit. (Enforced by: `src/main/core/utilityProcess/__tests__/ProcessHost.stream.test.ts`, `src/main/core/utilityProcess/__tests__/utilityProcessStream.test.ts`)

## Deprecated & Anti-patterns

- **Never run untrusted code in V1**: A utility process is a full Node process with no capability sandbox.
- **No handler logic inside entry files**: Keep `utilityEntries/*.ts` to the `serveUtilityProcess()` bootstrap call so handlers stay unit-testable in sibling modules without `process.parentPort`.
- **No heavy work in `initialize` or automatic breaker resets**: Cold-start `initialize` shares a 10 s handshake budget; breaker resets belong only after user-visible remediation, never in a tight retry loop.
- **No main-process imports or `undici` bypass in child bundles**: Never import `@application`/`@logger`/`@data/*` into child entries; use `electron.net.fetch()` for proxy-aware HTTP.

## Documentation map

| Document | Scope |
| --- | --- |
| [Consumer Guide](./consumer-guide.md) | Declaring definitions, writing entries, `createInstance`, recovery contract, `withStopped`, bounded streams, env/network, and lint boundary |
| [Protocol & State Machine](./utility-process-protocol.md) | Wire frames, handshake, generations, cancellation, circuit breaker, bounded streams, and stop budget |
| [Testing](./utility-process-testing.md) | Three verification layers and real-Electron smoke harness |
| [Future Work](./utility-process-future.md) | Deferred V1 scope and planned evolution order |
| [Architecture Reference](../architecture/utility-process.md) | Design rationale, ownership boundaries, and experiment evidence |
| [ProcessManager Reference](../process-manager/README.md) | Tracking externally spawned child processes vs. Electron utility processes |
