# Agent Note: Unify selector shells on composable @cherrystudio/ui Selector primitives

Status: implemented

English | [中文](2026-12-26-unify-composable-selector.zh.md)

## Problem

Cherry Studio previously shipped two monolithic, configuration-heavy selector shells alongside the composable `Selector.*` primitives introduced in PR #30229:

- `src/renderer/components/SelectorShell.tsx` (685 lines, renderer-only) served `ModelSelector`, `LocalAgentModelSelector`, `ResourceSelectorShell` (`AgentSelector`, `AssistantSelector`), `WorkspaceSelector`, `KnowledgeBaseSelector`, and `FileProcessorSelector`. Because it lived under `src/renderer/`, plugins could not reuse it, and every consumer passed a 25-prop configuration bag (`search`, `searchEnd`, `headerEnd`, `filterContent`, `multiSelect`, `bottomAction`, `footerEnd`, `presentation`) plus a `children={({ availableListHeight, portalContainer, contentElement }) => ...}` render-prop.
- `packages/ui/src/components/composites/entity-selector/` had zero production callers across `src/` and `plugins/` while duplicating popover wiring, search header, filter toggle, multi-select toolbar, and keyboard navigation in another 20+-prop monolithic API.

Keeping dual monolithic shells alongside `@cherrystudio/ui`'s composable `Selector.*` caused visual drift across built-in and plugin pickers, duplicated presence and layout logic, and encouraged boolean/slot prop growth instead of composition.

## Current behavior and evidence

Measured before migration across `packages/ui/src/components/composites/`, `src/renderer/components/`, and `plugins/vcs/src/ui/`:

| Area | Pre-migration baseline | Resolved gap |
| --- | --- | --- |
| Renderer shell | `src/renderer/components/SelectorShell.tsx` wrapped Radix Popover and Dialog behind a `presentation` prop, owned `lazy-keep` exit timing, `ResizeObserver` height measurement, and `animation.css` keyframes, and rendered through a 25-prop config bag plus render-prop. | Replaced by direct composition of `@cherrystudio/ui` `Selector.*` and `useSelectorLayout()`, removing renderer-only shell duplication and render-prop indirection. |
| Unused UI monolith | `packages/ui/src/components/composites/entity-selector/` exported `EntitySelector` with duplicated popover, search, filter, multi-select, and `data-entity-context-menu-root` guards. | Deleted along with exports, tests, stories, and context-menu guards after repository-wide search confirmed zero production callers in `src/` and `plugins/`. |
| Composable primitives | [Selector](../../../../packages/ui/src/components/composites/selector/index.ts) previously supported only popover root, search, list, virtual list, option, and footer primitives for `plugins/vcs`. | Extended with explicit Dialog variants, bare-shell plus inner `FloatingSurface` split, shared enter/exit theme keyframes, `lazy-keep` exit presence, `ResizeObserver` layout hook, and composable filter/multi-select/action chrome. |

## Bounded context and domain model

A selector surface separates **floating presentation and lifecycle** from **option data and domain actions**. Shared UI primitives in `@cherrystudio/ui` own surface positioning, visual chrome, presence, height measurement, and keyboard focus guards; host renderer and plugin domains own item fetching, filtering, grouping, drag-and-drop, and commit semantics.

| Entity | Authority and responsibility |
| --- | --- |
| Presentation variant (`Selector.Root` / `Selector.Content` and `Selector.DialogRoot` / `Selector.DialogContent`) | Explicit Popover and Dialog root/content pairs sharing one React 19 `use()` context (`{ state, actions, meta }`). Keeps popover-only positioning props separate from dialog-only accessibility props. |
| Surface and motion split | Outer Radix positioning shell stays bare (no background, border, or shadow); inner `FloatingSurface` panel owns rounded surface styling, padding, and shared enter/exit CSS keyframes from `packages/ui/src/styles/theme.css`. |
| Layout and portal context (`useSelectorLayout()`) | Measures registered `[data-selector-chrome]` elements (`useSelectorChromeRef`) with `ResizeObserver`, subtracts panel padding and chrome heights from available viewport/content height, and exposes `{ availableListHeight, portalContainer, contentElement }` without render-props. |
| Presence controller (`useExitPresence`) | Manages `lazy-keep` mount retention during exit animations, applies `inert` while closing, cancels hiding on early reopen, and guards against immediate trigger-click reopen loops via outside-press timestamps. |
| Composable chrome slots (`Selector.Search`, `Selector.Filter`, `Selector.MultiSelectBar`, `Selector.Body`, `Selector.Footer`, `Selector.Action`, `Selector.SelectableAction`) | Self-registering chrome subcomponents that compose inside `Selector.Content` or `Selector.DialogContent`; trailing header controls compose directly inside `Selector.Search` `children`. |
| Option navigation registry (`Selector.List`, `Selector.VirtualList`, `Selector.Option`) | Optional keyboard navigation and selection context for flat or virtualized option lists; custom-body selectors (such as `ModelSelector` with `ModelSelectorRow`) opt out by rendering directly inside `Selector.Body`. |

