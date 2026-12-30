# Agent Note: Hide built-in CherryAI models from model selectors

Status: implemented

English | [中文](2026-12-10-cherryai-selector-visibility.zh.md)

## Problem

Unsubscribed and signed-out users see built-in CherryAI subscription, trial, and free entries in every conversation and agent model selector (seven rows in the conversation picker, three in the agent picker in the report). The entries cannot be used without signing in or subscribing, so they make model switching error-prone and the "trim the model list" workflow can never complete. The CherryAI providers are intentionally absent from Settings → Model Services search, provider filters, and Agent Services, so there is no existing way to disable them.

A provider-level `isEnabled=false` write is not durable: `CherryCloudService.reconcileEntitledModels` rewrites `isEnabled:true` on every entitlement sync, and the managed-Cherry guards in `ProviderService` reject the mutation.

## Decision

Filtering is UI-level and user-owned, keyed by a renderer persist cache flag:

- New persist key `ui.model_selector.cherryai_hidden: boolean`, default `false`, in `RendererPersistCacheSchema` / `DefaultRendererPersistCache`. It survives restarts via `CacheService` and is independent of server entitlement sync, the seeder self-heal, and DB `isEnabled`/`isHidden`.
- Hiding is display-only and user-owned: new hook `useCherryAIModelVisibilityFilter` drops every `isManagedCherryProviderId(model.providerId)` model (both `cherryai` and `cherryai-subscription`) from picker rows when hidden, without touching `selectableModelsById` — so an existing hidden selection keeps resolving (and still emits when another model is added in multi-select) instead of being silently dropped. `useCherryCloudModelSelectorPolicy` returns it as `visibilityFilter` next to the unchanged entitlement/caller `modelFilter`; `CherryCloudModelSelector` and `useCherryCloudModelSelectorData` pass it through to the data hook, and the assistant/agent profile-pane `ModelPill` applies the same hook to its raw `ModelSelector` while retaining each picker's compatibility `filter`. `ModelSelector` accepts the new display-only `visibilityFilter` prop and combines it with its internal recovery filter. The local-agent conversation picker (`LocalAgentModelSelector`) and settings list (`LocalAgentModelList`) bypass the DB-model selector via gateway/session options, so they apply the counterpart `useCherryAILocalAgentModelVisibilityFilter` through `groupLocalAgentModels` (`isManagedCherryLocalAgentModel` matches a whole managed-provider segment in the `providerId`, `providerId:apiModelId` gateway-address, and `gateway-model:` unique-id shapes, plus the address embedded in Pi `provider/model`, DeepSeek Harness JSON `[route, address]`, Qwen `(openai)`-suffixed, and Antigravity `gemini-api://` session ids, while a non-Cherry `cherry-gateway/<provider>:<model>` row stays visible, plus Grok Build's bare `cherry-gateway` launch-binding profile alias, which `useLocalAgentModelSelection` annotates with the bound gateway model's `providerId` so a Cherry-bound alias hides and a non-Cherry-bound one stays visible), a hidden selected gateway model does not reappear as a synthetic row, and the picker capability tags are derived from visible rows only so a tag carried solely by a hidden CherryAI model cannot empty the list.
- `useCherryCloudModelSelectorOffers` suppresses all locked rows (`sign_in` / `subscription` / `amd`), the public-plans fetch, and `canOfferSubscription` when hidden, so no Cherry entry reappears as an offer card. `SubscriptionModelNotice` likewise stays hidden when hidden, since its subscription-only picker would otherwise open empty.
- `CherryCloudModelSelector` hides the whole merged CherryAI group (zero models plus zero actions means the group header is skipped) and suppresses the header/trailing/empty `Subscribe` entry when hidden. The group header gains an `EyeOff` hide button (`selector.cherryai.hide`) that sets the flag; `SubscriptionSettings` (signed-out and signed-in views) gains a `Switch` (`settings.subscription.cherryai_visibility.*`) bound to the same key as the reversible settings-level control.

Backend execution is unchanged: topic-naming fallback to `cherryai::qwen` and other direct service calls still work when hidden; only picker presentation is filtered.

## Alternatives considered

