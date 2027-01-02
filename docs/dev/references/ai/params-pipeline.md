---
description: buildAgentParams and the RequestFeature model composing plugins, tools, hooks, and provider quirks per request
sources:
  - src/main/ai/utils/modelParameters.ts
  - src/main/ai/contextBuild/resolveCompressionModel.ts
  - src/main/ai/tools/adapters/aiSdk/repair.ts
  - src/main/ai/replay
  - src/main/ai/runtime/aiSdk/params/buildAgentParams.ts
  - src/main/ai/runtime/aiSdk/params/customParamsFetch.ts
  - src/main/ai/runtime/aiSdk/params/feature.ts
  - src/main/ai/runtime/aiSdk/params/features/internalFeatures.ts
  - src/main/ai/runtime/aiSdk/params/features/privacyRedaction.ts
  - src/main/ai/runtime/aiSdk/params/features/conversationStateReplay.ts
  - src/main/ai/runtime/aiSdk/params/features/geminiHistorySignatureReplay.ts
  - src/main/ai/runtime/aiSdk/params/features/anthropicThinkingBinding.ts
  - src/main/ai/runtime/aiSdk/params/features/openrouterReasoning.ts
  - src/main/ai/runtime/aiSdk/params/features/qwenAnthropicWebTools.ts
  - src/main/ai/runtime/aiSdk/params/features/toolSchemaCompatibility.ts
---

# Params Pipeline

## What it is

`buildAgentParams` (`src/main/ai/runtime/aiSdk/params/buildAgentParams.ts`) is the
single function that turns a (request, provider, model, assistant) tuple
into everything `Agent.stream()` needs:

```ts
interface BuiltAgentParams {
  sdkConfig: SdkConfig              // providerId + providerSettings + modelId
  endpointType: EndpointType | undefined
  replayRouteId: string
  tools: ToolSet | undefined        // active + meta-tools after defer
  plugins: AiPlugin<any, any>[]     // model-adapter plugins (ordered)
  system: string | undefined        // assembled system prompt
  options: AgentOptions             // headers, providerOptions, stopWhen, repair, telemetry
  hookParts: ReadonlyArray<Partial<AgentLoopHooks>>
}
```

It is a standalone async orchestrator — no class or retained request state.
It is the **chat** pipeline: its input is an `AiChatRequest` (streaming or
not), which carries `conversation: ConversationRef { id, topicId? }` supplied
by the caller — the stream manager passes the topic (or the trusted agent
session), topic naming passes its topic, a health probe its own id. Every stage
below reads it from the request: the HTTP trace, the tool `RequestContext`,
in-loop compaction and steer-yield gates, and the header a provider declared
via `ProviderConfig.conversationHeader`. Embedding, rerank and image requests
never enter this pipeline; they use `resolveSdkConfig` directly.

`AiStreamRequest` requires `conversation.topicId` as its sole stream-topic
field. `conversation.id` may instead identify the longer-lived agent session;
headless requests such as probes may omit `topicId`, even when the provider
response is streamed and consumed entirely in the main process.

Callers (chat, agent session, translate, prompt-only) shape their own
`AiChatRequest` and hand it in. The pipeline refines the request-local
`sdkConfig.providerSettings.fetch` when HTTP tracing or custom-parameter body
passthrough is required.

For `contextOwner: 'caller'`, the caller supplies the prompt, tools, and history.
The pipeline uses `request.system` and `callOverrides.tools` without Cherry's
system assembly, registry selection, deferred-tool exposition, or web-tool
routing. It does not move system messages into Responses `instructions` or set
`systemMessageMode: 'remove'`. Feature collection and AI SDK middleware still
run, as does `Agent.stream()`'s `messageRules` normalization. Caller requests
omit loop stop conditions and AI tool repair; their execution uses single-step
`streamText` / `generateText` instead of `ToolLoopAgent`.
Per-call overrides carry sampling, penalties and seed through the standard parameter filter,
and forward tool choice, active tools and structured `Output` settings to caller-owned execution.
Provider-scoped options merge after capability defaults, so explicit Gemini safety settings and
cached context reach the same provider for HTTP and object callers.

