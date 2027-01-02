# @cherrystudio/ui

Cherry Studio UI component library for React applications.

## ✨ Features

- 🎨 **Design System**: Cherry Studio primitive palettes, product semantics, and Shadcn-compatible theme mappings
- 🌓 **Dark Mode**: Built-in light and dark theme support
- 🚀 **Tailwind v4**: Built on top of the latest Tailwind CSS v4
- 📦 **Flexible Imports**: Two style integration modes for different adoption paths
- 🔷 **TypeScript**: Complete type definitions and editor support
- 🎯 **Low Collision**: CSS variable isolation without taking over app runtime state by default

---

## 🚀 Quick Start

### Install

```bash
npm install @cherrystudio/ui
# peer dependencies
npm install motion react react-dom tailwindcss
```

> The recommended integration style in this repository is to use the package export entry points:
> `@cherrystudio/ui`
> `@cherrystudio/ui/components`
> `@cherrystudio/ui/icons`
> `@cherrystudio/ui/utils`
> `@cherrystudio/ui/styles/tokens.css`
> `@cherrystudio/ui/styles/theme.css`
>
### Packaged WebViews

Import `@cherrystudio/ui/styles/typography.css` in the [page entry](../../plugins/github/src/ui/GitHubApp.tsx) to bundle the desktop fonts. Import `@cherrystudio/ui/styles/tailwind.css` in the [page stylesheet](../../plugins/github/src/ui/page.css) to include the theme and utility classes used by the distributed components. Scan only the page’s own sources. The UI package declares its own Tailwind sources.

For an annotated single-file patch, import `PatchDiff` from `@cherrystudio/ui/diff` and pass the page’s light or dark mode. This entry keeps the diff library out of the main UI entry.

### Two Integration Modes

#### Mode 1: Full Theme Contract ✨

Use the full Cherry Studio design system so Tailwind theme tokens resolve to Cherry Studio values.

```css
/* app.css */
@import '@cherrystudio/ui/styles/theme.css';
```

**Characteristics:**

- ✅ Use standard Tailwind utility names directly (`bg-primary`, `bg-red-500`, `p-4`, `rounded-lg`)
- ✅ Colors resolve to Cherry Studio design values
- ✅ Uses Tailwind's standard numeric spacing scale
- ✅ Includes Shadcn-derived radii through `rounded-4xl` plus `rounded-full`; smaller Cherry aliases remain available for compatibility
- ⚠️ Overrides the default Tailwind theme contract for the imported app bundle

**Example:**

```tsx
<Button className="bg-primary text-red-500 p-4 rounded-lg">
  {/* bg-primary -> the current primary action semantic */}
  {/* text-red-500 -> Cherry Studio red-500 */}
  {/* p-4 -> Tailwind numeric spacing */}
  {/* rounded-lg -> semantic radius token */}
</Button>

<div className="rounded-4xs">Tiny radius (0.03125rem)</div>
<div className="rounded-xs">Small radius (0.125rem)</div>
<div className="rounded-md">Medium radius (0.5rem)</div>
<div className="rounded-xl">Large radius (0.875rem)</div>
<div className="rounded-full">Full radius (9999px)</div>
```

#### Mode 2: Selective Foundation Consumption 🎯

Import only primitives and existing foundation providers, then decide which values your design system exposes.

```css
/* app.css */
@import 'tailwindcss';
@import '@cherrystudio/ui/styles/tokens.css';

/* Re-export only the parts you need */
@theme inline {
  --color-primary: var(--cs-brand-500); /* Adopt a Cherry Studio foundation value */
  --color-red-500: oklch(...); /* Keep your own red scale */
  --radius-lg: 1rem; /* Keep your own radius */
}
```

**Characteristics:**

- ✅ Does not override the full Tailwind theme
- ✅ Gives access to Cherry Studio foundation values (`var(--cs-brand-500)`, `var(--cs-red-500)`)
- ✅ Lets you choose what to adopt and what to keep
- ✅ Works when you already own the semantic contract and only need selected Cherry Studio foundations
- ⚠️ Does not expose the complete Shadcn or Cherry Studio product contract

**Component consumption after defining the adapter:**

