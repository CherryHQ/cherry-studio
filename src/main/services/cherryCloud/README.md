# Cherry Cloud

## Account and operation ownership

`CherryCloudService` owns the device-bound session and the terminal result of a
login operation. Concurrent login callers share that result; status events show
progress. Cancel, expiry and service stop settle pending callers. A browser-open
continuation cannot reject an already committed successful login.

Status and account receipts carry a `scopeId` derived from the existing lifecycle
and session generations, plus a locally ordered `revision`. A receipt records
account-read freshness and separate model/plan facts. Unknown facts carry no
value; stale facts retain their last successful value from the same scope.
These independent endpoint observations have no common server transaction version.

One `Sequencer` orders lightweight account/model synchronization and full
account/model/plan refreshes. Provider authorization keeps the lightweight path;
token refresh remains independent. Each queued read gets its 30-second budget when
it reaches the head of the queue, so waiting behind a slow read cannot spend it.
A model sync returns the model result of a full refresh that finished after the
sync was requested instead of reading again. Full refresh callers that arrive
before a queued refresh starts share it, because its reads follow every request;
a caller that started after a refresh began gets a new one. A request for a
previous account returns `superseded` without queueing. A caller's signal stops
only its own wait. Account changes or shutdown prevent old work from
publishing. Notifications
commit refresh-dependent cursors and reset reconnect backoff only after the
corresponding full refresh succeeds in the same connection and account scope.

`CherryCloudService` also owns one in-flight Subscribe operation. Renderers send
one command; concurrent clicks across windows share its login and portal opening.
The first admitted request supplies the sender until that operation settles.
Sign-out releases it so a new account need not wait for an old browser call.
Late completion cannot release the replacement operation. Main checks the managed
sender and signed-in scope immediately before opening the trusted account URL.
Closing that sender prevents the portal without cancelling shared
authentication. A submitted browser action is not replayed after an uncertain
result.

The [ownership Spec](../../../../.agents/notes/proposed/architecture/2026-11-08-cherry-cloud-ownership-convergence.md)
records the preservation boundary, deliberate fixes and offline verification limits.

## Returning to the desktop

The loopback callback alone completes sign-in. On `desktop_result=success`
the web `/login/complete` page opens `cherrystudio://cherry-cloud/login-complete`,
which only brings the main window forward. It carries no credentials, and
`ProtocolService` never broadcasts it to renderers. Other `cherry-cloud` paths
are dropped.

Sign-in leaves the browser signed in at accounts-portal, not on Cloud. A
successful completion page therefore also carries `profile=<account ID>`, and
the account page opens `/account/login?profile=<account ID>&return_to=/account/plans`,
so Cloud enters its account center through the portal without a second sign-in.

## Desktop region

`DesktopRegionService` owns the effective region. Startup and session restoration
use the same Cloud origin policy. A configured origin override accepts only
sessions stored for that origin. A trusted, unexpired session with a known region
supplies the startup region. Signed-out startup and sign-out use current system
settings.

Sign-in goes through accounts-portal with `@cherryinternal/accounts-portal`
(`portalSignIn.ts`). The SDK asks Config Service for the `community_desktop`
registration, and the login page may offer to continue in the other region.
The loopback callback completes whichever region the browser returns from.
A browser already signed in at accounts-portal is asked only to confirm the
account or switch to another one.
The desktop sends the identity tokens only to that region's Cloud API, and only
if it is a trusted Cloud origin; `enterCloud` (`POST /accounts-portal/v1/enter`)
exchanges them for a Cherry Cloud session bound to the device key and machine
code. Identity tokens stay in memory and are discarded after the exchange. The
credential file stores the session origin, and the desktop adopts its region.

For local development, `MAIN_VITE_CHERRY_CONFIG_ORIGIN` points sign-in at
another Config Service, and `MAIN_VITE_CHERRY_CLOUD_REGION_ORIGINS`
(`cn=<origin>,global=<origin>`) replaces the trusted Cloud origins. With
`MAIN_VITE_CHERRY_CLOUD_API_ORIGIN` set, sign-in succeeds only when Config
Service names that origin. The accounts-portal SDK accepts only HTTPS Cloud API
origins, so signing in against a local HTTP backend needs a TLS proxy in front
of it.

## Token refresh

A refresh rotates both tokens on the server. If its answer is lost, the server
returns the same result for 60 seconds to the old refresh token under a new
request ID, then refuses it and the user has to sign in again. `requestRefresh`
therefore retries a dropped, timed-out or replayed (`409 REQUEST_REPLAYED`)
refresh with backoff, signing each attempt anew, and stops while the old token is
still accepted. A device that is already offline fails at once.

## AMD entry

`openAmdEntry` signs in when required, then sends `POST` to the model's
`activation_endpoint` from the signed catalog (today `/api/v1/amd/desktop/entry`)
through `authenticatedFetch`, which refuses any other origin. If the refreshed
catalog shows the model authorized already, it opens nothing. The request has an
empty body and uses the v2 device signature, so every attempt gets a new request
ID. The response's `entry_url` is a 60-second, single-use credential that the
browser redeems. Main opens it unchanged, fragment included, only if it is on the
Cloud API origin. Never log, report or persist it. Concurrent clicks share one
in-flight entry.

