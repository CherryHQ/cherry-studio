# Agent Note: Isolate volatile composer subscriptions behind leaf boundaries

Status: implemented

English | [中文](2026-12-26-composer-volatile-subscription-isolation.zh.md)

## Problem

Even after [keeping streaming replies out of agent composer props](../../archived/bug-fix/2026-12-25-agent-composer-streaming-rerender.md), dynamic context-usage updates, Cherry Cloud availability checks, and ACP local-agent session pushes still re-rendered or flickered the composer during generation across four coupled paths:

1. **Home & Agent composer-slot prop drilling**: `ChatContent` derived `contextUsage`, `lastUsedModelId`, `lastUsedModelPending`, `providerQuotaExhausted`, `suggestSubscriptionModel`, and per-turn `chatTarget` (`parentAnchorId: activeNodeId`) and drilled them—together with the whole `topic` entity, `assistantContext`, and `providers`—through `ChatComposerSlot` into `ChatPlacementComposer` and `ComposerSurfaceRuntime`. Likewise, `AgentChat` and `SelectionAgentConversation` drilled `session`, `activeAgent`, `activeModel`, `workspaceWarning`, `providerQuotaExhausted`, `suggestSubscriptionModel`, `queuedSessionDeliveries`, and `promptSuggestionMessages` through `AgentComposerSlot`, defeating `React.memo` on entity refreshes and per-turn updates.
2. **Cherry Cloud transient availability flicker & redundant broadcasts**: Whenever `availabilityFreshness !== 'fresh'`, `useCherryCloudQuotaExhaustion` returned `{ reason: 'unknown' }`. Although `quotaBlocksSend` already ignored `'unknown'`, `AgentComposer` and `ChatComposer` still mounted `<CherryCloudQuotaNotice />` above the input bar (flashing a loading/switch-model banner). Meanwhile, `useCherryCloudModelAvailability` (`src/renderer/hooks/useCherryCloudModelAvailability.ts`) revalidated on window focus, and `@ref src/main/services/cherryCloud/CherryCloudService.ts#CherryCloudService` incremented `revision` and broadcast `cherry_cloud.account_changed` even when the synced snapshot had not changed.
3. **ACP local-agent churn & whole-snapshot subscriptions**: `@ref src/main/ai/agentSession/AgentSessionRuntimeService.ts#AgentSessionRuntimeService` cleared `agent.session.context_usage.${sessionId}` before refreshing on same-model reconnects and rebroadcast identical `local-session-info` payloads without deduplication; `@ref src/main/ai/runtime/acp/AcpConnection.ts#AcpConnection` emitted unchanged `usage`/`cost` readings with fresh `usageRevision`/`reportedAt` values that bypassed `CacheService.isEqual`; and `AgentChat`/`AgentComposerInner` subscribed to the whole `useLocalAgentSessionInfo` snapshot while passing `localView` into `sendAccessory`.
4. **Render-prop identity coupling in compact layout measurement**: `ComposerSurfaceRuntime` tracked render-prop function identities (`sendAccessory`, `renderCompactControls`, `renderPrimaryAction` on `ComposerSurfaceProps` in `src/renderer/components/composer/ComposerSurfaceRuntime.tsx`) in `compactMeasurementInputsRef`, so unrelated re-renders or inline closures (such as `renderMinimalPrimaryAction`) triggered `requestCompactMeasurement()` and transient compact-mode layout flips.

## Current behavior and evidence

Before this change, each volatile boundary crossed memoized composer shells and produced unnecessary renders or visual layout jumps:

