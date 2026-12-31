---
description: Endpoint resolution chain from provider.endpointConfigs and adapterFamily to the AI SDK provider id and variants
sources:
  - src/main/ai/provider/endpoint.ts
  - src/main/ai/provider/config.ts
  - packages/model-runtime/src/route/resolveRoute.ts
  - packages/model-runtime/src/runtime/extensions/ExtensionRegistry.ts
---

# Provider Resolution

## The problem this solves

A request needs to know which `@ai-sdk/*` package to import, with which
settings, hitting which URL. Three pieces of state determine that:

| Field | Lives on | Example |
|---|---|---|
| `provider.id` | `Provider` row | `minimax`, `silicon`, `my-relay` |
| `endpointType` | forced SDK dialect, valid provider chat default, model/native selection or gateway fallback | `openai-chat-completions`, `anthropic-messages` |
| `adapterFamily` | `provider.endpointConfigs[endpointType].adapterFamily` | `openai-compatible`, `anthropic`, `azure-responses` |

`adapterFamily` is the actual SDK selector. `provider.id` is the user-facing
identity. `endpointType` is the protocol family. The mapping is written
once at provider-creation time; runtime resolution is read-only.

See [Adapter Family](./adapter-family.md) for the full design.

## Resolver

`src/main/ai/provider/endpoint.ts` exposes these endpoint and SDK helpers:

```ts
resolveEffectiveEndpoint(provider, model): { endpointType, baseUrl, providerOptionsKey? }
resolveModalityEndpoint(provider, model, endpointType?): { endpointType, baseUrl, providerOptionsKey? }
resolveProviderVariant(baseProviderId, endpointType): AppProviderId
resolveAiSdkProviderId(provider, endpointType): AppProviderId
resolveProviderOptionsKey(aiSdkProviderId, context): string
```

`resolveAiSdkProviderId` is the runtime hot-path entry. It reads
`provider.endpointConfigs[endpointType].adapterFamily`, applies the
variant suffix if the endpoint type has one, falls back to
`openai-compatible` when no family is set.

For ordinary chat, an eligible caller-forced SDK dialect wins first: the model
must declare it and the provider must configure its base URL. A registered gateway
route matching the model's listed primary endpoint comes next. This keeps
Gemini-first AiHubMix and DMXAPI models on the Google wire and options namespace
even when their declared, configured chat default is Chat Completions.

Otherwise a configured `provider.defaultChatEndpoint` supported by the model wins
over automatic selection, whether inherited from the registry or saved by the
user. No separate explicit-choice state is needed. If that default is absent,
unsupported or unconfigured, New API Gemini/Claude models may select a declared,
configured native endpoint; other model selections retain their listed order.
Gateway routing and the provider fallback apply when no model choice is available.

Image requests do not use the chat-default preference. For New API, generation
selects a declared `openai-image-generation` endpoint configured with the `newapi`
adapter; requests with edit inputs select `openai-image-edit` under the same rule.
The matching operation wins even when a different image endpoint is listed first.
If no matching endpoint qualifies, the listed primary is the fallback. A blank
image URL inherits the model's primary host when the primary endpoint has a URL,
before considering the saved chat default. If both the matching operation and
primary endpoint URLs are blank, normal provider URL resolution applies and can
fall back to the saved chat default.
Single-host relay presets still inherit their configured host.

OpenAI-compatible requests keep
OpenAI tool-schema semantics even when the backend model is Gemini, with one inherited
exception: `toolSchemaCompatibility` removes `propertyNames` for recognized Gemini
model IDs on Chat Completions, so key-pattern constraints do not survive on the wire.
The remaining native Gemini schema transformations are scoped to the native Google
endpoint, excluding Vertex MaaS.

`resolveEffectiveEndpoint` also resolves registered multi-backend gateway routes
(AiHubMix and DMXAPI) once. The route supplies both the wire endpoint and the
`providerOptions` namespace used by that gateway's concrete model. The result is
carried through `SdkConfig`; reasoning encoders consume the resolved namespace
and never inspect provider or model ids themselves.

```ts
// Full resolver — 6 lines
export function resolveAiSdkProviderId(provider, endpointType) {
  const adapterFamily = endpointType
    ? provider.endpointConfigs?.[endpointType]?.adapterFamily
    : undefined
  if (adapterFamily && Object.hasOwn(appProviderIds, adapterFamily)) {
    return resolveProviderVariant(appProviderIds[adapterFamily], endpointType)
  }
  return appProviderIds['openai-compatible']
}
```

## Variants

Some bases expose variant ids (a different endpoint on the same base).
`resolveProviderVariant` knows two suffix rules and applies one only when
the resulting `<base>-<suffix>` id is actually registered — otherwise it
returns the base unchanged:

| Endpoint type | Suffix tried |
|---|---|
| `openai-chat-completions`, `ollama-chat` | `-chat` |
| `openai-responses` | `-responses` |

Variants registered today (declared in each provider extension's
`variants` array, `packages/aiCore/src/core/providers/core/initialization.ts`):

| Base | Variant id(s) |
|---|---|
| `openai` | `openai-chat` (the base `openai` is itself the Responses API) |
| `azure` | `azure-responses`, `azure-anthropic` |
| `xai` | `xai-responses` |
| `cherryin` | `cherryin-chat` |

`ollama` has no registered variant, so an `ollama-chat` endpoint resolves
to the base `ollama`. Likewise there is **no `openai-responses` variant**
(the base already is) — and the standalone `open-responses` extension
(`@ai-sdk/open-responses`, the minimal dialect for subset Responses servers —
see [Adapter Family](./adapter-family.md)) is deliberately NOT named
`openai-responses`, or this suffix probe would silently reroute every
`adapterFamily: 'openai'` responses endpoint onto it. `azure-anthropic` is not reached through the suffix
rule — it is selected inside `buildAzureConfig` when the model is a Claude
model (see below). `resolveProviderVariant(baseId, endpointType)` is
idempotent when the base id is already a variant.

