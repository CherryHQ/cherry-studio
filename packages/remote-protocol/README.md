# Remote protocol

Portable schemas and pure Agent recovery functions shared by Desktop and Mobile.
The root owns JSON-RPC and connection contracts. Agent and configuration transfer
have separate exports; neither owns sockets, keys, persistence or reconnection.
The root also owns the shared discovery service type, TXT format and fixed WebSocket
path. These are Cherry peer interoperability contracts, not listener or routing policy.

Published as `@cherrystudio/remote-protocol` through the repository's Changesets release
workflow. Package versions follow semver independently of the negotiated wire protocol
version. Building or passing package tests alone does not qualify Desktop, Expo or relay interoperability.

Run `pnpm --filter @cherrystudio/remote-protocol test`, `typecheck` and `build`.
External consumers enter through the package exports, never `src/` deep imports.

The event reducer caches streaming text byte lengths by part snapshot without adding wire
fields. Appends encode only new text after an initial length calculation; restored or replaced
parts calculate their own length. Producers read `part.append` offsets through the exported
`textByteLength`, so emitting and validating an append share one cache entry. Completion still checks the full content digest and does
not inherit the streaming snapshot's cache. Older snapshots remain independently usable
for atomic recovery; their weakly held cache entries disappear with those objects.

## Protocol evolution and connection.hello flags

- Do not add per-feature flat `connection.hello.*Version` or boolean capability flags for purely additive RPC methods, optional response fields, or opt-in subscriptions.
- Clients render additive response metadata from field presence and degrade missing new methods via JSON-RPC `METHOD_NOT_FOUND`.
- Reserve `connection.hello` version flags strictly for wire-level framing or existing-channel semantic changes that must be known before the first domain call (such as binary upload framing or server-pushed interaction payloads).
- If broad upfront capability discovery is ever needed, introduce one consolidated mechanism rather than more per-slice `*Version` keys.

## Connection addresses

`connection.hello.connectionEndpointsVersion: 1` advertises `connection.endpoints`.
The request names an already approved domain; the desktop rechecks its current grant
before and after preparing the response. The result contains the desktop identity and
at most 32 direct endpoints plus optional `relay: { origin, targetId } | null`, with no
invitation, Relay host key or VPN credentials. An omitted Relay field preserves the saved
value when talking to an older peer; explicit null clears it. QR v4 carries direct endpoints
and/or a Relay address; v2/v3 remain accepted. Relay origins are canonical HTTPS origins,
without credentials, paths, queries or fragments. Clients pin the
identity, keep suggestions ephemeral, and persist only explicitly verified selections.
Peers without this optional capability retain existing pairing and manual-address flows.

## Failure outcomes

`./failure` owns the bounded execution failure snapshot shared by live execution and message
history. Messages carry explicit pending/success/error/paused status. A failed execution requires
a failure and a terminal message identity. Terminal persistence is either durable with message
and history revisions, or non-durable with a separate persistence failure. RPC authorization errors
and command receipts remain independent of execution outcomes.

`connection.hello.agentFailureVersion: 1` advertises this contract. New clients require it for Agent
access only; configuration and pairing retain their existing protocol. Old execution `error` fields
remain a compatibility projection. Old cached projections missing required fields are rebuilt from
a checkpoint. Unknown upstream causes are classified as `unknown`; wire snapshots validate the
versioned reason vocabulary without rewriting bytes used by checkpoint digests.

## Interaction and workspace additions

- Interaction summaries may declare `kind: question`. Legacy clients use `questionInputSchema`
  to read questions from the versioned input resource and can send approve, deny with an
  optional reason, or answer with question-keyed values. The host validates completeness
  against the current interaction. Question text keys must be unique.
- Workspace catalogs advertise `systemWorkspace`; creation accepts an explicit system or registered
  selection. The host owns directory resolution and returns the real workspace ID and kind.
- Legacy plain `decision` and `workspaceId` mutations remain accepted, including journal recovery.
  A request must choose exactly one form. New clients use the legacy forms for those existing
  operations and explicit forms for the additions; old catalogs do not imply system support.
