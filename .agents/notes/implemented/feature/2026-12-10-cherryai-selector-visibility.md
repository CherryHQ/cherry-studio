# Agent Note: Hide built-in CherryAI models from model selectors

Status: implemented

English | [中文](2026-12-10-cherryai-selector-visibility.zh.md)

## Problem

Unsubscribed and signed-out users see built-in CherryAI subscription, trial, and free entries in every conversation and agent model selector (seven rows in the conversation picker, three in the agent picker in the report). The entries cannot be used without signing in or subscribing, so they make model switching error-prone and the "trim the model list" workflow can never complete. The CherryAI providers are intentionally absent from Settings → Model Services search, provider filters, and Agent Services, so there is no existing way to disable them.

A provider-level `isEnabled=false` write is not durable: `CherryCloudService.reconcileEntitledModels` rewrites `isEnabled:true` on every entitlement sync, and the managed-Cherry guards in `ProviderService` reject the mutation.

## Decision

Filtering is UI-level and user-owned, keyed by a renderer persist cache flag:

- New persist key `ui.model_selector.cherryai_hidden: boolean`, default `false`, in `RendererPersistCacheSchema` / `DefaultRendererPersistCache`. It survives restarts via `CacheService` and is independent of server entitlement sync, the seeder self-heal, and DB `isEnabled`/`isHidden`.
- `useCherryCloudModelSelectorPolicy.modelFilter` drops every `isManagedCherryProviderId(model.providerId)` model (both `cherryai` and `cherryai-subscription`) when hidden. Both conversation (`includeAgentOnlyModels=false`) and agent (`true`) pickers flow through this policy via `CherryCloudModelSelector`, as do `DefaultModelSelector` and `useCherryCloudModelSelectorData` consumers.
- `useCherryCloudModelSelectorOffers` suppresses all locked rows (`sign_in` / `subscription` / `amd`), the public-plans fetch, and `canOfferSubscription` when hidden, so no Cherry entry reappears as an offer card.
- `CherryCloudModelSelector` hides the whole merged CherryAI group (zero models plus zero actions means the group header is skipped) and suppresses the header/trailing/empty `Subscribe` entry when hidden. The group header gains an `EyeOff` hide button (`selector.cherryai.hide`) that sets the flag; `SubscriptionSettings` (signed-out and signed-in views) gains a `Switch` (`settings.subscription.cherryai_visibility.*`) bound to the same key as the reversible settings-level control.

Backend execution is unchanged: topic-naming fallback to `cherryai::qwen` and other direct service calls still work when hidden; only picker presentation is filtered.

## Alternatives considered

- Reuse DB `user_model.isEnabled` / `isHidden` or provider `isEnabled`: rejected because `reconcileEntitledModels` explicitly forces `isEnabled:true` on every sync, `ProviderService` rejects managed-Cherry mutations, and the seeder self-heals deleted rows. A DB flag would flip back without a reconcile exemption.
- Exempt `isEnabled`-only patches for managed providers and teach reconcile to preserve user intent: rejected because it touches the hot sync path, managed-provider invariants, onboarding fallbacks, and gateway/CLI filtering for a whole-provider kill switch, while the request is specifically about unusable subscription/trial rows in pickers.
- Show CherryAI providers in Model Services with limited edit/disable controls: rejected because it reopens managed-provider editing, deletion, reorder, and API-key guards across `ProviderSettingsPage`, `ProviderList`, and `ProviderService` for a visibility toggle that a persist flag covers with far less blast radius.
- Collapse/group unusable rows instead of hiding: rejected because one collapsed group still occupies selector space and does not satisfy "hidden entries no longer appear".

## Consequences

- Hidden mode removes all CherryAI model rows, locked offer rows, and Subscribe prompts from conversation, agent, and `DefaultModelSelector` pickers; the CherryAI group header disappears with them. Backend model availability and defaults are unaffected.
- The choice persists across restarts and entitlement syncs. Hiding is per-window persist cache shared across windows, not per-account; signing in later does not auto-unhide.
- Retry-fallback selections that still reference a hidden Cherry model now resolve as stale in Model Settings, prompting reselection; runtime fallback IDs themselves are untouched.
- Utility-task pickers (`forUtilityTask`) also hide Cherry models for consistency; backend utility execution can still use the built-in model.

## Verification

- Regression — `pnpm vitest run src/renderer/components/cherryCloud/__tests__/useCherryCloudModelSelectorData.test.ts --project renderer`: 15 passed, including hidden-modelFilter for conversation and agent policies, group drop, and offer/subscription suppression.
- Regression — `pnpm vitest run src/renderer/components/cherryCloud/__tests__/CherryCloudModelSelector.test.tsx --project renderer`: 12 passed, including header hide button persisting the flag and preset-hidden group absence.
- Regression — `pnpm vitest run src/renderer/pages/settings/__tests__/SubscriptionSettings.test.tsx --project renderer`: 17 passed, including switch default checked, click persisting hidden, and restore from persisted hidden.
- Regression — `pnpm vitest run src/renderer/components/ModelSelector/__tests__/ModelSelector.test.tsx src/renderer/pages/settings/GeneralSettings/__tests__/GeneralSettings.test.tsx --project renderer`: 54 passed.
- Regression — `pnpm typecheck:web`: passed with no output.
- Regression — `pnpm lint` (`oxlint --deny-warnings` plus `check:case-collisions`): passed.
