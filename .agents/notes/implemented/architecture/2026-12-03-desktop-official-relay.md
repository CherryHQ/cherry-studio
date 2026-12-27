# Agent Note: Desktop official and self-hosted Relay admission

Status: implemented

English | [中文](2026-12-03-desktop-official-relay.zh.md)

## Problem

The [desktop Relay and P2P integration](https://github.com/CherryHQ/cherry-studio/pull/26196) supports a user-configured HTTPS origin. The hosted Cherry Relay requires a short-lived access grant before upgrading a WebSocket. Desktop needs to use that service while retaining the self-hosted and direct connection paths.

## Decision

Keep the Relay switch off by default and offer Official and Self-hosted modes. Default to Official for new configurations and infer Self-hosted from a previously saved custom origin when the mode has never been set. Saving a custom address does not enable Relay. Keep that address when switching modes. Resolve the actual origin in the main process and expose the ready endpoint to pairing and settings.

Add `OfficialRelayAccessService` after `CherryCloudService` and `RemoteAccessService` in the lifecycle graph. It registers the official route with `RemoteAccessService`, which continues to own settings and connection lifetime. LAN and self-hosted Relay retain the existing startup prerequisites. Cloud retains the account, device signing and session scope. The Relay socket adapter remains responsible for listener and attach handshakes.

Map the signed-in CN or Global Cloud origin to its official Relay origin. Both exact official origins require admission regardless of how they were entered. Use the current product session and the existing device-signature v2 path to send an empty `POST /api/v1/relay/grants`. Validate the expected audience and expiry. Coalesce concurrent fetches and keep the grant in memory within the account scope and audience. Account changes discard the old grant and in-flight result, and withdraw the old official listener and pending attaches.

Use the published Relay client and protocol packages. Supply the same official route to listener and attach, forwarding the grant via the WebSocket subprotocol. Retry an admission refusal with a fresh grant once within the attempt. Signed-out and entitlement failures wait for a user or account change, and transient failures use the transport's existing backoff. A grant expiring does not close a connected socket. Preserve the existing Noise, device approval, QR payload, and [P2P transport contract](2026-11-05-remote-p2p.md).

## Alternatives considered

Making remote access a startup dependent of Cloud would make the self-hosted and direct paths wait for Cloud restoration. Keeping official admission in a small service avoids that dependency and allows the same transport adapter to use either route.

## Verification

- AC1 — Official and Self-hosted Relay mode selection, saved custom origin preservation, resolved pairing endpoint publication, and signed-out LAN/self-hosted operation are implemented in `src/renderer/components/DeviceConnectionsPanel/RemoteRelaySettings.tsx`, `src/renderer/components/DeviceConnectionsPanel/useRelayPreferences.ts`, and `src/main/services/remoteAccess/RemoteAccessService.ts`, and verified in `src/renderer/components/DeviceConnectionsPanel/__tests__/DeviceConnectionsPanel.test.tsx` and `src/main/services/remoteAccess/__tests__/RemoteAccessService.test.ts`.
- AC2 — Regional CN/Global official Relay origin mapping and WebSocket subprotocol grant forwarding alongside unchanged self-hosted handshakes are implemented in `src/main/services/remoteAccess/OfficialRelayAccessService.ts`, `src/main/services/remoteAccess/relayAdmission.ts`, and `src/main/services/remoteAccess/relayConnection.ts`, and verified in `src/main/services/remoteAccess/__tests__/OfficialRelayAccessService.test.ts`, `src/main/services/remoteAccess/__tests__/relayConnection.test.ts`, and `src/main/services/remoteAccess/__tests__/relayConnection.ws.test.ts`.
- AC3 — Account/origin-scoped grant invalidation, expiry refresh on next handshake, and single retry on admission refusal without credential-free downgrade are implemented in `src/main/services/remoteAccess/OfficialRelayAccessService.ts` and `src/main/services/remoteAccess/relayAdmission.ts`, and verified in `src/main/services/remoteAccess/__tests__/OfficialRelayAccessService.test.ts` and `src/main/services/remoteAccess/__tests__/relayConnection.ws.test.ts`.
- AC4 — Official desktop registration and compatible Noise pairing admission are wired in `src/main/services/remoteAccess/OfficialRelayAccessService.ts`, `src/main/services/remoteAccess/RemoteAccessService.ts`, and `src/main/services/remoteAccess/RemotePairing.ts`, verified in `src/main/services/remoteAccess/__tests__/OfficialRelayAccessService.test.ts` and `src/main/services/remoteAccess/__tests__/pairing.test.ts`, and documented in `docs/dev/references/api-gateway/remote-connectivity.md`.

## Consequences

Grant acquisition consumes part of the handshake budget and needs bounded cancellation. Renderer and diagnostic events expose only a connection state and ready endpoint. Mobile must support the grant before it can use the official route.
