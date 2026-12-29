---
description: Current Mermaid, PlantUML, SVG, and Graphviz preview pipeline with sanitized Shadow DOM rendering and shared controls
sources:
  - src/renderer/components/Preview
  - packages/ui/src/lib/mermaid
  - src/renderer/services/MermaidRenderService.ts
  - src/renderer/services/PlantUmlRenderService.ts
  - src/renderer/workers/mermaid.worker.ts
  - src/renderer/workers/plantUml.worker.ts
---

# Image Preview Components

`src/renderer/components/Preview/` provides the special-language previews used
by `CodeBlockView`. The current language mapping is:

| Code language | Component | Renderer |
|---|---|---|
| `mermaid` | `MermaidPreview` | Merman (Rust Mermaid compiled to WASM) through `@cherrystudio/ui/mermaid` |
| `plantuml` | `PlantUmlPreview` | Local PlantUML TeaVM engine with Viz.js |
| `svg` | `SvgPreview` | Supplied SVG string |
| `dot`, `graphviz` | `GraphvizPreview` | Lazily initialized `@viz-js/viz` instance |

The four components are lazy-loaded by
`CodeBlockView/constants.ts::SPECIAL_VIEW_COMPONENTS`.

## Shared rendering path

Mermaid, SVG, and Graphviz pass their renderers to `useDebouncedRender`. All
four formats display the result through `ImagePreviewLayout`:

```text
source change
  → useDebouncedRender (300 ms by current callers)
  → format-specific renderer
  → renderSvgInShadowHost
  → ImagePreviewLayout
    ├─ loading overlay or failure placeholder
    ├─ sanitized SVG in Shadow DOM
    └─ optional ImageToolbar
```

`useDebouncedRender` owns the host ref, loading/error state, debounced trigger,
and cancellation. Rendering runs inside `React.startTransition`. Only the current
render request updates loading and error state, including during the debounce
delay. A committed source or renderer change retires previous requests before
passive effects. Cancelling drops the pending debounce and retires its status
updates. An asynchronous renderer that has already started continues to own its
output.

## SVG boundary

All four formats end at `renderSvgInShadowHost`. Before parsing, it sanitizes the
SVG with DOMPurify, allowing the additional SVG tags/attributes required by the
renderers. It then parses the result as SVG, falls back to an HTML parse only to
recover an SVG element, normalizes its sizing, and mounts it in an open Shadow
DOM with local base styles. Sizing defaults to `fit: 'width'`: the SVG scales to
the host's width up to its own width. `fit: 'contain'` also fits the host's
height, centres the SVG, and never enlarges it past its own height; it is meant
for hosts with a fixed height, such as the Mermaid file preview.

Shadow DOM provides style isolation; DOMPurify is the content-safety boundary.
Do not replace this path with direct `innerHTML` in a preview component.

## Shared layout and controls

`ImagePreviewLayout` uses `useImageTools` for pan, zoom, copy, download, and
expanded-dialog behavior. When `enableToolbar` is true, `ImageToolbar` exposes:

- four-direction pan in 20 px steps;
- zoom in/out in 0.1 steps;
- reset to absolute pan `(0, 0)` and zoom `1`;
- expanded dialog.

Tab enters and leaves the toolbar, which stays visible while a control has
focus. Arrow keys move between controls, and Home and End move to the first
and last controls.

The layout exposes pan, zoom, copy, download, and the expanded dialog through
its preview ref so `CodeBlockView` tools and the RichEditor code block toolbar
can operate on the same SVG. The Notes editor keeps zoom and pan in the
expanded dialog, because an inline diagram scrolls with the note.