| Path | Observed pre-fix behavior | Root cause |
| --- | --- | --- |
| Home & Agent composer slots | Every `contextUsage` transition, `activeNodeId`/`chatTarget` change, topic/session metadata refresh, or notice flip re-rendered `ChatComposerSlot` / `AgentComposerSlot` and their composer trees. | `ChatComposerSlot` and `AgentComposerSlot` received volatile derived state (`contextUsage`, `chatTarget`, `providerQuotaExhausted`, `suggestSubscriptionModel`, `lastUsedModel*`, `queuedSessionDeliveries`, `promptSuggestionMessages`) and whole entities (`topic`, `session`, `activeAgent`, `activeModel`, `assistantContext`, `providers`). |
| Cherry Cloud models in Chat & Agent | Input bar flashed a loading/switch-model `<CherryCloudQuotaNotice />` banner during background syncs or focus changes. | Composers mounted `<CherryCloudQuotaNotice />` for `reason === 'unknown'`; SWR revalidated on focus; `syncEntitledModels()` broadcast on identical snapshots. |
| ACP local-agent sessions | Reconnects, idle disconnects, and unchanged `usage`/`cost` heartbeats reset context usage or re-rendered `AgentChat` and `AgentComposerInner`. | `observeConnection` cleared `context_usage` unconditionally; `publishLocalSessionInfo` and `AcpConnection` lacked equality deduplication; renderer shells subscribed to the full `LocalAgentSessionView`. |
| Compact composer presentation | Unrelated parent re-renders re-ran `requestCompactMeasurement()` and risked transient compact/regular layout flips. | `compactMeasurementInputsRef` compared render-prop function references instead of observing rendered `[data-composer-actions]` pixel width. |

## Bounded context and domain model

Composer volatility spans three collaborating contexts that must remain decoupled at shell boundaries:

```mermaid
flowchart LR
  subgraph Main["1. Main-Process Producers"]
    CC["CherryCloudService"]
    ASR["AgentSessionRuntimeService"]
    ACP["AcpConnection"]
  end
  subgraph Stores["2. Leaf Subscription Stores"]
    CCU["ChatComposerStateProvider"]
    ACS["AgentComposerStateProvider"]
    LSI["useLocalAgentSessionInfoSelector"]
    CCM["useCherryCloudModelAvailability"]
  end
  subgraph UI["3. Composer Shells & Leaf Islands"]
    SHELL["ChatComposerSlot / AgentComposerSlot / ComposerSurfaceRuntime"]
    LEAVES["ChatComposerContextUsage / ChatComposerNotices / AgentComposerNotices / AgentComposerModelAccessory"]
    MEASURE["useCompactComposerPresentation (ResizeObserver)"]
  end

  CC -- "deduped receipt" --> CCM
  ACP -- "deduped usage/cost" --> ASR
  ASR -- "deduped session_updated" --> LSI
  CCU --> LEAVES
  ACS --> LEAVES
  LSI -- "narrow slice" --> SHELL
  LSI --> LEAVES
  CCM -- "confirmed obstacle only" --> LEAVES
  LEAVES -. "DOM width only" .-> MEASURE
```

- **Volatile reading**: High-frequency or asynchronous runtime state (`contextUsage`, Cherry Cloud availability freshness, ACP `LocalAgentSessionView`, streaming live replies) whose changes must not invalidate the rich-text editor shell.
- **Leaf island**: A narrow child component (`ChatComposerContextUsage`, `AgentComposerModelAccessory`, `CherryCloudQuotaNotice`) that subscribes directly to its volatile reading and owns only its local DOM subtree.
- **Stable composer shell**: High-level containers (`ChatContent`, `ChatComposerSlot`, `AgentChat`, `AgentComposerInner`, `ComposerSurfaceRuntime`) that pass only stable callbacks and structural identifiers across memoized boundaries.

## Ownership and boundaries

