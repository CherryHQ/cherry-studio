# Agent Note: Unified Model Runtime Architecture and Routing Ownership

Status: implemented

English | [中文](2026-12-31-model-runtime-architecture.zh.md)

## Problem

`@cherrystudio/model-runtime` was originally extracted bottom-up by moving individual helper modules out of `src/main/ai/` without establishing a single top-down routing and execution boundary. Four structural defects had accumulated across Desktop (`main`), `src/shared/`, `packages/aiCore/`, `packages/ai-sdk-provider/`, and `packages/model-runtime/`:

1. **Model routing and request assembly lived in `src/main/`:** `src/main/ai/provider/config.ts` (812 lines) held 30+ `matchesPreset` builders, Azure/Vertex/image routing, vendor body transforms, SSE filters, reasoning fallbacks, and body-limit guards. Meanwhile, `packages/model-runtime/src/wire/endpoint.ts` defaulted `resolveAiSdkProviderId` to 9 `coreExtensions` IDs, omitting its own 15 custom extensions and 13 cloud extensions.
2. **Duplicate routing and silent drift across callers:** Separate routing logic across `OpenClawService`, `deepSeekHarness`, `piDurable`, `tokens/dialect.ts`, and `buildAgentParams.ts` led to active drift:
   - `usesAnthropicMessagesSdk` diverged into three copies, with `packages/model-runtime` missing `dmxapi` and `newapi`.
   - `packages/model-runtime/src/wire/gatewayChatRouting.ts` drifted from `src/shared/data/presets/gatewayChatRouting.ts`, dropping `.toLowerCase()` normalization and `Object.hasOwn` guards.
   - `src/main/ai/provider/extensions.ts` bypassed Desktop `undici` long-timeout wrappers for six custom providers.
   - `check:migration` (`migration-manifest.json`) broke with 35 drift errors, and 6 `@ai-sdk/*` versions lagged behind root `package.json`.
3. **Fragmented middleware, failover, and broken instance caching:** Twenty-two protocol-compatibility feature wrappers were interleaved with Desktop app features in `src/main/ai/runtime/aiSdk/params/features/`, multi-candidate failover loops were duplicated across `AiService`, `PiDurable`, and `ApiGateway`, and wrapping fresh per-request `fetch` closures into `providerSettings` busted `ProviderExtension`'s LRU cache on every call.
4. **Redundant workspace packages:** `packages/aiCore/` was >90% single-line re-exports to `@cherrystudio/model-runtime` plus legacy `createAgent` and `core/context/` utilities, while `packages/ai-sdk-provider/` held 4 provider files separated from the rest of the custom providers.

This decision preserves [provider state replay](2026-11-25-provider-state-replay.md) (fixing its missing `dmxapi`/`newapi` Anthropic SDK classification under a single source of truth), preserves [unified voice execution](2026-10-18-unified-voice-execution.md) (redirecting voice adapters off the retired `@cherrystudio/ai-core`), preserves [Codex cache affinity](../bug-fix/2026-12-22-codex-cache-affinity.md) as a Desktop host transport extension, and converges [Cloud Auto model policy](../feature/2026-12-16-cloud-auto-model-policy.md) (pre-first-content failover primitives) and [local privacy redaction](../feature/2026-12-23-privacy-redaction.md) (dedicated fail-open/fail-closed masker slot) onto `@cherrystudio/model-runtime` without altering their product contracts or storage ownership.

## Current behavior and evidence

