# Remote access

Remote access uses the API Gateway's direct listener or an outbound Relay connection.
`RemoteAccessService` owns both ingress lifetimes, one Noise identity, pairing and delivery.
Turning off LAN closes only direct streams; disabling Relay or changing its origin cancels
its listener, pending attaches and active Relay streams. A lost listener alone preserves
already admitted data streams.
Agent and configuration capabilities share identity and transport, and are approved
together during pairing. Each capability has an independent authorization grant.

Official Relay requires a Cherry Cloud access grant for each socket upgrade.
`OfficialRelayAccessService` binds grant issuance and caching to the current Cloud
session and registers the official route with `RemoteAccessService`. The listener
and each attach use that route through the same Relay adapter as self-hosted
connections. Self-hosted Relay uses its configured origin and requires no Cloud
session. Grant expiry alone leaves admitted sockets running.

For chunk sources, the remote stream listener coalesces adjacent deltas for the same message and part for
up to 50 ms or 2048 UTF-16 units. Part changes and structural/terminal events flush pending
text first. Appends maintain UTF-8 offsets incrementally; completion still verifies the
full content digest. Journal disposal cancels pending delivery.

Projection sources use authoritative `onMessage` views and the existing wire
part create/replace/remove events. Native retractions remove remote parts;
reappearing positions receive new IDs so tombstoned parts cannot revive. Late
listeners receive the current view. Content is never reconstructed from the
projection source's host-control chunks, and no wire schema changes are needed.

Append offsets come from the protocol's `textByteLength`, a memory-only cache keyed by
immutable part objects; replacements and completion never inherit a prior object's cache. Events and checkpoints add no fields.
Compatibility tests feed journal checkpoints and events to the published protocol 0.1.0
package, pinned as the test-only `@cherrystudio/remote-protocol-v0` alias.

Session deletion goes through `AgentLifecycleService`: ordinary deletion rejects unsettled
execution; destructive cleanup drains execution before deleting rows, so the terminal
listener flushes pending text while the session still exists.

| File | Owns |
|---|---|
| `RemoteAccessService.ts` | Accepts sockets from the gateway's `/v1/remote/connect` ws route, identity, sweep, connection registry |
| `relayConnection.ts` / `relayHostKey.ts` | Outbound listen/offer/attach, bounded reconnect and a host key derived per canonical origin |
| `RemoteAdvertisement.ts` | Publishes the actual Gateway port and public identity while LAN access is enabled; refreshes interface changes and withdraws on shutdown |
| `RemoteConnection.ts` | Per-connection RPC: hello/authenticate/refresh/ping, pairing, configuration export |
| `RemotePairing.ts` / `RemoteTokens.ts` / `deviceIdentity.ts` | Invitation + claim state, access tokens, Ed25519 identity file |
| `agentHandlers.ts` | Every `agent.*` method, including durable command receipts |
| `agentPagination.ts` | Page byte budget: projected DTO sizing, offset prefixes and keyset query retries |
| `agentQueries.ts` | Persisted sessions/messages/parts/interactions projected onto wire DTOs |
| `localAgentAvatars.ts` | Bundled Local Agent avatar catalog and digest-based reads |
| `localAgentModels.ts` | Local Agent native catalog probing/caching, gateway eligibility, and creation-time model verification |
| `agentTaskQueries.ts` | Task and run owner queries projected onto stable Task DTOs, bounded pages and prompt reads |
| `agentJournal.ts` | Shared per-session journal: stream listener → protocol events, checkpoints, epoch |
| `interactionProjection.ts` | Declarative forms and runtime decisions for pending tool approvals and questions |
| `agentSubscriptions.ts` | Connection-private subscriptions: prepare, activate, ack credit, reset |

