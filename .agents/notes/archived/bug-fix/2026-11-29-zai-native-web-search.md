# Agent Note: zai provider declares its own native web-search tool

Status: implemented

English | [中文](2026-11-29-zai-native-web-search.zh.md)

## Problem

On the `zai` provider (the global `api.z.ai` endpoint), GLM models including GLM-5.3 Flash never showed the native web-search capability tag, and the model detail card gave no reason — users could not tell whether search was unsupported, built in, or needed an external tool such as Tavily.

## Decision

`zai` declares the same BigModel web-search server tool as `zhipu` (`modelScope: model-dependent`, `vendors: [zhipu]`) in `packages/provider-registry/src/providers/zai.ts`. Grouping under `zhipu` via `presetProviderId` never donates `serverTools` because `resolveProviderPreset` returns the canonical `zai` row itself, so each registry preset must declare the tools its backend serves.

The model detail card renders an explicit Web search section from `resolveWebSearchCapabilityState` (`native` | `external` | `unsupported`) instead of silently omitting the tag, with a direct link to `/settings/websearch` for the external case. `providers.json` and `server-tool-models.gen.ts` are regenerated with `--providers-only` so the catalog carries no unrelated upstream drift.

## Alternatives considered

- Inheriting `serverTools` through `presetProviderId` is rejected: preset resolution returns the direct row, so inheritance would silently drop every grouped provider's tools.
- Keeping the section hidden when the tag is absent is rejected: the silent absence is the reported bug.
- Pulling external-provider readiness (Tavily keys) into the detail card is rejected: readiness is async renderer state, and the composer web-search button already routes the unconfigured case to settings.

## Consequences

`zai` GLM rows show the native tag and native state, matching `zhipu`. Models that can call tools but have no native declaration point to Web Search settings. Pairs with neither side state the reason. Routing preference (`model_tools_preferred`) and request execution are unchanged.

## Verification

- Regression — `src/shared/utils/__tests__/provider.serverTools.test.ts`: 118 passed, covering native search for GLM-5.3 Flash on `zhipu`/`zai`, the external state, and the unsupported state.
- Regression — `src/renderer/components/ModelSelector/__tests__/ModelSelectorDetailCard.test.tsx`: 9 passed, covering native, external with settings link, unsupported, and unknown states.
- Regression — `pnpm --filter @cherrystudio/provider-registry test`: 641 passed, including catalog-source-sync.
- `pnpm typecheck:web`, `oxlint`, `oxfmt --check`, and `git diff --check` are clean; `i18n:lint` reports only the 57 pre-existing issues, none in touched files.
