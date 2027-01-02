# Agent Note: Sign in to an OpenAI-compatible gateway with OIDC

Status: implemented

English | [中文](2026-12-29-openai-oidc-provider.zh.md)

## Problem

OpenAI-compatible providers authenticated with an API key only. An organization that runs its own gateway, such as LiteLLM behind Keycloak or Entra ID, already issues identity-provider tokens. Its users still had to hold a gateway key, which is usually shared, does not show who is calling, and outlives the user's access.

Cherry Studio already signed in to Codex, Grok CLI and CherryIN with PKCE, but each of those has a fixed issuer and client. No provider let the user name their own.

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
| Discovery, endpoint checks, display name | [`openaiOidc.ts`](../../../../src/main/services/oauth/runtime/providers/openaiOidc.ts) in the [OAuth runtime](../../../../src/main/services/oauth/runtime/README.md) | Reads the connection from provider settings; adds no storage of its own |
| Callback, exchange, storage, refresh, logout | The OAuth runtime | Shared with the other login-based providers |
| Bearer token on chat and model listing | The provider config and model listing in `src/main/ai/provider` | Every request goes through `authenticatedFetch`; tokens never reach the renderer |
| Connection form | The provider settings page | Saves the connection before it starts a sign-in, and disables the fields until logout |
| Fixed connection while a session is stored | `ProviderService.update` | Checked inside the write transaction that every writer shares |
| Fixed connection while a sign-in is pending | The OAuth runtime | Compares the connection before it stores the tokens |
| Failure reasons | `oauthErrorCodes` in `src/shared/ipc/errors` | The main process sends a code; the renderer owns the wording |

## Invariants

- The issuer and the discovered endpoints use HTTPS. Plain HTTP is accepted on loopback only. Discovery does not follow redirects, because one could leave HTTPS and return another server's endpoints. Token requests do not follow them either, because a 307 or 308 would resend the authorization code or refresh token to an unchecked address.
- The discovered issuer equals the configured issuer, ignoring trailing slashes.
- A gateway request carries the access token and no API-key header.
- A stored session belongs to exactly one connection: the endpoint hosts, issuer, client ID and scopes in effect when its sign-in started. The main process enforces this, so a token does not reach a gateway other than the one it was issued for.
- A gateway request sends a token only while the stored connection is the one the request was built for. A long request that outlives a logout and a new sign-in fails instead of sending the new token to the old gateway.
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

## Decision

"OpenAI (OIDC)" is a login-based provider with the ID `openai-oidc`.

- The settings page asks for the API host, issuer URL, client ID and scopes. Empty scopes mean `openid profile email offline_access`. It shows the redirect URI to register: `http://localhost:29874/oauth/callback`.
- Sign-in runs discovery against the issuer, then the shared PKCE flow.
- Chat and model listing send the access token. Chat Completions is the default endpoint, and a model may select the Responses API.
- The connection is fixed from the start of a sign-in until logout. The main process refuses a change while a session is stored and discards a sign-in whose connection changed while the browser was open. The settings page disables the fields in both states.
- The four failures listed above have their own messages. The callback-port and declined messages also apply to Codex and Grok CLI, which share the panel.
- A 401 from a provider whose only credential is an OAuth sign-in does not mention an API key.
- The loopback callback treats `EAFNOSUPPORT` on `::1` as a missing IPv6 stack.

Out of scope: several OIDC gateways, client secrets, signing out at the identity provider, and embedding or image endpoints beyond what the OpenAI-compatible adapter already does.

## Compatibility and migration

The provider is new, and its settings are optional fields in the existing provider settings JSON, so there is no database migration. Existing providers keep their stored data. Codex and Grok CLI changed only in the wording of failures.

## Consequences

- Changing the gateway, issuer, client ID or scopes requires logging out first.
- A sign-in discarded because its connection changed shows the generic failure message, not the specific reason.
- The API host may use plain HTTP, as other custom hosts may. The token then crosses the network unprotected; the user guide warns about it.
- Tokens are stored in the [credential vault](../../../../docs/dev/references/security/credential-vault.md), as they are for the other OAuth providers. The connection is not secret and stays in the provider row.
- An identity provider whose discovery address redirects cannot be used. The user enters the final issuer address. One whose token endpoint redirects cannot be used either.
- A provider that only signs in through the app cannot be duplicated in the provider list, because the OAuth runtime and request builder match its fixed ID.
- When the identity provider does not answer, a request that needs a refresh fails only after the 30-second discovery timeout.
- The callback transport, sign-in panel and error classifier are shared, so changes to them also affect Codex and Grok CLI. The callback transport also serves CherryIN.
- Sign-in was exercised against Keycloak, and chat through LiteLLM. Entra ID and other hosted identity providers have not been tested.

## Verification

- AC1 — Packaged macOS build against Keycloak 26.3.3: sign-in with PKCE enables the provider and shows the account; `openaiOidc.test.ts` covers the authorization request.
- AC2 — `pnpm exec vitest run src/main/services/oauth/runtime/__tests__/openaiOidc.test.ts`: an insecure issuer, a different issuer and an insecure token endpoint are refused while the client is created, before the browser opens. Discovery and token requests are made without following redirects. `PkceOAuthClient.test.ts` in the same folder shows that a 307 or 308 from the token endpoint passes no credentials on.
- AC3 — `pnpm exec vitest run src/main/ai/provider/__tests__/openaiOidc.test.ts`: chat, Responses and model-list requests carry the access token, and `X-Api-Key` is removed.
- AC4 — `pnpm exec vitest run src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.test.ts`: a 401 causes one refresh and one retry, and a transient refresh failure keeps the session. A run against Keycloak confirmed that an expired token is refreshed before the request.
- AC5 — `pnpm exec vitest run src/renderer/pages/settings/ProviderSettings/ProviderSpecific/__tests__/OpenAiOidcSettings.test.tsx`: the fields are disabled while a sign-in is pending and while signed in, and are enabled after a cancelled or failed sign-in. A development build confirmed that logout enables them.
- AC6 — `pnpm exec vitest run src/renderer/pages/settings/ProviderSettings/ProviderSpecific/__tests__/OpenAiOidcSettings.test.tsx`: each of the four failures shows its own message, and any other failure shows the generic one.
- AC7 — `pnpm exec vitest run src/renderer/utils/__tests__/errorClassifier.test.ts src/renderer/components/chat/messages/blocks/__tests__/ErrorBlock.test.tsx`: a 401 from an OAuth-only provider shows sign-in guidance without mentioning an API key.
- AC8 — `pnpm exec vitest run src/main/services/oauth/runtime/__tests__/LoopbackCallbackTransport.test.ts`: sign-in completes over IPv4 when binding `::1` fails with `EADDRNOTAVAIL` or `EAFNOSUPPORT`.
- AC9 — Packaged macOS build against Keycloak 26.3.3: chat works after a restart without a new sign-in, and logout clears the tokens and keeps the connection.
- AC10 — `pnpm exec vitest run src/main/data/services/__tests__/ProviderService.oidcConnection.test.ts src/main/services/oauth/runtime/__tests__/OAuthRuntimeService.integration.test.ts`: a connection change is refused while a session is stored, other edits are accepted, and tokens are discarded when the connection changes while the browser is open. `src/main/ai/provider/__tests__/openaiOidc.test.ts` covers a request that outlives its connection.
