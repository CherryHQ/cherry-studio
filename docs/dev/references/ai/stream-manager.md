---
description: AiStreamManager active-stream registry — listener fan-out, reconnect replay, abort, steering, and persistence triggers
sources:
  - src/main/ai/streamManager/AiStreamManager.ts
  - src/main/ai/streamManager/pipeStreamLoop.ts
  - src/main/ai/streamManager/context
---

# AiStreamManager

## What it is

`AiStreamManager` is the Main-process **active-stream registry** and the
broker for every stream event. It owns the full life cycle of an AI
streaming reply — from command admission until the assistant turn finishes
persisting — including multicast fan-out, reconnect, abort, steering
(queue + yield + continuation), and persistence triggering.

The renderer no longer holds a direct reference to the stream. Closing a
window does not abort the stream; it continues on Main and persists
normally. Returning desktop views attach to the current message projection. Raw-stream clients may still attach to bounded chunk replay.

**Key: `topicId`.** A topic has at most one active stream at a time;
"streaming" is one phase of a topic, and every subscriber on a topic is
equal — there is no "owner" window.

## Why it exists

v1 ran the stream lifecycle, fan-out, and persistence on the **renderer**,
which produced three structural bug classes:

- **Window-bound lifecycle** — unmounting the chat (topic switch, window
  close, route change) cancelled the transport stream, which aborted the
  upstream request and dropped the in-flight reply.
- **No reconnect** — `reconnectToStream()` always returned `null`, so
  returning to a topic lost live progress until the row hit the DB.
- **Renderer-owned persistence** — the DB write lived in the renderer, so a
  crash/close between stream-end and commit lost the reply.

**Goal:** move stream lifecycle, multicast fan-out, and persistence to Main;
the renderer's job is applying message patches and rendering views. The sections below are the
reference for that Main-side design.

## Architecture

```text
Renderer commands → ai.stream.open/abort → AiStreamManager
Renderer views    → ai.projection.attach/detach
                           ↑ snapshots / message patches
AiService → one AiStreamSource per execution
  chunks   → pipeStreamLoop → readUIMessageStream → CherryUIMessage
  messages → pipeMessageStream → baseline / structural snapshot or one part change
  snapshot → TopicMessageProjection + content.snapshot listeners
  part → TopicMessageProjection + content.part listeners
  chunks / host controls → onChunk listeners
Terminal: PersistenceListener → projection and other notifications → cleanup
Child owner: independent native observation/archive → shared projection delivery
```

## Pub/sub model

The manager is a broker: one set of producers feeds it, one set of
consumers subscribes. The system uses the observer pattern, and splits
dispatch into two semantically distinct channels based on **payload
volume × audience width**.

### Producers

| Producer | Events | Source |
|---|---|---|
| `StreamExecution` loop | `UIMessageChunk` (per-chunk delta) | `AiService.streamText`'s `ReadableStream` |
| `AiStreamManager` (state machine) | topic-level status transitions | `send()` → `pending`, first chunk → `streaming`, three terminal handlers → `done` / `error` / `aborted`, `awaiting-approval` on `tool-approval-request` |

### Consumers

| Consumer | Events | Subscription |
|---|---|---|
| `TopicMessageProjection` | accumulated messages + post-persistence terminal | manager-owned; desktop views use `ai.projection.attach` |
| `WebContentsListener` | raw chunk + terminal | explicit legacy `attach` → `ActiveStream.listeners` |
| `PersistenceListener` | terminal | built by the provider and added in `send()` |
| `TraceFlushListener` | terminal | built by chat / agent-session turn owners and added in `send()` |
| `ChannelAdapterListener` / `SseListener` | chunk + terminal | caller injects into `send()`'s `listeners` |
| UI indirect consumers (sidebar indicators, …) | topic status | `useSharedCacheValue('topic.stream.statuses.${topicId}')` |

### Two channels: targeted listener dispatch vs SharedCache mirror

| | Targeted listener dispatch | SharedCache mirror |
|---|---|---|
| Transport | Desktop: `ai.projection.changed`; raw consumers: stream-specific events | `cacheService.setShared('topic.stream.statuses.${topicId}', …)` → built-in `Cache_Sync` broadcast |
| Main-side registry | `ProjectionSubscriptions` for desktop views; `ActiveStream.listeners` for raw consumers | none — uses the generic `CacheService` infra |
| Subscriber API | `ai.projection.attach/detach` for desktop views | `useSharedCacheValue('topic.stream.statuses.${topicId}')` by topicId |
| Per-event size | tens of bytes to KBs (10s/s) | tens of bytes (≤ 5 transitions per stream) |
| Audience | narrow (one window per listener typically) | wide (every sidebar / indicator across all windows) |
| Cost of irrelevant pushes | high (bandwidth + deserialization) | negligible |

### Channel selection rule

Choose by **consumer / producer fanout**:

- chunk stream: one execution produces it, only the window rendering
  that topic needs it → **targeted listener dispatch**, no irrelevant
  pushes.
- topic status: one transition, every UI mirror wants it → **SharedCache**,
  reuse generic cache sync, no bespoke IPC.

### Rules that follow from the channel split

- **Desktop views attach explicitly.** `ai.projection.attach` returns the current baseline and installs directed patch delivery. Revisions count published batches; a gap obtains a new baseline. See [Execution Overlay](./execution-overlay.md).
- **Raw replay retains source cutoffs.** `ai.stream.attach` returns attempt-scoped `replayFrom` and `replayThrough` with compact replay, and flushes the old window listener before replacement. This remains a bounded raw-stream contract, not the desktop message-projection protocol.
- **Bootstrap needs no extra IPC.** A new window pulls all shared cache
  entries via `Cache_GetAllShared` on mount; every
  `topic.stream.statuses.${topicId}` entry comes through without a
  bespoke snapshot IPC.
- **Snapshot vs delta race.** Handled by the shared cache sync layer
  itself — initial pull and `Cache_Sync` delta share the Main-side
  source of truth; late arrivals overwrite stale state.
- **Grace-period cleanup does NOT clear the SharedCache entry.** Terminal
  values (`done` / `aborted` / `error`) stay so renderer-side consumers
  (`useTopicDbRefreshOnTerminal`, `useChatWithHistory`, awaiting-approval
  indicators, sidebar badges) can observe them. The fulfilled-badge gate
  is a read-receipt: the entry's `lastCompletedAt` (bumped only on
  `done`) compared against `topic.stream.last_seen_completion.${topicId}`
  (cross-window shared cache, written when the user acknowledges).
  Memory tier — both reset on app restart.
- **`PersistenceListener` placement.** Terminal-only consumer — doesn't
  need chunk bandwidth → not added via `attach`; the provider includes
  it in the `listeners` array passed to `send()`.
- **`TraceFlushListener` placement.** Terminal-only consumer that flushes
  `TraceStorageService.saveSpans(topicId)` after a chat / agent turn completes.
  It belongs with the turn owner (`PersistentChatContextProvider` or
  `AgentSessionRuntimeService`), not inside `AiStreamManager` and not in
  trace viewer UI.

## File layout

