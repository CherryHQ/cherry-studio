# Agent Note: Sandbox and SandboxService foundation for long-lived third-party plugins

Status: implemented

English | [中文](2026-12-02-sandbox-plugin-host-foundation.zh.md)

## Problem

`@cherrystudio/sandbox` and `SandboxService` were built for short-lived diagnostic runs and could not host long-lived third-party Cherry Studio plugins across macOS, Windows, and Linux. Five structural gaps blocked plugin hosting:

1. `packages/sandbox/src/backends/mxc/lease.ts` counted `child.standardOutput` bytes toward the cumulative 1 MiB `outputBytes` cap even when `channel === 'stdio'`, terminating any long-lived RPC plugin once total RPC traffic crossed 1 MiB.
2. `packages/sandbox/src/rpc/peer.ts` implemented a demo subset with fixed 5-second request and handler timeouts, a 32 KiB outbound parameter limit, no inbound pre-buffer frame/header caps, no notifications or backpressured streaming, no `sandbox.hello`/`sandbox.ready` readiness handshake, no graceful `sandbox.shutdown` path honoring `stopGraceMs`, and unstructured `Error` throws without dispatch `outcome` tracking for replay safety.
3. Manifest-declared plugin network access lacked a cross-platform architecture. `packages/sandbox/src/backends/mxc/proxy.ts` rejected Clash/Surge fake-IP DNS answers (`198.18.0.0/15`) via `ipaddr.js` `range() !== 'unicast'`, did not chain to Cherry's configured upstream proxy, and could not safely run on Windows (`identitylessLoopbackProxy` requires broad `hostLoopback: 'allow'`) or desktop Linux (Bubblewrap proxy enforcement requires `slirp4netns`, `unshare`, `nsenter`, `ip`, and `iptables`).
4. `src/main/services/SandboxService.ts` declared `@DependsOn(['WindowManager'])` and coupled its API to diagnostic windows (`withRun`, `senderId`, and a 4-window cap). Headless consumers such as `PluginHostService`, `AgentSessionRuntimeService`, and `AiService` could not depend on `SandboxService` without pulling `WindowManager` into their startup and shutdown graph.
5. Production limits and idle-eviction budgets lacked real measurements of `ELECTRON_RUN_AS_NODE=1` cold-start latency, idle RSS, streaming RPC throughput, and graceful shutdown through `SandboxManager`.

## Decision

`@cherrystudio/sandbox` is upgraded for long-lived plugin hosting and `SandboxService` is split into a headless runtime owner plus a window-bound diagnostics service.

### 1. Decouple stdio RPC transport from `outputBytes`

In `packages/sandbox/src/backends/mxc/lease.ts` and `packages/sandbox/src/host/ByteQueue.ts`:

- When `channel === 'stdio'`, `child.standardOutput` is excluded from `outputBytes`. Stream `pause()`/`resume()` backpressure applies on `child.standardOutput`, and stdout/stdin queue limits are sized from `Math.max(ioBufferBytes, rpcLimits.maxBufferedBytes)`.
- `child.standardError` counts against `outputBytes` only when `spec.limits.outputBytes` is explicitly set; omitting `outputBytes` in `stdio` mode lets long-lived plugins log without hitting a 1 MiB kill switch while `ioBufferBytes` bounds unread stderr memory.
- `channel === 'none'` keeps its original semantics (both stdout and stderr count toward `outputBytes ?? 1048576`).

### 2. Plugin-host grade `RpcPeer`, bounded framing, and lifecycle handshake

In `packages/sandbox/src/rpc/RpcError.ts`, `packages/sandbox/src/rpc/framing.ts`, `packages/sandbox/src/rpc/peer.ts`, `packages/sandbox/src/host/instance.ts`, and `packages/sandbox/src/host/SandboxManager.ts`:

