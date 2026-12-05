# Agent Note: zai provider declares its own native web-search tool

Status: implemented

English | [中文](2026-11-29-zai-native-web-search.zh.md)

## Problem

On the `zai` provider (the global `api.z.ai` endpoint), GLM models including GLM-5.3 Flash never showed the native web-search capability tag, and the model detail card gave no reason — users could not tell whether search was unsupported, built in, or needed an external tool such as Tavily.

## Decision

`zai` declares its own BigModel web-search server tool in `packages/provider-registry/src/providers/zai.ts` (`modelScope: model-dependent`, `vendors: [zhipu]`) with an explicit `modelIds` list of GLM text lines — Flash/FlashX are excluded because Z.AI lists them under `ChatCompletionVisionRequest` whose `tools` schema accepts only function tools (docs.z.ai/api-reference/llm/chat-completion.md), so Flash stays on the external function-tool path. Grouping under `zhipu` via `presetProviderId` never donates `serverTools` because `resolveProviderPreset` returns the canonical `zai` row itself, so each registry preset must declare the tools its backend serves. `isServerToolModelEligible` prefers the runtime `id` when it owns generated declarations and only falls back to the preset for user-copied providers without their own entry — otherwise narrowing `zai` alone would still read `zhipu` eligibility.

The model detail card renders an explicit Web search section from the picker-local `resolveWebSearchCapabilityState` (`native` | `external` | `unsupported`, in `src/renderer/components/ModelSelector/webSearchCapability.ts`) instead of silently omitting the tag, with a direct link to `/settings/websearch` for the external case. The same shortcut is also rendered as a keyboard-reachable row action (Radix HoverCard sets `tabindex="-1"` on content descendants, so the portal button is mouse-only). `providers.json` and `server-tool-models.gen.ts` are regenerated with `--providers-only` so the catalog carries no unrelated upstream drift.

The `zai` request path sends `search_engine: 'search_pro_jina'` (the global Chat Completion default, docs.z.ai) via `getWebSearchParams`, while `zhipu` keeps domestic `search_pro`; both ride the same `transformZhipuRequestBody` into `tools`.

## Alternatives considered

- Inheriting `serverTools` through `presetProviderId` is rejected: preset resolution returns the direct row, so inheritance would silently drop every grouped provider's tools.
- Keeping the section hidden when the tag is absent is rejected: the silent absence is the reported bug.
- Pulling external-provider readiness (Tavily keys) into the detail card is rejected: readiness is async renderer state, and the composer web-search button already routes the unconfigured case to settings.

## Consequences

`zai` GLM text rows (glm-5.3, glm-5.2, glm-5, glm-4.7, glm-4.6 and siblings) show the native tag and native state; Flash/FlashX on `zai` resolve to external and point to Web Search settings, while domestic `zhipu` keeps Flash native. Models that can call tools but have no native declaration point to Web Search settings. Pairs with neither side state the reason. Routing preference (`model_tools_preferred`) is unchanged; request execution for `zai` now uses the documented global engine.

## Verification

- Regression — `src/shared/utils/__tests__/provider.serverTools.test.ts`: 118 passed, covering native text search on `zhipu`/`zai`, Flash native on `zhipu` but external on `zai` (id-first lookup, no preset fallback), and user-copy preset fallback.
- Regression — `src/renderer/components/ModelSelector/__tests__/ModelSelectorDetailCard.test.tsx`: 12 passed, covering native text, Flash split (native on `zhipu`/external with settings link on `zai`), external with settings link, unsupported, unknown, and the picker-local capability helper.
- Regression — `src/main/ai/utils/__tests__/websearch.test.ts`: 121 passed, including the `zai` `search_pro_jina` payload versus domestic `search_pro`.
- Regression — `pnpm --filter @cherrystudio/provider-registry test`: 642 passed, including catalog-source-sync.
- `oxlint`, `oxfmt --check`, and `git diff --check` are clean; `pnpm typecheck:web` reports only the pre-existing upstream PlantUml `svg`/`svgs` mismatch, none in touched files; `i18n:lint` reports only the 57 pre-existing issues, none in touched files.
