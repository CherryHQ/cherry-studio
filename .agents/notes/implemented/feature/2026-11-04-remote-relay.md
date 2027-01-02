# Agent Note: Relay transport for paired devices

Status: implemented

English | [中文](2026-11-04-remote-relay.zh.md)

## Problem

Paired phones cannot reach a desktop without a reachable direct address. The existing pairing interface and session lifetime also assume a running LAN listener.

## Decision

The user approved implementation of the reviewed Relay integration plan in the current task. This note records that scope; it does not claim a GitHub Spec review or completed device acceptance.

Add an outbound Relay connection under the existing remote-access lifecycle. Both direct and Relay streams use the same Noise identity, pairing approval and grants. Keep the LAN switch independent. Main derives one stable host key per canonical Relay origin from the existing desktop identity. Invitations and the phone use the public Relay origin and targetId. Extend invitations with QR v4 and an optional Relay address; retain v2/v3 decoding and connection endpoint capability version 1.

The Relay runtime owns temporary rendezvous and encrypted byte forwarding. Account credentials, a device registry, WebRTC, push and billing are outside this change. The mobile connection manager remains the single owner of direct/Relay selection and reconnection.

## Alternatives considered

- Requiring LAN access for Relay leaves pure Relay pairing unavailable.
- Separate RPC or authentication implementations would split pairing and revocation ownership.
- Putting Relay URLs in direct addresses loses target identity and silently breaks older readers.

## Verification

- AC1 — `packages/remote-protocol/src/pairing.ts`, `packages/remote-protocol/src/relay.ts`, and `packages/remote-protocol/fixtures/pairing-qr.json` preserve QR v2/v3 decoding and add Relay-only QR v4 without exposing the host key; covered by `packages/remote-protocol/tests/pairing.test.ts`, `packages/remote-protocol/tests/relay.test.ts`, and `packages/remote-protocol/tests/contracts.test.ts`.
- AC2 — `src/main/services/remoteAccess/RemoteAccessService.ts`, `src/main/services/remoteAccess/relayConnection.ts`, and `src/main/services/remoteAccess/OfficialRelayAccessService.ts` share Noise identity, pairing, and grants across direct and Relay streams while keeping LAN independent; covered by `src/main/services/remoteAccess/__tests__/RemoteAccessService.test.ts`, `src/main/services/remoteAccess/__tests__/OfficialRelayAccessService.test.ts`, and `src/main/services/remoteAccess/__tests__/relayHostKey.test.ts`.
- AC3 — `src/main/services/remoteAccess/relayConnection.ts` and `packages/remote-transport/src/channel.ts` preserve target identity across reconnects and release waiting connections on cancellation without replaying commands; covered by `src/main/services/remoteAccess/__tests__/relayConnection.test.ts`, `src/main/services/remoteAccess/__tests__/relayConnection.ws.test.ts`, and `packages/remote-transport/tests/channel.test.ts`.
- AC4 — Desktop Relay transport, P2P upgrade, and official admission shipped in PRs #26196 and #26319 (`docs/dev/references/api-gateway/remote-connectivity.md`, `packages/remote-transport/src/p2p.ts`, `packages/remote-transport/tests/p2p.test.ts`); live cross-network mobile device acceptance was not re-run in this verification.

## Consequences

Relay packages must be released before ordinary registry installs can consume them. Local tarball validation is separate from publication. Mobile native send-buffer support and OS suspension require device acceptance; a passing Bun suite does not establish them.