- `BoundedMessageReader` and `BoundedMessageWriter` wrap `vscode-jsonrpc` to enforce configurable `RpcLimits` (`maxFrameBytes`, `maxHeaderBytes`, `maxBufferedBytes`, `frameTimeoutMs`, `maxActiveRequests`, `maxActiveHandlers`, `maxNotificationsPerSecond`, `defaultRequestTimeoutMs`, `defaultHandlerTimeoutMs`). Defaults are 4 MiB frame, 4 KiB header, 8 MiB buffer, 64 active requests/handlers, 1000 notifications/s, 30s request/handler timeout, and 10s non-resetting frame timeout.
- Headers are validated before body buffering (`Content-Length` once, strict decimal, `<= maxFrameBytes`, optional UTF-8 JSON `Content-Type`, no unknown headers), JSON-RPC batch arrays are rejected, and outbound write headroom is reserved for control frames (`$/cancelRequest`, `sandbox.shutdown`, `$/stream.cancel`, responses).
- Structured `RpcError` and `isRpcError` expose `source: 'local' | 'remote'`, typed `code`, and `outcome: 'not-dispatched' | 'unknown' | 'response-received'`. `BoundedMessageWriter` cancels queued unsent requests before `output.write` so `'not-dispatched'` guarantees zero wire bytes, and `BoundedMessageReader` tracks genuine wire error IDs so local disconnects never masquerade as remote responses.
- `notify`/`on` deliver authorized notifications (`kind: 'notification'`) with a sliding 1-second flood limit and isolated listener errors. `requestStream`/`handleStream` implement bidirectional credit-backpressured streaming over `$/stream.open`, `$/stream.chunk`, `$/stream.credit`, and `$/stream.cancel`.
- `SandboxManager` enforces the `sandbox.hello` (`{ version: 1 }`) -> `{ version: 1, limits }` -> `sandbox.ready` handshake before resolving `instance.ready` (bounded by `startupTimeoutMs`) and exports the guest helper `connectSandboxRpc`.
- `SandboxManager` sends `sandbox.shutdown` on `instance.stop()`, and `lease.terminate()` waits up to `stopGraceMs` for clean exit before falling back to `child.kill()`.

### 3. Manifest-declared network architecture and `proxy.ts` fixes

Plugin network access splits into a universal default path and a macOS opt-in proxy path:

| Mode | Platforms | Mechanism | Security and proxy properties |
| --- | --- | --- | --- |
| Default: `network: 'deny'` + host-brokered HTTP/streaming RPC | macOS, Windows, Linux | Guest runs with OS `network: 'deny'` and calls host-registered `net.fetch` / `net.fetchStream` over `RpcPeer` | Follows Cherry `ProxyService` via Electron `net.fetch` with `credentials: 'omit'` and `redirect: 'error'`; reuses `miniApp/capabilities/network.ts` SSRF `BlockList` (exempting `198.18.0.0/15`), exact manifest host allowlist, forbidden header list, and host-side credential injection without exposing secrets to guest memory |
| Opt-in: `network: 'proxy'` in `packages/sandbox` | macOS (Seatbelt); Windows and Linux remain fail-closed (`POLICY_UNSUPPORTED`) | Per-instance loopback `proxy-chain` allowlist proxy | `packages/sandbox/src/backends/mxc/proxy.ts` filters non-unicast DNS answers via `ipaddr.js` while exempting only Clash/Surge `198.18.0.0/15`, and supports optional `upstreamProxyUrl` chaining with loopback bypass, best-effort local DNS checks, `validateSpec` validation, credential redaction in `effectivePolicy`, and an explicit `effectivePolicy.limitations` disclosure that `proxy-chain` forwards hostnames to the trusted upstream resolving hop |

MXC 1.1.0 `network: 'proxy'` platform constraints:

- Windows (`processcontainer` / BaseContainer): MXC 1.1.0 `identitylessLoopbackProxy` requires `ingress.hostLoopback: 'allow'`, opening host loopback broadly because unpackaged Electron has no AppContainer Package Family Name for `allowedProxyPeer`. Remains fail-closed until MXC adds per-port loopback scoping.
- Linux (`bubblewrap`): MXC 1.1.0 proxy enforcement (`bubblewrapNetwork.proxyEnforcement`) requires `slirp4netns`, `unshare`, `nsenter`, `ip`, `iptables`, and unprivileged network namespaces, which desktop Linux systems do not ship uniformly. Host-brokered HTTP under `network: 'deny'` is the universal Linux path.

### 4. Headless `SandboxService` and `SandboxDiagnosticsService` split

