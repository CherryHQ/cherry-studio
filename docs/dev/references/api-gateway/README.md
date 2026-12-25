---
description: Unified Gateway purpose, start and stop controls, automatic startup, and HTTP protocol reference
sources:
  - src/main/features/apiGateway
  - src/main/ai/runtime/agentApiGateway.ts
  - src/main/services/PdfTranslationService.ts
  - src/renderer/components/ApiGatewayPanel.tsx
  - src/renderer/pages/apiGateway
  - src/renderer/routes/app/api-gateway.tsx
  - src/renderer/pages/launchpad/LaunchpadPage.tsx
  - src/renderer/hooks/useApiGateway.ts
  - src/renderer/pages/settings/ToolSettings/ApiGatewaySettings
  - src/renderer/components/DeviceConnectionsPanel
  - src/renderer/routes/settings/device-connections.tsx
  - src/renderer/pages/phoneRemote
  - src/renderer/routes/app/phone-remote.tsx
---

# Unified Gateway Reference

The **Unified Gateway** exposes Cherry Studio's AI capabilities over a local HTTP
server that speaks the **OpenAI**, **Anthropic**, and **Gemini** wire protocols,
plus Cherry REST and Streamable HTTP MCP endpoints. Compatible clients can point at
`http://127.0.0.1:23333` and drive whatever provider/model the desktop app has
configured — Cherry becomes a universal translation gateway in front of every
provider it knows.

Every generation endpoint converts its inbound dialect to SDK messages, tools,
and provider options, then makes one SDK call. The selected SDK provider adapter
owns outgoing serialization and transport, including same-protocol requests.
This preserves supported semantics, not arbitrary wire fields or byte identity.
There is no separate raw HTTP branch. Desktop Pi and Pi Durable inject native protocol object
transports into this same conversion and execution path. They exchange request/event objects
without an internal HTTP listener, request JSON encoding or SSE formatting. Native replay and
tools remain in Pi; external clients, including Claude Code, keep HTTP.
Object calls carry a typed trusted context for session ownership, request selections and usage.
They do not authenticate through synthetic bearer headers. Explicit child captures take precedence
over a root binding's defaults and ambient trace parent.

Generation requests route through main's `AiStreamManager` as equal,
**non-persisting** subscribers (alongside the renderer's `WebContentsListener`
and the IM `ChannelAdapterListener`), and the resulting `UIMessageChunk` stream
is translated back into the caller's dialect by the adapter system. Models,
knowledge, and MCP routes call their owning services directly. Client tool calls with object arguments retain their names, identities and arguments even when
input validation fails; the client harness validates them and can return a tool error for model correction.
String-argument protocols (OpenAI Chat Completions, OpenAI Responses, and streaming Anthropic Messages) also forward non-empty invalid tool arguments as wire strings so client runtimes can reject them and return a tool error to the model.
Object-only outputs (Gemini and non-streaming Anthropic) and empty or missing tool arguments terminate the response through its error channel because they cannot be represented as malformed tool argument objects without changing their meaning. The gateway never executes client
tools or substitutes an empty argument object for invalid input.

Chat Completions, Responses, and Anthropic Messages stream the client's tool name
and argument fragments as soon as the upstream adapter supplies them. A tool-only
response can start streaming before the full argument object is available.
Non-streaming responses contain complete calls. Chat Completions sends a separate
usage-only streaming chunk when the caller sets `stream_options.include_usage`.

The three generation endpoints convert JSON Schema output requests and portable
attachments supported by the selected model and SDK adapter. Responses calls
carry their history in the request, including the calls and results from a
parallel tool batch. Responses upstreams that cannot represent a caller's explicit
stop sequences return a capability error. Native Anthropic replies retain the
sequence that caused a `stop_sequence` termination.

Authenticated internal requests can carry Cherry reasoning, service-tier and Fast selections;
external callers cannot override these through internal headers.
Internal Agent calls to `POST /v1/messages` share a request-size-weighted allowance
before conversion and outbound encoding. Larger image-heavy calls may wait for a
previous response to finish, fail, or disconnect. The queued call retains its full
model history. Cancelling a queued call lets the next request proceed as soon as
the available allowance can cover it.

Responses reasoning preserves provider-issued item IDs and encrypted content in both streaming and
non-streaming output and on subsequent input, including items with no readable summary. The gateway
uses AI SDK provider metadata for this round trip; it does not decrypt or synthesize the encrypted state.
Chat Completions retains OpenRouter structured `reasoning_details`, including encrypted-only state, on output and subsequent input. Repeated cumulative metadata snapshots produce one native replay signature. Anthropic redacted thinking retains its ciphertext as `redacted_thinking`. Gemini text and thought
parts retain their signatures, including metadata-only deltas. The pinned AI SDK patch forwards empty
text deltas carrying provider metadata so those updates reach both native replay and accumulated output.

OpenAI usage retains reported cache-read and cache-write breakdowns without changing cache-inclusive input totals. Anthropic reports uncached input separately from cache reads/writes and retains reported `thinking_tokens`. Unreported breakdowns remain absent. A final token-limit or filtering outcome takes precedence over earlier tool calls; successful tool calls cannot turn a truncated or filtered response into normal completion.

Gemini HTTP and object requests share the same configuration mapping. It includes sampling,
penalties and seed, JSON/schema output, function selection, safety settings, cached content,
labels, media options, service tier and continuation tokens supported by the pinned Google
language provider. Explicit safety settings override Cherry defaults. Trusted reasoning
selection replaces only thinking configuration. `ANY` and `VALIDATED` restrictions use the
SDK's tool choice and active-tool subset; client tools still have no gateway executor.

Generated files retain `inlineData` and thought signatures. Terminal responses retain native
finish reasons, safety feedback, finish messages, reported service tier and continuation tokens.
Pi text sessions retain their native output capabilities; forwarding image parts does not add
an image display feature to those sessions. The pinned provider supports `TEXT` and `IMAGE`
output, not speech generation. Object calls accept disabled client automatic function calling and continuation;
enabling client-side execution or requesting unsupported local functionality raises an SDK
capability error without fabricating an HTTP 400. Actual upstream HTTP errors retain their
provider status.

> **Naming.** React components and the lifecycle service use `apiGateway`;
> IpcApi routes use `api_gateway.*`; Preference and Shared Cache keys use
> `feature.api_gateway.*`. The retired `csaas` alias is not part of the current
> surface.

## Decide whether you need the gateway

