---
description: The Agent class wrapping single-pass AI SDK streaming with composeHooks-merged hook contributions and error semantics
sources:
  - src/main/ai/runtime/aiSdk/Agent.ts
  - src/main/ai/runtime/aiSdk/params/composeHooks.ts
---

# Agent Loop

## What it is

`Agent` (`src/main/ai/runtime/aiSdk/Agent.ts`) wraps `@cherrystudio/ai-core`'s
`createAgent(...).stream()` (built on the AI SDK's `ToolLoopAgent`) with a
`composeHooks` pipeline that folds N
independent hook contributors (per-feature plugins, AiService analytics,
internal observers) into a single `AgentLoopHooks` object with deterministic
ordering, then bridges one streaming pass to a `ReadableStream<UIMessageChunk>`
with a stable id for the first emitted message.

The stream is **single-pass with one pre-output transport exception**: `Agent.stream`
runs the AI SDK stream once and pipes it through, except when a recoverable
transport failure (for example an upstream HTTP/2 stream cut) aborts before any
semantic output was forwarded — framing chunks (`start`, `start-step`) do not
count — the loop re-runs the execution exactly once and emits
`data-retry` `retrying`/`settled` around the second attempt. A
missing-finish-reason failure (an empty or keepalive-only stream) is excluded
from this retry: it deterministically ends without a finish reason, so a
second attempt would only repeat the same empty response. The retry reuses
the first attempt's response ID so the second `start` does not fork a duplicate
message. Once semantic output (text/reasoning deltas, tool calls/outputs,
sources, files) was forwarded, no second attempt runs and partial output is
preserved. Caller-owned requests (`contextOwner: 'caller'`, used by gateway
object transports for Pi) do not retry here: transport recovery is owned by the
Harness/object layer (`onModelTransportFailure`), and retrying here as well
would double budgeted attempts. There is no mid-stream message injection — steering
a chat turn is handled upstream by queueing a steer, yielding at a step
boundary, and chaining a continuation (see
[Stream Manager](./stream-manager.md#steering)).

`Agent` does not know about topics, IPC, persistence, or multi-model
fan-out. Those concerns live in the stream manager — see
[Stream Manager](./stream-manager.md).

Caller-owned requests (`contextOwner: 'caller'`) use the same stream lifecycle
but execute through AI Core's `streamText` / `generateText`, without constructing
`ToolLoopAgent`. They retain `messageRules`, provider plugins, usage observers,
and error/cancellation delivery. The execution is capped at one step, strips
local tool execution, omits `prepareStep` and AI tool repair, and disables model fallbacks.
A supplied `wrapModel` is applied after provider middleware, just as in the chat loop.
SDK built-in retries stay at zero while that wrapper is active; without a wrapper, they
default to zero and honor an explicit `maxRetries` value. Tool calls return to the caller that owns the outer loop. Caller-owned
requests can supply the SDK's `Output` specification for structured generation. Their UI
stream carries the SDK's finish-step provider metadata and raw finish reason in
`message-metadata`, so protocol adapters can retain native response details.

## API

```ts
const agent = new Agent({
  providerId, providerSettings, modelId,
  plugins, tools, system, options,
  hookParts,          // RequestFeature contributions
  messageId           // stable id for the first emitted UIMessage
})

const stream: ReadableStream<UIMessageChunk> = agent.stream(initialMessages, signal)
// or (non-streaming; input is { prompt } | { messages })
const result = await agent.generate({ messages }, signal)

// internal observers can also register on the agent:
const dispose = agent.on('onStepFinish', step => { … })
```

`stream()` and `generate()` share the underlying agent — only the AI SDK
call differs. `runToCompletion()` / `toTool()` are not part of the current API.

Model health checks can call `generate(input, signal, 'stream')` to consume
the complete SDK stream and return the same aggregate result. This mode requires
non-empty text and a normal `stop` or `length` finish. It rejects stream errors,
aborts, empty output, and incomplete responses before running success hooks.
The default `generate` mode remains non-streaming.

## Hooks model

```ts
interface AgentLoopHooks {
  onStart?: () => Promise<void> | void
  prepareStep?: PrepareStepFunction             // chained
  onStepFinish?: (step) => Promise<void> | void // void-fan-out
  onToolExecutionStart?: (event) => Promise<void> | void
  onToolExecutionEnd?: (event) => Promise<void> | void
  onFinish?: () => Promise<void> | void
  onAbort?: () => Promise<void> | void
  onError?: (ctx) => 'retry' | 'abort'
}
```

Hook contributions come from three sources, all folded by `composeHooks`:

1. **Internal observers** (`Agent.on(key, fn)`) — `attachUsageObserver`
   (injects `message-metadata` chunks carrying token usage).
2. **Feature contributions** (`hookParts` param) — each `RequestFeature`'s
   `contributeHooks(scope)` (see [Params Pipeline](./params-pipeline.md)).
3. **Caller hooks** — `AiService` adds the analytics hook only (usage is
   accumulated via `onStepFinish`, then flushed idempotently from `onFinish`,
   `onAbort`, or `onError`). It does *not* contribute a root-span/trace lifecycle hook —
   the OTel root span is owned by `AiStreamManager.runExecutionLoop`.

Composition rules per hook key:

| key | rule |
|---|---|
| `onStart`, `onFinish`, `onAbort`, `onStepFinish`, `onToolExecutionStart/End` | `chainVoid` — sequential `for`-loop await; per-hook throws logged and swallowed, chain continues |
| `prepareStep` | chained — each invocation receives the previous return value |
| `onError` | `chainOnError` — every handler invoked sequentially; any `'retry'` makes the result `'retry'`; default `abort` |

All void hooks share the same `chainVoid` helper in `composeHooks.ts` —
there is no `Promise.allSettled` / parallel path.

Tool execution events (`onToolExecutionStart/End`) are emitted by a
wrapper around each tool's `execute`. No released AI SDK version brackets a
single tool's execution: v6 exposes call-level (`experimental_onToolCallStart`)
and input-level (`onInputStart` / `onInputDelta` / `onInputAvailable`) hooks, but
nothing around `execute` itself — so we wrap. A future SDK version may add
Agent-level execution hooks with the same shape, at which point the wrapper is
removed and hook signatures stay stable.

## Steering

There is no in-loop steering. `Agent.stream` makes a single AI SDK pass and
never folds a mid-flight follow-up into the running turn — doing so mutated
in-flight history and had no clean turn boundary. A new chat submission to a
live topic is handled one level up by the stream manager: it persists and
queues the steer, the current step loop yields cleanly, and a continuation
answers the queued row — see [Stream Manager → Steering](./stream-manager.md#steering).

Agent-session runtimes are different: a driver with a bound steering operation can inject the
follow-up at a runtime-native safe point; otherwise the host queues it on
`pendingTurns` for the next turn —
see [Agent Session Runtime](./agent-session-runtime.md#live-follow-up).

## Error and abort

- `signal.aborted` is honoured throughout `stream()` and `generate()`. Aborted
  streams settle cleanly with the accumulated chunks already broadcast,
  including when the SDK rejects result metadata while unwinding the aborted
  stream. Clean cancellation calls `onAbort` (not `onError`) so per-run
  resources and analytics can finalize.
- Thrown errors are caught and routed through `onError`. Returning
  `'retry'` from `onError` is reserved for a future implementation — today the loop
  logs and aborts, and is distinct from the automatic pre-output transport retry
  above (which runs before `onError`, without hook involvement, only when no
  semantic output was forwarded). Call-level retry/fallback lives one layer below at the
  model wrapper — see [Model Retry & Fallback](./model-retry.md).
- Trusted local tools can return a structured terminal failure (`terminal:
  true`, `retryable: false`). A generic process-local provenance marker
  prevents matching JSON from MCP or provider-executed tools from controlling
  the loop. Wrappers such as deferred `tool_invoke` pass the same object
  reference through, so Agent Core never parses tool names or wrapper payloads.
  The feature stops at that step boundary and `Agent` converts the finish into
  an error.
- The effective step-cap condition records when it actually returns `true`;
  `Agent` converts only that outcome into an explicit error. This avoids
  treating an approval pause as cap exhaustion. If a queued steer and the cap
  both trigger on one step, the clean steer yield takes precedence.
- A streamed turn whose final step ends with `content-filter` and produced no
  text or tool call is converted into `ContentFilterTerminalError`. Its
  `finishReason` lets the renderer classify it as a content error, and the
  stored execution failure record it as `content_filter`, instead of
  persisting an empty success, and its `i18nKey` (`error.content_filtered`)
  localizes the message. A filtered step that already streamed text still
  finishes normally.
- `Agent.stream` raises `OutputTokenLimitTerminalError` when the final step
  ends with `length`. A tracked steer yield on that step takes precedence so the
  queued steer can continue. If the step has no finish reason, it uses the held
  `finish` chunk's reason. With `contextOwner: 'caller'`, it forwards the
  `finish` chunk unchanged.
- The writer is settled exactly once via the `then`/`catch` of the
  internal IIFE — listeners never see a half-closed stream.

## Where to read more

- Code: `src/main/ai/runtime/aiSdk/`
- Tests: `src/main/ai/runtime/aiSdk/loop/__tests__/agentLoop.test.ts`
- Stream manager integration: [Stream Manager](./stream-manager.md)
- Hook contributors: [Params Pipeline](./params-pipeline.md)
