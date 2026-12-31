# Agent Note: Unified Model Runtime Architecture and Routing Ownership

Status: proposed

English | [中文](2026-12-31-model-runtime-architecture.zh.md)

## Problem

`@cherrystudio/model-runtime` was extracted bottom-up by sinking individual helper modules out of `src/main/ai/` rather than establishing a single top-down routing and execution boundary. As a result, four structural defects remain across Desktop (`main`), `src/shared/`, `packages/aiCore/`, `packages/ai-sdk-provider/`, and `packages/model-runtime/`:

1. **Model routing and request assembly still live in `src/main/`:** `src/main/ai/provider/config.ts` (812 lines) remains the authoritative provider/endpoint/fetch dispatcher with 30+ `matchesPreset` builders (Azure, Vertex, DashScope, Doubao, Zhipu, LM Studio, Moonshot, CommandCode, CherryIN, image extensions, SSE filters, reasoning fallbacks, and body-limit guards). Meanwhile, `packages/model-runtime/src/wire/endpoint.ts` defaults `resolveAiSdkProviderId` to `coreExtensions`'s 9 IDs (omitting its own 15 `portableCustomExtensions` and 13 cloud extensions in `src/main/ai/provider/extensions.ts`), forcing `main` to inject `appProviderIds` and leaving Mobile unable to route without re-implementing `config.ts`.
2. **Duplicate routing and silent drift across callers:** Five separate routing paths exist outside `model-runtime` (`src/main/services/OpenClawService.ts`, `src/main/services/deepSeekHarness/config.ts`, `src/main/ai/runtime/piDurable/gatewayModelBinding.ts`, `src/main/ai/tokens/dialect.ts`, and `src/main/ai/runtime/aiSdk/params/buildAgentParams.ts`). Active drift has already produced bugs:
   - `usesAnthropicMessagesSdk` has three divergent copies, with `packages/model-runtime/src/wire/replayContracts.ts` missing `dmxapi` and `newapi`.
   - `packages/model-runtime/src/wire/gatewayChatRouting.ts` diverged from `src/shared/data/presets/gatewayChatRouting.ts`, dropping `.toLowerCase()` case normalization and `Object.hasOwn` guards.
   - `src/main/ai/provider/extensions.ts` re-exports six portable custom extensions directly from `@cherrystudio/model-runtime/runtime`, silently bypassing the Desktop `undici` long-timeout transport wrappers in `src/main/ai/provider/custom/{dashscope,dmxapi,modelscope,ollama,ppio,tokenhub}`.
   - `check:migration` currently fails with 35 errors (29 unclassified post-merge files, 3 `sunk` files reverted to standalone copies, and 3 stale entries), and 6 `@ai-sdk/*` dependency ranges in `packages/model-runtime/package.json` lag behind root `package.json` (including patched `@ai-sdk/anthropic@3.0.150`).
3. **Fragmented middleware, failover, and broken instance caching:** Twenty-two protocol-compatibility middlewares are interleaved with 8 Desktop app features in `src/main/ai/runtime/aiSdk/params/features/internalFeatures.ts`. Multi-key rotation (`buildApiKeyFallbackModels.ts`), fallback models (`buildFallbackModels.ts`), Cherry Cloud Auto (`src/main/ai/routing/`), and Pi Durable (`streamRoutedAttempts`) each implement separate switching loops without shared cooldown or cache-aware affinity. Wrapping a fresh per-request `fetch` closure inside `providerSettings` assigns a new `WeakMap` function ID in `ProviderExtension.computeHash` on every call, defeating the 10-slot LRU cache.
4. **Redundant workspace packages and type-duplication risk:** `packages/aiCore/` is >90% single-line re-exports to `@cherrystudio/model-runtime` plus legacy `createAgent` and `core/context/` utilities whose AI SDK Agent consumer is being retired. `packages/ai-sdk-provider/` holds only 4 files (`cherryin` + rerank + reasoning transform) separated from the other 14 custom providers in `model-runtime`.

This Spec preserves [provider state replay](../../implemented/architecture/2026-11-25-provider-state-replay.md) (fixing its missing `dmxapi`/`newapi` Anthropic SDK classification under a single source of truth), preserves [unified voice execution](../../implemented/architecture/2026-10-18-unified-voice-execution.md) (redirecting `sdkOperations.ts` off the retired `@cherrystudio/ai-core`), preserves [Codex cache affinity](../../implemented/bug-fix/2026-12-22-codex-cache-affinity.md) as a Desktop host transport extension, and partially converges [Cloud Auto model policy](../../implemented/feature/2026-12-16-cloud-auto-model-policy.md) (routing execution, stickiness, and pre-first-content failover) and [local privacy redaction](../../implemented/feature/2026-12-23-privacy-redaction.md) (dedicated fail-open/fail-closed masker slot) onto `@cherrystudio/model-runtime` without altering their product contracts or storage ownership.

## Current behavior and evidence

