# OAuth Runtime

App-managed OAuth for **AI providers**. This is *not* the system-wide OAuth layer
— it is provider-scoped by design. Read the boundary section before extending it
or before wiring a new OAuth consumer through it.

## Scope & boundary

This runtime drives the PKCE authorization-code flow for providers whose
credential the app itself holds and refreshes: **Codex, Grok CLI, CherryIN,
OpenAI (OIDC)**. It owns the flow (authorize → callback → token exchange →
persist → refresh) plus the provider's enablement: a successful sign-in flips the provider `isEnabled`
on, and logout flips it off (and resets `authConfig` to `api-key`).

`authenticatedFetch` reports missing credentials and terminal refresh failures as
HTTP 401 errors carrying the provider identity. Transient refresh failures retain
their retry behavior and do not clear the saved session.

It is **provider-scoped**, not a general OAuth system. The hard coupling is to
the *provider* row in SQLite: tokens persist into that row's `authConfig`
(`ProviderAuthConfigOAuthTokenStore` → `providerService.update(providerId, …)`),
and the same `providerService.update` toggles `isEnabled` on sign-in/logout. A
non-provider entity (an MCP server, a cloud-sync account) cannot reuse this
runtime without its own `OAuthTokenStore` backend and its own enablement model.

Other OAuth/auth flows in the app are deliberately **separate** and do not share
this code — they are different protocols or SDK-driven, and folding them in would
create a leaky mega-abstraction:

| Flow | Where | Why separate |
| --- | --- | --- |
| MCP remote servers | `src/main/ai/mcp/oauth/` | SDK-driven (`@modelcontextprotocol/client` `OAuthClientProvider`) using Client ID Metadata Documents (CIMD / SEP-991) with dynamic client registration (RFC 7591) fallback; control is inverted — the SDK drives, we implement an interface. Storage is per-server-URL JSON files. |
| GitHub Copilot | `src/main/services/CopilotService.ts` | Device flow (RFC 8628) — no redirect/callback; encrypted-file storage. |
| Nutstore | `src/main/services/nutstore/` | Proprietary SSO with custom encryption — not standard OAuth. |
| Feishu / WeChat | `src/main/ai/channels/adapters/` | Proprietary device/binary protocols — not OAuth. |
| PPIO / 302 / AIHubMix / AIOnly | `src/renderer/utils/oauth.ts` | One-shot popup that returns an **API key** (no token session / refresh). |

**Do not** route any of the above through this runtime. If you think you need to,
re-read the table.

## Architecture

Three pieces, all keyed by `providerId`:

- **`OAuthRuntimeService`** — lifecycle service; the public surface
  (`signIn` / `joinActiveSignIn` / `cancelSignIn` /
  `getValidAccessToken` / `logout` / `hasToken` / `getAccount`). Entity-agnostic except for the token store, which
  it constructs internally today (`new ProviderAuthConfigOAuthTokenStore()`)
  rather than taking by injection — the `OAuthTokenStore` interface is the seam
  a future consumer would inject through (see "Extending").
- **`LoopbackCallbackTransport`** — receives authorization codes through a
  localhost HTTP server for Codex, Grok, CherryIN and OpenAI (OIDC).
- **`providers/<id>.ts`** — one file per login provider: its client/urls/scope/
  transport plus optional behavior hooks. **`providerDefinitions.ts`** is the
  registry that wires each definition onto its provider id.

Token storage sits behind the `OAuthTokenStore` interface
(`OAuthTokenStore.ts`). Today only `ProviderAuthConfigOAuthTokenStore` exists.
That interface is the seam that would let a non-provider consumer plug in a
different backend — see "Extending" below.

## Adding a provider

Adding the **OAuth flow** is one file in `providers/<id>.ts`, registered in
`providerDefinitions.ts`. The variation points are covered by the definition's
fields and hooks:

- declarative: `clientId`, `transport` (loopback hosts, port, path and redirect URI),
  client urls, `scope`, `clearDisablesProvider`, `extraAuthParams`.
- `createClient(context)` — build the `PkceOAuthClient`. Async when the provider
  needs OIDC discovery first (Grok). Host-pin discovered endpoints.
- `extractAccountId(accessToken)` — pull an account id out of the token (Codex's
  JWT claim). Omit if the provider has no account concept.
- `disposeSessionResources()` — release resources from the previous login after a new sign-in is persisted,
  after a successful clear, or when the runtime stops. Token rotation and stale refresh failures leave them intact.