```tsx
{/* The consumer-owned adapter maps its primary utility to the selected foundation value. */}
<button className="bg-primary text-primary-foreground">Use the adopted primary color</button>

{/* Keep your original Tailwind theme untouched */}
<div className="bg-red-500">
  Use the default Tailwind red
</div>

{/* Components consume the consumer-owned utility contract, not raw --cs-* providers. */}
<div className="rounded-lg bg-primary text-primary-foreground" />
```

`src/styles/contract.css` is an internal composition layer used by the generated `theme.css` entry to preserve the
foundation → runtime input → Shadcn → product import order. It is not a public package export or a supported
consumer entry point.

### CSS Variable Rules

The normative v2 architecture, Shadcn contract, and migration boundary are defined in
[Design Token System](./docs/design-token-system.md). Official Shadcn variables remain unprefixed; approved
Cherry Studio product variables extend the same unprefixed public namespace. Use the
[Variable Catalog](./docs/variable-catalog.md) to select a stable role and distinguish runtime API from internal
providers and tooling-only historical names.

To avoid mixing value sources, semantic variables, theme mappings, and runtime overrides, use these rules:

1. `--background`, `--primary`, `--muted-foreground`, and the other variables in `shadcn.css` are the official Shadcn contract
2. Approved Cherry Studio product semantics are also unprefixed, such as `--success` and `--background-subtle`
3. Historical migration names are tooling-only and must not be recreated as runtime product variables
4. Shared `--cs-*` variables are internal value providers; a selective-foundation consumer may reference primitive
   providers only while defining its own adapter, not from ordinary component styles. `--cs-theme-*` is the reserved
   host-written input subset
5. `--color-*`, `--radius-*`, and `--font-*` are Tailwind adapter output, not another semantic input layer. Only the
   adapter owner declares `--color-*` inside `@theme`; component CSS, page CSS, and renderer
   TypeScript/TSX-authored styles must neither declare nor consume `--color-*`. Components normally consume generated
   radius and typography mappings through Tailwind utilities.
6. `--cs-theme-*` is a controlled host-written input, not a component-facing semantic role or Tailwind utility
7. Component-, page-, and Electron-shell variables stay in their owning stylesheet and are not added to the shared contract merely because they are CSS custom properties

Default consumption rules:

1. Regular application packages should depend on `@cherrystudio/ui/styles/theme.css` by default
2. Components should prefer semantic utilities such as `bg-background`, `text-muted-foreground`, and `bg-success`; custom CSS may use the matching official or product variable
3. Only design-system-adjacent packages that explicitly need foundation-level access should depend on `@cherrystudio/ui/styles/tokens.css`
4. Runtime theme logic should write shared theme values only through registered `--cs-theme-*` inputs, not directly to official semantics or derived `--color-*` variables; renderer-only runtime values stay owner-local under `--app-*`

### Shadcn CLI Ownership

Use the Shadcn CLI to scaffold or update component source and dependency metadata only. Cherry Studio's authored
theme layers and generator own the shared CSS contract, even though `components.json` points the CLI at the generated
`src/styles/theme.css` entry.

- Do not retain direct CLI edits to `src/styles/theme.css`; `pnpm theme:build` is its only writer.
- Review any CSS proposed by `shadcn add` and place it according to ownership: official semantics in `shadcn.css`,
  Cherry Studio product semantics in `product.css` and `theme-contract.ts`, and component-local styles with the
  component.
- Add Tailwind mappings through the theme generator rather than by hand-editing its output.
- Run `pnpm theme:build` followed by `pnpm theme:check` after accepting a component that changes theme requirements.

## Usage

### Basic Components

```tsx
import { Button, Input } from '@cherrystudio/ui'

function App() {
  return (
    <div>
      <Button variant="default" size="default">Click me</Button>
      <Input
        type="text"
        placeholder="Type here"
        onChange={(event) => console.log(event.currentTarget.value)}
      />
    </div>
  )
}
```

### Modular Imports

```tsx
// Components only
import { Button } from '@cherrystudio/ui/components'

// Utilities only
import { DIALOG_CLOSE_DURATION_MS, DIALOG_UNMOUNT_DELAY_MS, toUndefinedIfNull } from '@cherrystudio/ui/utils'
```

## Development

```bash
# Install dependencies
pnpm install

# Development mode
pnpm dev

# Build
pnpm build

# Type check
pnpm type:check

# Validate the variable graph, generated adapter, registry, and renderer authored-CSS boundary
pnpm theme:check

# Run tests
pnpm test
```

