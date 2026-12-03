# Pi integration

`PiRuntimeConnection` connects desktop root sessions through `createPiRuntime` from
`@cherrystudio/agent-runtime-pi`. Cherry owns product messages and branch bindings; Pi owns
native history and execution. The connection installs shared `agent-behavior` rules through production
`HostPorts` and observes each live child independently. The
[Durable desktop driver](../piDurable/README.md) reuses the gateway binding, behavior
host, approval facts, shell helpers and tool renderer with its own native owner.

The Pi adapter is a production dependency loaded with dynamic `import()`. Keep its ESM-only native
dependencies outside the bundled CommonJS Main entry; a static import fails during Electron startup.

## Model requests

The gateway binding records the serving route on successful native replies.
Before Pi converts a later request, the binding remaps matching history to the
current runtime registration so signed blocks can survive reopening. Foreign
history uses Pi's native conversion to remove replay state while preserving
ordinary text and client tool pairs. An active tool result that needs its source
route continues on the original route when available. The trusted object
transport checks that the resolved SDK route still matches before sending.

```text
Pi session → native Pi provider → protocol objects → Cherry gateway → AI SDK execution
```

Pi owns context, streaming, reasoning replay, tools and compaction. Cherry's gateway owns provider
selection, upstream credentials and billing. Pi's native transcript remains the replay source;
product messages are a display projection. Tools advertised to the gateway have no executor there.