Historical message lists support the advertised `partsMode: 'paged'` extension:
metadata-only summaries avoid an oversized `partIds` array while existing
`agent.parts.list` pages retain complete content. The default list mode, live
events and checkpoints keep full message snapshots. Single-item budget failures
include terminal size details; consuming those details is a client responsibility.
See [the protocol contract](../../../../packages/remote-protocol/README.md#paged-message-summaries).

Deviations from the design doc, kept deliberately small:

- Session creation commits its receipt and session in one transaction. Sends first record
  deduplication intake; their execution/message identities are then committed with the
  reserved messages before runtime activation. A receipt still `accepted` at startup
  becomes `interrupted`, retaining those identities. No external action is automatically replayed.
- Locally started executions are discovered by a one-second poll of `hasLiveStream`, then
  attached through `addListener` replay. Remote sends pass the listener at run start. The poll
  runs only while LAN ingress is up, or until connections, journals and presented selections drain after it closes.
- Approval cards persisted after a turn ended are listed and answerable, but not streamed as
  `interaction.updated`; only stream-presented approvals enter the live projection.
- Legacy files retain metadata-only `data` parts. Remote uploads expose revision-bound file content references.

The desktop identity is sealed with `safeStorage`. Without an OS key store (Linux `basic_text`), it is
stored unencrypted with mode `0600`. A failed read keeps the existing files and grants. The desktop **Mobile** page offers
retry and, only for missing or invalid key material with protected storage available, a confirmed reset.
The profile lock and shared identity promise serialize recovery. Linux requires Chromium's
protected `v11` tag on a non-secret probe before offering a reset, on the replacement
and on candidates recovered from the reset journal.
Windows publishes and retires the journal with write-through moves. Other platforms sync
the containing directory. A retry repeats the publication barrier before revoking grants.
If retirement fails after rename, retry syncs the directory before removing the temporary
file and reopening access. Only the published journal authorizes revocation.
A pending reset must revoke Noise grants and complete a WAL checkpoint before publishing the verified key.
If a reader blocks the checkpoint, the journal stays in place. Retry checks durability again even
if no grants remain. Command receipts survive. Phones must add the desktop again after a reset.

SQLite writes stay in their owning data services. Agent execution stays in the
existing stream manager and runtime. The Relay runtime remains a separate service with no account database dependency.
Relay settings default off. Main derives the registration host key with HKDF-SHA256 from
the existing desktop identity and the canonical Relay origin. Invitations include the
public Relay origin and targetId in QR v4. The App pins the Noise identity and obtains
grants through desktop approval.

Task reads use `AgentTaskService` for visibility, status, execution facts and saved
result ownership. The adapter owns only wire projection, cursors and content references;
it persists no task state and starts no runtime. The complete Task handler map is
derived from protocol method keys and registered through the existing per-call Agent
authorization check. See [Task queries](../../../../packages/remote-protocol/README.md#task-queries).

Session discovery explicitly requests `all-conversations`, including task results
for existing mobile clients. Desktop DataApi uses `ordinary`. Both scopes preserve
pin ordering and exclude background sessions; explicit IDs and trash queries retain
their existing behavior.

The optional remote session-list `taskId` filter goes through
`AgentTaskService.listTaskSessions`, which checks task visibility and Agent ownership,
then delegates relation filtering and both pagination sections to `AgentSessionService`.
It reads `session.taskId` directly, so Job retention cannot hide surviving conversations.

Discovery publishes only the eligible interface addresses passed to Bonjour, excluding scoped and link-local IPv6.
The pinned Bonjour patch adds an optional address allowlist to record generation; the same list is used for publication and withdrawal.

`connection.endpoints` requires an authenticated, current capability and returns the
Gateway's actual IPv4 / IPv6 interface addresses (excluding scoped link-local IPv6) and port without creating an invitation.
The mobile owns candidate verification and address persistence. Any reachable network can
carry a connection; VPN clients are configured outside Cherry Studio.

Execution failures use the shared failure snapshot in both live terminal events and historical
messages. The persistence listener supplies the actual saved message identity and revisions before
the journal declares `durable` or removes the final overlay. Save failures remain separate from
model failures. Terminal events retain the failure and message identity even when history commit
and live-message removal arrive in the same batch; clients can display the result before loading
history. Provider rejection never revokes the device grant or rewrites an applied command receipt.

Pending interaction summaries appear in live events, checkpoints and persisted views.
`agent.interactions.get` exposes the declarative form inline or as revision-bound JSON content
alongside the legacy input, while `agent.interactions.list` returns compact entries with
`hasForm` and `inputDigest` to stay within page byte budgets. The journal captures the registered
runtime request when it publishes the summary. Persisted cards use their saved message part.
Both paths hash the original input and any pending configuration preview with the same function.

`agent.interactions.respond` checks the revision, execution and digest, then maps a form action
and its values to the runtime's approval decision. The runtime retains permission enforcement
and approval settlement. Legacy responses still work, including denial feedback and native
replies synthesized from flat answers. See the [protocol contract](../../../../packages/remote-protocol/README.md#declarative-interaction-forms).

Workspace catalogs advertise system creation. `agent.sessions.create` resolves explicit system or
registered selections through `AgentSessionService`; the phone cannot supply a directory. Responses
include the actual workspace ID and kind. Legacy mutation forms remain accepted for existing
clients and persisted command recovery. See the [protocol package](../../../../packages/remote-protocol/README.md).

Agent catalogs include the configured emoji, falling back to the desktop's robot avatar when it
is empty or exceeds the wire limit. Local Agent entries also carry SHA-256 descriptors for the
desktop CLI artwork, with a terminal avatar for custom runtimes. The main bundle emits 96×96
WebPs and a manifest. Source checkouts without the bundle generate the same catalog on first
use and cache it in memory. `agent.avatars.read` requires the Agent grant and serves only catalog
digests. See [Local Agent avatars](../../../../packages/remote-protocol/README.md#local-agent-avatars).

The first `agent.messages.list` page counts persisted user messages using the same active path as
history pagination. The count excludes the root, staged follow-ups, and other branches, and
includes turns on later pages of the requested history revision.

Known dispatch target validation failures settle commands as rejected with `TARGET_UNAVAILABLE`
and a sanitized diagnostic message. They are distinct from interrupted commands with an unknown
outcome and from model failures after execution admission. Replaying the same command returns the
recorded rejection; it never starts another execution.

`agentUsage.ts` projects host-owned message stats into the portable usage summary. Historical
queries and persisted terminal events read the same materialized row; unsaved terminal messages
retain available final metadata and runtime timing. Overlapping tool/wait spans are unioned before
sending durations. Missing provider data is never estimated from text. This endpoint does not
expose the accounting ledger or claim main-model latency from multi-model aggregates.

Model display metadata follows its owner: Agent catalogs use `AgentService`'s current model/name,
while message history and terminal events use the persisted model identity and matching immutable
snapshot. A changed or removed Agent model never rewrites historical message identity. Unsaved
terminal answers retain final message metadata or the terminal producing model ID.

Remote Local Agent model selection reuses the existing wire model schemas without protocol changes:
native CLI models use the `local-agent:<providerId>` namespace (disjoint from gateway-routable
Cherry providers) with ACP `current-only` and empty catalogs suppressed so "Follow Agent model"
stays intact, while gateway-eligible presets expose routable Cherry provider models under their
real provider IDs. `agent.sessions.create` revalidates the selection freshly, rejects stale or
incompatible choices with `MODEL_UNAVAILABLE`, and persists the override in `agent_session.local_model`
atomically without mutating `agent_provider_binding.model`.

Resource limits preserve recovery semantics: replay events share a 64 MiB desktop budget
in addition to the per-session 8 MiB / five-minute window. The hub retains at most 128
journals, evicts unused idle journals after five minutes (or earlier under count pressure),
and keeps prepared/active subscriptions and running executions attached. Evicted cursors
recover through checkpoints. This is a replay budget, not a bound on all runtime memory.

Command receipts are retained until their paired device is removed. New admission stops
at 10,000 receipts per device or 100,000 per desktop with `RESOURCE_EXHAUSTED`; grant rotation
does not reset this limit. Identical retries and receipt queries still work at capacity.
Removing a paired device cascades its receipts. Receipts are not aged out: silently forgetting
an old command would allow its side effect to run again on retry.

Cancellation checks the expected execution inside the stream manager's dispatch lock.
An identical pending pairing claim can be retried by the same proven device key; changed
claim contents or another key still conflict. Settings reads pending claims on entry and
ignores responses superseded by later pairing events or a stopped LAN listener.

## Attachment ownership

The file module owns checkpoint-based recovery and retention. Selection is disposable presentation; new sends carry
explicit upload references. Intake/draft tables and their unpublished development migrations were removed.

`FileIntakeService` owns durable staging under `feature.files.intakes`; `RemoteUploads`
binds its operations to the current device grant.
File data is synced before the atomically replaced checkpoint is acknowledged. Recovery
truncates uncommitted tails; a shorter file fails verification. Shutdown drains work and
retains resumable records. Each upload is serialized independently and fenced by writer epoch.

Upload capability 1 exposes a single `agent.uploads.prepare` without draft membership;
binary DATA carries at most 1 MiB per record with two outstanding blocks. ACK notifications
report durable offsets independently of RPC admission. JSON control remains limited to 64 KiB.
There is no legacy upload format: desktop computes the final hash after receiving authenticated
Noise data. Mobile uses native bulk crypto; Electron uses Noise's built-in cipher because
its Node crypto does not expose ChaCha20-Poly1305. The shared transport owns framing and negotiation.

Verified files enter FileManager before Send. Checkpoints retain them while waiting;
message references retain accepted files after submission. Agent tools use the same managed
path and file identity; sending does not create a workspace copy or a second entry.
Command receipts precede staging lookup, so replay survives expiry. Upload-time digests still
need a separate preview-revision policy when native tools modify the managed bytes.

File pages require session/message/revision identity; callers cannot choose arbitrary paths or
entry IDs. The phone reads images for thumbnails and ordinary documents on demand.

Large-file verification: set `REMOTE_UPLOAD_TEST_BYTES=1073741824` when running the
`RemoteUploads.test.ts` streaming test to exercise 1 GiB and a receiver restart midway.
This filesystem/RPC validation does not replace device, VPN throughput or OS-background tests.

[Upload Integrity](../../../../docs/dev/references/file/upload-integrity.md) describes the optional
`agentUploadChecksum: sha256` capability. Prepare fixes checksum mode; complete binds the phone's
expected SHA-256. Intake checkpoints retain verification failures and rehash bytes on restart.
Legacy absent-mode clients keep their existing behavior. Shared release and native-device
acceptance are tracked separately in that document.