```
src/main/ai/
├── AiService.ts                       provider-call owner: streamText + one-shot operations
└── runtime/aiSdk/
    └── Agent.ts                       single-pass `Agent.stream` wrapper (see Agent Loop)

src/main/ai/streamManager/
├── AiStreamManager.ts                 the registry + execution loop + multicast
├── pipeStreamLoop.ts                  shared chunk-pipe primitive (used by AiStreamManager.runExecutionLoop)
├── buildCompactReplay.ts              attach-time chunk compaction (merge text-delta / reasoning-delta)
├── types.ts                           ActiveStream / StreamExecution / StreamListener / timings
├── index.ts                           barrel
│
├── context/                           per-topicId namespace dispatch
│   ├── ChatContextProvider.ts            interface + PreparedDispatch
│   ├── dispatch.ts                       single manager.send entry; MainContinueConversationRequest
│   ├── PersistentChatContextProvider.ts  uuid topics → SQLite tree
│   ├── TemporaryChatContextProvider.ts   in-memory (TemporaryChatService)
│   ├── AgentChatContextProvider.ts       `agent-session:` → agents DB
│   └── modelResolution.ts                resolveModels / siblingsGroupId
│
├── lifecycle/                         strategy: chat vs ad-hoc prompt
│   ├── StreamLifecycle.ts             interface
│   ├── ChatStreamLifecycle.ts         cross-window broadcast + 30 s grace period + attach
│   └── PromptStreamLifecycle.ts       silent, no attach, immediate eviction
│
├── listeners/
│   ├── WebContentsListener.ts         chunks → renderer windows
│   ├── PersistenceListener.ts         observer protocol + delegates to PersistenceBackend
│   ├── TraceFlushListener.ts          terminal trace-cache flush to local history
│   ├── ChannelAdapterListener.ts      text → Discord / Slack / Feishu
│   └── SseListener.ts                 UIMessageChunk → SSE response (API server)
│
└── persistence/
    ├── PersistenceBackend.ts          strategy interface + runtime-only stats input
    └── backends/
        ├── MessageServiceBackend.ts   finalize a SQLite pending placeholder
        └── TemporaryChatBackend.ts    append to in-memory topic
```

Agent session persistence is implemented under `agentSession/persistence`
because it writes the agent-session domain tables.

## StreamListener interface

The manager treats every consumer through one interface; it dispatches
each event by calling these methods uniformly:

```typescript
interface StreamListener {
  readonly id: string
  onChunk(chunk: UIMessageChunk, sourceModelId?: UniqueModelId, anchorMessageId?: string): void
  readonly content?: {
    readonly snapshot: (message: CherryUIMessage, source: 'chunks' | 'messages') => void
    readonly part: (change: AgentPartChange) => void
  }
  onDone(result: StreamDoneResult): void | Promise<void>      // { finalMessage?, status: 'success', ... }
  onPaused(result: StreamPausedResult): void | Promise<void>  // { finalMessage?, status: 'paused',  ... }
  onError(result: StreamErrorResult, originalError?: unknown): void | Promise<void>
  isAlive(): boolean
}
```

For prompt streams, `onError` may also receive the original in-process exception.
Persistent chat listeners receive only the serialized error.

All three terminal shapes share the same `finalMessage?` field — the
current `CherryUIMessage` from the execution's selected source. Chunk sources use
`readUIMessageStream`; Agent projection sources supply authoritative parts with host
approval/data display already composed by `RootMessageProjection`. No second body is merged
at publication or persistence. A content subscriber implements both callbacks. Agent
streams deliver an initial snapshot, including an empty reply, then send each accepted
text, reasoning or tool operation to `content.part`. Structural corrections deliver a
new snapshot. A late listener receives the current view after control/chunk replay.
Chat chunk sources continue to deliver their accumulated snapshots. Channel and Doctor
listeners retain visible text for the active reply. The remote journal translates each
changed part into the existing remote part and content revisions.
Whether the stream ended naturally, was aborted, or errored, it's the
same variable, only the stop point differs. Earlier designs called the
error-path partial a `partialMessage`; this turned out to be just a
`finalMessage` that ended early. Unifying the shape means
`PersistenceBackend` needs one `persistAssistant` method, not separate
write paths per status.

Renderer-facing listeners also receive `anchorMessageId`, the assistant
row the execution writes to. This is part of the stream branch identity:
`sourceModelId` distinguishes parallel model executions, while
`anchorMessageId` distinguishes same-model chained turns such as steer
continuations.

### Built-in implementations

| Listener | Role | id | isAlive |
|---|---|---|---|
| **WebContentsListener** | chunks → renderer window | `wc:${wc.id}:${topicId}` | `!wc.isDestroyed()` |
| **PersistenceListener** | terminal write via strategy | `persistence:${backendKind}:${topicId}:${modelId ?? 'default'}` | always `true` |
| **TraceFlushListener** | terminal trace-cache flush | `persistence:trace:${topicId}` | always `true` |
| **ChannelAdapterListener** | text → IM platform | `channel:${channelId}:${chatId}` | `adapter.connected` |
| **SseListener** | API-server SSE passthrough | `sse:${uuid}` | `!res.writableEnded` |

### Unified liveness policy

`AiStreamManager.dispatchToListeners` is the single funnel for terminal
events (`onDone` / `onPaused` / `onError`). It snapshots listeners, orders
them by `terminalPhase` (`persistence` → notification → `cleanup`), and then:

- Calls `listener.isAlive()` before each invocation — `false` removes the
  listener from `stream.listeners` (cleans up dead consumers).
- Wraps each call in try/catch — one bad listener can't starve the rest.
- Treats `TerminalPersistenceError` from a persistence-phase listener as a
  control signal: skip ordinary notification listeners because the failure
  callback already emitted the correcting error, but still run cleanup.
- Logs by event name + listener id for easy triage.

`onChunk` keeps a synchronous contract (the execution loop can't `await`
a listener) so it inlines the loop instead of going through
`dispatchToListeners`, but the dead-listener cleanup is the same.

Consumers that gate further admission on `onDone` (the channel completion
sentinel, for example) must be `cleanup`-phased: unphased listeners run
before the runtime terminal listener marks the session idle, so a follow-up
they release would be refused as busy. Every admission path — `dispatch()`
(renderer opens, approval continues, steer continuations),
`startAgentSessionRun`, and the delivery service's `dispatchOne` — awaits
`whenTerminalDispatchSettled(topicId)` under the dispatch lock, so a
follow-up released by one cleanup listener (or a renderer submit landing
right after its `done` chunk) cannot evict the stream while later cleanup
listeners are still running — the stale-generation guard
would otherwise skip that stream's terminal lifecycle (`done` status
broadcast and `onConversationCompleted`). The inverse invariant follows:
a terminal listener must never await the topic's dispatch lock, or the
admission waiting on that dispatch would deadlock with it.

### PersistenceListener — strategy pattern

One listener + four backends:

```typescript
interface PersistenceBackend {
  readonly kind: string   // "sqlite" | "temp" | "agents-db" | "translation"
  persistAssistant(input: {
    finalMessage?: CherryUIMessage
    status: 'success' | 'paused' | 'error'
    modelId?: UniqueModelId
    runtimeStats?: MessageRuntimeStatsInput
  }): Promise<void>
  afterPersist?(finalMessage: CherryUIMessage): Promise<void>
}
```

Backends expose **one** write method; the three statuses share its
shape. On the `error` branch, `PersistenceListener` folds the
`SerializedError` into a trailing `data-error` part on `finalMessage.parts`
and then calls `persistAssistant({ status: 'error' })`, so backends never
have to know how to encode an error into a UIMessage — they just write.

