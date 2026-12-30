# Agent Note: Renderer performance lint guardrails and CSS compositor contract

Status: implemented

English | [中文](2026-12-30-renderer-perf-guardrails.zh.md)

## Problem

Production renderer CPU, INP, and heap investigations (PR #31029 and PR #31043) traced repeated regressions to four anti-patterns that code review alone fails to catch consistently:

1. Broad `transition-all` utilities and unconditional compositor layer promotions (`will-change-transform`, `translate-z-0`, `transform-gpu`) inflating style recalculation, INP, and background GPU memory across virtualized rows and hidden `<Activity>` tabs.
2. Synchronous DOM geometry and style reads (`getBoundingClientRect`, `getComputedStyle`, `offset*`, `client*`, `scrollWidth`, `scrollHeight`) inside `useLayoutEffect`, including through synchronously invoked same-file helpers, forcing layout reflow on every commit.
3. Large clusters of mutually-referencing `useCallback` hooks in a single component or hook creating V8 shared-context closure chains that retain stale renders across long sessions.
4. Infinite CSS `@keyframes` animating paint/layout properties (such as `background-position`) or omitting `@media (prefers-reduced-motion: reduce)` fallbacks.

## Decision

Install six error-level Oxlint rules in `scripts/lint/renderer-perf.mjs` scoped to `src/renderer/**/*.{ts,tsx}`, `packages/ui/src/**/*.{ts,tsx}`, and `packages/file-preview/src/**/*.{ts,tsx}` (excluding tests and stories), paired with a PostCSS contract test (`src/renderer/assets/styles/__tests__/cssCompositorContract.test.ts`) wired into CI validation:

- **`renderer-perf/no-broad-transition-or-layer-promotion`**:
  - Rejects `transition-all` everywhere (including conditional branches and static array-join expressions such as `[...].filter(Boolean).join(' ')`).
  - Rejects unconditional layer-promotion utilities (`will-change-transform`, `will-change-scroll`, `will-change-contents`, non-variable `will-change-[...]`, `transform-[translateZ(0)]`, `[transform:translateZ(0)]`, `translate-z-0`, `transform-gpu`), while explicitly allowing visibility CSS-variable gating (`will-change-[var(--visible-animation-will-change,auto)]`) and conditional active-motion promotion (such as `isDragging && 'will-change-transform'`).
- **`renderer-perf/no-sync-layout-read-in-layout-effect`**:
  - Rejects dependency-less `useLayoutEffect` calls whose body goes beyond pure `.current = ...` ref synchronization.
  - Rejects synchronous DOM layout/style reads inside `useLayoutEffect`, following synchronously invoked same-file local, enclosing `useCallback`, and module helpers while allowing measurements deferred into `requestAnimationFrame`, `ResizeObserver`, event handlers, or `useEffect`.
- **`renderer-perf/no-chained-callback-cluster`**:
  - Rejects single components or hooks defining `>= 8` `useCallback` declarations with `>= 4` distinct directed callback-to-callback references. These thresholds catch high-retention orchestrators (e.g. providers and form drawers) while keeping small cohesive hooks clean.
- **`renderer-perf/no-constructed-context-value`**:
  - Rejects unmemoized objects, arrays, functions, or `new` instances constructed during render and passed to React 19 `<*Context value={...}>` or React 18 `<*.Provider value={...}>` providers (including local render-scope variables bound to constructed literals). Built-in `react/jsx-no-constructed-context-values` only inspects `<*.Provider>` and misses React 19 `<*Context>` providers.
- **`renderer-perf/no-render-phase-ref-mutation`**:
  - Rejects unconditional `ref.current` / `ref.current.*` mutations during render (including inside `useMemo`) and synchronous render-phase calls to `depsRef`-backed controller instances, enforcing React 19 Concurrent Mode / `<Activity>` render purity and preventing stale-commit reads before `useLayoutEffect` runs. Guarded one-time lazy initialization (`if (!ref.current)` / `??=`) and effect/handler mutations remain allowed.
- **`renderer-perf/prefer-class-for-stateful-controller`**:
  - Rejects module-scope stateful controller factories closing over `>= 3` mutable `let` bindings across `>= 8` nested/returned closures (with `>= 2` returned methods), guiding multi-instance stateful controllers toward shared-prototype `class` declarations with named heap snapshots.
- **Ratchet baseline and retirement policy (`scripts/lint/renderer-perf-baseline.mjs`)**:
  - Pre-existing legacy occurrences are recorded in `renderer-perf-baseline.mjs` so CI turns green immediately with zero new regressions.
  - For `no-chained-callback-cluster` and `prefer-class-for-stateful-controller`, each baselined entry records ceilings (`{ callbacks, refs }` / `{ lets, closures }`) so existing clusters or factories cannot grow silently.
  - Maintainers must never add new baseline entries or raise ceilings; entries are deleted or lowered as owning modules migrate.
- **CI integration for CSS compositor contract (`scripts/validation/plan.mjs`)**:
  - Because `cssCompositorContract.test.ts` discovers stylesheets via `globSync`/`readFileSync` rather than static ES imports, `vitest run --changed` cannot infer a module-graph edge from CSS-only PRs.
  - `scripts/validation/plan.mjs` defines a dedicated `css-compositor` repository check task selected whenever any `src/renderer/**/*.css`, `packages/ui/src/**/*.css`, or `cssCompositorContract.test.ts` file changes, ensuring deterministic PR enforcement under `basic-checks`.

## Alternatives considered

- **Advisory warnings instead of errors**: rejected because Cherry Studio's CI runs `oxlint --deny-warnings`; keeping a ratchet baseline with error severity enforces zero new regressions without blocking unrelated work.
- **Enabling built-in `react/jsx-no-constructed-context-values` and `react/refs` directly**: rejected because `react/jsx-no-constructed-context-values` misses React 19 `<*Context value={...}>` providers (0 hits vs 15 real hits in production code), and `react/refs` has over 800 legacy hits with no per-file ratchet baseline mechanism.
- **Banning conditional active-motion `will-change` as well**: rejected because drag/resize surfaces legitimately promote layers only while actively moving (e.g. `Artboard.tsx`) and forcing baseline exemptions contradicts the diagnostic's own remediation guidance.
- **Static CSS import graph for Vitest `--changed` instead of a planner task**: rejected because importing every global stylesheet in a test file loads side-effect CSS plugins and couples test discovery to bundler resolution; an explicit `repository` task in `plan.mjs` mirrors the existing `theme` check cleanly.

## Verification

- AC1 — `pnpm test:scripts scripts/lint/__tests__/renderer-perf.test.ts` verifies all six Oxlint rules (array-joined class names, conditional active-motion allowance, enclosing `useCallback` synchronous layout reads, fan-out callback reference counting, baselined cluster ceiling growth rejection, React 19 `<*Context>` and `<*.Provider>` unmemoized context values, render-phase ref mutations and `depsRef`-backed controller calls, and stateful closure-factory class preference). (verification: unit)
- AC2 — `pnpm test:scripts scripts/__tests__/validationPlan.test.ts` and `pnpm test:renderer src/renderer/assets/styles/__tests__/cssCompositorContract.test.ts` verify that CSS-only changes under `src/renderer/**` and `packages/ui/src/**` select the `css-compositor` repository check and pass compositor-only infinite keyframe and reduced-motion assertions. (verification: unit)
- AC3 — `pnpm lint` passes with zero errors and zero warnings across the repository against `scripts/lint/renderer-perf-baseline.mjs`. (verification: cli)

## Consequences

- Static analysis in `renderer-perf.mjs` is intentionally same-file and syntactic: it does not trace cross-file helper imports, dynamic runtime-constructed class names, or inline CSS injected outside `.css` files. Those remain covered by code review and runtime profiling.
- Adding a new CSS tree outside `src/renderer/**` or `packages/ui/src/**` requires updating both `cssCompositorContract.test.ts` and `scripts/validation/plan.mjs`.