- `src/main/services/SandboxService.ts` removes `@DependsOn(['WindowManager'])` and all diagnostic window state (`withRun`, `senderId`, 4-window cap), acting as the single headless owner of `MXC_FFI_DIR`, `SandboxManager`, `createNodeSpec`, `probe`, `start`, and `onStop()` disposal.
- `src/main/services/SandboxDiagnosticsService.ts` (`@DependsOn(['SandboxService', 'WindowManager'])`) owns all window-bound diagnostic UI operations (`probe`, `run`, `diagnose`, `request`, `stopRun`, 1-per-window and 4-window caps, `webContents` destroy abort).
- `src/main/ipc/handlers/sandbox.ts` routes all `sandbox.*` IPC handlers to `SandboxDiagnosticsService`, registered in `src/main/core/application/serviceRegistry.ts`. Headless consumers (`PluginHostService`, `AgentSessionRuntimeService`, `AiService`) depend on `SandboxService` and drain before `SandboxService.onStop()`.

### 5. Measured `ELECTRON_RUN_AS_NODE=1` baseline and production budgets

Measured on macOS arm64 (Apple Silicon 10-core, 32 GiB RAM, Node 24.21.0, Electron 45.2.2, MXC Seatbelt, host load average 19–20) via `SandboxManager` with `channel: 'stdio'`, `network: 'deny'`, alternating 7 Electron and 7 Node trials across two runs plus 5 streaming trials of 8 MiB each:

| Metric | `ELECTRON_RUN_AS_NODE=1` | Plain `node` | Limiter and budget implication |
| --- | --- | --- | --- |
| Cold-start to `ready` (warm binary) | 93.7–187.7 ms median (range 88.3–227.1 ms; first cold FFI/dyld trial 638–1858 ms) | 69.3–125.4 ms median | MXC Seatbelt spawn + Electron Framework dyld (+24–62 ms over Node); `startupTimeoutMs: 15000` |
| Idle RSS (`process.memoryUsage().rss` / `ps`) | 64.6 MiB median (range 64.5–64.8 MiB; heapUsed 3.7 MiB) | 52.5 MiB median | Shared binary pages + V8 isolate (+12.1 MiB over Node); cap resident idle plugins at 6–8 with 5-minute LRU idle TTL |
| Streaming RPC 8 MiB (`creditWindow: 16`, 32 KiB chunks) | 175–466 MiB/s median (17.2–45.6 ms, 0 errors) | N/A | Single-core JSON serialize/parse + pipe buffer copies; well above LLM/HTTP stream rates |
| Graceful `sandbox.shutdown` stop | 21.0–82.0 ms median (max 153.9 ms, 14/14 exit code 0) | 40.9–92.0 ms median (14/14 exit code 0) | Cooperative guest teardown; `stopGraceMs: 2000`, `stopTimeoutMs: 5000` |

## Alternatives considered

- Raising `outputBytes` to a larger constant (such as 100 MiB) instead of decoupling stdio RPC: any cumulative cap still kills long-lived plugins eventually and confuses protocol traffic with stderr output.
- Building a custom JSON-RPC engine instead of wrapping `vscode-jsonrpc` with `BoundedMessageReader`/`BoundedMessageWriter`: duplicates request/response/cancellation correlation already tested in `vscode-jsonrpc`.
- Enabling MXC `network: 'proxy'` on Windows using `hostLoopback: 'allow'` without `allowedProxyPeer`: exposes Cherry's loopback listeners (MCP OAuth callback, trace bridge) to third-party plugins.
- Keeping `SandboxDiagnosticsService` methods on `SandboxService` and fetching `WindowManager` lazily without `@DependsOn`: breaks reverse-topological shutdown ordering for diagnostic runs and mixes UI concerns into the core runtime service.

## Consequences

- `BoundedMessageReader` and `BoundedMessageWriter` sit on every stdio RPC frame; unit tests plus real Node/Python native RPC and diagnostics acceptance suites guard this boundary.
- `channel: 'stdio'` requires `sandbox.hello`/`sandbox.ready` for manager-launched guests; all repository guests (`diagnosticGuest`, `rpcGuest.mjs`, `rpcGuest.py`, `coalescedRpc.mjs`) are updated, while direct `createRpcPeer` calls default to `handshake: 'none'`.
- Host-brokered HTTP/streaming capability handlers remain the responsibility of the upcoming `PluginHostService` layer, which must enforce `credentials: 'omit'`, `redirect: 'error'` (or per-hop allowlist checks), SSRF `BlockList`, and per-plugin concurrency quotas matching `src/main/features/miniApp/capabilities/network.ts`.
- Windows BaseContainer and Linux Bubblewrap native acceptance suites run on CI runners rather than this macOS development host.

