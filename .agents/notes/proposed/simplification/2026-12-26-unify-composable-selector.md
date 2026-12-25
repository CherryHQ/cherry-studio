# Agent Note: Unify selector shells on composable @cherrystudio/ui Selector primitives

Status: proposed

English | [中文](2026-12-26-unify-composable-selector.zh.md)

## Problem

Cherry Studio currently ships two monolithic, configuration-heavy selector shells alongside the new composable `Selector.*` primitives introduced in PR #30229:

- `src/renderer/components/SelectorShell.tsx` (685 lines, renderer-only) serves `ModelSelector`, `LocalAgentModelSelector`, `ResourceSelectorShell` (`AgentSelector`, `AssistantSelector`), `WorkspaceSelector`, `KnowledgeBaseSelector`, and `FileProcessorSelector`. Because it lives under `src/renderer/`, plugins cannot reuse it, and it forces every consumer through a 25-prop configuration bag (`search`, `searchEnd`, `headerEnd`, `filterContent`, `multiSelect`, `bottomAction`, `footerEnd`, `presentation`) plus a `children={({ availableListHeight, portalContainer, contentElement }) => ...}` render-prop.
- `packages/ui/src/components/composites/entity-selector/` has zero production callers across `src/` and `plugins/` while duplicating popover wiring, search header, filter toggle, multi-select toolbar, and keyboard navigation in another 20+-prop monolithic API.

Keeping dual monolithic shells alongside `@cherrystudio/ui`'s composable `Selector.*` causes visual drift across built-in and plugin pickers, duplicates presence and layout logic, and encourages boolean/slot prop growth instead of composition.

## Proposal

Consolidate all popover and dialog selectors in renderer and plugins onto `@cherrystudio/ui`'s composable `Selector.*` compound component architecture and retire both `SelectorShell` and unused `EntitySelector`.

1. Extend `@cherrystudio/ui` `Selector.*` with composable surface, presence, layout-measurement, and chrome primitives:
   - Provide explicit presentation variants (`Selector.Root` / `Selector.Content` for popovers and `Selector.DialogRoot` / `Selector.DialogContent` for dialogs) sharing one React 19 `use()` context interface (`{ state, actions, meta }`).
   - Move the bare outer positioning shell plus inner `FloatingSurface` panel split, enter/exit motion CSS (honoring `prefers-reduced-motion`), `lazy-keep` mount/exit presence (including shared `useExitPresence` and outside-press timestamp guard), and local fallback portal container resolution into `@cherrystudio/ui`.
   - Measure `[data-selector-chrome]` heights with `ResizeObserver` inside the selector surface and expose `{ availableListHeight, portalContainer, contentElement }` through `useSelectorLayout()` so children compose directly without a render-prop shell.
   - Add explicit composable chrome subcomponents: `Selector.Filter` (animated filter bar), `Selector.MultiSelectBar` (label/hint/switch row), `Selector.Body` (flex container for custom or virtualized lists), and `Selector.Action` / `Selector.SelectableAction` inside `Selector.Footer`. Keep `Selector.Search` children as the composition slot for trailing controls (filter toggles, multi-select badges, presentation switchers) rather than adding placement mode props.
2. Migrate all renderer selectors off `SelectorShell` in two incremental layers:
   - First migrate `KnowledgeBaseSelector`, `FileProcessorSelector`, `WorkspaceSelector`, and `ResourceSelectorShell` (covering `AgentSelector` and `AssistantSelector`).
   - Then migrate `LocalAgentModelSelector` and `ModelSelector` (preserving runtime popover/dialog switching, `lazy-keep`, `DynamicVirtualList` sticky groups, hover-card portal containment, and pinned drag-and-drop).
3. Delete `src/renderer/components/SelectorShell.tsx`, migrate its presence/measurement/surface tests into `@cherrystudio/ui`, remove `src/renderer/assets/styles/animation.css` selector-shell rules once moved to `@cherrystudio/ui`, and delete unused `packages/ui/src/components/composites/entity-selector/` along with its exports, stories, and `data-entity-context-menu-root` guards.

## Alternatives considered

- Keep `SelectorShell` as a thin compatibility wrapper over `Selector.*`: preserves two public selector APIs and leaves render-prop and config-bag indirection in every renderer consumer.
- Move `SelectorShell` verbatim into `@cherrystudio/ui` without decomposing its props: spreads a 25-prop config monolith and render-prop API into the shared UI package, violating composition patterns.
- Retain `EntitySelector` alongside `Selector.*`: keeps dead, zero-caller UI code and tests that compete with the canonical selector primitives and risk accidental adoption.
- Collapse Popover and Dialog into a `presentation="popover" | "dialog"` prop on `Selector.Root`: forces popover-only props (`side`, `align`, `sideOffset`, `mountStrategy`) and dialog-only props (`dialogLabel`) into one conflated surface instead of explicit variant components.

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
