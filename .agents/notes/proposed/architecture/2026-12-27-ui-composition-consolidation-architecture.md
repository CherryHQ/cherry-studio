# Agent Note: Product-level UI composition architecture and renderer consolidation

Status: proposed

English | [中文](2026-12-27-ui-composition-consolidation-architecture.zh.md)

## Problem

`@cherrystudio/ui` (`packages/ui`) provides broad low-level primitive coverage (59 primitives, 27 composite directories) and a normative semantic variable contract ([design-token-system.md](../../../../packages/ui/docs/design-token-system.md)), yet lacks a cohesive product-level composition layer and complete package export contract. As a result, renderer domains repeatedly construct parallel mini design systems instead of extending `@cherrystudio/ui`:

- Settings maintains a parallel token and class table ([classNames.ts](../../../../src/renderer/pages/settings/ProviderSettings/primitives/classNames.ts), 465 lines) alongside three overlapping primitive wrappers (`SettingsPrimitives`, `ProviderSettingsPrimitives`, `UsageSettingsPrimitives`), duplicated callouts, dividers, search bars, and legacy `popup.confirm` calls.
- Floating surfaces and overlays diverge across `DialogContent`, `PopoverContent`, `DropdownMenuContent`, and `SelectContent` because default dimensions and padding do not match product density, driving dozens of local `className` overrides, ad-hoc `z-10000`/`z-[10010]` hacks, manual scroll locks, and Radix `aria-hidden` observation workarounds.
- Although [the composable Selector migration](../../implemented/simplification/2026-12-26-unify-composable-selector.md) already retired `SelectorShell` and `EntitySelector`, remaining pickers (`WorkspaceSelector`, `LanguagePicker`, `VertexAiSettings`, `ModelSelector` global window keydown, and Popover + `MenuList` menus in #25724) still have fragmented keyboard/ARIA wiring, and legacy composites (`SelectDropdown`, `CompositeInput`) remain exported.
- Chat messages, RichEditor/Composer, Extensions/Local Agents, Knowledge/Files, and App Shell each recreate status badges, compact alerts, disclosure shells, copy buttons, icon buttons without enforced accessible labels, and plain-div empty/loading states.
- `packages/ui/package.json` omits heavily imported subpaths (`@cherrystudio/ui/lib/utils`), shadows `menuItemVariants` across barrel exports, omits key prop types, and forces 6 renderer files to import `@radix-ui/*` directly.

Fixing one domain or one popover in isolation only shifts duplication elsewhere until shared composition boundaries, control sizing, overlay ownership, and enforceable baseline metrics are agreed upfront.

## Current behavior and evidence

Measured on `HEAD` via `pnpm ui:audit:baseline` ([ui-duplication-baseline.ts](../../../../scripts/ui-duplication-baseline.ts)) across 2,615 non-test `src/renderer/` source files and 12 declared `@cherrystudio/ui` subpath exports:

| Metric | Baseline occurrences | Baseline files | Tracking sub-issue |
| --- | --- | --- | --- |
| `rawButtonElements` | 210 | 127 | #30382, #30385–#30389 |
| `directRadixImports` | 6 | 6 | #30381, #30390 |
| `undeclaredUiSubpathImports` | 113 | 113 | #30381, #30390 |
| `popupConfirmCalls` | 48 | 36 | #30385, #30388 |
| `providerSettingsClassNamesImports` | 2 | 1 | #30385 |
| `providerSettingsPrimitivesImports` | 57 | 57 | #30385 |
| `usageSettingsPrimitivesImports` | 4 | 4 | #30385 |
| `settingsPrimitivesImports` | 90 | 90 | #30385 |
| `localSettingDividerImports` | 472 | 68 | #30385 |
| `dialogContentClassOverrides` | 83 | 79 | #30382 |
| `popoverContentClassOverrides` | 40 | 38 | #30382 |
| `dropdownMenuContentClassOverrides` | 40 | 38 | #30382 |
| `selectContentClassOverrides` | 36 | 23 | #30382 |
| `manualHighZIndexHacks` | 3 | 2 | #30383 |
| `arbitrarySmallTextClasses` | 354 | 164 | #30381, #30385 |
| `legacySelectorComposites` | 2 | 1 | #30384 |

Additional verified code evidence on `HEAD`:

- `packages/ui/src/components/index.ts` exports `menuItemVariants` from `composites/menu-list`, shadowing the distinct `menuItemVariants` exported by `primitives/context-menu.tsx`.
- `src/main/features/plugins/package/official/hostExports.json` currently exposes both `CompositeInput` and `SelectDropdown` to official plugins, so retiring either composite requires coordinated host-export review.
- `src/renderer/components/RichEditor/CommandListPopover.tsx` remains in the tree as production-dead code.
- `scripts/lint/ui-composition.mjs` (governed by [shadcn-lint](../../implemented/process/2026-11-11-shadcn-lint.md)) already enforces nested button icon sizing and handwritten menu rows, providing the lint extension point for Wave 3 guardrails.

## Bounded context and domain model

Product UI composition is split into four bounded layers so reusable interaction contracts stay centralized while feature domains retain layout freedom per [DESIGN.md](../../../../DESIGN.md):

| Layer | Entities and responsibilities |
| --- | --- |
| Foundation tokens and exports (`@cherrystudio/ui`) | Canonical control size scale (`xs/sm/md/lg`), spacing token bindings, explicit `package.json` `exports` map, public prop/variant type exports, and re-exported Radix primitives (`Slot`, `RovingFocusGroup`). |
| Product composition primitives (`@cherrystudio/ui`) | Cross-domain components reused by at least two or three renderer domains: `IconButton`, `StatusBadge` / `Badge` `success`, compact `Alert`, functional `CopyButton`, composable `EmptyState`, `Card`/`Section`, `Toolbar`, `ListRow`/`SelectableRow`, `PopoverList` and `DialogContent` surface variants, and extensible `PageHeader`. |
| Overlay and interaction infrastructure (`@cherrystudio/ui` + renderer host) | Centralized z-index layer tokens, scroll-lock ownership, shared floating editor panel (portal, Escape, outside-click, focus trap, focus return), and unified `Selector.*` / `MenuList` keyboard + ARIA contracts. |
| Feature-domain compositions (`src/renderer/*`, `plugins/*`) | Domain-specific layouts, data fetching, store bindings, i18n copy, and justified bespoke surfaces (virtualized lists/tables, domain command palettes, FileTree row rendering, AppShell tab drag/pin mechanics). |

## Ownership and boundaries

Dependency direction is strictly downward from renderer and plugins into `@cherrystudio/ui`, with explicit non-goals preserved at every domain boundary:

| Owner | Authority and contract |
| --- | --- |
| `@cherrystudio/ui` (`packages/ui`) | Owns control size tokens, shared primitives/composites, public prop types, Storybook stories, component tests, and public export paths. Contains no renderer store hooks, business models, or hardcoded English user copy. |
| Official plugin host boundary (`src/main/features/plugins/package/official/hostExports.json`) | Owns which `@cherrystudio/ui` exports are bridged to official plugins; any deprecation or removal of an exported UI composite reconciles this manifest in the same wave. |
| Renderer domains (`src/renderer/pages/*`, `src/renderer/components/*`) | Compose `@cherrystudio/ui` primitives directly and own page geometry, domain state, and i18n strings. Must not import `@radix-ui/*` directly or reach into undeclared `@cherrystudio/ui/*` internal paths. |
| Tooling and lint guardrails (`scripts/ui-duplication-baseline.ts`, `scripts/lint/ui-composition.mjs`) | Own repeatable duplication measurement, delta reporting, and post-migration lint enforcement. |

Explicit non-goals (must not be force-migrated):

- Virtualized/listbox-owning surfaces (Global Search, Quick Panel, chat history list) retain their own virtualization and keyboard ownership while adopting compatible row/state primitives.
- Virtualized tables remain separate from non-virtualized `DataTable`; domain command palettes remain separate from generic `Command`.
- AppShell tab drag/pin behavior, `FileTree` row rendering, vendor overrides, hidden native file inputs, and app-shell window geometry remain domain-owned.

## Invariants

- **Single control height scale**: Interactive inputs and triggers (`Input`, `InputGroup`, `InputNumber`, `Select`, `Combobox`, `Button`, `SegmentedControl`) share one documented `xs/sm/md/lg` height/padding scale wired to shared tokens rather than per-family hardcoded Tailwind heights.
- **Promotion threshold**: A composite enters `@cherrystudio/ui` only when reused by at least two or three independent domains; one-off feature cards and page layouts stay with their feature owner.
- **No direct Radix or undeclared UI subpath imports in renderer**: After Wave 1 (#30381), `src/renderer/` imports Radix utilities only through `@cherrystudio/ui` and imports `@cherrystudio/ui` only via subpaths declared in `packages/ui/package.json`.
- **Accessible icon-only and composite controls**: Every `IconButton` requires an accessible label; custom overlays enforce Escape dismissal, focus trap, and focus return; pickers and tabs expose complete ARIA roles (`combobox`/`listbox`/`option`, `tablist`/`tab`) with IME-safe, locally scoped keyboard handling.
- **Locale-neutral shared composites**: Shared `@cherrystudio/ui` composites (`ConfirmDialog`, `DateTimePicker`, `PageSidePanel`) do not ship hardcoded English default UI copy; callers supply localized strings via `i18next`.
- **Single canonical selector architecture**: All remaining selector/picker keyboard and ARIA work extends [the shipped `Selector.*` architecture](../../implemented/simplification/2026-12-26-unify-composable-selector.md) rather than introducing another shell wrapper.

## Lifecycle, failure, and recovery

| Stage | Commit point and failure behavior |
| --- | --- |
| Wave 0 — Spec & baseline (#30380) | Locks architectural invariants and records `HEAD` counts via `pnpm ui:audit:baseline`. If a tracked metric pattern produces false positives or misses relative imports, fix the scanner and unit tests before using it to gate Wave 3. |
| Wave 1 — Foundation supply (#30381–#30383) | Delivers size tokens, export fixes, shared primitives, and overlay infrastructure in narrow PRs with unit tests and stories. If a shared API proves awkward during the first 1–2 pilot call sites, amend the Spec and primitive before broad Wave 2 rollout. |
| Wave 2 — Parallel domain migrations (#30384–#30389) | Migrates one domain per sub-issue (Selectors, Settings, Chat, Composer/RichEditor, Extensions/Agents/Files, Shell/Search/Notifications). Each PR keeps builds green, avoids touching unrelated domains, and is independently revertible if a visual or keyboard regression surfaces. |
| Wave 3 — Hygiene & enforcement (#30390) | Retires remaining dead/low-adoption composites after checking `hostExports.json`, enables lint guardrails against direct Radix and undeclared subpath imports, compares final counts against the Wave 0 baseline, and transitions this Spec to `implemented/`. |

## Falsifiable assumptions and revisit conditions

- **Shared surface variants eliminate most local `className` overrides**: Assumes adding explicit size/padding/list variants to `PopoverContent`, `DialogContent`, `DropdownMenuContent`, and `SelectContent` removes the majority of the 199 combined overlay `className` overrides across `src/renderer/`. *Revisit condition*: If >40% of overrides remain genuinely bespoke after S2 + Wave 2 pilot migrations, keep narrow composition slots rather than expanding variant matrices.
- **`SelectDropdown` and `CompositeInput` can be retired or narrowed safely**: Assumes `HistoryTopBar.tsx` is the sole renderer consumer of `SelectDropdown` and `CompositeInput` has zero renderer consumers, while official plugins either do not use them or can migrate to `Selector.*` / `InputGroup`. *Revisit condition*: If any shipped official plugin depends on `SelectDropdown` or `CompositeInput` at runtime, keep a deprecated re-export in `hostExports.json` until plugins upgrade.
- **Regex/path baseline scanning is sufficient for trend tracking in Wave 0–2**: Assumes fast source scanning in `scripts/ui-duplication-baseline.ts` gives accurate directional tracking across 2,600+ files without AST overhead, while hard CI enforcement in Wave 3 lives in Oxlint AST rules (`scripts/lint/ui-composition.mjs` and `scripts/lint/import-boundaries.mjs`). *Revisit condition*: Replace any noisy metric with an AST-backed rule earlier if contributor PRs hit false positives.

## Alternatives considered

- **Migrate renderer domains directly without a Wave 1 supply phase**: Rejected because current `@cherrystudio/ui` gaps (`Badge` lacking `success`, fixed `PopoverContent` width/padding, non-functional `CopyButton`, string-only `EmptyState`, missing `IconButton`/`Card`/`Toolbar`) are the exact root cause of the duplication; migrating first would only move local wrappers between folders.
- **Land all changes in one monolithic refactor branch**: Rejected because #30295 touches 150+ Settings files, 6+ renderer domains, and public `@cherrystudio/ui` exports simultaneously; a single PR cannot be safely reviewed, verified, or rolled back.
- **Force-migrate every bespoke surface into `@cherrystudio/ui`**: Rejected because virtualized lists, command palettes (Global Search, Quick Panel), FileTree rows, and AppShell tab drag/pin have domain-specific performance and interaction constraints that would bloat shared primitives.
- **Duplicate another selector abstraction**: Rejected because `Selector.*` is already shipped and verified in production across renderer and `plugins/vcs`.

## Proposal

Execute #30295 as a four-wave, eleven-sub-issue program tracked natively under #30295:

1. **Wave 0 — Contract & Baseline (#30380, this PR)**:
   - Publish this proposed Architecture Spec establishing the four-layer ownership model, control size contract, export boundary, overlay contract, and explicit non-goals.
   - Ship `pnpm ui:audit:baseline` ([ui-duplication-baseline.ts](../../../../scripts/ui-duplication-baseline.ts)) and unit tests ([ui-duplication-baseline.test.ts](../../../../scripts/__tests__/ui-duplication-baseline.test.ts)) supporting markdown, JSON, and `--compare` / `--fail-on-regression` modes.
2. **Wave 1 — `@cherrystudio/ui` Foundation (#30381, #30382, #30383)**:
   - Unify control size scale and spacing tokens, repair `packages/ui/package.json` `exports`, export missing prop types, fix `menuItemVariants` shadowing, and re-export required Radix primitives (#30381).
   - Ship missing high-reuse composition primitives (`IconButton`, `StatusBadge`/`Badge` `success`, compact `Alert`, functional `CopyButton`, composable `EmptyState`, `Card`/`Section`, `Toolbar`, `ListRow`/`SelectableRow`, `PopoverList`, `DialogContent` variants, extensible `PageHeader`) and remove hardcoded English default labels (#30382).
   - Centralize overlay layer ordering, scroll-lock ownership, and a shared floating editor panel primitive/hook (#30383).
3. **Wave 2 — Parallel Domain Migrations (#30384–#30389)**:
   - Unify selector/picker keyboard/ARIA contracts, fix Popover + `MenuList` arrow navigation (#25724), migrate remaining pickers, and resolve `SelectDropdown`/`CompositeInput` (#30384).
   - Consolidate Settings primitives, replace `popup.confirm`/callouts/search bars/dividers/API-key lists, and delete `ProviderSettings/primitives/classNames.ts` (#30385).
   - Consolidate Chat/Messages tool badges, disclosures, file/result cards, error fallbacks, and copy toolbars (#30386).
   - Delete dead `RichEditor/CommandListPopover.tsx`, migrate `LinkEditor`/`MathInputDialog` to the shared floating panel, deduplicate Composer chrome/pause buttons, and adopt shared row primitives in `QuickPanel` (#30387).
   - Consolidate Extensions, Local Agents, and Knowledge/Files status tones, callouts, loaders, headers, pickers, and preview toolbars (#30388).
   - Fix `AppShellTabBar` `tablist`/`tab` semantics and `SpotlightCoachmark` focus movement, and adopt shared search/empty/loading/error/resizable primitives across Shell, Global Search, and Notifications (#30389).
4. **Wave 3 — Library Hygiene & Guardrails (#30390)**:
   - Reconcile remaining low-adoption composites, document public vs internal components in `packages/ui/README.md` and Storybook, add Oxlint guardrails against direct Radix and undeclared subpath imports, re-run `pnpm ui:audit:baseline` to confirm downward trends, and transition this Spec to `implemented/`.

## Compatibility and migration

- Every Wave 1 primitive addition is additive and source-compatible with existing renderer and plugin consumers.
- Removing or renaming any top-level `@cherrystudio/ui` export (such as `SelectDropdown`, `CompositeInput`, or duplicate `menuItemVariants`) must update `src/main/features/plugins/package/official/hostExports.json` and run plugin tests in the same PR.
- No SQLite schema, IPC protocol, preference schema, or persisted user-state migration is required.
- Each Wave 2 sub-issue is broken into small, independently mergeable PRs (mechanical replacements separated from structural deletions) linked back to its sub-issue and #30295.

## Acceptance criteria

- AC1 — `pnpm ui:audit:baseline` runs deterministically across `src/renderer/` and reports baseline and `--compare` delta tables with unit test coverage (verification: unit)
- AC2 — `@cherrystudio/ui` enforces one unified `xs/sm/md/lg` control size scale across input/select/button/segmented families, resolves `menuItemVariants` shadowing, declares supported subpath exports, exports missing prop types, and eliminates all direct `@radix-ui/*` imports from `src/renderer/` (verification: unit)
- AC3 — `@cherrystudio/ui` ships tested and documented shared primitives (`IconButton`, `StatusBadge`/`Badge` `success`, compact `Alert`, functional `CopyButton`, composable `EmptyState`, `Card`/`Section`, `Toolbar`, `ListRow`/`SelectableRow`, `PopoverList`, `DialogContent` variants, extensible `PageHeader`) with no hardcoded English default labels in `ConfirmDialog`, `DateTimePicker`, or `PageSidePanel` (verification: unit)
- AC4 — Overlay layering, scroll-lock ownership, and a shared floating editor panel with focus trap/return are centralized, removing manual `z-10000`/`z-[10010]` hacks and `QuitConfirmationHost` Radix `aria-hidden` workarounds (verification: renderer)
- AC5 — Remaining pickers (`WorkspaceSelector`, `LanguagePicker`, `VertexAiSettings`, `HistoryTopBar`, `ModelSelector`) and Popover + `MenuList` menus implement unified scoped keyboard/ARIA semantics, and `SelectDropdown`/`CompositeInput` disposition is completed including `hostExports.json` reconciliation (verification: renderer)
- AC6 — Settings retires `ProviderSettings/primitives/classNames.ts`, collapses duplicated Settings primitive layers, consolidates API-key lists, and replaces Settings `popup.confirm`, local callouts, dividers, and hand-rolled search bars with shared primitives (verification: renderer)
- AC7 — Chat/Messages and Composer/RichEditor/QuickPanel remove dead `CommandListPopover.tsx`, migrate `LinkEditor`/`MathInputDialog` to the shared floating panel, and consolidate tool badges, disclosures, file/result cards, copy toolbars, composer docks, and QuickPanel row controls (verification: renderer)
- AC8 — Extensions, Local Agents, Knowledge/Files, and App Shell/Global Search/Notification surfaces adopt shared status, callout, loading, empty-state, and preview toolbar primitives, and fix `AppShellTabBar` `tablist`/`tab` semantics and `SpotlightCoachmark` focus movement without regressing exempted bespoke surfaces (verification: renderer)
- AC9 — Library hygiene pass documents public vs internal `@cherrystudio/ui` components, enforces lint guardrails against direct renderer `@radix-ui/*` and undeclared subpath imports, shows net reductions across tracked baseline metrics via `pnpm ui:audit:baseline --compare`, and passes visual checks in both light and dark themes (verification: Electron)
- AC10 — Architecture Spec passes `pnpm docs:check` while proposed and transitions cleanly to `implemented/` with full AC evidence once Waves 1–3 complete (verification: docs gate)

## Risks

- **Visual regression across light/dark themes when unifying control heights and surface defaults**: Mitigated by landing Wave 1 token/variant changes with Storybook coverage and performing targeted light/dark visual verification per migrated domain rather than flipping all callers at once.
- **Plugin runtime breakage from retiring unused renderer composites**: Mitigated by checking `src/main/features/plugins/package/official/hostExports.json` and plugin test suites before removing any top-level `@cherrystudio/ui` export.
- **Over-migration degrading virtualized or keyboard-specialized surfaces**: Mitigated by encoding explicit non-goals in this Spec and stamping them onto every Wave 2 sub-issue so contributors preserve bespoke virtualization and command-palette behavior.
- **Half-finished migration leaving old and new primitives side by side**: Mitigated by tracking concrete counts through `pnpm ui:audit:baseline`, structuring each domain sub-issue to end with deletion of the superseded local primitive, and locking Wave 3 lint guardrails.
