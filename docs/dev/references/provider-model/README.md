---
description: Home for provider and model reference docs covering the preset registry and its merge with user data
sources:
  - packages/provider-registry
  - src/main/data/services/ProviderRegistryService.ts
---

# Provider & Model Reference

English | [中文](README.zh.md)

How Cherry Studio defines AI providers and models: preset registry data ships in `packages/provider-registry`, is seeded into SQLite, and is merged with user configuration at runtime.

## Invariants

- `INV-PROVIDER-MODEL-01` — `@cherrystudio/provider-registry` ships a self-contained bundled catalog usable without network downloads, preserves model parameter sizes and provider API aliases without mutating wire request IDs, and isolates views across snapshot activations. (Enforced by: `packages/provider-registry/src/__tests__/registry.test.ts`, `packages/provider-registry/src/__tests__/normalize.test.ts`)
- `INV-PROVIDER-MODEL-02` — `ProviderService` merges registry-owned provider facts at read time while preserving user-owned overrides (such as `baseUrl` and explicit custom provenance even when a future registry entry reuses the provider ID). (Enforced by: `src/main/data/services/__tests__/ProviderService.readMerge.test.ts`)
- `INV-PROVIDER-MODEL-03` — `ProviderRegistryService` resolves authoritative catalog controls, context-window bounds, and per-offer pricing overrides without leaking incompatible base-model rates or currency units across offers. (Enforced by: `src/main/data/services/__tests__/ProviderRegistryService.test.ts`)

| Document | Purpose |
| --- | --- |
| [Provider & Model Registry System](./provider-registry.md) | How preset provider/model data is loaded, normalized, seeded, and merged with user data |