The gateway lets other programs use the providers, models, knowledge bases, and
MCP servers configured in Cherry Studio. It also bridges models for some Agent
runtimes and PDF translation. Ordinary chats in Cherry Studio do not require you
to enable it. It is disabled by default.

| Use case | When the gateway is needed |
|---|---|
| Another local app uses Cherry Studio's models | Start it and copy the client’s gateway URL. Model requests on loopback do not require a key. The gateway translates supported API protocols for the configured provider. |
| An Agent uses a Cherry-managed model | Pi and Pi Durable call the gateway in process without a listener. Claude Code uses the internal loopback listener, started on demand independently of the public gateway setting. |
| PDF translation | Cherry Studio starts the gateway temporarily for the translation task and releases it afterward. You do not need to enable it manually. |
| A paired device connects to Cherry Studio | For LAN or VPN, choose **Custom → LAN / VPN connection → Allow network access** in **Phone Remote** (sidebar, Launchpad, or **Settings → Phone Remote**), then continue to the scan step and approve pairing. Allowing network access starts the gateway if needed. See [LAN exposure](#lan-exposure) for the access boundary. |

### Start the gateway for a client

1. Configure a working provider and model in **Settings → Model Provider** for
   model requests. Keep Cherry Studio running while the client uses the gateway.
2. Open **Unified Gateway** from the Launchpad apps grid. Right-click the Launchpad tile to pin it to the sidebar. While stopped, choose an available port
   between `1000` and `65535` if the default `23333` is already in use.
3. Click **Start** and wait for **Running**.
4. Under **Connect on this computer**, copy the Base URL (`/v1`) or the full
   request URL for Chat Completions, Responses, or Anthropic Messages.
5. Find the model in the **Models** list below the URLs and copy its ID into your client. The copied ID
   includes the provider prefix required by the gateway, such as
   `anthropic:claude-sonnet-4-6`.

To connect from another machine, enable **Share on local network**, select the
interface address, and copy the appropriate URL and API key. Local model calls
work without the key.

### Stop the gateway and automatic startup

Open **Unified Gateway** from the Launchpad and click **Stop**. This clears the saved
startup setting and closes remote-device sessions. LAN API sharing remains configured for the next start.
Gateway-dependent clients and Agent routes need the gateway again before they can
be used. Ordinary chats can continue without it.

To restart a running gateway, choose **Restart** from the menu next to **Stop** in the page header.

An active PDF translation can keep the local gateway running after **Stop**;
the notification explains that shutdown is deferred. Let the translation finish
or cancel it. Once the last task releases the gateway, it stops unless you have
chosen **Start** or **Enable** again. **Restart** is unavailable during these
temporary tasks.

### Understand why it starts automatically

- Clicking **Start**, or accepting an Agent's **Enable the Unified Gateway?** prompt,
  saves the enabled setting. The gateway then starts on future Cherry Studio
  launches until you click **Stop**.
- PDF translation uses the gateway temporarily without changing that saved
  setting. If it was disabled, it stops again after the last translation task;
  if you had enabled it, it stays running.
- Upgrading from v1 preserves a previously enabled API Server setting. Check
  **Launchpad → Unified Gateway** and click **Stop** if you no longer use it.

## Where the code lives

```
src/main/features/apiGateway/        ← the HTTP server (Elysia + @elysia/node)
├── server.ts                        ← `ApiGateway` class: listen / stop, http timeouts
├── app.ts                           ← `buildApp()`: CORS, OpenAPI docs, request-id, error handler, route mounting
├── openapiDocs.ts                   ← localized OpenAPI generation and Scalar page
├── errors.ts                        ← `gatewayErrorHandler` (path → anthropic/openai/google/rest envelopes),
│                                       `buildStreamErrorFrame` (streaming error/timeout frames), `transformOpenAiError`
├── ApiGatewayService.ts             ← lifecycle owner, preference intent, internal listener, running-state reconciler
├── McpSessionStore.ts               ← bounded live Streamable HTTP MCP sessions
├── ModernMcpProxy.ts                ← MCP 2026-07-28 discovery, MRTR and subscriptions
├── gatewayRequest.ts                ← trusted request options and admitted provider/endpoint resolution
├── prepareGatewayMessage.ts         ← shared protocol conversion and request overrides
├── objectStream.ts                  ← native protocol object transport for Pi / Pi Durable
├── proxyStream.ts                   ← `processMessage()` — converter → single SDK call → response adapter
├── reasoningCache.ts                ← Google signatures and OpenRouter reasoning details captured per tool call
├── providerExport.ts                ← provider/model export payload served to paired devices over remote access
├── middleware/
│   └── auth.ts                      ← desktop API-key auth
├── routes/
│   ├── messages.ts                  ← POST /v1/messages, POST /v1/messages/count_tokens (Anthropic)
│   ├── chat.ts                      ← POST /v1/chat/completions (OpenAI Chat)
│   ├── responses.ts                 ← POST /v1/responses (OpenAI Responses)
│   ├── gemini.ts                    ← POST /v1beta/models/{model}:{method}
│   ├── models.ts                    ← GET  /v1/models
│   ├── knowledge.ts                 ← GET/POST /v1/knowledge-bases[/search|/:id]
│   ├── mcp.ts                       ← MCP catalog + Streamable HTTP proxy
│   └── schemas.ts                   ← loose Zod body schemas (validate only what the gateway needs)
├── tokens/                          ← Anthropic/Gemini token estimation and wire-tool projections
├── utils/
│   └── models.ts                    ← `getModels()` — the /v1/models data path (never throws)
└── adapters/
    ├── interfaces.ts                ← `IMessageConverter` / `IStreamAdapter` / `ISseFormatter` contracts
    ├── converters/                  ← input dialect → AI SDK `UIMessage[]` + tools + options
    ├── stream/                      ← `UIMessageChunk` → output dialect events (push API)
    ├── formatters/                  ← output event → SSE wire string
    └── factory/                     ← `MessageConverterFactory`, `StreamAdapterFactory`

src/shared/ipc/schemas/apiGateway.ts      ← lifecycle commands, remote invitation/claim decisions, and event contracts
src/main/ipc/handlers/apiGateway.ts       ← thin lifecycle-service adapters
src/main/data/services/ApiGatewayPairedDeviceService.ts ← paired-device persistence + remote authorization grants
src/renderer/hooks/useApiGateway.ts       ← renderer state (config + running + loading) and actions
src/renderer/pages/settings/ToolSettings/ApiGatewaySettings/   ← API client settings UI
src/renderer/components/DeviceConnectionsPanel/                ← Phone Remote panel: remote pairing approval and paired-device access UI
src/renderer/pages/phoneRemote/                                ← Phone Remote app page (`/app/phone-remote`)
src/renderer/routes/settings/device-connections.tsx             ← Settings entry for the same panel
```

## HTTP surface

`buildApp()` (`app.ts`) assembles one Elysia app on the `@elysia/node` adapter.
CORS is open (`origin: true`); every request is stamped with an `X-Request-ID`
and its latency logged on completion.

### Public (no auth)

| Method & path | Purpose |
|---|---|
| `GET /` | API information (name, version, endpoint map) |
| `GET /health` | Health check (`{ status, timestamp, version }`) |
| `GET /openapi` | Scalar API docs UI (front-end assets load from a CDN — see note) |
| `GET /openapi/json` | OpenAPI JSON spec (fully local) |

Remote devices do not use HTTP routes: the LAN listener upgrades
`GET /v1/remote/connect` to the encrypted WebSocket owned by
`src/main/services/remoteAccess/` (pairing, configuration export, Agent access).

> **Offline note.** `renderDocsPage` points Scalar at a pinned jsDelivr bundle,
> so `GET /openapi` (the human docs UI) needs network. `GET /openapi/json` — the
> machine-readable spec that programmatic clients/SDKs consume — is always
> served locally and is unaffected.

### Protected API routes

Mounted under a single `Elysia({ prefix: '/v1' })` that `.use(bearer())` and
applies a **`scoped`** auth guard — so the guard covers every `/v1` plugin but
none of the public routes above. Gemini's `/v1beta` group has its own local
guard, described below.

| Method & path | Dialect | In → out format |
|---|---|---|
| `POST /v1/messages` | Anthropic | `anthropic` → `anthropic` |
| `POST /v1/messages/count_tokens` | Anthropic | token estimate over the converted request; anthropic-dialect endpoints forward it to the provider's own `count_tokens` (via the app proxy/auth), other dialects stay local; no stream |
| `POST /v1/chat/completions` | OpenAI Chat | `openai` → `openai` |
| `POST /v1/agents/grok-build/session-summary/chat/completions` | Grok Build session summary | OpenAI Chat with a route-specific reasoning default for the forced `session_title` tool |
| `POST /v1/responses` | OpenAI Responses | `openai-responses` → `openai-responses` |
| `POST /v1beta/models/{provider:model}:generateContent` | Gemini | `gemini` → Gemini JSON |
| `POST /v1beta/models/{provider:model}:streamGenerateContent?alt=sse` | Gemini | `gemini` → Gemini SSE |
| `POST /v1beta/models/{provider:model}:countTokens` | Gemini | local converted-request estimate |
| `GET /v1/models` | OpenAI list | `{ object:'list', data:[…] }`, ids are `providerId:modelId` (offset/limit) |
| `GET /v1/knowledge-bases` | Cherry REST | list (offset/limit) |
| `POST /v1/knowledge-bases/search` | Cherry REST | semantic search across bases |
| `GET /v1/knowledge-bases/:id` | Cherry REST | single base |
| `GET /v1/mcps` | Cherry REST | active MCP server catalog with gateway URLs |
| `GET /v1/mcps/:id` | Cherry REST | one active server plus its warmed tool catalog |
| `POST /v1/mcps/:id/mcp` | MCP Streamable HTTP | modern discovery/requests/subscriptions or legacy initialize/session requests |

The model in every chat/messages/responses body is `"<providerId>:<modelId>"`
(split on the **first** `:`), e.g. `anthropic:claude-sonnet-4-6`.

Agent-specific routes share authentication, model resolution and protocol conversion
with the standard gateway routes. The Grok Build route requests reasoning effort
`none` for its title tool. The selected model's adapter owns the upstream wire format.

Gemini routes carry a separate local auth guard because Gemini clients use
`x-goog-api-key` or `?key=`. The `/v1` scoped guard must not intercept `/v1beta`.

The MCP proxy validates browser `Origin` as loopback-only to prevent DNS
rebinding. Native clients normally send no `Origin`. Live sessions are bounded
and owned by `McpSessionStore`; GET carries server push and DELETE terminates a
legacy session. Modern clients use the same URL with MCP 2026-07-28 discovery
and subscriptions; the SDK classifies the request before it enters either
transport. Both paths retain API-key and Origin checks, request cancellation,
progress, disabled-tool filtering, and tool-list change notifications.

For modern upstream servers, the modern proxy forwards `input_required`, opaque
`requestState`, and `inputResponses` to the external client. Elicitation,
sampling and roots are limited to that client's advertised capabilities; these
requests do not open a desktop consent dialog. Upstream OAuth credentials must
already be configured through the desktop. Legacy callers continue through the
v1 bridge; scalar and array structured results also receive a JSON text
projection so legacy clients can consume them.

### LAN exposure

The gateway listens on `127.0.0.1` and `::1` by default at its configured port (default
`23333`). Allowing network access rebinds to all IPv4 / IPv6 interfaces (`0.0.0.0` and `::`).
Two explicit listeners share that port and the MCP session store; the IPv6 socket uses `ipv6Only: true`.
If IPv6 is unavailable, IPv4 remains usable and only its addresses are advertised.
A port conflict fails startup and releases both listeners. Local HTTP and remote WebSocket clients share the port. Rebinding only
releases the listening handles; existing local streams and MCP sessions continue.
An OS-refused bind (`EACCES` from `listen`) on the internal loopback gateway triggers up to two automatic retries, each with a fresh server and an OS-assigned port. Concurrent internal consumers share the same three-attempt budget. Failed starts release their listeners before retrying; exhaustion reports the final failed address/port and allows a later request to try again. Other errors are not retried automatically. The public gateway reports recovery guidance and keeps its configured port; change the port in Settings and click Start to retry.
Device pairing and LAN model API sharing have separate controls. Either can
widen the listener, and disabling one leaves the other available. When both
are off, the listener returns to loopback.

The root guard checks the socket peer before CORS. LAN model API sharing allows
model listing, generation, and token counting after API key verification.
Phone Remote pairing allows the encrypted `/v1/remote/connect` WebSocket upgrade.
MCP, knowledge bases, and OpenAPI docs remain loopback-only. Plain HTTP does
not encrypt the gateway key.

Enabling sharing prepares the key before opening access. Disabling it rejects
subsequent LAN model requests, including on previously accepted connections.
If a listener rebind fails, the gateway attempts to restore its previous bind.

### Internal listener for Cherry consumers

Claude Code and PDF translation reach models through a second listener that
`ApiGatewayService` starts on `127.0.0.1` with an ephemeral port the first time
it is needed. It is independent of the user's `enabled` preference and stays up
until the service stops. Its keys live only in memory. `ensureInternalGateway`
issues Claude Code a credential bound to its Agent session. The listener
verifies that credential against the claimed session before opening its replay
checkpoint. Calling `ensureInternalGateway` without a session ID returns the
general internal key, which grants no checkpoint access.
`createScopedCredential({ paths, model })` issues a key for a single consumer run
that only calls those paths with that model and is revoked by `dispose`. Local
Agent connections may additionally bind `agentSessionId` in this in-memory scope;
request headers cannot override that binding or attribute an unbound scoped key.
Every scoped credential uses the public Cloud catalog, including Code tools and
BabelDOC PDF translation. Binding an Agent session ID does not change this rule.
Work agent session credentials keep their existing access.
The runtime host resolves the active assistant message at request start. The
internal listener accepts only those keys, sent in a header. The public listener
rejects internal credentials. The public gateway lists enabled CherryAI subscription
chat models as `cherryai-subscription:<apiModelId>` only when the current Cherry
Cloud snapshot both grants them and lists them in the server's gateway catalog
(`gatewayAvailableModelIds`). Public and scoped generation requests check the final
model after continuation routing. An unreadable catalog opens no Cloud models. Token-count
endpoints skip the catalog and estimate from the stored model. If the snapshot
refresh fails or takes longer than one second, the directory returns the other
providers' models. The provider checks entitlements before sending
requests, and the server enforces quota. Internal consumers still apply
their feature-specific model selection rules. Gateway requests run without
Cherry's retries or fallback models.

Internal Anthropic requests prefer Anthropic Messages when the model declares
that endpoint and the provider configures it. This preserves native thinking
signatures and tool replay for multi-protocol models. Otherwise normal endpoint
resolution applies; public requests keep their configured default. Conversion
and execution share the selected provider/model snapshot without changing the
stored model catalog.

## Request flow (generation routes)

The OpenAI, Anthropic, and Gemini generation routes call
`processMessage({ params, inputFormat, outputFormat, signal })` in
`proxyStream.ts`. That function is the heart of the gateway:

1. **Resolve model.** Read `params.model`, split on the first `:` into
   `providerId` / `modelId`, build a `uniqueModelId` via `createUniqueModelId`.
   `params.stream === true` selects streaming vs. JSON.
2. **Validate trusted Agent history.** After the request authenticates with the
   internal Agent key, Anthropic-format history is checked before conversion.
   Deeply identical duplicate `tool_use` / `tool_result` blocks are
   losslessly folded; conflicting reuse of an ID returns HTTP 400. This condition
   depends only on the internal Agent key and Anthropic input format, not the target
   provider.
3. **Convert input.** `MessageConverterFactory.create(inputFormat, …)` returns
   the dialect's `IMessageConverter`, which yields:
   - `toUIMessages(params)` → AI SDK `UIMessage[]` (a system/instructions
     prompt becomes a leading `role: 'system'` message). For Responses → Responses,
     adapters supporting the provider option keep top-level `instructions` separate
     from developer history, including an explicitly empty string. Open Responses
     and xAI Responses instead retain the leading system message because their
     SDK adapters derive instructions from messages.
   - `toAiSdkTools(params)` → a `ToolSet` of **client tools** (no `execute`):
     the model emits the call and the gateway forwards it to the caller.
   - `extractStreamOptions(params)` → sampling (`temperature`, `topP`,
     `topK`, `maxOutputTokens`, `stopSequences`).
   - `extractProviderOptions(provider, params)` → reasoning/thinking options
     (the `Provider` is loaded best-effort from `ProviderService`).

   For authenticated internal requests, `utils/imageHistoryBudget.ts` then bounds
   the inline images against the upstream's request body limit
   (`upstreamBodyLimit`: 5 MiB for Radeon Cloud, 32 MiB otherwise).
   `compactInlineImages` first re-encodes any image larger than 1/8 of the limit
   as JPEG at the same pixel dimensions, so click coordinates on screenshots stay
   valid. `pruneHistoryImages` then turns the oldest images outside the current
   turn into a text placeholder once they exceed 5/8 of the limit, until at most
   3/8 remain (20 and 12 MiB for 32 MiB). The current turn is every message
   after the last assistant message, or the last user message when an assistant
   message ends the history. The budget runs before the synthetic continuation
   is appended. The amount removed is rounded up to
   steps of 1/8 of the limit, so the cached prefix rarely moves. Only this request changes; the
   caller's stored history and external callers' requests are unchanged.
4. **Assemble overrides.** Sampling + tools + provider options are merged into a
   single `CallOverrides` object — the gateway is **assistant-agnostic**, so
   everything is passed per-request (merged at highest precedence inside
   `buildAgentParams`).
5. **Pick the output adapter.** `StreamAdapterFactory.createAdapter(outputFormat)`
   + `.getFormatter(outputFormat)` give the `IStreamAdapter` (state machine that
   turns `UIMessageChunk`s into dialect events) and the `ISseFormatter` (event →
   SSE string).
6. **Drive the stream.** With `streamId = "gateway-<uuid>"`, call
   `AiStreamManager.streamPrompt({ streamId, uniqueModelId, resolvedModel, messages, listener,
   callOverrides, contextOwner: 'caller', idleTimeoutMs })`. Caller ownership
   keeps externally managed history out of Cherry's context-build and in-loop
   compaction middleware. This uses the **`promptStreamLifecycle`** — no status
   broadcast, no attach/reconnect, no persistence; the stream evicts immediately
   at terminal.
   - **Streaming**: an `SseListener` with a push-API `formatChunk` /
     `formatDone` / `formatPaused` / `formatError` pipes the adapter's events
     through the formatter into a `text/event-stream` `ReadableStream`. The
     response is withheld behind a startup-commit barrier until the first
     provider-semantic chunk or clean completion; protocol scaffolding such as
     `start` is buffered but does not commit HTTP 200.
   - **Non-streaming**: a plain `StreamListener` feeds every chunk into the
     adapter to accumulate state, then `adapter.buildNonStreamingResponse()` is
     returned as a JSON `Response`.
7. **Abort & timeout.** The route's `request.signal` (client disconnect) calls
   `aiStreamManager.abort(streamId, …)`. An idle (no-chunk) timeout —
   **20 minutes** (`GATEWAY_STREAM_IDLE_TIMEOUT_MS`) — surfaces as an upstream
   pause. Upstream pauses and [recognized statusless interruptions](#error-handling)
   surface as a **failure**, not a truncated success: before streaming response
   commitment and for non-streaming requests they return **504**; after commitment
   they emit a per-dialect error frame (`buildStreamErrorFrame`). Client disconnect
   abandons the response without surfacing a gateway error.
   The server's per-request timeout is **5 minutes** (`server.ts`),
   with `setTimeout(0)` so live SSE connections are not socket-timed-out.

```
client  ──HTTP──▶  route  ──▶  processMessage
                                  │  converter (in dialect → UIMessage[] + tools + overrides)
                                  ▼
                          AiStreamManager.streamPrompt  (equal, non-persisting subscriber)
                                  │  UIMessageChunk stream
                                  ▼
                          IStreamAdapter.transformChunk → ISseFormatter.formatEvent
                                  ▼
                          SSE ReadableStream  /  JSON Response   ──▶  client
```

### Streaming response commitment

A streaming request has two error regimes:

- **Before commitment:** `processMessage` has not returned its `Response` yet.
  Adapter-generated startup frames remain buffered. A provider error rejects
  with the original serialized error, so the route preserves provider 4xx/5xx
  statuses but rewrites an extracted 2xx to **502**: an error in the failure path
  must not leave as an HTTP success. See [Error handling](#error-handling) for
  status classification and dialect envelopes. An idle-timeout pause or recognized
  statusless interruption rejects as HTTP 504. AI SDK `start`, step, metadata,
  and tool-output chunks do not commit the response.
- **After commitment:** text or reasoning output, an emitted tool-start or argument
  frame, a complete tool call, a finish chunk, or clean completion can commit
  HTTP 200. A later error or pause emits the dialect's terminal SSE error frame
  and closes the stream.

The in-process object transport uses the same commitment rules: a failure before
commitment rejects the call, and a later failure ends its event iterator. Unread events
are not bounded separately; the stream manager already accumulates the same response.
The native `timeoutMs` bounds startup and subsequent upstream idle waits. Native providers release the response on every terminal path,
including a rejected response hook before iteration. Gemini loads its SDK response wrapper
on demand and rejects config fields the shared converter cannot represent.

Client disconnect before commitment abandons the pending response, clears its
startup buffer, aborts the manager execution, and does not surface a gateway
error. The gateway never transparently retries after commitment because doing
so could duplicate model output or tool side effects.

Function tools use SDK `jsonSchema` directly; no JSON Schema → Zod reconstruction
sits in the gateway. Shared compatibility middleware still removes unsupported
keywords, repairs invalid `required: null`, and applies endpoint-specific rules.
Anthropic input retains tool-result errors, tool choice, cache hints and cache
boundaries. Explicit caller caching suppresses automatic marker placement;
without caller hints, shared automatic caching remains enabled. Trusted reasoning
overrides do not discard the caller's unrelated provider options. The pinned AI
SDK patch preserves result metadata separately from tool-call metadata.

For authenticated Claude Code sessions without the `mid-conversation-system`
beta, the compatibility fallback carries text system messages after the first
assistant message as user content labeled as Claude Code runtime context.
Initialization instructions keep their existing serialization. This also
applies to the `open-responses` adapter, which collects system text into
top-level `instructions`. Native inline instruction roles are preserved on
eligible adapters, including the OpenAI Responses adapter.

If an OpenAI Responses or Chat Completions upstream explicitly rejects the
`developer` role with HTTP 400 or 422 before output, an authenticated internal
request retries once with the same route and credential: Responses moves startup
instructions to top-level `instructions` (`systemMessageMode: 'remove'`) and
carries mid-turn text reminders as user content (labeled as Claude Code runtime
context only for authenticated Claude Code sessions), and Chat Completions
retries with `role: 'system'`. External gateway requests retain their no-retry
policy.

### Cherry Cloud Auto for Agent sessions

An Agent session may address the virtual model `cherryai-subscription:auto`.
The gateway routes it only for internal requests that carry an Agent session.
Other clients get the usual 400 for a model the gateway cannot route. The
policy, plan and stickiness live in `src/main/services/cherryCloud/auto`, registered
behind the generic model router registry in `src/main/ai/routing`, and the
stickiness key is the Agent session.

- **Claude Code (HTTP).** `runRoutedAttempts` (`routedGateway.ts`) resolves the
  registered router for the addressed model, plans the step and runs
  `processMessage` once per routed model, each time with that model as
  `modelString`. Every attempt is prepared from scratch, because the
  converted request, provider options and output clamp depend on the model.
  A step that continues tool calls pinned to their original route is not
  planned. It takes the usual replay path to that model, even when Auto is
  off. An attempt that fails or goes idle before generated content may move to
  the next model if the policy lists the failure kind. Start and end markers
  and empty deltas do not count as content, so the HTTP response stays
  uncommitted until real output arrives. An attempt that moves on keeps the
  request slot and does not call `onError`. Only a model that produced content
  is remembered, so a client that disconnects first leaves no choice behind.
  Claude Code replay records the model that answered.
- **Pi (object transport).** Pi computes the replay route before it calls the
  gateway, and that route includes the wire model id. Pi therefore routes in its
  own model binding (`piDurable/gatewayModelBinding.ts`). Each step binds the
  routed real model, as a pending tool continuation already does, and reuses one
  binding per model. The attempt reaches `AgentGatewayContext.routingAttempt`
  through an `AsyncLocalStorage` scope, because one binding serves every attempt
  on its model. When that attempt reports a failure
  before commitment that the router's policy moves on from, `openObjectMessage`
  rejects with `AttemptSwitchError`. Pi then drops that attempt's events and binds
  the next model. A root step that answers reports its model with the step's usage
  as `answeredModel` message metadata, so the reply's snapshot records the model
  of the last step that answered. Claude Code steps do not report it, and their
  replies keep the Auto name.

After commitment, nothing moves to another model. External CLI runtimes and
OpenClaw write a real model into their launch configuration and never send Auto.

## Adapter system

Two independent dialect axes, chosen by `inputFormat` / `outputFormat`:

| Role | Interface | Implementations |
|---|---|---|
| **Converter** (input → AI SDK) | `IMessageConverter` | `anthropic`, `openai`, `openai-responses`, `gemini` |
| **Stream adapter** (`UIMessageChunk` → events) | `IStreamAdapter` | Anthropic, OpenAI Chat, OpenAI Responses, Gemini adapters |
| **Formatter** (event → SSE string) | `ISseFormatter` | Anthropic, OpenAI Chat, OpenAI Responses, Gemini formatters |

The output formats are **`anthropic`**, **`openai`**, **`openai-responses`**, and **`gemini`**
— the full `OutputFormat` union, each registered in `StreamAdapterFactory`.

The terminal Gemini SSE frame and complete JSON response carry `responseId` equal to the
adapter's billing identity. Native clients retain this ID so usage can bind to the root
or child message after delivery, without guessing the active product reply.

Adapters consume the AI SDK **`UIMessageChunk`** stream (not `fullStream`):

- **Usage** comes from `message-metadata` chunks, projected as
  `GatewayUsageMetadata` (`promptTokens` = input, `completionTokens` = output,
  `thoughtsTokens` = reasoning, `totalTokens`). There is **no cache-token
  breakdown** on this channel.
- **`finishReason`** comes from the `finish` chunk; reasoning **signatures**
  come from the reasoning part's `providerMetadata` (cached per provider via
  `reasoningCache.ts` so split signatures survive across chunks).

## Lifecycle & configuration

### `ApiGatewayService` (`src/main/features/apiGateway/ApiGatewayService.ts`)

A `BaseService` — `@Injectable('ApiGatewayService')`,
`@ServicePhase(Phase.WhenReady)`, implements **`Activatable`** — registered one
line in `src/main/core/application/serviceRegistry.ts`. It owns the local and
LAN `ApiGateway` HTTP listeners (`src/main/features/apiGateway`) and is the
single authority for their running state.

| Hook | Responsibility |
|---|---|
| `onInit` | Subscribe to `feature.api_gateway.enabled`; IpcApi handlers live in `src/main/ipc/handlers/apiGateway.ts`. |
| `onReady` | Read the persisted desired state and flush the reconciler. |
| `onActivate` | Start on `127.0.0.1` / `::1`, or `0.0.0.0` / `::` when network access and the gateway are enabled; the guard enforces route access. |
| `onDeactivate` | Close remote sessions and stop the shared listener; publish both running states as `false`. |

`ensureValidApiKey()` generates a `cs-sk-<uuid>` key into
`feature.api_gateway.api_key` the first time it is missing.

All activation/deactivation flows through a self-held
[`createLatestReconciler`](../../../../src/main/core/concurrency/README.md), the
sole caller of `activate`/`deactivate`. It is driven by `onReady`, Preference
changes and IpcApi actions, converging actual state to `desiredEnabled` and the
requested listening scope. Start/stop persist user intent before convergence.
Cherry's own consumers never keep this listener up; they use the internal
listener described below.

Enabling device pairing or HTTP sharing requires a running gateway. Pairing
persists `host = 0.0.0.0` and HTTP sharing persists `lan_http_enabled = true`.
Both use the same listener and port. An explicit stop clears the start and
pairing intent, closes remote sessions, and stops the listener. It retains HTTP
sharing intent. An explicit restart retains both network settings.

### Running state — Shared Cache, not IPC

`publishRunningState()` writes `feature.api_gateway.running` (boolean) into the
**Shared Cache** via `CacheService.setShared(...)`. It also publishes
`feature.api_gateway.lan_running` for remote-access availability and the bound host and port in
`feature.api_gateway.endpoint`, cleared when stopped. The panel uses that endpoint while running
and the configured host and port while stopped. **Main is authoritative**;
the renderer reads it reactively with `useSharedCacheValue('feature.api_gateway.running')`.
There is deliberately **no status/config pull IPC** — pulling running state or
config over IPC would be an anti-pattern, since running lives in the shared
cache and config lives in the Preference subsystem.

### IpcApi commands and discovery

| Route | Result | Handler |
|---|---|---|
| `api_gateway.start` | `{ success } \| { success:false, error }` | `ApiGatewayService.start()` |
| `api_gateway.stop` | success includes `outcome: 'stopped'` | `ApiGatewayService.stop()` |
| `api_gateway.restart` | `{ success } \| { success:false, error }` | `ApiGatewayService.restart()` |
| `api_gateway.lan.set_enabled` | `void`; failures use the standard IpcApi error channel | `ApiGatewayService.setLanEnabled(enabled)` |
| `api_gateway.lan_http.set_enabled` | open or close LAN model API sharing | `ApiGatewayService.setLanHttpEnabled(enabled)` |
| `api_gateway.lan_http.addresses` | reachable-interface URLs for the currently bound port | `ApiGatewayService.getLanHttpAddresses()` |
| `api_gateway.models` | configured display names, model IDs, and ownership for the gateway catalog | `getGatewayModelCatalog()` |
| `api_gateway.remote.recover_identity` | main or active detached application window only, check or retry the local identity, or confirm a reset with the current revision | `RemoteAccessService.recoverIdentity()` |
| `api_gateway.remote.list_address_options` | available interface addresses for direct pairing setup | `ApiGatewayService.getRemoteEndpoint().addressOptions` |
| `api_gateway.remote.create_invitation` | active LAN endpoint + one-time invitation and desktop identity; failures use the standard IpcApi error channel | `ApiGatewayService.createRemoteInvitation()` |
| `api_gateway.remote.list_claims` / `api_gateway.remote.decide_pairing` | pending pairing claims and the local approve/reject decision with granted capabilities | `RemoteAccessService` |

Device Connections reads `feature.remote_access.identity_failure` independently of route status.
Retry keeps pairings when the original key becomes readable. A confirmed reset replaces the desktop
key and revokes all Noise grants. On each phone, add the desktop again with a new QR code.

`api_gateway.remote.pairing_changed` is a payload-free signal that refreshes
pending claims in every settings window.

Main keeps a single invitation and pending claim, so each `create_invitation`
replaces the previous ones and broadcasts `api_gateway.remote.invitation_created`
with the new `invitationId`. Every mounted pairing panel refreshes its claims, and
a panel showing a different invitation drops that QR code and offers Refresh.
Panels create invitations only on an explicit scan or refresh; a panel hidden by
React Activity ends its scan and returns idle when shown again.

### Preferences (`feature.api_gateway.*`)

| Key | Type | Default | Notes |
|---|---|---|---|
| `feature.api_gateway.enabled` | `boolean` | `false` | Auto-start on launch / toggled from settings |
| `feature.api_gateway.host` | `string` | `'127.0.0.1'` | `0.0.0.0` enables device pairing on the shared listener; other values disable it |
| `feature.api_gateway.lan_http_enabled` | `boolean` | `false` | Allow API-key authenticated model HTTP requests from LAN clients |
| `feature.api_gateway.port` | `number` | `23333` | TCP port shared by local and LAN listeners; UI accepts 1000–65535 |
| `feature.api_gateway.api_key` | `string \| null` | `null` | Auto-generated `cs-sk-<uuid>` on first activate |

Migrated from v1 `redux/settings/apiServer.{enabled,host,port,apiKey}` via the
v2 preference migrators. Edit `classification.json` (not the generated schemas)
to change these — see the v2 data-classify toolchain.

### Renderer

`useApiGateway()` reads config (`enabled`/`host`/`port`/`apiKey`) from
Preferences and `running` from the shared cache, exposes `loading`, and wraps
the three IpcApi actions plus `setApiGatewayConfig`. Main owns writes to the
`enabled` key inside start/stop. The shared `ApiGatewayPanel` renders copyable
protocol URLs based on the listening port, model IDs from the gateway catalog, a LAN sharing switch, and
advanced port and credential controls.

`DeviceConnectionsPanel` owns device pairing and access revocation. The Phone Remote
app (`/app/phone-remote`) and Settings (`/settings/device-connections`) render the same
panel and share the `settings.device_connections.step` onboarding step. When
the gateway is stopped, it links to Unified Gateway settings.
The pairing section uses the same gateway-required guidance. If LAN intent is
enabled but its listener is down, the page offers Retry alongside Disable LAN
access so recovery does not require toggling the preference off first.
Its pairing section asks Main for one invitation, renders the QR, shows each
pending claim with its verification code and requested capabilities for approval,
and uses DataApi to list or revoke paired devices. Readiness requires both enabled LAN intent and the live LAN
running state. Its strings live under the `deviceConnections` i18n namespace.

Paired-device records are SQLite-backed business data in
`api_gateway_paired_device`, keyed by the device's proven identity with one
grant id per approved capability. Renderer-facing DataApi returns
device metadata only (`GET /api-gateway/paired-devices`) and exposes revocation
as `DELETE /api-gateway/paired-devices/:id`. Device Connections requests
`includeRetired` to list peers with no remaining grants in a separate section.
Reset preserves command receipts. Deleting a retired peer removes its receipts
and frees capacity. The `retiredOnly` delete condition protects devices approved
again while the confirmation dialog is open.
The owning data service validates device metadata before persisting a claim.

### Mobile pairing protocol

The QR code contains JSON, not a URL:

```json
{"v":2,"t":"cherry-studio-pair","name":"Desktop","port":34444,"ips":["192.168.1.8"],"invitationId":"…","invitationSecret":"…","desktopIdentity":"12D3Koo…","protocolVersions":[1]}
```

`v` is the QR format version; `t` identifies a Cherry Studio pairing payload.
`name` is the desktop hostname. `ips` contains its non-loopback IPv4 addresses;
the mobile client must choose an address reachable on its network and open
`ws://<ip>:<port>/v1/remote/connect`. `port` is the active gateway port, shared with local API clients. It stays
the same across LAN toggles and restarts unless the configured port changes. `desktopIdentity` pins the desktop's Ed25519 key for the
Noise handshake; the invitation is single-use, expires after two minutes, and is
discarded when LAN is disabled or the gateway stops.

Over the encrypted channel the phone sends `connection.hello`, then
`pairing.claim` with the invitation, its device metadata and the capabilities it
requests (`configuration`, `agent`). The desktop shows the claim with a
verification code; the user approves a subset of the requested capabilities or
rejects it. The phone polls `pairing.get` and, once approved, receives its device
id, authorization grants and a short-lived access token, all inside the
encrypted channel. Configuration export (`configuration.export.*`) and Agent
access (`agent.*`) are then authorized by those grants; revoking the device
closes its connections. Wire schemas live in `packages/remote-protocol`, the
transport in `packages/remote-transport`, and the desktop owner in
`src/main/services/remoteAccess/`.

## Authentication

The public listener permits keyless model requests from a loopback socket with
a loopback HTTP host and a same-origin browser context or a native client.
LAN model requests and the existing local MCP and knowledge APIs use key
verification. Internal credentials apply to the internal listener.

`authorizeApiRequest(xApiKey, bearerToken)` (`middleware/auth.ts`), run from the
`/v1` guard's `beforeHandle`:

1. Token = trimmed `x-api-key` header (Anthropic style, takes priority) **or**
   `Authorization: Bearer <token>` (OpenAI style, parsed by `@elysia/bearer`).
2. No token → **401** `Unauthorized: missing credentials`.
3. No `feature.api_gateway.api_key` configured → **403** `Forbidden`.
4. Compare against the configured key with **`crypto.timingSafeEqual`**
   (length-checked first). Match → allow; mismatch → **403** `Forbidden`.

The `/v1beta` guard passes Gemini's `x-goog-api-key` / `?key=` token as a third
candidate to the same timing-safe comparison and shapes guard failures in the
Google error envelope.

Paired-device authentication is deliberately separate. A `cs-dt-…` Bearer
token is hashed and looked up only by the local guard on
`GET /v1/export/providers`; it does not grant access to the existing `/v1` or
`/v1beta` routes. Future mobile-only endpoints opt into this guard explicitly.

## Error handling

OAuth-only providers without an access token return HTTP 401 with sign-in guidance,
including after a rejected refresh has disabled the provider. A disabled provider
with saved credentials still follows the ordinary availability check. Providers
that also support API keys keep their existing authentication path.

One root `onError` (`gatewayErrorHandler`) selects the response envelope by
request **path**, so every endpoint speaks its caller's dialect:

| Path prefix | Envelope | Builder |
|---|---|---|
| `/v1/messages` | Anthropic `{ type:'error', error:{ type, message } }` | `anthropicErrorHandler` |
| `/v1/chat`, `/v1/responses` | OpenAI `{ error:{ message, type, code } }` | `openaiErrorHandler` |
| `/v1beta` | Google `{ error:{ code, message, status } }` | `googleErrorHandler` |
| everything else | Cherry REST `{ error:{ code, message, details? } }` | `restErrorHandler` |

`DataApiError`s (from the data-layer services backing models/knowledge) carry
their own `status`/`code` and are mapped straight into the selected envelope.
Built-in Elysia `VALIDATION` / `NOT_FOUND` / `PARSE` codes map to 400/404/400
(422 for REST validation). Explicit HTTP responses thrown by custom parsers,
such as the pairing body's `413`, are preserved through Elysia's `ParseError` wrapper.
Provider/runtime errors in `transformAnthropicError`, `transformOpenAiError`, and
`transformGoogleError` use numeric `status`, then numeric `statusCode`, and prefer
structured `error.message` over `message`. An existing status preserves the selected
provider message. A sanitized 400 classified as context overflow prefixes that message with
`context_length_exceeded` in HTTP and SSE errors so native clients can recognize it even
when the original evidence was a structured code or lay beyond the message limit.
OpenAI-format errors also carry `context_length_exceeded` as their error code.
Without a status, `AI_InvalidArgumentError` maps to 400 with a bounded, redacted message
(or `Invalid request parameters` when no safe message remains). A standalone
`AI_TypeValidationError` does not establish a request error: it can describe an invalid
upstream response. Otherwise, `TimeoutError` or an exact message of
`Upstream idle timeout exceeded`, `Stream idle timeout exceeded`, or
`Idle timeout exceeded` maps to 504 with `Upstream request timed out`; otherwise
`AbortError`, `ResponseAborted`, or string code `ABORT_ERR` maps to 504 with
`Upstream stream aborted`. A statusless provider error already classified as
`context_length` by the AI runtime maps to HTTP 400 or the corresponding terminal
SSE error. Public responses include the context-overflow marker and a sanitized
message. Internal Anthropic responses use `Prompt is too long:`. An extracted status in `[200, 300)` is
normalized to **502** for `/v1/messages`, `/v1/chat`, `/v1/responses`, `/v1beta`,
and their SSE error frames: the AI SDK can create an `APICallError` with
`statusCode: response.status` when an upstream 2xx body is unusable, and returning
that 2xx would make clients parse the error as a successful response.
An already committed SSE response remains HTTP 200 and can report the normalized
error classification only in its terminal error frame.
Unmatched statusless errors remain 500 with
internal messages shown only in development. JSON responses and terminal SSE error
frames exclude AI-SDK stack, URL, and request/response diagnostic extras.
Anthropic status-only 413 errors use `request_too_large` in both JSON responses and
terminal SSE error frames.

For authenticated internal runtime requests, the prompt stream also passes its original
provider exception to the gateway without putting it in persisted or renderer-facing error
state. The existing endpoint error handlers retain provider response details while shaping
the error into the requested dialect and preserving its HTTP status. Request IDs and rate-limit
headers are forwarded from an allowlist; request bodies and credential headers are not.
For an internal Anthropic request, a classified context-overflow 400 also gains a
`Prompt is too long:` prefix so Claude Code can recognize it. When the provider message states
a requested token count above its limit (OpenAI, vLLM, and llama.cpp wordings), the prefix becomes
`Prompt is too long: N tokens > M maximum.` so Claude Code can size the overflow and its compaction.
The provider message and structured error fields remain in the response.
After HTTP 200 is committed, provider details go in the dialect error event instead of
changing the response status or headers. Runtime SDKs may normalize that response further.
Public gateway clients continue to receive the sanitized errors above.

## Key invariants

- **Equal, non-persisting subscriber.** The gateway uses
  `promptStreamLifecycle` — its turns are not persisted, not broadcast as topic
  status, and not attachable. It shares the exact same `AiStreamManager` engine
  as the renderer and IM channels.
- **Caller-owned history.** Gateway clients own their context. The gateway sets
  `contextOwner: 'caller'`, so Cherry does not truncate tool results, prune or
  window messages, or run summary compaction. Protocol conversion and provider
  serialization still run normally. Prompt assembly, deferred-tool discovery,
  and Responses system-message removal apply only to Cherry-owned context.
- **Claude Code provider state.** For authenticated Claude Code Agent sessions,
  the gateway records upstream replay state in the Agent session checkpoint and
  matches it to assistant blocks that occur exactly once in the returned history.
  The AI SDK applies route compatibility to matched state. When a pending tool
  continuation requires its original route, the gateway resolves that route
  directly, even if the newly requested model is disabled.
- **Caller-owned loop.** Gateway requests use single-step SDK `streamText` /
  `generateText`, without `ToolLoopAgent`, local tool execution, AI tool repair,
  or model fallback. HTTP gateway requests disable SDK request retries.
  Pi Durable's trusted object calls use [ai-retry](../../../../src/main/ai/runtime/piDurable/README.md)
  before content and forward typed failures from the AI execution layer to
  [native generation recovery](../../../../src/main/ai/runtime/piDurable/README.md).
  Application chat retains its loop.
- **Assistant-agnostic.** No assistant/topic context. Sampling, client tools,
  and provider options ride as per-request `CallOverrides`.
- **Main owns running state.** `feature.api_gateway.running` in the Shared Cache is
  the one source of truth; the renderer mirrors it, never sets it.
- **Generation dialect is chosen by path, both directions.** Input format is
  fixed per route; output envelope (success and error) is chosen from the path,
  so a generation client gets back the protocol it spoke.
- **Public API key verification uses the persisted preference.** `feature.api_gateway.api_key`, compared
  timing-safe; auto-generated on first activation.
- **Remote grants are domain-scoped.** Configuration export and Agent access use
  the encrypted remote connection and independent grants. Remote credentials
  never become fallback credentials for ordinary gateway HTTP routes.

## Related references

- [Remote Connectivity Design](./remote-connectivity.md) — proposed identity-based
  discovery, address-change recovery, VPN endpoints, and future relay ownership;
  includes the current implementation baseline and device acceptance plan.
- [Remote Agent Access](./remote-agent-access.md) — **design proposal** extending
  this gateway to reach a running agent session from a mobile client (WS agent
  surface, explicit device authorization, incremental delivery, reverse-tunnel relay).
  The [API design](../ai/remote-agent-access.md) specifies the target JSON-RPC contract;
  the connectivity design records the current Noise/JSON-RPC baseline separately.
- [AI Reference](../ai/README.md) — `AiStreamManager`, `streamPrompt`,
  `UIMessageChunk`, `buildAgentParams` / `CallOverrides`, the listener model
  (`SseListener`, `WebContentsListener`).
- [Service Lifecycle](../lifecycle/README.md) — `BaseService`, `Activatable`,
  `@ServicePhase`, `serviceRegistry.ts`.
- [Data Layer](../data/README.md) — Preference (`feature.api_gateway.*`), Cache
  (`feature.api_gateway.running`), paired-device DataApi records, and the
  `ProviderService` / `KnowledgeBaseService` owners.
