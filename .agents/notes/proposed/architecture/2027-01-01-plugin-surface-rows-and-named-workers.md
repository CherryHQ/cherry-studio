# Agent Note: Structured plugin surface rows and placement-decoupled named Workers

Status: proposed

English | [中文](2027-01-01-plugin-surface-rows-and-named-workers.zh.md)

## Problem

Plugin authors building desktop integrations currently run into two structural rigidities in Cherry Studio's surface architecture:

1. **Host chrome leaks into generic GenUI documents.** An Overview entry that wants a single clickable row with an icon, title, subtitle, trailing totals, hover preview, and compact menu (such as Git's Changes row) must opt into `summaryInline`, bypass `OverviewSection`, and hand-assemble a row out of generic `ui.Row`, `ui.Button`, `ui.Icon`, and `ui.Text` primitives. Because plugins cannot and should not track private host spacing or typography classes, the row drifts from adjacent host rows (icon-to-title gap, font size, alignment, and fallback host styling).
2. **Interactive Web Workers are hardcoded to two UI slot names.** [workerSlots.ts](../../../../packages/agent-plugin-format/src/workerSlots.ts) freezes `['summary', 'header']` directly into the package manifest schema, archive file paths, signed capability digest order, snapshot shape (`viewProps.summary` / `viewProps.header`), and main/renderer routing. Adding Worker support to another host placement (such as settings, inspector, composer, or dialogs) or contributing two independent interactive blocks in one placement currently requires changing the archive format, SDK, signing digest, and host publication pipeline together.

## Current behavior and evidence

- **Three different Overview row implementations sit side by side.** [OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx) and the workspace row in [AgentSessionDetailsSections](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionDetailsSections.tsx) use `px-3`, `min-h-7`, `gap-2` (`8px`), and `14px` icons. The host fallback [AgentSessionChangesSummary](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionChangesSummary.tsx) uses `px-2` + `px-1.5` and `gap-1.5` (`6px`). The official Git plugin's [changesSummary.tsx](../../../../plugins/vcs/src/server/changesSummary.tsx) uses `summaryInline` with a flat `<ui.Row gap="xs" padding="xs">`, rendering `4px` (`gap-1`) between the icon and label and `text-xs` beside `text-[13px]` section titles. Meanwhile, `@cherrystudio/ui`'s [Item](../../../../packages/ui/src/components/primitives/item.tsx) primitive only offers web-card densities (`p-4 gap-4` and `px-4 py-3 gap-2.5`) and has no desktop compact row density.
- **Slot names are baked into the archive format and trust digest.** [extension.ts](../../../../packages/agent-plugin-format/src/extension.ts) and [archive.ts](../../../../packages/agent-plugin-format/src/archive.ts) hardcode `./com.cherryai.studio/workers/summary.mjs` and `header.mjs`. [trust.ts](../../../../src/main/features/plugins/package/official/trust.ts) encodes `workerSlots` order into the signed capability digest. [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts), [surfaceBindings](../../../../src/main/services/plugins/surfaceBindings.ts), [pluginSurfaces.ts](../../../../src/shared/utils/pluginSurfaces.ts), [PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx), and [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) all key `workers`, `viewProps`, and bindings by `WorkerSlot = 'summary' | 'header'`, limiting each plugin to at most one summary and one header contribution.
- **Overlapping decisions reconciled by this Spec:**
  - [Slot Web Workers](../../implemented/architecture/2026-12-27-plugin-slot-web-worker.md) — partial replacement: replaces slot-keyed `workers: { summary, header }` packaging and routing with placement-independent named Worker views in `protocol = 2`, while preserving verified-official trust admission, 512 KiB per-bundle cap, 8-Worker per-renderer cap, static fallback, and mount/generation isolation.
  - [GenUI Live Views](../../implemented/architecture/2026-12-27-gen-ui-live-views.md) — still valid: React root retention, single-target gestures, frame bounds, and local-state isolation remain unchanged.
  - [Host Layout Constraints for GenUI](../../implemented/architecture/2026-12-31-gen-ui-slot-layout.md) — partial replacement: retains `badge`, `inline`, and `flow` layouts for GenUI canvases and legacy `summaryInline` compatibility, while structured `row` contributions move Overview row chrome back into host `@cherrystudio/ui` primitives.
  - [Plugin Slot Interactions](../../implemented/architecture/2026-12-31-plugin-slot-interactions.md) and [Plugin Authoring and Publication](../../implemented/architecture/2026-12-31-plugin-authoring-and-publication.md) — still valid: action/command validation, draft preservation, and shared CLI/registry/host validation remain authoritative and generalize to `contributionId` and `protocol = 2`.

## Bounded context and domain model

This architecture separates three orthogonal concepts instead of folding them into one slot enum:

| Concept | Identity and lifetime | Responsibility |
| --- | --- | --- |
| Placement | Stable host location ID (e.g. `agent.overview`, `agent.header`, `agent.session.badge`, `settings.section`) owned by the host | Declares which surface kinds are accepted, whether interactive Workers are allowed, and layout/visual chrome rules. |
| Surface Contribution | `(pluginId, generation, contributionId)` registered by the plugin server in `setup(ctx)` | Declares `placement`, `kind` (`row`, `section`, `badge`, `action`, `canvas`), optional `replaces`, and optional `viewId`. Multiple contributions per plugin and placement are distinct identities. |
| Named Worker View | `(pluginId, generation, viewId)` declared in the verified package manifest (`workers.protocol = 2`) | A self-contained browser Web Worker bundle (`./com.cherryai.studio/workers/<viewId>.mjs`) that computes GenUI frames from serializable props. Independent of placement names. |
| Structured Surface Row | A host-owned Overview row projection (`icon`, `title`, `subtitle`, `trailing`, `actionRef`, `hint`, `menu`) | Carries semantic fields only; the host renders padding, icon slot, gap, typography, hover state, tooltip, and compact menu via `@cherrystudio/ui`. |
| Placement Policy | Host-side static rule table indexed by `placement` | Authorizes allowed `kind` values and `allowWorker` per placement without altering package format or signatures when new placements open. |

## Ownership and boundaries

| Owner | Responsibility |
| --- | --- |
| `@cherrystudio/ui` | Owns compact desktop row primitives (`Item` compact density / shared Overview row anatomy) and shared `Icon` tokens so host rows, fallback rows, and structured plugin rows share one visual source of truth. |
| `@cherrystudio/agent-plugin-format` & `@cherrystudio/plugin-cli` | Validate both `workers.protocol = 1` (legacy `{ summary, header }`) and `workers.protocol = 2` (named `views[]`) archives, enforce path prefix, bundle size, and entry-count limits, and emit canonical capability inputs independent of UI placement names. |
| `@cherrystudio/protocol` & `@cherrystudio/plugin-sdk` | Define typed structured row projections, `contributionId`-keyed surface snapshots/bindings, and `viewId` Worker authoring helpers. Never expose host CSS classes or raw DOM props. |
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
  Proto -->|2 named views| LoadV2[Validate views[] under workers/<viewId>.mjs + sorted v2 digest]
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

- **Unknown or missing `viewId`:** Registration fails closed during activation before the generation is published; a partially valid plugin cannot publish broken Worker references.
- **Disallowed placement for a Worker:** If a plugin attaches a `viewId` to a `static-only` placement (e.g. `agent.session.badge`), the host rejects or downgrades according to the placement policy without starting a Worker.
- **Structured row validation failure:** Invalid `actionRef` on the primary row or menu items disables only the unbound control (or falls back to the host fallback section when `replaces` is set); invalid `hint` GenUI content is dropped while keeping the row interactive.
- **Worker fault or capacity exhaustion:** Retiring or crashing one `contributionId`'s Worker terminates only that Worker channel, preserves sibling contributions from the same plugin, and restores the validated static fallback for that contribution.

## Falsifiable assumptions and revisit conditions

- **Compact row fields suffice for Overview single-line entries.** Revisit if two or more independent plugins need rich interactive controls directly inside an Overview row beyond primary click, trailing semantic metrics, hover breakdown hint, and compact overflow menu.
- **At most 8 Worker bundles per archive and 8 live Workers per renderer cover multi-contribution plugins.** Revisit if real multi-contribution plugins routinely exhaust the 8-Worker cap and require pooling multiple `viewId` roots inside one per-plugin Worker isolate.
- **Dual-protocol support (`protocol = 1` and `2`) has low maintenance cost during migration.** Once all shipped official packages migrate to `protocol = 2` and legacy compatibility windows close, evaluate retiring `protocol = 1` and `summaryInline` in a follow-up simplification Spec.

## Alternatives considered

1. **Keep `workerSlots` and append new slot names (`['summary', 'header', 'settings', ...]`).** Rejected because `workerSlots` order is embedded in signed capability digests and archive paths; every new placement would force format/SDK churn, break clean forward compatibility, and still prevent multiple contributions per placement.
2. **Keep `summaryInline` and patch `plugins/vcs` to nest `ui.Row gap="sm"` around `ui.Row gap="xs"`.** Rejected as a long-term contract because it forces every plugin author to reverse-engineer host Overview padding, gaps, font sizes, and menu button styles, and still leaves host fallback `AgentSessionChangesSummary` out of sync.
3. **Allow plugins to pass custom CSS or render arbitrary React inside host slots.** Rejected because it violates process/DOM isolation and reintroduces the retired renderer coupling described in [Plugin UI Surfaces](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md).
4. **Move single-line Overview entries into WebViews.** Rejected because WebViews break host keyboard focus flow, hover tooltips, height measurement, and native popover ergonomics.

## Proposal

Deliver the architecture across two decoupled tracks stacked cleanly above this Spec:

### Track 1: `@cherrystudio/ui` compact row primitive and structured Overview row contract

1. **Desktop compact row primitive in `@cherrystudio/ui`:**
   - Extend [Item](../../../../packages/ui/src/components/primitives/item.tsx) with a desktop `compact` density (or export a sibling compact row primitive backed by the same design tokens) encoding the canonical Overview row anatomy: `min-h-7`, `px-3` outer alignment, `gap-2` (`8px`) between leading `Icon(sm)` (`14px`, `strokeWidth={1.5}`) and content, `text-[13px]` primary label / `text-xs text-muted-foreground` secondary metadata, and aligned trailing meta/menu slots.
   - Align host Overview rows — Workspace row ([AgentSessionDetailsSections](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionDetailsSections.tsx)), [OverviewSection](../../../../src/renderer/pages/agents/components/AgentRightPane/OverviewSection.tsx) trigger header, and host fallback [AgentSessionChangesSummary](../../../../src/renderer/pages/agents/components/AgentRightPane/AgentSessionChangesSummary.tsx) — onto this shared visual spec so every Overview row matches pixel-for-pixel.
2. **Structured `row` surface contract for Overview contributions:**
   - Add a structured row payload (`SurfaceRowData`) in [surfaces.ts](../../../../packages/protocol/src/plugin/surfaces.ts) and [pluginSurfaces.ts](../../../../src/shared/utils/pluginSurfaces.ts):
     - `icon?: SurfaceIcon`
     - `title: string`
     - `subtitle?: string`
     - `trailing?: readonly { text: string; tone?: 'default' | 'muted' | 'success' | 'warning' | 'error' }[]`
     - `actionRef?: string` (host or route action bound to the primary row button)
     - `hint?: TContent` (read-only GenUI canvas rendered in the hover/focus tooltip of the primary action)
     - `menu?: { label: string; items: readonly { id: string; label: string; actionRef: string; disabled?: boolean }[] }` (rendered by the host with a consistent compact menu trigger and dropdown)
   - Migrate `plugins/vcs` ([changesSummary.tsx](../../../../plugins/vcs/src/server/changesSummary.tsx)) from `summaryInline` GenUI hand-assembly to the structured `row` contract while retaining legacy `summaryInline` rendering for older packages.

### Track 2: Placement-decoupled named Workers (`workers.protocol = 2`) and host `PLACEMENT_POLICIES`

3. **Package format and CLI (`workers.protocol = 2`):**
   - Extend [extension.ts](../../../../packages/agent-plugin-format/src/extension.ts), [archive.ts](../../../../packages/agent-plugin-format/src/archive.ts), [community.ts](../../../../packages/agent-plugin-format/src/community.ts), and `@cherrystudio/plugin-cli` to accept:
     - `protocol: 1` (legacy `{ summary?, header? }` with unchanged archive paths and v1 capability digest), and
     - `protocol: 2` (`views: readonly { id: ViewId; entry: './com.cherryai.studio/workers/<id>.mjs' }[]`, bounded to unique `id`s, ≤ 8 entries, ≤ 512 KiB each, no external imports).
   - Update [trust.ts](../../../../src/main/features/plugins/package/official/trust.ts) so `protocol: 1` computes the exact existing digest and `protocol: 2` computes a deterministic digest over `views` sorted by `id` (independent of any host placement enum).
4. **Contribution-keyed runtime and host `PLACEMENT_POLICIES`:**
   - Generalize [SurfacePublication](../../../../src/main/services/plugins/SurfacePublication.ts), [surfaceBindings](../../../../src/main/services/plugins/surfaceBindings.ts), [SurfaceViews](../../../../src/renderer/services/SurfaceViews.ts), [PluginSurface](../../../../src/renderer/components/plugins/PluginSurface.tsx), and [SurfaceDocument](../../../../src/renderer/components/plugins/SurfaceDocument.tsx) from `slot: 'summary' | 'header'` to `contributionId: string`, allowing a plugin to register multiple contributions in the same placement and bind any eligible contribution to a declared `viewId`.
   - Centralize host placement rules in a `PLACEMENT_POLICIES` table (`agent.session.badge`, `agent.overview`, `agent.header`, `settings.section`, etc.) controlling accepted `kind`s and `allowWorker`. Adding a new Worker-capable placement in the future requires only a host policy entry and mount point — zero package format or signing changes.
5. **Migrate `plugins/github` and verify multi-contribution / cross-placement flows:**
   - Migrate [plugins/github](../../../../plugins/github/plugin.json) (`ReviewSummary.tsx`) to `workers.protocol = 2` with named view `id: 'pr-review-list'`.
   - Verify multi-contribution isolation in one placement and Worker mounting in a non-Overview placement (e.g., `settings.section`) via integration tests and packaged trial runs.

## Compatibility and migration

- **Zero forced rebuilds for shipped v1 packages:** Existing signed `protocol: 1` official packages (Git, GitHub) continue to pass archive verification, produce identical v1 capability digests, and run through an internal v1→v2 adapter in `runtime.ts` / `SurfacePublication.ts`.
- **Legacy `summaryInline` stays readable:** Existing snapshots using `summaryInline` keep rendering through `GenUiRenderer` (`layout="inline"`) until all consumers migrate to structured `row` contributions.
- **SDK and CLI adoption:** `@cherrystudio/plugin-cli` (`init`, `build`, `validate`) emits `workers.protocol = 2` by default for new projects while continuing to validate `protocol = 1` packages.
- **Note transition plan:** Implementation stacks in 5 layers above this Spec (PR 1: `@cherrystudio/ui` compact row & host Overview alignment; PR 2: structured `row` contract & Git migration; PR 3: `workers.protocol = 2` format/CLI/trust; PR 4: `contributionId` runtime & `PLACEMENT_POLICIES`; PR 5: GitHub migration, multi-contribution/cross-placement verification, and `proposed → implemented` transition).

## Acceptance criteria

- AC1 — `@cherrystudio/ui` exposes a compact desktop row primitive, and host Overview rows (Workspace, `OverviewSection` header, and fallback `AgentSessionChangesSummary`) render with identical left inset (`12px`), `14px` / `1.5` stroke leading icons, and `8px` (`gap-2`) icon-to-title spacing in light and dark themes. (verification: `@cherrystudio/ui` unit tests, renderer tests, and Chromium before/after captures)
- AC2 — The plugin surface protocol validates and renders structured `row` contributions (`icon`, `title`, `subtitle`, `trailing`, `actionRef`, read-only GenUI `hint`, host `menu`), keeps primary activation and menu activation independent, and drops invalid `hint` content without breaking row controls. (verification: shared schema tests, main `SurfacePublication` tests, and renderer `PluginSurface` tests)
- AC3 — Official Git (`plugins/vcs`) publishes its Overview Changes entry via the structured `row` contract, matching adjacent Overview rows visually in light and dark themes while preserving hover breakdown preview, native diff open, and commit/push menu actions; legacy `summaryInline` fixtures continue to render. (verification: VCS plugin tests, renderer tests, and before/after Overview captures)
- AC4 — `agent-plugin-format`, `@cherrystudio/plugin-cli`, and `trust.ts` validate `workers.protocol = 2` named `views[]` under `./com.cherryai.studio/workers/<viewId>.mjs` (enforcing ≤ 8 views, ≤ 512 KiB per bundle, self-contained imports, and sorted `id` capability digest) while computing byte-identical digests for existing `protocol = 1` manifests. (verification: format, CLI, and official trust unit tests)
- AC5 — Archive and activation checks fail closed when a `protocol = 2` package references an undeclared, missing, oversized, or duplicate `viewId`, or attempts to load a Worker from a community/unsigned package. (verification: format archive tests and main plugin activation tests)
- AC6 — Host `PLACEMENT_POLICIES` enforces allowed surface kinds and `allowWorker` per placement: `agent.session.badge` never spawns a Worker and strips `viewProps`, while eligible placements mount declared named Workers without modifying `agent-plugin-format`. (verification: main `SurfacePublication` tests and renderer `PluginSurfaceWorker` tests)
- AC7 — A single plugin can register two independent contributions in the same placement (with independent `contributionId` bindings, drafts, and Worker React roots); updating, filtering, or crashing one contribution does not reset or disable its sibling. (verification: main binding tests and renderer multi-contribution Worker tests)
- AC8 — A plugin contribution in a non-Overview placement enabled by host `PLACEMENT_POLICIES` (such as `settings.section`) mounts its named Worker, preserves local state across prop refreshes, and falls back to its static GenUI document on fault or timeout. (verification: renderer integration tests)
- AC9 — Official GitHub (`plugins/github`) runs its `ReviewSummary` view under `workers.protocol = 2` (`viewId: 'pr-review-list'`) with preserved filter state, stale-click rejection, and static fallback parity, while a `protocol = 1` official fixture continues to run unchanged on the same host. (verification: GitHub package build tests, renderer tests, and packaged Electron trial)
- AC10 — Per-renderer live Worker ceiling (8 instances), unmount termination, and generation teardown hold across multiple contributions and placements with zero leaked Workers or stale callbacks. (verification: renderer Worker lifecycle tests and packaged Electron trial)

## Risks

- **Dual-protocol complexity in manifest and trust verification.** Maintaining `protocol = 1` and `2` side by side could create subtle digest mismatches if v1 inputs are inadvertently normalized through v2 code paths. Keep v1 digest serialization isolated and locked by golden-hash tests.
- **Over-expanding structured `row` into a mini-DSL.** Adding arbitrary custom controls into `SurfaceRowData` would recreate GenUI inside the row schema. Keep `SurfaceRowData` strictly limited to standard Overview row anatomy and route any rich interaction to `hint`, `menu`, `section` body, or right-panel WebView.
- **Higher live Worker count from multi-contribution plugins.** Allowing multiple contributions per plugin makes it easier to hit the 8-Worker per-renderer limit. Enforce deterministic fallback to static GenUI once the cap is reached and document the budget in plugin authoring docs.