| Location | Current behavior | Architectural gap |
| --- | --- | --- |
| `src/main/ai/provider/config.ts` (812 lines) | Holds 30+ provider builders, Azure/Vertex/image routing, vendor body transforms, SSE normalizers, reasoning fallback, and body-limit guards. | Routing authority lives in Desktop `main`; Mobile and other hosts must duplicate it. |
| `packages/model-runtime/src/wire/endpoint.ts` & `coreExtensions.ts` | `resolveAiSdkProviderId` defaults to 9 core IDs from `coreExtensions.ts`, which imports `ai` (`customProvider`). | Default routing drops 15 custom + 13 cloud providers and leaks `ai` SDK into `/wire`. |
| `packages/model-runtime/src/wire/replayContracts.ts` & `gatewayChatRouting.ts` | Independent copies of `usesAnthropicMessagesSdk` and `resolveAihubmixChatFamily`. | Missing `dmxapi`/`newapi`, dropped `.toLowerCase()` and `Object.hasOwn`. |
| `src/main/ai/provider/extensions.ts` & `src/main/ai/provider/custom/*` | Re-exports 6 portable extensions directly while keeping unused Desktop `undici` `*Provider.ts` wrappers and 13 cloud SDK extensions in `main`. | `ExtensionRegistry` silently bypasses Desktop `undici` timeouts; cloud providers are unavailable to Mobile. |
| `packages/model-runtime/src/runtime/extensions/ProviderExtension.ts` | Caches SDK instances in a 10-slot LRU keyed by `WeakMap` function IDs on `settings.fetch`. | Fresh per-request `fetch` closures produce unique hashes every call, yielding ~0% cache hit rate. |
| `src/main/ai/runtime/aiSdk/params/features/internalFeatures.ts` | Interleaves 22 protocol quirk plugins with 8 Desktop app features in one manually ordered array. | Protocol order is owned by `main`; Pi/Gateway/Mobile cannot reuse protocol transforms cleanly. |
| `src/main/ai/routing/`, `retry/build*FallbackModels.ts`, `piDurable/gatewayModelBinding.ts` | Three separate failover/attempt loops (`AiService`, `PiDurable`, `routedGateway`) with no shared cooldown tracker. | Duplicate pre-first-content buffering; failing keys/models are retried cold on every turn. |
| `packages/aiCore/` & `packages/ai-sdk-provider/` | `aiCore` is mostly 1-line re-exports plus legacy `createAgent`/`core/context/`; `ai-sdk-provider` is a 4-file island. | Dual imports across `main`, redundant workspace maintenance, and inconsistent provider placement. |
| `packages/model-runtime/scripts/check-migration.mjs` | Fails with 35 errors; not enforced as a default CI boundary rule. | File-list ledgers rot immediately when `main` evolves. |

## Bounded context and domain model

The design combines two proven architectural patterns—**OpenCode `@opencode/ai`'s stateless, orthogonal `Model / Protocol / Endpoint / Auth` separation** and **Magpie's `Seat / Strategy / Cooldown / Cache-Aware Affinity / Dual-Policy Middleware` routing plane**—while strictly reusing canonical domain types from `@cherrystudio/provider-registry` so zero duplicate enums or unions can drift:

1. **Zero-Drift Type Reuse Rule (SSOT from `@cherrystudio/provider-registry`):**
   - **Wire protocol vocabulary** reuses `ENDPOINT_TYPE` / `EndpointType` from `@cherrystudio/provider-registry` directly (`openai-chat-completions`, `openai-responses`, `anthropic-messages`, `google-generate-content`, `ollama-chat`, `openai-embeddings`, `openai-image-generation`, `jina-rerank`, `openai-text-to-speech`, `openai-audio-transcription`, `openai-video-generation`, etc.). No parallel `WireProtocolId` enum is introduced.
   - **Data modalities, capabilities, and controls** reuse `MODALITY` / `Modality`, `MODEL_CAPABILITY` / `ModelCapability`, `EndpointDialect`, `ProviderReasoningFormat`, `ReasoningFormatType`, `ReasoningControl`, `ReasoningEffort`, `ReasoningWireProfile`, `ServiceTierSelection`, `ServiceTierRequestControl`, `ServerTool`, `ImageGenerationMode`, and `CanonicalParamKey` from `@cherrystudio/provider-registry`. No parallel `Modality` enum is introduced.
   - **Operation dispatch kinds and adapter IDs** are derived purely via TypeScript type inference from authoritative `const` tables (`type RuntimeOperationKind = keyof ModelRuntimeOperations`, `type BuiltinAdapterId = keyof typeof BUILTIN_ADAPTER_META`) rather than hand-maintained parallel unions.
   - **Wire/token dialect** derives directly from `Exclude<ReasoningFormatType, 'none'>` mapped deterministically from `EndpointType`, eliminating `src/main/ai/tokens/dialect.ts`'s ad-hoc copy.