On `openai-chat-completions`, `openai-responses`, and `anthropic-messages`,
tool-schema middleware strips disallowed top-level root keywords (`oneOf`,
`anyOf`, `allOf`, `enum`, `const`, `not`), hoisting object-branch properties and
merged `required` constraints (`allOf` union, `oneOf`/`anyOf` intersection)
while keeping constraint summaries in `description` and collapsing
unrepresentable non-object roots to an empty object schema with a warning.
Original schemas remain intact for local MCP validation, and native Gemini keeps
its existing `anyOf` handling.

On `openai-chat-completions`, tool-schema middleware normalizes incompatible enums
and `const` values (turning compatible string `const` into a single-value `enum` and
moving other `const` values into `description`) and removes `propertyNames` for
recognizable Gemini raw model IDs, including custom relays. Recognition is a compatibility heuristic that leaves opaque aliases
unrecognized. Normalization can relax the constraints sent to the provider. MCP
tools still validate against the original schema, and gateway callers validate
their own tools. On the CherryIN Chat Completions route, the middleware omits
`maxLength` above 10000 where it can safely relax the outgoing constraint. An
invalid or unsafe declaration identifies the tool and keyword.

On `google-generate-content`, any tool `enum` or `const` the Google adapter would
still reject moves into the description with a warning naming the tool, so one
tool schema cannot abort the whole request.
For native Gemini, resolvable local pointers into nested schema locations are promoted
to root `$defs` entries accepted by the Google adapter. Original tool validators stay
unchanged. A tool with an unresolved or external reference reached by the Google converter is omitted, and a localized
notification names it while the request continues with the remaining tools. A forced
choice of an omitted tool is reset to automatic selection. The same omission rule
applies when promotion would lose a nested resource scope or shared references
exceed the Google adapter's node, size, or depth budgets. The preflight accounts
for both raw schema metadata and repeated reference expansion after enum and
`anyOf.required` normalization.
For native Gemini, the middleware also normalizes reachable `anyOf[*].required`
constraints and reports the tool name and branch location before sending the
request if a constraint cannot be safely normalized.

Chat records the provider connection, protocol, SDK adapter, wire model, and
Base URL with replayable state. `buildAgentParams` derives the route ID once
from the resolved SDK configuration for use by replay middleware and retries.
Credential rotation and request-local fetch wrappers do not change the route
ID. Generate Content, Messages, Chat Completions,
Responses, and Ollama Chat use the same route comparison. The endpoint adapter
owns the wire representation, including signed blocks, plaintext thinking,
encrypted reasoning, and Responses item references.

Completed turns retain ordinary text and client tool calls with their results.
Chat Completions and Ollama Chat omit provider-executed calls and their inline
results from history. Native Gemini keeps them when they carry Gemini server
tool IDs and types. The saved history can replay again on the original route.
Older Gemini 3 and 4 text and tool calls can use the recorded provider and
model identity. The native and compatible Gemini paths suppress signature
backfill for marked tool calls. A tool result in the active turn stays on the
route that produced its required state, including when that route was a Chat
fallback.

Gateway-backed Claude Code keeps native history ownership and opts into route
checking for state matched from its Agent session checkpoint. The Gateway selects
a required continuation route before conversion and passes its identity to the
SDK for validation.

## RequestFeature

The composition unit is `RequestFeature`
(`src/main/ai/runtime/aiSdk/params/feature.ts`):

```ts
interface RequestFeature {
  readonly name: string
  applies?(scope: RequestScope): boolean
  contributeModelAdapters?(scope: RequestScope): AiPlugin<any, any>[]
  contributeHooks?(scope: RequestScope): Partial<AgentLoopHooks>
}
```

`collectFromFeatures(scope, features)` calls each feature's `applies`
(default `true`), then collects its model adapters and hook parts. The
result feeds `plugins` and `hookParts` in `BuiltAgentParams`.

The [internal feature list](../../../../src/main/ai/runtime/aiSdk/params/features/internalFeatures.ts)
defines the order of model adapters. Reasoning extraction runs before simulated streaming.
After `contextBuildFeature` prepares the prompt, `privacyRedactionFeature` masks readable
content before cache markers and text flattening. See [Privacy Redaction](./privacy-redaction.md)
for exemptions, failure handling and response restoration.