- **Home Chat composer state store (`src/renderer/components/composer/variants/chat/ChatComposerStateContext.tsx`: `ChatComposerStateProvider`, `useChatComposerStateSelector`, `useChatComposerStateStore`, `useChatContextUsage`)**: Sole transport for Home Chat's `contextUsage`, `lastUsedModelId`, `lastUsedModelPending`, `providerQuotaExhausted`, `suggestSubscriptionModel`, `chatTarget`, `assistantContext`, and `providers`. `ChatComposerSlot` accepts only primitive IDs (`topicId`, `assistantId`) and shell/wire callbacks.
- **Agent composer state store (`src/renderer/components/composer/variants/agent/AgentComposerStateContext.tsx`: `AgentComposerStateProvider`, `useAgentComposerStateSelector`)**: Sole transport for `session`, `activeAgent`, `activeModel`, `workspaceWarning`, `suggestSubscriptionModel`, `providerQuotaExhausted`, `queuedSessionDeliveries`, and `promptSuggestionMessages`. `AgentComposerSlot` accepts only primitive IDs (`sessionId`, `agentId`, `agentType`) and shell/editing callbacks.
- **ACP local-agent selector (`@ref src/renderer/hooks/agent/useLocalAgentSessionInfo.ts#useLocalAgentSessionInfoSelector`)**: Sole subscription boundary for `LocalAgentSessionView` slices in `AgentChat`, `AgentComposerInner`, and `AgentComposerModelAccessory`. Whole-snapshot `useLocalAgentSessionInfo` is prohibited inside composer/page shells.
- **Cherry Cloud availability & quota banner (`src/renderer/hooks/useCherryCloudModelAvailability.ts`, `@ref src/main/services/cherryCloud/CherryCloudService.ts#CherryCloudService`)**: `CherryCloudService.syncEntitledModels()` owns snapshot deduplication before publishing `cherry_cloud.account_changed`; `AgentComposer` and `ChatComposer` own gating `<CherryCloudQuotaNotice />` strictly to confirmed non-`unknown` obstacles.
- **ACP runtime usage & session deduplication (`@ref src/main/ai/agentSession/AgentSessionRuntimeService.ts#AgentSessionRuntimeService`, `@ref src/main/ai/runtime/acp/AcpConnection.ts#AcpConnection`)**: `AcpConnection` deduplicates unchanged `usage`/`cost` notifications and guards empty `contextUsageModel` invalidation; `AgentSessionRuntimeService` deduplicates `publishLocalSessionInfo` and preserves cached `context_usage` across same-model reconnects and idle disconnects.
- **Compact layout measurement (`@ref src/renderer/components/composer/useCompactComposerPresentation.ts#useCompactComposerPresentation`, `ComposerSurfaceRuntime`)**: Measurement responds to actual DOM/pixel changes (`[data-composer-actions]` `ResizeObserver`, editor text/frame mutations), never JavaScript closure identity of render props.
- **Static boundary enforcement (`scripts/lint/composer-boundaries.mjs` wired in `oxlint.config.mts`)**: Oxlint plugin `composer-boundaries` mechanically rejects regressions across all guarded composer and page shell files.

## Invariants

- **Leaf & slot isolation for Home and Agent composer state**: `ChatContent` publishes conversation-derived state through `ChatComposerStateProvider` and passes only primitive `topicId`/`assistantId` to `ChatComposerSlot` (dynamic `contextUsage` updates, topic renames, and per-turn `chatTarget` reads produce zero `ChatPlacementComposer` re-renders, while error notices isolate inside `ChatComposerNotices`). `AgentChat` and `SelectionAgentConversation` publish session-derived state through `AgentComposerStateProvider` and pass only primitive `sessionId`/`agentId`/`agentType` to `AgentComposerSlot`, while quota/suggestion notices isolate inside `AgentComposerNotices`.
- **No speculative Cherry Cloud quota banner**: `useCherryCloudQuotaExhaustion` states with `reason === 'unknown'` neither disable send nor mount `<CherryCloudQuotaNotice />`, and identical `syncEntitledModels()` results keep `revision` unchanged without broadcasting `cherry_cloud.account_changed`.
- **Selector bail-out before React state commit**: `useLocalAgentSessionInfoSelector` compares the projected slice against a committed ref via `equalityFn` (`isEqual` by default) before calling `setState`, producing zero re-renders on identical broadcasts or unselected field mutations.
- **Same-model ACP context preservation & dedup**: Reconnecting to the same model or entering idle disconnect preserves `agent.session.context_usage.${sessionId}`, duplicate `publishLocalSessionInfo` payloads broadcast once, and unchanged `usage`/`cost` frames do not bump `usageRevision`/`reportedAt`.
- **DOM-driven compact measurement**: `ComposerSurfaceRuntime` never triggers `requestCompactMeasurement()` solely because a render-prop closure identity changed; `[data-composer-actions]` width changes are observed via `ResizeObserver`.
- **Mechanical lint guardrails**: `composer-boundaries/no-volatile-composer-props`, `no-inline-surface-render-props`, `no-memo-defeated-props`, and `no-unselected-volatile-subscriptions` pass with zero warnings across guarded files.

## Lifecycle, failure, and recovery

