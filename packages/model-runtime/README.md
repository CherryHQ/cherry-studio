# `@cherrystudio/model-runtime`

Portable unified model routing, failover, and provider execution runtime shared across Cherry Studio Desktop (Electron / Node) and Mobile (React Native / Hermes).

## Subpaths

- `@cherrystudio/model-runtime`: aggregate barrel re-exporting all runtime modules
- `@cherrystudio/model-runtime/host`: injectable `ModelRuntimeHost` and `RuntimeLogger` contracts
- `@cherrystudio/model-runtime/types` *(zero-SDK)*: portable Zod schemas & domain contracts reusing `@cherrystudio/provider-registry` canonical types (`EndpointType`, `Modality`, `ModelCapability`, `EndpointDialect`, `ReasoningFormatType`), generated `SystemProviderIds` SSOT, model/provider predicates, reasoning budget helpers, blacklist matching, and `AiSdkParam`/`SamplingSettings`/`AgentLoopHooks` interfaces
- `@cherrystudio/model-runtime/route` *(zero-SDK)*: pure, single-source-of-truth route compiler (`resolveRoute`, `resolveEffectiveEndpoint`, `resolveModalityEndpoint`, `resolveAiSdkProviderId`, `resolveWireModelId`, `resolveProviderOptionsKey`, `usesAnthropicMessagesSdk`, `resolveEndpointWireDialect`, `resolveEndpointTokenDialect`, `resolveModelTokenDialect`, `BUILTIN_ADAPTER_META`)
- `@cherrystudio/model-runtime/routing` *(zero-SDK)*: provider-agnostic routing plane (`RoutingPlan`, `RouteCandidate`, `Seat`, `orderStrategy`/`createRotateStrategy`/`usageStrategy`/`smartStrategy`, `CooldownStore`/`InMemoryCooldownStore`, `AffinityStore`/`InMemoryAffinityStore`, `executeStreamWithFailover`, `executeValueWithFailover`)
- `@cherrystudio/model-runtime/errors`: context-overflow detection, `ProviderTransportError`, `PaintingGenerateError`, `ProviderContextOverflowError`, error category classification, redaction (`redactToShape`), serialization, failure facts, and terminal retry unwrapping
- `@cherrystudio/model-runtime/usage`: V3 usage normalization and context token accounting
- `@cherrystudio/model-runtime/tools`: portable tool JSON Schema root/pattern normalization
- `@cherrystudio/model-runtime/wire`: portable HTTP header & API URL normalization (`formatApiHost`, `formatOllamaApiHost`), gateway chat routing, vertex credential normalization, replay contracts, conversation headers, DashScope Responses call-ID normalization, reasoning param fallback, SSE keepalive filtering, request body limit guard, reasoning model max-tokens transform, SHA-256, UTF-8, data-URL, and image-size/aspect binding
- `@cherrystudio/model-runtime/middlewares`: portable AI SDK `LanguageModelMiddleware` wire quirks (schema compat, DSML, caching, reasoning replay, usage normalization, overflow recovery, flatten text content, error boundary)
- `@cherrystudio/model-runtime/providers`: portable custom providers (`cherryin`, `moonshot`, `zhipu`, `minimax`, `silicon`, `ovms`, `dashscope`, `modelscope`, `ppio`, `tokenhub`, `ollama`, `gateway`, `newapi`, `aihubmix`, `dmxapi`), OpenAI-compatible reranking model, per-vendor image models/transports, shared image wire profiles, transport registry, and Kimi formula web search tool
- `@cherrystudio/model-runtime/providers-cloud`: optional heavy cloud extensions (`google-vertex`, `google-vertex-anthropic`, `google-vertex-maas`, `bedrock`, `github-copilot-openai-compatible`) with optional peer dependencies so lightweight mobile/web hosts do not bundle AWS/GCP SDKs
- `@cherrystudio/model-runtime/retry`: portable retry policies (`planModelTransportRetry`), `createRetryableWrap`, single-flight chat budget store, token field controller, fallback resolution, and 402/developer-role/stream-options retry policies
- `@cherrystudio/model-runtime/runtime`: unified `createModelRuntime(host)` entry, `buildWireFetchPipeline`, `createRouteFetchPool`, `buildProtocolTransformPlugins`, `PrivacyMasker` (`fail-open`/`fail-closed`), `RuntimeExecutor`, `PluginEngine`, `ExtensionRegistry` (lazy-seeded `coreExtensions` + `portableCustomExtensions` + `portableCloudExtensions`), `ProviderExtension` LRU cache, plugin pipeline (`PluginManager`, `providerToolPlugin`), voice runners (`generateSpeech`, `transcribe`), portable `providerConfig`/`sdkConfig`/`listModels`/`listModelsSchemas`, capability gating, hook composition, reasoning serializers, and single-step runners

## Boundary rules

Every runtime source module and built artifact (`dist/*.mjs`, `dist/*.cjs`) is verified by `pnpm check:boundaries` and strict `tsconfig.json` (`types: []`):

- No Node built-ins (`node:*`, `fs`, `path`, `crypto`, `util`, `async_hooks`, `buffer`, `undici`, `sharp`).
- No Node globals (`Buffer`, `__dirname`, `__filename`, `process.env`).
- No `crypto.subtle` or `import.meta`.
- No desktop (`@main/*`, `@application`, `@logger`, `electron`), shared (`@shared/*`), or React Native / Expo direct imports.
- Zero-SDK subpaths (`./types`, `./route`, `./routing`) cannot contain runtime imports of `ai` or `@ai-sdk/*`.
- Host-owned side effects (`fetch`, logger, clock, UUID, default headers, credential resolution) are injected via `UnifiedModelRuntimeHost`, `ModelRuntimeHost`, `SingleStepRunnerHost`, or `PortableModelListHost`.