The listener owns the observer protocol: filter by `modelId`
(multi-model topics have one listener per execution), merge the error
part exactly once, and fire `afterPersist` only when `status === 'success'`
and `finalMessage` is present (best-effort). A terminal write failure first
attempts `markTerminalError`, then invokes the required `onPersistFailed`
callback, and always throws `TerminalPersistenceError` even if that callback
throws. This prevents the manager from broadcasting the original terminal as
success after persistence failed.

This ordering intentionally trades terminal-notification latency for
consistency: renderer, channel, and SSE terminal notifications wait for the
terminal persistence write. A slow database therefore delays the visible
terminal event, but consumers never observe success before the durable row is
committed. Per-chunk delivery is unaffected.

## ActiveStream & StreamExecution

```typescript
interface ActiveStream {
  topicId: string
  executions: Map<ExecutionId, StreamExecution>   // 1 entry single-model, N multi-model
  listeners: Map<string, StreamListener>            // shared across executions
  // 'pending' on creation; flips to 'streaming' on first chunk; derived
  // from executions on terminal (done / aborted / error /
  // awaiting-approval).
  status: TopicStreamStatus
  isMultiModel: boolean                             // fixed at create; tags onChunk's sourceModelId
  lifecycle: StreamLifecycle                        // chat or prompt strategy
  expiresAt?: number
  cleanupTimer?: ReturnType<typeof setTimeout>
}

interface StreamExecution {
  modelId: ExecutionId
  anchorMessageId?: string  // placeholder id for submit/regen, anchor id for continue
  abortController: AbortController
  status: 'streaming' | 'done' | 'error' | 'aborted'

  // Per-execution ring buffer for reconnect replay. Hitting
  // `maxBufferChunks` drops the oldest entry and bumps `droppedChunks`.
  // Delta entries are split/merged under `maxDeltaBytes` in UTF-8 bytes.
  // Independent buffers prevent a chatty model from evicting a slower
  // model's replay (a shared buffer would).
  buffer: StreamChunkPayload[]
  sequence: number                 // source chunk counter within this attempt
  droppedChunks: number

  finalMessage?: CherryUIMessage

  // Set the moment a `tool-approval-request` chunk arrives, cleared on
  // response. Read by `resolveTerminalStatus` to surface
  // `awaiting-approval` on the topic.
  pendingApprovalToolCallIds?: Set<string>

  error?: SerializedError
  siblingsGroupId?: number
  loopPromise: Promise<void>     // awaited by onStop for graceful shutdown

  // Transport-side timings owned by the execution loop — chunk-shape-agnostic.
  timings: TransportTimings

  // OTel root span set as active context around runExecutionLoop so
  // AI SDK spans become children. Created by the context provider.
  rootSpan?: Span
}

interface TransportTimings {
  readonly startedAt: number   // execution creation (monotonic)
  completedAt?: number         // execution loop exit (both try and catch paths)
}

```

Topic-level status is derived from executions, with `'pending'` as the
initial pre-first-chunk window:

- Created (`send()` returned) → `'pending'`
- Any execution emits its first chunk → `'streaming'`
- All terminal, all `done` → `'done'`
- All terminal, all `aborted` → `'aborted'`
- Has `error`, none `streaming` → `'error'`
- Any execution still has a non-empty `pendingApprovalToolCallIds` set on a terminal topic → `'awaiting-approval'`

`pending → streaming` is a one-time transition (first chunk anywhere).
The terminal status is derived once when the last execution terminates.

### Approval reconnect integrity

The ordinary per-execution ring remains bounded and lossy; pending tool
approvals do not introduce a second recovery buffer. Instead, ring eviction
pauses while an execution's `pendingApprovalToolCallIds` set is non-empty:
evicted chunks are pure history, but a pending approval's `tool-input-*`
chunks are still-operable state a reconnect must replay for the user to
decide. Growth stays bounded because the approval blocks the round (almost no
chunks stream during the wait) and `approvalIdleTimeoutMs` caps the window.
Eviction resumes with the same chunk that resolves the approval.

A host-recorded refusal remains `output-denied` in the message projection and final persistence input even if the runtime later reports the rejected tool as an error. Allowed tools retain their actual execution results; an allowed call can still fail.

This keeps `attach` observational: subscribing a new window may never abort,
pause, or otherwise change the topic or agent runtime. Runtime termination stays
behind the explicit control/lifecycle paths owned by `AiStreamManager` and
`AgentSessionRuntimeService`.

### Runtime timing persistence

**Ownership** (key invariant: persistence cannot write record-owned fields):

| Source field | Owner | Collected at |
|---|---|---|
| `MessageRuntimeTiming.startedAt/completedAt` | execution timing collector | execution start and terminal event |
| tool spans | AI SDK tool hooks / Agent SDK hooks | exact tool execute interval |
| approval spans | execution timing collector | request to approve, deny, abort, or error |
| usage, cost, request count, provider performance | AI usage record projector | provider invocation insertion or late native response association |

`AiStreamManager` creates and owns the timing collector for an execution.
The context provider supplies `runtimeTimingSeed` when a continuation must
resume persisted timing; the manager consumes that seed without loading chat
or agent tables itself. The listener is chunk-shape-agnostic and carries only
the collector snapshot to persistence:

```typescript
const parts = finalizeInterruptedParts(finalMessage.parts, status)
const finalMessageForPersistence = { ...finalMessage, parts }
await this.opts.backend.persistAssistant({
  finalMessage: finalMessageForPersistence,
  status,
  modelId,
  runtimeStats: result.runtimeTiming
    ? { runtimeTiming: result.runtimeTiming }
    : undefined
})
```

New messages write only `runtimeTiming`; the legacy scalar
`timeFirstTokenMs` / `timeCompletionMs` / `timeThinkingMs` fields are read
only for historical rows without a runtime timeline. Backends never derive
message stats themselves. Data-layer merge helpers accept only
`MessageRuntimeStatsInput`, preserve the record-owned projection, and remove
legacy scalar timing once a runtime timeline exists. Temporary chat append
reads the current projection internally, and promotion only rebuilds it; no
persistence path creates or repairs a usage record. See
[AI Usage Records](./ai-usage-records.md).

## Public API

