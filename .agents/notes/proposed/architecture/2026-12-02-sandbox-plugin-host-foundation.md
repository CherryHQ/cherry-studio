# Agent Note: Sandbox and SandboxService foundation for long-lived third-party plugins

Status: proposed

English | [中文](2026-12-02-sandbox-plugin-host-foundation.zh.md)

## Problem

`@cherrystudio/sandbox` and `SandboxService` were built for short-lived diagnostic runs and cannot host long-lived third-party Cherry Studio plugins across macOS, Windows, and Linux. Five structural gaps block plugin hosting today:

1. `packages/sandbox/src/backends/mxc/lease.ts` counts `child.standardOutput` bytes toward the cumulative 1 MiB `outputBytes` cap even when `channel === 'stdio'`, terminating any long-lived RPC plugin once total RPC traffic crosses 1 MiB.
2. `packages/sandbox/src/rpc/peer.ts` implements a demo subset with fixed 5-second request and handler timeouts, a 32 KiB outbound parameter limit, no inbound pre-buffer frame/header caps, no notifications or backpressured streaming, no `sandbox.hello`/`sandbox.ready` readiness handshake, no graceful `sandbox.shutdown` path honoring `stopGraceMs`, and unstructured `Error` throws without dispatch `outcome` tracking for replay safety.
3. Manifest-declared plugin network access lacks a cross-platform architecture. `packages/sandbox/src/backends/mxc/proxy.ts` rejects Clash/Surge fake-IP DNS answers (`198.18.0.0/15`) via `ipaddr.js` `range() !== 'unicast'`, does not chain to Cherry's configured upstream proxy, and cannot safely run on Windows (`identitylessLoopbackProxy` requires broad `hostLoopback: 'allow'`) or desktop Linux (Bubblewrap proxy enforcement requires `slirp4netns`, `unshare`, `nsenter`, `ip`, and `iptables`).
4. `src/main/services/SandboxService.ts` declares `@DependsOn(['WindowManager'])` and couples its API to diagnostic windows (`withRun`, `senderId`, and a 4-window cap). Headless consumers such as `PluginHostService`, `AgentSessionRuntimeService`, and `AiService` cannot depend on `SandboxService` without pulling `WindowManager` into their startup and shutdown graph.
5. Production limits and idle-eviction budgets lacked real measurements of `ELECTRON_RUN_AS_NODE=1` cold-start latency, idle RSS, streaming RPC throughput, and graceful shutdown through `SandboxManager`.

## Proposal

Upgrade `@cherrystudio/sandbox` and split `SandboxService` into a headless runtime owner plus a window-bound diagnostics service.

### 1. Decouple stdio RPC transport from `outputBytes`

In `packages/sandbox/src/backends/mxc/lease.ts` and `packages/sandbox/src/host/ByteQueue.ts`:

- When `channel === 'stdio'`, exclude `child.standardOutput` from `outputBytes`. Apply stream `pause()`/`resume()` backpressure on `child.standardOutput` and size stdout/stdin queue limits from `Math.max(ioBufferBytes, rpcLimits.maxBufferedBytes)`.
- Keep `child.standardError` counted against `outputBytes` only when `spec.limits.outputBytes` is explicitly set; omitting `outputBytes` in `stdio` mode lets long-lived plugins log without hitting a 1 MiB kill switch while `ioBufferBytes` still bounds unread stderr memory.
- Keep `channel === 'none'` unchanged (both stdout and stderr count toward `outputBytes ?? 1048576`).

### 2. Plugin-host grade `RpcPeer`, bounded framing, and lifecycle handshake

In `packages/sandbox/src/rpc/RpcError.ts`, `packages/sandbox/src/rpc/framing.ts`, `packages/sandbox/src/rpc/peer.ts`, `packages/sandbox/src/host/instance.ts`, and `packages/sandbox/src/host/SandboxManager.ts`:

- Replace default `vscode-jsonrpc` stream framing with `BoundedMessageReader` and `BoundedMessageWriter` enforcing configurable `RpcLimits` (`maxFrameBytes`, `maxHeaderBytes`, `maxBufferedBytes`, `frameTimeoutMs`, `maxActiveRequests`, `maxActiveHandlers`, `maxNotificationsPerSecond`, `defaultRequestTimeoutMs`, `defaultHandlerTimeoutMs`). Defaults: 4 MiB frame, 4 KiB header, 8 MiB buffer, 64 active requests/handlers, 1000 notifications/s, 30s request/handler timeout, 10s non-resetting frame timeout.
- Validate headers (`Content-Length` once, strict decimal, `<= maxFrameBytes`, optional UTF-8 JSON `Content-Type`, no unknown headers) and reject JSON-RPC batches before buffering body bytes. Reserve outbound write headroom for control frames (`$/cancelRequest`, `sandbox.shutdown`, `$/stream.cancel`, responses).
- Export structured `RpcError` and `isRpcError` with `source: 'local' | 'remote'`, typed `code`, and `outcome: 'not-dispatched' | 'unknown' | 'response-received'`. Track wire dispatch in `BoundedMessageWriter` (cancelling queued unsent requests before `output.write` so `not-dispatched` guarantees zero wire bytes) and track genuine wire error IDs in `BoundedMessageReader` so local disconnects never masquerade as remote responses.
- Add `notify`/`on` (authorized with `kind: 'notification'`, sliding 1-second rate limit, isolated listener errors) and bidirectional credit-based streaming (`requestStream`/`handleStream` over `$/stream.open`, `$/stream.chunk`, `$/stream.credit`, `$/stream.cancel`) with consumer cancellation and strict credit enforcement.
- Enforce `sandbox.hello` (`{ version: 1 }`) -> `{ version: 1, limits }` -> `sandbox.ready` handshake in `SandboxManager` so `instance.ready` waits until the guest has booted and registered handlers (bounded by `startupTimeoutMs`). Provide guest helper `connectSandboxRpc`.
- Send `sandbox.shutdown` from `SandboxManager` on `instance.stop()` and honor `stopGraceMs` in `lease.terminate()` before falling back to `child.kill()`.

### 3. Manifest-declared network architecture and `proxy.ts` fixes

Split plugin network access into a universal default path and a macOS opt-in proxy path:

| Mode | Platforms | Mechanism | Security and proxy properties |
| --- | --- | --- | --- |
| Default: `network: 'deny'` + host-brokered HTTP/streaming RPC | macOS, Windows, Linux | Guest runs with OS `network: 'deny'` and calls host-registered `net.fetch` / `net.fetchStream` over `RpcPeer` | Follows Cherry `ProxyService` via Electron `net.fetch` with `credentials: 'omit'` and `redirect: 'error'`; reuses `miniApp/capabilities/network.ts` SSRF `BlockList` (exempting `198.18.0.0/15`), exact manifest host allowlist, forbidden header list, and enables host-side credential injection without exposing secrets to guest memory |
| Opt-in: `network: 'proxy'` in `packages/sandbox` | macOS (Seatbelt); Windows and Linux remain fail-closed (`POLICY_UNSUPPORTED`) | Per-instance loopback `proxy-chain` allowlist proxy | Fixed in `packages/sandbox/src/backends/mxc/proxy.ts` to use an explicit SSRF `BlockList` exempting Clash/Surge `198.18.0.0/15`, plus optional `upstreamProxyUrl` chaining with loopback bypass, best-effort DNS SSRF checks, and credential redaction in `effectivePolicy` |

Platform assessment of MXC 1.1.0 `network: 'proxy'`:

- Windows (`processcontainer` / BaseContainer): MXC 1.1.0 `identitylessLoopbackProxy` requires `ingress.hostLoopback: 'allow'`, opening host loopback broadly (including Cherry's MCP OAuth callback and Claude Code trace bridge) because an unpackaged Electron main process has no AppContainer Package Family Name for `allowedProxyPeer`. Keep fail-closed until MXC adds per-port loopback scoping.
- Linux (`bubblewrap`): MXC 1.1.0 proxy enforcement (`bubblewrapNetwork.proxyEnforcement`) requires `slirp4netns`, `unshare`, `nsenter`, `ip`, `iptables`, and unprivileged network namespaces, which desktop Linux systems do not ship uniformly. Keep host-brokered HTTP under `network: 'deny'` as the universal Linux path.

### 4. Headless `SandboxService` and `SandboxDiagnosticsService` split

- Refactor `src/main/services/SandboxService.ts` to remove `@DependsOn(['WindowManager'])` and all diagnostic window state (`withRun`, `senderId`, 4-window cap). `SandboxService` is the single headless owner of `MXC_FFI_DIR`, `SandboxManager`, `createNodeSpec`, `probe`, `start`, and `onStop()` disposal.
- Move window-bound diagnostic UI operations (`probe`, `run`, `diagnose`, `request`, `stopRun`, 1-per-window and 4-window caps, `webContents` destroy abort) to `src/main/services/SandboxDiagnosticsService.ts` with `@DependsOn(['SandboxService', 'WindowManager'])`.
- Route `src/main/ipc/handlers/sandbox.ts` to `SandboxDiagnosticsService` and register it in `src/main/core/application/serviceRegistry.ts`. Future `PluginHostService`, `AgentSessionRuntimeService`, and `AiService` declare `@DependsOn(['SandboxService'])` so their `onStop()` drains plugins gracefully before `SandboxService.onStop()` disposes `SandboxManager`.

### 5. Measured `ELECTRON_RUN_AS_NODE=1` baseline and production budgets

Measured on macOS arm64 (Apple Silicon 10-core, 32 GiB RAM, Node 24.21.0, Electron 45.2.2, MXC Seatbelt, host load average 19–20) via `SandboxManager` with `channel: 'stdio'`, `network: 'deny'`, alternating 7 Electron and 7 Node trials plus 5 streaming trials of 8 MiB each:

| Metric | `ELECTRON_RUN_AS_NODE=1` | Plain `node` | Limiter and budget implication |
| --- | --- | --- | --- |
| Cold-start to `ready` (warm binary) | 93.7–187.7 ms median (range 88.3–227.1 ms; first cold FFI/dyld trial 638–1858 ms) | 69.3–125.4 ms median | MXC Seatbelt spawn + Electron Framework dyld (+24–62 ms over Node); set `startupTimeoutMs: 15000` |
| Idle RSS (`process.memoryUsage().rss` / `ps`) | 64.6 MiB median (range 64.5–64.8 MiB; heapUsed 3.7 MiB) | 52.5 MiB median | Shared binary pages + V8 isolate (+12.1 MiB over Node); cap resident idle plugins at 6–8 with 5-minute LRU idle TTL |
| Streaming RPC 8 MiB (`creditWindow: 16`, 32 KiB chunks) | 175–466 MiB/s median (17.2–45.6 ms, 0 errors) | N/A | Single-core JSON serialize/parse + pipe buffer copies; well above LLM/HTTP stream rates |
| Graceful `sandbox.shutdown` stop | 21.0–82.0 ms median (max 153.9 ms, 14/14 exit code 0) | 40.9–92.0 ms median (14/14 exit code 0) | Cooperative guest teardown; set `stopGraceMs: 2000`, `stopTimeoutMs: 5000` |

## Alternatives considered

- Raise `outputBytes` to a larger constant (such as 100 MiB) instead of decoupling stdio RPC: any cumulative cap still kills long-lived plugins eventually and confuses protocol traffic with stderr output.
- Build a custom JSON-RPC engine instead of wrapping `vscode-jsonrpc` with `BoundedMessageReader`/`BoundedMessageWriter`: duplicates request/response/cancellation correlation already tested in `vscode-jsonrpc`.
- Enable MXC `network: 'proxy'` on Windows using `hostLoopback: 'allow'` without `allowedProxyPeer`: exposes Cherry's loopback listeners (MCP OAuth callback, trace bridge) to third-party plugins.
- Keep `SandboxDiagnosticsService` methods on `SandboxService` and fetch `WindowManager` lazily without `@DependsOn`: breaks reverse-topological shutdown ordering for diagnostic runs and leaves UI concerns mixed into the core runtime service.

## Acceptance criteria

- AC1 — A `channel: 'stdio'` sandbox transfers more than 1.5 MiB over RPC while `outputBytes` is 64 KiB without triggering `LIMIT_EXCEEDED`, while `channel: 'none'` still enforces `outputBytes`. (verification: unit + macOS native test, owner: sandbox package implementer)
- AC2 — `RpcPeer` accepts configurable payloads above 32 KiB up to `maxFrameBytes`, rejects oversized outbound frames with `RpcError(source='local', code='INVALID_INPUT', outcome='not-dispatched')`, and rejects oversized inbound `Content-Length`, oversized headers, unknown headers, batch arrays, and stalled frames before buffering with `PROTOCOL_ERROR`. (verification: unit, owner: sandbox package implementer)
- AC3 — `RpcPeer` enforces configurable `defaultRequestTimeoutMs` and `defaultHandlerTimeoutMs`, delivers authorized `notify`/`on` events while dropping unauthorized ones and disconnecting rate-limit floods, and streams chunked data via `requestStream`/`handleStream` with credit backpressure and cancellation. (verification: unit + macOS native test, owner: sandbox package implementer)
- AC4 — `SandboxManager.start(..., { channel: 'stdio' })` waits for `sandbox.hello` and `sandbox.ready` before resolving `instance.ready`, fails with `START_TIMEOUT` if a guest never completes the handshake, and rejects guest-initiated `sandbox.shutdown`. (verification: unit + macOS native test, owner: sandbox package implementer)
- AC5 — `instance.stop()` sends `sandbox.shutdown` and `lease.terminate` honors `stopGraceMs` before calling `child.kill()`, allowing cooperative guests to exit with code 0 without forced kill. (verification: unit + macOS native test, owner: sandbox package implementer)
- AC6 — `RpcError.outcome` reports `'not-dispatched'` only when zero bytes were written to transport (cancelling queued writes before `output.write`), `'unknown'` for post-dispatch timeout/cancel/disconnect, and `'response-received'` only for genuine remote JSON-RPC error responses. (verification: unit, owner: sandbox package implementer)
- AC7 — `proxy.ts` blocks private/special DNS addresses while allowing `198.18.0.0/15` (Clash/Surge fake-IP), chains allowlisted non-loopback targets through `upstreamProxyUrl`, validates `upstreamProxyUrl` in `validateSpec`, and redacts credentials in `effectivePolicy`. (verification: unit, owner: sandbox package implementer)
- AC8 — `SandboxService` has zero `@DependsOn` dependencies (no `WindowManager`), owns `MXC_FFI_DIR`, `SandboxManager`, `createNodeSpec`, and `onStop()` disposal, while `SandboxDiagnosticsService` (`@DependsOn(['SandboxService', 'WindowManager'])`) handles all `sandbox.*` IPC routes with window-destroy cancellation and concurrency caps. (verification: unit, owner: main service implementer)
- AC9 — Real `ELECTRON_RUN_AS_NODE=1` cold-start latency, idle RSS, 8 MiB streaming RPC throughput, and graceful shutdown are measured through `SandboxManager` on this host with run counts, spread, zero errors, and identified limiters. (verification: prototype benchmark, owner: sandbox package implementer)

## Risks

- `BoundedMessageReader` and `BoundedMessageWriter` sit on every stdio RPC frame; a framing bug breaks all Node and Python RPC consumers. Unit tests plus real Node/Python native RPC and diagnostics acceptance suites guard this boundary.
- Requiring `sandbox.hello`/`sandbox.ready` for `channel: 'stdio'` is a protocol change for raw stdio guests; all repository guests (`diagnosticGuest`, `rpcGuest.mjs`, `rpcGuest.py`, `coalescedRpc.mjs`) are updated together, and `createRpcPeer` defaults to `handshake: 'none'` for direct non-manager tests.
- Host-brokered HTTP/streaming capability handlers live in the upcoming `PluginHostService` layer rather than `@cherrystudio/sandbox`; that follow-up PR must enforce `credentials: 'omit'`, `redirect: 'error'` (or per-hop allowlist checks), SSRF `BlockList`, and per-plugin concurrency quotas matching `src/main/features/miniApp/capabilities/network.ts`.
- Windows and Linux native acceptance runs on CI runners, not this macOS host; Windows BaseContainer and Linux Bubblewrap CI legs remain required before claiming three-platform runtime verification.