Embedding requests select `openai-embeddings` when the resolved model declares it, even if a chat endpoint comes first. They use the embedding endpoint URL when configured. Models without an explicit embedding endpoint keep standard resolution.

For direct image requests, a prompt with reference images selects `openai-image-edit`. A text-only prompt selects `openai-image-generation`. When the model declares the selected endpoint, its configured URL takes precedence regardless of list order. A blank URL falls back to the provider's default chat URL. Models without the selected endpoint keep standard resolution.

## Provider config

`providerToAiSdkConfig(provider, model, { apiKeyOverride?, resolvedEndpoint? })`
(`src/main/ai/provider/config.ts`) returns
`{ providerId: AppProviderId, providerSettings: AppProviderSettingsMap[id] }`.
The standard request path passes its already-resolved endpoint into this
function, which then calls `resolveAiSdkProviderId` and dispatches through an
ordered `{ match, build }` table to build the provider-specific settings
object (apiKey, baseURL, organization, headers, ...). Direct callers may omit
the option and let the function resolve the endpoint itself.

`resolveSdkConfig` (`src/main/ai/provider/sdkConfig.ts`) wraps it with the wire
model id and the `providerOptions` namespace. It is the modality-agnostic
transport core: `AiService`'s embedding, rerank and image verbs call it
directly, and the chat pipeline (`buildAgentParams`) layers tools, prompt and
context on top of it. Compression-model resolution also uses this core,
including wire model normalization, before binding its owning conversation
to the summary model.

**Builders never read request context.** A config is a function of the
provider, the model, the endpoint and the credential. When a provider's
protocol needs something per request, the builder *declares* it and the chat
pipeline fulfils it — OpenCode Go/Zen requires `x-opencode-session`, so
`buildOpenCodeGoConfig` sets `ProviderConfig.conversationHeader` and
`buildAgentOptions` fills it from `request.conversation.id`. Command Code
similarly requires `CommandCode-Session-Id`, which `buildCommandCodeConfig`
declares for the built-in preset and `resolveProviderAiSdkConfig` also attaches
for custom providers targeting `https://api.commandcode.ai/provider/*` unless
the provider explicitly configures a non-empty value. Only chat
requests (`AiChatRequest`) carry a conversation; embedding, rerank and image
requests have no such field, so nothing below the caller has to derive or
default one.

The builder table (`config.ts`, first match wins):

| Match | Builder | Notes |
|---|---|---|
| `matchesPreset(copilot)` | `buildCopilotConfig` | async — fetches a Copilot token; covers copied providers by preset id |
| `id === 'cherryai'` | `buildCherryAIConfig` | HMAC-signs requests; refuses them before sending unless signed in to Cherry AI or the request is a `utilityTask` (a helper call such as naming or translation, not a conversation turn) |
| `isOllamaProvider` | `buildOllamaConfig` | |
| `isAzureOpenAIProvider` | `buildAzureConfig` | returns `azure` / `azure-responses` / `azure-anthropic` (Claude on Azure) |
| `id === 'bedrock'` | `buildBedrockConfig` | |
| `id === 'google-vertex'` | `buildVertexConfig` | returns `google-vertex` or `google-vertex-anthropic` for Claude; leaves `baseURL` undefined when no host is configured so the SDK derives the aiplatform host |
| `provider.id === 'cherryin'` | `buildCherryinConfig` | matches the **provider id**, not the resolved variant — the default chat endpoint resolves to `cherryin-chat`, so an `id === 'cherryin'` check never fires; async — resolves relay base URLs |
| `id === 'newapi'` | `buildNewApiConfig` | |
| `id === 'aihubmix'` | `buildAiHubMixConfig` | passes the Chat, Responses, Anthropic, and Gemini URLs independently |
| `id === 'dmxapi'` | `buildDmxapiConfig` | passes the Chat, Anthropic, and Gemini URLs independently |
| _(no match)_ | `buildGenericProviderConfig` / `buildOpenAICompatibleConfig` | generic fallback |

Several builders are `async` (Copilot token, CherryIN relay URLs), which is
why `providerToAiSdkConfig` returns a promise.

## Custom providers

`src/main/ai/provider/custom/`:

- **aihubmix** — multi-vendor relay. Its model-id router selects the
  Anthropic, Gemini, OpenAI Responses, or OpenAI-compatible model and consumes
  the matching endpoint URL from provider settings.
- **dmxapi** — multi-vendor relay. Its model-id router selects Anthropic,
  Gemini, OpenAI, or compatible models and consumes the matching endpoint URL.
- **newapi** — same shape, different relay.

All three register through `ProviderExtension.create(...)` with their own
`AppProviderSettings` shape.

## Provider extensions

`src/main/ai/provider/extensions.ts` registers every
`@ai-sdk/*` package Cherry uses with `ProviderExtension.create`. Each
extension declares:

- `name` (the `AppProviderId` for the base)
- `aliases` (alternate ids that normalize to `name`)
- `variants` (suffix entries — see above)
- `create` (the SDK's factory)
- `toolFactories` (per-capability factory functions for `webSearch` /
  `urlContext` etc.)
- `supportsImageGeneration` (boolean flag)

## Where to read more

- Code: `src/main/ai/provider/`
- Tests: `provider/__tests__/endpoint.test.ts` (93 cases)
- Legacy provider imports: [intermediate upgrade release](../data/v2-migration-guide.md)
- Catalog (new installs): `packages/provider-registry/data/providers.json`
- Design: [Adapter Family](./adapter-family.md)