```typescript
class AiStreamManager {
  // Lifecycle container invokes with no args (DEFAULT_CONFIG); tests can
  // override `gracePeriodMs`, `backgroundMode`, `maxBufferChunks`.
  constructor(config?: Partial<AiStreamManagerConfig>)

  readonly chatLifecycle: StreamLifecycle

  // ── Single dispatch entry ─────────────────────────────────────────
  // Live topic → inject (upsert listeners onto the running stream, models
  // ignored — reached by chat steers and agent-session follow-ups whose user
  // row was already persisted/enqueued by their provider). Otherwise → start
  // (evict any grace-period stream, launch one execution per `models` entry).
  // Multi-model is detected from `models.length > 1`.
  send(input: SendInput): SendResult

  // ── Ad-hoc prompt stream (translate / topic-naming / model probes)
  // Bypasses the chat dispatcher; uses promptStreamLifecycle (silent, no
  // attach, immediate eviction).
  streamPrompt(input: {
    streamId: string                                       // doubles as topicId
    uniqueModelId: UniqueModelId
    resolvedModel?: { readonly provider: Provider; readonly model: Model } // trusted in-process snapshot
    prompt?: string
    messages?: CherryUIMessage[]
    listener: StreamListener | StreamListener[]
    reasoningEffort?: ReasoningEffortOption
    callOverrides?: CallOverrides                          // the only sampling channel here
  }): SendResult

  // ── Subscription management ───────────────────────────────────────
  attach(sender: WebContents, req: { topicId }): AiStreamAttachResponse
  detach(sender: WebContents, req: { topicId }): void
  addListener(topicId: string, listener: StreamListener): boolean
  removeListener(topicId: string, listenerId: string): void

  // ── Control ───────────────────────────────────────────────────────
  abort(topicId: string, reason: string): void
  abortAndDrain(topicId: string, reason: string): Promise<void>
  hasLiveStream(topicId: string): boolean
  // Queue a steer user row persisted while a turn was live; the running turn
  // yields and `onExecutionDone` chains a `steer-continuation` to answer it.
  enqueuePendingSteer(topicId: string, userMessageId: string): void
  hasPendingSteer(topicId: string): boolean

  // ── Execution-loop callbacks (driven internally; public for tests) ─
  onChunk(topicId, modelId, chunk): void
  onExecutionDone(topicId, modelId): Promise<void>
  onExecutionPaused(topicId, modelId): Promise<void>
  onExecutionError(topicId, modelId, error): Promise<void>

  drainRuntimeReply(topicId: string, messageId: string): Promise<void>

  // ── Inspection (read-only snapshot) ───────────────────────────────
  inspect(topicId: string): TopicSnapshot | undefined

  // ── Write quiesce (backup restore) — see the dedicated section ────
  get isWriteQuiesced(): boolean
  pause(reason?: string): Disposable
  drainInFlight(opts: { timeoutMs: number }): Promise<{ stragglerIds: string[] }>
  listActiveWork(): Array<{ id: string; summary: string }>
}
```

### `send` contract

```typescript
interface SendInput {
  topicId: string
  models: ReadonlyArray<{
    modelId: ExecutionId
    request: AiStreamRequest
    runtimeTimingSeed?: MessageRuntimeTiming
    seedFromEmpty?: boolean
    rootSpan?: Span
    abortController?: AbortController
  }>
  listeners: StreamListener[]
  siblingsGroupId?: number
  liveExecutionChange?:
    | { mode: 'replace'; parentAnchorId: string; siblingsGroupId?: number }
    | {
        mode: 'append'
        groupAnchorMessageId: string
        parentAnchorId: string
        siblingsGroupId: number
      }
  lifecycle?: StreamLifecycle        // omit → chatLifecycle; streamPrompt passes promptStreamLifecycle
}

interface SendResult {
  mode: 'started' | 'injected'
  activeExecutions: ActiveExecution[]
}
```

- **injected**: topic has a live stream (`pending` or `streaming`) and
  `models` is empty → `listeners` upsert by id; **no models are
  launched**. Reached by (a) a chat steer — the provider already persisted the
  steer user row and `dispatch` enqueued it on `pendingSteers`; and (b) an
  agent-session follow-up already handed to the runtime by `enqueueUserMessage()`, which steers it,
  admits it to the runtime's native queue, or appends it to `runtimeState.queue`. An
  empty-`models` send with no live stream is likewise a no-op (the row is
  already enqueued) — `send()` never throws on empty models.
- **started**: topic is idle or grace-period (terminal) → any leftover
  grace-period stream is evicted, a new `ActiveStream` is created with
  `isMultiModel = models.length > 1`, one execution launched per model. A
  live topic with `liveExecutionChange` also returns `started`, but launches
  exactly one admitted replacement/append execution inside the existing
  reply group.

`isMultiModel` is not an input — it's derived from `models.length`.

### Execution loop — `runExecutionLoop` + `pipeStreamLoop`

Each execution runs an independent loop that bridges "the single
`ReadableStream` from AI SDK" to "what the manager has to do":
broadcast to listeners, buffer for reconnect, and accumulate a
persistable `finalMessage`.

**Step 1 — get the raw chunk stream.**

```typescript
const source = await aiService.streamText({
  ...request,
  requestOptions: { ...request.requestOptions, signal }
})
```

`streamText` returns an `AiStreamSource`. `chunks` supplies an SDK chunk stream.
`messages` supplies an Agent control stream, a content callback, and a reader for
accepted parts. `signal` comes from `StreamExecution.abortController`.

For `messages`, `pipeMessageStream` relays accepted part operations, reads
execution metadata and materializes a message for terminal persistence. Native
errors travel on the control stream. The publisher reads the Agent owner for
attach baselines. Idle timeout, approval tracking and terminal dispatch remain
owned by the manager. The following chunk steps apply to `chunks`.

**Step 2 — wrap with `withIdleTimeout`.** Resets per chunk; on idle
timeout it aborts `exec.abortController`, which the upstream request is
already wired to.

**Step 3 — `pipeStreamLoop` isolates source errors before teeing the stream.**

`pipeStreamLoop` is the shared chunk-pipe primitive (the one
`AiStreamManager.runExecutionLoop` uses). It forwards the source through a
`TransformStream` using `pipeTo({ preventAbort: true, preventClose: true })`.
The forwarding task records upstream errors separately and closes the boundary
normally when it settles. This preserves already-forwarded chunks in consumer
queues even when the upstream stream fails. The boundary's readable side is
then split with `tee()` into two independent branches:

| Branch | Consumer | Purpose |
|---|---|---|
| Broadcast | `onChunk(topicId, modelId, chunk)` per chunk | Buffer into `exec.buffer` (ring), fan out to every listener |
| Accumulator | `readUIMessageStream` | Each yielded snapshot is written to `exec.finalMessage`; at stream end it's the final message |

Abort and broadcast callback failures stop source forwarding and cancel the
broadcast reader. The boundary closes normally and the accumulator drains;
this does not depend on the source closing itself in response to the request
signal. The SDK output reader is **not** cancelled directly, because that can
race its internal `controller.close()` and produce an `ERR_INVALID_STATE`
unhandled rejection. `broadcastCompletedAt` is recorded before accumulator drain.

Provider `error` chunks are captured by broadcast and omitted from the
accumulator input: the SDK also calls `onError` for those chunks, even though
they do not interrupt accumulation. SDK parsing failures are recorded separately
as `accumulationError`; they preserve the last valid snapshot and do not stop
broadcasting subsequent chunks. They do not repair a malformed chunk sequence
or recover later content into the persisted message. A run with an accumulation
failure cannot finish successfully. Existing source/provider errors and user
cancellation take precedence over this diagnostic.

No synthetic `finish` chunk is needed. On paused/error persistence,
`finalizeInterruptedParts` terminalizes open text, reasoning, tool and task parts.

Agent terminal preparation stays with `RootMessageProjection`: it normalizes each
native source before flattening parts and computing checkpoint offsets. The backend
synchronously saves that body and checkpoint together. Updates after stream closure
but before this commit remain in the owning projection; updates after commit replace
the saved view, even while asynchronous post-save work is pending. Persistence failure
retains readable output and delivers the existing explicit failure outcome.

**Step 4 — terminal dispatch.**