- Command identity includes the full answer or workspace selection. Retrying with the same ID
  and different input is an idempotency conflict, never a replacement operation.

Agent catalogs optionally include `emoji` (nonempty Unicode text, at most 64 UTF-16 units).
It is display metadata, not a file path or URL. Omission remains compatible with older hosts;
clients keep their normal fallback. Image transfer is outside this field's contract.

### Local Agent avatars

`connection.hello.agentAvatarsVersion: 1` advertises `agent.avatars.read`. Local Agent entries
in `agent.agents.list` can include `avatar: { mediaType, lightDigest, darkDigest? }` alongside
`emoji`. Use `lightDigest` for both themes when `darkDigest` is absent. Under the Agent grant,
read `{ digest }` to receive `{ digest, mediaType, dataBase64, byteLength }`. Unknown digests
return `NOT_FOUND`. Verify the decoded byte length and SHA-256 before caching by digest.

### Declarative interaction forms

Desktop advertises `agentInteractionFormsVersion: 1` on `connection.hello`. Live events and
checkpoints carry the compact `toolName` and `hasForm` summary fields. Fetch a pending
interaction through `agent.interactions.get` to read its `form`; `agent.interactions.list`
returns compact entries with `hasForm` and `inputDigest` to stay within page byte budgets.
It is either an inline `InteractionForm` or `{ ref: ContentRef }`. For a reference, read all
pages of `agent.content.read` using its content ID and revision, verify the length and SHA-256,
then decode the UTF-8 JSON. The existing `input` field still carries the legacy tool input.

Render notices, preview blocks, fields, and actions in their supplied order. A stepper's
`steps` associate field IDs with each step. Use `labelKey` and any `labelParams` for known
translations, with `label` as fallback. Submit the form's `dismissActionId` when dismissal
is supported. `always` actions can run with empty or incomplete fields. `validate-required`
actions require the current form's required values and constraints to pass on Desktop.

Use `{ kind: 'submit', actionId, values? }` with the interaction's revision, execution ID,
and input digest. Field keys come from `fields[].id`. Text, numbers, and booleans use JSON
primitives. A single select uses an option value and a multiple select uses an array of
option values. A select with custom text also accepts `{ selected: string[], text?: string }`.
In `note` mode, text supplements selected options or supplies an answer by itself. In
`fallback` mode, text supplies an alternative to a selection. Send displayed defaults as
field values when accepting them.

Desktop verifies that the action belongs to the pending interaction and maps it to the
runtime's decision. Unknown actions, invalid values, and stale interaction preconditions
return a rejected command receipt with `CONFLICT`. Retrying a command ID with a changed
action or field value conflicts with its recorded identity. When the capability or form is
absent, clients can use the existing approval and question responses.

### Choosing a model at Session creation

A desktop advertising `connection.hello.agentSessionModelSelection` accepts `agent.models.list`
under the Agent grant. Supply the Agent ID, optional search text, and page parameters. Each choice
carries model and provider IDs and display names. The desktop applies its Agent model picker rules.
Pass the selected `{ providerId, modelId }` as `model` on `agent.sessions.create`. Creation rechecks
availability, rejecting a stale choice with `MODEL_UNAVAILABLE`, and commits the selection with the
Session. Omitting it follows the Agent default.
A changed selection requires a new command ID. Hosts without the capability support the existing
default creation flow.

### Message usage

`AgentMessage.usage` is an optional materialized summary. It carries nonnegative token counts,
cache/reasoning breakdowns, bounded per-currency costs and request counts, and completed runtime
durations. Absence means unknown, not zero. It deliberately excludes per-request accounting rows
and runtime span arrays. The message owns the snapshot, so history responses, message updates,
and checkpoint/replay use one schema. Older peers may omit it; no pairing capability gate changes.

The optional public model summary (`modelId`, `providerId`, `name`) is shared by message snapshots
and Agent catalog entries. A message records its producing model; the catalog records current
configuration (`null` for unconfigured, omitted for older hosts). Neither carries provider secrets
or requires the receiving device to have the model installed.