## Verification

- AC1 — `pnpm --filter @cherrystudio/sandbox test` (`packages/sandbox/tests/contracts/lease.test.ts` and `packages/sandbox/tests/rpc.test.ts`): streams 1.5 MiB over stdio RPC with `outputBytes: 65536` without `LIMIT_EXCEEDED`, while `channel: 'none'` still triggers `LIMIT_EXCEEDED` on overflow.
- AC2 — `pnpm --filter @cherrystudio/sandbox test` (`packages/sandbox/tests/contracts/peer.test.ts`): accepts 64 KiB payloads under 128 KiB `maxFrameBytes`, rejects oversized outbound frames with `RpcError(source='local', code='INVALID_INPUT', outcome='not-dispatched')`, and rejects oversized inbound `Content-Length`, oversized headers, unknown headers, batch arrays, and non-resetting stalled frames with `PROTOCOL_ERROR`.
- AC3 — `pnpm --filter @cherrystudio/sandbox test` (`packages/sandbox/tests/contracts/peer.test.ts` and `packages/sandbox/tests/rpc.test.ts`): enforces configurable `defaultHandlerTimeoutMs`, delivers authorized `notify`/`on` events, drops unauthorized notifications, disconnects notification floods, and verifies credit-backpressured `requestStream`/`handleStream` delivery and cancellation.
- AC4 — `pnpm --filter @cherrystudio/sandbox test` (`packages/sandbox/tests/contracts/peer.test.ts` and `packages/sandbox/tests/rpc.test.ts`): confirms `instance.ready` waits for `sandbox.hello` and `sandbox.ready`, fails with `START_TIMEOUT` when a guest never completes the handshake, and rejects guest-initiated `sandbox.shutdown`.
- AC5 — `pnpm --filter @cherrystudio/sandbox test` (`packages/sandbox/tests/contracts/lease.test.ts` and `packages/sandbox/tests/rpc.test.ts`): confirms `lease.terminate` waits `stopGraceMs` without calling `child.kill()` when a guest exits after `sandbox.shutdown`, and native guests exit with code 0.
- AC6 — `pnpm --filter @cherrystudio/sandbox test` (`packages/sandbox/tests/contracts/peer.test.ts`): proves queued requests aborted before `output.write` report `outcome: 'not-dispatched'` with zero remote handler calls, dispatched timeout/abort/disconnect report `outcome: 'unknown'`, and wire remote errors report `source: 'remote', outcome: 'response-received'`.
- AC7 — `pnpm --filter @cherrystudio/sandbox test` (`packages/sandbox/tests/contracts/proxy.test.ts`): confirms `isBlockedDnsAddress` blocks private/special ranges while allowing `198.18.0.0/15`, chains allowlisted external targets through `upstreamProxyUrl` while bypassing loopback, rejects malformed `upstreamProxyUrl`, and redacts credentials in `effectivePolicy`.
- AC8 — `pnpm test:main src/main/services/__tests__/SandboxService.test.ts src/main/services/__tests__/SandboxDiagnosticsService.test.ts`, `pnpm test:renderer src/renderer/components/sandbox/__tests__/SandboxDialog.test.tsx`, `pnpm test:shared src/shared/ipc/schemas/__tests__/sandbox.test.ts`, and live Electron CDP E2E (`SandboxDialog` Run all 21/21 passed, interactive RPC 41 / Access denied, custom script probe ready and run exitCode 0, shutdown log showing `SandboxDiagnosticsService` stopped before `SandboxService`): verifies zero `WindowManager` dependency on `SandboxService` and full diagnostic IPC + lifecycle isolation.
- AC9 — `node bench-sandbox-plugin-host.mjs` against bundled Electron 45.2.2 (`ELECTRON_RUN_AS_NODE=1`) through `SandboxManager` + MXC Seatbelt (2 runs x 7 alternating Electron/Node trials + 5 x 8 MiB streaming trials, 0 errors): measured warm cold-start 93.7–187.7 ms median, idle RSS 64.6 MiB median, streaming throughput 175–466 MiB/s median, and graceful shutdown 21.0–82.0 ms median (14/14 exit code 0).
