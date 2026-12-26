# Agent Note: Unify selector shells on composable @cherrystudio/ui Selector primitives

Status: proposed

English | [中文](2026-12-26-unify-composable-selector.zh.md)

## Problem

Cherry Studio currently ships two monolithic, configuration-heavy selector shells alongside the composable `Selector.*` primitives introduced in PR #30229:

- `src/renderer/components/SelectorShell.tsx` (685 lines, renderer-only) serves `ModelSelector`, `LocalAgentModelSelector`, `ResourceSelectorShell` (`AgentSelector`, `AssistantSelector`), `WorkspaceSelector`, `KnowledgeBaseSelector`, and `FileProcessorSelector`. Because it lives under `src/renderer/`, plugins cannot reuse it, and every consumer passes a 25-prop configuration bag (`search`, `searchEnd`, `headerEnd`, `filterContent`, `multiSelect`, `bottomAction`, `footerEnd`, `presentation`) plus a `children={({ availableListHeight, portalContainer, contentElement }) => ...}` render-prop.
- `packages/ui/src/components/composites/entity-selector/` has zero production callers across `src/` and `plugins/` while duplicating popover wiring, search header, filter toggle, multi-select toolbar, and keyboard navigation in another 20+-prop monolithic API.

Keeping dual monolithic shells alongside `@cherrystudio/ui`'s composable `Selector.*` causes visual drift across built-in and plugin pickers, duplicates presence and layout logic, and encourages boolean/slot prop growth instead of composition.

## Current behavior and evidence

Measured against `cherry/worktree-1d5abe` across `packages/ui/src/components/composites/`, `src/renderer/components/`, and `plugins/vcs/src/ui/`:

| Area | Current baseline | Observed gap |
| --- | --- | --- |
| Renderer shell | `src/renderer/components/SelectorShell.tsx` wraps Radix Popover and Dialog behind a `presentation` prop, owns `lazy-keep` exit timing, `ResizeObserver` height measurement, and `animation.css` keyframes, and renders through a 25-prop config bag plus render-prop. | Plugins cannot import from `src/renderer/`; consumers inherit boolean and slot prop bloat instead of composing explicit primitives. |
| Unused UI monolith | `packages/ui/src/components/composites/entity-selector/` exports `EntitySelector` with duplicated popover, search, filter, multi-select, and `data-entity-context-menu-root` guards. | Repository-wide search confirms zero production callers in `src/` and `plugins/`; maintaining it competes with canonical primitives and risks accidental adoption. |
| Composable primitives | [Selector](../../../../packages/ui/src/components/composites/selector/index.ts) provides popover root, search, list, virtual list, option, and footer primitives consumed by `plugins/vcs` (`GitRefPickerPopover` and `WorktreeBaseRefPicker`). | Lacks Dialog presentation variant, bare-shell plus inner `FloatingSurface` split, shared enter/exit theme keyframes, `lazy-keep` exit presence, `ResizeObserver` layout hook, and composable filter/multi-select/action chrome. |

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

- **Single canonical selector shell**: Every popover and dialog selector across `src/renderer/` and `plugins/` composes `@cherrystudio/ui` `Selector.*`; neither `SelectorShell` nor `EntitySelector` remains in the repository after the final layer.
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

- **Zero external dependence on `EntitySelector`**: Assumes removing `packages/ui/src/components/composites/entity-selector/` affects no production caller because repository-wide search across `src/` and `plugins/` finds zero imports. *Revisit condition*: If a downstream consumer outside this monorepo requires compatibility, restore a thin deprecated alias in a separate package release rather than duplicating shell internals.
- **Composition over render-prop shells**: Assumes direct composition of `Selector.*` plus `useSelectorLayout()` stays concise across all 8 renderer selectors without introducing a new renderer-wide wrapper. *Revisit condition*: Extract a narrowly scoped domain helper (such as `ResourceSelectorShell` for catalog resources) only when multiple siblings share identical domain semantics, never as a generic UI config bag.
- **CSS keyframes plus `useExitPresence` timer suffice for `lazy-keep`**: Assumes fixed-duration exit presence matching `theme.css` keyframes (and reduced-motion bypass) avoids Web Animations API complexity across Electron platforms. *Revisit condition*: Migrate `useExitPresence` to `animationend`-driven completion if selector exit durations become dynamically parameterized per surface.

## Alternatives considered

- Keep `SelectorShell` as a thin compatibility wrapper over `Selector.*`: preserves two public selector APIs and leaves render-prop and config-bag indirection in every renderer consumer.
- Move `SelectorShell` verbatim into `@cherrystudio/ui` without decomposing its props: spreads a 25-prop config monolith and render-prop API into the shared UI package, violating composition patterns.
- Retain `EntitySelector` alongside `Selector.*`: keeps dead, zero-caller UI code and tests that compete with the canonical selector primitives and risk accidental adoption.
- Collapse Popover and Dialog into a `presentation="popover" | "dialog"` prop on `Selector.Root`: forces popover-only props (`side`, `align`, `sideOffset`, `mountStrategy`) and dialog-only props (`label`) into one conflated surface instead of explicit variant components.

## Proposal

Consolidate all popover and dialog selectors in renderer and plugins onto `@cherrystudio/ui`'s composable `Selector.*` compound component architecture and retire both `SelectorShell` and unused `EntitySelector`:

1. **Extend `@cherrystudio/ui` `Selector.*` primitives**: Add explicit Popover (`Selector.Root` / `Selector.Content`) and Dialog (`Selector.DialogRoot` / `Selector.DialogContent`) variants sharing one React 19 `use()` context (`{ state, actions, meta }`), bare-outer/inner-`FloatingSurface` split, shared enter/exit keyframes in `packages/ui/scripts/build-theme-css.ts` and `packages/ui/src/styles/theme.css`, `useExitPresence` in `packages/ui/src/hooks/`, `ResizeObserver`-backed `useSelectorLayout()`, and composable chrome subcomponents (`Selector.Filter`, `Selector.MultiSelectBar`, `Selector.Body`, `Selector.Action`, `Selector.SelectableAction`).
2. **Migrate simple and resource renderer selectors**: Migrate `KnowledgeBaseSelector`, `FileProcessorSelector`, `WorkspaceSelector`, and `ResourceSelectorShell` (`AgentSelector`, `AssistantSelector`) directly onto `Selector.*` and `useSelectorLayout()`, and align `tests/__mocks__/renderer/CherrystudioUI.tsx`.
3. **Migrate model selectors and retire legacy shells**: Migrate `LocalAgentModelSelector` and `ModelSelector` (preserving runtime popover/dialog switching, `lazy-keep`, `DynamicVirtualList` sticky groups, hover-card portal containment, and pinned drag-and-drop), delete `src/renderer/components/SelectorShell.tsx`, its tests, and `src/renderer/assets/styles/animation.css` selector-shell rules, and delete unused `packages/ui/src/components/composites/entity-selector/` with its exports, tests, stories, and `data-entity-context-menu-root` guards.

## Compatibility and migration

- Deliver as a 4-layer stack (`docs/spec-unify-composable-selector` → `@cherrystudio/ui` primitives → simple/resource selector migrations → model selector migrations + legacy shell deletion) so intermediate layers remain buildable, testable, and reversible without flag day rewrites.
- Keep existing `plugins/vcs` callers (`GitRefPickerPopover`, `WorktreeBaseRefPicker`, `GitBranchStatusPill`, `VcsDiffHeaderActions`) source-compatible throughout every layer without breaking `Selector.Root` / `Selector.Content` / `Selector.Search` / `Selector.VirtualList` defaults.
- No database, IPC, preference schema, or persisted user-state migration is required.

## Acceptance criteria

- AC1 — `@cherrystudio/ui` exposes composable `Selector.*` primitives supporting explicit Popover (`Selector.Root` / `Selector.Content`) and Dialog (`Selector.DialogRoot` / `Selector.DialogContent`) variants, bare outer positioning with inner `FloatingSurface` enter/exit motion, `lazy-keep` exit presence, `useSelectorLayout()` height/portal measurement, and composable chrome subcomponents (`Selector.Search`, `Selector.Filter`, `Selector.MultiSelectBar`, `Selector.Body`, `Selector.Footer`, `Selector.Action`, `Selector.SelectableAction`) without render-prop or placement-enum shell bloat (verification: unit, renderer)
- AC2 — `KnowledgeBaseSelector`, `FileProcessorSelector`, `WorkspaceSelector`, and `ResourceSelectorShell` (`AgentSelector` and `AssistantSelector`) compose `@cherrystudio/ui` `Selector.*` directly and preserve search, filtering, multi-select toggling, pinning/editing/creating, keyboard navigation, and dynamic list sizing (verification: renderer, Electron)
- AC3 — `LocalAgentModelSelector` and `ModelSelector` compose `@cherrystudio/ui` `Selector.*` directly and preserve popover/dialog switching, `lazy-keep` presence, virtualized sticky groups, hover-card portal containment, pinned drag-and-drop reordering, tag filtering, multi-select badge, and bottom actions (verification: renderer, Electron)
- AC4 — `src/renderer/components/SelectorShell.tsx` and unused `packages/ui/src/components/composites/entity-selector/` (exports, tests, stories, and `data-entity-context-menu-root` guards) are removed with zero remaining production or test imports across `src/`, `packages/`, and `plugins/` (verification: source search, scoped typechecks, unit)
- AC5 — Live Electron verification confirms consistent search chrome, enter/exit motion, keyboard navigation, and zero layout/portal regressions across `ModelSelector` (popover and dialog), `WorkspaceSelector`, `AgentSelector` / `AssistantSelector`, `KnowledgeBaseSelector`, and `plugins/vcs` `WorktreeBaseRefPicker` (verification: Electron)
- AC6 — Scoped Oxlint (`--deny-warnings`), Oxfmt formatting, `@cherrystudio/ui` package build, affected unit/renderer tests, documentation pairing (`pnpm docs:check-pairing`), and `pnpm docs:check` pass across all layers (verification: scoped local checks, docs gate)

## Risks

Moving the positioning/panel split, CSS animations, and `ResizeObserver` height measurement into `@cherrystudio/ui` touches timing-sensitive `lazy-keep` presence, Radix focus restoration during popover-to-dialog switches in `ModelSelector`, and hover-card / `DragOverlay` portal containment. Each layer keeps a dedicated unit/presence test suite and final Electron visual verification before deleting `SelectorShell`.

Deleting `EntitySelector` is a breaking change for any external consumer importing `EntitySelector` from `@cherrystudio/ui`; repository-wide search confirmed zero production callers in `src/` and `plugins/`, and the Storybook story is removed in the same final layer.