## Ownership and boundaries

Each layer owns one bounded responsibility and depends only downward toward `@cherrystudio/ui`:

| Owner | Contract |
| --- | --- |
| `@cherrystudio/ui` `Selector.*` | Owns compound component context (`{ state, actions, meta }`), Popover and Dialog presentation variants, bare-outer/inner-`FloatingSurface` split, `useSelectorLayout()`, `useSelectorChromeRef()`, composable chrome slots, and interactive-control keyboard guards. Contains no domain models, store hooks, or i18n keys. |
| `@cherrystudio/ui` hooks and theme generator | Owns reusable `useExitPresence` (`packages/ui/src/hooks/use-exit-presence.ts`) and shared selector enter/exit keyframes generated by `packages/ui/scripts/build-theme-css.ts` into `packages/ui/src/styles/theme.css` (honoring `prefers-reduced-motion`). |
| Renderer selectors (`src/renderer/`) | Compose `@cherrystudio/ui` `Selector.*` directly for `KnowledgeBaseSelector`, `FileProcessorSelector`, `WorkspaceSelector`, `ResourceSelectorShell` (`AgentSelector`, `AssistantSelector`), `LocalAgentModelSelector`, and `ModelSelector`. Own domain data, virtualized sticky groups, dnd-kit reordering, capability filters, and i18n labels. |
| Plugin selectors (`plugins/*`) | Consume the exact same `@cherrystudio/ui` `Selector.*` primitives and shared theme surface (for example `plugins/vcs` `GitRefPickerPopover` and `WorktreeBaseRefPicker`), eliminating host-vs-plugin chrome divergence. |

## Invariants

- **Single canonical selector shell**: Every popover and dialog selector across `src/renderer/` and `plugins/` composes `@cherrystudio/ui` `Selector.*`; neither `SelectorShell` nor `EntitySelector` remains in the repository.
- **Explicit presentation variants**: Popover (`Selector.Root` / `Selector.Content`) and Dialog (`Selector.DialogRoot` / `Selector.DialogContent`) remain distinct components sharing one context interface; popover-only positioning props and dialog-only accessibility props are never merged behind a boolean or enum switch on one root.
- **Bare positioning shell plus inner `FloatingSurface`**: Outer Radix positioning wrappers never carry surface ring, background, or shadow classes; inner panels render `FloatingSurface` so enter/exit motion and elevation stay identical across all callers.
- **No nested ARIA option roles or control key hijacking**: Selectors whose rows already declare `role="option"` (such as `ModelSelectorRow`) compose inside `Selector.Body` without nesting `Selector.Option`; root keyboard handling ignores interactive controls outside the search input and listbox so Tab-focused buttons (such as Clear or footer switches) never trigger accidental option commits.
- **Deterministic `lazy-keep` presence and portal containment**: Closing a `lazy-keep` surface marks it `inert` immediately, keeps it mounted until exit completes, cancels hiding if reopened mid-exit, and resolves a local portal container inside the surface so nested hover cards and drag overlays stay interactive without closing the selector.

## Lifecycle, failure, and recovery

| Stage | Commit point and failure behavior |
| --- | --- |
| Open and focus | Popover or Dialog opens and focuses `Selector.Search` on mount unless `autoFocus={false}` is passed; synchronous ref registration and `onOpenAutoFocus` prevention ensure `autoFocus={false}` is never overridden by Radix `FocusScope`. |
| Chrome resize and dynamic filter toggle | Mounting, unmounting, or resizing any `[data-selector-chrome]` region (`Search`, `Filter`, `MultiSelectBar`, `Footer`) triggers `ResizeObserver` recalculation of `availableListHeight`; when available viewport height is unknown or missing, height falls back cleanly to bounded `contentHeight` without NaN or negative values. |
| Runtime Popover-to-Dialog switch | `ModelSelector` switches from Popover to Dialog presentation while preserving search text, filter state, and keyboard focus inside the newly mounted dialog search input. |
| `lazy-keep` close and early reopen | On close, `useExitPresence` sets `data-state="closed"` and `inert`, waits for the exit duration, then hides the container while keeping child state intact. Reopening before exit completes cancels the hide timer and restores interactivity; outside-press timestamps prevent a trigger click that closed the popover from immediately reopening it. |
| Interactive controls and Clear action | Pressing `Enter` or arrow keys while focus is on Clear, footer switches, or nested menus passes through untouched; clicking Clear empties the query and restores focus to the search input. |