2. **Immutable Plain-Data Route (`ResolvedModelRoute`):**
   - Pure value returned by `resolveRoute(provider, model, intent)` in the zero-SDK `@cherrystudio/model-runtime/route` subpath.
   - Carries `endpointType: EndpointType`, `wireDialect`, `usesAnthropicMessages`, `adapterId`, `baseURL`, `path`, `wireModelId`, `providerOptionsKey`, `replayRouteId`, `conversationHeader`, `dialect: ResolvedEndpointDialect`, `compatibility` (e.g., `requireSignature`, `flattenText`, `developerRole`), and `capabilities` (`nativeFiles`, `media`, `toolResultMedia`, `serverTools`).
   - Because routes and models are immutable plain data (never stateful SDK class instances), any layer—Renderer, Shared, Chat, Pi Durable, ApiGateway, OpenClaw, DeepSeekHarness, or Mobile—can inspect, compare, or spread them with zero SDK or I/O cost.

3. **Routing Plane (`RoutingPlan`, `Seat`, `RoutingStrategy`, `CooldownStore`, `AffinityStore`):**
   - **Seat:** Uniform routing candidate representing an API key, an OAuth/subscription account, or a fallback/Auto target (`seatKey`, `provider`, `model`, `credentialRef`, `weight`, health/quota facts).
   - **RoutingStrategy:** Pure ordering function `(poolId: string, seats: readonly Seat[]) => number[]` with demand-driven metadata flags (`byUse`, `byFree`, `exact`). Strategies never perform I/O, failover, or state mutation.
   - **CooldownStore:** Tracks rate-limit (`429`), overload/5xx, timeout, and exhausted-quota (`402`/quota) backoff windows per `seatKey` so unhealthy candidates are skipped before sending bytes.
   - **AffinityStore:** Tracks turn-internal (`withinTurn`, required for tool-result continuation and sealed reasoning) and cross-turn cache affinity using vendor-aware cache-cold windows (e.g., 5 min default, 1 h for Codex and DeepSeek KV cache, `cacheWorth >= 1024` tokens).
   - **Pre-First-Content Failover Gate:** Holds stream framing until the first real content part (text, renderable reasoning, tool-call data, or non-streamed result) arrives; before that lock point, retryable failures silently advance to the next ordered candidate while isolating per-attempt mutations via `onTry`.