- `afterPersistTokens(tokenData, context)` — post-exchange side effect, run
  *after* the tokens are persisted so a failure here never discards a valid token
  (CherryIN fetches the user's API keys here). Omit for vanilla providers.

But a provider is more than its OAuth flow. End-to-end, a new login-based
provider also touches:

1. **Identity** — `src/shared/data/presets/<provider>.ts` (id + `is…ProviderId`).
2. **Auth-kind flag** — tag the provider's `authMethods` in the shipped registry
   (`packages/provider-registry/data/providers.json`); login-based UI gating
   (`isLoginBasedProvider`, the generic api-key panel suppression) derives from
   it — `['oauth']` / `['external-cli']` are login-based, anything including
   `'api-key'` is not.
3. **Settings UI** — an entry in `providerSpecificSettingsRegistry.tsx`. Loopback
   providers reuse the shared `LoginOauthPanel` (pass `i18nNs`, `showAccountId`);
   CherryIN retains its bespoke panel for API keys and balance.
4. **i18n** — `settings.provider.<ns>.*` keys; complete every locale and validation step in the [i18n workflow](../../../../../docs/dev/references/i18n/README.md#translation-completion-in-pull-requests).
5. **Chat runtime** — `src/main/ai/provider/config.ts` (`buildXxxConfig` /
   `buildXxxFetch`) + per-provider request shaping. This is a *separate axis*
   from OAuth (every upstream API differs) and cannot be made config-only.
6. **Model catalog** — the registry row + `provider-models.json`. Set
   `modelListSource: 'registry'` when the upstream has no model list API. Codex has
   one, so `src/main/ai/provider/listModels.ts` fetches it with the OAuth session.

## Extending

The runtime's seams are already the right shape for two future moves; neither is
worth doing until a real second consumer appears (YAGNI):

- **Config over code.** Most of each `providers/<id>.ts` definition is data; the
  inline functions reduce to a few declarative fields plus a generic core:
  `extractAccountId` → `accountIdClaim: { jwtPath, field }`; Grok discovery →
  `discovery: { url, allowedHostSuffix }`; the nonce → a `requiresNonce` flag.
  After that a vanilla loopback PKCE provider is a pure-data entry with zero
  OAuth code; only exotic behavior (CherryIN's side effect) stays a hook.

- **General OAuth (don't, yet).** The flow engine (transports + `PkceOAuthClient`
  + orchestration) is entity-agnostic; only the token store is provider-tied.
  Making it system-wide means: generalize `providerId` → a subject id, inject the
  `OAuthTokenStore` per subject, decouple the panels from `useProvider`, and add
  a `device-code` transport for Copilot. Do this only when a second *self-driven*
  (non-SDK) OAuth consumer needs the shared refresh/expiry/secure-storage path.
  MCP is not that consumer — it is SDK-driven and rightly owns its own flow.

## CherryIN HTTP callback

CherryIN uses `http://127.0.0.1:29873/oauth/callback`. Register this exact URI in
Hydra before releasing the client. The listener must bind before the browser opens.
`cherryin.sign_in` returns provisioned API keys only to the initiating window after
token storage; access and refresh tokens remain in the main process. Other
windows may observe completion through `oauth.sign_in.attach`, which returns only
the account id. Cancellation requires a request registered by the calling window.
API-key retrieval has a 30-second timeout. An empty key list completes sign-in and
lets the user create a key before trying again. A retrieval error retains the stored
OAuth tokens and releases the login so the user can retry.

## OpenAI (OIDC)

`openai-oidc` signs in to an identity provider the user names and sends the access
token to their own OpenAI-compatible gateway, such as LiteLLM. The issuer, client id
and scopes come from the provider's `settings.oidc`, so discovery accepts any host but
requires the discovered issuer to match and every endpoint to use HTTPS, except on
loopback. Discovery does not follow redirects. Register `http://localhost:29874/oauth/callback` as the redirect URI of a
public client with PKCE. The host is `localhost` because the Entra ID portal rejects
`http://127.0.0.1`. Sign-out clears the local tokens only.

Throw `OAuthSignInError` with a code from `oauthErrorCodes` for a sign-in failure the user can
act on. The code crosses IPC and `LoginOauthPanel` maps it to its own message; any other failure
shows the provider's generic one.

The connection is the endpoint hosts, issuer, client id and scopes. It is fixed from the start of
sign-in until logout, so a token cannot reach a server other than the one it was issued for:

- `ProviderService.update` refuses to change it while a session is stored.
- The definition's `connectionKey` makes the runtime discard a sign-in whose connection changed
  while the browser was open.
- The settings page disables the fields in both states.
- `buildOpenAiOidcFetch` refuses to send a token once the connection differs from the one the
  request was built for.
