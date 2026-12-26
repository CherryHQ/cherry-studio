---
description: What core/utilityProcess V1 leaves out on purpose, in what order it should land, and when a worker thread is the better answer
sources:
  - src/main/core/utilityProcess
  - src/main/services/readableContent/ReadableContentService.ts
---

# Utility Process Future Work

V1 ships the narrowest layer that lets the first consumer stop hand-rolling process management. Deferred capabilities remain **additive**: a new field on `defineUtilityProcess()` or a new option on `request()`, never a change to what an existing definition means. A consumer written against V1 keeps working unchanged.

## Deferred capabilities

**Keyed pooling** — independent instances now exist through `createInstance(definition)` and explicit `dispose()`. Automation owns one per persistent session and its idle eviction. Core does not cache instances by consumer key or choose an eviction policy.

**Ephemeral processes** — fork, run one request, exit. A `lifetime: 'ephemeral'` variant for the sandboxed-evaluation case, where reuse is a security liability rather than a saving. That case also needs a restricted process and permission model this layer does not provide.

**Pooling** — a warm pool for latency-sensitive spawns. Only worth it once a consumer measures fork cost as a real problem; `WindowManager`'s pool is the precedent for what that costs in complexity.

**Reverse RPC (child → main)** — implemented as request-scoped `context.callHost` / `onHostCall`. An absent callback denies access; the consumer validates method names, payloads, live permissions and ownership. The host aborts capabilities on request cancellation/stop and fences replies by generation and request identity.

**Raw byte channel** — a side channel for streaming binary data without structured clone. Bounded request streams already use structured clone with byte/frame credit; see the [consumer guide](consumer-guide.md#bounded-request-streams). Structured clone already moves 4 MiB fine; revisit only against a measured throughput problem.

**Runtime payload validation** — main and child ship in the same signed build, so V1 validates the envelope, not the payload. If a future consumer loads third-party entry code, that assumption breaks and the contract needs a schema.

**Automatic restart and retry** — ordinary clients lazily restart the process, not the work; consumers decide. Independent instances can disable successor generations with `restart: 'never'`. A future `restart: 'eager'` could keep a warm process alive for latency, but "who retries the request" must stay the consumer's call.

**CI smoke gate** — see the [testing doc](./utility-process-testing.md): worth wiring up when the first consumer lands, path-gated on this module.

## Consumer order

1. ~~**`InferenceServiceBase`** (embedding / OCR)~~ — **migrated.** The pending map, generation guards, idle timer and `terminateThen` gate it hand-rolled are all generic now; what is left is request serialization and relaunching on a stale hardware profile.
2. **Code-mode sandbox** — the security case: a hermetic environment and per-request isolation, and the first likely user of ephemeral processes. It needs its own restricted-process and permission model on top of this layer; a utility process alone is not a trust boundary.
3. **Screenshot window enumeration** — a small, blocking native call; a good test of whether the layer is pleasant for something that is *not* a long-lived runtime.

Each migration deletes hand-rolled process management rather than adding a wrapper around it. If a migration cannot delete anything, that is a signal the layer is missing something — file it here.

## Process or thread?

A utility process is the answer when the work can crash the main process, needs its own environment or native libraries, or must be killable. It is not free: a fork, a handshake, and a structured-clone hop per call.

When the work is pure CPU on data that is already in main's memory — HTML parsing, text extraction, hashing — a worker thread is cheaper and simpler. `ReadableContentService` is the standing example: it uses a `?nodeWorker` thread and should stay one. Do not migrate a thread to a process without a crash-isolation or environment reason.