| Exit path | Handler | Behaviour |
|---|---|---|
| Normal end | `onExecutionDone` | `exec.status = 'done'`, finalMessage persisted as `success` |
| `signal.aborted`, without a thrown failure | `onExecutionPaused` | Promote streaming execution to aborted if necessary; persist partial finalMessage as `paused` |
| `streamErrorText` (in-stream `error` chunk) | `onExecutionError` | Error part folded into finalMessage, persisted as `error` |
| Pre-stream, upstream or broadcast throw | `onExecutionError` | Same — error part folded, persisted |
| Accumulation failure without another terminal cause | `onExecutionError` | Last valid snapshot persisted as `error`, with failure source `host` and reason `internal` |

### Agent startup output bound

Executions with `runtime.kind === 'agent-session'` and no explicit
`requestOptions.timeout` have a 90-second budget for the first meaningful model
output. Its epoch is `exec.timings.startedAt`, recorded when the execution is
created; `runExecutionLoop` subtracts elapsed monotonic time before acquiring the
source. Acquisition and consumption are both bounded, even if cancellation or a
late source does not cooperate.

Meaningful output is nonempty, untrimmed text or reasoning, actual tool-input
progress or a tool result/approval control (including valid empty inputs and
results), nonempty `data-agent-plan` updates (excluding `removed: true`, empty
or blank entries/markdown), or usable file/source content. Administrative
controls, empty starts/skeletons, other `data-*` parts and transport heartbeats
do not retire the budget. Chunk sources count incoming chunks; message sources
count controls, authoritative snapshots and live `AgentPartChange` events,
without treating a projection-only `approval-requested` part as output.

When native Agent inference crosses the in-process gateway, upstream progress
that the wire protocol cannot represent (partial tool arguments) is reported
in-process to the execution holding the startup deadline. The gateway and
execution share the same chunk predicate, so an actively producing model does
not time out while its output is buffered for protocol conversion. Runtimes
whose wire protocol emits model output without projecting visible message parts
(for example, Codex main-thread reasoning deltas and completed reasoning items)
report `model-progress` through the same in-process `notifyUpstreamOutput`
entry point. Upstream and runtime progress arriving during preparation
(compaction or connection setup) does not disarm the deadline; ending
preparation resumes the remaining budget.

Declared connection/compaction preparation and pending approvals suspend the
remaining budget, with an aggregate 120-minute suspension cap per execution.
Ending preparation resumes the remainder; repeated phases never grant a fresh
budget. Authoritative approval snapshots contribute only to suspension. They do
not publish approval events, change approval timing or create pending-approval
anchors; the runtime's stream-presentation control remains the publication path.
Meaningful output permanently disarms startup enforcement.

An owned startup timeout persists and publishes an `error` with
`error.request_timeout`, rather than `paused`. Recovery uses the existing manual
retry path; no automatic retry is added. Terminal handlers claim the execution
synchronously before asynchronous persistence/notification, so late source,
chunk and phase callbacks cannot publish a second terminal or revive it. A
normally completed empty source remains successful; genuine provider errors and
user cancellation retain their own classification.

Home and prompt streams retain the 120-minute parsed-item idle fallback. Gateway
streams retain their explicit 20-minute timeout, and all explicit timeout
overrides keep their existing behavior. After meaningful output, gated Agent
executions also retain the existing idle policy. See the
[chat stream idle-bound decision](../../../../.agents/notes/implemented/bug-fix/2026-10-29-chat-stream-idle-bound.md).

## Write quiesce (pause / drainInFlight)

