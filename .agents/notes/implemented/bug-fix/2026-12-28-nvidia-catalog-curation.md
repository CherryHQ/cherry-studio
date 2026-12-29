# Agent Note: Curate the NVIDIA preset catalog from the live endpoint instead of models.dev

Status: implemented

English | [中文](2026-12-28-nvidia-catalog-curation.zh.md)

## Problem

The NVIDIA preset catalog was generated from the models.dev `nvidia` listing, which diverged from what `https://integrate.api.nvidia.com` actually serves: most of the 46 preset overrides pointed at model IDs the live `GET /v1/models` no longer returns, template-only rows persisted indefinitely through generator carry-forward with no `apiModelId` at all, and live models such as Cosmos Reason2 8B had no catalog entry, so synced models stored `preset_model_id = NULL`. Because the daily catalog regeneration re-reads models.dev, pruning the generated data alone would not stick (#28198).

## Decision

`src/providers/nvidia.ts` no longer declares `modelsDevProvider` or `modelTemplates`. It carries explicit overrides for the served models on the live endpoint (33 ids verified 2026-12-28), each with its exact `apiModelId` and pinned $0 pricing so paid base-model rates from other providers do not leak into NVIDIA usage. Every offer whose base model claims video input (Cosmos Reason2 8B, Qwen4 35B A3B, Kimi K3.1 Pro, MiniMax-M3.1-Flash, GLM-5.3-Flash, Step 5 Preview, Nemotron 3.5 Super VL, Nemotron 3 Nano Omni, and the AI Synthetic Video Detector) strips `video-recognition`/video input on this provider because the app's chat transport cannot deliver video parts to this host; the base models keep their creator-intrinsic video capability for other providers. The detector's only documented input is video, so its offer falls back to a text claim — the non-empty claim released v5 clients honor — because an explicit empty `inputModalities` override is ignored by those clients' length-guard merge and would need a schema-version bump plus a `REGISTRY_MIN_APP_VERSION` raise to publish safely. Only the two reasoning contracts verified on this host are kept (Nemotron 3 Ultra effort wire, Nemotron 3 Nano Omni budget wire); successor models stay fail-closed until their wires are audited against NVIDIA's host. The two decision-endpoint models are not offered as chat presets — they serve only `/v1/decisions` and `/v1/systemone`, which the app does not implement — but stay creator-listed so sync resolution still matches them. Cosmos Reason2 8B, Nemotron 3.5 Decision 8B, and Llama 3.1 NemoGuard Topic Control are hand-listed in `src/creators/nvidia.ts`, and Pplx Decider v1.3 in `src/creators/perplexity.ts`. The live list lives in one shared test fixture consumed by both the registry and main-process tests.

## Alternatives considered

Keeping `modelsDevProvider` and only pruning stale templates is a smaller diff, but models.dev-only NIMs keep re-entering through the daily regeneration and endpoint-only models stay missing. Wiring provider `fetchModels()` to the live endpoint inside the generator would automate this, but no provider uses that field today (it is creator-only), so it adds a new generator feature for one provider. Marking retired rows `disabled: true` has schema and runtime support but no precedent in the committed catalog; removing the rows matches the AMD GPU Cloud alignment (#26873).

## Consequences

The NVIDIA preset list now equals the live served catalog (decision-endpoint models excluded; the list also includes specialized embedding/task models, so correspondence does not by itself claim chat compatibility), and daily regeneration preserves the curated rows because source-declared offers are emitted on every run. Catalog rotation now requires a manual update to the provider source and the shared fixture together; the correspondence tests fail until both match. Retired models leave the global catalog on the next full regeneration unless another creator or provider claims them; existing preset-backed user rows keep their stored preset link and continue to hydrate from the current registry while a global model still exists, and if the global model disappears entirely they are served through the custom-model fallback (stored deltas still applied) instead of being rewritten as custom rows. Successor reasoning controls (MiniMax-M3.1-Flash, Kimi K3.1 Pro, Nemotron 3.5 Super VL) remain absent until audited with a live key.

## Verification

- Regression — `pnpm --filter @cherrystudio/provider-registry test`: NVIDIA live-list correspondence plus catalog invariants and source-sync catch preset drift and unregenerated source/catalog mismatches.
- Regression — `pnpm test:main src/main/data/services/__tests__/ProviderRegistryService.context.test.ts`: every live id resolves to a preset, the preset listing equals the live served set, creating Cosmos Reason2 8B through the model handler persists its preset link, no video-claiming base model (Cosmos, Qwen4, Kimi, GLM, MiniMax, Step, Nemotron Super VL/Nano Omni, or the video-only detector) advertises video input on this provider, and NVIDIA $0 pricing holds against paid base rates.
- Regression — `tsx scripts/generate-catalog.ts --write --provider nvidia`: scoped regeneration reproduces the committed NVIDIA rows exactly, proving the daily bot preserves the curated catalog.
- Regression — `pnpm --filter @cherrystudio/provider-registry compat:check`: removing rows keeps the catalog compatible with the frozen v5 wire schema.
