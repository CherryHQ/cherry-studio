# Agent Note: Replace @xyflow/react with a shared Canvas 2D graph renderer

Status: proposed

English | [中文](2026-12-28-shared-canvas-graph-renderer.zh.md)

## Problem

Interactive graph surfaces in the renderer currently depend on `@xyflow/react`, which mounts each graph node as a React DOM subtree and draws all edges in a shared `.react-flow__edges` SVG layer. Two concrete performance defects have surfaced (#30716):

1. **Idle GPU spike on high-refresh-rate displays (#20874).** React Flow's `animated: true` edge mode animates the non-compositable `stroke-dashoffset` CSS property on the shared SVG edge layer, forcing Chromium to re-rasterize and re-upload edge textures every frame (60%–99% GPU and ~31% GPU-process CPU while idle on a 120 Hz MacBook XDR display).
2. **Medium-to-large graph and live-streaming frame pacing overhead.** Maintaining a DOM tree plus Radix popover/timer state per node and recomputing full layouts and SVG paths on every pan, zoom, or live-streaming update degrades frame pacing once graphs exceed ~100 nodes or receive frequent multi-agent updates.

Both current and in-flight interactive graph surfaces—the Topic branch flow canvas and the Agent subagent/swarm relationship graph—only need read-only layout viewing, smooth pan/zoom, hit-testing, selection/hover overlays, and a minimap; neither uses node dragging, edge reconnection, or graph editing. Keeping `@xyflow/react` pays full interactive-editor bundle and runtime costs for read-only visualization.

## Current behavior and evidence

- At `9484a1d692c5` on `main`, [TopicMessageFlowCanvas.tsx](../../../../src/renderer/components/chat/flow/TopicMessageFlowCanvas.tsx) is the sole shipped caller of `@xyflow/react` (`^12.4.4`, resolved to `12.10.0`, paired with `@xyflow/system@0.0.74`, `zustand@4.5.7`, `classcat`, and five `d3-*` packages; core `@xyflow/react` ESM is 223 kB + 18.6 kB CSS and `@xyflow/system` ESM is 149 kB uncompressed).
- Although PR #20212 planned to disable edge animation, that PR was closed without merging. On `main`, [topicMessageFlowLayout.ts](../../../../src/renderer/components/chat/flow/topicMessageFlowLayout.ts) still emits `animated: state === 'active'` and [TopicMessageFlowCanvas.tsx](../../../../src/renderer/components/chat/flow/TopicMessageFlowCanvas.tsx) still defaults `animated: edge.animated ?? edge.data?.isActivePath ?? false`, so #20874 remains active whenever an active path is open.
- Each node in [TopicMessageFlowNode.tsx](../../../../src/renderer/components/chat/flow/TopicMessageFlowNode.tsx) mounts its own `<Popover>` and `useTimer()` hooks for the 300 ms hover preview card (`MessageContent`), scaling overlay React state linearly with node count.
- During streaming, [useChatRuntimeState.ts](../../../../src/renderer/pages/home/useChatRuntimeState.ts) emits a fresh `TopicMessageFlowLiveState` whenever `partsByMessageId` changes, causing [TopicBranchPanel.tsx](../../../../src/renderer/pages/home/components/TopicBranchPanel.tsx) to rerun `layoutTopicMessageFlowGraph` (`@dagrejs/dagre`) and rebuild all node and edge models even when only one node's preview text changed.
- On the in-flight subagent graph branch (`cherry/worktree-ec4331`, commit `07d2937a63aa`), `AgentSubagentGraphPanel.tsx`, `AgentSubagentGraphNode.tsx`, and `agentSubagentGraphProjection.ts` introduce a second `@xyflow/react` caller that requires heterogeneous node sizes (root `236×76`, worker `244×108`), both `smoothstep` and `bezier` (`default`) edges, centered pill edge labels, clickable/selectable edges with focus dimming (`opacity: 0.28`), double-click flow navigation, animated edges limited to active workers (`in_progress` / `pending`), and a conditional minimap (`nodes.length > 6`).
- Three Playwright E2E suites—[topicBranchFlowLocate.test.ts](../../../../tests/e2e/smoke/topicBranchFlowLocate.test.ts), [deleteConversationBranch.test.ts](../../../../tests/e2e/smoke/deleteConversationBranch.test.ts), and [messageBranches.ts](../../../../tests/e2e/regression/scenarios/messageBranches.ts)—and five unit test suites assert against `.react-flow*` selectors or mock `@xyflow/react`.
- No existing active Agent Note under `.agents/notes/` owns graph-canvas rendering; the terminal renderer (`TerminalCanvas`) already validates HiDPI Canvas 2D rendering in Electron windows ([terminal command blocks](../../implemented/feature/2026-11-22-terminal-command-blocks.md)).

## Bounded context and domain model

The shared renderer lives in a dedicated renderer presentation module (`src/renderer/components/graphCanvas/`) strictly separated from domain projections and layout engines.

- **Graph scene (`GraphScene<TNode, TEdge>`):** An immutable, layout-positioned snapshot containing `nodes` (each with `id`, `x`, `y`, `width`, `height`, and caller-owned `data`) and `edges` (each with `id`, `source`, `target`, `kind: 'smoothstep' | 'bezier'`, optional `label`, `animated`, `selectable`, `style`, and caller-owned `data`).
- **Camera (`GraphCamera`):** Mutable viewport transform `{ x, y, zoom }` owned by the canvas engine outside React state, converting between world coordinates and CSS pixel screen coordinates (`worldToScreen`, `screenToWorld`), bounded by `[minZoom, maxZoom]`.
- **Spatial index & geometry cache:** Derived per-layout structures mapping node bounds to visible viewport culling and hit-testing, plus cached `Path2D` edge paths, arrowheads, and label bounding boxes rebuilt only when topology or geometry changes.
- **Theme palette (`GraphThemeTokens`):** Resolved concrete CSS color strings (including native Chromium `oklch(...)` values) and font families sampled from the host container's computed styles and invalidated on theme/class/color-scheme changes.
- **Interaction state:** Engine-local hover, pointer drag, and active-animation clock state, emitting discrete semantic callbacks (`onNodeClick`, `onNodeDoubleClick`, `onNodeContextMenu`, `onEdgeClick`, `onPaneClick`, `onNodeHoverChange`) to React without per-frame React re-renders.
- **DOM overlay layer:** Thin React chrome layered above the `<canvas>` for controls, legend, minimap, context-menu anchor, single active hover popover, and keyboard/screen-reader accessibility proxies.

## Ownership and boundaries

| Owner | Writes | Consumers |
| --- | --- | --- |
| Domain projection & layout (`chat/flow`, `AgentRightPane`) | Graph topology, Dagre coordinates, semantic node/edge models, topology vs. presentation memo split | Shared `GraphCanvas` component and panel inspectors |
| Shared `GraphCanvas` engine (`src/renderer/components/graphCanvas/`) | Camera transform, HiDPI canvas backing store, dirty-frame scheduler, geometry/text caches, hit-testing, theme token resolution | `TopicMessageFlowCanvas`, `AgentSubagentGraphPanel`, minimap, controls, and overlay anchor positioning |
| Caller node painter (`drawNode`) | Per-surface Canvas 2D card rendering using shared text-wrapping, rounded-rect, badge, and token helpers | `GraphCanvas` paint loop |
| Caller React overlays | Hover preview `Popover` (`MessageContent`), `CommandContextMenu` items, legend, filter bar, bottom node/edge inspectors | User pointer/keyboard interactions and E2E harnesses |
| Shared `@dagrejs/dagre` layout | Deterministic node `(x, y)` coordinates from topology and order constraints | Domain layout adapters (never invoked by the canvas engine) |

## Invariants

1. **Zero idle GPU work:** When no animation is active (`animatedEdgesInViewport === 0`, or `prefers-reduced-motion: reduce`, or `document.hidden === true`) and no camera transition is running, the engine schedules zero `requestAnimationFrame` callbacks and performs zero canvas draws.
2. **Camera transforms never trigger React re-renders per frame:** Drag pan, wheel/trackpad pan, pinch zoom, and animated `fitView` update `GraphCamera` directly and repaint on the next animation frame; React receives only discrete semantic events (selection, hover target change, context menu hit, or settled viewport inspection).
3. **Topology layout is decoupled from live text updates:** Changing a node's streaming preview, status text, or selection state must repaint the affected canvas frame without re-running Dagre layout or disturbing the user's current camera viewport.
4. **Crisp HiDPI rendering and semantic theme parity:** Canvas backing buffers track `Math.ceil(cssWidth * dpr) × Math.ceil(cssHeight * dpr)` via `ResizeObserver` and `devicePixelRatio` changes; all colors resolve from Cherry Studio semantic CSS tokens in both light and dark modes with zero hardcoded theme hex palettes inside the shared engine.
5. **Single-surface accessibility and interaction parity:** Every interactive node remains reachable via keyboard navigation with semantic ARIA labels, hover popovers mount at most one active React instance at a time, and right-clicking a node hits the exact node under the pointer before `CommandContextMenu` resolves its items.
6. **Lazy loading boundary preserved:** Importing chat startup modules or opening a conversation without opening the branch or subagent graph panel must not eagerly evaluate the graph canvas or Dagre bundles (preserving #16844).

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Mount[Mount GraphCanvas] --> Measure[ResizeObserver measures positive size]
  Measure -->|width or height <= 0| WaitSize[Defer initial viewport and paint]
  WaitSize --> Measure
  Measure -->|layoutReady and focusReady| InitCam[Apply initial focus or fitView]
  InitCam --> Paint[Mark dirty and schedule single rAF]
  Paint --> Idle[Idle: zero rAF scheduled]
  Idle -->|Pointer / wheel / pinch / resize / theme / scene change| Dirty[Update camera or cache and mark dirty]
  Dirty --> Paint
  Idle -->|Active animated edge enters viewport| AnimLoop[Run rAF while visible and motion allowed]
  AnimLoop -->|Edges finish or leave viewport or tab hidden| Idle
  Paint -->|2D context unavailable| Fallback[Render accessible DOM fallback message]
```

- **Zero-size or hidden pane mount:** While the container is hidden (`clientWidth === 0 || clientHeight === 0`) or `layoutReady === false` or `focusReady === false`, initial focus is deferred without consuming the focus signature; once positive dimensions arrive, the initial viewport is computed and painted synchronously on the next frame (matching existing `TopicBranchPanel.focus.test.tsx` contracts).
- **Theme switch or display DPR change (window dragged across 1x/2x monitors):** `MutationObserver` on `document.documentElement` (`class`, `style`, `data-theme`) and `matchMedia` listeners (`prefers-color-scheme`, `prefers-reduced-motion`, `resolution`) invalidate the resolved color palette or backing buffer and mark one dirty repaint.
- **Tab hidden / Electron window minimized / display sleep:** `visibilitychange` pauses edge animation loops immediately; when visible again, one dirty repaint restores the current scene without losing camera state or requiring WebGL context restoration.
- **Missing or degraded Canvas 2D context (e.g., jsdom unit tests or GPU process crash):** If `getContext('2d')` returns `null`, the engine skips pixel drawing cleanly without throwing while keeping the camera, hit-testing model, controls, and accessibility overlay functional.

## Falsifiable assumptions and revisit conditions

- **Assumption 1 (Scale ceiling):** Real workloads stay within 5–50 live Swarm nodes and 50–500+ Topic branch nodes, with viewport culling limiting visible elements per frame to < 120 nodes and < 200 edges.
  - *Revisit condition:* If production profiles show sustained graphs exceeding ~2,000 simultaneously visible nodes (e.g., zoomed-out overview of a 5,000-node graph) where Canvas 2D frame time exceeds 8 ms on M1/mid-tier Windows hardware, introduce an offscreen tile/node-bitmap cache or an optional WebGL2 backend behind the internal `GraphRenderBackend` interface.
- **Assumption 2 (Fixed or caller-declared node bounds):** Every node's `(width, height)` is known before layout (uniform `220×112` for Topic flow; `236×76` and `244×108` for Subagent graph) and does not depend on intrinsic DOM reflow.
  - *Revisit condition:* If a future graph surface requires dynamic auto-height cards or embedded interactive inputs inside every node, that surface should opt out of pure Canvas 2D cards or use a hybrid mounted-editor overlay for the single focused node.
- **Assumption 3 (Chromium `oklch()` support in Canvas 2D):** Electron's bundled Chromium (Electron 41+) natively parses `oklch(...)` and `color-mix(...)` resolved via `getComputedStyle` in `CanvasRenderingContext2D.fillStyle` / `strokeStyle`.
  - *Revisit condition:* If any token resolves to an unsupported CSS color function in Canvas 2D, fall back to resolving tokens through a 1×1 offscreen probe canvas (`getImageData`) as already practiced in [Merman Mermaid rendering](../../implemented/feature/2026-10-30-merman-mermaid.md).

## Alternatives considered

- **Keep `@xyflow/react` and only set `animated: false`:** Fixes #20874's idle GPU spike in the short term, and remains a valid emergency hotfix if needed before full migration, but leaves React DOM node subtrees, N popover/timer instances, SVG path recalculation, ~391 kB+ of `@xyflow/*` + `d3-*` dependencies, and poor >100-node / live-swarm frame pacing unresolved.
- **WebGL2 / PixiJS / Sigma.js as the default backend:** Requires either a large new dependency or custom shaders plus a dynamic CJK/emoji glyph atlas (or hybrid DOM text overlays), introduces Electron multi-window WebGL context limits and `webglcontextlost` recovery paths on macOS sleep/wake, and yields no meaningful win over Canvas 2D at 5–500 nodes.
- **Hybrid Canvas edges + React DOM nodes:** Eliminates SVG `stroke-dashoffset` animation, but retains React reconciliation, DOM layout thrashing, and CSS transform compositing overhead for hundreds of node cards during zoom and live streaming.
- **ECharts (`echarts` is already in `package.json`) graph series:** Designed for statistical charts rather than custom multi-badge interactive cards with exact Dagre `smoothstep` routing, trackpad free-scroll panning, right-click context menus, and anchored Radix hover popovers; customizing it would fight its chart abstraction and pull a heavy runtime into chat panes.

## Proposal

Adopt a **Canvas 2D default backend** in a new shared renderer module `src/renderer/components/graphCanvas/`, paired with thin React overlays for rich popovers, context menus, controls, minimap, and accessibility.

### Shared module layout and core contract

Create `src/renderer/components/graphCanvas/` with pure, React-free engine modules plus a thin React shell:

- `types.ts` — Generic `GraphNode<T>`, `GraphEdge<E>`, `GraphScene<T, E>`, `GraphViewport`, `GraphCameraConfig`, `GraphThemePalette`, and `GraphCanvasHandle` contracts.
- `camera.ts` — Pure viewport math (`worldToScreen`, `screenToWorld`, `clampZoom`, `computeFitViewport`, `computeFocusViewport`) and smooth ease-out camera interpolation driven inside the engine loop.
- `edgeGeometry.ts` — `smoothstep` orthogonal rounded-corner polyline generator, cubic `bezier` path generator (for peer-to-peer subagent messages), `ArrowClosed` head geometry, centered pill label rect calculation, and point-to-polyline / point-to-bezier hit-testing with configurable `interactionWidth`.
- `textLayout.ts` — CJK- and emoji-safe single-line ellipsis and multi-line clamp (`line-clamp-2`) layout helper backed by a bounded LRU cache keyed on `(text, font, maxWidth, maxLines)`.
- `themeTokens.ts` — Resolves semantic CSS custom properties (`--background`, `--card`, `--border`, `--border-strong`, `--border-selected`, `--foreground`, `--muted-foreground`, `--foreground-tertiary`, `--primary`, `--success`, `--info`, `--warning`, `--error`, `--ring`, etc.) from the container's computed styles and observes theme switches.
- `canvasEngine.ts` — On-demand HiDPI Canvas 2D renderer managing DPR scaling, viewport AABB culling, dirty-flag scheduling, optional low-overhead animated dashed-edge offset (`lineDashOffset` updated only while visible animated edges exist and motion is allowed, capped or synchronized cleanly), and pointer gesture handling (drag pan, free trackpad/wheel scroll pan when `panOnScroll` is enabled, `ctrlKey`/pinch zoom around cursor).
- `GraphCanvas.tsx` — React wrapper binding `ResizeObserver`, pointer/wheel/keyboard events, declarative or imperative `GraphCanvasHandle` (`setViewport`, `fitView`, `getViewport`), optional `GraphMiniMap` (dedicated compact `<canvas>` supporting click/drag pan), `GraphControls` (Zoom In, Zoom Out, Fit View with localized accessible labels), single anchored hover slot (`renderNodePopover`), and an accessibility overlay.

```ts
export interface GraphNode<TData = unknown> {
  readonly id: string
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
  readonly data: TData
  readonly ariaLabel?: string
  readonly selected?: boolean
}

export interface GraphEdge<TData = unknown> {
  readonly id: string
  readonly source: string
  readonly target: string
  readonly kind: 'smoothstep' | 'bezier'
  readonly animated?: boolean
  readonly selectable?: boolean
  readonly selected?: boolean
  readonly interactionWidth?: number
  readonly label?: string
  readonly style?: GraphEdgeStyle
  readonly markerEnd?: { readonly color: string; readonly size: number }
  readonly data: TData
}

export interface GraphNodePaintContext {
  readonly ctx: CanvasRenderingContext2D
  readonly theme: GraphThemePalette
  readonly zoom: number
  readonly hovered: boolean
  readonly focused: boolean
  readonly selected: boolean
}

export interface GraphCanvasHandle {
  setViewport: (viewport: GraphViewport, options?: { duration?: number }) => void
  fitView: (options?: { padding?: number; maxZoom?: number; duration?: number }) => void
  getViewport: () => GraphViewport
  getNodeScreenRect: (nodeId: string) => DOMRect | null
}
```

### Accessibility, overlays, and E2E observability

- **Keyboard and screen-reader support:** The canvas host exposes `role="region"` (with localized `aria-label`) and manages roving-tabindex focus across graph nodes (arrow keys traverse parent/child/sibling order, `Enter`/`Space` triggers `onNodeClick`, `Shift+F10` / context-menu key triggers `onNodeContextMenu`, `+`/`-`/`0` zoom and fit).
- **Visible-node semantic proxy buttons:** For nodes currently intersecting the viewport (bounded to the culled visible set, typically 10–60 items), render lightweight transparent positioned `<button>` proxies carrying `data-graph-node-id`, caller-provided `data-message-id` / `data-active` / `data-testid`, and `aria-label`, with no inner DOM subtree and no per-node Popover hooks. This preserves screen-reader spatial hit-testing, native keyboard tabbing/focus rings, context-menu accessibility, and deterministic Playwright node bounding-box/right-click checks without paying React card subtree costs.
- **Viewport inspection attributes:** Expose `data-testid="graph-canvas"` and `data-viewport-x` / `data-viewport-y` / `data-viewport-zoom` on the canvas viewport container so E2E tests read exact camera coordinates without inspecting `.react-flow__viewport` CSS matrices.
- **Single hover preview overlay:** `TopicMessageFlowCanvas` tracks one hovered node ID with the existing 300 ms open / 120 ms close debounce and anchors a single `<Popover>` (`TopicMessageFlowNodePreviewCard`) to `handle.getNodeScreenRect(hoveredNodeId)`.

### Surface migrations and streaming layout decoupling

1. **Decouple topology layout from live text updates in `TopicBranchPanel` / `chat/flow`:** Cache Dagre coordinates by structural topology key (ordered node IDs, parent links, and sibling order constraints). Streaming updates that only mutate `preview`, `status`, or `activeNodeId` reuse the cached `(x, y)` positions and repaint Canvas 2D directly without re-running Dagre.
2. **Idle-safe animation default for `TopicMessageFlowCanvas`:** Render static active-path dashed lines in primary/success semantic color when idle; enable flowing edge animation only when a node on the edge is actively generating (`status === 'pending'`), guaranteeing 0% idle GPU on 120 Hz displays (#20874).
3. **Migrate `TopicMessageFlowCanvas`:** Replace `@xyflow/react` imports and `TopicMessageFlowNode` card DOM with a Canvas 2D card painter preserving exact visual hierarchy (role chip, mono model short label, 2-line preview, status dot + label, formatted time, active/awaiting/context-boundary/inactive opacity) plus the single `TopicMessageFlowNodePreviewCard` hover popover, `TopicMessageFlowLegend`, `MiniMap`, and `Controls`.
4. **Migrate `AgentSubagentGraphPanel`:** Once merged (or on its stacked branch), replace `@xyflow/react` with `GraphCanvas` using a custom painter for root (`236×76`) and worker (`244×108`) cards (including deterministic `SubagentAvatar` canvas rendering, status glyphs, group/model chips, shortCwd, compact token count, and message badge), `smoothstep` + `bezier` edges with pill count labels, edge click selection, focus dimming (`opacity: 0.28`), double-click `onOpenFlow`, animated edges only for `in_progress`/`pending` workers, and conditional `MiniMap` (`nodes.length > 6`).
5. **Remove `@xyflow/react`:** Delete `src/renderer/assets/styles/vendor/xyflow.css`, remove `@xyflow/react` from `package.json`, verify zero remaining imports across the repository, and record before/after renderer bundle size and 120 Hz GPU/CPU metrics.

## Compatibility and migration

- **Stacked delivery plan:**
  - *Layer 1 (Spec PR):* This proposed Architecture Spec (`AC1`–`AC8`).
  - *Layer 2 (Shared engine):* Add `src/renderer/components/graphCanvas/` with unit tests for camera math, `smoothstep`/`bezier` geometry, hit-testing, CJK text clamping, theme token resolution, and zero-idle-rAF invariants.
  - *Layer 3 (`TopicMessageFlowCanvas` migration + streaming layout decoupling):* Migrate `src/renderer/components/chat/flow/`, preserve `TopicMessageFlowLayout` public exports needed by `TopicBranchPanel` without `@xyflow/react` type coupling, update unit tests and the three Playwright E2E suites (`topicBranchFlowLocate.test.ts`, `deleteConversationBranch.test.ts`, `messageBranches.ts`), and verify #20874 on a 120 Hz display.
  - *Layer 4 (`AgentSubagentGraphPanel` migration + dependency removal):* Migrate `AgentSubagentGraphPanel` (coordinating with `cherry/worktree-ec4331`), remove `@xyflow/react` and `src/renderer/assets/styles/vendor/xyflow.css`, record before/after bundle and GPU benchmarks, and transition this Spec to `implemented/`.
- **Public type compatibility:** `src/renderer/components/chat/flow/types.ts` drops `Node` / `Edge` imports from `@xyflow/react` in favor of plain serializable `GraphNode<TopicMessageFlowNodeData>` / `GraphEdge<TopicMessageFlowEdgeData>` types. No persisted SQLite schema, IPC channel, or DataApi contract changes.
- **Custom CSS note:** Users who applied the temporary #20874 custom-CSS workaround targeting `.react-flow__edge.animated path` become unaffected because idle edges no longer animate by default and no longer use `.react-flow` selectors.

## Acceptance criteria

- AC1 — The shared `GraphCanvas` engine renders nodes and both `smoothstep` and `bezier` edges on HiDPI Canvas 2D with zero `requestAnimationFrame` callbacks scheduled and 0% idle GPU delta when no animation or camera transition is active, and stops animation when `prefers-reduced-motion: reduce` or `document.hidden` is true. (verification: unit + 120 Hz Electron GPU measurement)
- AC2 — `GraphCanvas` supports drag pan, free wheel/trackpad pan (`panOnScroll`), pinch/Ctrl+wheel zoom bounded by `[minZoom, maxZoom]`, programmatic `setViewport` and `fitView`, node and edge hit-testing, selection/hover callbacks, interactive minimap, zoom/fit controls, and live light/dark semantic token synchronization without hardcoded theme hex colors. (verification: unit + renderer tests)
- AC3 — `GraphCanvas` preserves keyboard navigation, ARIA labels, single-instance hover popover anchoring, right-click context-menu node resolution, and double-click callbacks with deterministic viewport and node inspection hooks. (verification: renderer tests + Electron)
- AC4 — `TopicMessageFlowCanvas` uses `GraphCanvas`, preserves visual and interaction parity (active/root initial focus after positive layout measurement, free-scroll pan, pinch zoom, click select, right-click `CommandContextMenu`, 300 ms hover `MessageContent` preview popover, legend, minimap, controls), and does not rerun Dagre layout on preview-only streaming updates. (verification: `TopicMessageFlowCanvas` / `TopicBranchPanel` renderer tests + Electron E2E `topicBranchFlowLocate.test.ts`, `deleteConversationBranch.test.ts`, and `messageBranches.ts`)
- AC5 — Opening the Topic branch panel on a 120 Hz display with an active path produces no idle GPU spike (resolving #20874), while animated streaming edges keep smooth frame pacing without re-rendering React node subtrees. (verification: Electron 120 Hz GPU measurement)
- AC6 — `AgentSubagentGraphPanel` uses `GraphCanvas` with full parity for heterogeneous root/worker node cards, `smoothstep` and `bezier` edges with pill count labels, edge click selection and focus dimming, double-click worker flow opening, active-worker-only edge animation, conditional minimap, and bottom inspectors. (verification: `AgentSubagentGraphPanel` renderer tests + Electron)
- AC7 — `@xyflow/react` and `src/renderer/assets/styles/vendor/xyflow.css` are removed from the workspace with zero remaining references, lazy loading of the graph chunk stays isolated from chat startup, and before/after renderer bundle size and GPU/frame-rate measurements are recorded. (verification: build output + `pnpm check` + PR evidence)
- AC8 — All new or modified user-visible strings in shared graph controls remain localized across every shipped locale and pass the i18n check. (verification: `pnpm i18n:check`)

## Risks

- **Branch coordination with `AgentSubagentGraphPanel`:** `AgentSubagentGraphPanel` currently lives on an unmerged branch (`cherry/worktree-ec4331`). Removing `@xyflow/react` before that branch merges or migrates would cause merge conflicts; Layer 4 must wait until both surfaces are on the shared canvas renderer.
- **Canvas text measurement vs. DOM line wrapping:** `ctx.measureText` differs subtly from CSS line-breaking on mixed CJK, emoji grapheme clusters, and long URLs; wrapping must handle grapheme/word boundaries cleanly and cap cache size to avoid memory growth during long sessions.
- **Visible-node A11y proxy overhead on wide zoom-outs:** If a user zooms a 500-node graph all the way out to `minZoom = 0.08`, all 500 nodes enter the viewport; proxy buttons must either cap/virtualize to active+focused neighbors at extreme zoom-out thresholds or remain minimal single `<button>` elements with zero child nodes to keep zoom smooth.
- **Subagent avatar and icon fidelity in Canvas 2D:** `AgentSubagentGraphNode` currently renders `SubagentAvatar` and Lucide React icons (`Bot`, `GitBranch`, `MessageSquare`, `TaskStatusIcon`); replicating crisp vector glyphs on Canvas 2D requires shared Path2D icon paths or cached sprite helpers rather than brittle hand-drawn approximations.
- **Open PRs referencing `@xyflow/react`:** Unmerged exploratory PRs (such as #16444) that still import `@xyflow/react` will need to either migrate to `GraphCanvas` or re-evaluate their dependency if revived.