Model sync requests `/v1/models?limit=1000&catalog=full`; without `catalog=full`
the server keeps the legacy entitled-only list for clients released before it.
AMD models arrive through `/v1/models` with `provider: "amd"` and need no plan.
Model sync treats an authorized one (`activation_required` not true) as an
entitled free model without a quota pool. A locked one never reaches the model
table: it goes into the receipt's `amdActivationRequiredModels`, and the selector
shows it as an "AMD 授权" row, named by `getAmdStatus` once signed in. A
`403 AMD_ACTIVATION_REQUIRED` or `AMD_CREDENTIAL_INVALID` response clears the
model sync cache and keeps the session, so the next sync locks the model again.

Signed out, model sync reads `/v1/models` with only the client HMAC described
below; a refusal yields no catalog. Standalone
models with `requires_login: false` are usable then, and `modelFetch` sends their
requests with the HMAC over the exact body instead of a session. Signed in, every
standalone model is usable without a plan.

Each sync also reports `catalogModelIds`, every model the server lists. A stored
Cloud model missing from it has been delisted; the field is null when the
catalog could not be read, so a failed read never delists anything.

`defaultModelId` is the catalog's `is_default` model when the account can use
it for chat and translation; by contract it is free for every signed-in user.
After a browser sign-in, the main window waits for the first fresh model facts
of the new account and, if they report a default, silently moves the chat,
quick assistant and translate defaults that are still on a Cherry-provided
model to it and fills unset chat and translate defaults. If the user changed
any of those defaults while the facts were pending, that sign-in adopts nothing.
Plan activation does not adopt the catalog default; adopting Auto on plan
activation is specified in the Auto policy Spec (#28329) and implemented in
#29780. Main checks and writes those defaults in one synchronous step, so a
choice the user saves meanwhile is never overwritten. See the
[sign-in note](../../../../.agents/notes/implemented/feature/2026-12-22-cloud-default-model-on-sign-in.md),
which supersedes the plan activation adoption in the
[default model note](../../../../.agents/notes/implemented/feature/2026-12-07-cloud-default-model-on-subscription.md).
This relies on the server keeping `is_default` on `/v1/models` per the free
default contract; Cloud API #392 restored it after #333 removed it.

Each sync also reads `GET /v1/gateway/models`, the models the deployment opens
to the API gateway, with the same signed-out or signed-in signing and an empty
body. The sync exposes the intersection with the account's usable models as
`gatewayAvailableModelIds`. Public clients and all scoped credentials, including
Code tools and BabelDOC PDF translation, use this set. Work agent sessions keep
their existing access. Token estimates only read model metadata. A failed
read, or one that takes longer than five seconds or runs into the last second
before the sync deadline (which starts when the sync reaches the head of the
queue), sets the field
to null. That opens no Cloud model to the gateway without failing or delaying
the rest of the sync beyond that bound. See the
[gateway catalog Spec](../../../../.agents/notes/proposed/feature/2026-12-06-cloud-gateway-model-catalog.md).

## Signed-out request signing

Requests made while signed out (the model catalog and standalone models) carry
a client HMAC using the existing
[Qwen/CherryAI signature implementation](../../ai/provider/cherryai.ts) with a
separate cloud secret. Sign-in does not use it: the browser sign-in goes through
accounts-portal, and the Cloud session is bound to the Ed25519 device key.

### Build configuration

Set `MAIN_VITE_CHERRY_CLOUD_CLIENT_SECRET` in the trusted repository's Actions
secrets for release, nightly, preview, and signed Windows rebuilds. For local
development, configure the same variable in `.env` with a development-only secret
matching the local backend. It is a main-process build-time value, not a user
preference. Never commit a production value.

The value is used directly as the UTF-8 HMAC key: **do not append the legacy Qwen
secret suffix**. There is no fallback to `MAIN_VITE_CHERRYAI_CLIENT_SECRET`.
Without the cloud secret, signed-out Cloud requests fail before they are sent;
sign-in, other providers and local features are unaffected.

### Wire contract

Headers:

| Header | Value |
| --- | --- |
| `X-Client-ID` | `cherry-studio` |
| `X-Timestamp` | Unix time in whole seconds, decimal string |
| `X-Signature` | Lowercase hexadecimal HMAC-SHA256 |

The UTF-8 signature input is six fields joined with `\n`, with no trailing
newline: uppercase method, URL path, query string, client ID, timestamp, and the
exact body sent over the wire. Serialize the body only once; server verification
must use the received bytes, not parsed and re-serialized JSON.

This reuses the Qwen v1 protocol, which has no nonce and does not sign the origin.
A timestamp alone cannot prevent replay within its acceptance window; strict
replay protection requires server-side deduplication or a future protocol change.
Use different secrets for development and production. A distributed desktop
secret can be extracted, so this is a lightweight access hurdle, not proof of an
untampered official binary.