Compression and tool argument repair create separate executors. Both use
`maybeCreatePrivacyRedactionPlugin` to check the destination provider and
model. The compression resolver uses the executor's plugin chain for a
protected request. Repair sends the original arguments as the user message
through that chain and omits validation text that could repeat a secret.

Callers can append per-request `extraFeatures`; those run after the
internal set. (AiService's analytics is *not* one of these — it is injected
separately as a `hookParts` entry, not a `RequestFeature`.)

For Qwen AI Platform and QwenCloud Anthropic endpoints, native web search and
fetch requests include the platform-required client identifier in a system
message. The feature preserves the assistant prompt and existing cache markers;
ordinary requests and client function tools do not receive the identifier.
Native fetch requires native search alongside it, so web-tool routing selects
both server tools together when using this endpoint's fetch capability.
The fetch tool accepts both Anthropic's `url` input and Qwen's `urls` with
optional `goal`, preserving multiple URLs without repairing an already-executed
server tool call.

## RequestScope

All features receive the same read-only scope object built in
`buildAgentParams`:

```ts
interface RequestScope extends ToolApplyScope {
  request, signal, registry, assistant, model, provider,
  capabilities,            // resolveCapabilities — see capabilities.ts
  sdkConfig, endpointType, aiSdkProviderId,
  requestContext,          // RequestContext for tool execute()
  mcpToolIds
}
```

Features must never mutate the scope. The scope IS shared across all features
for a single request, so any added field becomes part of the contract — keep it
minimal. After feature collection, the pipeline may still refine the
request-local `sdkConfig.providerSettings.fetch` before returning it.

## Anthropic thinking replay

For Cherry-managed requests to the first-party Claude Messages API, the
Anthropic adapter opts into `drop_block` when a supported model in adaptive
thinking mode receives historical signed or redacted thinking. The SDK adds
the beta header. Claude evaluates each signature and discards failing blocks.
An explicit binding policy takes precedence. Compatible endpoints keep their
existing request options.

Completed signed and redacted thinking remains available for replay even
when the display text is empty. When in-flight compaction or its sliding
window cuts the prompt, Anthropic Messages adapters, including that route in
CherryIN and AiHubMix, omit the affected thinking from the rewritten prompt and
keep the surrounding content.

## Pipeline order

```
buildAgentParams(input)
  ├─ resolveSdkConfig         → provider/sdkConfig: providerToAiSdkConfig + modelId
  ├─ applyHttpTrace           → optional request-local fetch wrapper
  ├─ canModelConsumeTools?    → resolveTools (registry sync + defer)
  │     └─ syncMcpToolsToRegistry  (only servers owning a selected tool)
  │     └─ registry.selectActive   (per-entry applies)
  │     └─ applyDeferExposition    (defer pool → meta-tools + system section)
  ├─ resolveCapabilities      → enableWebSearch / enableUrlContext / …
  ├─ resolveEffectiveEndpoint → endpointType (model > provider default)
  ├─ resolveAiSdkProviderId   → adapter-family routing (see adapter-family.md)
  ├─ extractAiSdkStandardParams → standard params + provider-scoped params
  ├─ resolveRequestedMaxOutputTokens → raw output limit before reasoning adjustment
  ├─ resolveReasoningInvocation → reasoning wire + explicit thinking budget
  ├─ collectFromFeatures      → plugins + hookParts
  ├─ assembleSystemPrompt     → assistant prompt + deferred-tools header
  └─ buildAgentOptions        → standard params + providerOptions + call overrides
                                + reasoning-adjusted output limit
                                + sampling filtering across all parameter surfaces
                                + optional body-passthrough fetch wrapper
                                + headers + stopWhen + repair + telemetry
```

## customParameters split

User-supplied `model.customParameters` may contain AI-SDK standard
params (temperature, topP, etc.) **and** provider-scoped overrides.
`extractAiSdkStandardParams` separates them; standard params land on the
top-level `AgentOptions` (AI SDK forwards them to the model), provider
params merge into `providerOptions[aiSdkProviderId]` (after a
`mergeCustomProviderParameters` pass that respects existing capability
options). The selected provider-model row supplies this list for each AI SDK
request, including requests without an Assistant.

