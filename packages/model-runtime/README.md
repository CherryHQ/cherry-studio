# `@cherrystudio/model-runtime`

Portable pure model and provider request runtime shared across Cherry Studio Desktop (Electron / Node) and Mobile (React Native / Hermes).

## Subpaths

- `@cherrystudio/model-runtime`: aggregate barrel re-exporting all runtime modules
- `@cherrystudio/model-runtime/host`: injectable `ModelRuntimeHost` and `RuntimeLogger` contracts
- `@cherrystudio/model-runtime/errors`: context-overflow detection, `ProviderTransportError`, terminal retry unwrapping
- `@cherrystudio/model-runtime/usage`: V3 usage normalization and context token accounting
- `@cherrystudio/model-runtime/tools`: portable tool JSON Schema root/pattern normalization
- `@cherrystudio/model-runtime/wire`: portable HTTP header, SHA-256, UTF-8, Ark/Codex/LMStudio, and Anthropic thinking wire helpers
- `@cherrystudio/model-runtime/middlewares`: portable AI SDK `LanguageModelMiddleware` wire quirks (schema compat, DSML, caching, reasoning replay, usage normalization, overflow recovery, error boundary)

## Boundary rules

Every runtime source module and built artifact (`dist/*.mjs`, `dist/*.cjs`) is verified by `pnpm check:boundaries` and strict `tsconfig.json` (`types: []`):

- No Node built-ins (`node:*`, `fs`, `path`, `crypto`, `util`, `async_hooks`, `buffer`, `undici`, `sharp`).
- No Node globals (`Buffer`, `__dirname`, `__filename`, `process.env`).
- No `crypto.subtle` or `import.meta`.
- No desktop (`@main/*`, `@application`, `@logger`, `electron`), shared (`@shared/*`), or React Native / Expo direct imports.
- Host-owned side effects (`fetch`, logger, clock, UUID, default headers, credential resolution) are injected via `ModelRuntimeHost` or middleware options.