### Pairing addresses

`pairingQrSchema` accepts legacy v2 IP/port invitations and v3 invitations with complete
`endpoints` (`host`, `port`, `security`). `fixtures/pairing-qr.json` is also exercised by
Mobile's lightweight startup schema. Keep the fixture copy aligned when changing the wire contract.
`parseDirectEndpoint` accepts HTTP(S) input as an alias for WS(S), preserving TLS and explicit ports.
The fixed route remains `/v1/remote/connect`; advertised endpoints use `advertisedEndpointSchema`
to reject loopback and wildcard destinations.

## Task queries

The Agent export defines five read-only methods under the existing Agent grant:
`agent.tasks.list`, `agent.tasks.get`, `agent.tasks.runs.list`,
`agent.tasks.runs.get`, and `agent.tasks.content.read`. Types derive from the
public schemas; desktop task and Job services own their values. No additional
hello capability or stored task state is introduced. A host without these methods
returns method-not-found; clients must show unsupported access instead of an empty list.

Task lists accept an optional Agent and a nonempty `statuses` filter (`active`,
`paused`, `completed`, `missed`). Tasks with archived or missing Agents are
excluded before paging. Omission selects all statuses. Unknown Agent
filters return an empty page; hidden or missing task/run identities return `NOT_FOUND`.
Task status describes scheduling; a completed one-shot task does not imply successful execution.
Both list and detail include the configured `trigger` and the business task's
`updatedAt` timestamp. The latter is not limited to user edits or a new revision counter.

Run IDs identify Jobs across retries. Runs expose `queued`, `running`, `completed`,
`failed`, or `cancelled`; a cancellation request remains a separate flag until the
Job settles. Timestamps are persisted facts and remain null when absent, never
substituted with queue time. A cancelled run's `finishedAt` is when its stop was
requested, since job recovery may settle the Job only at the next launch.
Completed runs distinguish structured `executed`, `skipped`, and legacy `unknown`
outcomes. A result location
is `none`, a readable `session` belonging to the task's Agent, or `unavailable`.
Reused sessions do not promise an exact reply position. Existing session/message
methods read the result; job retention can expire independently of conversation history.
`summary` is a nullable excerpt of structured task output, capped at 200 UTF-16
units without splitting surrogate pairs. Malformed legacy Unicode is replaced;
absent or non-text results return null, never raw output serialized as JSON.
The excerpt does not determine the outcome; read the linked session for the full reply.

Pages default to 20 items, accept at most 100, and may be shortened for the wire
byte budget. Follow `nextCursor` until null. Cursors bind offsets to the method and
normalized filters; concurrent changes require a refresh and client deduplication.
Task and run ordering is `createdAt DESC, id DESC`.

Task detail retains the configured trigger, timeout, workspace selection and reuse
mode. `timeoutMinutes` is a nonnegative number of minutes; `0` means no timeout.
An omitted cron timezone means the host scheduler's timezone; clients use
`nextRunAt` rather than calculating a schedule. Prompts over 4,096 UTF-16 units use
`ContentRef`. Read at most 24,576 UTF-8 bytes per request, reassemble bytes before
decoding text, and verify the complete SHA-256. Both revision and content identity
must match the current prompt. On `REVISION_EXPIRED`, reload detail and restart.

Remote `agent.sessions.list` includes ordinary and scheduled-task conversations,
preserving existing mobile discovery without changing existing requests. Background
and trashed conversations remain excluded. Desktop ordinary topic lists retain
their own scope. Refresh from page one after a host upgrade to discover newly visible results.

Pass optional `taskId` to `agent.sessions.list` to page through a task's associated
conversations directly, including fresh and reused sessions after execution history
has been collected. `agentId` and `workspaceId` intersect with this filter. Missing,
hidden or non-Agent tasks and conflicting Agent filters return an empty page.
Only readable conversations belonging to the task's Agent are returned, with the
existing pinned-first ordering and byte budget. Restart pagination when changing
filters. This collection is independent of each run's `resultLocation` and the
task's current reuse target. Old hosts may reject `taskId`; do not silently drop
the filter and present unrelated sessions.

