# Agent Note: Desktop official and self-hosted Relay admission

Status: proposed

English | [中文](2026-12-03-desktop-official-relay.zh.md)

## Problem

The [desktop Relay and P2P integration](https://github.com/CherryHQ/cherry-studio/pull/26196) supports a user-configured HTTPS origin. The hosted Cherry Relay requires a short-lived access grant before upgrading a WebSocket. Desktop needs to use that service while retaining the self-hosted and direct connection paths.

## Proposal

Keep the Relay switch off by default and offer Official and Self-hosted modes. Default to Official for new configurations and infer Self-hosted from a previously saved custom origin when the mode has never been set. Saving a custom address does not enable Relay. Keep that address when switching modes. Resolve the actual origin in the main process and expose the ready endpoint to pairing and settings.

Add `OfficialRelayAccessService` after `CherryCloudService` and `RemoteAccessService` in the lifecycle graph. It registers the official route with `RemoteAccessService`, which continues to own settings and connection lifetime. LAN and self-hosted Relay retain the existing startup prerequisites. Cloud retains the account, device signing and session scope. The Relay socket adapter remains responsible for listener and attach handshakes.

Map the signed-in CN or Global Cloud origin to its official Relay origin. Both exact official origins require admission regardless of how they were entered. Use the current product session and the existing device-signature v2 path to send an empty `POST /api/v1/relay/grants`. Validate the expected audience and expiry. Coalesce concurrent fetches and keep the grant in memory within the account scope and audience. Account changes discard the old grant and in-flight result, and withdraw the old official listener and pending attaches.

Use the published Relay client and protocol packages. Supply the same official route to listener and attach, forwarding the grant via the WebSocket subprotocol. Retry an admission refusal with a fresh grant once within the attempt. Signed-out and entitlement failures wait for a user or account change, and transient failures use the transport's existing backoff. A grant expiring does not close a connected socket. Preserve the existing Noise, device approval, QR payload, and [P2P transport contract](2026-11-05-remote-p2p.md).

## Alternatives considered

Making remote access a startup dependent of Cloud would make the self-hosted and direct paths wait for Cloud restoration. Keeping official admission in a small service avoids that dependency and allows the same transport adapter to use either route.

## Acceptance criteria

- AC1 — Settings support both modes, preserve a saved custom origin, and publish the ready resolved endpoint for pairing. LAN and self-hosted Relay work while signed out (verification: renderer and integration, run by Desktop remote access)
- AC2 — Official desktop listen and attach use the correct regional origin and forward a valid grant through the WebSocket subprotocol while custom Relay uses its existing handshake (verification: socket integration, run by Desktop remote access)
- AC3 — Session and origin changes invalidate scoped grants, expiry refreshes on the next handshake, and an admission refusal permits one refresh attempt without a credential-free downgrade (verification: unit and integration, run by Desktop Cloud and remote access)
- AC4 — An eligible account can register a desktop with the official service and admit a compatible client through the existing Noise pairing scope (verification: production integration, run by Desktop and Mobile maintainers)

## Risks

Grant acquisition consumes part of the handshake budget and needs bounded cancellation. Renderer and diagnostic events expose only a connection state and ready endpoint. Mobile must support the grant before it can use the official route.