- Reuse DB `user_model.isEnabled` / `isHidden` or provider `isEnabled`: rejected because `reconcileEntitledModels` explicitly forces `isEnabled:true` on every sync, `ProviderService` rejects managed-Cherry mutations, and the seeder self-heals deleted rows. A DB flag would flip back without a reconcile exemption.
- Exempt `isEnabled`-only patches for managed providers and teach reconcile to preserve user intent: rejected because it touches the hot sync path, managed-provider invariants, onboarding fallbacks, and gateway/CLI filtering for a whole-provider kill switch, while the request is specifically about unusable subscription/trial rows in pickers.
- Show CherryAI providers in Model Services with limited edit/disable controls: rejected because it reopens managed-provider editing, deletion, reorder, and API-key guards across `ProviderSettingsPage`, `ProviderList`, and `ProviderService` for a visibility toggle that a persist flag covers with far less blast radius.
- Collapse/group unusable rows instead of hiding: rejected because one collapsed group still occupies selector space and does not satisfy "hidden entries no longer appear".

## Consequences

- Hidden mode removes all CherryAI model rows, locked offer rows, and Subscribe prompts from conversation, agent, profile-pane, and `DefaultModelSelector` pickers; the CherryAI group header disappears with them. Backend model availability and defaults are unaffected.
- The choice persists across restarts and entitlement syncs. Hiding is per-window persist cache shared across windows, not per-account; signing in later does not auto-unhide.
- Hidden CherryAI models stay resolvable: retry-fallback selections that still reference a hidden Cherry model remain valid in Model Settings (no stale prompt), and adding a visible model to a multi-select keeps the hidden CherryAI target in the emitted selection; runtime fallback IDs themselves are untouched.
- Utility-task pickers (`forUtilityTask`) also hide Cherry models for consistency; backend utility execution can still use the built-in model.

## Verification

- Regression — `pnpm vitest run src/renderer/components/cherryCloud/__tests__/useCherryCloudModelSelectorData.test.ts --project renderer`: 16 passed, including the display-only hidden visibilityFilter for conversation and agent policies, resolution of a still-selected hidden model, group drop, and offer/subscription suppression.
- Regression — `pnpm vitest run src/renderer/components/cherryCloud/__tests__/CherryCloudModelSelector.test.tsx --project renderer`: 13 passed, including header hide button persisting the flag, preset-hidden group absence, and multi-select emission preserving a hidden CherryAI selection when a visible model is added.
- Regression — `pnpm vitest run src/renderer/pages/settings/__tests__/SubscriptionSettings.test.tsx --project renderer`: 17 passed, including switch default checked, click persisting hidden, and restore from persisted hidden.
- Regression — `pnpm vitest run src/renderer/components/ModelSelector/__tests__/ModelSelector.test.tsx src/renderer/pages/settings/GeneralSettings/__tests__/GeneralSettings.test.tsx --project renderer`: 54 passed.
- Regression — `pnpm vitest run src/renderer/components/chat/panes/profile --project renderer`: 63 passed across 4 files, covering the profile-pane pickers that now share the visibility rule.
- Regression — `pnpm vitest run src/renderer/components/localAgent/__tests__/LocalAgentModelList.test.tsx --project renderer`: 18 passed, including built-in CherryAI rows (gateway option, session-receipt address, Pi ACP `cherry-gateway/cherryai-subscription:<model>` session row, and Grok Build's bare `cherry-gateway` profile alias) hidden from the local-agent conversation picker and settings list while other models stay selectable, and no capability tag carried solely by a hidden CherryAI model being offered.
- Regression — `pnpm vitest run src/renderer/hooks/agent/__tests__/useLocalAgentModelSelection.test.ts --project renderer`: 32 passed, including the `isManagedCherryLocalAgentModel` table covering Pi slash, DeepSeek Harness JSON, Qwen-suffixed, Antigravity gateway session id shapes, the bare Grok gateway profile alias with bound-provider annotation, plus non-Cherry gateway negatives.
- Regression — `pnpm vitest run src/renderer/components/composer/__tests__/SubscriptionModelNotice.test.tsx --project renderer`: 8 passed, including the notice staying hidden when CherryAI models are hidden in selectors.
- Regression — `pnpm typecheck:web`: passed with no output.
- Regression — `pnpm lint` (`oxlint --deny-warnings` plus `check:case-collisions`): passed.
- Regression — `pnpm check --group repository` and `pnpm check --group i18n` (including a clean-tree `pnpm i18n:sync` over the 4 new keys, 16 fully translated catalogs, and strict unused/hardcoded checks): passed; `pnpm db:migrations:generate` and `pnpm gen:system-provider-ids` produce no diff.