### Headless Code Highlighting

`@cherrystudio/ui/code-highlight` exposes language/theme metadata, a lazy Highlights runtime,
synchronous document sessions, and a bounded asynchronous snapshot executor. It imports neither
React nor application services; metadata access does not initialize WASM. Import this subpath
instead of the component entry in workers and editor adapters.

`createCodeHighlightPlugin({ execute, themes })` connects the Markdown renderer to a snapshot executor.
Standalone Markdown defaults to a shared local executor and GitHub light/dark themes. The app
injects its renderer worker executor and viewer theme preferences. Adopted message editors use the same selected code palette; generic CodeMirror editors and standalone UI consumers retain their own themes.

`@cherrystudio/ui/code-block` supplies the shared code-block language loader, semantic
HighlightStyle, palette variables and incremental parser documents. CodeViewer range jobs
and Tiptap decorations use it in the existing renderer worker; adopted message editors install the same syntax
classes and palette. Snapshot/HTML/Markdown jobs use its bounded snapshot adapter as well. It does not construct EditorView or import application services.
`readCodeBlockState` reads an already parsed editor range to preserve syntax on the first
viewer paint; it returns `null` when that range is not parsed, without starting parsing.
Grammar modules can still depend on CodeMirror runtime modules and are cached separately
in the worker and renderer.

### Mermaid Diagrams

`@cherrystudio/ui/mermaid` renders Mermaid source with Merman (`@mermanjs/web-render`, Mermaid
compiled from Rust to WASM). `renderMermaidSvg(source, { theme, diagramId })` loads the runtime once
per realm on first use and measures labels with an `OffscreenCanvas`, so it runs on the page or in a
Web Worker; the app runs it in a worker. A worker must load the theme's `fontFaces` first, which
`renderMermaidSvg` does. It applies shared Cherry Studio colours through Mermaid's site configuration.
The Markdown `withMermaid()` preset uses the same renderer.

### Charts

`@cherrystudio/ui/chart` draws bar, line and pie charts with ECharts, taking colours from the
`--chart-*` theme variables and following theme changes. It is a separate entry so that the main
component entry never loads ECharts; consumers usually load it lazily.

### Generative UI

`@cherrystudio/ui/gen-ui` renders a `render_ui` tool input as Cherry Studio components through
json-render. `@cherrystudio/gen-ui-protocol` owns the catalog and reads the input into a document with
every platform-neutral decision made, so this entry maps node types to components, adds the Tab labels and
column-ordered Table cells json-render needs, the placeholders of a Grid row still being written, and holds
form values. Callers supply the tool arguments, as text while they stream, whether controls accept input,
where a Button's message goes, and an optional draft. While `streaming` is set, text is read as far as it has
arrived and placeholders hold space for what is still to come. For pictures, callers can also turn a local
file path into a loadable address and replace the plain `img` with their own component; without a path
resolver, a local picture shows its alt text. The Gen UI section of Storybook documents each catalog component, with controls
generated from the protocol schema.

### Icon Generation

Provider and Model logos are full-canvas tiles. Source SVGs own each brand's artwork scale and negative space;
callers size the complete tile without adding another inset or enlarging its canvas. Neutral light backgrounds
use `var(--icon-neutral-background, #FFFFFF)` so a host can provide a presentation surface without recoloring the
mark. Fixed brand backgrounds remain part of the artwork. Mini-app launchpad tiles set this component-local
variable to `--muted` in light mode and reset it in dark mode, preserving the icon's existing dark treatment.
Monochrome marks use theme-specific foregrounds and backgrounds; fixed brand-color artwork retains its original
palette. Generic action glyphs remain separate.

Use the package command for all icon generation so ESLint fixes and the repository formatter run after the generated files are updated.

In this command, `--type=icons` means general UI icons that are not Provider or Model logos.

```bash
# Generate general icons, Providers, and Models
pnpm icons:generate

# General icons
pnpm icons:generate --type=icons

# Provider icons, Avatars, barrels, catalogs, and per-icon loaders
pnpm icons:generate --type=providers

# Model icons, Avatars, barrels, and per-icon loaders
pnpm icons:generate --type=models
```