| Area | Shipped behavior | Authoritative owner |
| --- | --- | --- |
| Zero-SDK route resolution | `resolveRoute()`, `BUILTIN_ADAPTER_META`, `usesAnthropicMessagesSdk`, `resolveGatewayChatRoute`, and `resolveEndpointTokenDialect` run without `ai`, `@ai-sdk/*`, Node, or RN imports. | `packages/model-runtime/src/route/` |
| Zero-SDK routing & failover plane | `Seat`, `RoutingStrategy`, `CooldownStore`, cache-aware `AffinityStore`, `executeStreamWithFailover`, `executeValueWithFailover`, `executeCandidateSequence`, and `executeBufferedStreamSequence`. | `packages/model-runtime/src/routing/` |
| Unified runtime & portable wire pipeline | `createModelRuntime(host)`, `createRouteFetchPool`, `buildWireFetchPipeline`, `wrapWireFetchPipeline`, `resolvePortableProviderConfig`, `createPortablePreContextWireFeatures`, `createPortablePostRedactionWireFeatures`, `PrivacyMasker`, and `createChatBodyRetryController`. | `packages/model-runtime/src/runtime/` & `src/retry/` |
| Cloud & custom provider extensions | All 14 portable/cloud extensions (including former `@cherrystudio/ai-sdk-provider` CherryIN + rerank) live in `@cherrystudio/model-runtime/{runtime,providers-cloud}`. | `packages/model-runtime/src/providers*` & `src/runtime/extensions/` |
| Desktop host adapter | `createDesktopModelRuntime()` supplies Electron `customFetch`, unified `undici` long-running fetch (`desktopLongRunningFetch`), Desktop OAuth/IAM/local-binary/ComfyUI/LMStudio builders (`src/main/ai/provider/config.ts`), and Desktop-only business features (`contextBuild`, `privacyRedaction`, `cherryInImageCompression`, `toolSchemaCompatibility`, `openaiVideo`, `simulateStreaming`, `steerYield`, `inLoopCompaction`). | `src/main/ai/runtimeHost/` & `src/main/ai/provider/config.ts` |
| Retired packages & boundaries | `packages/aiCore/` and `packages/ai-sdk-provider/` are deleted; `check:boundaries` verifies zero Node/RN/SDK leakage and Oxlint rule `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` blocks direct `@ai-sdk/*` vendor imports in `src/main/`. | `packages/model-runtime/scripts/check-boundaries.mjs` & `scripts/lint/import-boundaries.mjs` |

## Bounded context and domain model

The shipped architecture combines **stateless, orthogonal `Model / Protocol / Endpoint / Auth` separation** with a **zero-SDK `Seat / Strategy / Cooldown / Cache-Aware Affinity / Dual-Policy Middleware` routing plane**, while reusing canonical domain types from `@cherrystudio/provider-registry`:

1. **Zero-Drift Type Reuse (SSOT from `@cherrystudio/provider-registry`):**
   - Wire protocol vocabulary reuses `ENDPOINT_TYPE` / `EndpointType` from `@cherrystudio/provider-registry` directly.
   - Modalities, capabilities, dialects, reasoning controls, and service tiers reuse `MODALITY` / `Modality`, `MODEL_CAPABILITY` / `ModelCapability`, `EndpointDialect`, `ProviderReasoningFormat`, `ReasoningFormatType`, and `ServiceTierRequestControl` from `@cherrystudio/provider-registry`.
   - Adapter IDs (`BuiltinAdapterId`) are derived via TypeScript inference (`keyof typeof BUILTIN_ADAPTER_META`) rather than hand-maintained parallel unions.
   - `WireDialect` derives directly from `Exclude<ReasoningFormatType, 'none'>` via `resolveEndpointWireDialect()`.

2. **Immutable Plain-Data Route (`ResolvedModelRoute`):**
   - Pure value returned by `resolveRoute(provider, model, intent)` in `@cherrystudio/model-runtime/route`, carrying `providerId`, `modelId`, `wireModelId`, `endpointType`, `wireDialect`, `usesAnthropicMessages`, `adapterId`, `baseURL`, `endpointPath`, `providerOptionsKey`, `replayRouteId`, `conversationHeader`, `dialect`, `reasoningFormat`, `serviceTierControl`, and `modalities`.

3. **Routing Plane (`RoutingPlan`, `Seat`, `RoutingStrategy`, `CooldownStore`, `AffinityStore`, Failover):**
   - Pure strategies (`orderStrategy`, `smartStrategy`, `usageStrategy`, `createRotateStrategy`) return ordered indices without I/O or mutation.
   - `CooldownStore` tracks `429`, `5xx`, timeout, and `402`/quota backoff windows per `seatKey`.
   - `AffinityStore` tracks turn-internal (`withinTurn`) and cross-turn cache affinity with vendor-aware cold windows (5 min default; 1 h for Codex and DeepSeek KV cache).
   - Pre-first-content failover primitives (`executeStreamWithFailover`, `executeValueWithFailover`, `executeCandidateSequence`, `executeBufferedStreamSequence`) buffer stream framing until the first real content part arrives, silently switching candidates on pre-content errors while locking once content flows.