## Falsifiable assumptions and revisit conditions

- **Zero external dependence on `EntitySelector`**: Assumes removing `packages/ui/src/components/composites/entity-selector/` affects no production caller because repository-wide search across `src/` and `plugins/` confirms zero imports. *Revisit condition*: If a downstream consumer outside this monorepo requires compatibility, restore a thin deprecated alias in a separate package release rather than duplicating shell internals.
- **Composition over render-prop shells**: Assumes direct composition of `Selector.*` plus `useSelectorLayout()` stays concise across all 8 renderer selectors without introducing a new renderer-wide wrapper. *Revisit condition*: Extract a narrowly scoped domain helper (such as `ResourceSelectorShell` for catalog resources) only when multiple siblings share identical domain semantics, never as a generic UI config bag.
- **CSS keyframes plus `useExitPresence` timer suffice for `lazy-keep`**: Assumes fixed-duration exit presence matching `theme.css` keyframes (and reduced-motion bypass) avoids Web Animations API complexity across Electron platforms. *Revisit condition*: Migrate `useExitPresence` to `animationend`-driven completion if selector exit durations become dynamically parameterized per surface.

## Alternatives considered

- Keep `SelectorShell` as a thin compatibility wrapper over `Selector.*`: leaves two public selector APIs and keeps render-prop and config-bag indirection in every renderer consumer.
- Move `SelectorShell` verbatim into `@cherrystudio/ui` without decomposing its props: spreads a 25-prop config monolith and render-prop API into the shared UI package, violating composition patterns.
- Retain `EntitySelector` alongside `Selector.*`: leaves dead, zero-caller UI code and tests competing with the canonical selector primitives.
- Collapse Popover and Dialog into a `presentation="popover" | "dialog"` prop on `Selector.Root`: conflates popover-only props (`side`, `align`, `sideOffset`, `mountStrategy`) and dialog-only props (`label`) into one surface instead of explicit variant components.

## Decision

All popover and dialog selectors across renderer and plugins compose `@cherrystudio/ui`'s `Selector.*` compound component architecture, and both `SelectorShell` and unused `EntitySelector` are removed.

1. `@cherrystudio/ui` `Selector.*` provides composable surface, presence, layout-measurement, and chrome primitives:
   - Explicit presentation variants (`Selector.Root` / `Selector.Content` for popovers and `Selector.DialogRoot` / `Selector.DialogContent` for dialogs) share one React 19 `use()` context interface (`{ state, actions, meta }`).
   - Outer bare positioning shell plus inner `FloatingSurface` panel split, shared enter/exit motion keyframes in `packages/ui/src/styles/theme.css` (generated from `packages/ui/scripts/build-theme-css.ts`, honoring `prefers-reduced-motion`), `lazy-keep` mount/exit presence (`packages/ui/src/hooks/use-exit-presence.ts` and outside-press timestamp guard), and local fallback portal container resolution live in `@cherrystudio/ui`.
   - `ResizeObserver` measures registered `[data-selector-chrome]` elements (`useSelectorChromeRef`) inside the selector surface and exposes `{ availableListHeight, portalContainer, contentElement }` through `useSelectorLayout()`, removing the need for render-prop shells.
   - Composable chrome subcomponents include `Selector.Search` (with trailing `children` slot for filter toggles, multi-select badges, and presentation switchers), `Selector.Filter`, `Selector.MultiSelectBar`, `Selector.Body`, `Selector.Footer`, `Selector.Action`, and `Selector.SelectableAction`.
2. Every renderer selector composes `Selector.*` directly:
   - `KnowledgeBaseSelector`, `FileProcessorSelector`, `WorkspaceSelector`, and `ResourceSelectorShell` (`AgentSelector` and `AssistantSelector`) compose `Selector.Root` / `Selector.Content` and read `useSelectorLayout()`.
   - `LocalAgentModelSelector` and `ModelSelector` compose `Selector.Root` / `Selector.Content` (and `Selector.DialogRoot` / `Selector.DialogContent` for `ModelSelector` dialog switching), preserving `lazy-keep`, `DynamicVirtualList` sticky groups, hover-card portal containment, and pinned drag-and-drop.
3. `src/renderer/components/SelectorShell.tsx`, its tests, `src/renderer/assets/styles/animation.css` selector-shell rules, and unused `packages/ui/src/components/composites/entity-selector/` (with its exports, tests, stories, and `data-entity-context-menu-root` guards) are deleted.

