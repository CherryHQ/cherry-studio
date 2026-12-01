# provider-registry — module instructions

The bundled AI **provider + model catalog**. This package has two faces:

- **Build-time**: a generation pipeline (`src/creators/` + `src/providers/` + `scripts/generate-catalog.ts`) that emits the three `data/*.json` files.
- **Runtime**: portable schemas and queries (`registry.ts`), optional bundled data entries, and Node file loading (`registry-loader.ts`).

Full architecture: [docs/architecture.md](docs/architecture.md). Consumer API: [README.md](README.md).

## Cardinal rule — NEVER hand-edit `data/*.json`

`data/models.json`, `data/providers.json`, `data/provider-models.json` are **PURE GENERATED ARTIFACTS**. Editing them by hand is always wrong — the next `pnpm generate` silently reverts your change, and **CI rejects it**: the `catalog-hand-edit-check` job fails any PR that touches `data/*.json` without a matching change under `src/` or `scripts/`.

To change the catalog, edit the **source** and regenerate:

| You want to change… | Edit | Then |
| --- | --- | --- |
| a model's metadata (capabilities, modalities, context/limits, name) | `src/creators/<creator>.ts` | `pnpm generate` |
| how a provider connects / which models it serves / its pricing & overrides | `src/providers/<provider>.ts` | `pnpm generate` |

`pnpm generate` reads the upstream catalogs (models.dev / OpenRouter text + image models) **live**; set `MODELSDEV_CACHE` / `OPENROUTER_CACHE` / `OPENROUTER_IMAGE_CACHE` to local files to cache them during dev. Always commit the **source change and the regenerated `data/*.json` together** — a data change with no source change reads as a hand-edit and CI blocks it.

## Source of truth

- **`src/creators/<creator>.ts`** — model **creators** (anthropic, openai, cohere, alibaba, …). Declares *what models exist* and their *intrinsic metadata*. Built with `defineCreator`. A creator is the home for capabilities/modalities/context — **creator owns metadata**.
- **`src/providers/<provider>.ts`** — serving **providers** / gateways / clouds (dashscope, ppio, tokenhub, openrouter, aws-bedrock, …). Declares *how to connect* and *which models it serves* with per-provider `apiModelId`, pricing, and overrides. Built with `defineProvider` / `openaiCompatible` — **provider owns parameter support** (endpoints/transport, per-provider param sets).
- **models.dev + OpenRouter** — read live at generation time to enrich metadata/pricing for the models the registry references (not committed; `pnpm generate` fetches them).

## Rules when editing source

- **Hand-list models with full metadata.** A creator model is `{ id, name, capabilities, … }` — never a bare `{ id }`. Add `name` + the relevant `capabilities` / `contextWindow` / `maxOutputTokens` / modalities; without them the model resolves with no capabilities.
- **`imageGeneration`: creator supplies provider-agnostic base `supports` and `inputs`; providers declare capability differences and their own `protocol`.** `resolveImageGenerationSupport` merges these differences by field; do not copy the complete base block into every provider. `operation` and image input are independent, and `withImages` only refines ordinary `generate`. See [the v2 schema and override rules](docs/architecture.md#image-generation-v2).
- **`idPrefixes` must be vendor-specific.** A prefix claims every catalog id matching it, so a generic prefix (`rerank`, `embed`) will mis-attribute other vendors' models. Use the creator's own namespace (`rerank-v`, `command`, `c4ai`, …).
- **A provider override whose `modelId` is not a base model must carry a standalone `name`** (vendor-exclusive). The catalog-invariants test fails on a dangling override (a `modelId` that is neither in `models.json` nor a named standalone).

## Verify (required before commit)

```bash
pnpm --filter @cherrystudio/provider-registry generate   # regenerate data/*.json from source + live upstream
pnpm --filter @cherrystudio/provider-registry test        # vitest: schema conformance + catalog invariants
```

Commit the regenerated `data/*.json` alongside your `src/` change. Live generation can produce unrelated model/metadata/pricing drift; review it against the task's scope rather than including it automatically. The image-capability v2 migration preserves the existing catalog membership and non-image facts; upstream refresh is separate work, not a permanent generator freeze. CI enforces sync in **both** directions: the `catalog-hand-edit-check` job rejects a `data/*.json` change with no `src/`/`scripts/` change (a hand-edit), and the `catalog-source-sync` test (in `test:provider-registry`) rejects the reverse — a `src/` change you forgot to regenerate — by re-deriving the source-controlled facts (provider connection config, hand-listed creator models + their `ownedBy`/`name`, provider overrides) and diffing them against the committed JSON. It's deterministic (no upstream fetch), so it only covers source-derived data; upstream-enriched fields (pricing, inferred metadata) and overall correctness still rely on the schema/catalog-invariant tests above and code review.

## Remote wire compatibility

Catalogs published under `x-files/provider-registry/vN/` must remain parseable by every vN client.
`compat/vN-validator.mjs` freezes the first client's Zod validator, and CI runs the current catalog
through it. Existing validators are immutable.

If compatibility fails, either keep the emitted data compatible or increment
`REGISTRY_SCHEMA_VERSION` by exactly one and generate the new baseline:

```bash
pnpm --filter @cherrystudio/provider-registry compat:baseline
```

Do not bump the version for a schema refactor that still emits vN-compatible data. Do not edit or
replace an existing baseline.

Structural compatibility is not enough for runtime-interpreted values. When catalog data starts
using a new adapter family, endpoint type, reasoning wire behavior, or another value older app code
cannot execute, bump `REGISTRY_MIN_APP_VERSION` in `src/catalog.ts` to the first compatible application version. The
publish manifest admits a client only when `minAppVersion <= appVersion <= sourceAppVersion`.
Create a new schema-version stream for that higher floor; never cut off an existing stream's clients.
The publisher preserves older streams' published minimum versions while updating compatible data.
