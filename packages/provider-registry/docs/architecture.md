# provider-registry architecture

The catalog of AI **models** (what exists) and **providers** (how to reach them), plus the **M:N link** between them. It is a **code-generation pipeline**: hand-maintained TypeScript source + pinned upstream snapshots → three generated JSON files → read at runtime by the app.

Reasoning controls have an additional model-capability/request-encoding boundary documented in
[reasoning-control.md](./reasoning-control.md).

> The three `data/*.json` files are **pure artifacts**. Never hand-edit them — edit the source and run `pnpm generate`. See [../CLAUDE.md](../CLAUDE.md).

## Data flow

```
  SOURCE (hand-maintained)                 GENERATOR                 OUTPUT (generated)            RUNTIME
  ────────────────────────                 ─────────                 ──────────────────            ───────
  src/creators/<creator>.ts   ─┐
    (defineCreator)            │
  src/providers/<prov>.ts  ─┤──►  scripts/generate-catalog.ts  ──►   data/models.json          ─┐
    (defineProvider)       │       buildIndex                       data/providers.json        ├─► src/registry-loader.ts
  models.dev    (live)    ─┤       assignCreators   → ownedBy            data/provider-models.json ─┘     + src/schemas/*
  OpenRouter text + image ─┘       buildModels / buildProviders /                                    (app reads these)
                                   buildProviderModels
```