The desktop driver reopens the original transcript when it can verify its identity,
including through a persisted resume token if the branch binding is missing.
It uses the [Session reference history](../../../../../docs/dev/references/ai/agent-session-runtime.md#first-submission-without-native-history)
to continue in a fresh native session when the original transcript cannot be located.

Pi and Pi Durable use one gateway compatibility predicate for model selection, child catalogs and
native binding. The desktop binding injects native protocol object transports; upstream API keys,
OAuth refresh and provider request patches stay in Cherry's provider execution. There is no desktop
direct-provider route or Pi-specific OAuth stream wrapper.

Executable child candidates require both the model and its provider to be enabled. The gateway
still validates availability for each request after selection.

The binding preserves the model's native protocol when the gateway supports it. The model route
uses `providerId:apiModelId`; the gateway resolves the configured Cherry model. A typed in-process context
captures the Agent session; native response IDs associate completed calls with root or child messages.
No internal HTTP listener, request JSON codec or SSE formatter is used. Restarting an HTTP listener
does not retire these connections. The same context carries reasoning, tier and Fast settings
to the same Cherry parameter builder used by other requests.

The behavior adapter, native provider and AI SDK built-in retries remain disabled. Internal object
requests reuse `AiService`'s `createRetryableWrap` (`ai-retry`), with three retries after the first
attempt on the same provider, model and request. The wrapper is applied after provider middleware,
so every attempt retains request transforms, tracing and usage capture.
Retryable failures before the first content chunk can retry, including errors delivered after the
upstream stream opens. Once text, reasoning or tool-input content has been forwarded, the stream
is not replayed. Cancellation stops pending backoff; exhaustion reports the last upstream error.
The explicit request count enables retries independently of the chat retry toggle and count;
backoff follows `chat.retry.backoff_enabled` and honors `Retry-After`. API-key and model fallback
remain disabled. HTTP gateway requests retain their existing no-retry policy.
The shared binding also lets [Pi Durable](../piDurable/README.md) handle recognized transport
failures in its native generation checkpoint.
Caller retry events travel through a typed gateway callback, outside native protocol events.
The binding identifies the native call owner so root and child replies reuse the chat
`data-retry` status independently. Settlement or cancellation clears the status; child
projections apply it only to their live view, never to native history or the product archive.
Native usage is for context and display; it must not create another billing record. Only root model
calls emit native usage updates on the root stream; child, summary and verifier calls still contribute
to gateway billing. Desktop-owned summaries freeze their initiating owner before the gateway hop. Product message totals use the gateway's aggregated provider calls.
Model metadata, native errors and tool validation follow Pi's provider implementation. There is no
`ModelCallPort`, custom AI SDK stream protocol, metadata codec or implicit session requirement.

## Telemetry

Model traces come from the gateway's AI SDK and upstream HTTP instrumentation. The binding forwards
an explicit native Durable phase parent in that context; an explicit child capture keeps its own
owner and parent when a root binding makes a detached call. The binding creates
no model span and writes no billing record. Ordinary Pi 1.5.0 has no native tool-span API,
so tool details remain in its transcript. The host does not reconstruct tool spans from message events.

The desktop connection classifies native input outcomes before forwarding failures. Cancellation,
output limits and known provider failures remain local; unexpected runtime and projection failures
remain eligible for error reporting. Capture ownership follows the original error through the
terminal event, so the outer session boundary cannot report it again.
Manual compaction's original thrown error inherits capture ownership only when the runtime
identifies the matching root's failed compaction event. Post-compaction callback failures and
unrelated background errors remain separate reporting candidates.

## Host ports

`piBehaviorHost.ts` connects shared behavior to the existing approval registry, question cards, model
catalog, native Pi model binding and output files. `piApprovalFacts.ts` collects tool, workspace and
interaction facts; `agent-behavior` decides permission policy. Cross-session delegation still requires
an interactive user turn. Root and child threads use the root's live agent permission mode,
interaction state and tool restrictions; delegation never grants `bypassPermissions`.

Approval and question identities use `CallRef`. The Pi facet resolves these opaque keys to native
`toolCallId` values for cards, including nested calls. Persisted approval outcomes are read from the
existing message parts; pending questions do not resume after restart. No new database table is used.

Pi and Pi Durable generate compaction summaries using their native runtimes. Each native summary request is
metered, and its reported usage is attributed to the initiating goal and child run. The gateway remains the sole
writer of provider billing records. Goal completion calls the verifier through the gateway without a tool loop.
`agent-behavior` provides `vcc_recall`; the old pi-vcc extension and build artifact are removed.
Large tool output is saved under `feature.agents.outputs`, which read tools may access.

## Desktop ownership

The root adapter forwards a native source snapshot for structural reconciliation and delivers text suffixes
directly. Main applies display metadata at the boundary, and `RootMessageProjection` owns the accepted
parts. Child output uses an independent `ChildThreadProjection` and product archive;
the parent reply carries task-card metadata. Goal rounds and background delivery announce autonomous
turn boundaries.
Observation loss fails the turn and retires the owner.

Closing an active session records user-stop for the root and its children before owner shutdown.
After the product archive is trashed or deleted, close goes directly through owner shutdown,
which aborts and drains native work without reading the removed approval history.

`PiRuntimeConnection` remains the bridge to `AgentSessionRuntimeService`: it owns product input
persistence, branch bindings, message views, trace context and configuration reconciliation. Retiring the
class requires moving those consumers to `ThreadHandle`; installing behavior alone does not remove it.

Before dispatch, Main binds the existing user row to its native context; placement adds the native
input entry ID. Input outcomes remain in the live runtime projection; Main owns product reply
identity and joins billing through native response identity.
Saving an assistant row confirms its branch binding and stores its resume token and checkpoint in
the same transaction. Attachments retain Cherry's existing file-path input representation.

A root opens only the native identity bound to its captured product branch. Confirmed or previously
submitted contexts require one existing, identity-checked file. Only a never-submitted creation intent
may have no file yet; Pi flushes lazily, except that locally handled commands explicitly persist
their native state before acknowledgement. Cherry publishes its resume token after native persistence.
There is no reconstruction of native files from product messages. For a branch without prior
native input, the Session host can include product history as model-only reference context in the
first submission, using ordinary attachment paths. Fresh bindings capture the selected product
position so siblings do not share an unrelated native conversation.
The connection stays owned while idle until explicit retirement or application shutdown; stopping cancels native execution and manual compaction before
waiting for admission to finish. Queued inputs Pi never placed are marked aborted in the live projection
and are not automatically resent after a stop/error. Startup terminalizes Pi's abandoned product
placeholders while preserving native bindings and history; delivery recovery owns persisted delivery turns.

Child projection consumes the public `ThreadHandle` and committed content supplied by the connection.
It never imports Pi types or dispatches input. The connection reads the typed `pi.archive()` facet,
which proves native entry/live-message aliases and excludes inherited parent context, and submits child
input through its native owner. Archive messages use the existing shared message model, with stable
product IDs and source mappings saved atomically. IPC sends a snapshot on attach and ordered patches
afterward; detaching a window leaves the native observer and archive writer alive.
An attachment during child creation waits for its native projection, including pending model
configuration. Terminal tool output or owner/turn completion ends an unavailable child's wait.

Backup/restore seals child-input admission in `AgentSessionRuntimeService`. After admitted inputs
return, `drainChildWrites()` waits for the shared native behavior and its reporting jobs through
`pi.settled()`, then refreshes child archives. A submission acknowledgement alone does not establish
that writes have ended. A failed archive flush rejects the drain and can be retried.

Reopening a parent restores identity-checked child files without starting work. Missing owners leave
saved child output readable. A restored parent's stop policy still applies to child continuation;
an independent archive is never a writable root. Shutdown quiesces native execution, reconciles
committed child history while its access remains readable, and releases access after archive flush.

## Verification boundaries

Native session, goal and subagent tests live in `packages/agent-runtime-pi/tests/`. They use Pi
providers directly, including scripted native streams with fixed usage for budget assertions.
`gatewayIntegration.test.ts` exercises real gateway
execution, provider selection, request options, cancellation, object delivery and SQLite billing against a loopback upstream.
It also rejects internal request JSON encoding and SSE formatting for all four native protocols.
`PiRuntimeConnection.native.test.ts` covers desktop connection ownership and native context associations
with a native test provider substituted at the model-binding boundary.
The integration uses the real `ApiGatewayService` object-call and capture methods. Native request
timeouts and hook-failure cleanup are covered separately from upstream idle detection.
Live-provider and Electron acceptance remain separate checks.

Memory protection also runs at connection admission and the authenticated gateway's provider transport.
A scope containing expired, forgotten or invalid entry metadata currently rejects continuation, including
native summaries and replay; controlled invalidation retires the connection. This is a conservative
refusal policy, not clean-context reconstruction. Fresh-session admission in a protected scope and
persisted memory-exposure bindings remain unfinished. Prompt extension exceptions alone are not a
security boundary because Pi's extension runner catches them.