4. **Transform & Wire Pipeline (`wireFeatures`, `ProtocolTransform`, `FetchMiddleware`, `RouteFetchPool`):**
   - All 21 portable wire features (`gatewayUsageNormalize`, `deepseekDsmlParser`, `deepseekResponsesReasoningReplay`, `grokReasoningReplay`, `conversationStateReplay`, `reasoningExtraction`, `deepseekResponsesToolOrder`, `anthropicCache`, `bedrockAnthropicCache`, `gatewayAnthropicCache`, `anthropicHeaders`, `flattenTextContent`, `anthropicThinkingBinding`, `openrouterReasoning`, `noThink`, `qwenThinking`, `qwenEnableThinking`, `stripReasoningReplay`, `providerWebSearch`, `providerUrlContext`, `qwenAnthropicWebTools`) live in `@cherrystudio/model-runtime/runtime` and compose deterministically around Desktop business features.
   - `PrivacyMasker` runs in a dedicated middleware slot honoring explicit `fail-open` (`degraded`) vs `fail-closed` (`PrivacyMaskerBlockedError`, aborting before egress and preventing retry/failover bypass).
   - `createRouteFetchPool` assigns a stable `FetchFunction` per route key (preserving `ProviderExtension`'s LRU cache) and dispatches per-call wire fetch pipelines via a stripped ephemeral `x-cherry-rt-ctx` header.

5. **Orthogonal Auth & Transport (`AuthStrategy`, `RequestMeta`, `UnifiedModelRuntimeHost`):**
   - `AuthStrategy` applies headers/signing with `needsBody?: boolean` so simple Bearer/header auth skips body buffering while signing auth receives the serialized body.
   - Per-request metadata (`route`, `longRunning`, `attemptIndex`, `traceContext`) flows via `RequestMeta` into `host.fetch`, letting Desktop route `longRunning: true` calls through its unified `undici` dispatcher (`desktopLongRunningFetch`) without duplicating provider transport wrappers.

## Ownership and boundaries

```text
Layer 0: @cherrystudio/provider-registry
  └── SSOT enums (ENDPOINT_TYPE, MODALITY, MODEL_CAPABILITY, ...), presets, catalogs, dialect, reasoning wire

Layer 1: @cherrystudio/model-runtime (absorbs @cherrystudio/ai-sdk-provider; replaces @cherrystudio/ai-core)
  ├── /types, /errors, /route    [Zero-SDK pure: no `ai`, no `@ai-sdk/*`, no Node/Electron/RN]
  │     └── resolveRoute(), gatewayChatRouting, usesAnthropicMessagesSdk, replayRouteId, wireDialect
  ├── /routing                   [Zero-SDK pure: Seat, RoutingStrategy, CooldownStore, AffinityStore, Failover]
  ├── /runtime                   [createModelRuntime(host), wireFeatures, providerConfig, fetchPipeline, portable providers]
  └── /providers-cloud           [Optional lazy cloud pack: Bedrock, Google Vertex/Anthropic/MaaS, GitHub Copilot]

Layer 2: Desktop Host Adapter (src/main/ai/runtimeHost/ & Desktop builders in src/main/ai/provider/config.ts)
  └── createDesktopModelRuntime():
        · Auth resolvers (ProviderService keys/Vault, OAuth Codex/GrokCLI/Copilot, AWS/GCP IAM, CherryCloud)
        · Host fetch (Electron customFetch, undici desktopLongRunningFetch, HTTP trace, zlib gzip, promptProgress)
        · Desktop-only extensions (ComfyUI, LocalLLM, LocalEmbedding, Codex WebSocket, GrokCLI, CherryCloud, CherryAI, LMStudio Anthropic)
        · Host i18n error formatter & logger

Layer 3: App / Product Consumers (AiService, PiDurable, ApiGateway, DeepSeekHarness, imageGenerationJobHandler, tokens)
  └── Consume `@cherrystudio/model-runtime/{route,routing,runtime}` and Desktop host wrappers; zero direct `@ai-sdk/*` vendor imports in `src/main/`
```

- **`@cherrystudio/provider-registry`** owns canonical protocol/modality/capability/reasoning/service-tier enums and declarative catalogs.
- **`@cherrystudio/model-runtime`** owns model routing, gateway chat routing, URL/endpoint formatting, portable provider configuration, 21 portable wire features, wire fetch/retry pipelines, routing failover primitives, portable model listing, and all standard HTTP/cloud provider extensions (including former `@cherrystudio/ai-sdk-provider`).
- **`src/main/`** owns only host capabilities (Vault/OAuth/IAM credentials, Electron/Node networking & `undici`, `sharp`/`zlib`, SQLite persistence, local inference processes, ComfyUI, CherryCloud entitlement, privacy redaction detectors/audit, MCP/KB/tool execution, and Desktop business features).
- **`src/shared/` and `src/renderer/`** import only `@cherrystudio/provider-registry` and zero-SDK subpaths of `@cherrystudio/model-runtime` (`/types`, `/errors`, `/route`, `/routing`).

## Invariants

- **No direct vendor SDK imports in `src/main/` (`no-main-vendor-sdk`):** `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` in `scripts/lint/import-boundaries.mjs` forbids direct `@ai-sdk/*` vendor imports in `src/main/` production code (`@ai-sdk/provider`, `@ai-sdk/provider-utils`, and `@ai-sdk/devtools` remain allowed).
- **Zero-SDK purity for shared/route subpaths (`zero-sdk-subpaths`):** `packages/model-runtime/scripts/check-boundaries.mjs` verifies zero Node/Electron/RN imports across portable subpaths and zero `ai` or `@ai-sdk/*` runtime imports across `/types`, `/errors`, `/route`, and `/routing` source and built bundles.
- **Single source of truth for types (`registry-type-ssot`):** `EndpointType`, `Modality`, `ModelCapability`, `EndpointDialect`, `ReasoningFormatType`, and `ServiceTierRequestControl` are imported directly from `@cherrystudio/provider-registry`; `BuiltinAdapterId` is inferred from `BUILTIN_ADAPTER_META`.
- **Single source of truth for protocol predicates (`single-protocol-predicate`):** `usesAnthropicMessagesSdk`, `resolveGatewayChatRoute` (preserving case-insensitive matching and `Object.hasOwn`), and `resolveEndpointTokenDialect` have a single implementation in `@cherrystudio/model-runtime/route`.
- **Pre-first-content failover lock & attempt isolation (`pre-first-content-lock`):** Failover switches candidates only before the first real content part; once locked, errors propagate directly without cross-candidate replay or duplicate billing.
- **Fail-closed privacy masker guarantee (`masker-fail-closed`):** In `fail-closed` mode, masking errors throw `PrivacyMaskerBlockedError` before egress and prevent retry/failover bypass.
- **Stateless route fetch pooling (`no-closure-cache-bust`):** `createRouteFetchPool` keeps `FetchFunction` identity stable per route key while routing per-call fetch pipelines through a stripped `x-cherry-rt-ctx` header.
- **Single dependency version catalog (`catalog-version-lock`):** Root `package.json` and `packages/model-runtime/package.json` share `@ai-sdk/*`, `ai`, and `zod` versions through pnpm `catalog:` in `pnpm-workspace.yaml`.

## Lifecycle, failure, and recovery

| Event | Observed behavior |
| --- | --- |
| Single provider+model request (Chat, Pi, Gateway, Image Job, or Mobile) | `resolveRoute()` computes `ResolvedModelRoute` purely; portable config & wire fetch pipeline execute via `resolvePortableProviderConfig()` / `wrapWireFetchPipeline()` or `createModelRuntime(host)`. |
| Candidate returns `429` / `5xx` / timeout / `402` before first content part | Failover marks cooldown in `CooldownStore` (honoring `Retry-After` / `Retry-After-Ms`), discards buffered pre-content frames, and advances to the next candidate cleanly (`executeStreamWithFailover`, `executeCandidateSequence`, `executeBufferedStreamSequence`). |
| Candidate fails after first content part is forwarded | Attempt is locked; error propagates directly to caller with partial output intact and zero cross-candidate replay. |
| Long-running image/Ollama request | `RequestMeta.longRunning = true` routes through Desktop `desktopLongRunningFetch` (`undici` long-timeout `Agent`), eliminating 5 duplicated per-provider `undici` agents. |
| `PrivacyMasker` fails during `transformParams` | `fail-open` records degraded state and proceeds; `fail-closed` throws `PrivacyMaskerBlockedError` immediately and blocks retries and failover. |
| Non-tool `generateText` request with oversized vision image under provider `hardBodyLimit` (e.g., Radeon 5 MiB) | `runPortableSingleStepText` invokes `host.transformMessages` (`fitModelMessagesToHardBodyLimit`) after `routeToolResultMedia`, keeping single-step vision payloads within upstream hard caps. |
| OpenAI Responses provider returns `store: false` in SSE lifecycle events | `createConversationStateReplayFeature({ runWithResponsesStoreObserver })` observes `response.store` via `AsyncLocalStorage` so Turn 2 replays inline assistant messages instead of stale `item_reference` IDs. |

## Falsifiable assumptions and revisit conditions

- **Assumption 1:** Keeping `@ai-sdk/*` behind `@cherrystudio/model-runtime`'s internal provider/executor seam delivers routing and boundary decoupling without the regression risk of rewriting all wire parsers at once. *Revisit if* upstream `@ai-sdk/*` maintenance cost exceeds native protocol implementations for the 4 core chat protocols.
- **Assumption 2:** Isolating heavy cloud SDKs (`bedrock`, `google-vertex`, `github-copilot`) in `@cherrystudio/model-runtime/providers-cloud` keeps React Native / Hermes bundles clean and Node-free while keeping their routing metadata in `/route`. *Revisit if* Mobile requires on-device Bedrock SigV4 or Vertex IAM execution.
- **Assumption 3:** Retiring `packages/aiCore` and relocating surviving helpers (`createAgent`, `src/main/ai/context/`) into `src/main/ai/` causes no downstream breakage because no external package consumes `@cherrystudio/ai-core`. *Revisit if* another platform requires a standalone shared context-compaction library.
- **Assumption 4:** Oxlint `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` + `check:boundaries` prevent routing drift more reliably than `migration-manifest.json`. *Revisit if* new routing branches appear in `src/main/` without importing `@ai-sdk/*`, in which case add lint guards on direct `adapterFamily` reads outside `ProviderService` / `ProviderRegistryService`.

## Alternatives considered

- **Patching `migration-manifest.json` incrementally:** Rejected because Desktop `main` retained the 812-line `config.ts`, 13 cloud extensions, 22 interleaved wire features, and duplicate failover loops, preventing Mobile reuse and guaranteeing ongoing drift.
- **Big-bang replacement of all `@ai-sdk/*` packages with custom parsers:** Rejected for this migration to preserve Cherry Studio's extensive aimock and vendor-quirk coverage while establishing the clean runtime boundary first.
- **Adopting `Effect.ts` as runtime foundation:** Rejected because Desktop, Renderer, and Mobile use plain TypeScript (`Promise`, `AsyncIterable`, `AbortSignal`, Zod).
- **Routing all in-process calls through a local HTTP loopback gateway:** Rejected for in-process callers to avoid local port management and redundant HTTP serialization; `ApiGatewayService` remains a thin HTTP codec shell for external CLI/LAN agents.
- **Keeping `@cherrystudio/ai-core` as a context-engine package:** Rejected because AI SDK Agent is being retired and no cross-platform consumer needs it as a separate workspace package.

## Decision

1. **Zero-SDK Route & Routing Planes (`@cherrystudio/model-runtime/{route,routing}`):**
   - Added `@cherrystudio/model-runtime/route` (`adapterCatalog.ts`, `resolveRoute.ts`, `gatewayChatRouting.ts`, `wireDialect.ts`) reusing `@cherrystudio/provider-registry` enums with zero `ai`/`@ai-sdk/*` imports, unifying `usesAnthropicMessagesSdk` (with `dmxapi` and `newapi`) and `gatewayChatRouting` (with `.toLowerCase()` and `Object.hasOwn`).
   - Added `@cherrystudio/model-runtime/routing` (`types.ts`, `cooldown.ts`, `affinity.ts`, `strategies.ts`, `failover.ts`) providing pure strategies, cooldown/affinity stores, and pre-first-content failover primitives (`executeStreamWithFailover`, `executeValueWithFailover`, `executeCandidateSequence`, `executeBufferedStreamSequence`).
   - Unified `@ai-sdk/*`, `ai`, and `zod` versions via pnpm `catalog:` in `pnpm-workspace.yaml`.
2. **Unified Runtime, Wire Features, Cloud Extensions, and Retry Convergence (`@cherrystudio/model-runtime/{runtime,providers-cloud,retry}`):**
   - Absorbed `packages/ai-sdk-provider/` into `@cherrystudio/model-runtime`.
   - Added `createModelRuntime(host)`, `createRouteFetchPool`, `buildWireFetchPipeline`, `wrapWireFetchPipeline`, `resolvePortableProviderConfig`, `PrivacyMasker` (`fail-open`/`fail-closed`), and `wireFeatures.ts` (all 21 portable wire features).
   - Moved all 14 portable/cloud extensions into `portableCloudExtensions` (`/runtime`) and `cloudExtensions` (`/providers-cloud`).
   - Upgraded `createChatBodyRetryController` in `packages/model-runtime/src/retry/chatTokenFieldRetry.ts` to absorb `chatBodyRetry.ts`'s `disableReasoning` and JSON/raw error parsing, and added `host.transformMessages` to `runPortableSingleStepText`.
3. **Desktop Host Convergence (`src/main/ai/` & `src/main/features/apiGateway/`):**
   - Added `src/main/ai/runtimeHost/{createDesktopModelRuntime,longRunningFetch}.ts` unifying Desktop runtime host injection and 5 duplicated `undici` `Agent` instances.
   - Slimmed `src/main/ai/provider/config.ts` (812 → 444 lines) to Desktop-only OAuth/IAM/local-binary/ComfyUI/LMStudio builders while delegating all portable providers and wire fetch wrapping to `resolvePortableProviderConfig()` and `wrapWireFetchPipeline()`.
   - Deleted 24 sunken wire-feature and retry shell files from `src/main/ai/runtime/aiSdk/`, leaving only Desktop business features in `params/features/` composed with `createPortablePreContextWireFeatures` / `createPortablePostRedactionWireFeatures` (including `runWithResponsesStoreObserver` and restored `simulateStreamingFeature`).
   - Converged `PiDurable` (`streamRoutedAttempts`), `ApiGateway` (`runRoutedAttempts`), `deepSeekHarness/config.ts`, `tokens/dialect.ts`, and `imageGenerationJobHandler.ts` onto `@cherrystudio/model-runtime/{route,routing}`.
4. **Package Retirement & Architectural Guardrails:**
   - Relocated surviving `createAgent.ts` and `src/main/ai/context/` into `src/main/ai/`, rewrote all 102 `@cherrystudio/ai-core*` / `@cherrystudio/ai-sdk-provider` imports, and deleted `packages/aiCore/`, `packages/ai-sdk-provider/`, and `packages/model-runtime/scripts/{check-migration.mjs,migration-manifest.json}`.
   - Added Oxlint rule `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` in `scripts/lint/import-boundaries.mjs` and expanded `packages/model-runtime/scripts/check-boundaries.mjs` to enforce zero-SDK subpath purity.

## Compatibility and migration

- Zero SQLite or preference schema changes; all persisted provider/model records, `endpointConfigs`, `UniqueModelId`, and message replay metadata remain backward-compatible.
- All IPC contracts, DataApi endpoints, and Unified Gateway HTTP endpoints preserve wire compatibility, verified by exhaustive catalog differential parity tests across all 70+ registry providers × all shipped models, aimock integration suites, and Electron Playwright smoke E2E tests.

## Consequences

- **Positive:** Single source of truth for routing, gateway chat family dispatch, protocol middlewares, wire fetch/retry stacks, and failover primitives across Desktop and future Mobile/headless hosts; ~12,000 net lines removed across retired packages and main-process shells; CI-enforced import and bundle boundaries prevent routing drift back into `src/main/`.
- **Trade-offs / Follow-ups:** Desktop-only bespoke providers (`copilot`, `openai-codex`, `grok-cli`, `cherry-cloud`, `cherryai`, `local-llm`, `local-embedding`, `comfyui`, `lmstudio` Anthropic, `bedrock` IAM-AWS, `google-vertex` IAM-GCP) intentionally remain in `src/main/ai/provider/config.ts` because they bind directly to Electron OAuth/IAM/local-binary/ComfyUI host services; `OpenClawService.ts` retains its external `openclaw.json` config serializer.

## Verification

- AC1 — `pnpm --filter @cherrystudio/model-runtime test` (`src/__tests__/route.test.ts` 5/5, `src/__tests__/differential.test.ts` 3/3, `src/__tests__/types.test.ts` 3/3) and `pnpm test:main src/main/ai/provider/__tests__/catalogRouteParity.test.ts` (exhaustive 0-diff parity across all 70+ registry providers × all shipped models from `providers.json` + `models.json` + `provider-models.json`).
- AC2 — `pnpm --filter @cherrystudio/model-runtime test:package` (`check:boundaries` passed across 189 source files and 120 built bundles with zero Node/Electron/RN violations and zero `ai`/`@ai-sdk/*` imports in `/types`, `/errors`, `/route`, `/routing`).
- AC3 — Single `gatewayChatRouting` and `usesAnthropicMessagesSdk` implementations in `packages/model-runtime/src/route/` verified by `route.test.ts`, `catalogRouteParity.test.ts`, and `config.test.ts` (228/228); pnpm `catalog:` in `pnpm-workspace.yaml` verified by `pnpm typecheck:node` and `pnpm typecheck:web` (0 errors).
- AC4 — `pnpm --filter @cherrystudio/model-runtime test` (`src/__tests__/routing.test.ts` 14/14 covering `orderStrategy`, `smartStrategy`, `usageStrategy`, `createRotateStrategy`, `InMemoryCooldownStore`, `InMemoryAffinityStore`, `executeStreamWithFailover`, `executeValueWithFailover`, `executeCandidateSequence`, and `executeBufferedStreamSequence`).
- AC5 — `pnpm --filter @cherrystudio/model-runtime test` (`src/__tests__/modelRuntime.test.ts` 6/6 verifying `createRouteFetchPool` cache preservation & `x-cherry-rt-ctx` stripping, `AuthStrategy.needsBody`, `PrivacyMasker` `fail-open`/`fail-closed`, and `RequestMeta.longRunning`) and `pnpm test:main src/main/ai/runtimeHost/__tests__/createDesktopModelRuntime.test.ts`.
- AC6 — `pnpm --filter @cherrystudio/model-runtime test` (`src/__tests__/providers.test.ts` 2/2, `src/__tests__/image.test.ts` 7/7, `src/__tests__/runtime.test.ts` 7/7) and `pnpm test:main src/main/ai/provider/__tests__/` (65/65 files, 1,176/1,176 tests including `BedrockExtension.test.ts`, `responsesCompat.aimock.integration.test.ts`, `streamingToolCallCompat.aimock.integration.test.ts`, `vaultAuthorization.aimock.integration.test.ts`).
- AC7 — `src/main/ai/provider/config.ts` reduced from 812 to 444 lines delegating portable providers & wire fetch wrapping to `@cherrystudio/model-runtime/runtime`, 24 wire-feature/retry shell files deleted from `src/main/ai/runtime/aiSdk/`, and 5 duplicated `undici` agents replaced by `desktopLongRunningFetch`; verified by `pnpm test:main src/main/ai/runtime/aiSdk/params/features/__tests__/ src/main/ai/runtime/aiSdk/retry/__tests__/ src/main/ai/hooks/__tests__/ src/main/ai/provider/custom/__tests__/boundary/anthropic.thinkingBinding.test.ts src/main/data/services/__tests__/AiUsageRecordService.test.ts` (41/41 files, 930/930 tests) and `src/main/ai/__tests__/AiService.test.ts` (255/255 tests).
- AC8 — `pnpm test:main src/main/ai/runtime/piDurable/gatewayModelBinding.test.ts` (51/51), `src/main/features/apiGateway/__tests__/autoRouting.test.ts` (7/7), `src/main/features/apiGateway/__tests__/proxyStream.stream.test.ts` (169/169), `src/main/ai/provider/custom/tasks/__tests__/imageGenerationJobHandler.test.ts`, `src/main/services/deepSeekHarness/__tests__/config.test.ts`, `src/main/services/__tests__/OpenClawService.test.ts` (234/234), real Electron production build (`electron-vite build && pnpm run build:utility-process`), and Playwright Smoke E2E (`tests/e2e/smoke/providerApiHostReset.test.ts` + `tests/e2e/smoke/apiGatewayBindRecovery.test.ts`, 2/2 passed in 30.4s).
- AC9 — `packages/aiCore/` and `packages/ai-sdk-provider/` deleted with zero remaining `@cherrystudio/ai-core` or `@cherrystudio/ai-sdk-provider` imports across `src/` and `packages/`, verified by `git grep`, `pnpm typecheck:node`, `pnpm typecheck:web`, and production Electron build.
- AC10 — `BAN_DIRECT_AI_SDK_VENDOR_IN_MAIN` in `scripts/lint/import-boundaries.mjs` and `packages/model-runtime/scripts/check-boundaries.mjs` verified by scoped `oxlint --deny-warnings` (0 warnings/0 errors), `pnpm check:case-collisions` (17,665 tracked files), `pnpm docs:check` (11/11 checks passed), and `pnpm agent-notes:check-transition --base c2e692d8dcb7 --head HEAD`.