4. **Transform & Wire Pipeline (`ProtocolTransform` + `FetchMiddleware`):**
   - **ProtocolTransform (owned by `model-runtime`):** Pure, deterministically ordered protocol normalization (`message`, `options`, `params`, `schema`, `replay`) plus wire fetch transforms (`vendorBodyTransform`, `reasoningParamFallback`, `sseKeepaliveFilter`, `responsesSseNormalizer`, `requestBodyLimitGuard`, optional `host.compressGzip`) and wire retries (`402`, `developerRole`, `streamOptions`, `chatBody`, `autoToolChoice`, `outputTokenBudget`).
   - **Dual-Policy Extension Channels:** Ordinary request middlewares run fail-open with `onRequest`, per-attempt `onTry` (mutates one candidate's payload without contaminating subsequent fallback attempts), and `filterCandidate` (skips an ineligible candidate without cooling it down). Privacy masking runs on a dedicated `PrivacyMasker` slot honoring explicit `fail-open` (`degraded`) vs `fail-closed` (hard block before egress) semantics.

5. **Orthogonal Auth & Transport (`AuthStrategy`, `RequestMeta`, `ModelRuntimeHost`):**
   - `AuthStrategy` applies headers/signing (`apply({ method, url, body, headers })`) and declares `needsBody?: boolean` so simple Bearer/header auth skips buffering while HMAC (`cherryai`) and AWS SigV4 (`bedrock`) receive the serialized body.
   - Per-request dynamic metadata (`route`, `longRunning`, `attemptIndex`, `traceContext`, `promptProgressSink`) flows via `RequestMeta` through layered `FetchMiddleware` (`host.fetch`), keeping transport bindings stateless and eliminating per-request closure cache busting as well as Desktop's 6 `undici` custom provider wrappers.

```ts
import type {
  EndpointDialect,
  EndpointType,
  Modality,
  ProviderReasoningFormat,
  ReasoningFormatType,
  ServiceTierRequestControl
} from '@cherrystudio/provider-registry'

export type WireDialect = Exclude<ReasoningFormatType, 'none'>

export interface ResolvedModelRoute {
  readonly providerId: string
  readonly modelId: string
  readonly wireModelId: string
  readonly endpointType: EndpointType
  readonly wireDialect: WireDialect
  readonly usesAnthropicMessages: boolean
  readonly adapterId: BuiltinAdapterId | (string & {})
  readonly baseURL: string
  readonly endpointPath: string
  readonly providerOptionsKey: string
  readonly replayRouteId: string
  readonly conversationHeader?: string
  readonly dialect: Required<EndpointDialect>
  readonly reasoningFormat?: ProviderReasoningFormat
  readonly serviceTierControl?: ServiceTierRequestControl
  readonly modalities: { readonly input: readonly Modality[]; readonly output: readonly Modality[] }
}

export interface RoutingStrategy {
  readonly id: string
  readonly order: (poolId: string, seats: readonly Seat[]) => number[]
  readonly exact?: boolean
  readonly byUse?: boolean
  readonly byFree?: boolean
}

export interface AuthStrategy {
  readonly needsBody?: boolean
  apply(input: {
    readonly method: string
    readonly url: string
    readonly body?: string
    readonly headers: Headers
  }): Promise<Headers>
}

export interface RequestMeta {
  readonly route: ResolvedModelRoute
  readonly longRunning?: boolean
  readonly attemptIndex: number
  readonly traceContext?: unknown
}
```

## Ownership and boundaries

```text
Layer 0: @cherrystudio/provider-registry
  └── SSOT enums (ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY, ...), presets, catalogs, dialect, reasoning wire

Layer 1: @cherrystudio/model-runtime (absorbs @cherrystudio/ai-sdk-provider; replaces @cherrystudio/ai-core runtime)
  ├── /types, /errors, /route    [Zero-SDK pure: no `ai`, no `@ai-sdk/*`, no Node/Electron/RN]
  │     └── resolveRoute(), gatewayChatRouting, usesAnthropicMessagesSdk, replayRouteId, wireDialect
  ├── /routing                   [Zero-SDK pure: Seat, RoutingStrategy, CooldownStore, AffinityStore, Failover]
  ├── /runtime                   [createModelRuntime(host), ProtocolTransform, wire fetch/retry, portable HTTP providers]
  └── /providers-cloud           [Optional lazy cloud pack: Bedrock, Google Vertex/Anthropic/MaaS, GitHub Copilot]

Layer 2: Host Adapter (src/main/ai/runtimeHost/ | Mobile RN Host)
  └── createDesktopModelRuntime(host):
        · AuthStrategy resolvers (ProviderService keys/Vault, OAuth Codex/GrokCLI/Copilot, AWS/GCP IAM, CherryCloud)
        · Host FetchMiddleware (Electron proxy/net.fetch, undici longRunning dispatcher, HTTP trace, zlib gzip, promptProgress)
        · Host-only transports (ComfyUI, LocalLLM, LocalEmbedding, Codex WebSocket, CherryCloud)
        · Host i18n error formatter & logger

Layer 3: App / Product Consumers (src/main/ai/*, apiGateway, piDurable, OpenClawService, DeepSeekHarness, VoiceSessionService)
  └── Consume ONLY `desktopModelRuntime.resolveRoute(...)` and modality execution APIs; zero routing logic or `@ai-sdk/*` imports
```

- **`@cherrystudio/provider-registry`** owns all canonical protocol/modality/capability/reasoning/service-tier enums and declarative provider/model metadata.
- **`@cherrystudio/model-runtime`** owns 100% of model routing, gateway per-model routing, URL/endpoint formatting, provider options & parameter transforms, protocol-compatibility middlewares, wire fetch/retry transforms, cooldown/affinity/failover execution, portable model listing, and all standard HTTP/cloud provider loaders (including former `@cherrystudio/ai-sdk-provider`).
- **`packages/aiCore`** is retired completely once active consumers migrate: its 1-line re-exports switch to `@cherrystudio/model-runtime`, the few remaining active pure helpers (`computeHeadTailExcerpt`, `ContextPrompts`, etc.) move to their owning `src/main/ai/` modules, and legacy AI SDK `createAgent` / `core/context/` code is removed alongside AI SDK Agent retirement.
- **`src/main/`** owns only host capabilities (credentials/Vault/OAuth/IAM, Electron/Node networking & `undici`, native `sharp`/`zlib`, SQLite persistence, local inference processes, ComfyUI, CherryCloud entitlement, privacy redaction detectors/audit, MCP/KB/tool execution, and UI/IPC orchestration).
- **`src/shared/` and `src/renderer/`** may import only `@cherrystudio/provider-registry` and zero-SDK subpaths of `@cherrystudio/model-runtime` (`/types`, `/errors`, `/route`, `/routing`).

## Invariants

- **Zero routing logic in `src/main/` (`no-main-routing`):** No non-persistence file under `src/main/` may import concrete `@ai-sdk/*` vendor packages or branch on `adapterFamily` / `endpointConfigs` / vendor URL patterns to pick protocols or endpoints. Every consumer (`AiService`, `PiDurable`, `ApiGateway`, `OpenClawService`, `DeepSeekHarness`, `imageGenerationJobHandler`, `tokens`) obtains protocol, URL, dialect, and options-key decisions exclusively from `resolveRoute()`.
- **Zero-SDK purity for shared/route subpaths (`zero-sdk-subpaths`):** Built artifacts and source files for `@cherrystudio/model-runtime/{types,errors,route,routing}` must have zero runtime imports of `ai`, `@ai-sdk/*`, Node built-ins, Electron, or React Native.
- **Single source of truth for types (`registry-type-ssot`):** `EndpointType`, `Modality`, `ModelCapability`, `EndpointDialect`, `ReasoningFormatType`, `ServiceTierSelection`, and `CanonicalParamKey` are imported from `@cherrystudio/provider-registry` (never re-declared); operation kinds and adapter IDs are inferred from canonical `const` maps.
- **Single source of truth for protocol predicates (`single-protocol-predicate`):** `usesAnthropicMessagesSdk`, `resolveGatewayChatRoute` (preserving case-insensitive `.toLowerCase()` matching and `Object.hasOwn`), and `resolveEndpointTokenDialect` exist in exactly one implementation under `@cherrystudio/model-runtime/route`.
- **Pre-first-content failover lock & attempt isolation (`pre-first-content-lock`):** Once a candidate emits any non-empty content part (text, renderable reasoning, tool call, or complete non-streamed response), the attempt is locked and never switches candidates on subsequent stream errors. Per-attempt mutations (`onTry`) and wire retries never mutate the shared request payload seen by later candidates.
- **Fail-closed privacy masker guarantee (`masker-fail-closed`):** When a host supplies a `PrivacyMasker` configured as `fail-closed`, any masking exception or timeout aborts execution before network transmission and prevents retries or candidate failover from bypassing redaction.
- **Stateless route/model execution (`no-closure-cache-bust`):** Per-request `fetch` metadata (`traceContext`, `longRunning`, `promptProgressSink`, `abortSignal`) is passed via `RequestMeta` / `FetchMiddleware`, never by instantiating new `fetch` closures into provider cache keys.
- **Single dependency version catalog (`catalog-version-lock`):** All `@ai-sdk/*`, `ai`, and `zod` versions across root `package.json` and `packages/model-runtime/package.json` resolve from a single pnpm `catalog:` definition so patches (such as `@ai-sdk/anthropic`) apply uniformly.

## Lifecycle, failure, and recovery

| Event | Required result |
| --- | --- |
| Request arrives for a single provider+model (Chat, Pi, Gateway, or Mobile) | `resolveRoute(provider, model, intent)` computes `ResolvedModelRoute` purely; `ModelRuntime` runs `ProtocolTransform`, resolves `AuthStrategy` via `host.resolveAuth`, invokes the protocol executor over layered `FetchMiddleware`, and streams normalized events. |
| Candidate returns `429` / `5xx` / timeout / `402` before first content part | `PreFirstByteFailover` marks the candidate in `CooldownStore` (honoring `Retry-After` / `Retry-After-Ms` or classified backoff ladder), leaves caller stream clean, and tries the next strategy-ordered candidate with a fresh `onTry` payload and independent `AuthStrategy`. |
| Candidate fails after first content part is forwarded | Attempt is already locked; error propagates directly to the caller with partial content intact and zero cross-candidate replay or duplicate billing. |
| Mid-turn tool continuation arrives while primary candidate is cooling down | `AffinityStore` (`withinTurn: true`) checks whether the target route requires bound provider state (`replayRouteId`); if bound and unavailable, surfaces `ToolContinuationRouteError` rather than silently corrupting tool/reasoning state on an incompatible route. |
| Long-running image generation (`dashscope`, `modelscope`, `ppio`, `tokenhub`, `ollama`, `dmxapi`) | `model-runtime` tags `RequestMeta.longRunning = true`; Desktop `host.fetch` routes to its `undici` long-timeout `Agent` dispatcher automatically, covering both background job queues and direct `generateImage` calls uniformly. |
| Desktop `PrivacyMasker` fails during `transformParams` / egress | In `fail-open` mode, marks audit `degraded` and proceeds per policy; in `fail-closed` mode, throws `RedactionBlockedError` immediately and halts both wire retries and candidate failover. |
| Billed one-shot call (image/video/speech) fails with network error | Retry policy checks `isUnexecuted(error)` (`ECONNREFUSED`, `ENOTFOUND`, `EAI_AGAIN`) before automatic retry so executed upstream calls are never double-billed; mid-flight errors surface cleanly. |
| Consumer calls `resolveRoute()` for an external agent (`OpenClaw`, `DeepSeekHarness`, `PiDurable`) | Receives normalized `baseURL`, `endpointType`, `wireDialect`, and `wireModelId` directly without touching `provider.type`, legacy `apiHost`, or hand-rolled URL formatting. |

## Falsifiable assumptions and revisit conditions

- **Assumption 1:** Keeping `@ai-sdk/*` behind an internal `ProtocolAdapter` seam inside `model-runtime` while exposing clean `ResolvedModelRoute` + `ProtocolTransform` + `ModelRuntime` contracts externally delivers 100% of the routing/boundary decoupling immediately without the regression risk of a big-bang rewrite of all wire parsers. *Revisit if* upstream `@ai-sdk/*` breaking changes or patch maintenance cost exceeds maintaining native `Protocol` implementations for the 4 core protocols (`openai-chat-completions`, `openai-responses`, `anthropic-messages`, `google-generate-content`), at which point those 4 protocols can be swapped in behind the same seam with zero caller changes.
- **Assumption 2:** Splitting heavy enterprise cloud SDKs (`bedrock`, `google-vertex`, `github-copilot`) into `@cherrystudio/model-runtime/providers-cloud` while keeping their declarative routing metadata in `/route` keeps React Native / Hermes bundles clean and Node-free. *Revisit if* Mobile requires direct Bedrock SigV4 or Vertex IAM execution on-device.
- **Assumption 3:** Retiring `packages/aiCore` completely and moving the few surviving non-Agent helpers (`computeHeadTailExcerpt`, `ContextPrompts`) into `src/main/ai/` causes no downstream breakage because no external package consumes `@cherrystudio/ai-core`. *Revisit if* a future cross-platform client requires a shared standalone context-compaction library.
- **Assumption 4:** Enforcing `src/main/` import bans (`@ai-sdk/*`) and subpath boundary checks in `pnpm lint` + `check:boundaries` prevents routing drift more reliably than the static file-list ledger `migration-manifest.json`. *Revisit if* new routing helpers appear outside `src/main/ai/` without importing `@ai-sdk/*`, in which case lint rules should also guard direct `adapterFamily` reads outside `ProviderService` / `ProviderRegistryService`.

## Alternatives considered

- **Incremental band-aid patching on the current `migration-manifest.json` model:** Rejected because `main` still owns the 812-line `config.ts` dispatcher, 13 cloud extensions, 22 interleaved middlewares, and 5 independent routers; syncing 35 manifest errors alone leaves Mobile unable to reuse routing and guarantees drift resumes on the next feature PR.
- **Big-bang replacement of all `@ai-sdk/*` packages with custom wire parsers (full `@opencode/ai` clone) in one effort:** Rejected for the initial migration because Cherry Studio carries extensive vendor quirks, aimock regressions, and multimodal adapters across 30+ providers; defining the clean `Protocol` / `ModelRuntime` boundary first lets native protocol implementations replace `@ai-sdk/*` incrementally without stalling delivery.
- **Adopting `Effect.ts` as `@cherrystudio/model-runtime`'s runtime foundation (like `@opencode/ai`):** Rejected because Cherry Studio's Desktop, Renderer, and Mobile codebases are plain TypeScript (`Promise`, `AsyncIterable`, `AbortSignal`, Zod); introducing `Effect` would create a heavy foreign paradigm and bundle overhead across every caller.
- **Routing all in-process Desktop/Mobile traffic through a local HTTP loopback gateway (full Magpie model):** Rejected for in-process callers because Desktop Chat, Pi Durable, and Mobile RN avoid local socket/port management and HTTP re-serialization by calling `ModelRuntime` directly in-process; `ApiGatewayService` remains a thin HTTP codec shell solely for external CLI/LAN agents.
- **Keeping `@cherrystudio/ai-core` as a dedicated context-engine package:** Rejected because the AI SDK Agent layer is being retired; keeping an entire workspace package for a handful of remaining legacy utilities adds dependency and build overhead with no cross-platform consumer.

## Proposal

Deliver the architecture across four stacked implementation layers above this Spec PR using `gh-stack`:

1. **Layer 1 — Zero-SDK Route SSOT, Type Reuse, and Dependency Unification (`AC1`, `AC2`, `AC3`):**
   - Create `@cherrystudio/model-runtime/route` with zero `ai`/`@ai-sdk/*` dependencies, reusing `EndpointType`, `Modality`, `EndpointDialect`, `ReasoningFormatType`, `ServiceTierRequestControl` from `@cherrystudio/provider-registry` and deriving `BuiltinAdapterId` from a declarative adapter metadata table covering all core, custom, and cloud adapters.
   - Consolidate `resolveRoute()`, `gatewayChatRouting` (restoring `.toLowerCase()` and `Object.hasOwn`, turning `src/shared/data/presets/gatewayChatRouting.ts` into a pure re-export), `usesAnthropicMessagesSdk` (including `dmxapi` and `newapi`), and `resolveEndpointTokenDialect` into `@cherrystudio/model-runtime/route`.
   - Align `@ai-sdk/*`, `ai`, and `zod` versions via pnpm `catalog:`; fold `@cherrystudio/ai-sdk-provider` into `@cherrystudio/model-runtime`; sink remaining wire/retry modules drifted in `src/main/ai/` (`dashscopeResponsesCallIds`, `conversationHeader`, `deepseekOutputBudget`, `openRouterReasoning`, `lmstudio/protocol`, `flattenTextContent`, `reasoningParamFallback`, `responsesSseNormalizer`, `sseKeepaliveFilter`, `requestBodyLimitGuard`, `chatAutoToolChoiceRetry`, `chatBodyRetry`, `messageCapabilities` updates).
2. **Layer 2 — Routing Plane, `ProtocolTransform`, and `createModelRuntime(host)` (`AC4`, `AC5`, `AC6`):**
   - Add `@cherrystudio/model-runtime/routing` implementing `Seat`, `RoutingStrategy`, `CooldownStore`, cache-aware `AffinityStore`, and `PreFirstByteFailover` with per-attempt `onTry` isolation and `filterCandidate`.
   - Implement `ProtocolTransform` (absorbing all 22 wire/protocol middlewares in deterministic internal order), dedicated `PrivacyMasker` slot (`fail-open` / `fail-closed`), `AuthStrategy`, layered `FetchMiddleware` + `RequestMeta` (`longRunning`, `traceContext`, `attemptIndex`), and `createModelRuntime(host)`.
   - Move the 13 portable/cloud provider extensions into `@cherrystudio/model-runtime/runtime` and `@cherrystudio/model-runtime/providers-cloud`, removing the stateless cache-busting closure pattern and enabling `host.fetch` (`RequestMeta.longRunning`) + `host.formatError` to replace all Desktop custom provider wrappers.
3. **Layer 3 — Desktop Host Convergence & Elimination of Main Routing (`AC7`, `AC8`):**
   - Replace `src/main/ai/provider/config.ts`, `endpoint.ts`, `factory.ts`, `sdkConfig.ts`, 22 wire feature wrappers, 8 wire retry wrappers, and 20+ custom provider adapter shells with a thin `createDesktopModelRuntime()` host adapter (~150 lines) plus the 6 true Desktop-only extensions (`comfyui`, `local-llm`, `local-embedding`, `codex`, `grok-cli`, `cherry-cloud`).
   - Switch `AiService`, `PiDurable` (`gatewayModelBinding.ts`), `ApiGatewayService` (`routedGateway.ts`), `OpenClawService`, `DeepSeekHarness`, `tokens/dialect.ts`, and `imageGenerationJobHandler.ts` onto `desktopModelRuntime.resolveRoute()` and the unified `RoutingPlan` / `ModelRuntime` APIs.
4. **Layer 4 — Retire `packages/aiCore`, Enforce Architectural Guardrails, and Transition Spec (`AC9`, `AC10`):**
   - Redirect remaining `@cherrystudio/ai-core` imports (`voice/localAdapters`, `billingHook`, `AiService`, etc.) to `@cherrystudio/model-runtime`, relocate surviving pure helpers (`computeHeadTailExcerpt`, `ContextPrompts`) into `src/main/ai/`, and delete `packages/aiCore/` and `packages/ai-sdk-provider/`.
   - Replace `migration-manifest.json` with enforced `check:boundaries` (portability + zero-SDK subpath isolation) and Oxlint import rules forbidding direct `@ai-sdk/*` vendor imports in `src/main/`, run full affected validation, and transition this Spec to `implemented/`.

## Compatibility and migration

- **Zero SQLite or preference schema changes:** Persisted provider/model rows, `endpointConfigs`, `defaultChatEndpoint`, `UniqueModelId`, and message replay metadata remain 100% backward-compatible.
- **No external API breaks:** Existing renderer IPC contracts, DataApi endpoints, and Unified Gateway HTTP protocols (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`, `/v1beta/models/...`) retain identical wire behavior; fixing `usesAnthropicMessagesSdk` (`dmxapi`/`newapi`), `gatewayChatRouting` (case-insensitivity), and `undici` long-timeout routing restores intended behavior.
- **Coexistence during stacked rollout:** Layers 1–2 keep legacy `src/main/ai/provider/config.ts` and `@cherrystudio/ai-core` shims working until Layer 3 switches all callers and Layer 4 deletes the retired packages, ensuring every intermediate PR builds and passes tests independently.

## Acceptance criteria

- AC1 — `@cherrystudio/model-runtime/route` resolves `ResolvedModelRoute` (including `EndpointType`, `WireDialect`, `usesAnthropicMessages`, `adapterId`, `baseURL`, `wireModelId`, `providerOptionsKey`, `replayRouteId`, and `dialect`) for all built-in core, custom, and cloud providers without Desktop `appProviderIds`, reusing `@cherrystudio/provider-registry` enums with zero duplicated protocol/modality unions (verification: unit)
- AC2 — `@cherrystudio/model-runtime/{types,errors,route,routing}` source and built bundles pass `check:boundaries` with zero Node/Electron/RN violations and zero `ai` or `@ai-sdk/*` runtime imports (verification: unit)
- AC3 — `gatewayChatRouting` (case-insensitive matching + `Object.hasOwn`) and `usesAnthropicMessagesSdk` (covering `anthropic`, `azure-anthropic`, `google-vertex-anthropic`, `aihubmix`, `dmxapi`, `cherryin`, and `newapi`) have a single implementation in `@cherrystudio/model-runtime/route`, and pnpm `catalog:` aligns all `@ai-sdk/*`, `ai`, and `zod` versions across root and `model-runtime` (verification: unit)
- AC4 — `@cherrystudio/model-runtime/routing` executes `RoutingPlan` with pure `RoutingStrategy` ordering, `CooldownStore` backoff on `429`/`5xx`/`402`/timeout, cache-aware `AffinityStore` (`withinTurn` + vendor TTLs), `PreFirstByteFailover` locking on first content part, and isolated per-attempt `onTry` / `filterCandidate` hooks (verification: unit)
- AC5 — `createModelRuntime(host)` executes `ProtocolTransform` (ordered protocol middlewares, wire fetch transforms, and wire retries), `AuthStrategy` (`needsBody` respected), dedicated `PrivacyMasker` (`fail-open` degraded vs `fail-closed` hard block before retry/failover), and layered `FetchMiddleware` with `RequestMeta` (`longRunning` routing to Desktop `undici` dispatcher for both image jobs and direct `generateImage`) without per-request closure cache busting (verification: unit)
- AC6 — All 13 portable/cloud provider extensions (`perplexity`, `mistral`, `open-responses`, `huggingface`, `cerebras`, `groq`, `togetherai`, `doubao`, `voyage`, `bedrock`, `google-vertex*`, `github-copilot`) and former `@cherrystudio/ai-sdk-provider` (`cherryin`, rerank) live in `@cherrystudio/model-runtime` (`runtime` / `providers-cloud`) and pass provider/aimock regression tests (verification: unit)
- AC7 — `src/main/ai/provider/config.ts`, `endpoint.ts`, `factory.ts`, `sdkConfig.ts`, the 22 wire feature wrappers, the 8 wire retry wrappers, and the 6 custom provider `undici`/i18n wrappers are removed and replaced by `createDesktopModelRuntime()`, keeping only host auth/transport and the 6 Desktop-only extensions (`comfyui`, `local-llm`, `local-embedding`, `codex`, `grok-cli`, `cherry-cloud`) in `src/main/` (verification: unit)
- AC8 — `AiService`, `PiDurable` (`gatewayModelBinding.ts`), `ApiGatewayService` (`routedGateway.ts`), `OpenClawService`, `DeepSeekHarness`, `tokens/dialect.ts`, and `imageGenerationJobHandler.ts` consume `resolveRoute()` and `ModelRuntime` with zero hand-rolled provider/endpoint routing branches, preserving Chat, Pi Durable, Gateway, Cloud Auto, and Codex WebSocket end-to-end behavior (verification: unit)
- AC9 — `packages/aiCore/` and `packages/ai-sdk-provider/` are deleted from the workspace with zero remaining `@cherrystudio/ai-core` or `@cherrystudio/ai-sdk-provider` imports across `src/` and `packages/` (verification: unit)
- AC10 — Oxlint and `check:boundaries` enforce the `src/main/` ban on direct `@ai-sdk/*` vendor imports and zero-SDK subpath purity in CI, replacing `migration-manifest.json`, and repository documentation (`docs/dev/references/ai/`, `packages/model-runtime/README.md`) is updated and passes `pnpm docs:check` (verification: docs gate)

## Risks

- **Subtle ordering regressions when consolidating 22 wire middlewares into `ProtocolTransform`:** Existing middleware interactions (such as `contextBuild` -> `privacyRedaction` -> `anthropicCache` -> `bedrockAnthropicCache`/`gatewayAnthropicCache` -> `flattenTextContent` -> `toolSchemaCompatibility`) are order-sensitive. Mitigation: define explicit `preWire` / `wire` / `postWire` slots and run the full existing aimock boundary and replay regression suites before removing the old wrappers.
- **React Native / Hermes bundling regressions when moving cloud SDKs into `model-runtime`:** Enterprise SDKs (`@ai-sdk/amazon-bedrock`, `@ai-sdk/google-vertex/edge`) may pull Node-adjacent transitive imports. Mitigation: isolate them under `@cherrystudio/model-runtime/providers-cloud` and keep `check:boundaries` strict on all portable subpaths.
- **Interrupting active `dev` work during multi-layer migration:** Deleting `packages/aiCore` or `config.ts` prematurely would cause heavy merge churn. Mitigation: land Layers 1–2 additively first, switch callers in Layer 3, and delete retired packages only in Layer 4 after all tests and typechecks pass.
- **Over-aggressive cooldown masking transient single-request errors:** Incorrectly cooling down a candidate on `400` client validation errors or user aborts would starve valid models. Mitigation: classify only `429`, `5xx`, transport timeout, and confirmed `402`/quota exhaustion into `CooldownStore`; never cool down on `400`/`401`/`403` client errors, `AbortError`, or `filterCandidate` skips.
