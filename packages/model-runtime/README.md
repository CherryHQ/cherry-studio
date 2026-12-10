# `@cherrystudio/model-runtime`

Portable pure model and provider request runtime shared across Cherry Studio Desktop (Electron / Node) and Mobile (React Native / Hermes).

## Subpaths

- `@cherrystudio/model-runtime`: aggregate barrel re-exporting all runtime modules
- `@cherrystudio/model-runtime/host`: injectable `ModelRuntimeHost` and `RuntimeLogger` contracts
- `@cherrystudio/model-runtime/errors`: context-overflow detection, `ProviderTransportError`, `PaintingGenerateError`, terminal retry unwrapping
- `@cherrystudio/model-runtime/usage`: V3 usage normalization and context token accounting
- `@cherrystudio/model-runtime/tools`: portable tool JSON Schema root/pattern normalization
- `@cherrystudio/model-runtime/wire`: portable HTTP header, API host URL normalization (`formatApiHost`), gateway chat routing (`resolveAihubmixChatRoute`/`resolveDmxapiChatRoute`), SHA-256, UTF-8, data-URL, image-size/aspect binding, provider constants, Zhipu/DashScope web tool wire, Ark/Codex/LMStudio, and Anthropic thinking helpers
- `@cherrystudio/model-runtime/middlewares`: portable AI SDK `LanguageModelMiddleware` wire quirks (schema compat, DSML, caching, reasoning replay, usage normalization, overflow recovery, error boundary)
- `@cherrystudio/model-runtime/image`: portable `ImageModelV3` wrappers, image wire profiles (`buildImageRequest` / `buildVendorProviderOptions` / `splitParamValues`), transport registry (`createImageTransportRegistry` / `resolveImageTransport`), transport utilities, and HTTP transports (MiniMax, SiliconFlow, Gateway, Ollama, OVMS, DashScope, ModelScope, PPIO, TokenHub, DMXAPI, AiHubMix)
- `@cherrystudio/model-runtime/providers`: portable custom providers (`moonshot`, `zhipu`, `minimax`, `silicon`, `ovms`, `dashscope`, `modelscope`, `ppio`, `tokenhub`, `ollama`, `gateway`, `newapi`, `aihubmix`, `dmxapi`) and Kimi formula web search tool

## Boundary rules

Every runtime source module and built artifact (`dist/*.mjs`, `dist/*.cjs`) is verified by `pnpm check:boundaries` and strict `tsconfig.json` (`types: []`):

- No Node built-ins (`node:*`, `fs`, `path`, `crypto`, `util`, `async_hooks`, `buffer`, `undici`, `sharp`).
- No Node globals (`Buffer`, `__dirname`, `__filename`, `process.env`).
- No `crypto.subtle` or `import.meta`.
- No desktop (`@main/*`, `@application`, `@logger`, `electron`), shared (`@shared/*`), or React Native / Expo direct imports.
- Host-owned side effects (`fetch`, logger, clock, UUID, default headers, credential resolution) are injected via `ModelRuntimeHost` or middleware options.

## Migration parity ledger

`pnpm --filter @cherrystudio/model-runtime check:migration` validates every non-test `.ts` file across `src/main/utils/http.ts`, `src/main/ai/{messages,provider,replay,runtime/aiSdk,utils}`, and `packages/aiCore/src` against `scripts/migration-manifest.json`, ensuring zero unclassified files, zero stale entries, and `sunk`/`adapter` references pointing to live `@cherrystudio/model-runtime` exports.
