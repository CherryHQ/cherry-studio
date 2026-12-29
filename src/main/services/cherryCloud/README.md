# Cherry Cloud

## Account and operation ownership

`CherryCloudService` owns the device-bound session and the terminal result of a
login operation. Concurrent login callers share that result; status events show
progress. Cancel, expiry and service stop settle pending callers. A browser-open
continuation cannot reject an already committed successful login.

A browser that cannot be opened does not end the login. The operation keeps
waiting for the loopback callback, and the `authorizing` status carries
`browserOpenFailed: true` until a later open succeeds or the login settles. The
sign-in link stays in Main: `cherry_cloud.login.copy_link` writes it to the
clipboard and `cherry_cloud.login.reopen_browser` opens it again, both only while
the login is pending (`inactive` otherwise). Because the callback is a loopback
address, the link completes the login from any browser on the same computer.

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

The [ownership Spec](../../../../.agents/notes/implemented/architecture/2026-11-08-cherry-cloud-ownership-convergence.md)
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
model to it and fills unset chat and translate defaults. Assistants on
`cherryai::qwen`, and built-in Agents that are unset or on it, move too; Agents
only when the model is in `availableModelIds.agent` and not in
`quotaExhaustedModelIds`. The assistants move in one write transaction.
Onboarding treats an adopted model like the shipped one: the Agent model it
picks, or a provider model the user chooses there, replaces it. If the user changed
any of those defaults while the facts were pending, that sign-in adopts nothing.
Plan activation does not adopt the catalog default. This relies on the server
keeping `is_default` on `/v1/models` per the free default contract; Cloud API
#392 restored it after #333 removed it. See the
[sign-in note](../../../../.agents/notes/implemented/feature/2026-12-22-cloud-default-model-on-sign-in.md),
which supersedes the plan activation catalog-default adoption in the
[default model note](../../../../.agents/notes/archived/feature/2026-12-07-cloud-default-model-on-subscription.md).

When a paid plan becomes active, the main window stores the account and the
chat, translate and quick assistant defaults in the renderer persist cache
(`feature.cherry_cloud.pending_auto_default`), so the wait survives a reload or
restart. The first Auto policy read that started after the plans read showing
the plan answered (`autoPolicyFollowsPlans`) decides once, whether the policy
is global or plan-scoped. If it marks `auto_model.is_default` and offers Auto,
and none of the three defaults changed meanwhile, the main window silently
moves the chat, quick assistant and translate defaults that are still on a
Cherry-provided model to `cherryai-subscription::auto` and fills unset chat and
translate defaults. Assistants and built-in Agents on the catalog default move
with them. Otherwise, including a disabled policy, it adopts nothing
and stops waiting. A sign-out seen after a sign-in, or another account, drops
the pending decision; a signed-out first receipt does not, because a restored
session may follow one. Main checks and writes those defaults in one synchronous
step, so a choice the user saves meanwhile is never overwritten. See the
[default model note](../../../../.agents/notes/archived/feature/2026-12-07-cloud-default-model-on-subscription.md)
and the [Auto policy Spec](../../../../.agents/notes/implemented/feature/2026-12-16-cloud-auto-model-policy.md).

## Auto model policy

Cloud no longer routes an `auto` model itself. Model sync starts a read of
`GET /v1/auto-model/policy` beside the model requests, and a full account
refresh starts one when its plans read answers:
with the session and device signature when signed in, otherwise with the client
HMAC. Neither waits for it, so a slow policy endpoint cannot hold back the
models or the syncs queued behind a refresh. A failed model read still starts
a due policy read. When the read answers, main updates `autoPolicy` in the
model snapshot and the account receipt, even when the models themselves are
stale. `autoPolicy` is null when
Auto is off, uses another `schema_version` or `router_mode`, or the server
answers 404.

Main keeps one policy per Cloud origin and session generation and shares one
read per identity. A read is due after `refresh_interval_seconds`, after the
model snapshot is dropped (AMD or quota refusals, resume from sleep), and on
every full account refresh. Dropping the snapshot also aborts a pending read,
so the next sync reads again instead of joining it. A failed read keeps that
identity's last policy and waits out `Retry-After`; an older read that answers
later does not cancel that wait. A read that a newer read or an entitlement
change has overtaken never replaces the cache. The receipt's
`autoPolicyFollowsPlans` is true once the cached policy comes from a read that
started after the latest plans read answered. Main republishes the receipt with
its current reason when that read answers, even with an unchanged policy, so
the renderer can tell a policy read after a plan change from an older one. A
failed, backed-off or aborted read leaves it false. See the
[Auto policy Spec](../../../../.agents/notes/implemented/feature/2026-12-16-cloud-auto-model-policy.md).

While the policy is enabled, the virtual `cherryai-subscription::auto` model
is offered like a Cloud model. A read that returns an enabled policy keeps a
stored model row for it, because messages and assistants reference models by
foreign key. A read whose row cannot be stored offers no Auto. The row takes
its description (cleared to an empty string when the policy drops it),
capabilities and limits from `auto_model`, its name from the localized `chat.cherry_cloud.auto_model_name`
("Default", 默认) rather than the server's "auto", and its endpoint types from
the candidates. A change of `app.language` renames the row from the cached
policy; messages keep the name captured when they were sent. The sync result
lists Auto in `availableModelIds` according to `auto_model.available_features`
(`chat` for every non-agent module, `agent` for Work), in `catalogModelIds`,
and in `freeModelIds` when `auto_model.is_free`. Auto never joins
`entitledModelIds`, which names the models the Cloud API serves: external
gateway clients and CLI agents keep real models, and Remote Access does not
list Auto for Local Agent gateway models. A withdrawal removes Auto from
these lists and keeps the row, like a delisted model.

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
[gateway catalog Spec](../../../../.agents/notes/implemented/feature/2026-12-06-cloud-gateway-model-catalog.md).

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