| Type        | SVG source                            | Generated output                                                                 |
| ----------- | ------------------------------------- | -------------------------------------------------------------------------------- |
| `icons`     | `icons/general/*.svg`                 | General React icon components and their barrel                                   |
| `providers` | `icons/providers/{light,dark}/*.svg` | Provider light/dark components, metadata, Avatars, barrels, catalogs, and loaders |
| `models`    | `icons/models/{light,dark}/*.svg`    | Model light/dark components, metadata, Avatars, barrels, and loaders              |

Import key-based lookup APIs from `@cherrystudio/ui/icons`. Static provider components intentionally use the
separate `@cherrystudio/ui/icons/providers` entry so the ordinary lookup path does not evaluate the full provider barrel.
Provider components are intentionally no longer re-exported from `@cherrystudio/ui/icons`; static consumers must use
the provider entry explicitly.

Generation uses a hash cache and skips unchanged SVG files. Use the optional arguments when a narrower or clean regeneration is needed:

```bash
# Regenerate one provider and its Avatar/catalog/loader entries
pnpm icons:generate --type=providers --only=opencode

# Regenerate multiple models
pnpm icons:generate --type=models --only=claude,gemini

# Ignore the hash cache and regenerate every provider
pnpm icons:generate --type=providers --force
```

- Omitting `--type` generates all three groups in order: `icons`, `providers`, then `models`.
- `--type=icons|providers|models` limits generation to one source and output group.
- `--only=<name[,name]>` limits Provider or Model component and Avatar generation to the listed names.
- `--force` bypasses the SVG hash cache.

Provider and Model generation runs the SVG component stage first and the Avatar plus lookup-artifact stage second. The `posticons:generate` lifecycle script fixes the generated icon files with Oxlint, then runs the repository formatter once after both stages complete. Internal scripts under `scripts/` are still available for pipeline development, but normal usage should go through `pnpm icons:generate`.

## Package Surface

The `packages/ui` workspace contains both runtime code and development-only assets.

- Runtime surface:
  - `src/`
  - `dist/` build output
  - package export entry points declared in `package.json`
- Development assets:
  - `stories/` and `.storybook/`
  - `scripts/` used for icon and theme generation
  - `icons/` source assets used by the generation pipeline
  - `docs/` for migration and reference material

Only the runtime surface should be treated as consumable package API.

### Structural Markers

`packages/ui` keeps Shadcn-compatible `data-slot` attributes for component-internal styling and its standalone build.
When Cherry Studio consumes the package source, the app's UI-contract generator treats those markers as structural
semantics and emits the corresponding public `data-ui` `part:*` tokens without removing the original attributes.
Existing renderer code, application tests, and custom themes that use `data-slot` continue to work; new selectors can
use the generated semantic layer. The application-level token grammar, stability tiers, maintained anchors, and
selector rules are defined by the
[UI Semantic Contract](../../docs/dev/references/components/ui-semantic-contract.md). Explicit roles and maintained `part:*` tokens
are public selectors; inferred roles are best-effort discovery coordinates.

## Directory Structure

```text
docs/                    # Migration plans and reference docs
src/
├── components/
│   ├── primitives/     # Primitive components
│   ├── composites/     # Composite components
│   ├── icons/          # Icon runtime exports and catalogs
│   └── index.ts
├── hooks/              # React Hooks
├── lib/                # Internal utilities
├── styles/             # Tokens and theme entry files
├── utils/              # Utility functions
└── index.ts            # Main runtime entry point
scripts/                # Theme and icon generation tooling
stories/                # Storybook stories and sandbox usage
icons/                  # Raw icon assets for code generation
```

## Naming Conventions

All file and directory names under `packages/ui/` follow **kebab-case** (per shadcn CLI convention and project-wide rule §4.5 in [`../../docs/dev/references/architecture/naming-conventions.md`](../../docs/dev/references/architecture/naming-conventions.md)). This covers `primitives/`, `composites/`, `icons/`, `hooks/`, and `stories/` alike. Exported identifiers inside files remain `PascalCase` for components and `camelCase` for utilities and hooks.

Examples:

- `button.tsx` exports `Button`
- `data-table.tsx` exports `DataTable`
- `error-boundary/index.tsx` exports `ErrorBoundary`
- `use-dnd-reorder.ts` exports `useDndReorder`
- `use-sliding-indicator.ts` exports `useSlidingIndicator`

## Components

### Button

A button component with multiple variants and sizes.

**Props:**