Standard sampling params are assembled directly in `buildAgentOptions`;
they are not contributed by a `RequestFeature`. Assistant `temperature`
and `topP` values are capability-filtered, then custom standard params
override them, and per-call overrides apply last. After service tier, per-call
and Fast Mode options, and the output limit have been resolved,
`stripUnsupportedModelParams` applies the resolved model's temperature/topP
support, frequency/presence penalty support, and existing family policies to all three parameter surfaces:

- Top-level standard parameters.
- Direct fields in each `providerOptions` namespace.
- Top-level body-passthrough parameters, including the wire alias `top_p`.

Declared temperature/topP ranges clamp finite numeric values after all overrides,
including the `top_p` body alias. Unsupported penalty fields are removed in both
camelCase and snake_case; Gemini 3/4 omit penalties even without registry metadata.
The filter does not mutate its inputs or traverse arbitrary nested custom data.
Assistant enable flags, Claude reasoning-aware `temperature` omission and `topP`
clamping, and mutual-exclusion rules stay in `getTemperature` / `getTopP` (so
pre-pipeline callers such as Translate keep enabled sampling until custom
overrides merge). Blank `reasoningEffort` / `reasoning_effort` aliases in the
active `providerOptions` namespace are stripped before serialization so they
cannot overwrite a valid sibling effort. Effective reasoning resolution inspects only fields the selected adapter
namespace actually serializes (including native OpenAI Responses wire-ID,
`forceReasoning`, and supported-effort eligibility) before falling back to
`bodyParams` and `bodyParams.extra_body`. This final step enforces
sampling omission—including omitting `temperature` and `topP` for OpenAI
reasoning models (bare, namespaced, or route-suffixed) that never accept
sampling, have active post-override reasoning, or omit reasoning with an active
catalog `defaultEffort`—regardless of which input supplied the value. Undeclared
support retains the existing default behavior.

Chat Completions sends one output-token field. An explicitly supplied
`max_completion_tokens` takes precedence over `max_tokens`, including when a
custom parameter is merged into the SDK body. The compatible OpenAI adapter
uses `max_completion_tokens` for OpenAI reasoning model IDs, including
OpenAI-prefixed relay aliases.
For retry-enabled Chat Completions calls, an explicit HTTP 400 that requires
the completion field or rejects both fields can trigger one encoding repair.
The retry checks the body sent by the adapter and preserves the budget. Later
attempts for the same model call keep the corrected field.

`maxOutputTokens` uses a separate raw-limit resolution before reasoning:

1. `request.callOverrides.maxOutputTokens`
2. `model.customParameters.maxOutputTokens`
3. the enabled assistant max-token setting
4. `model.maxOutputTokens`, only for an `anthropic-messages` endpoint
5. `DEFAULT_MAX_TOKENS` (`8192`, bounded by `contextWindow`), only for normal chat (`contextOwner !== 'caller'`) on a non-official Anthropic-compatible provider with an undeclared non-legacy `claude-*` model ID
6. `undefined`

The resolved raw limit is also used to resolve the reasoning invocation;
when it is undefined, `model.maxOutputTokens` remains a budget-sizing
fallback without being forced into `AgentOptions`. For an
`anthropic-messages` request, `buildAgentOptions` reads the effective thinking
mode after per-call provider-option overrides. It subtracts an explicit additive
budget exactly once before passing the non-thinking remainder to the SDK (with a
minimum of one token). Adaptive or disabled thinking has no explicit budget and
is not subtracted. For normal chat targeting a non-official Anthropic-compatible
provider (custom provider, `new-api`, or cloned Anthropic with a custom relay
URL), an undeclared `claude-*` model (excluding legacy 4K `claude-instant`,
`claude-2`, and `claude-3` models) uses `DEFAULT_MAX_TOKENS` (`8192`, bounded by
`contextWindow`) instead of falling through to `@ai-sdk/anthropic`'s 128K
fallback. Non-Claude models keep an undefined raw limit omitted so unknown
Anthropic-compatible non-Claude models can defer to the endpoint instead of
inheriting an SDK fallback; official Anthropic, Bedrock, Vertex, and
caller-owned (`contextOwner: 'caller'`) requests preserve existing behavior.

For LM Studio's Anthropic Messages endpoint, its transport wrapper
(`src/main/ai/provider/lmstudio/`) resolves the active context window from
`/api/v1/models` when an outgoing `/v1/messages` request omits `max_tokens`, injects
an 80% output budget (falling back to the configured `contextWindow` and finally
`8192` only when no window is known), and bypasses the lookup whenever an explicit
or catalog `max_tokens` is already present.

