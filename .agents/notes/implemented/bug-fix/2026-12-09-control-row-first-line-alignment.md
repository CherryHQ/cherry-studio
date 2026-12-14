# Agent Note: First-line alignment for inline controls with ControlRow and ControlSlot

Status: implemented

English | [中文](2026-12-09-control-row-first-line-alignment.zh.md)

## Problem

Across Cherry Studio settings, dialogs, and TipTap task lists, rows pairing a `Checkbox` or `RadioGroupItem` with text used either flex `items-center` (drifting the control to the vertical midpoint whenever a localized or narrow-viewport label wraps onto multiple lines) or `items-start` with ad-hoc top margin offsets such as `mt-0.5` and `mt-px` (which only align for one combination of control size and text line-height and break across font sizes or `size="sm"` controls).

TipTap Markdown task lists had the same bug in `src/renderer/assets/styles/richtext.css`: `.tiptap ul[data-type='taskList'] li` used `align-items: center`, pulling the checkbox down to the middle line of any multi-line task item.

## Decision

Introduce `ControlRow` and `ControlSlot` in `@cherrystudio/ui` (`packages/ui/src/components/primitives/control-row.tsx`) using the CSS `1lh` unit to align inline controls with the first line of accompanying text regardless of control size (`sm`, default) or text line-height:

- `ControlRow` defaults to `<label>` (or `as="div"` when nested interactive controls or separate `<Label htmlFor>` associations are needed), applies `flex items-start gap-2 text-sm [&_[data-slot=label]]:leading-[inherit]`, and derives disabled cursor styling automatically from `[data-disabled]` inside `ControlSlot`.
- `ControlSlot` renders `inline-flex h-[1lh] shrink-0 items-center` (`data-slot="control-slot"`), automatically matching one line box height of the row typography and centering the control on the first line without magic margins.
- Migrate all 26 applicable renderer `Checkbox` / `RadioGroupItem` label rows, `gen-ui` `RadioGroup` / `CheckboxGroup`, UI primitives `Field` (`horizontal` / `responsive` orientation, replacing `mt-px`), and checkbox/radio Storybook stories to `ControlRow` and `ControlSlot`, removing manual `mt-0.5` / `mt-px` compensations while leaving table selection cells, media/avatar cards, toolbars, and visual icon radio cards untouched.
- Update `.tiptap ul[data-type='taskList'] li` in `src/renderer/assets/styles/richtext.css` to `align-items: flex-start` and set `li > label` to `height: 1lh; line-height: var(--editor-paragraph-line-height, 1.6)` matching `.tiptap p`.
- Add three `shadcn/no-restyle` rules in `oxlint.config.mts` (extending the setup in [shadcn-lint](../process/2026-11-11-shadcn-lint.md)) banning vertical compensation utilities (`m-*`, `mt-*`, `mb-*`, `my-*`, `translate-y-*`, `self-*`) on `Checkbox` / `RadioGroupItem`, `items-*` overrides on `ControlRow`, and `h-*` / `items-*` / vertical offset overrides on `ControlSlot`.

## Alternatives considered

- Keeping `items-start` with standardized `mt-0.5` offsets: couples alignment to a hardcoded 16px box on a 20px line box and breaks on `text-xs`, `leading-relaxed`, or `size="sm"` controls.
- Baking a `1lh` wrapper directly inside `Checkbox` and `RadioGroupItem`: breaks non-text layout slots such as table selection cells, icon cards, and custom flex containers.
- Relying on convention without lint enforcement: invites future contributors to re-introduce `mt-0.5` or `items-center` overrides on `ControlRow` and `ControlSlot`.

## Consequences

Inline control rows stay centered on line 1 on both single-line and multi-line wrapped labels without per-call-site spacing tweaks. New vertical offset utilities (`mt-*`, `my-*`, etc.) on `Checkbox`, `RadioGroupItem`, or `ControlSlot`, or `items-*` overrides on `ControlRow`, now fail `pnpm lint` (`oxlint --deny-warnings`) because Oxlint treats `@shadcn/no-restyle` violations as errors/warnings in UI scopes.

`ControlRow` assumes `1lh` CSS support, which Chromium 156 / Electron 45 supports; non-text checkbox slots (tables, avatar/media cards, floating toolbars) intentionally remain standalone controls.

## Verification

- Regression — `pnpm test:pkg:ui packages/ui/src/components/primitives/__tests__/control-row.test.tsx packages/ui/src/components/composites/gen-ui/__tests__/gen-ui-renderer.test.tsx`: 2 files / 23 tests passed, verifying `ControlRow` default `<label>` and `as="div"` semantics, `h-[1lh]` slot markup, custom slot helpers, and gen-ui `CheckboxGroup`/`RadioGroup` rendering.
- Regression — `pnpm test:scripts scripts/lint/__tests__/repository-rules.test.ts`: 1 file / 4 tests passed, verifying `@shadcn/no-restyle` rejects forbidden vertical alignment compensation on `Checkbox`, `RadioGroupItem`, `ControlRow`, and `ControlSlot` while allowing valid spacing classes like `gap-3`.
- Regression — `pnpm test:renderer` (`DeviceConnectionsSettings.test.tsx`, `DiagnosticBundlePanel.test.tsx`, `ClearCachePopup.test.tsx`, `SelectionAssistantSettings.test.tsx`) plus `pnpm lint` and typechecks (`type:check`, `theme:check`, `typecheck:web`): 4 files / 71 tests passed, 0 lint warnings or errors across 10,779 files.
- macOS — Electron debug build driven over CDP at `960x720` Light mode comparing baseline `origin/main` (`a6cc5f33db77`) against this PR's code state: Diagnostic Bundle 2-line consent checkbox delta to first-line center dropped from `10.25px` to `0.25px`, and TipTap 3-line task list item delta dropped from `25.89px` to `0.3px` (1-line item unchanged at `0.3px`).
