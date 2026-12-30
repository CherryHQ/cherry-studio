# Agent Note: Sign in to an OpenAI-compatible gateway with OIDC

Status: proposed

English | [中文](2026-12-29-openai-oidc-provider.zh.md)

## Problem

OpenAI-compatible providers authenticate with an API key only. An organization that runs its own gateway, such as LiteLLM behind Keycloak or Entra ID, already issues identity-provider tokens. Its users still have to hold a gateway key, which is usually shared, does not show who is calling, and outlives the user's access.

Cherry Studio already signs in to Codex, Grok CLI and CherryIN with PKCE, but each of those has a fixed issuer and client. No provider lets the user name their own.

## Current behavior and evidence

- The [OAuth runtime](../../../../src/main/services/oauth/runtime/README.md) owns PKCE, the loopback callback, token storage and refresh for login-based providers. Each provider supplies one definition.
- The Grok CLI definition runs OIDC discovery, but pins every endpoint to `x.ai`.
- `LoginOauthPanel` shows one generic message for every sign-in failure, although the main process knows the reason.
- The error classifier reports a 401 as "API Key is invalid" even for providers that have no API key.
- The loopback callback tolerates `EADDRNOTAVAIL` on `::1` but not `EAFNOSUPPORT`, so sign-in fails on a machine without IPv6.

## Bounded context and domain model

- **Connection** — the API host, issuer, client ID and optional scopes the user enters. None is secret, because the app is a public PKCE client.
- **Issuer** — the identity provider. Its discovery document names the authorization and token endpoints.
- **Gateway** — the OpenAI-compatible server at the API host. It is the only party that validates the access token.
- **Session** — the access token, optional refresh token, expiry and display name issued for one connection.
- **Sign-in attempt** — one browser authorization, pending until it completes, fails, is cancelled or times out after ten minutes.

A request flows from the connection to discovery, a browser sign-in, a stored session, and then a bearer token on each gateway request.

## Ownership and boundaries

| Concern | Owner | Boundary |
| --- | --- | --- |
| Discovery, endpoint checks, display name | The `openai-oidc` definition in the OAuth runtime | Reads the connection from provider settings; adds no storage of its own |
| Callback, exchange, storage, refresh, logout | The existing OAuth runtime | Unchanged and shared with the other login-based providers |
| Bearer token on chat and model listing | The provider config and model listing in `src/main/ai/provider` | Every request goes through `authenticatedFetch`; tokens never reach the renderer |
| Connection form | The provider settings page | Saves the connection before it starts a sign-in, and disables the fields until logout |
| Fixed connection while a session is stored | `ProviderService.update` | Checked inside the write transaction that every writer shares |
| Fixed connection while a sign-in is pending | The OAuth runtime | Compares the connection before it stores the tokens |
| Failure reasons | `oauthErrorCodes` in `src/shared/ipc/errors` | The main process sends a code; the renderer owns the wording |

## Invariants

- The issuer and the discovered endpoints use HTTPS. Plain HTTP is accepted on loopback only.
- The discovered issuer equals the configured issuer, ignoring trailing slashes.
- A gateway request carries the access token and no API-key header.
- A stored session belongs to exactly one connection: the endpoint hosts, issuer, client ID and scopes in effect when its sign-in started. The main process enforces this, so a token does not reach a gateway other than the one it was issued for.
- The app shows the display name from the access token but never uses it for authorization.

## Lifecycle, failure, and recovery

| Event | Result | Recovery |
| --- | --- | --- |
| Insecure issuer, failed discovery, busy callback port, or declined authorization | The attempt ends with its own message | Correct the cause and sign in again |
| Any other sign-in failure | The attempt ends with the generic message | Sign in again |
| Callback with a wrong state | Ignored; the attempt stays pending | None needed |
| Connection changed while the browser is open | The tokens are discarded and the attempt ends with the generic message | Sign in again |
| Connection change requested while signed in | The main process refuses it; nothing is stored | Log out, then change it |
| Access token expired | Refreshed before the request | Automatic |
| Gateway returns 401 | One refresh and one retry | If the retry is also 401, the session is kept and the user is told the provider rejected the sign-in |
| Issuer unreachable or returns 5xx during refresh | The request fails; the session is kept | Retry the request |
| Refresh token rejected | The session is cleared and the provider disabled | Sign in again |
| Logout | Local tokens are cleared and the provider disabled; the connection is kept | The session at the identity provider remains until it expires or is revoked there |

## Falsifiable assumptions and revisit conditions