### Task mutations and execution controls

Seven task mutation and execution-control methods are exposed as durable
`commandId`-backed commands (`CommandReceipt`) under the existing Agent grant
without adding a new `connection.hello` capability flag (matching read-only Task
queries): `agent.tasks.pause`, `agent.tasks.resume`, `agent.tasks.run`,
`agent.tasks.runs.cancel`, `agent.tasks.create`, `agent.tasks.update`, and
`agent.tasks.delete`. All request schemas are strict (`z.strictObject`), require
`commandId`, and reject Desktop-private fields such as `channelIds` and
client-supplied `agentId` on by-`taskId` operations.

- `agent.tasks.pause` and `agent.tasks.resume` accept `{ commandId, taskId }` and
  settle receipts carrying `{ task: TaskDetail }`. Both enforce strict scheduling
  state transitions (`completed` and `missed` tasks reject with `CONFLICT`) and
  resolve task ownership on Desktop. Resuming requires an enabled local Agent
  (`TARGET_UNAVAILABLE` when disabled); pausing remains allowed on disabled local
  Agents.
- `agent.tasks.run` accepts `{ commandId, taskId }`. Desktop enters the per-task
  execution critical section shared with deletion and cancellation, atomically
  enqueues the manual run and records its queued audit row in one transaction, and
  returns the authoritative `{ taskId, runId }` in the command receipt so an
  immediate `agent.tasks.runs.get` read succeeds without racing.
- `agent.tasks.runs.cancel` accepts `{ commandId, taskId, runId }`. Desktop
  verifies task visibility, run ownership, and active job state before cancelling,
  returning `{ taskId, runId, disposition }` (`cancelled` or `timed_out`) or
  `CONFLICT` when the run is no longer active.
- `agent.tasks.create` accepts
  `{ commandId, agentId, name, prompt, trigger, workspace, timeoutMinutes?, reuse? }`
  and returns `{ taskId }`. Inputs are bounded by `taskNameInputSchema` (trimmed,
  1–200 UTF-16 units, no control characters or `__` prefix), `taskPromptInputSchema`
  (non-whitespace, 1–32,768 UTF-16 units), `taskTriggerInputSchema` (`cron`,
  `interval` with `1 <= ms <= 2_147_483_647`, or `once`), `workspaceSelectionSchema`,
  `taskTimeoutMinutesInputSchema`, and `taskReuseInputSchema` (`fresh` or `reuse`
  with optional nullable `sessionId`).
- `agent.tasks.update` accepts
  `{ commandId, taskId, expectedUpdatedAt?, name?, prompt?, trigger?, workspace?, timeoutMinutes?, reuse? }`
  with at least one mutable field and settles receipts carrying `{ taskId }` (matching
  `agent.tasks.create`, so volatile scheduler-derived fields such as post-rearm
  `nextRunAt` and `updatedAt` are never frozen in durable receipts; clients read the
  authoritative detail via `agent.tasks.get`). When `expectedUpdatedAt` is supplied,
  Desktop rejects stale edits (including after a bound conversation is archived and
  unbound) with `CONFLICT`. Existing Desktop `channelIds` subscriptions are preserved
  untouched, and paused tasks owned by disabled local Agents remain editable without
  arming execution.
- `agent.tasks.delete` accepts `{ commandId, taskId, deleteConversations? }` and
  returns `{ taskId, deleted: true }`. Active runs are cancelled; setting
  `deleteConversations: true` removes associated conversations or rejects with
  `CONFLICT` if a linked conversation is busy.

`timeoutMinutes` accepts `0` (meaning no timeout) or `[1..10080]` minutes (capped at
7 days); omission on `create` applies the host default and omission on `update`
preserves the existing value. All seven command methods encode canonical payload
identity (including `expectedUpdatedAt` on `agent.tasks.update`) independent of
`commandId`, so retrying a `commandId` with altered parameters produces an
idempotency conflict while exact retries and `agent.commands.get` return the
recorded durable receipt. No new `connection.hello` capability flag is added,
matching read-only Task queries: older hosts return JSON-RPC `METHOD_NOT_FOUND`
for unsupported methods while older v1 clients remain compatible without changes.

