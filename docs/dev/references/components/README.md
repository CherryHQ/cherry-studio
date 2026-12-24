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

## Invariants

- `INV-COMPONENTS-01` — Every documented maintained `data-ui` semantic anchor remains authored in current source, and `UiDataSlot` preserves Radix `Slot` prop-merging and child-first event-handler composition semantics. (Enforced by: `scripts/uiContract/__tests__/maintainedAnchors.test.ts`, `scripts/uiContract/__tests__/uiDataSlot.test.ts`)
- `INV-COMPONENTS-02` — `CodeBlockView` keeps the same read-only viewer mounted across streaming updates, opens the code editor only on explicit edit intent, and falls back to the read-only viewer if the editor fails to render. (Enforced by: `src/renderer/components/CodeBlockView/__tests__/CodeBlockView.test.tsx`)
- `INV-COMPONENTS-03` — Shared diagram preview rendering via `useDebouncedRender` renders only the latest content after debounce, cancels superseded pending renders, and clears error state upon successful retry. (Enforced by: `src/renderer/components/Preview/__tests__/useDebouncedRender.test.ts`)

| Document | What it covers |
|---|---|
| [Code Block Rendering](./code-block-view.md) | How `CodeBlock` classifies Markdown content and `CodeBlockView` renders the fenced-code workbench across streaming states |
| [Code Execution](./code-execution.md) | In-browser Python execution via Pyodide in a Web Worker: UI, service, and worker layers |
| [Image Preview Components](./image-preview.md) | Shared Mermaid / PlantUML / SVG / Graphviz preview components, toolbar, and the `useDebouncedRender` hook |
| [UI Semantic Contract](./ui-semantic-contract.md) | The `data-ui` selector contract for themes, tests, and automation, and its build-time generation pipeline |
