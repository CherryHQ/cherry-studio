---
description: OTel tracing for AI calls and agent runtimes — Cherry roots, SDK adapters, runtime spans, local projection, and sinks
sources:
  - src/main/ai/observability
---

# Observability

The `src/main/ai/observability/` subsystem: OTel tracing, the local span
projection, and the sink registry. "Trace / telemetry" is the
user-facing surface; this doc covers the whole subsystem.

## What's instrumented

An AI SDK call with a topic trace context produces an OpenTelemetry span tree.

```
chat.turn                                      (root, created by context provider)
├── ai.streamText                              (AI SDK auto)
│   ├── ai.streamText.doStream                 (AI SDK auto)
│   ├── ai.toolCall (per tool invocation)      (AI SDK auto)
│   └── ai.streamText.<step>                   (AI SDK auto)
└── attributes: topicId, modelName, …          (set by AiTurnTrace / AdapterTracer)
```

AI SDK's `experimental_telemetry` produces the inner spans; Cherry owns
the root span through `AiTurnTrace` so it lands in the same observability
path without going through the AI SDK adapter.

The main-process observability boundary is `src/main/ai/observability`:

- `core/` creates Cherry-owned turn roots and common `cs.*` attributes.
- `adapters/aiSdk/` interprets AI SDK child spans.
- `adapters/claudeCode/` interprets Claude Code OTLP spans and logs.
- `adapters/pi/` bridges native Durable phases and propagation without duplicating SDK model spans.
- `storage/` keeps the in-memory span projection and JSONL-compatible history.
- `sinks/` defines the extension point for local and future external export.

Trusted internal gateway calls carry the runtime's trace parent in their
in-process usage context. SDK telemetry and HTTP spans use the session topic,
while stream management keeps its request-scoped topic. `AdapterTracer` restores
the parent when the HTTP boundary lost the active context, retaining existing
nested SDK parents. The outer Agent turn continues to own session history flush.
External callers cannot supply this in-process context.

## Local history flush

The container `traceId` is persisted on the topic / agent-session row (one trace
tree per container), but the span tree is first collected in the main-process
`TraceStorageService` memory store.
The durable history file is written by the stream terminal path:

- `PersistentChatContextProvider` attaches a `TraceFlushListener` to normal
  chat turns.
- `AgentSessionRuntimeService` attaches the same listener to
  `agent-session:${sessionId}` turns, including queued follow-up turns.
- On the topic-level terminal event (`done`, `paused`, or `error`),
  `TraceFlushListener` calls `TraceStorageService.saveSpans(topicId)`.
- Flush errors are logged as warnings and do not affect message completion.

Collection and persistence are main-process only. Spans live in
`TraceStorageService`'s in-memory store and are flushed to the JSONL history file
on the terminal event. The renderer trace viewer (`TracePage`) reads the persisted
spans on demand through the `trace.getData` IPC — it never collects spans itself.

Trace history is stored under `{userData}/Runtime/trace/<topicId>/<traceId>`.
The previous `~/.cherrystudio/trace` location is no longer written; it remains a
cleanup-only target of the `normal_cache` (App cache) option.

## AdapterTracer

`src/main/ai/observability/adapters/aiSdk/adapterTracer.ts` wraps the OTel `Tracer` returned
by the global provider. On every `startSpan` / `startActiveSpan` it:

1. Patches `span.end()` to also call `AiSdkSpanAdapter.convertToSpanEntity(...)`
   and hand the result to the observability sink registry.
2. Stamps `trace.topicId` and `trace.modelName` so the main-side
   `TraceStorageService` can key spans per topic.

`AdapterTracer` is intentionally only for AI SDK child spans:

- `buildTelemetry` (`runtime/aiSdk/params/buildTelemetry.ts`) — passed to AI
  SDK as `experimental_telemetry.tracer`. Captures every AI SDK auto-span.
  Tracing requires a `topicId`. Full SDK input and output recording is disabled before serialization.

The in-memory projection enforces a 50,000-span and conservative 64 MiB serialized-size budget,
including active traces. It first removes completed traces, then completed spans within active
traces, then the oldest active diagnostic span if necessary. Viewer cursors reset after eviction;
a later terminal export can restore an evicted span. Full-span and incremental event accounting use
the same size estimator. Metadata for traces without retained spans is limited to the most recent
1,000 traces, while metadata for retained spans stays available. These limits govern diagnostic retention,
not runtime execution or conversation history.

Bounded HTTP bodies and turn-text attributes own independent string storage. A preview cannot
keep a full serialized request or answer alive through a V8 string slice. Capture preserves
UTF-16 code units; bounded HTTP body and turn-text previews step back one unit when the character
limit falls inside a surrogate pair. Background response capture keeps the abort signal without retaining
the already-sent request body.

## AiSdkSpanAdapter

