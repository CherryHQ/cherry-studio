# `@cherrystudio/model-runtime`

Portable pure model and provider request runtime shared across Cherry Studio Desktop (Electron / Node) and Mobile (React Native / Hermes).

## Subpaths

- `@cherrystudio/model-runtime`: aggregate barrel re-exporting all runtime modules
- `@cherrystudio/model-runtime/host`: injectable `ModelRuntimeHost` and `RuntimeLogger` contracts
- `@cherrystudio/model-runtime/types`: portable Zod schemas & domain contracts (`RuntimeModelSchema`, `RuntimeProviderSchema`), generated `SystemProviderIds` SSOT, model/provider predicates, reasoning budget helpers, blacklist matching, and `AiSdkParam`/`SamplingSettings`/`AgentLoopHooks` interfaces
- `@cherrystudio/model-runtime/errors`: context-overflow detection, `ProviderTransportError`, `PaintingGenerateError`, `ProviderContextOverflowError`, error category classification, redaction (`redactToShape`), serialization, failure facts, and terminal retry unwrapping
- `@cherrystudio/model-runtime/usage`: V3 usage normalization and context token accounting
- `@cherrystudio/model-runtime/tools`: portable tool JSON Schema root/pattern normalization
- `@cherrystudio/model-runtime/wire`: portable HTTP header & API URL normalization (`formatApiHost`, `formatOllamaApiHost`), gateway chat routing, vertex credential normalization, endpoint/providerOptions resolution (`resolveEffectiveEndpoint`, `resolveAiSdkProviderId`, `resolveProviderOptionsKey`, `resolveWireModelId`), replay contracts, SHA-256, UTF-8, data-URL, image-size/aspect binding, and wire adapters
- `@cherrystudio/model-runtime/middlewares`: portable AI SDK `LanguageModelMiddleware` wire quirks (schema compat, DSML, caching, reasoning replay, usage normalization, overflow recovery, error boundary)
- `@cherrystudio/model-runtime/providers`: portable custom providers (`moonshot`, `zhipu`, `minimax`, `silicon`, `ovms`, `dashscope`, `modelscope`, `ppio`, `tokenhub`, `ollama`, `gateway`, `newapi`, `aihubmix`, `dmxapi`), per-vendor image models/transports, shared image wire profiles, transport registry, and Kimi formula web search tool
- `@cherrystudio/model-runtime/retry`: portable retry policies (`planModelTransportRetry`), `createRetryableWrap`, single-flight chat budget store, token field controller, fallback resolution, and 402/developer-role/stream-options retry policies
- `@cherrystudio/model-runtime/runtime`: `RuntimeExecutor`, `PluginEngine`, `ExtensionRegistry` (lazy-seeded `coreExtensions` + `portableCustomExtensions`), `ProviderExtension` LRU cache, plugin pipeline (`PluginManager`, `providerToolPlugin`), voice runners (`generateSpeech`, `transcribe`), portable `providerConfig`/`sdkConfig`/`listModels`/`listModelsSchemas`, capability gating, hook composition, reasoning serializers, and single-step runners

## Boundary rules

Every runtime source module and built artifact (`dist/*.mjs`, `dist/*.cjs`) is verified by `pnpm check:boundaries` and strict `tsconfig.json` (`types: []`):

- No Node built-ins (`node:*`, `fs`, `path`, `crypto`, `util`, `async_hooks`, `buffer`, `undici`, `sharp`).
- No Node globals (`Buffer`, `__dirname`, `__filename`, `process.env`).
- No `crypto.subtle` or `import.meta`.
- No desktop (`@main/*`, `@application`, `@logger`, `electron`), shared (`@shared/*`), or React Native / Expo direct imports.
- Host-owned side effects (`fetch`, logger, clock, UUID, default headers, credential resolution) are injected via `ModelRuntimeHost`, `SingleStepRunnerHost`, or `PortableModelListHost`.

## Migration parity ledger

`pnpm --filter @cherrystudio/model-runtime check:migration` validates every non-test `.ts` file across `src/main/utils/http.ts`, `src/main/ai/{messages,provider,replay,runtime/aiSdk,utils}`, and `packages/aiCore/src` against `scripts/migration-manifest.json`, ensuring zero unclassified files, zero stale entries, `pending=0`, and `sunk`/`adapter` references pointing to live `@cherrystudio/model-runtime` exports.