Serves backup restore (#16849, same contract as JobManager's — see
[job overview](../job-and-scheduler/overview.md#pause-and-drain-write-quiesce)): after
the restore snapshot is staged, any main-side write to the old live DB fails the
fingerprint re-check and wastes the whole restore attempt. Three AI-side writers carry
the contract — `AiStreamManager`, `AgentSessionRuntimeService`, and channel intake
(`ChannelManager` → `ChannelMessageHandler`) — each exposing
`pause(reason?): Disposable` + `drainInFlight({ timeoutMs }) → { stragglerIds }`
(empty = clean) + an advisory read-only `listActiveWork()`.

BackupManager delegates Agent-specific participants to `AgentLifecycleService`; its
`pauseIngress` / `drainIngress` pair covers Channel intake and lifecycle commands,
and `pauseExecution` covers Delivery and Runtime. Global Stream and Job holds remain
BackupManager-owned. See [Agent Lifecycle](./agent-lifecycle.md#backup-and-shutdown).

Orchestration order (grandfather-free, per #16850) — the channel step MUST fully complete
before the AI writers are paused:

1. `ChannelManager.pause()` — gate new adapter messages/commands and immediately flush the
   buffered debounce batches (never cancel: adapters ack at the transport layer on receipt,
   so the in-memory buffer is the only copy).
2. `await ChannelManager.drainInFlight()` — flush only *schedules* each batch's admission (its
   `processIncoming` runs on the per-chat queue microtask), so `pause()` returning does NOT
   mean the batches admitted. This await is the flush-to-admission barrier: it resolves once
   every flushed batch passed agent-turn *admission* (not turn completion — the flushed turns
   land in the AI in-flight set, covered from there by the AI drains).
3. **only then** pause AI + JobManager (any order) → joint drain → verdict → snapshot.

Why the barrier is load-bearing: if the AI writers are paused while a flushed batch is still
between flush and `startAgentSessionRun`, the batch hits the closed AI gate and is rejected.
Because the adapter already ACKed it, it cannot be recovered by aborting the restore. The
channel-drain-before-AI-pause ordering is therefore a correctness precondition, not merely a
performance optimization. On any drain timeout the orchestrator aborts the attempt (dispose
all holds); the happy path never disposes — the holds stand until relaunch, and a lost hold
fails closed.

AiStreamManager specifics:

| Rule | Detail |
|---|---|
| Gate = dispatch admission | Checked inside the `withDispatchLock` callback (post-mutex re-check), BEFORE `prepareDispatch` writes the user/pending-assistant rows. `dispatch()` returns `{ mode: 'blocked', reason: 'paused' }`; `startAgentSessionRun` throws. Unlike JobManager, the AI gate rejects by design — a new turn is an execution start, not data at rest. |
| Steer continuations suppressed, not rejected | `startNextChatTurn` returns before consuming the steer queue and records the topic; the last hold's disposal re-kicks it. The `steer-continuation` trigger is exempt from the `dispatch()` gate (it only originates from the gated `startNextChatTurn`; a grandfathered launch is drained via `inFlightChatContinuations`). |
| Not gated | `send()` / `startRuntimeTurn()` (a continuation past its upstream gate must reach them), `streamPrompt()` (renderer-driven callers are covered by the restore UI block; chunks-only prompt streams write nothing), and `AiService.embedMany` (never routes through this manager) — knowledge indexing keeps working while quiesced. |
| Drain wait-set | Gate-admitted `dispatchStreamRequest` promises until `manager.send()` hands them off to the stream registry; this covers async `prepareDispatch` work such as agent-session `validateSession()`. Then executions of streams carrying a `persistence:*` listener — listener-derived, not lifecycle-derived; chunks-only prompt streams (API gateway and translate) are excluded. Plus in-flight steer-continuation launches and `TopicNamingService.inFlightWrites()` — the summary renames are spawned detached (`void backend.afterPersist(...)`), so a loopPromise settles before their DB write lands; the registry closes that gap. The set can grow while draining (an admission opens a stream, a settling loop spawns a naming write, or a grandfathered continuation opens a stream), so the drain is a fixed point over promise identities, bounded by `timeoutMs`. |
| Timeout | Never rejects; stragglers are not aborted (the orchestrator decides — see the job overview for why an abort would poison the snapshot). |

`AgentSessionRuntimeService` uses one reducer-scheduled gate for queued input and reply
preparation. Suppressed work keeps its exact identity; the final hold resumes it once. Its
drain awaits admitted launches through placeholder persistence and `startRuntimeTurn` handoff,
and reports retained delivery failures. `drainRuntimeReply(topicId, messageId)` captures one
existing execution and awaits its full loop, including terminal listeners. Session close uses
this barrier before its final projection flush; a replacement execution is outside that barrier. See
[agent-session-runtime.md](./agent-session-runtime.md#write-quiesce).

## Lifecycle strategy — chat vs prompt

The manager stays policy-free. Behaviour that differs between chat
streams and one-shot ad-hoc prompts (translate, topic-naming, model
probes) lives in `StreamLifecycle`:

```typescript
interface StreamLifecycle {
  readonly name: string
  onCreated(stream): void                         // freshly registered
  onPromotedToStreaming(stream): void             // first chunk
  onTerminal(stream): void                        // every isTopicDone
  canAttach(stream): boolean                      // gate for `attach`
  cleanup(stream, evict: () => void): void        // when to remove from activeStreams
}
```

| | `ChatStreamLifecycle` | `PromptStreamLifecycle` |
|---|---|---|
| Status broadcast | writes `topic.stream.statuses.<topicId>` on `pending → streaming → terminal` (with `awaitingApprovalAnchors` derived from `exec.pendingApprovalToolCallIds`) | none |
| `canAttach` | `true` | `false` |
| `cleanup` | sets a `setTimeout(evict, gracePeriodMs)`; chat reconnects within 30 s | calls `evict()` immediately |

`send()` defaults to `chatLifecycle`; `streamPrompt()` passes
`promptStreamLifecycle`.

## Multi-model

User mentions multiple models for one turn:

```
User: "Explain quantum mechanics" @gpt-4o @claude-sonnet
                                ↓
PersistentChatContextProvider.prepareDispatch
    ├─ persist user message (tree node)
    ├─ resolveModels → [gpt-4o, claude-sonnet]
    ├─ siblingsGroupId = (monotonic counter)
    ├─ create one pending assistant placeholder per model (SQLite)
    ├─ build listeners: subscriber + 2 PersistenceListener (one per backend)
    ├─ build models: 2 × { modelId, request, rootSpan }
    └─ return PreparedDispatch

dispatchStreamRequest → manager.send({ models, listeners, siblingsGroupId })
                          │
                          ├─ create ActiveStream (isMultiModel = true, 2 executions)
                          ├─ launch one execution loop per model, each with its own
                          │  ring buffer
                          └─ return { mode: 'started', activeExecutions: [...] }
```

## Steering

Steering a chat turn is **enqueue + yield + chain**, not abort-and-restart and
not mid-turn injection. When a new `ai.stream.open` arrives for a chat topic that
is still streaming:

1. `PersistentChatContextProvider` (its `hasLiveStream` branch) persists the
   steer message as a normal user row and returns an enqueue-only
   `PreparedDispatch` — no models, `pendingSteerUserMessageId` set.
2. `dispatchStreamRequest` calls `manager.enqueuePendingSteer(topicId, id)`,
   pushing the row onto the topic's `pendingSteers` FIFO, then `send()` — which,
   seeing the live stream, just upserts the subscriber (inject).
3. The running turn's `steerYield` stop condition (OR'd into `stopWhen`) sees
   `hasPendingSteer` and stops the turn cleanly at the next step boundary
   (persisted as **`success`**, not `paused`).
4. `onExecutionDone` sees the queued steer and, instead of finalizing the topic,
   chains a `steer-continuation` dispatch (`startNextChatTurn`) that answers the
   head of the queue, carrying the prior turn's renderer listeners forward. The
   FIFO drains one continuation per completed turn.

**Drop-on-abort:** a steer chains only after a clean `done`. If the turn is
aborted (Stop) or errors, the queue is dropped and its persisted user rows stay
in history as dangling messages the user can resend (`onExecutionPaused` /
`onExecutionError` clear `pendingSteers`; a late steer landing after a non-clean
terminal is dropped by `enqueuePendingSteer`). A steer queued while a turn ends
`awaiting-approval` does **not** chain until the approval's `continue-conversation`
turn completes — chaining earlier would let the approval response be swallowed by
the inject branch. If the continuation itself fails to launch, the topic is driven
to a terminal `error` rather than sticking at `streaming`.

Agent-session topics use a parallel, queue-based mechanism — never an interrupt.
A live follow-up is steered into the running turn via `connection.threadInput.steer.submit()`
(no abort). Native admission owns already dispatched inputs, including Claude
inputs that cross a turn's end; the host does not resend them. Inputs that the
host has not dispatched remain in `runtimeState.queue`. `send()` only upserts the new
subscriber. See
[Agent Session Runtime → Live follow-up](./agent-session-runtime.md#live-follow-up).

## End-to-end flows

One row per flow. The two with dedicated docs are cross-linked rather than
duplicated; the rest are stream-manager-specific.

| Flow | Trigger | Mechanism | Terminal / result |
|---|---|---|---|
| Submit (standard) | `ai.stream.open` | `dispatchStreamRequest` → `prepareDispatch` (persist user msg, reserve placeholders, build listeners + models) → `manager.send` → N × `runExecutionLoop` | `PersistenceListener.persistAssistant` → terminal projection; raw listeners receive `onDone`; chat lifecycle `scheduleCleanup(30 s)` |
| Steering — chat resubmit | `ai.stream.open` on a live chat topic | provider persists the steer user row + `enqueuePendingSteer` → `pendingSteers`; `steerYield` stops the running turn cleanly; `onExecutionDone` chains a `steer-continuation` | prior turn persisted as **`success`**; the continuation answers the steer — see [Steering](#steering) |
| Agent-session follow-up | `ai.stream.open` on a live `agent-session:*` topic | provider persists the user row, `enqueueUserMessage` steers via `connection.threadInput.steer.submit()` (no abort) or queues on `runtimeState.queue`; `manager.send` upserts the subscriber → `{ mode: 'injected' }` | steer folds into the current turn (rolled at a `steer-boundary`), else the next turn starts from `runtimeState.queue` — see [Agent Session Runtime](./agent-session-runtime.md#live-follow-up) |
| Tool-approval pause+resume | approval-request chunk → `awaiting-approval` | decision via `ai.tool.respond_approval`; a live agent runtime resolves its registry entry, while MCP dispatches `continue-conversation` | card clears when the resumed stream broadcasts `pending` — see [Tool Approval](./tool-approval.md) |
| Desktop reconnect | `ai.projection.attach` on mount | Register a window-scoped subscription and return the current message baseline; subsequent revisions arrive through `ai.projection.changed` | live messages resume; a committed reply yields to its history row; attach never changes runtime state |
| Raw-stream reconnect | `ai.stream.attach` | `manager.attach`: `not-found` / streaming (register listener + compact replay) / done-paused (`finalMessage(s)`) / error | bounded raw replay or terminal result for consumers that still require chunks |
| Abort — user stop | `ai.stream.abort` | `abortAndDrain` holds the topic dispatch lock; per exec: `abortController.abort` → loop `signal` aborts → broadcast reader `cancel` → read loop `done`; then the Agent runtime stop settles (a `retainOnStop` connection stays open; others close) | partial persists as **`paused`** and the request resolves before the next same-topic dispatch is admitted |
| Abort — no observers | `backgroundMode === 'abort'`, no non-projection listeners and no projection observers | After pruning dead listeners, `onChunk` excludes the manager-owned projection listener from the raw-listener check and checks `projection.observed`; when both are empty it calls `abort(topicId, 'no-subscribers')` | partial persisted as **`paused`** |
| Multi-window | window B opens a live topic | B sends `ai.projection.attach` → baseline + its own subscription; Main delivers the same message revisions to A and B | both windows render the same current messages |
| Channel / Agent | `AiStreamManager.send` in-process (no IPC) | scenario differs only by listener composition (table below) | per-listener effect |

**Topic status needs no `attach`.** Observers that only care "is this topic
live?" (sidebar loading indicators, topic-list status dots) don't register a
projection subscription. Every status transition writes the SharedCache key
`topic.stream.statuses.${topicId}`; observers read it via `useSharedCacheValue`
directly. Desktop message views use `ai.projection.attach`; only raw-stream
consumers use `ai.stream.attach`.

### Channel / Agent listener composition

Channel adapters and the agent scheduler call `AiStreamManager.send`
directly inside Main — no IPC. The scenario differences are entirely in the
listener composition:

| Scenario | Listeners | Effect |
|---|---|---|
| Desktop user message | `TopicMessageProjection` + `PersistenceListener` | projection subscriptions update the UI after Main accumulation; terminal persistence precedes terminal projection |
| Channel bot reply | `ChannelAdapterListener` + agent-session persistence listener | IM send + agents DB |
| Channel + desktop user watching | channel listeners + `TopicMessageProjection` | IM delivery and desktop message projection |
| API server SSE | `SseListener` + `PersistenceListener` | SSE push + persist |
| Translate | `WebContentsListener` | streams text to the renderer; the caller owns the result and Home persists through `ChatWrite` |

`translate.open` deliberately carries no `PersistenceListener`: it is a
chunks-only prompt stream with no message target. See
[Text Translation](./translation.md) for the renderer/Main boundary and Home's
`data-translation` write path.

## IPC contract

### Request channels (Renderer → Main)

| Channel | Payload | Response | Semantics |
|---|---|---|---|
| `ai.stream.open` | `AiStreamOpenRequest` (`submit-message` \| `regenerate-message`) | `{ mode, activeExecutions?, reservedMessages?, preserveActiveNode? }` | Open / inject; provider routes by topicId |
| `ai.projection.attach` | `{ target, subscriptionId }` | message baseline or `null` | Subscribe to a desktop topic or child view |
| `ai.projection.detach` | `{ target, subscriptionId }` | void | Release a desktop delivery subscription (execution continues) |
| `ai.stream.attach` | `{ topicId }` | `AiStreamAttachResponse` | Raw-stream consumers: subscribe and receive compact replay when streaming |
| `ai.stream.detach` | `{ topicId }` | void | Unsubscribe a raw-stream listener (stream continues) |
| `ai.stream.abort` | `{ topicId }` | void | Stop current generation; resolves after terminal persistence and the Agent runtime stop settle |

> Topic status snapshots need no dedicated IPC: a new window pulls every
> `topic.stream.statuses.${topicId}` entry via `Cache_GetAllShared` on
> mount, and `useSharedCacheValue` subscribes by topicId.

### Push channels (Main → Renderer)

| Channel | Payload | Notes |
|---|---|---|
| `ai.projection.changed` | `{ subscriptionId, update }` | Desktop message patches and owner state, scoped to the attached subscription |
| `ai.stream.chunk` | `{ topicId, executionId?, attemptId?, sequence?, anchorMessageId?, chunk }` | Managed executions include `attemptId` and `sequence`; **only sent to attached windows** |
| `ai.stream.done` | `{ topicId, executionId?, status, isTopicDone }` | `status ∈ { 'success', 'paused' }` — natural completion vs user abort; **only sent to attached windows** |
| `ai.stream.error` | `{ topicId, executionId?, isTopicDone, error }` | `SerializedError`; **only sent to attached windows** |

The three `ai.stream.*` events serve raw-stream listeners. Desktop root and child
views consume projection updates instead. The trusted initiating window for
session-scoped MCP interactions comes from the dispatch command, independently
of these observation subscriptions; a closed window or headless turn cannot
provide an interaction host.

Topic-level status transitions are NOT a bespoke IPC — they live in the
SharedCache key `topic.stream.statuses.${topicId}` (Main `setShared` →
built-in `Cache_Sync` broadcast). The entry shape is
`TopicStatusSnapshotEntry`:

```typescript
{
  status: 'pending' | 'streaming' | 'done' | 'aborted' | 'awaiting-approval' | 'error'
  activeExecutions: ActiveExecution[]         // execs currently `streaming`
  awaitingApprovalAnchors: ActiveExecution[]  // execs with pending approval tool-call ids
  lastCompletedAt?: number                    // bumped only on `done`; the fulfilled-badge read-receipt gate
}
```

`pending` doubles as the "new stream just created" signal — the old
dedicated stream-started IPC is unnecessary. Grace-period cleanup does NOT clear the
entry — terminal values (`done` / `aborted` / `error`) stay so renderer
consumers (DB-refresh trigger, awaiting-approval indicators, sidebar
badges) can observe them. The badge "should I show this?" gate is a
read-receipt: `entry.lastCompletedAt` (authoritative, bumped only on
`done`) compared against `topic.stream.last_seen_completion.${topicId}`
(cross-window shared cache, written by the renderer when the user
acknowledges).

**All traffic is keyed by topicId**; multi-model uses `executionId` to
demux chunks per model.

**Topic status vs message status.** Don't conflate:

- **Topic stream status** (SharedCache `topic.stream.statuses.${topicId}`):
  one entry per topic, source of truth is `ActiveStream.status`, valid
  only while the `ActiveStream` exists (+ grace period).
- **Assistant message status** (`AssistantMessageStatus`: `PENDING` /
  `PROCESSING` / `SUCCESS` / `ERROR`): one per assistant message,
  persisted in SQLite, written by `PersistenceListener.onDone/onError`.
  In multi-model, a single topic-level transition corresponds to N
  separate message rows.

## ChatContextProvider — per-topicId namespace dispatch

The `ai.stream.open` IpcApi handler delegates to `AiStreamManager.dispatch`,
which serializes the topic and calls `dispatchStreamRequest`
(`context/dispatch.ts`):

```
dispatchStreamRequest(manager, subscriber, req)
  → provider = providers.find(p => p.canHandle(req.topicId))
  → prepared = await provider.prepareDispatch(subscriber, req, { hasLiveStream })
  → result   = manager.send(prepared)        // ← the only manager.send call
  → return { mode, activeExecutions?, reservedMessages?, preserveActiveNode? }
```

Providers only "prepare" — they never call `manager.send` directly. Two
benefits:

- Provider unit tests assert on `PreparedDispatch` shape without mocking
  the manager.
- The restart / start / multi-model fan-out routing lives in exactly one
  place.

### Provider interface

```typescript
interface ChatContextProvider {
  readonly name: string
  canHandle(topicId: string): boolean
  prepareDispatch(
    subscriber: StreamListener,
    req: MainDispatchRequest,
    ctx: { hasLiveStream: boolean }
  ): Promise<PreparedDispatch>
}

interface PreparedDispatch {
  topicId: string
  models: ReadonlyArray<{ modelId: ExecutionId; request: AiStreamRequest; rootSpan?: Span }>
  listeners: StreamListener[]   // subscriber + per-execution PersistenceListener(s)
  pendingSteerUserMessageId?: string   // persistent steer branch only; marks the dispatch enqueue-only
  reservedMessages?: CherryUIMessage[] // user/assistant skeletons created for this dispatch
  siblingsGroupId?: number
  liveExecutionChange?:
    | { mode: 'replace' }
    | { mode: 'append'; groupAnchorMessageId: string; activateFallback: boolean }
  preserveActiveNode?: boolean
  lifecycle?: StreamLifecycle
}

// dispatch.ts also accepts two Main-internal variants synthesised internally —
// `continue-conversation` (tool-approval IPC handler) and `steer-continuation`
// (chat steer drain) — neither exposed over the renderer ↔ main contract.
type MainDispatchRequest = AiStreamOpenRequest | MainContinueConversationRequest | MainSteerContinuationRequest
```

### Built-in providers

| Provider | `canHandle` | Data layer | User message | Assistant message |
|---|---|---|---|---|
| **AgentChatContextProvider** | `topicId.startsWith('agent-session:')` | `agentMessageRepository` | written upfront | runtime provides `PersistenceListener(AgentSessionMessageBackend)` |
| **TemporaryChatContextProvider** | `temporaryChatService.hasTopic(topicId)` | `TemporaryChatService` (in-memory) | appended upfront | `PersistenceListener(TemporaryChatBackend)` appends on done |
| **PersistentChatContextProvider** | `true` (catch-all) | `messageService` + SQLite | transactional create | `PersistenceListener(MessageServiceBackend)` updates pending on done |

Order: Agent → Temporary → Persistent (first `canHandle === true`
wins).

### Persistence path comparison

| | Persistent | Temporary | Agent |
|---|---|---|---|
| User message timing | before stream (tree node) | before stream (append) | before stream (agents DB) |
| Assistant placeholder | created pending before stream | none | created pending before stream (atomic with user msg) |
| Terminal write | `update` placeholder | `append` new row | `update` placeholder (`persistAssistant`) |
| Backend | `MessageServiceBackend` | `TemporaryChatBackend` | `AgentSessionMessageBackend` |
| Multi-model | ✓ | ✗ (single-model) | ✗ (single-model) |
| Regenerate | ✓ | ✗ | ✗ |

### One PersistenceListener across all topic kinds

Persistent / Temporary / Agent / Translation all share the same
`PersistenceListener` class — only the injected `PersistenceBackend`
differs. The observer protocol (`modelId` filter, error part folding,
skip-when-no-finalMessage, swallow errors) is implemented once.

## AiService integration

`AiService` is a lifecycle service:

- **Streaming.** `streamText(request)` returns
  `Promise<ReadableStream<UIMessageChunk>>`, consumed by
  `AiStreamManager.runExecutionLoop`.
- **One-shot IPC gateway.** `generateText` / `checkModel` /
  `embedMany` / `generateImage` / `listModels`, registered as IPC
  handlers in `onInit`.

For text models, `checkModel` uses streaming when `supportsStreaming` is true;
otherwise it keeps non-streaming generation. Streaming probes consume the full
response in main and return only `{ latency }`, without creating a chat stream
or persisting messages. Success requires non-empty text and a normal `stop` or
`length` finish. The default 15-second total deadline and other modality probes
are unchanged; latency measures the entire probe, not time to first token.

`AiStreamManager` calls `await application.get('AiService').streamText(...)`.
Pre-stream errors (provider / model resolution, agent param build)
reject the returned Promise; mid-stream errors come through the returned
stream's error path — the two error paths never overlap.

## Grace period & reconnect

After a stream terminates, `ActiveStream` stays in memory for 30 s
(`config.gracePeriodMs`). During that window a returning user can
`attach` and pull `finalMessage` without a DB read. After expiry the
entry is evicted; subsequent `attach` returns `not-found` and the
renderer reads from the DB through `useQuery` (PersistenceListener has
already written by then).

After a naturally terminal stream, or after an awaited user Stop has crossed its
teardown barrier, a same-topic retry takes the start branch: `evictStream` first
clears the grace-period remnant (cancels the cleanup timer and drops the entry
from `activeStreams`), then creates the new stream. The grace-period entry never
blocks the new generation; an in-progress user Stop intentionally does, through
the topic dispatch lock, until terminal persistence and, for Agent sessions,
runtime teardown settle. See [IPC Transport → User Stop](./ipc-transport.md#user-stop) for why the
Renderer sends and awaits an explicit abort request even after calling AI SDK's
`stop()`.

**Terminal freshness invariant.** After awaiting terminal listener
dispatch, the manager must re-check `activeStreams.get(topicId) === stream`
before any topic-level side effect. Listener delivery for the old stream
still completes, but a stale callback cannot mutate its replacement.

## Edge case cheat sheet

| Case | Handling |
|---|---|
| User sends again on the same topic mid-stream (chat) | provider persists the steer row + `enqueuePendingSteer`; the running turn yields (`steerYield`) and persists as `success`, then `onExecutionDone` chains a `steer-continuation` |
| Retry immediately after stream ends | `send` takes start; `evictStream` clears the grace-period entry first |
| Window closes mid-stream | Window destruction removes its projection subscriptions; the next raw broadcast prunes dead `WebContentsListener`s. `PersistenceListener` doesn't depend on a window |
| All windows closed + `backgroundMode='continue'` | Stream continues; `PersistenceListener` persists when done |
| All windows closed + `backgroundMode='abort'` | `onChunk` aborts only when no non-projection listener and no projection observer remain; partial persisted as `paused` |
| Multi-window on same topic | Each window has its own `ai.projection.attach` subscription; all receive the same current message revisions |
| Same window re-attaches | Desktop views use a fresh subscription ID and ignore events from the old subscription; raw listeners use stable `wc:${wc.id}:${topicId}` IDs and upsert by ID |
| Attach mid-stream | `ai.projection.attach` returns the current message baseline; raw `ai.stream.attach` returns compact ring replay per execution. Neither changes runtime state |
| Ring overflow with pending approval | Eviction pauses while `pendingApprovalToolCallIds` is non-empty, so the approval's tool-input chunks stay replayable; it resumes with the chunk that resolves the approval |
| Multi-model + resubmit | the steer is queued once per topic; every model's execution yields via `steerYield`, and the single continuation answers it after the turn completes |
| Stream emits `tool-approval-request` | Its `toolCallId` enters `exec.pendingApprovalToolCallIds`; on stream end the topic surfaces `awaiting-approval` via the shared cache |
| Main process restart | `activeStreams` clears; in-flight streams are lost; the renderer re-reads from the DB |

## Design notes

### Testing strategy

- **Manager tests.** `new AiStreamManager({ maxBufferChunks: 3 })` via
  the optional config arg; state assertions go through `mgr.inspect(topicId)`;
  listener upsert / abort / backgroundMode are tested via behaviour
  (drive a chunk, assert which listeners received it).
- **Provider tests.** Assert on the returned `PreparedDispatch` shape
  directly — no manager mock.
- **PersistenceListener tests.** `TemporaryChatBackend` as the test
  vehicle covers the observer protocol once for every backend.
- All internal state has a public inspection API; production and tests
  share the same contract.
