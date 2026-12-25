# Agent Note: Isolate volatile composer subscriptions behind leaf boundaries

Status: implemented

English | [中文](2026-12-26-composer-volatile-subscription-isolation.zh.md)

## Problem

Even after [keeping streaming replies out of agent composer props](2026-12-25-agent-composer-streaming-rerender.md), dynamic context-usage updates, Cherry Cloud availability checks, and ACP local-agent session pushes still re-rendered or flickered the composer during generation:

- In Home Chat, `ChatContent` derived `contextUsage` from `runtime.activeLiveReply ?? savedReply` and drilled it through `ChatComposerSlot`, `ChatComposerRoot`, `ChatComposerInner`, and `sendAccessory` into `ComposerSurfaceRuntime`, re-rendering the entire composer tree on each step usage transition.
- In Agent and Home Chat with Cherry Cloud models, `useCherryCloudQuotaExhaustion` returned `{ reason: 'unknown' }` whenever `availabilityFreshness !== 'fresh'`; although `quotaBlocksSend` already ignored `'unknown'`, both composers still mounted `<CherryCloudQuotaNotice />` above the input bar (flashing a loading/switch-model banner). `useCherryCloudModelAvailability` also revalidated on window focus and `CherryCloudService.syncEntitledModels()` incremented `revision` and broadcast `cherry_cloud.account_changed` even when the model/account snapshot had not changed.
- In ACP local-agent sessions, `AgentSessionRuntimeService.observeConnection` cleared `agent.session.context_usage.${sessionId}` before refreshing it on same-model reconnects, `publishLocalSessionInfo` rebroadcast identical views without deduplication, `AcpConnection` emitted unchanged `usage`/`cost` readings with fresh `usageRevision`/`reportedAt` timestamps that bypassed `CacheService.isEqual`, and `AgentChat`/`AgentComposerInner` subscribed to the full `useLocalAgentSessionInfo` snapshot and passed `localView` into `sendAccessory`.
- `ComposerSurfaceRuntime` tracked render-prop function identities (`sendAccessory`, `renderCompactControls`, `renderPrimaryAction`) in `compactMeasurementInputsRef`, so unrelated re-renders or inline closures (such as `renderMinimalPrimaryAction`) triggered `requestCompactMeasurement()` and transient compact-mode layout flips.

## Decision

Move volatile composer inputs behind leaf subscription boundaries, deduplicate unchanged main-process broadcasts, suppress non-actionable transient banners, and enforce the boundaries in Oxlint:

- Provide Chat context usage via `ChatContextUsageProvider` (a reference-stable external store in `src/renderer/components/composer/variants/chat/ChatContextUsageContext.tsx`) consumed inside the `ChatComposerContextUsage` leaf instead of passing `contextUsage` through `ChatComposerSlot`.
- Render `<CherryCloudQuotaNotice />` in `AgentComposer` and `ChatComposer` only for confirmed non-`unknown` obstacles, disable SWR `revalidateOnFocus` in `useCherryCloudModelAvailability`, and skip `publishAccountReceipt('models')` in `CherryCloudService.syncEntitledModels()` when `modelFact` and `accountFact` are unchanged.
- Add `useLocalAgentSessionInfoSelector` (with ref-checked `isEqual` bail-out before `setState`) so `AgentChat` and `AgentComposerInner` subscribe only to narrow slices, move local-agent model and thought controls into the `AgentComposerModelAccessory` leaf so `sendAccessory` no longer depends on `localView`, preserve cached `context_usage` across same-model reconnects/idle disconnects in `AgentSessionRuntimeService`, deduplicate `publishLocalSessionInfo`, and deduplicate unchanged ACP `usage`/`cost` events in `AcpConnection`.
- Remove render-prop identity checks from `ComposerSurfaceRuntime`'s `compactMeasurementInputsRef`, observe `[data-composer-actions]` width directly in `useCompactComposerPresentation`, and memoize `AgentComposer`'s `renderMinimalPrimaryAction`, `renderAboveControls`, and `renderBelowControls`.
- Add the `composer-boundaries` Oxlint plugin (`scripts/lint/composer-boundaries.mjs`) enforcing `no-volatile-composer-props`, `no-inline-surface-render-props`, `no-memo-defeated-props`, and `no-unselected-volatile-subscriptions`.

## Alternatives considered

- Keeping `contextUsage` and `localView` as props while adding more `React.memo` wrappers: `sendAccessory` and composer shells still re-render whenever volatile props change, and inline closures silently defeat `memo`.
- Keeping `<CherryCloudQuotaNotice />` mounted for `reason: 'unknown'` with a debounce timer: still couples transient availability freshness to composer height changes after a failed background sync instead of treating unconfirmed freshness as non-blocking.
- Enforcing a global max-props count across all components: would trigger noisy false positives on existing non-hot-path forms instead of targeting volatile composer/slot boundaries directly.

## Consequences

Dynamic context-usage readings in Home Chat, unchanged Cherry Cloud syncs, and unchanged or unrelated ACP session updates no longer re-render composer shells or trigger spurious compact-layout measurements. Standalone callers of `ChatComposer` can still pass an explicit `contextUsage` prop override, while `ChatContent` uses `ChatContextUsageProvider`. Future changes that attempt to drill volatile conversation state into composer slots, pass inline closures to `ComposerSurface` render props or memoized slots, or call whole-snapshot volatile hooks in composer shells are rejected by `pnpm lint`.

## Verification

- Regression — `src/renderer/pages/home/__tests__/ChatContent.test.tsx`: dynamic `contextUsage` transitions (`null` -> `42` -> `57` -> `'pending'` -> `null`) update the leaf meter with zero additional `ChatPlacementComposer` renders.
- Regression — `src/renderer/components/composer/variants/__tests__/AgentComposer.test.tsx` & `ChatComposer.test.tsx`: `{ reason: 'unknown', state: 'loading' }` neither disables sending nor renders a `<CherryCloudQuotaNotice />` banner, while confirmed `quota_exhausted` still blocks sending and renders the notice.
- Regression — `src/renderer/hooks/agent/__tests__/useLocalAgentSessionInfo.test.ts`: identical `session_updated` events and changes to unselected fields produce zero re-renders.
- Regression — `src/main/services/cherryCloud/__tests__/CherryCloudService.test.ts`: a second identical `syncEntitledModels()` call keeps `revision` unchanged and does not broadcast `cherry_cloud.account_changed`.
- Regression — `src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.test.ts`: `resetConnectionRuntimeState(..., { preserveContextUsage: true })` preserves `agent.session.context_usage.*` and duplicate `publishLocalSessionInfo` calls broadcast once.
- Regression — `scripts/lint/__tests__/composer-boundaries.test.ts` (4/4) and `oxlint --deny-warnings` across 469 guarded files (0 warnings, 0 errors); `pnpm typecheck:web`, `pnpm typecheck:node`, and `pnpm docs:check` passed.
