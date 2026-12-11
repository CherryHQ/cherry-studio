# `@cherrystudio/model-runtime`

Portable pure model and provider request runtime shared across Cherry Studio Desktop (Electron / Node) and Mobile (React Native / Hermes).

## Boundary rules

Every runtime source module and built artifact (`dist/*.mjs`, `dist/*.cjs`) is verified by `pnpm check:boundaries` and strict `tsconfig.json` (`types: []`):

- No Node built-ins (`node:*`, `fs`, `path`, `crypto`, `util`, `async_hooks`, `buffer`, `undici`, `sharp`).
- No Node globals (`Buffer`, `__dirname`, `__filename`, `process.env`).
- No `crypto.subtle` or `import.meta`.
- No desktop (`@main/*`, `@application`, `@logger`, `electron`), shared (`@shared/*`), or React Native / Expo direct imports.
- Host-owned side effects (`fetch`, logger, clock, UUID, default headers, credential resolution) are injected via `ModelRuntimeHost`.