`src/main/ai/observability/adapters/aiSdk/aiSdkSpanAdapter.ts` converts an OTel span into the
`SpanEntity` shape `TraceStorageService` stores and persists:

- Reads span name, attributes, events, status, links.
- Recovers AI SDK's hierarchical attribute conventions:
  `ai.xxx` is a level, `ai.xxx.yyy` is a sub-level under it.
- Normalises usage attributes across the base and LLM spans, preferring AI SDK v6 keys with legacy
  and semantic-convention fallbacks: input from
  `ai.usage.inputTokens` / `ai.usage.promptTokens` / `gen_ai.usage.input_tokens` (and the single
  `ai.usage.tokens` embeddings shape), output from
  `ai.usage.outputTokens` / `ai.usage.completionTokens` / `gen_ai.usage.output_tokens`, plus
  `ai.usage.totalTokens`, `ai.usage.cachedInputTokens`, and `ai.usage.reasoningTokens` (emitted as
  `completion_tokens_details.reasoning_tokens`).

Claude Code Agent SDK spans do not go through `AiSdkSpanAdapter`; they are
converted by `src/main/ai/observability/adapters/claudeCode/ClaudeCodeOtlpAdapter.ts`.

Pi Durable supplies native `pi.durable.submit` and `pi.durable.phase` instrumentation through
`HarnessOptions.telemetry`. `adapters/pi/piTelemetry.ts` bridges that contract to Cherry's OTel
provider and local trace storage in developer mode. Native task/tool attributes, committed-entry
and replay events, status and links remain intact. Serialized W3C carriers also retain the owning
session and turn when a task resumes; tasks created without a carrier cannot recover an old parent.

Model observations belong to the gateway's AI SDK spans, and request/response bodies belong to
HTTP tracing. The Pi bridge suppresses `pi.ai.request` and `pi.ai.poll`, forwards their parent
context, and attaches the SDK request beneath its native phase through an authenticated internal
usage capture. It does not record model usage or write billing records. Host-created
`pi.generate_content` and `pi.execute_tool` spans are removed. Ordinary Pi 1.5.0 has no native
tool-span API, so its tool transcript remains the source of tool details. Native Durable telemetry
records identifiers and lifecycle facts, not message or tool bodies; metrics export is outside
this trace integration.

Historical DSH trace spans remain readable; no DSH runtime produces new spans.

## Sensitive data capture & redaction

> Cross-referenced from `ClaudeCodeTraceBridgeService.prepareTrace`.

The Claude Code OTLP bridge runs **only when developer mode is enabled**. When
it does, it intentionally turns on verbose Claude Code telemetry:

- `OTEL_LOG_USER_PROMPTS` — user prompt text
- `OTEL_LOG_TOOL_DETAILS` / `OTEL_LOG_TOOL_CONTENT` — tool calls and their content
- `OTEL_LOG_RAW_API_BODIES` — raw API request/response bodies

These payloads land in span attributes that `TraceStorageService` persists as
**plaintext JSONL trace files on disk**, so a trace can contain secrets
(authorization headers, API keys embedded in raw bodies) alongside the prompt
and tool content.

**Redaction is deliberately not done.** Stripping secrets would mean parsing
arbitrary OTLP attribute structures across the ingest path and would risk
dropping legitimate trace data. The accepted tradeoff is that capture is
**local-only and developer-gated**; turning that into a redaction/threat-model
guarantee is a deferred decision. Treat exported trace files as sensitive.

## Trace collection and display

The main process collects standard Trace spans by default.
With developer mode off, the persisted Trace contains execution metadata.
Developer mode exposes the renderer Trace viewer, which reads the main-process
projection via `trace.getData`. The viewer can display recent HTTP details
from memory after a successful turn. Flushing the span writes its metadata only.
The detailed Claude Code bridge described above
continues to require developer mode.

## Message error reports

The provider HTTP Trace keeps request and response bodies in memory for failed
executions. They remain available until the same message is retried, local
traces are cleared, the app restarts, or the retention budget evicts them.
Failed and approval-paused executions share a budget of 32 executions and
64 MiB of captured bodies, evicting the earliest failure first. An execution
that alone exceeds the budget keeps only its newest exchanges. After the user
opts in, `DiagnosticBundleService` reads the failed message's HTTP Trace spans
through `TraceStorageService` using an execution reference recorded on the error.
This preserves approval continuations and prevents an older report from reading
a newer retry’s payload. The bundle attaches the spans alongside the saved conversation
branch. Native provider calls made outside Cherry's transport have no collected
HTTP bodies. This report flow excludes broad persisted traces and verbose log
levels.

## Where to read more

- Code: `src/main/ai/observability/`
- Span projection: `src/main/ai/observability/storage/TraceStorageService.ts`
- AI SDK telemetry docs: https://ai-sdk.dev/docs/reference/ai-sdk-core/telemetry