- `variant`: `default` | `destructive` | `outline` | `secondary` | `emphasis` | `ghost` | `link`
- `size`: `default` | `sm` | `lg` | `icon` | `icon-sm` | `icon-lg` | `icon-navbar`
- `loading`, `loadingIcon`, `loadingIconClassName`: loading-state controls
- `asChild`: render through Radix `Slot`
- all standard React button props

#### Icon sizes

`Button` gives direct SVG children a default `size-4` unless their class contains `size-`.
The `icon-navbar` variant forces direct SVG children to 18px. With `asChild`, the slotted element becomes the button root.
Nested icons keep their own dimensions. Give a wrapped Lucide icon a `size` prop, a `size-*` class, or a size on
the wrapper's SVG selector. A size on the wrapper alone does not resize its SVG.

#### Icon colors

[`Button`](./src/components/primitives/button.tsx) makes Lucide descendants without `lucide-custom` inherit the
button text color through `[&_.lucide:not(.lucide-custom)]:text-current`. This selector can override a foreground
utility placed directly on the icon.

For an intentionally different icon color, prefer [`<Icon />`](#icon) with a semantic `tone` (which adds
`lucide-custom` and `strokeWidth={1.5}` automatically), or put **both** `lucide-custom` and the semantic foreground
utility on the icon. For the built-in loading spinner, pass both through `loadingIconClassName`:

```tsx
<Button variant="outline" loading={loading} loadingIconClassName="lucide-custom text-muted-foreground">
  <Play className="lucide-custom size-3.5 text-muted-foreground" />
  {label}
</Button>
```

Use the same classes for conditional replacement icons and custom `loadingIcon` elements. Leave the marker off
when the icon should inherit the button variant's text color, such as a primary or destructive action. Avoid
hard-coded colors, `!important`, or page-level SVG overrides to bypass this contract.

### Icon

Shared UI icon primitive that owns Cherry Studio's default icon scale (`xs`: 12px, `sm`: 14px, `md`: 16px, `lg`: 20px,
`xl`: 24px), stroke weight (`DEFAULT_ICON_STROKE_WIDTH = 1.5`), and semantic tone contract.

```tsx
import { FileDiff } from 'lucide-react'
import { Icon } from '@cherrystudio/ui'

<Icon icon={FileDiff} size="sm" tone="muted" />
```

- Non-default `tone` values (`muted`, `info`, `success`, `warning`, `error`, `destructive`) automatically apply
  `lucide-custom` alongside the semantic text token so `Button` does not override them.
- Decorative icons default to `aria-hidden="true"`; pass `aria-label` to expose `role="img"`.
- `GenUiIcon` builds on this same contract so plugin and GenUI icons match host stroke weight and sizing without
  encoding visual tokens in layout helpers.

### Icon

Shared UI icon primitive that applies Cherry Studio's size tokens (`xs` `12px`, `sm` `14px`, `md` `16px`, `lg` `20px`, `xl` `24px`), default stroke width (`1.5`), semantic foreground tones (`default`, `muted`, `primary`, `info`, `success`, `warning`, `error`, `destructive`), and accessibility defaults (`aria-hidden` unless `aria-label` is supplied).

```tsx
import { Icon } from '@cherrystudio/ui'
import { CheckCircle2, RefreshCw } from 'lucide-react'

<Icon icon={CheckCircle2} size="sm" tone="success" />
<Icon icon={RefreshCw} size="sm" className={cn(refreshing && 'motion-safe:animate-spin')} />
```

- Non-default `tone` values automatically include `lucide-custom` so semantic colors are preserved inside `Button` and other containers.
- Use `<Icon />` for standalone semantic/status icons, cross-boundary plugin/GenUI icons, and any icon that would otherwise combine manual `size-*`, `strokeWidth`, and `lucide-custom text-*` classes.
- Plain Lucide icons placed directly inside container primitives that already govern size and `currentColor` (`Button`, `ItemMedia`, menus) do not need an extra `<Icon />` wrapper.

### Input

The Shadcn-compatible native input primitive.

**Props:**

- accepts standard React input props, including native `type`, `value`, and event-based `onChange`
- use `aria-invalid` for invalid-state styling
- use `className` for supported layout composition

### Composer

Branded lightweight composer shell for comment boxes, reply drafts, and plugin inputs. Composes `Composer`,
`ComposerHeader`, `ComposerInput`, `ComposerFooter`, `ComposerTools`, and `ComposerSubmit`.