- **One connection is enough.** Settings and session belong to the single `openai-oidc` provider. Revisit if users need several gateways at once.
- **The access token is the right credential for the gateway.** Revisit if a common gateway expects the ID token or a token exchange.
- **A fixed callback port is acceptable.** Many identity providers match redirect URIs exactly. Revisit if port 29874 is often taken.
- **Public clients are allowed.** Revisit if a target identity provider requires a client secret, which a desktop app cannot protect.

## Alternatives considered

- **Add OIDC to the existing OpenAI provider.** One provider would then hold two credential kinds, and login-based behavior is derived per provider. A separate provider leaves API-key behavior alone.
- **Allow OIDC on any custom provider.** This would support several gateways, but the OAuth runtime looks up definitions by a fixed provider ID and would need per-instance definitions and callback ports. It is the likely next step if the first assumption fails.
- **Ask the user to paste a token.** Access tokens expire within minutes to hours, and the app could not refresh them.
- **Lock the connection only in the settings page.** A settings window opened before the sign-in, or any other writer, could still redirect a live token.
- **Clear the session when the connection changes.** This is also safe, but a stray edit would silently sign the user out.
- **Use a random callback port.** Identity providers that match the redirect URI exactly would reject it.
- **Use `http://127.0.0.1` as the redirect host.** The Entra ID portal rejects it, so the redirect URI uses `localhost` and the callback listens on both loopback addresses.

## Proposal

Add a login-based provider, "OpenAI (OIDC)", with the ID `openai-oidc`.

- The settings page asks for the API host, issuer URL, client ID and scopes. Empty scopes mean `openid profile email offline_access`. It shows the redirect URI to register: `http://localhost:29874/oauth/callback`.
- Sign-in runs discovery against the issuer, then the existing PKCE flow.
- Chat and model listing send the access token. Chat Completions is the default endpoint, and a model may select the Responses API.
- The connection is fixed from the start of a sign-in until logout. The main process refuses a change while a session is stored and discards a sign-in whose connection changed while the browser was open. The settings page disables the fields in both states.
- The four failures listed above get their own messages. The callback-port and declined messages also apply to Codex and Grok CLI, which share the panel.
- A 401 from a provider whose only credential is an OAuth sign-in no longer mentions an API key.
- The loopback callback treats `EAFNOSUPPORT` on `::1` as a missing IPv6 stack.

Out of scope: several OIDC gateways, client secrets, signing out at the identity provider, and embedding or image endpoints beyond what the OpenAI-compatible adapter already does.

## Compatibility and migration

The provider is new, and its settings are optional fields in the existing provider settings JSON, so no database migration is needed. Existing providers keep their stored data. Codex and Grok CLI change only in the wording of failures.

## Acceptance criteria

- AC1 — With an API host, issuer and client ID, a user signs in through the browser with PKCE, and the provider is enabled and shows the account (verification: Electron)
- AC2 — An insecure issuer, a mismatched issuer, or an insecure discovered endpoint is refused before the browser opens (verification: unit)
- AC3 — Chat and model listing send the access token and no API-key header (verification: unit)
- AC4 — An expired token is refreshed before use, a 401 causes one refresh and one retry, and a transient refresh failure keeps the session (verification: unit)
- AC5 — The connection fields are disabled while a sign-in is pending and while signed in, and are enabled again after cancel, failure or logout (verification: renderer)
- AC6 — An insecure issuer, failed discovery, busy callback port and declined authorization each show a distinct message (verification: renderer)
- AC7 — A 401 from an OAuth-only provider shows sign-in guidance that does not mention an API key (verification: renderer)
- AC8 — Sign-in completes over IPv4 when `::1` cannot be bound (verification: unit)
- AC9 — The session survives an app restart, and logout clears the tokens but keeps the connection (verification: Electron)
- AC10 — The main process refuses a connection change while a session is stored, accepts other edits, and discards a sign-in whose connection changed while the browser was open (verification: unit)

## Risks

- **The API host may use plain HTTP.** This matches other custom hosts and suits home networks, but the token then crosses the network unprotected.
- **Tokens are stored in the provider's auth config in the local database, unencrypted,** as they are for Codex and Grok CLI. This Spec does not change that.
- **Shared code changes affect other providers.** The callback transport, sign-in panel and error classifier also serve Codex and Grok CLI; the callback transport also serves CherryIN.
- **Identity providers differ.** Behavior against Entra ID and other hosted providers needs checking on a real tenant.