## Paged message summaries

`connection.hello.agentMessageSummariesVersion: 1` advertises the optional
`agent.messages.list` parameter `partsMode: 'paged'`. Only send this parameter
after observing the capability. Without it, responses retain complete `partIds`.

Paged responses contain `AgentMessageSummary` items: message identity, revision,
role, status and optional usage/model/failure metadata, with `partsMode: 'paged'`
and no `partIds`. Enumerate every part through `agent.parts.list` using the message
ID and revision, following `nextCursor` until null. An omitted index is not an
empty message. History and part revision checks remain unchanged.

`AgentMessageListItem` is the full-message/summary union. Summaries are list-only;
events, checkpoints and reducers still require complete `AgentMessage` snapshots.
Peers without the capability can request full message snapshots.

The first `agent.messages.list` page may also include `userTurnCount`, the exact count of
user messages on the session's active path, excluding the root and staged follow-ups. It
covers the entire history revision in either parts mode. Subsequent pages omit the count.

An indivisible list item over the response budget returns `RESOURCE_EXHAUSTED`
with `details: { kind: 'ITEM_TOO_LARGE', itemBytes, budgetBytes, retryable: false }`.
The same request and data cannot recover by waiting. Other resource-exhaustion
errors retain their semantics; legacy clients may ignore the additional details.

## Resumable Agent attachments

`connection.hello.agentUploadsVersion: 1` advertises prepare/get/resume/complete/cancel and binary DATA/ACK records.
Upload identity is scoped to device and Agent grant, independent of sockets and sessions.
A durable `committedOffset` is the only resume position. `resume` uses an idempotent resume ID
and expected writer epoch; old writers cannot advance a replaced upload. DATA carries raw bytes authenticated by Noise AEAD, with a durable ACK after each block.
Desktop computes the full-file SHA-256 before publishing a ready managed reference.
The optional `agentUploadChecksum: 'sha256'` hello capability supports independent source verification:
prepare fixes `checksumAlgorithm`, complete supplies `expectedSha256`, and ready returns the actual
`sha256`. A mismatch becomes durable failed state with `CHECKSUM_MISMATCH`; disk/publication errors
use `VERIFICATION_FAILED`. Changing a recorded digest or mode is an idempotency conflict.
Absent-mode uploads retain legacy behavior. New mobile hashes its retained immutable source natively
in parallel with normal DATA transfer; recovery compares the saved digest before resumed writes.

Limits: 1 GiB/file, 2 GiB/message, eight files, 1 MiB blocks and two outstanding blocks.
Staging expires after 24 hours idle or seven days total, with 4 GiB/device and 8 GiB/global
reservations. Upload permission and expiry are rechecked independently of message receipts.
Send accepts text, files, or both. Clients freeze the upload references in the durable send
command before submission and query that command's receipt after uncertain outcomes.
They must never replace expired upload references inside an already submitted command.

Uploaded file history uses a revision-bound content reference, never a desktop filesystem path.
Content pages are read under the current Agent grant and checked against the complete digest.

## In-flight follow-up queue and steering

The Agent export defines the in-flight follow-up queue and steering contract under the existing
Agent grant (`packages/remote-protocol/src/agent/followups.ts`). No new `connection.hello`
capability flag is added; clients rely on additive follow-up fields and events
(`sessionSchema.followups` and `session.updated`) and JSON-RPC `METHOD_NOT_FOUND` on older hosts.
Session snapshots carry an optional bounded `sessionSchema.followups` summary
(`revision`, `count`, `paused`, `persistence: 'durable' | 'memory'`, `canPause`, `canSteer`)
without leaking queued message bodies, attachments, or internal host identifiers.

