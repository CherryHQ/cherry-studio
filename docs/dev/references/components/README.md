---
description: Entry point for component references covering code block rendering, code execution, image previews, and data-ui
sources:
  - src/renderer/components/CodeBlockView
  - src/renderer/components/Preview
  - scripts/uiContract
---

# Components Reference

English | [中文](README.zh.md)

This is the entry point for shared renderer component references — the code-block
workbench and its Python execution path, the diagram preview family, and the
`data-ui` semantic selector contract that spans all app-owned DOM.

## Ownership & ACL

- **Code-block workbench** (`src/renderer/components/CodeBlockView/`, `src/renderer/components/chat/messages/markdown/`): `CodeBlock` classifies inline code, file paths, HTML artifacts, and fenced code; `CodeBlockView` owns `CodeViewer`, lazy `CodeEditor`, and special-language preview modes. HTML artifacts keep a separate preview, security, and consent pipeline outside `CodeBlockView`.
- **In-browser Python execution** (`src/renderer/services/PyodideService.ts`, `src/renderer/workers/pyodide.worker.ts`): Executes `python` fenced blocks in one shared Web Worker when `chat.code.execution.enabled` is true, bounded by `chat.code.execution.timeout_minutes`. Isolates compute from React, not untrusted code from the host.
- **Diagram previews** (`src/renderer/components/Preview/`, `MermaidRenderService.ts`, `PlantUmlRenderService.ts`): Lazy-loads Mermaid, PlantUML, SVG, and Graphviz previews behind `useDebouncedRender`, `ImagePreviewLayout`, and `renderSvgInShadowHost` (DOMPurify sanitization + open Shadow DOM style isolation).
- **UI semantic contract** (`scripts/uiContract/`, `packages/ui/docs/variable-catalog.md`): Build-time Oxc/Vite plugin generates whitespace-separated `data-ui` tokens (`role` and `part:*` normalized from authored `data-ui` / `data-slot`); `ui.custom_css` injects unlayered overrides per regular renderer window.

## Invariants

- `INV-COMPONENTS-01` — Every documented maintained `data-ui` semantic anchor remains authored in current source, and `UiDataSlot` preserves Radix `Slot` prop-merging and child-first event-handler composition semantics. (Enforced by: `scripts/uiContract/__tests__/maintainedAnchors.test.ts`, `scripts/uiContract/__tests__/uiDataSlot.test.ts`)
- `INV-COMPONENTS-02` — `CodeBlockView` keeps the same read-only viewer mounted across streaming updates, opens the code editor only on explicit edit intent, and falls back to the read-only viewer if the editor fails to render. (Enforced by: `src/renderer/components/CodeBlockView/__tests__/CodeBlockView.test.tsx`)
- `INV-COMPONENTS-03` — Shared diagram preview rendering via `useDebouncedRender` renders only the latest content after debounce, cancels superseded pending renders, and clears error state upon successful retry. (Enforced by: `src/renderer/components/Preview/__tests__/useDebouncedRender.test.ts`)

## Deprecated & Anti-patterns

- **No direct `innerHTML` for diagram or SVG previews**: Always render through `renderSvgInShadowHost` so DOMPurify sanitization and Shadow DOM isolation stay intact.
- **No recreating Markdown renderers on stream updates**: Keep the chat Markdown renderer map at module scope and keep the same `CodeViewer` mounted across streaming transitions; do not fold HTML artifacts into `CodeBlockView`.
- **No substring matching or fragile selectors on `data-ui`**: Match semantic tokens with `[data-ui~='...']` (never substring selectors), avoid `!important` in custom CSS, and do not depend on inferred roles, internal classes, or the retired `code.provider-card` selector.
- **No treating Pyodide as a security sandbox or enabling execution by default**: Keep `chat.code.execution.enabled` opt-in, and note that request timeouts reject the resolver without interrupting Python already executing in the worker.

## Documentation map

| Document | What it covers |
|---|---|
| [Code Block Rendering](./code-block-view.md) | How `CodeBlock` classifies Markdown content and `CodeBlockView` renders the fenced-code workbench across streaming states |
| [Code Execution](./code-execution.md) | In-browser Python execution via Pyodide in a Web Worker: UI, service, and worker layers |
| [Image Preview Components](./image-preview.md) | Shared Mermaid / PlantUML / SVG / Graphviz preview components, toolbar, and the `useDebouncedRender` hook |
| [UI Semantic Contract](./ui-semantic-contract.md) | The `data-ui` selector contract for themes, tests, and automation, and its build-time generation pipeline |