The pipeline never reads its own previous output — the JSON is a function of `src/**` plus the upstream catalogs (models.dev / OpenRouter, read **live**). It is deterministic for fixed inputs, but since upstream is live, regenerating on different days can absorb upstream metadata/pricing drift. Review that drift separately from a scoped schema migration; the image-capability v2 migration does not add upstream models or refresh non-image metadata. This scope does not introduce a permanent catalog-freeze mechanism. The catalog is kept honest not by byte-reproducibility but by the [no-hand-edit guard](#the-no-hand-edit-guard).

## The three output files

| File | Role | Keyed by |
| --- | --- | --- |
| `data/models.json` | **Creator catalog** — every model that exists, with intrinsic metadata: `capabilities`, `inputModalities` / `outputModalities`, `contextWindow`, `maxOutputTokens`, `ownedBy`. | canonical model id |
| `data/providers.json` | **Connection config** — per provider: `endpointConfigs` (baseUrl + adapterFamily per endpoint type), `defaultChatEndpoint`, `apiFeatures`, `metadata.website`. | provider id |
| `data/provider-models.json` | **M:N overrides** — one row per *(provider, model)* that needs non-derivable data: `apiModelId`, pricing, image transport, endpoint-keyed `reasoningContracts`, `disabled`, or a standalone vendor-exclusive model. | (providerId, modelId) |

First-party / standard cases emit **no** row — the runtime resolves `apiModelId → normalizeModelId → models.json` for all metadata, so a row only exists to carry what can't be derived.

## Source registries

### `src/creators/` — model creators (`defineCreator`)

A creator declares a creator and its models. Fields:

- `id`, `name` — creator identity (`ownedBy` in the catalog).
- `models[]` — **hand-listed** models with full metadata (`{ id, name, capabilities, inputModalities, outputModalities, contextWindow, maxOutputTokens, imageGeneration? }`).
- `idPrefixes[]` — id namespaces this creator owns (e.g. `['command', 'c4ai', 'rerank-v', 'embed-v']`). Used to **claim** ids seen in upstream data. Must be vendor-specific — a generic prefix mis-attributes other vendors' models.
- `modelsDevProviders[]` — models.dev provider key(s) whose listing is this creator's clean catalog (metadata source).
- `families[]` — base-architecture families (weaker ownership signal than an id).
- `kind` — `'embedding'` / `'rerank'` for creators whose ids don't say so (bge / voyage / jina); auto-tags the capability (+ `vector` output for embeddings).
- `webSearch[]` — id-prefixes whose models carry the `web-search` capability (a curated capability upstream never reports).
- `fetchModels()` — optional: pull the creator's live `/models` list (most authoritative; keyless in CI → falls back to models.dev).

### `src/providers/` — serving providers (`defineProvider` / `openaiCompatible`)

A provider declares how to connect + what it serves. Fields:

- Connection: `id`, `name`, `endpointConfigs`, `defaultChatEndpoint`,
  `apiFeatures`, optional `reportedCostCurrency`, and `metadata` — emitted to
  `providers.json` (minus `description`, which is templated).
- `modelsDevProvider` — models.dev key whose listing is this provider's served catalog (with per-model pricing). **Generation-only**, not emitted to `providers.json`.
- `fetchModels()` — or pull the served list from the provider's own API.
- `overrides[]` — models the provider serves, each with its exact request `apiModelId` (type-required; `modelId` defaults to its canonical key), plus what the runtime can't derive: bedrock arns, pricing, image transport, endpoint-keyed reasoning contracts, `disabled`, and standalone models.
- `modelTemplates[]` — metadata merged into `modelsDevProvider` listings by canonical `modelId`; the request id comes from the listing.

`openaiCompatible({ id, name, baseUrl, … })` is the helper for the ~half of providers that are a plain OpenAI-compatible endpoint.

## Generation pipeline (`scripts/generate-catalog.ts`)

1. **`load`** — fetch the upstream catalogs live (or local files via `MODELSDEV_CACHE` / `OPENROUTER_CACHE` / `OPENROUTER_IMAGE_CACHE`), validate with zod.
2. **`buildIndex`** — a canonical-id → metadata index, **unioned across sources**. models.dev is read only for the creator providers a creator forward-declares (clean listings); OpenRouter's general and dedicated image catalogs are always read (clean org/model ids). Host/gateway listings are ignored to avoid host-prefixed dup ids.
3. **`assignCreators`** — assign each canonical id an owning creator (`ownedBy`), most-explicit signal first:
   - **pass 1 — explicit identity**: the id names the creator (`fetchModels` list, hand-listed `models`, `idPrefixes`).
   - **pass 2 — family**: base architecture (`families`), weaker than an id.
   - **pass 3 — provider listing**: leftovers a creator's models.dev listing covers.
   - Unclaimed ids are **dropped** (no creator owns them → not a real catalog model).
4. **`buildModels`** — materialize `models.json` rows from claims, apply hand-listed creator models (always win), tag `embedding`/`rerank`/`web-search`.
5. **`buildProviders`** — `providers.json` from each provider's connection config (drops generation-only fields, templates `description`).
6. **`buildProviderModels`** — `provider-models.json`: each provider's manual `overrides` + (if it declares `modelsDevProvider`) one priced row per served model. A `modelId` resolves to a base row, or is a standalone carrying `name`.

### Canonicalization

`canonOf(id)` (build-time) and `normalizeModelId(id)` (runtime) share the same pipeline: lowercase, strip `org/` and host/vendor prefixes (`zai-org-`, bedrock `region.vendor.`), strip variant suffixes (`-free`/`-thinking`), quantization (`-fp8`), trailing release dates, and normalize version separators (`4.6` → `4-6`). The catalog **keeps** param-size (`qwen3-235b` ≠ `qwen3-30b`); the runtime resolver additionally strips it so a user's sized id resolves to the base.

- **`prefixHit(id, p)`** — a `-` or a digit ends the prefix word, so `qwen` claims `qwen-max` and `qwen3-30b`. This is why generic prefixes over-claim.
- **`crossVendorHost`** — a host listing (e.g. amazon-bedrock) re-lists *other* creators' models as `[region.]vendor.model` arns. Most canonicalize fine; the exception is a vendor with **bare** bedrock ids (`deepseek.r1` → `r1`) that would fold over the real model — those are skipped so the real creator supplies them.

## Image generation (v2)

Here v2 names the image-capability design revision, not the registry publication
version. This contract targets registry v5, requiring a release that ships
the v5 reader (declared as `minAppVersion: 2.2.6` in the v5 implementation PR;
note that the earlier published `v2.2.6` tag reads v4).

The [schema](../src/schemas/model.ts) separates business operation, inputs,
parameter support and protocol. `generate` accepts zero or more images according
to its input constraints; image-only models declare a positive minimum.
`remix` and `upscale` are separate operations only when declared. Image presence
does not invent an `edit` operation, and multiple images do not invent `merge`.

| Declaration | Responsibility |
| --- | --- |
| Base `supports` | Canonical parameter keys and their complete `SupportSpec` constraints |
| Base `inputs` | Image count, prompt requirement, mask and media-type facts; unknown facts remain explicit |
| `protocol` | `sdk`, or `custom` with a root-relative endpoint and required `isSync`; provider-specific bindings belong on the provider |
| `withImages` | Differences for ordinary generation with image input |
| `operations` | Differences for explicitly declared business operations |

Creators supply the provider-agnostic base. Providers supply differences through
`ImageGenerationOverrideSchema`, not another complete copy of the base.
`resolveImageGenerationSupport` (`packages/provider-registry/src/utils/imageCapabilities.ts`, added in the final implementation layer) merges only
`imageGeneration`; unrelated provider configuration retains its own contract.

### Override rules

- Omitted fields inherit. `supports` merges by canonical key, but a supplied
  `SupportSpec` replaces the entire spec, including its options/default/range.
  Arrays replace, never append.
- `inputs` merges by field, including `images.min` and `images.max`. Discriminated
  values such as `max` and `mediaTypes` replace as a whole.
- A supplied `protocol` replaces the complete binding; endpoint and sync behavior
  cannot be inherited independently from different protocols.
- `withImages` and each operation difference merge by the same field rules.
  A standalone provider model without a base must supply enough information to
  form a complete valid capability, including all required `inputs`.

| Explicit `null` | Meaning |
| --- | --- |
| `supports[key]` | Remove that inherited parameter |
| `protocol` | Remove the inherited protocol declaration; this neither selects an SDK nor guarantees an executable target |
| `withImages` | Clear the inherited image-input difference; input permission still comes from `inputs.images` |
| `operations[operation]` | Disable that operation; the entire `operations` object cannot be `null` |

### Effective capability

After the provider-model merge, `resolveImageCapability(support, operation,
hasImages)` starts with the base capability. Only `generate` with images applies
`withImages`, then the requested operation difference applies last. `remix` and
`upscale` do not apply `withImages`.

An omitted `generate` entry uses the base; omitted `remix` or `upscale` entries
are unsupported. An empty difference (`{}`) explicitly declares an operation
without additional changes. Missing support is `unconfigured`, not an empty
capability claiming support. Main resolves execution separately; see the
[current parameter pipeline](../../../docs/dev/references/ai/image-generation-parameters.md).

The schema validates each difference and the combined `withImages` →
`operations.generate` path in runtime order. Catalog generation and the frozen v5
validator also resolve creator/provider pairs, rejecting invalid merged input
constraints before writing or publishing a catalog. Neither step changes the
declared capabilities or folds resolved overrides into the emitted JSON.

The registry schema version is 5 (`REGISTRY_SCHEMA_VERSION = 5`), targeting
the first released application version that ships the v5 reader (declared as
`minAppVersion: 2.2.6` in the v5 implementation PR; note that the earlier
published `v2.2.6` tag reads v4). The published v1/v2/v3/v4 baselines remain
byte-for-byte unchanged; the new v5 baseline freezes this contract, including
canonical aspect ratios and capability composition. See the
[compatibility procedure](../compat/README.md). Remote v5 adoption requires a
released app containing the v5 reader matching the manifest's compatible release
range. The publisher leaves v1/v2/v3/v4 directories untouched because their
tolerant validators cannot prove the new image contract compatible. The v5 cache
path is separate from earlier streams, with no legacy-shape fallback.

## The no-hand-edit guard

`data/*.json` must only ever change as a product of a source change. CI enforces this with a **path-coupling check** (`.github/workflows/ci.yml` › `catalog-hand-edit-check`, via `dorny/paths-filter`):

> if a PR changes `packages/provider-registry/data/**` but **nothing** under `src/**` or `scripts/**`, it fails — the JSON was hand-edited.

This is deliberately cheap (no regeneration, no committed snapshots): it catches the one thing that matters — **editing the generated artifact directly** — without needing a deterministic build. Its limits, by design:

- A *combined* edit slips through (changing a `.ts` **and** also hand-tweaking the JSON inconsistently) — code review catches that.
- A data change must always ride with a source change. Live upstream drift during regeneration still needs a scope review; a schema-only task does not authorize a catalog refresh.

Source **correctness** (as opposed to "the JSON matches the source") is covered separately: zod schema validation at generation time, the catalog-invariant tests (`src/__tests__/catalog-invariants.test.ts`), and PR review of the human-readable `.ts`.

## Runtime side

The app does **not** import the generation pipeline. It reads the JSON via `src/registry-loader.ts` (the `@cherrystudio/provider-registry/node` entry) + the `src/schemas/*` types, and resolves a model with `normalizeModelId`. `registry-loader` / `patterns` / `schemas` are the published surface; `creators` / `provider` / `scripts` are build-time only (not in `dist`).


## Published runtime boundary

The default entry exports schemas, catalog contracts and pure query helpers without
loading JSON or Node code. `createRegistry` builds a query view over a validated
catalog; `parseModelSnapshot` parses the two remotely replaceable model files.
`registry-index.ts` owns model size and provider API ID matching for the portable
core, legacy lookup helpers and Node loader.

The `/data` entry provides a complete validated offline catalog. Individual data
entries and explicit raw JSON exports support consumers that only need one catalog.
The `/node` entry retains lazy file reads and idle cache expiry. Applications own
networking, persistence, runtime capability projection and atomic snapshot activation.

The manifest and schema constants live in `src/catalog.ts`. `/node` preserves its
existing re-exports and Desktop compatibility policy. Moving the contract does not
change the remote schema or any frozen validator.
