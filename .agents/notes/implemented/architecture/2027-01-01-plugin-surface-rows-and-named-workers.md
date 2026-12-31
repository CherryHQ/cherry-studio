# Agent Note: Structured plugin surface rows and placement-decoupled named Workers

Status: implemented

English | [中文](2027-01-01-plugin-surface-rows-and-named-workers.zh.md)

## Problem

Plugin authors building desktop integrations previously hit two structural rigidities in Cherry Studio's surface architecture:

1. **Host chrome leaked into generic GenUI documents.** An Overview entry wanting a single clickable row with an icon, title, subtitle, trailing totals, hover preview, and compact menu (such as Git's Changes row) had to opt into `summaryInline`, bypass `OverviewSection`, and hand-assemble a row out of generic `ui.Row`, `ui.Button`, `ui.Icon`, and `ui.Text` primitives. Because plugins cannot track private host spacing or typography classes, the row drifted from adjacent host rows (`4px` icon-to-title gap instead of `8px`, `text-xs` label beside `text-[13px]` section titles, and `2px` icon stroke weight instead of `1.5px`).
2. **Interactive Web Workers were hardcoded to two UI slot names.** [workerSlots.ts](../../../../packages/agent-plugin-format/src/workerSlots.ts) froze `['summary', 'header']` directly into the package manifest schema, archive file paths, signed capability digest order, snapshot shape (`viewProps.summary` / `viewProps.header`), and main/renderer routing. Opening Worker support in another host placement (such as `settings.section`) or contributing two independent interactive blocks in one placement previously required changing the archive format, SDK, signing digest, and host publication pipeline together.

## Current behavior and evidence

- **Shared compact Overview row anatomy and structured `summaryRow` contract.** `@cherrystudio/ui`'s [Item](../../../../packages/ui/src/components/primitives/item.tsx) primitive now exposes `size="compact"` (`itemVariants`) and `ItemMedia variant="icon-compact"`, encoding `min-h-7`, `px-3` outer inset (`12px` content inset, `13px` bordered inset), `gap-2` (`8px`), and `14px` / `1.5` stroke muted icons. [OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx), the Workspace row in [AgentSessionDetailsSections](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionDetailsSections.tsx), host fallback [AgentSessionChangesSummary](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionChangesSummary.tsx), and host-rendered plugin `summaryRow` in [PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx) all share this visual spec. Official Git ([changesSummary.tsx](../../../../plugins/vcs/src/server/changesSummary.tsx)) now publishes via `summaryRow`, aligning pixel-for-pixel with adjacent Overview rows in light and dark themes.
- **Placement-agnostic `workers.protocol = 2` and host `PLACEMENT_POLICIES`.** [extension.ts](../../../../packages/agent-plugin-format/src/extension.ts), [archive.ts](../../../../packages/agent-plugin-format/src/archive.ts), [manifest.ts](../../../../packages/agent-plugin-format/src/manifest.ts), and [trust.ts](../../../../src/main/features/plugins/package/official/trust.ts) support both `protocol = 1` (legacy `{ summary, header }` with byte-identical v1 capability digest) and `protocol = 2` (named `views[]` under `./com.cherryai.studio/workers/<viewId>.mjs` with sorted `id` capability digest). Host placement rules live centrally in [surfacePlacements.ts](../../../../src/shared/utils/surfacePlacements.ts), while [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts), [surfaceBindings](../../../../src/main/services/plugins/surfaceBindings.ts), [SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts), [PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx), [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx), and [surfaceModule](../../../../src/renderer/components/plugins/surfaceModule.tsx) route by `contributionId` and enforce `PLACEMENT_POLICIES`. Official GitHub ([plugins/github](../../../../plugins/github/plugin.json)) now runs `ReviewSummary.tsx` as `workers.protocol = 2` (`viewId: 'pr-review-list'`).
- **Overlapping decisions reconciled:**
  - [Slot Web Workers](./2026-12-27-plugin-slot-web-worker.md) — partial replacement: `workers.protocol = 2` replaces slot-keyed `workers: { summary, header }` packaging and routing with placement-independent named Worker views, while preserving verified-official trust admission, 512 KiB per-bundle cap, 8-Worker per-renderer cap, static fallback, and mount/generation isolation.
  - [GenUI Live Views](./2026-12-27-gen-ui-live-views.md) — still valid: React root retention, single-target gestures, frame bounds, and local-state isolation remain unchanged.
  - [Host Layout Constraints for GenUI](./2026-12-31-gen-ui-slot-layout.md) — partial replacement: `badge`, `inline`, and `flow` layouts remain active for GenUI canvases and legacy `summaryInline` compatibility, while structured `summaryRow` / `row` contributions move Overview row chrome back into host `@cherrystudio/ui` primitives.
  - [Plugin Slot Interactions](./2026-12-31-plugin-slot-interactions.md) and [Plugin Authoring and Publication](./2026-12-31-plugin-authoring-and-publication.md) — still valid: action/command validation, draft preservation, and shared CLI/registry/host validation remain authoritative and now cover `contributionId` channels and `workers.protocol = 2`.

## Bounded context and domain model

The architecture separates three orthogonal concepts instead of folding them into one slot enum:

| Concept | Identity and lifetime | Responsibility |
| --- | --- | --- |
| Placement | Stable host location ID (`agent.session.badge`, `agent.overview`, `agent.header`, `settings.section`) owned by the host | Declares which surface kinds are accepted, whether interactive Workers are allowed, and layout/visual chrome rules. |
| Surface Contribution | `(pluginId, generation, contributionId)` registered by the plugin server in `setup(ctx)` | Declares `placement`, `kind` (`row`, `section`, `badge`, `action`, `canvas`), optional `replaces`, and optional `viewId`. Multiple contributions per plugin and placement are distinct identities. |
| Named Worker View | `(pluginId, generation, viewId)` declared in the verified package manifest (`workers.protocol = 2`) | A self-contained browser Web Worker bundle (`./com.cherryai.studio/workers/<viewId>.mjs`) that computes GenUI frames from serializable props. Independent of placement names. |
| Structured Surface Row | A host-owned Overview row projection (`icon`, `title`, `subtitle`, `trailing`, `actionRef`, `hint`, `menu`) | Carries semantic fields only; the host renders padding, icon slot, gap, typography, hover state, tooltip, and compact menu via `@cherrystudio/ui`. |
| Placement Policy | Host-side static rule table (`PLACEMENT_POLICIES`) indexed by `placement` | Authorizes allowed `kind` values and `allowWorker` per placement without altering package format or signatures when new placements open. |

## Ownership and boundaries

| Owner | Responsibility |
| --- | --- |
| `@cherrystudio/ui` | Owns compact desktop row primitives (`Item size="compact"`, `ItemMedia variant="icon-compact"`, exported `itemVariants` / `itemMediaVariants`) and shared `Icon` tokens so host rows, fallback rows, and structured plugin rows share one visual source of truth. |
| `@cherrystudio/agent-plugin-format` & `@cherrystudio/plugin-cli` | Validate both `workers.protocol = 1` (legacy `{ summary, header }`) and `workers.protocol = 2` (named `views[]`) archives, enforce path prefix, bundle size, and entry-count limits, and emit canonical capability inputs independent of UI placement names. |
| `@cherrystudio/protocol` & `@cherrystudio/plugin-sdk` | Define typed `SurfaceRowData`, `SurfacePlacement`, `SurfaceContributionKind`, `SurfacePlacementContribution`, `SurfaceContributionSnapshotData`, and `SurfaceChannel` contracts. Never expose host CSS classes or raw DOM props. |
| Main process ([SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts), [trust.ts](../../../../src/main/features/plugins/package/official/trust.ts), [runtime.ts](../../../../src/main/features/plugins/package/official/runtime.ts)) | Admits verified Worker bundles by `viewId`, computes protocol-versioned capability digests, enforces host `PLACEMENT_POLICIES`, validates bindings per `contributionId` and revision, and strips disallowed `viewProps`. |
| Renderer host ([PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx), [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx), [surfaceModule](../../../../src/renderer/components/plugins/surfaceModule.tsx), [OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx)) | Renders structured chrome (`row`, `section`, `badge`) with `@cherrystudio/ui`, mounts GenUI canvases and optional named Workers per `(contributionId, mountId)`, and enforces the 8-Worker per-renderer budget. |
| Plugin packages (`plugins/vcs`, `plugins/github`, future plugins) | Declare named views and register semantic contributions without coupling to host spacing tokens or fixed slot file names. |

## Invariants

1. **Host owns chrome; plugins own semantics.** For structured chrome kinds (`row`, `section` headers, `badge`), plugins supply semantic fields and action references; only the host renders row padding, icon-to-title spacing, font scale, hover fills, and menu triggers.
2. **Package format is placement-agnostic in `protocol = 2`.** Manifest `workers.protocol = 2` and archive validation reference only `viewId` and `./com.cherryai.studio/workers/<viewId>.mjs`, never UI placement names. Adding a host placement never alters package schemas or invalidates existing capability digests.
3. **Host Placement Policy is the sole authority for Worker eligibility.** Even if a verified package bundles a valid `viewId`, a contribution bound to a placement with `allowWorker: false` (such as `agent.session.badge`) cannot start a Worker; the host strips its `viewProps` and serves only the validated static projection.
4. **Bindings and local state are scoped to `(generation, contributionId, revision, mountId)`.** Two contributions from the same plugin in the same placement (or two mounts of one contribution) never share Worker React roots, overwrite each other's drafts, or cross-activate each other's `actionRef` bindings.
5. **Backward compatibility for v1 signed packages.** Signed official packages using `workers.protocol = 1` (`summary` / `header`) and `summaryInline` continue to validate, compute identical v1 capability digests, and render without republishing or re-signing.
6. **Existing security and resource ceilings stay intact.** Only verified official packages may execute Workers; per-bundle size stays ≤ 512 KiB, total Worker bundles per archive are bounded (≤ 8), per-renderer live Workers stay ≤ 8, every Worker view requires a validated static fallback, and crashes/timeouts fall back cleanly.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Pkg[Verified package archive] --> Proto{workers.protocol?}
  Proto -->|1 legacy| AdaptV1[Map summary/header to named views + v1 digest]
  Proto -->|2 named views| LoadV2["Validate views[] under workers/<viewId>.mjs + sorted v2 digest"]
  AdaptV1 --> Reg[Server setup registers contributions]
  LoadV2 --> Reg
  Reg --> Pol{Host PLACEMENT_POLICIES check}
  Pol -->|Kind disallowed| Reject[Reject invalid contribution registration]
  Pol -->|allowWorker: false| StaticOnly[Strip viewId/viewProps; serve static projection]
  Pol -->|allowWorker: true| Ready[Bind contributionId -> optional viewId]
  Ready --> Read[Read snapshot for contributionId + revision]
  Read --> Kind{Surface kind?}
  Kind -->|row| HostRow[Render host compact row primitive + optional GenUI hint + host menu]
  Kind -->|section / canvas| Mount{viewId + viewProps present?}
  Mount -->|No| Fallback[Render validated static GenUI fallback]
  Mount -->|Yes| Worker[Mount named Worker under contributionId + mountId]
  Worker -->|Valid frame| Render[Validate bindings for contributionId & render]
  Worker -->|Invalid / timeout / crash / cap reached| Fallback
```

- **Manifest entries vs. contribution `viewId` resolution:** Missing, oversized, duplicate, or path-mismatched manifest `workers.views[]` entries fail closed during archive inspection. When a contribution declares an explicit `viewId`, an unresolved reference (or a `viewId` without a matching Worker bundle) fails closed before the generation is published. Omitting `viewId` on a contribution is valid and supports implicit matching by the contribution's own `id` (the default used by the CLI scaffold), falling back to static GenUI when no bundle matches.
- **Disallowed placement for a Worker:** If a plugin attaches a `viewId` or `viewProps` to an `allowWorker: false` placement (e.g. `agent.session.badge`), the host strips `viewProps` in main and refuses Worker creation in renderer while serving the static projection.
- **Structured row validation failure:** Invalid `actionRef` on the primary row or menu items is rejected by `bindSurface` / disables unbound controls; invalid `hint` GenUI content is dropped via `.catch(undefined)` while keeping primary and menu controls interactive.
- **Worker fault or capacity exhaustion:** Retiring or crashing one `contributionId`'s Worker terminates only that Worker channel, preserves sibling contributions from the same plugin, and restores the validated static fallback for that contribution.

## Falsifiable assumptions and revisit conditions

- **Compact row fields suffice for Overview single-line entries.** Revisit if two or more independent plugins need rich interactive controls directly inside an Overview row beyond primary click, trailing semantic metrics, hover breakdown hint, and compact overflow menu.
- **At most 8 Worker bundles per archive and 8 live Workers per renderer cover multi-contribution plugins.** Revisit if real multi-contribution plugins routinely exhaust the 8-Worker cap and require pooling multiple `viewId` roots inside one per-plugin Worker isolate.
- **Dual-protocol support (`protocol = 1` and `2`) has low maintenance cost during migration.** Once all shipped official packages migrate to `protocol = 2` and legacy compatibility windows close, evaluate retiring `protocol = 1` and `summaryInline` in a follow-up simplification Spec.

## Alternatives considered

1. **Keep `workerSlots` and append new slot names (`['summary', 'header', 'settings', ...]`).** Rejected because `workerSlots` order is embedded in signed capability digests and archive paths; every new placement would force format/SDK churn, break clean forward compatibility, and still prevent multiple contributions per placement.
2. **Keep `summaryInline` and patch `plugins/vcs` to nest `ui.Row gap="sm"` around `ui.Row gap="xs"`.** Rejected as a long-term contract because it forces every plugin author to reverse-engineer host Overview padding, gaps, font sizes, and menu button styles, and still leaves host fallback `AgentSessionChangesSummary` out of sync.
3. **Allow plugins to pass custom CSS or render arbitrary React inside host slots.** Rejected because it violates process/DOM isolation and reintroduces the retired renderer coupling described in [Plugin UI Surfaces](./2026-12-27-plugin-ui-surfaces.md).
4. **Move single-line Overview entries into WebViews.** Rejected because WebViews break host keyboard focus flow, hover tooltips, height measurement, and native popover ergonomics.

## Decision

The shipped implementation delivers both decoupled tracks cleanly on top of the existing plugin runtime:

1. **Compact desktop row primitive and host Overview alignment:**
   - [Item](../../../../packages/ui/src/components/primitives/item.tsx) provides `size="compact"` (`min-h-7 px-3 py-1 gap-2`) and `ItemMedia variant="icon-compact"`, exported alongside `itemVariants` and `itemMediaVariants`.
   - [OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx), [AgentSessionDetailsSections](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionDetailsSections.tsx), and [AgentSessionChangesSummary](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionChangesSummary.tsx) share this compact row primitive.
2. **Structured `summaryRow` contract and Git migration:**
   - [surfaces.ts](../../../../packages/protocol/src/plugin/surfaces.ts), [pluginSurfaces.ts](../../../../src/shared/utils/pluginSurfaces.ts), [surfaceBindings.ts](../../../../src/main/services/plugins/surfaceBindings.ts), [SurfaceViews.ts](../../../../src/renderer/services/SurfaceViews.ts), and [PluginSurface.tsx](../../../../src/renderer/components/plugins/PluginSurface.tsx) validate and render `SurfaceRowData` (`icon`, `title`, `subtitle`, `label`, `trailing`, `actionRef`, read-only GenUI `hint`, host `menu`) via `SurfaceRow`.
   - Official Git ([changesSummary.tsx](../../../../plugins/vcs/src/server/changesSummary.tsx)) publishes via `summaryRow`, while legacy `summaryInline` stays readable.
3. **Placement-agnostic `workers.protocol = 2`, CLI, and trust digest:**
   - [extension.ts](../../../../packages/agent-plugin-format/src/extension.ts), [manifest.ts](../../../../packages/agent-plugin-format/src/manifest.ts), [archive.ts](../../../../packages/agent-plugin-format/src/archive.ts), [community.ts](../../../../packages/agent-plugin-format/src/community.ts), and `@cherrystudio/plugin-cli` validate both `protocol = 1` and `protocol = 2` (`views[]` under `./com.cherryai.studio/workers/<viewId>.mjs`, 1..8 unique case-folded IDs, ≤ 512 KiB, self-contained AST) and scaffold `protocol = 2` by default.
   - [trust.ts](../../../../src/main/features/plugins/package/official/trust.ts) preserves exact v1 digests and computes sorted-`id` digests for `protocol = 2`.
4. **Contribution-keyed runtime and centralized `PLACEMENT_POLICIES`:**
   - [surfacePlacements.ts](../../../../src/shared/utils/surfacePlacements.ts) defines `PLACEMENT_POLICIES` (`agent.session.badge`, `agent.overview`, `agent.header`, `settings.section`).
   - [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts), [surfaceBindings](../../../../src/main/services/plugins/surfaceBindings.ts), [SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts), [PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx), [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx), and [surfaceModule](../../../../src/renderer/components/plugins/surfaceModule.tsx) route by `contributionId`, support multiple contributions per placement, and mount `settings.section` named Workers.
5. **Official GitHub migration:**
   - [plugins/github](../../../../plugins/github/plugin.json) builds and runs `ReviewSummary.tsx` under `workers.protocol = 2` (`viewId: 'pr-review-list'`) while keeping contribution ID `'github-pr-summary'` stable for existing user Overview visibility preferences.

## Compatibility and migration

- Worker-free legacy packages (such as Git 1.2.3 using `summaryInline`, with no `workers` entry in their capability digest) continue to validate and render via `GenUiRenderer` (`layout="inline"`).
- Signed `workers.protocol = 1` packages (such as GitHub 1.1.4) continue to pass archive verification, produce byte-identical v1 capability digests, and run side-by-side with `protocol = 2` packages on the same host.
- `workers.protocol = 2` manifests require `engines.sdk >= 1.2.0` (`hostSdkVersion = '1.2.0'`), so pre-1.2.0 desktop hosts skip protocol-2 releases cleanly during discovery and remain on their latest compatible `protocol = 1` release.
- `@cherrystudio/plugin-cli` (`init`) generates `workers.protocol = 2` manifests (`engines.sdk: "^1.2.0"`) by default while continuing to build and validate `protocol = 1` packages.

## Consequences

- **Positive:** Overview rows across host Workspace, host fallback Changes, Git `Changes`, GitHub `Pull Requests`, and Subscription Quota share identical `13px` bordered inset (`12px` content inset), `14px` / `1.5` stroke leading icons, and `8px` gaps. Opening new Worker-capable placements now requires only a host policy entry and mount point without changing package format or capability digests.
- **Tradeoffs and follow-ups:** Both `workers.protocol = 1` and `2` (and legacy `summaryInline`) remain supported until shipped v1 official packages finish migrating, at which point a follow-up simplification note can retire v1. Multi-contribution plugins share the 8-Worker per-renderer budget and deterministically fall back to static GenUI when the cap is reached.

## Verification

- AC1 — PR #31543 (`feat/ui-compact-overview-row`, artifact `pull/31543/artifacts/1`): `@cherrystudio/ui` `item.test.tsx` (2/2), renderer `AgentDetailsCustomize.test.tsx` (33/33), and Chromium 2x light/dark before/after captures confirming `13px` bordered left inset (`12px` content inset), `14x14` / `1.5` stroke icons, and `8px` `gap-2` across Workspace, `OverviewSection`, and `AgentSessionChangesSummary`.
- AC2 — PR #31546 (`feat/structured-overview-row`, artifact `pull/31546/artifacts/1`): `SurfaceCommands.test.ts`, `SurfacePublication.test.ts`, `pluginSurfaces.contract.test.ts`, `PluginSurface.test.tsx` (37/37 renderer tests), and `SurfaceSnapshotContractChecks` confirming `summaryRow` validation, independent primary/menu actions, and invalid `hint` degradation.
- AC3 — PR #31546 (`feat/structured-overview-row`, artifact `pull/31546/artifacts/1`): `plugins/vcs/src/server/__tests__/refs.test.ts` (40/40) and Chromium 2x light/dark before/after captures confirming Git `Changes` moves from `13px / 2px stroke / 4px gap / 12px title` to `13px / 1.5px stroke / 8px gap / 13px title`, while legacy `summaryInline` tests stay green.
- AC4 — PR #31547 (`feat/plugin-named-workers-format`, artifact `pull/31547/artifacts/1`): `officialManifest.test.ts`, `officialArchive.test.ts` (preserving golden v1 digest `9ae7ef89948e8a1330d9b8ab88746d3566a870356ced1f4006df539872f075b8` and verifying order-independent v2 sorted `id` digests and 8-view / 512 KiB caps), `officialTrust.test.ts`, `schemas.test.ts`, `community.test.ts`, and `packages/plugin-cli/tests/vite.test.ts` (46/46).
- AC5 — PR #31547 (`feat/plugin-named-workers-format`, artifact `pull/31547/artifacts/1`): `officialArchive.test.ts`, `officialTrust.test.ts`, `officialWorkerActivation.test.ts`, and `community.test.ts` verifying fail-closed official archive rejection of undeclared, missing, oversized, duplicate (exact and case-folded), and path-mismatched Worker entries, while keeping community archive static inspection (`inspectCommunityPackage`) separate from official signature authorization to execute Workers.
- AC6 — PR #31552 (`feat/plugin-contribution-routing-policies`, artifact `pull/31552/artifacts/1`): `SurfacePlacementPolicies.test.ts` and `PluginSurfaceContributions.test.tsx` verifying `PLACEMENT_POLICIES` kind rejection, `agent.session.badge` `viewProps` stripping and zero Worker spawns, and named Worker mounting on `allowWorker: true` placements.
- AC7 — PR #31552 (`feat/plugin-contribution-routing-policies`, artifact `pull/31552/artifacts/1`): `SurfacePlacementPolicies.test.ts` and `PluginSurfaceContributions.test.tsx` verifying two independent `agent.overview` contributions from one plugin with isolated bindings, demand filtering, cross-slot rejection, and sibling preservation when one Worker crashes.
- AC8 — PR #31552 (`feat/plugin-contribution-routing-policies`, artifact `pull/31552/artifacts/1`): `PluginSurfaceContributions.test.tsx` verifying `settings.section` mounts a named Worker via `surfaceModule`, preserves `mountId` across prop refreshes, and falls back cleanly to static GenUI on 3000ms timeout.
- AC9 — Final PR (`feat/github-named-workers-and-spec-finalize`): `plugins/github/tests/build.test.ts`, `plugins/github/src/server/__tests__/surfaces.test.ts`, and `PluginSurfaceContributions.test.tsx` verifying packaged `plugins/github` `ReviewSummary.tsx` under `workers.protocol = 2` (`viewId: 'pr-review-list'`) with preserved filter state, retired handler rejection, and simultaneous coexistence with a `protocol = 1` official fixture on the same host.
- AC10 — PR #31552 & Final PR (`PluginSurfaceContributions.test.tsx` & `PluginSurfaceWorker.test.tsx`): verifying the 8-Worker per-renderer ceiling across `agent.overview`, `settings.section`, and `agent.header`, unmount termination with URL revocation freeing capacity, and generation teardown (`views.dispose()`) leaving zero leaked Workers or stale callbacks.
