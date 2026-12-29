# Agent Note: Replace the desktop P2P answerer's WebRTC runtime

Status: proposed

English | [中文](2026-12-29-desktop-p2p-runtime.zh.md)

## Problem

Can the desktop spend less CPU time serving a remote peer without slowing down approvals or requiring a client update? A fast local echo and a file transfer over a constrained link put different demands on the answerer. We need to know which gains survive packaging.

## Current behavior and evidence

[`answerP2p`](../../../../src/main/services/remoteAccess/p2pConnection.ts) loads `node-datachannel/polyfill` on demand. In [six local browser echo pairs](https://github.com/CherryHQ/cherry-studio/issues/30769), changing the answerer from `node-datachannel` 0.33.7 to `@webrtc-node/webrtc` 1.0.3 reduced median Node CPU time for 8 MiB from 422 to 242 ms.

In the [constrained-link harness](https://github.com/CherryHQ/cherry-studio/issues/30872#issuecomment-8193429034), median serial download speed rose from 11.1 to 12.0 KB/s at 100 KB/s and 300 ms RTT, and from 21.3 to 24.7 KB/s at 250 KB/s and 150 ms RTT. Upload speeds barely changed. In a separate experiment with eight credits and split channels, each runtime used less CPU in three of six pairs. Both studies used a Node answerer outside packaged Electron.

## Bounded context and domain model

A remote access attempt has one desktop answerer. It turns a caller's offer into an answer and accepts one inbound data channel. A usable stream also needs the existing transport handshake. A successful SDP exchange alone cannot demonstrate a working session.

## Ownership and boundaries

The desktop owns peer construction and the native packages it ships. `P2pNegotiation` and `P2pDataStream` own negotiation and framing. The caller, Noise session, transfer scheduler and relay policy stay unchanged.

## Invariants

- Keep the supplied STUN server, signaling format, ordered delivery and existing credit limit.
- Admit at most one channel per attempt. Close extra channels without interrupting the accepted stream.
- A cancelled attempt cannot admit a late channel or take over a later connection.

## Lifecycle, failure, and recovery

Load the runtime on the first P2P request. Check for cancellation after the import and before returning the answer. Reject malformed offers through the existing signaling error path and close the peer on failure or abort. A retry creates a fresh peer. A missing native binary must be detectable before distribution.

## Falsifiable assumptions and revisit conditions

The local CPU or serial download gain should be repeatable with a packaged desktop and an unchanged caller. Keep the current dependency if neither gain survives repeated runs, if control latency or memory consistently regresses, or if any supported target cannot load its binary. Repeat the comparison if framing changes.

## Alternatives considered

Keeping the existing runtime avoids packaging risk. Changing the credit window and separating control traffic improved responsiveness in the prototype, but requires coordinating both endpoints and would obscure the effect of replacing the runtime.

## Proposal

Replace the lazy import with `@webrtc-node/webrtc` 1.0.3. Replace the platform dependencies and lockfile entries together. Update [packaging filters](../../../../scripts/packaging/before-pack.js) and [ASAR unpacking](../../../../electron-builder.yml) so the loader can resolve the matching package manifest and unpacked `webrtc_node.node`. The loader checks the package version against the wrapper version.

## Compatibility and migration

Ship one runtime. Existing callers keep their wire format and pairing data. Roll back by restoring the previous import, dependencies and packaging rules together. No stored data needs conversion.

## Acceptance criteria

- AC1 — An unchanged caller negotiates, completes Noise and transfers 2 MiB in each direction with matching hashes. A second channel closes while the first remains usable. (verification: Electron)
- AC2 — Exercise an invalid offer, cancellation before import completes and cancellation during negotiation. Each attempt fails without admitting a stream. A fresh attempt succeeds. (verification: integration)
- AC3 — Check target selection on Windows, macOS and Linux for x64 and arm64, including Linux libc variants. Start each supported release build away from the source tree and open a P2P stream. Verify the loaded binary and wrapper versions match. (verification: packaged artifact)
- AC4 — Alternate at least six baseline and candidate pairs per scenario with the same mobile caller and desktop hardware. Repeat the 8 MiB local echo and both constrained 2 MiB transfers with current framing. Report samples, medians and ranges for answerer CPU time, peak RSS, throughput, setup time and p95 ping and approval latency. Apply the revisit conditions above before switching. (verification: packaged artifact)

## Risks

A development install can mask a missing optional package. A faster bulk transfer can still delay control requests. Check both in the packaged app before attributing a user benefit to the replacement.