Read queued items with `agent.followups.list` (`{ sessionId, cursor?, limit? }`), which returns
a page of `AgentFollowupItem` entries (`followupId`, `revision`, `text`, `attachments`,
`state: 'queued' | 'editing' | 'sending'`) alongside `queueRevision`, `paused`, `persistence`,
`canPause`, and `canSteer`. Six durable `commandId`-backed mutations manage the queue:

- `agent.followups.enqueue`: stages text and/or uploaded `attachments` (`uploadReferencesSchema`)
  with optional `selectionId`, `mode: 'queue' | 'steer'` (default `'queue'`), and
  `expectedExecutionId`. Requires an active execution (idle sessions submit via
  `agent.messages.send` with `expectedIdleRevision`); `mode: 'steer'` requires `canSteer: true`
  on the active execution and rejects with `CONFLICT` otherwise. Applied receipts carry
  `userMessageId` to correlate the eventual user message and clear or link `selectionId` presence.
- `agent.followups.steer`: promotes a queued item into the active execution, guarded by
  `followupId`, `expectedRevision`, and `expectedExecutionId`, and revalidated against the active
  execution and native steer capability at dispatch admission.
- `agent.followups.edit`: updates queued `text` and/or attachments (`retainAttachmentIds`,
  `addAttachments`), guarded by `followupId` and `expectedRevision`, rejecting empty results with
  `CONFLICT` and enforcing the aggregate per-message attachment count (8 files) and total byte
  (2 GiB) budget across retained and newly added attachments (`RESOURCE_EXHAUSTED`).
- `agent.followups.reorder`: applies a permutation from `expectedOrder` to `order`.
- `agent.followups.withdraw`: removes a queued item by `followupId` with optional `expectedRevision`.
- `agent.followups.setPaused`: toggles queue drain with optional `expectedQueueRevision`; requesting
  `paused: true` when `canPause: false` returns `CONFLICT` with `details.code: 'PAUSE_UNSUPPORTED'`.

Queued attachment metadata (`followupAttachmentSchema`) exposes only opaque `attachmentId`,
`filename`, `mediaType`, and optional `byteLength` / `sha256`—never host filesystem paths or
internal URLs. Staging or mutating follow-ups emits `session.updated` with the updated `followups`
summary without advancing `historyRevision` until a follow-up is promoted into conversation history.

All added schemas use `.looseObject()` and optional fields (`sessionSchema.followups`), preserving
v1 backward compatibility: older clients ignore the summary and continue using existing
`agent.messages.send` flows, while newer clients rely on additive follow-up fields/events and
JSON-RPC `METHOD_NOT_FOUND` on older hosts rather than a new `connection.hello` capability flag.

## Cross-session attention and catalog sync

