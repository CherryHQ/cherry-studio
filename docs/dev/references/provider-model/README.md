---
description: Home for provider and model reference docs covering the preset registry and its merge with user data
sources:
  - packages/provider-registry
  - src/main/data/services/ProviderRegistryService.ts
---

# Provider & Model Reference

English | [中文](README.zh.md)

How Cherry Studio defines AI providers and models: preset registry data ships in `packages/provider-registry`, is seeded into SQLite, and is merged with user configuration at runtime.

## Ownership & ACL

- **Bundled catalog package (`packages/provider-registry`)**: Owns preset JSON data (`models.json`, `providers.json`, `provider-models.json`, `local-models.json`, `local-runtimes.json`), Zod schemas, `RegistryLoader` (lazy load, O(1) indexes, 30s idle TTL), merge helpers (`mergePresetModel`, `applyUserOverlay`, `createCustomModel`), and `normalizeModelId`.
- **Registry & read-time merge services (`src/main/data/services/ProviderRegistryService.ts`, `ProviderService.ts`, `ModelService.ts`)**: Resolve authoritative catalog controls, endpoint profiles, context-window bounds, and per-offer pricing at read time, overlaying only non-null user deltas from `user_provider` and `user_model`.
- **Insert-only preset seeding (`src/main/data/db/seeding/seeders/presetProviderSeeder.ts`)**: Seeds new preset provider identity, initial user-owned display name, and auth scaffolding into `user_provider` without materializing registry-owned connection config.
- **Main-only reasoning & CherryIN sync (`src/main/services/CherryInModelSyncService.ts`, `src/main/data/api/handlers/providers.ts`, `models.ts`)**: Keeps `reasoningFormat` wire profiles strictly in Main (projecting only `selectableEfforts` to renderer) and applies authoritative CherryIN endpoint refreshes atomically through `ModelService`.

## Invariants

- `INV-PROVIDER-MODEL-01` — `@cherrystudio/provider-registry` ships a self-contained bundled catalog usable without network downloads, preserves model parameter sizes and provider API aliases without mutating wire request IDs, and isolates views across snapshot activations. (Enforced by: `packages/provider-registry/src/__tests__/registry.test.ts`, `packages/provider-registry/src/__tests__/normalize.test.ts`)
- `INV-PROVIDER-MODEL-02` — `ProviderService` merges registry-owned provider facts at read time while preserving user-owned overrides (such as `baseUrl` and explicit custom provenance even when a future registry entry reuses the provider ID). (Enforced by: `src/main/data/services/__tests__/ProviderService.readMerge.test.ts`)
- `INV-PROVIDER-MODEL-03` — `ProviderRegistryService` resolves authoritative catalog controls, context-window bounds, and per-offer pricing overrides without leaking incompatible base-model rates or currency units across offers. (Enforced by: `src/main/data/services/__tests__/ProviderRegistryService.test.ts`)

## Deprecated & Anti-patterns

- **Persisting registry-owned facts as SQLite row snapshots**: Never freeze registry-only fields (`adapterFamily`, `modelsApiUrls`, `reasoningFormat`, or baseline-equal preset values) into `user_provider` or `user_model`, or catalog updates become stale and force data backfills.
- **Letting provider SDK model lists overwrite curated registry data**: SDK responses supply model IDs only; capabilities, pricing, and metadata must come from the registry unless explicitly overridden by the user.
- **Leaking base-model pricing or currency across offers**: When an offer sets zero input/output prices or changes currency, never inherit base-model cache rates or tiers, and never let the effective input limit exceed the offer's context window.
- **Mutating wire model IDs during normalization or deleting canonical preset providers**: `normalizeModelId` is for fallback lookup only (never rewrite provider-facing API IDs), and canonical preset providers cannot be deleted by users.

## Documents

| Document | Purpose |
| --- | --- |
| [Provider & Model Registry System](./provider-registry.md) | How preset provider/model data is loaded, normalized, seeded, and merged with user data |