Flat provider params and request-body service tier values are collected as data
until sampling filtering finishes. Only then is a request-local fetch wrapper
installed with the filtered body parameters; capturing them earlier would let
body passthrough bypass the final capability check. Service tier values override
custom body values, and SDK-produced fields override both.

Native Gemini GenerateContent requests omit the flat model custom parameter
`store`. Other custom body fields use the usual passthrough rules.

When the model and endpoint declare a nonempty list of selectable reasoning
efforts that excludes `none`, the builder drops a custom `reasoning_effort` of
`none`. For Messages, the same rule applies to `output_config.effort`. The
builder preserves sibling fields and drops `output_config` if it becomes empty.
An unknown effort list leaves these custom parameters unchanged.

On Responses requests, a flat model custom parameter named
`reasoning_effort` uses the SDK reasoning option. The SDK serializes it as
`reasoning.effort`. Chat Completions retains its top-level request field.
For the DeepSeek adapter, the request builder ignores blank flat
`reasoning_effort` strings and custom `thinking` objects without a `type`. It
also ignores blank `reasoningEffort` strings inside the `deepseek` provider
namespace before merging provider options.

For an eligible HTTP Fast request, the final builder removes conflicting tier
options from the selected SDK namespace and sends the provider-declared
`service_tier` through the same body-passthrough path. This avoids adapter
namespace differences and OpenAI model-name checks on third-party Responses
models. Disabling Fast preserves the ordinary service-tier/custom-parameter
precedence; native CLI Fast stays with the CLI SDK.

The wrapper applies the filtered parameters after the
AI SDK serializes its JSON POST body. This preserves provider-defined wire names
such as `snake_case` keys that an adapter schema does not recognize. Provider
namespace bags remain exclusive to `providerOptions`, non-JSON requests are
left unchanged, and SDK-produced body fields take precedence over custom
parameters. Top-level fields use shallow replacement by default, with two
endpoint-allowlisted exceptions when both custom parameters and the SDK body
supply plain objects:

- `output_config` on `anthropic-messages` performs shallow top-level sibling
  merging so SDK subkeys (such as `effort` or `format`) replace their
  corresponding custom subkey wholesale without cross-variant deep merging
  while preserving custom sibling keys.
- `reasoning` on `openai-responses` uses recursive plain-object merging
  (`mergePlainObjects`) so SDK leaf keys win while custom sibling keys (such as
  `reasoning.summary`) are preserved; arrays, primitives, `null`, and other
  non-plain values replace wholesale, and prototype-pollution keys are ignored.

`thinking` on `anthropic-messages` stays excluded from merging so SDK `thinking`
still replaces the raw object as a whole before the adaptive-budget guard runs.

For Anthropic Messages, each model attempt applies flat model custom
`tool_choice` strings (`auto`, `none`, `any`, and `required`) through AI SDK
middleware before serialization. The middleware supplies a default only when
the current step has tools and supplies no explicit choice. This also applies
when a retry switches to an Anthropic Messages model. Object values continue
through request-body passthrough.

For a resolved `anthropic-messages` endpoint, this wrapper rejects the merged
body before transport when its top-level `thinking` object has
`type: 'adaptive'` and an own `budget_tokens` property, regardless of value.
It throws `InvalidAdaptiveThinkingBudgetError` with the main catalog's
`error.adaptive_thinking_budget` message. SDK thinking that replaces the raw
object is checked as a whole; nested data and other endpoint protocols keep
their existing passthrough behavior. Native Claude direct requests bypass this
wrapper. Configured cross-model fallback may still send a later attempt.

## Where to read more

- Code: `src/main/ai/runtime/aiSdk/params/`
- Tests: `src/main/ai/runtime/aiSdk/params/__tests__/` (`assembleSystemPrompt`,
  `collectFromFeatures`, `composeHooks`),
  `src/main/ai/runtime/aiSdk/params/features/__tests__/`
- Tool defer: [Tool Registry](./tool-registry.md)
- Endpoint routing: [Adapter Family](./adapter-family.md)
- Hooks: [Agent Loop](./agent-loop.md)
