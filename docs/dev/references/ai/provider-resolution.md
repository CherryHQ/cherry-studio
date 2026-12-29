---
description: Endpoint resolution chain from provider.endpointConfigs and adapterFamily to the AI SDK provider id and variants
sources:
  - src/main/ai/provider/endpoint.ts
  - src/main/ai/provider/config.ts
  - src/main/features/apiGateway/gatewayRequest.ts
  - src/shared/data/types/model.ts
  - packages/aiCore/src/core/providers/core/initialization.ts
---

# Provider Resolution

## The problem this solves

A request needs to know which `@ai-sdk/*` package to import, with which
settings, hitting which URL. Three pieces of state determine that:

| Field | Lives on | Example |
|---|---|---|
| `provider.id` | `Provider` row | `minimax`, `silicon`, `my-relay` |
| `endpointType` | Model endpoints, gateway route, or provider chat default | `openai-chat-completions`, `anthropic-messages` |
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

`resolveEffectiveEndpoint` also resolves registered multi-backend gateway routes
(AiHubMix and DMXAPI) once. The route supplies both the wire endpoint and the
`providerOptions` namespace used by that gateway's concrete model. The result is
carried through `SdkConfig`; reasoning encoders consume the resolved namespace
and never inspect provider or model ids themselves.

Chat precedence is `preferredEndpointType` (single-dialect callers only) →
gateway-elected endpoint (carried as the runtime-only
`model.gatewayElectedEndpointType` on gateway-materialized models, see
`materializeGatewayModel`) → supported provider default (model declares it and
the provider configures a base URL) → gateway/model routing → relay default →
model fallback. The gateway election is explicit rather than inferred from the
collapsed `endpointTypes`: a collapsed native-only model is indistinguishable
from a genuine native-only relay model, so inference would let the relay step
re-collapse a gateway election (e.g. a Poe duplicate retargeted to a distinct
relay origin at duplication). Fresh DB/registry models never carry the field,
and the election is honored only when the collapsed `endpointTypes` declare
it. Re-derivations that receive a materialized model without an explicit
endpoint (server-tool eligibility, the CherryIN web-search config) honor the
same carried election instead of re-electing on the collapsed shape.
The relay step
covers #25759 single-protocol stations: a user-manageable provider (or known
single-host relay family) whose default is an OpenAI endpoint with an
OpenAI-compatible adapter routes every chat model through the edited default
URL, even when the model declares only a native protocol — provided that native
endpoint is itself configured, the model declares no OpenAI endpoint, the
native URL is not a customized row override (`baseUrlCustomized`, set by the
read-time merge when the row URL differs from the preset's), and the native
route is not already established on the default origin (see
`shouldUseRelayDefault`). Unconfigured secondaries (e.g. canonical
`new-api` google/anthropic entries) keep their protocol and fall back to the
default host via `getBaseUrl`, and gateway-routed hosts keep per-model routing.
Non-chat models never take a chat default.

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
`buildAgentOptions` fills it from `request.conversation.id`. Only chat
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