A render failure covers the preview area with a neutral placeholder (a localized
title and a Details link). The area keeps its size while the previous render stays
mounted, as with Mermaid. When the renderer clears the host before failing, as
`renderSvgInShadowHost` does for input with no usable SVG, the placeholder fills
only the minimum preview height. The layout isolates its stacking context, so a
host toolbar drawn over the preview, such as the RichEditor code block header,
stays clickable above the placeholder.
The layout reports the failure through the optional `onErrorChange` prop.
Mermaid, Graphviz, and PlantUML quote the diagram source in parser messages. Details
shows that original message on the device; logs of a failed Mermaid or Graphviz
render, and the error context in diagnostic exports and uploads, carry only the
parser category and line or offset (`diagramReportMessage.ts`).
`CodeBlockView` uses it to drop its copy-image and image-download actions until
a render succeeds. `MermaidFilePreview` uses it to disable its header toolbar
actions, so they never act on a diagram hidden under the placeholder.

SVG, Graphviz, PlantUML, and Mermaid diagrams are centered in their host.

## Format-specific behavior

### Mermaid

`MermaidPreview` renders through `mermaidRenderService`, which runs
`renderMermaidSvg` from `@cherrystudio/ui/mermaid` in a dedicated Web Worker
(`workers/mermaid.worker.ts`), so layout never blocks the window. The service
keeps one render in flight; a newer request for a diagram still waiting in the
queue replaces it, and every caller of that diagram receives the newer SVG. A
render that runs longer than 10 s is stopped by terminating the worker, and a
crashed worker is replaced when the next job is dispatched. If starting the
worker or posting a job throws, that job fails and the next queued job can try
a fresh worker. Folded or hidden diagrams render independently of host size.

Labels are measured with an `OffscreenCanvas` (`canvas-text-measurer.ts`), which
works in the worker. HTML labels use the line height supplied by Merman. The
worker loads the page's `@font-face` web fonts for the theme's font
list (`fonts.ts`), because a worker cannot see the page's fonts; without them it
would measure with a fallback font and labels would not fit.

The renderer supplies Cherry Studio's shared surface, text, border, and chart
colours through Mermaid's site configuration. The SVG background is transparent,
and labels use the document body font. Node drop shadows are turned off. The
preview re-renders when the app theme changes.

Merman's `interactive` resource profile is used with only its layout-work limit
raised, because the default already rejects a 200-node flowchart. Time is bounded
by the worker deadline instead.
When a newer source fails to render, the previous diagram stays mounted under
the failure placeholder.

In flowchart labels, enclose LaTeX in `$$`. Merman 0.11 parses `<` as label markup,
so use `\lt` inside formulas. The quoted-label parser consumes one layer of
backslash escapes. To pass a LaTeX row separator `\\` to a multiline environment
such as `cases`, write `\\\\` in the Mermaid source.

### PlantUML

Completed Markdown PlantUML blocks open in preview by default. Streaming blocks
show source until generation ends. The source and preview are still available
through the code block toolbar.

`PlantUmlPreview` debounces changes for 300 ms and sends source to a shared
Web Worker that runs the PlantUML TeaVM headless engine. Graphviz-based layouts
use Viz.js. The worker runs one diagram at a time and terminates when an active
request is cancelled or exceeds 10 s. The next request starts a fresh worker.

The SVG uses the background defined in the diagram. A white preview backing
remains behind the SVG. The preview sends no source to an external service. Unavailable includes, including external URLs,
local files, and unbundled standard-library files, surface as render errors.
The SVG sanitizer strips automatically loaded image and stylesheet elements.

### SVG

`SvgPreview` sends the supplied string directly through the shared sanitizer,
parser, size normalization, and Shadow DOM renderer.

### Graphviz

`GraphvizPreview` initializes one shared `@viz-js/viz` instance on demand,
renders DOT to SVG locally, and sends the result through the shared SVG path.
Like Mermaid, it draws on a transparent background: border, line, and text
colours come from `resolveMermaidTheme(container)`, with Helvetica as the label
face because Graphviz has metrics for it. These defaults are prepended to the
graph body as `graph`/`node`/`edge` statements, because Viz ignores its default
attribute options for parsed nodes; colours the DOT source sets still win. The
preview re-renders when the app theme changes.

## Verification

```bash
pnpm test:renderer src/renderer/components/Preview
pnpm test:renderer src/renderer/components/CodeBlockView
```