- **External store mount & update (`ChatComposerStateProvider` / `AgentComposerStateProvider`)**: Store instances are created once per provider mount via `useState` and synchronized in `useLayoutEffect` with equality bail-out. `ChatComposer` reads `chatTarget` imperatively via `useChatComposerStateStore()?.getSnapshot().chatTarget` at send time (zero subscriptions), and standalone callers of `ChatComposer` or `AgentComposer` without a provider still fall back cleanly to explicit prop overrides.
- **Cherry Cloud sync failure or stale snapshot**: When a background sync fails or has not completed (`availabilityFreshness !== 'fresh'`), the composer stays interactive without flashing `<CherryCloudQuotaNotice />`. Once a settled snapshot confirms an actionable obstacle (such as `quota_exhausted`), send is blocked and the banner renders immediately. Window-focus changes do not re-trigger background model syncs (`revalidateOnFocus: false`).
- **ACP reconnect, idle disconnect, and scope switch**: `resetConnectionRuntimeState(..., { preserveContextUsage: true })` retains cached `context_usage` during same-model reconnects and idle disconnects, while model switches or full session teardown still clear stale usage. On `sessionId`/`bindingKey` change in `useLocalAgentSessionInfoSelector`, scope comparison resets the returned slice immediately without leaking the previous session's value.
- **Compact ResizeObserver lifecycle**: `useCompactComposerPresentation` attaches and disconnects the `[data-composer-actions]` `ResizeObserver` alongside editor observation and skips measurements while IME composition (`isComposing()`) is active.

## Falsifiable assumptions and revisit conditions

- **Assumption 1**: Dynamic `contextUsage` updates in Home Chat do not alter `ChatComposerSlot` height or require parent-level layout recalculation. *Revisit if* the context meter ever moves outside the fixed-height accessory row or toggles visibility of a multi-line banner.
- **Assumption 2**: Treating `availabilityFreshness !== 'fresh'` (`reason === 'unknown'`) as non-blocking without a banner is preferable to warning during transient network/startup checks because server-side enforcement still guards actual requests. *Revisit if* product requirements explicitly demand an inline "verifying quota" indicator before first send.
- **Assumption 3**: Hard-coded allowlists in `scripts/lint/composer-boundaries.mjs` (`COMPOSER_SHELL_COMPONENTS`, `VOLATILE_COMPOSER_PROPS`, `SHELL_OWNERS`) cover the hot-path composer tree without unacceptable false positives. *Revisit when* new composer shell variants, volatile hooks, or slot wrappers are introduced and must be added to the plugin registries.

## Alternatives considered

- **Keeping `contextUsage` and `localView` as props while adding more `React.memo` wrappers**: Rejected because `sendAccessory` and composer shells still re-render whenever volatile props change, and inline closures silently defeat `React.memo`.
- **Keeping `<CherryCloudQuotaNotice />` mounted for `reason: 'unknown'` with a debounce timer**: Rejected because transient background sync failures would still couple unconfirmed freshness to composer height jumps even though sending is not blocked.
- **Enforcing a global max-props rule across all React components**: Rejected because it would produce noisy false positives on non-hot-path forms instead of targeting volatile composer and slot boundaries directly.

## Decision

Move volatile composer inputs behind leaf subscription boundaries, deduplicate unchanged main-process broadcasts, suppress non-actionable transient banners, decouple compact layout measurement from render-prop identities, and enforce the boundaries in Oxlint:

- Provide Home Chat conversation-derived state via `ChatComposerStateProvider` (`src/renderer/components/composer/variants/chat/ChatComposerStateContext.tsx`) consumed inside `ChatComposerContextUsage`, `ChatComposerNotices`, and `ChatComposerInner` (with imperative `chatTarget` lookup at send time), and provide Agent session-derived state via `AgentComposerStateProvider` (`src/renderer/components/composer/variants/agent/AgentComposerStateContext.tsx`) consumed inside `AgentComposerNotices` and `AgentComposer`, stripping volatile, business-logic, and whole-entity props from both `ChatComposerSlot` and `AgentComposerSlot`.
- Render `<CherryCloudQuotaNotice />` in `AgentComposer` and `ChatComposer` only for confirmed non-`unknown` obstacles, disable SWR `revalidateOnFocus` in `useCherryCloudModelAvailability` (`src/renderer/hooks/useCherryCloudModelAvailability.ts`), and skip `publishAccountReceipt('models')` in `@ref src/main/services/cherryCloud/CherryCloudService.ts#CherryCloudService` when `modelFact` and `accountFact` are deeply equal.
- Add `@ref src/renderer/hooks/agent/useLocalAgentSessionInfo.ts#useLocalAgentSessionInfoSelector` (with ref-checked `isEqual` bail-out before `setState`) so `AgentChat` and `AgentComposerInner` subscribe only to narrow slices, move local-agent model and thought controls into the `AgentComposerModelAccessory` leaf so `sendAccessory` no longer depends on `localView`, preserve cached `context_usage` across same-model reconnects/idle disconnects and deduplicate `publishLocalSessionInfo` in `@ref src/main/ai/agentSession/AgentSessionRuntimeService.ts#AgentSessionRuntimeService`, and deduplicate unchanged ACP `usage`/`cost` events in `@ref src/main/ai/runtime/acp/AcpConnection.ts#AcpConnection`.
- Remove render-prop identity checks from `ComposerSurfaceRuntime`'s `compactMeasurementInputsRef`, observe `[data-composer-actions]` pixel width via `ResizeObserver` in `@ref src/renderer/components/composer/useCompactComposerPresentation.ts#useCompactComposerPresentation`, and memoize `AgentComposer`'s `renderMinimalPrimaryAction`, `renderAboveControls`, and `renderBelowControls`.
- Add the `composer-boundaries` Oxlint plugin (`scripts/lint/composer-boundaries.mjs`) enforcing `no-volatile-composer-props`, `no-inline-surface-render-props`, `no-memo-defeated-props`, and `no-unselected-volatile-subscriptions`.

## Compatibility and migration

- Standalone callers of `ChatComposer` and `AgentComposer` (including unit tests and non-Home embeddings) remain backwards compatible: explicit props (`contextUsage`, `providerQuotaExhausted`, `suggestSubscriptionModel`, `lastUsedModelId`, `chatTarget`, `sessionOverride`, `resolvedAgent`, `resolvedModel`, etc.) continue to override the external stores when provided.
- `useLocalAgentSessionInfo` remains exported as a thin wrapper over `useLocalAgentSessionInfoSelector` for non-shell consumers, while composer and page shells are migrated to narrow selectors and guarded by `composer-boundaries/no-unselected-volatile-subscriptions`.
- No database schema, preference key, or IPC wire-format migration is required.

## Consequences

Dynamic context-usage readings in Home Chat, unchanged Cherry Cloud syncs, and unchanged or unrelated ACP session updates no longer re-render composer shells or trigger spurious compact-layout measurements. Future changes that attempt to drill volatile conversation state into composer slots, pass inline closures to `ComposerSurface` render props or memoized slots, or call whole-snapshot volatile hooks in composer shells are rejected mechanically by `pnpm lint`. New composer shells or volatile hooks must be registered in `scripts/lint/composer-boundaries.mjs` to stay covered.

## Verification

- Regression — `src/renderer/pages/home/__tests__/ChatContent.test.tsx`: dynamic `contextUsage` transitions (`null` -> `42` -> `57` -> `'pending'` -> `null`) and topic metadata refreshes update leaf islands with zero additional `ChatPlacementComposer` renders.
- Regression — `src/renderer/pages/home/__tests__/ChatComposerSlot.test.tsx`, `src/renderer/pages/agents/__tests__/AgentComposerSlot.test.tsx`, & `ClaudeCodeDownloadStatus.test.tsx`: slot shells render with primitive IDs and shell callbacks only, without business-entity or volatile props.
- Regression — `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` & `ChatComposer.test.tsx`: `{ reason: 'unknown', state: 'loading' }` neither disables sending nor renders a `<CherryCloudQuotaNotice />` banner, while confirmed `quota_exhausted` still blocks sending and renders the notice.
- Regression — `src/renderer/hooks/agent/__tests__/useLocalAgentSessionInfo.test.ts`: identical `session_updated` events and changes to unselected fields produce zero re-renders.
- Regression — `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`: a second identical `syncEntitledModels()` call keeps `revision` unchanged and does not broadcast `cherry_cloud.account_changed`.
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: `resetConnectionRuntimeState(..., { preserveContextUsage: true })` preserves `agent.session.context_usage.*` and duplicate `publishLocalSessionInfo` calls broadcast once.
- Regression — `scripts/lint/__tests__/composer-boundaries.test.ts` (4/4) and `oxlint --deny-warnings` across 469 guarded files (0 warnings, 0 errors); `pnpm typecheck:web`, `pnpm typecheck:node`, and `pnpm docs:check` passed.
