# Pi Durable desktop integration

`PiDurableRuntimeDriver` registers the `pi-durable` Agent type. Its driver owns one `agent-runtime-pi-durable` backend per native store. Connections borrow root accesses and own their observations and child projections.
Main uses the Pi Durable adapter for native execution, behavior events and thread state.
`DurableBackend` provides shared settings and output storage. Each thread resolves its current root for
models, permission mode, approvals, questions, verification and observations.

## Host services

The connection reuses Pi's gateway model binding, behavior host, Main approval gate,
shell configuration and tool rendering. Each native provider call passes protocol request/event objects to Cherry's
gateway in process, which owns upstream credentials and billing without an internal HTTP/JSON/SSE round trip. Root and child bindings share
the backend model registry and are restored before native execution resumes. Each binding uses its own native provider registration, preserving other models' routes,
request options and usage callbacks even when their Cherry Provider is the same.
For roots and children, the gateway binding (`gatewayModelBinding.ts`) relays typed
transport failures from Cherry's AI execution layer (using `ProviderConfig`-compatible protocols:
`anthropic-messages`, `openai-completions`, `openai-responses`, and `google-generative-ai` over in-process
object transports, while recording the serving route so signed thinking blocks survive reopening and
foreign history strips stale replay state). That layer sets the retry budget and delay for
resets and interruptions, and keeps planning attempts while the network is explicitly offline or
suspended. Other eligible upstream failures use `ai-retry` before content. The Harness persists each
retry plan, handles cancellation, and resumes the original run with its committed tool results. Partial
output stays in history as an aborted attempt and is excluded from subsequent model context. A final
failure retains its upstream error. Reopening also resumes generation interrupted by host exit.