- Owns `--composer-surface`, border radius, focus-visible ring/halo, borderless auto-sizing input padding, and
  `Cmd/Ctrl+Enter` submission.
- Supports `size` (`default` | `sm`) and `layout` (`stacked` | `inline`).
- `ComposerSubmit` renders a circular icon send button when given no children (supply `aria-label`) or a labeled
  primary button when given children.
- Keep consumer `className` on `Composer` limited to outer layout positioning (e.g. width/margin); do not restyle
  its surface, border, radius, or padding.

### ControlRow and ControlSlot

Use `ControlRow` whenever an inline `Checkbox` or `RadioGroupItem` sits beside label text, instead of `items-center` (which slides the control to the middle when the label wraps) or `items-start` with manual `mt-*` / `translate-y-*` offsets.

- `ControlRow` aligns items to the top (`items-start`) and wraps the `control` prop inside `ControlSlot`, which sets `height: 1lh` (`h-[1lh]`) and centers the control vertically against the first line of text at any control size, font size, or line height.

### Item

List-row primitive (`Item`, `ItemGroup`, `ItemMedia`, `ItemContent`, `ItemTitle`, `ItemDescription`, `ItemActions`,
`itemVariants`, `itemMediaVariants`).

- Use `size="compact"` (`min-h-7 flex-nowrap gap-2 px-3 py-1 text-[13px] leading-5`) with
  `<ItemMedia variant="icon-compact">` (`14px` / `1.5` stroke leading icon) for dense desktop rows such as Agent
  Overview entries, keeping left inset (`12px`) and icon-to-label spacing (`8px`) consistent across sections.
- By default `ControlRow` renders a `<label>`. Pass `as="div"` when linking explicitly via `id`/`htmlFor` (e.g. with `<Label>` or when the text includes links/buttons).
- Put typography utilities (`text-*`, `leading-*`) on `ControlRow` rather than only on a child text node so `ControlSlot`'s `1lh` matches line 1 of the label.
- Use `ControlSlot` directly for additional leading inline items (such as an icon beside a checkbox) or inside `Field orientation="horizontal"`.

## Hooks

### useDndReorder

Keeps drag reordering correct when the rendered list is a filtered subset of the source list.

### useSlidingIndicator

Tracks the active item's position and size along `x` or `y` using primitive effect keys so parent re-renders never cancel in-flight sliding CSS transitions.

## Utilities

### toUndefinedIfNull(value)

Converts `null` to `undefined` at API boundaries.

### toNullIfUndefined(value)

Converts `undefined` to `null` at API boundaries.

### DIALOG_CLOSE_DURATION_MS

Duration of the Dialog CSS close animation: 200 ms.

### DIALOG_UNMOUNT_DELAY_MS

Delay for imperative Dialog hosts before unmounting: 200 ms.

## License

MIT

## ScrollArea spacing contract

`ScrollArea.className` owns the scroll region's dimensions and boundary. `viewportProps` owns
scroll events, focus, and viewport behavior. Neither carries content padding; put that spacing
in `contentProps.className`. The scrollbar stays anchored to the root, independently of the
content inset. Internal scrollbar track spacing is part of the primitive and remains unchanged.

```tsx
<ScrollArea
  className="max-h-60"
  viewportProps={{ className: 'overflow-x-hidden', tabIndex: 0 }}
  contentProps={{ className: 'pl-5 pr-3' }}>
  {children}
</ScrollArea>
```

An ancestor with padding still insets the whole scroll region. For edge-aligned nested lists,
keep the group full width, pad its heading and content separately, and reserve a separate lane
for the outer scrollbar when both tracks can be visible. Preserve native scroll chaining.
Use `orientation="none"` (or narrow `orientation` to the active scroll axis) when temporarily
disabling scrolling on a `ScrollArea`; overriding `overflow-hidden`/`overflow-y-hidden` on
`viewportProps` or hiding `[data-slot="scroll-area-scrollbar"]` via CSS leaves Radix scrollbars
and viewport scrollability out of sync.
The `cherry-scroll-area/no-container-padding` and `cherry-scroll-area/no-viewport-overflow-hide`
Oxlint rules check these consumer contracts; they cannot decide whether an ancestor's inset is
intentional or verify rendered geometry.