## Compatibility and migration

- Delivered as a 4-layer stack (`docs/spec-unify-composable-selector` → `@cherrystudio/ui` primitives → simple/resource selector migrations → model selector migrations + legacy shell deletion) so every intermediate layer remained buildable, testable, and reversible.
- Existing `plugins/vcs` callers (`GitRefPickerPopover`, `WorktreeBaseRefPicker`, `GitBranchStatusPill`, `VcsDiffHeaderActions`) remained source-compatible across every layer.
- No database, IPC, preference schema, or persisted user-state migration was required.

## Consequences

- Renderer selectors and plugins (`plugins/vcs`) share one composable `@cherrystudio/ui` `Selector.*` implementation, search header, `FloatingSurface` motion, and height measurement.
- Removing `EntitySelector` from `@cherrystudio/ui` is a breaking change for any external importer; repository-wide search confirmed zero production callers in `src/` and `plugins/`.
- Renderer selectors that render `ModelSelectorRow` compose `<Selector.Body>` + `<ScrollArea>` with `useSelectorLayout()` rather than nesting `<Selector.Option>` around `ModelSelectorRow`, avoiding nested `role="option"` ARIA elements.

## Verification

- AC1 — `pnpm exec vitest run packages/ui/src/components/composites/selector/__tests__/selector.test.tsx packages/ui/scripts/__tests__/build-theme-css.test.ts` (PR #30239): 10/10 `Selector` unit tests and 4/4 theme contract tests pass, covering Popover/Dialog variants, bare/FloatingSurface split, `lazy-keep` exit presence and early reopen, `useSelectorLayout()` chrome subtraction + dynamic `Filter` toggle, `autoFocus={false}`, Clear-button Enter/focus guard, `Action`/`SelectableAction`, and standalone `SelectorSearch`.
- AC2 — `pnpm test:renderer src/renderer/components/__tests__/KnowledgeBaseSelector.test.tsx src/renderer/components/resourceCatalog/selectors/__tests__/ResourceSelectorShell.test.tsx src/renderer/components/resourceCatalog/selectors/__tests__/WorkspaceSelector.test.tsx src/renderer/components/resourceCatalog/selectors/__tests__/AgentSelector.test.tsx src/renderer/components/resourceCatalog/selectors/__tests__/AssistantSelector.test.tsx src/renderer/pages/knowledge/panels/ragConfig/__tests__/RagConfigPanel.test.tsx` (PR #30241): 6/6 files and 102/102 tests pass.
- AC3 — `pnpm test:renderer src/renderer/components/ModelSelector/__tests__/ModelSelector.test.tsx src/renderer/components/ModelSelector/__tests__/ModelSelector.presentation.test.tsx src/renderer/components/ModelSelector/__tests__/ModelSelector.scroll.test.tsx src/renderer/components/ModelSelector/__tests__/ModelSelector.pinnedReorder.test.tsx src/renderer/components/localAgent/__tests__/LocalAgentModelList.test.tsx`: 5/5 files and 68/68 tests pass, covering popover/dialog focus preservation, virtual scrolling, pinned dnd-kit reordering, tag filtering, multi-select badge, and bottom actions.
- AC4 — `rg -n "SelectorShell|EntitySelector|entity-selector|animation-selector-shell|data-selector-shell|data-entity-context-menu-root" src/ packages/ plugins/` plus `pnpm --filter @cherrystudio/ui build && pnpm --filter @cherrystudio/ui type:check && pnpm typecheck:web`: zero remaining references to deleted `SelectorShell` or `EntitySelector`, and all package/renderer typechecks pass.
- AC5 — Live Electron CDP verification (CDP port 9322, 0 console/page errors): inspected screenshots confirming consistent `FloatingSurface` + `Selector.Search` chrome, search autofocus, popover-to-dialog switching, and bottom actions across `ModelSelector` (popover, multi-select badge, and dialog modes), `WorkspaceSelector`, and `plugins/vcs` `WorktreeBaseRefPicker`.
- AC6 — `pnpm --filter @cherrystudio/ui build`, `pnpm --filter @cherrystudio/ui theme:check`, `pnpm --dir plugins/vcs test` (47/47 files, 453/453 tests), scoped `oxfmt` / `oxlint --deny-warnings` (0 warnings, 0 errors), `pnpm docs:check-pairing`, `pnpm docs:check-notes`, `pnpm docs:check`, and `pnpm agent-notes:check-transition --base docs/spec-unify-composable-selector`: all pass across the stack.