`durableDesktop.ts` installs native coding tools (wrapped by `piCodingToolWrappers.ts` for common cross-harness argument aliasing, loud missing-argument errors, bounded edit diffs, write line/byte summaries, shell `\r` progress-bar collapsing, and 1/3 head + 2/3 tail shell truncation), codemode and tool search, Cherry's
prompt (`cherry.desktop` for roots and `cherry.desktop-child` with only workspace `project_context`,
`cwd` and the user's local `current_date` for isolated subagents) and selected skills. Non-forked subagents use `childAgentConfig` by default
(clearing `instructions` with `null`), while `fork: true` children and Agents with
`configuration.subagent_context: 'inherit'` keep the parent's `agentConfig`. A task run session also installs
`cherry.task-result`, whose `onYield` hook asks once more when the final answer is not the run result JSON;
only the root gets it, since a child answers its parent. For an Agent with a sandbox
overlay, `durableSandbox.ts` runs `bash` calls through the MXC shell sandbox when it is available; see the
[Shell sandbox](../../../../../docs/dev/references/ai/tool-approval.md#shell-sandbox) reference.
`durableMcp.ts` connects Cherry-selected MCP servers through
linked transports in parallel. External MCP catalog warming in `piConnectionSignature.ts` is bounded via
`warmAgentMcpToolCatalogs(..., { timeoutMs })` (default 200 ms; 10 s for legacy `legacy-dsh:` rules) so slow
or unreachable servers never stall desktop startup; servers still warming mount as `ToolNamespace.pending`
namespaces and continue connecting in the background. `durableMcp.ts` subscribes to
`McpCatalogService.onToolsCacheUpdated` and each pending server's warm promise settlement, updating
`cherry.mcp` live (preserving sibling target references for `piToolGate` and filtering late-arriving
disabled tools) while `DurableBackend` forwards live desktop registry updates into the shared Harness
registry via incremental `syncRegistry` diffing. Parked codemode calls wake as soon as a pending server
connects or settles empty/failed, `tool_search` notes still-connecting namespaces, and `desktop.reconcile`
absorbs hot-synced external tool updates without rebuilding unless structural inputs (such as server
instructions or server config) change. Ordinary MCP tools start deferred; `tool_search` can find and load them
for direct model calls. Scripts can discover and call them through native codemode before
and after loading. `automation` stays offered upfront, and nested calls still pass the shared approval gate. The server's explicit read-only annotation controls native replay eligibility.
Both MCP paths require a matching check from the Main gate. A restart that resumes directly at
execution without that check requires a fresh call.

Every later turn replays tool images, so their size is bounded across layers. The gateway binding registers each model with
`inputLimits.images.resize` (`PI_TOOL_IMAGE_RESIZE`: 1 MiB raw bytes / ~1.33 MiB base64, 2000 px edges), which `read` fits file images to
via `createNodePiImages()` (`@earendil-works/pi-durable/images/pi-images/node`) before they enter the transcript. MCP and computer-use screenshots are not refitted: their click coordinates refer to the
captured pixels, so the native `fit-images` extension is deliberately not installed. Instead, `cherry.media` and `cherry.image_offload` (`durableMediaExtension.ts`) use `outboundMediaBudget.ts` to project switched-model non-vision downgrades, apply two-zone compression, and commit immutable `ContextEdit` replacements for oldest historical images over budget while preserving original transcript entries and UI views; `apiGateway/utils/imageHistoryBudget.ts` remains as a stateless body-limit fallback for external CLIs.

Approvals, questions, model selection, summaries and large output storage use existing
host services. Host calls resolve the native ownership tree to a product root. Model options and trace, usage, approvals, questions and attendance stay root-scoped. Each root selects its own named extensions, MCP transports, skills and execution environment. Host resources remain backend-owned while retained work can still use them. Each root stores its non-secret request selection in a native conversation document. Before shared recovery starts, roots with unfinished tasks acquire their Main connection and projection consumer; sibling opening cannot silently resume them with default parameters or without a transcript writer. No additional interaction table or AI SDK model port is introduced.

Outside a sandbox, shell calls use the [terminal adapter](../terminal/README.md) through the native execution environment. Executable-and-argv calls remain literal; filesystem operations keep the original environment. The adapter preserves per-stream UTF-8 decoding, cancellation, actual exit results and full-output spill files. Bash background receipts and persistent terminals remain distinct from completed fresh commands.

## Telemetry

The backend supplies Pi's native `HarnessOptions.telemetry`. Durable owns submission and task-phase
spans, including tool identity, outcomes, committed-entry events and replay links. Cherry bridges
them to its existing developer-mode OTel provider and viewer. Native persisted carriers freeze the
initiating session and parent across recovery; roots without carriers remain untraced until a new
traced submission. Gateway SDK calls inherit the native phase parent through the typed in-process call context.
Pi model spans are suppressed because the SDK already records the request and usage; upstream HTTP tracing
retains wire bodies and the gateway remains the sole billing writer.

## Storage and projection

`durableContext.ts` selects and reserves the backend and branch in one database
transaction, without opening native storage. `durableNativeContext.ts` resolves
backend files through the central path registry. Its strict loader verifies native
identity without changing Cherry's binding state; explicit recovery confirms the
corresponding database binding.
`agent_durable_store` and `agent_session_context` bind product sessions to native
SQLite storage and conversations. Native backend and conversation markers repair an
interrupted association write without guessing by history or replacing a missing store.
Creation refuses if the reserved target path or `-wal`/`-shm`/`-journal` sidecars
already exist, initializes SQLite directly at that final UUID path, and binds the
store after commit (cleaning up files created by a failed attempt so the reservation
stays retryable). Reopening checks required schema tables (`sqlite_master`), metadata,
and backend identity without creating or replacing a SQLite file, reconciling valid
`creating` residue into `bound`. When a new turn encounters a missing, corrupted,
schema-incomplete, or identity-mismatched store, a non-file occupant, stale sidecars,
or unusable `creating` residue, the driver detaches the lost branch binding, releases
any detached staged follow-ups as retryable `paused` user messages, and opens a fresh
store on a new UUID path.
The [Session history reader](../../../../../docs/dev/references/ai/agent-session-runtime.md#first-submission-without-native-history)
supplies the selected branch's reference context.

Pi Durable owns its transcript, task graph, submissions and behavior records. Product
messages retain display history. For a branch without previous native input, the Session host
supplies that branch's history as model-only reference context before its first input. The driver
initializes a passive native reference entry separately from command text, using native request-ID
deduplication across reopening. Initialization starts no model run and stays out of product
projections and behavior-authorizing user history. Both ordinary submissions and autonomous goal
rounds receive it. This creates no source-message entries or historical checkpoints; fresh bindings
capture the selected product position, and subsequent input uses native history. The root adapter
captures one source for structural reconciliation. Main's `RootMessageProjection` accepts live part
operations and supplies the reply body when it is read. Every child has an independent `ChildThreadProjection`,
archive and shared `ai.projection.*` subscription. Parent parts contain task metadata
and navigation, not the child's streamed body. Accepted child text remains the user's
text even when shared behavior wraps its native input.

Input placement reserves attribution before a model call. Each native answer is
associated with its product input once; later snapshots and autonomous child-result
turns do not repeat a prior input's response association.
The adapter delivers content, input outcomes and ended-run membership from one native revision.
When a run fails and the native inbox retains its follow-ups, Main settles the failed reply
immediately. The composer keeps showing the retained inputs in the queue.
Successful submission answer positions become `run-checkpoint` events, addressed through the
stable product input association. Main resolves the owning Run, including deferred placements
and already saved replies. Overall foreground settlement does not overwrite this precise answer
position. Pending-reply recovery reads the same native answer and commits its checkpoint with the restored body.
The connection consumes that batch; it does not poll pending inputs or infer completion from idle.
It reports an input only when its state changes and reconsiders a child's status and release on
snapshots, activity changes and input changes.
The connection sends the input outcomes with the retained run boundary, including when another native
run continues the foreground execution. Main combines the outcomes by input ID for the owning reply
and reads any missing terminal outcome from its bound Durable context before settling.
An `aborted` outcome, including one caused by user Stop, settles the reply as paused; `failed` and
`unanswered` outcomes report an error carrying their native reason.
A message sent while native work runs is submitted with Durable's `follow-up` busy policy and
persisted at once. The Work composer sends it immediately instead of holding it in its follow-up
dock, when the connected runtime exposes its durable follow-up operation; the dock shows the native waiting order. Durable places it at the next run
boundary, in the same batch as the preceding answer. The connection announces the placement with
`run-started` after that batch's projection, so the preceding answer stays in its reply and Main
opens a new one. The event marks the placement as a follow-up: Main holds it while the previous reply
is still starting, so it never joins that reply, while steers placed into the running turn still share
its continuation. At a same-commit handoff, Main settles the preceding reply through its input
outcomes and carries the stream into the new reply. A follow-up whose submission fails before it
reaches Durable moves to Main's queue.
The composer opens an edit after Durable marks the waiting input as editing. The native boundary can
place earlier follow-ups and waits at this item. Save checks the editing window's token and the
captured revision, then updates the content and clears the mark in one native commit. Desktop
projection reconciles parts and file references in one transaction, and startup recovery reads the
same record. The run uses the knowledge-base authorization of its native connection.
Product snapshots and headless policy stay on the Main session entry under the input ID, including
unknown admission across connection replacement. The successor reconciles the original binding
without resending, while generation checks reject stale callbacks.

The connected Composer invokes thread `compact()` while idle. Main holds the session
until the native task settles and any summary submission is placed. The operation
creates no chat input or reply. Automatic compaction can still attach its committed
summary marker to the current reply.

## Stop, close and reopen

- User Stop calls `interrupt()` and keeps the access open. It records the shared stop policy,
  cancels the native foreground scope and stops running background children. The same native commit
  records the stop intent and pauses waiting follow-ups in `pi.inbox`. Those inputs stay in queue order
  with their original submission IDs across reopen. Users can edit, reorder, withdraw or resume them.
  An unconsumed steer can still be aborted and shown as not sent. The connection emits
  `stop-confirmed` after the stopped turn's terminal event. The next explicit send reuses the access
  and can start while older follow-ups remain paused. An unconfirmed stop, including a native interrupt that never
  returns, closes the access after 20 seconds. If Durable completed or failed the input before the stop
  landed, Main replaces the paused reply with that outcome. When that outcome arrived before Stop
  registered, Main reads it from Durable's input record. A reply that a background run continued after
  its input ended stays paused. Deliveries receive one terminal event for the stopped reply.
- A gap is followed by a recovery snapshot. A failed child projection write is logged and
  reattaches that child from a fresh native snapshot. The backend error hook carries diagnostics
  only: it is logged and neither ends a turn nor closes a root.
- Releasing one root does not shut down its peers. Final backend release closes and joins the native scheduler without marking ordinary
  unfinished root work cancelled. It awaits observation queues and in-flight callbacks before
  flushing child archives; observation detach and access release happen last. Backup uses the
  same write barrier and holds new input until resume. Each child has one connection-owned
  access/projection record; failed attachment can retry, and failed final flush retains its writer.
- Reopening restores the same backend and conversation, rebinds child models, applies
  shared `onOpen`, then resumes the scheduler. Shared policy disarms goals and stops
  interrupted background children; shutdown is not a promise to resume every child.
- After an unclean exit, a placed input without an outcome resumes on reopen. The connection
  names it in `recoveredInputId`, and its output continues the reply Main linked to that input
  when it opened it (`reply_id`); queued inputs are saved before their replies, so row ancestry
  cannot identify that reply. A queued input that has no reply yet gets a new one. Follow-ups
  still queued are placed and answered after it when their queue is running. A pending reply whose input already has a
  Durable outcome is rebuilt from committed entries with that outcome; a reply already stored
  with a terminal status is not rebuilt. At startup Main reads terminal native evidence by the original input and
  commits the recovered body to the corresponding product Run. The driver owns one scheduler per
  physical store with unfinished work. It installs the affected roots and child writers before
  resuming and keeps unresolved stores eligible for another recovery. Interactive follow-up admission
  records a pending conversation update in the native transaction. Startup reads those request IDs
  even when the store has no execution work. It publishes placed inputs, discards explicitly removed
  drafts, and restores interrupted inputs that qualify as unsent. The desktop retires the ID after the
  product transaction succeeds. A cold session open
  checks any saved input left before native admission against its original binding.
- Closing a child panel only detaches its projection subscription.

Background continuation keeps one child identity. Independent continuation of an ended
foreground child is rejected because native ownership remains attached to its tool task.
Successful foreground completion carries a backend/conversation/entry checkpoint from the same committed observation batch. Fork creates an ownerless conversation in that store through the public native transaction API; retained ancestors support older checkpoints. Cold forks use a Session without enabling a scheduler, serialized against live owner creation and shutdown.

Native fork creation and its new product-context identity commit together. The operation journal records that identity before native preparation; replay reconciles it instead of duplicating the fork. Product session, messages and bindings publish atomically afterward. Failed publication leaves an identifiable inert native orphan because the SDK has no public conversation deletion API. Neither rollback nor source deletion removes shared native ancestry. Edit and resend keeps the existing sibling-message branches. Noninitial edits publish the native fork's context identity, input and checkpoint mapping atomically; first-input edits reserve a fresh empty backend/context. Recovery uses the prepared context identity because numeric native IDs may repeat across stores. File rewind and `vcc_recall` remain unavailable.

### Native SQLite schema migration contract

`src/main/ai/agentSession/durableStoreMigration.ts` is the sole owner of Pi Durable native SQLite schema upgrades (`MIN_MIGRATABLE_DURABLE_SCHEMA_VERSION` through `EXPECTED_DURABLE_SQLITE_SCHEMA_VERSION`, currently v3). Every upgrade follows five invariants enforced by `durableStoreMigration.test.ts`:

1. **Strict `openExisting` boundary**: `SqliteStorage.openExisting` never creates tables or runs migrations; only `migrateDurableStoreIfNeeded` invokes `SqliteStorage.open` on existing stores.
2. **Ownership before writes**: legacy stores (`1 <= version < current`) must pass read-only `cherry.runtime-backend` v1 marker verification before any write handle opens, so swapped or unmarked legacy files remain byte-identical.
3. **Per-store serialization**: concurrent opens of the same legacy store path queue on one in-process migration chain so boot recovery, lookups, and session opens do not race on `SQLITE_BUSY`.
4. **Explicit zero-write opt-out & fail-closed future versions**: strict read-only probes (such as `compactDurableStore.ts`) pass `{ migration: 'forbid' }` and receive `DurableStoreMigrationRequiredError` without touching disk; stores with `version > current` fail closed without writes.
5. **Upgrade gate**: when `@earendil-works/pi-durable` bumps `CURRENT_SQLITE_SCHEMA_VERSION`, `durableStoreMigration.test.ts` fails until `EXPECTED_DURABLE_SQLITE_SCHEMA_VERSION`, the `compact.js` patch fingerprint, `verifyLegacyBackendOwnership`, and a frozen legacy-version migration test are updated together.

### Closed-store compaction

After a noninitial edit commits, the driver tries to compact the shared store. The periodic orphan sweep retries claimed stores after reclaiming unclaimed files. Rollback leaves native data alone. A pending assistant with an explicit edit reservation uses that context on dispatch.

`compactDurableStore.ts` maps product claims to the schema-aware retention API exported by Cherry's local `@earendil-works/pi-durable` patch (`storage/sqlite/node`). Cherry accepts only settled schema-v3 stores (unopened legacy schema-v2 stores are deferred until ordinary open migrates them to v3 after verifying backend ownership); the patched helper checks the expected table and column fingerprint and builds the retained copy, deferring unknown schemas. Unresolved native work, recovery hints, missing identities, a rollback journal or a nonempty WAL defer the copy. A settlement probe can leave an empty WAL and shared memory. The driver accepts regular files in that state.

The rebuild keeps the [edit prefix and surviving claims](../../../../../docs/dev/references/ai/agent-session-fork.md#edit-and-resend-within-a-session), follows fork and owner dependencies, and preserves retained document revisions, record IDs and allocation counters. If records can be dropped, the patched helper copies the retained rows to a fresh SDK database. The driver verifies identities and checkpoints, closes the destination without sidecars, fsyncs the destination and rechecks the product snapshot before swapping only the filename. The filename swap is checkpointed before the old file is deleted; a failed or interrupted cleanup leaves unreferenced `.sqlite`/sidecar files for the periodic orphan sweep to reclaim after a freshness gate. Repeated sweeps remember unchanged store file signatures and do not reopen them.

## Verification

`PiDurableRuntimeConnection.native.test.ts` uses the real runtime and SQLite with a scripted
provider. It covers approved argument edits, question answers, incremental output,
native identity on reopen, independent background output and continuation, late steer
attribution, repeated snapshots, the difference between stop and shutdown, Stop without
closing, resynchronization after a child projection fault and after a root observation overflow, a
backend diagnostic that leaves the turn and its access running, naming the input that reopening
resumes, and native follow-up admission: placement after the preceding answer, a send during running
work, Stop with a paused queue, a submission that throws and answering after reopen.
`AgentSessionRuntimeService.projection.test.ts` covers continuing a resumed input, outcome rebuilds,
the Stop/completion race in both orders with one terminal event, Stop on a background continuation, a
native interrupt that never returns, placed follow-ups getting their own replies in Main, including
one placed before the previous reply opens, and withdrawn input; `recoverSessionDeliveries.test.ts`
covers boot delivery recovery, including a Session that cannot connect.
`durableMcp.test.ts` runs an actual linked MCP server through the native tool loop.
The storage and child-projection suites cover strict reopen, interrupted binding
recovery and asynchronous archive reconciliation.
The desktop connection suite verifies continuation from retained branch messages after
losing a branch binding, bound store, or conversation, and ordinary native reuse after reopening.

`tests/e2e/smoke/piDurableTurnAuthority.test.ts` runs the built Electron app against a local mock
provider: a queued follow-up, steer, Stop with subagent content and the next message, and killing
Main mid-turn. Run it with `pnpm test:e2e tests/e2e/smoke/piDurableTurnAuthority.test.ts` after the
[e2e prerequisites](../../../../../tests/e2e/README.md). Live providers stay unverified.