Cross-session attention discovery and incremental catalog sync extend the existing Agent grant
through `agent.attention.list`, `agent.catalog.sync`, and optional
`sessionSchema.pendingInteractionCount`. No new `connection.hello` capability flag is added:
these methods and any future attention/catalog subscriptions are opt-in, and older hosts return
JSON-RPC `METHOD_NOT_FOUND` for unsupported methods. This v1 extension is strictly pull-based:
`agentNotificationSchema` remains closed (`agent.events` and `resetRequired`) and hosts emit
zero unsolicited catalog or attention notifications. Connection-wide push notifications are
deferred to protocol v2 (#26918).

`agent.attention.list` accepts optional `agentId`, `kinds` (`interaction` and/or `execution`),
and standard page parameters. It returns `catalogEpoch`, `catalogRevision`, `attentionRevision`,
and a byte-budgeted page of discriminated `attentionItemSchema` entries: pending
`interaction` items carry compact `interactionSummarySchema` snapshots directly answerable via
`agent.interactions.respond` without subscribing to the session (read full input or form via
`agent.interactions.get` when needed), followed by active foreground `execution` items. Page one
(when `cursor` is omitted) includes `summary: { pendingInteractionCount, activeExecutionCount }`.

`agent.catalog.sync` accepts optional `catalogEpoch`, `sinceRevision`, and `agentId`, returning
current revisions, `changed`, affected `domains` (`agents`, `sessions`, `attention`), live
`pendingInteractionCount` and `activeExecutionCount`, optional `changedSessionIds` (bounded to
256 IDs), and `truncated`. Unchanged revisions return `changed: false` and empty `domains` in
O(1) memory lookups; missing or mismatched `catalogEpoch`, invalid `sinceRevision`, or history
overflow returns `truncated: true` so clients perform a full refresh.

`sessionSchema.pendingInteractionCount` exposes the per-session deduplicated pending approval
count without bumping `historyRevision` when approval state changes. Approvals with `'message'`
presentation present in both the live registry and persisted SQLite parts are deduplicated by
approval ID so each counts and appears once; desktop-only `'application'`-presentation approvals
are excluded. Because `pendingInteractionCount` is optional and older hosts return JSON-RPC
`METHOD_NOT_FOUND` for `agent.attention.list` and `agent.catalog.sync`, v1 clients and hosts
without these methods retain existing per-session flows unchanged.

## Session lifecycle and organization

Remote Session lifecycle and organization methods reuse the existing Agent grant without adding
a new `connection.hello` capability flag: `agent.sessions.update`, `agent.sessions.delete`,
`agent.sessions.restore`, and `agent.sessions.setWorkspace`, together with `search` and
`inTrash` filters on `agent.sessions.list` and additive `sessionSchema` metadata.

`sessionSchema` adds optional `pinned`, `completedAt` (ISO timestamp or `null`), `linkedSource`
(`'scheduled' | 'channel'`), `lastActivityAt`, and `deletedAt` (present only for trashed
sessions). Because `sessionSchema` uses `.looseObject()`, older v1 peers ignore additive
metadata in lists, checkpoints, and `session.updated` events. Clients rely on additive field
presence and JSON-RPC `METHOD_NOT_FOUND` on older hosts that do not implement the new methods.

- `agent.sessions.update` is a direct idempotent RPC taking `sessionId` and at least one of
  `title` (Unicode text, at most 255 UTF-16 units), `pinned`, or `completed`, returning
  `{ session }`. Pin-only and completion-only updates preserve `updatedAt`; title edits mark the
  name as manually edited. Missing, trashed, background, and orphan sessions return `NOT_FOUND`.
- `agent.sessions.setWorkspace` is a direct idempotent RPC taking `sessionId` and explicit
  `workspace` (`{ kind: 'system' }` or `{ kind: 'registered', id }`), returning `{ session }`.
  Workspace switching is allowed only on empty sessions; non-empty sessions return `CONFLICT`,
  unknown or spoofed workspaces return `NOT_FOUND`, and paused lifecycle writes return
  `TARGET_UNAVAILABLE`.
- `agent.sessions.delete` and `agent.sessions.restore` are durable `commandId`-backed commands
  taking `{ commandId, sessionId }` and returning `CommandReceipt`. Retrying a `commandId` with
  a different `sessionId` returns `IDEMPOTENCY_CONFLICT`. `agent.sessions.delete` performs
  Recycle Bin soft-delete only (permanent purge remains Desktop-only) and returns `deletedAt` in
  its applied receipt; busy sessions reject with `CONFLICT`, paused lifecycle writes reject with
  `TARGET_UNAVAILABLE`, and missing, trashed, background, or orphan sessions reject with
  `NOT_FOUND`. `agent.sessions.restore` restores a trashed conversation whose owning Agent is
  active and rejects active, missing, background, orphan, or archived-Agent sessions with
  `NOT_FOUND`.
- Deleting a session evicts its active remote journal and sends
  `agent.subscriptions.resetRequired` with reason `RESET_REQUIRED` to active subscribers.
  Subsequent subscribes fail with `NOT_FOUND` until restore, after which subscribing begins a
  fresh `streamEpoch`.
- `agent.sessions.list` accepts optional `search` (Unicode text, at most 256 UTF-16 units,
  matching session name and description) and `inTrash` (boolean). Combining `inTrash: true` with
  `taskId` returns an empty page. Orphan (missing-Agent) and background sessions remain excluded.

## Agent details and runtime controls

The Agent export defines six direct, idempotent RPCs under the existing Agent grant
(`packages/remote-protocol/src/agent/controls.ts`): `agent.agents.get`,
`agent.agents.updateControls`, `agent.sessions.setModel`, `agent.sessions.setEffort`,
`agent.sessions.setConfigOption`, and `agent.sessions.prepareControls`. No new
`connection.hello` capability flag is added; clients rely on additive response field
presence and JSON-RPC `METHOD_NOT_FOUND` on older hosts. These methods are desired-state
queries/mutations without `commandId` receipts so routine control changes do not consume
the per-device command receipt budget.

Catalog and session snapshots gain optional backward-compatible fields:
- `agent.agents.list` items may include `agentType`, `presetId`, `modelDefaultKind`
  (`explicit`, `native-default`, `unconfigured`), and `permissionMode`.
- `agent.models.list` (`modelOptionSchema`) may include `source` (`cherry`, `local-native`),
  `iconModelId`, `providerIconHint`, `effort` (`controlId`, `options`, `defaultValue`),
  `serviceTier` (`default`, `options`), and `capabilities`.
- `agent.sessions.create` accepts optional `effort: { controlId?, value, modelId? }`.
- `sessionSchema.controls` carries the active `model`, `modelOverride`, `modelSelection`,
  `permissionMode`, `reasoningEffort`, `serviceTier`, `localState`, `effort`, and bounded
  `configOptions` (up to 16 options, up to 32 choices each, with `configOptionsTruncated`).
  `agent.sessions.list` omits `controls` to stay within page budgets; `agent.sessions.get`,
  checkpoints, and `session.updated` include `controls` compacted to at most 6 KiB UTF-8 so
  event batches stay within 16 KiB. Control-only updates do not bump `historyRevision`.

### Risk confirmation, redaction, and compatibility

- **Runtime parity & validation**: `agent.sessions.prepareControls` warms ACP sessions and returns the
  current `{ session }` immediately for built-in (`claude-code`, `pi-durable`) and non-ACP Local
  (`claude`, `codex`, `cursor`) sessions without bumping `historyRevision`. `agent.sessions.setEffort`
  routes built-in sessions to agent `reasoning_effort` (`controlId: 'reasoning_effort'`), connected
  and cached ACP sessions to `setLocalThoughtLevel`, and idle non-ACP Local sessions to validated
  session overrides. `agent.agents.updateControls` rejects `model: null` on built-in agents with
  `CONFLICT` (built-in sessions may still pass `model: null` to `agent.sessions.setModel` to inherit
  the agent default).
- **Risk confirmation**: Enabling full-access permission mode (`bypassPermissions`) via
  `agent.agents.updateControls` requires `confirmedFullAccess: true`. Applying a risky choice
  (`requiresConfirmation: true`) or matching a boolean `confirmationValue` via
  `agent.sessions.setConfigOption` requires `confirmedRisk: true`. Missing confirmation returns
  `CONFLICT` with `{ confirmationRequired: true }`. Busy sessions reject control writes with
  `CONFLICT`; async handlers recheck the Agent grant after awaits.
- **Secret and path redaction**: `agentDetailSchema` exposes only allowlisted metadata.
  `agentLocalRuntimeSummarySchema` carries `enabled`, `protocol`, `presetId`, `presetName`,
  `supportsGatewayModels`, and `supportsSessionRestoreCheck`—never environment variables, CLI
  arguments, executable overrides, account credentials, or host filesystem paths. `instructions`
  are bounded to `AGENT_INSTRUCTIONS_MAX_BYTES` (16 KiB UTF-8, setting `instructionsTruncated`
  when trimmed), and `mcps`, `skills`, and `knowledgeBases` each cap at 200 `{ id, name, enabled }`
  entries.
- **v1 backward compatibility**: All new catalog, model, and session fields are optional inside
  `.looseObject()` schemas. Older hosts without these methods return JSON-RPC `METHOD_NOT_FOUND`
  and omit the additive fields, while clients retain existing Agent list, model selection,
  session creation, and event/checkpoint recovery behavior.
