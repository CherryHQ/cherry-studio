---
description: User-configurable same-model retry plus fallback models via ai-retry wrapModel, driven by chat.retry.* preferences
sources:
  - src/main/ai/runtime/aiSdk/retry
  - src/main/services/cherryCloud/auto
  - src/main/ai/provider/deepseekOutputBudget.ts
  - src/renderer/pages/settings/ModelSettings/ModelSettings.tsx
---

# Model Retry & Fallback

## What it is

User-configurable retry for model calls, built on
[`ai-retry`](https://github.com/zirkelc/ai-retry) (v1.x, AI SDK v6). When a
call fails with 401/429 and another enabled API key is available, the wrapper
first rotates to that key. Other retryable API errors (503 / 529 and other
`isRetryable` errors, honoring `Retry-After` headers with optional exponential
backoff — `TimeoutError`s are deliberately not retried, see below) retry the
**same model**, then **fall back** to the user's configured fallback models in
order. Retry happens at the model layer — below the agent loop, so tool state
and hook composition are untouched.

### Request repair

Chat and trusted desktop Work requests recover when the provider rejects the
SDK-managed output budget with a recognized HTTP 400 or 422 before any content.
The same model receives the provider's ceiling. An explicit overflow without a
numeric ceiling halves the budget. Each retry must lower the wire value while
preserving any explicit thinking budget. Up to three retries share the
same-model attempt limit. Chat uses this recovery even when transient retry is
disabled, unless the call explicitly sets `maxRetries: 0`. Public gateway calls
retain their no-retry policy. The reduction applies to the current model call.
After key failover, the replacement credential shares its attempt count across
budget reduction and transient retry. Pre-content stream errors use the options
that opened the failing stream, including any preceding reduction.

If the official DeepSeek Chat Completions endpoint rejects an SDK-managed
`max_tokens` value above the unsigned 32-bit range for `deepseek-flash`,
the provider repair reads the output token ceiling from the model registry.

For Chat Completions, a compatible host can reject the optional
`stream_options.include_usage` field. Chat and trusted desktop Work calls
retry once without `stream_options` when the serialized request contained the
field and the provider explicitly rejects it with HTTP 400. The repair shares
the model attempt budget. Usage reporting can be absent on the repaired
response. If the endpoint explicitly sets `streamOptions: false`, the first
request already omits the field.

When a Chat Completions request includes function tools and a non-empty
`reasoning_effort` other than `none`, some relays reject the combination with
HTTP 400. If the error explicitly recommends setting `reasoning_effort` to
`none`, calls with request repair enabled retry once with that value within
the existing attempt budget. The retry preserves the tools. Subsequent calls
start with the configured effort, even for the same model and host.

Chat and trusted desktop Agent/gateway requests can repair an explicit HTTP 400
or 422 rejection of the `developer` role once on the same model and credential
before output: Chat Completions retries with `role: 'system'` (`systemMessageMode:
'system'`), and Responses retries with startup prompts in top-level `instructions`
(`systemMessageMode: 'remove'`) and mid-turn text reminders as user content.
When an endpoint's `dialect.developerRole` is disabled (or absent on a custom
provider), Cherry avoids emitting `role: 'developer'` on the first request. See
[the gateway's instruction placement rules](../api-gateway/protocol-and-lifecycle.md#streaming-response-commitment).

```text
AiService.streamText/generateText
  └─ createRetryableWrap()              src/main/ai/runtime/aiSdk/retry/
       └─ wrapModel: (model) => createRetryableModel({ model, retries: [...] })
            └─ passed via AgentLoopParams.wrapModel
                 └─ createAgent() applies it AFTER pluginEngine.resolveModel
                      (middlewares already applied → retryable is outermost)
```

## Configuration (global Preference)

| Key | Default | Meaning |
|---|---|---|
| `chat.retry.enabled` | `false` | Enables transient chat retry, cross-model fallback, and the embedding/rerank retry policy; API-key failover remains independent |
| `chat.retry.max_attempts` | `3` | Retry count, normalized to the integer range 1–10 at the request boundary |
| `chat.retry.backoff_enabled` | `true` | Exponential backoff (2s, 4s, 8s… with the library's attempt-count exponent) |
| `chat.retry.fallback_model_ids` | `[]` | `UniqueModelId[]` tried in order after same-model retry is exhausted |

Settings UI lives in `src/renderer/pages/settings/ModelSettings/ModelSettings.tsx`
(toggle + max attempts + backoff + multi-model picker via `ModelSelector`
with `multiple` / `selectionType="id"`).

These keys are generated from `scripts/data-classify/data/target-key-definitions.json`
— edit there and regenerate, never edit `preferenceSchemas.ts` by hand.

## How it plugs in

### Chat models — two pieces

**Fallbacks are rebuilt per-model** (`src/main/ai/runtime/aiSdk/retry/buildFallbackModels.ts`).
A tool continuation that carries route-bound state uses the route that produced
the active tool call. This includes a fallback that already served the turn.
If that route is unavailable, the continuation fails with its tool results
retained. Cross-model fallback resumes at the next user turn.

A fallback must carry **its own** feature middleware and params, not the
primary's — ai-retry swaps the model but replays one set of call options, and
the feature plugins are model-specific (built per `(assistant, model, provider)`
in `buildAgentParams`, closed over that model). So for each configured fallback
`UniqueModelId`, `buildFallbackModels`:

1. Returns `[]` when retry is disabled; rejects malformed ids and skips the
   active model, Cherry Cloud Auto and duplicates, with diagnostics for each
   skipped entry. Only the Auto planner turns Auto into real models, so the
   fallback picker does not offer it either.
2. **Capability-gates** native image, PDF, audio, and video input plus active
   tools. A fallback reuses the primary's request shape and tools/system, so it
   must support everything that the primary preserved natively. Astra Responses
   video fallbacks are skipped because retry cannot install their required hosted
   `video_read` tool into the primary agent's tool set.
3. Runs the **same `buildAgentParams` pipeline** as the primary for that model →
   `{ sdkConfig, plugins, options }`, resolves it via
   `resolveLanguageModel(providerId, settings, modelId, plugins)` (the `plugins`
   arg applies the fallback's own middleware), and lifts its own
   sampling/`providerOptions`/`headers` as a per-fallback call-option override.
   Fields omitted by the fallback are cleared before its adapter runs so it
   cannot inherit the primary model’s custom sampling or provider options.
4. A deleted provider/model (`NOT_FOUND`) is logged + skipped. Abort,
   configuration, authentication, plugin, and other unexpected errors propagate
   instead of being silently converted into "no fallback".

**`resolveModelRetryPolicy`** derives the allowed same-model rules and
fallback settings for Chat and caller-owned requests. Both Chat entry points
use it. **`createRetryableWrap`** assembles the ordered rules and checks
route-bound tool continuations. It activates the selected credential and
tool repair when dispatch starts. The credential pool retains the active key
across tool steps, and each model call owns its attempt execution and status.
An eligible fallback, a model retry policy, or a replay route guard can install
the wrapper. Key failover
is attempted first for 401/429 responses. When model retry is enabled, a selected
replacement key still receives the configured same-model retry for other
retryable errors (such as 503/529) before cross-model fallback begins. A recognized
context overflow reaches retry from the provider adapter as a non-retryable
failure. Chat context recovery can retry with a compacted prompt.

For HTTP 409 with a `Cherry-Error-Code` of `REQUEST_ALREADY_COMPLETED`,
`REQUEST_OUTCOME_UNKNOWN` or `REQUEST_IN_PROGRESS`, the original generation
may already have run. The provider boundary marks the error non-retryable,
and the model wrapper also prevents cross-model fallback. An ordinary 409
without these codes retains its SDK retry policy.

```ts
// ai-retry's condition-based API (ai-retry/language-model). The retry STRATEGY
// (which conditions retry vs fall back) is a fixed internal policy — not exposed.
createRetryableModel({
  model: base,
  retries: [
    // API-key failover consumes 401/429 first; same-model retry handles the
    // remaining retryable errors (such as 503/529). maxAttempts =
    // max_attempts + 1 (ai-retry counts the original call, so the pref reads as
    // the number of RETRIES); backoffFactor only when backoff_enabled. Honors Retry-After.
    and(error.isRetryable(true), not(error.statusCode(401, 429))).retry({
      maxAttempts: max_attempts + 1,
      delay: 1_000,
      /* backoffFactor: 2 */
    }),
    // fallbacks are lazy, error-only Retryable fns. Successful resolution is
    // memoized; a null result is retried on a later failure.
    ...fallbackResolvers.map((resolve) => errorOnlyLazyRetryable(resolve))
  ],
  onRetry,   // logs + onRetryEvent callback
  onFailure  // logs terminal failure
})
```

`AiService.streamText` / `generateText` build the fallbacks + wrap after
`buildAgentParamsFor` and pass the wrap as `AgentLoopParams.wrapModel`;
`Agent.buildAiSdkAgent` forwards it to `createAgent`, which applies it to the
resolved model right before constructing the `ToolLoopAgent`.

> **Limitation:** fallbacks get their own middleware and their own
> sampling / `providerOptions` / `headers`, but reuse the **primary's tools +
> system** (the agent loop is built around them and ai-retry can't re-shape them
> mid-call) — the capability gate compensates by skipping fallbacks that can't
> handle the request shape. Per-fallback tools/system without a separate
> `buildAgentParams` recompute would need the context-driven feature refactor
> tracked in #16197.
>
> **Exception:** GPT-6.2+ OpenAI Responses fallbacks that send the system prompt
> as a `developer` message rewrite the leading system turn to their own assembled
> prompt (`withFallbackSystemPrompt`). Every other fallback keeps the primary's,
> including OpenAI Codex OAuth, which sends top-level `instructions`.

The `wrapModel` hook input is typed `LanguageModelV3` on purpose. The plugin
engine validates the resolved value at its public `resolveModel` boundary
before applying middleware, so callers never need a V3 assertion.

### Cherry Cloud Auto

AiService consults the generic model router registry (`src/main/ai/routing`) before
building parameters. Cherry Cloud registers its router for
`cherryai-subscription::auto` from `CherryCloudService` (`src/main/services/cherryCloud/auto/router.ts`).
The Cloud policy picks the first real model the turn starts on. Its later attempts
replace `chat.retry.fallback_model_ids`, and cross-model fallback is enabled even
when the user turned retry off. Same-model retry keeps the user's setting; with
zero retries the wrapper builds no same-model retry at all. Caller-owned
requests arrive with a real model. Agent steps are routed in the gateway or in
Pi's model binding; see
[Cherry Cloud Auto for Agent sessions](../api-gateway/protocol-and-lifecycle.md#cherry-cloud-auto-for-agent-sessions).

Routing sizes the turn from its messages, prompt and system prompt (the
assistant's prompt when the request sends none). A request without an output
limit still reserves the Anthropic `max_tokens` default on Anthropic models.
Linked MCP servers, or any active server in automatic MCP mode, make the turn a
tool turn.

The `attemptPolicy` passed to `createRetryableWrap` carries the route's policy:

- `canSwitchModel` allows cross-model fallback only for the error kinds the
  policy lists, and only until the turn's first content. Those errors also skip
  same-model retry, so the next model starts at once. A rate limit is never a
  reason to switch.
- `wrapAttempt` wraps the primary and every fallback below ai-retry with a
  first-content gate. ai-retry also retries when a stream read rejects after
  content, so the gate turns that rejection into an `error` part, which ai-retry
  forwards. Empty deltas before the first content do not lock the attempt. The
  gate also records the answering model for the turn and for the conversation's
  stickiness.
- `stickyModelId` names the fallback that answered. A tool loop calls the model
  once per step, so each later step starts on that fallback, with its own call
  options, instead of on the primary.

The reply records that model. `withAnsweredModelMetadata` adds an `answeredModel`
`message-metadata` chunk once the turn's first content arrives, and saving
records it as `messageSnapshot.answeredModel` while `messageSnapshot.model` stays
the model selected for the turn. The row's `modelId` stays Auto, so regenerating
the reply selects Auto again. When every attempt fails, the snapshot keeps Auto
without an answered model.

### Retry events → renderer

`onRetryEvent` is wired by `AiService.streamText` to
`agent.write({ type: 'data-retry', id: 'retry', data: event })`
— a **stable-id, non-transient** data part, so it rides `message.parts` and the
renderer renders it as a "retrying…" status line (`RetryStatusBlock`). The
stable `id` makes repeated retries reconcile into one part (latest wins), and
the wrappers share one reporter per model call. Once a retry is reported, the
reporter publishes `{ state: 'settled' }` once when the call succeeds, fails, or
is cancelled. For a stream, receiving its handle does not settle the call.
`PersistenceListener` calls
`stripTransientStatusParts` before every terminal write, so retry status is
live-only and never persisted. The outer retry wrapper logs failed attempts at
debug level, including terminal failures that never produce `retrying`.
Cross-model fallback is logged at warning level
with both failed and fallback ids; terminal logs preserve the original error
and per-attempt diagnostics. All logging goes through
`loggerService.withContext('ModelRetry')`.

Streaming caller requests emit the same status. Internal object transports forward it
through a typed callback, outside native protocol events. Pi and Pi Durable identify
the native call owner and update the root stream or the matching child's live view.
Cancellation clears an active status even if no further model chunk arrives. Child
retry status is applied after archive reconciliation and never written to SQLite.

### Embeddings & Rerank — no ai-retry

Neither uses the ai-retry model wrapper. There is no cross-model fallback for
embeddings (vectors from different models live in incompatible spaces and would
corrupt the index) or rerank (`ai-retry` has no `RerankingModelV3` support), so
the wrapper adds no value — and AI SDK's built-in retry already does the right
thing per batch (respects `Retry-After` + exponential backoff). Both
`AiService.embedMany` and `AiService.rerank` therefore derive the SDK's
`maxRetries` from the retry preference, preserving each path's pre-feature
default when retry is off (embedMany `2` = the SDK default, rerank `0`); an
explicit `requestOptions.maxRetries` still wins.

When retry is enabled, embeddings additionally cap fan-out. `embedMany` splits a long document into
many `doEmbed` batches and defaults to **unbounded** parallelism
(`maxParallelCalls: Infinity`) — firing them all at once is the main embedding
rate-limit trigger. `AiService.embedMany` sets `maxParallelCalls`
(`EMBEDDING_MAX_PARALLEL_CALLS = 5`) to bound concurrency only while the retry
feature is enabled; disabled mode preserves the prior SDK default. The
per-batch retry handles residual 429s. The degrade-to-vector-results fallback in
`knowledge/utils/indexing/rerank.ts` is unchanged.

## Interaction with other retry knobs

Pi Durable internal object requests reuse `createRetryableWrap` through the
caller-owned single-step path. `RuntimeExecutor.streamText` / `generateText` apply the
wrapper after provider middleware. An explicit request count enables three retries,
independently of the chat retry toggle and count; backoff uses `chat.retry.backoff_enabled`.
The Gateway selects the serving key once per request. Its retries use that key and
model before the first content chunk is forwarded. AI SDK built-in retries remain
disabled. The AI SDK integration sets the retry budget and backoff for recognized transport failures
in Pi Durable, including failures after content has been forwarded. Pi Durable persists the plan
and resumes the generation at the scheduled time. See
[Pi Durable model recovery](../../../../src/main/ai/runtime/piDurable/README.md).
An explicit zero keeps HTTP gateway requests outside the wrapper.

- **AI SDK `maxRetries`** is set to `0` when ai-retry owns retries or API-key
  failover. A route guard on its own preserves an explicit SDK retry budget.
  With global retry disabled and API-key failover enabled, the wrapper
  normalizes a positive fractional budget down to at least one retry and
  leaves configured model fallbacks disabled.
- **Per-request opt-out:** an explicit `requestOptions.maxRetries === 0` on a
  chat request disables API-key failover, same-model retry, and cross-model
  fallback. The replay route guard still checks the continuation.
- **`AgentLoopHooks.onError`** handlers are all invoked and their decisions are
  composed (`retry` wins over `abort`). The current agent loop still terminates
  after notification; call-level retry/fallback belongs to this model wrapper,
  while restarting a whole turn is the stream manager's concern.
- **Stream continuation** (`streamContinuation.ts`) resumes a text stream that breaks after
  content has been forwarded, with the partial text sent as an assistant prefill. It only
  resumes while the original text part is still open. After `text-end`, or when no text streamed,
  the interruption surfaces. The replacement's text joins the original part, drops the
  replacement's provider metadata, and closes the part if the replacement ends without one. The
  resume gets `maxOutputTokens` minus an estimate of the prefix, and surfaces instead when the
  prefix already used the cap. It shares the operation's retry budget and backoff exponent, honors
  `Retry-After` (capped at 60s), and a reader-side cancel aborts a replacement still being set up.
  With an API-key pool the resume stays on the key that produced the visible text, tracked per
  operation.

## Limitations

- **Streaming:** retries/fallbacks only apply before the first content chunk
  is emitted. Once content streams, the response is committed to the current
  model; mid-stream errors surface as stream errors (existing behavior).
- **Abort:** abort signals pass through untouched; aborts are not retried.
- Fallbacks can override the supported call-option subset documented above,
  but cannot replace the already-built primary tools or system prompt.

## Tests

- `src/main/ai/runtime/aiSdk/retry/__tests__/createRetryableWrap.test.ts` —
  same-model retry ordering, ordered fallback, lazy/memoized resolution,
  retry events and settlement, and original error preservation.
- `src/main/ai/runtime/aiSdk/retry/__tests__/buildFallbackModels.test.ts` —
  malformed/duplicate ids, deleted-model handling, unexpected-error
  propagation, model-specific options/plugins, and tool/media gates.
- `src/main/ai/__tests__/AiService.test.ts` — request policy snapshot wiring,
  native attachment detection, explicit opt-out, Auto routing, and
  embed/rerank semantics.
- `src/main/services/cherryCloud/auto/__tests__/` — Auto turn plans, error
  classification, the first-content gate, and Auto attempts through
  `createRetryableWrap`.
- Persistence and renderer tests verify retry parts never reach storage and
  the live spinner disappears after settlement.
- `packages/aiCore/src/core/agents/__tests__/createAgent.test.ts` —
  `wrapModel` receives the resolved model and its return value is used.
