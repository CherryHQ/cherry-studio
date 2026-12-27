---
description: WindowManager domain contract — ownership, lifecycle/configuration model, compiled invariants, anti-patterns, and navigation
sources:
  - src/main/core/window
---

# WindowManager Reference

English | [中文](README.zh.md)

`WindowManager` is the lifecycle-managed service that creates, tracks, warms up, and recycles Electron `BrowserWindow` instances across `default`, `singleton`, and `pooled` lifecycles, along with navigation guards, bounds persistence, IPC broadcast, and declarative behavior/quirks layering.

## Ownership & ACL

- **Window lifecycle & pools (`@ref src/main/core/window/WindowManager.ts#WindowManager`)**: Sole authority for `open()`, `close()`, pool warmup/recycling/suspension, `will-navigate` / `will-frame-navigate` security guards, bounds persistence (`window.bounds` persist cache), and directed `window.reused` IPC delivery.
- **Behavior controller (`@ref src/main/core/window/behavior.ts#BehaviorController` via `wm.behavior`)**: Owns stateful or registry-derived runtime behavior setters (`setHideOnBlur`, `setAlwaysOnTop`, `setMacShowInDockByType`, `hideMacDockWhileShown`). WindowManager intentionally does **not** abstract a unified `pin` concept.
- **Declarative registry (`src/main/core/window/windowRegistry.ts`)**: Splits per-type metadata into three strict layers (`windowOptions`, `behavior`, `quirks`), plus `lifecycle`, `showMode`, `rememberBounds`, and preload/sandbox declarations.
- **Consumer boundary**: Business services call only `open()` and `close()`, attach per-instance setup in `onWindowCreated`/`onWindowCreatedByType`, clear session state in `onWindowReleasedToPoolByType`, own post-construction `maximize()` timing and pin composition, and read init data in renderers via `useWindowInitData`.

## Domain model

Window lifecycle and warmup modes are closed compile-time contracts (`@ref src/main/core/window/types.ts#WindowLifecycleMode`, `@ref src/main/core/window/types.ts#WarmupMode`):

```ts type-equiv from="src/main/core/window/types.ts#WindowLifecycleMode"
type ManagedWindowLifecycleMode = 'default' | 'singleton' | 'pooled'
```

```ts type-equiv from="src/main/core/window/types.ts#WarmupMode"
type ManagedWindowWarmupMode = 'eager' | 'lazy'
```

- **Three configuration layers**: `windowOptions` maps to Electron constructor arguments; `behavior` expresses cross-platform declarative behavior; `quirks` applies OS-specific method-slot workarounds. Platform-only fields always carry a `mac`/`win`/`linux` prefix regardless of layer.
- **Bounds & sizing split**: `rememberBounds` (singleton-only) saves and clamps geometry onto the last display's work area; Main's default initial sizing (90% of work area capped at 1440×900, min 960×600) is supplied by `MainWindowService` via `OpenWindowArgs.configureOptions`; `maximize()` stays consumer-owned.
- **Orthogonal primitives**: Runtime setters exist only when WM holds state or derives registry params; call-specific calls such as `setVisibleOnAllWorkspaces` stay on `BrowserWindow`.

## Invariants

- `INV-WINDOW-MANAGER-01` — `onWindowCreated` fires once per physical `BrowserWindow` before content loads (never on pool reuse), while recycling a pooled window fires `onWindowReleasedToPool` instead of `onWindowDestroyed`. (Enforced by: `src/main/core/window/__tests__/WindowManager.test.ts`)
- `INV-WINDOW-MANAGER-02` — Main-frame `will-navigate` blocks non-http(s) and cross-origin URLs, and subframe `will-frame-navigate` fails closed unless initiated by the app's own main frame. (Enforced by: `src/main/core/window/__tests__/WindowManager.test.ts`)
- `INV-WINDOW-MANAGER-03` — Every registry entry opting into `behavior.visibleOnAllWorkspaces.visibleOnFullScreen` must declare `skipTransformProcessType: true` so macOS does not transform the app into a UIElement and hide the Dock icon. (Enforced by: `src/main/core/window/__tests__/windowRegistry.invariants.test.ts`)
- `INV-WINDOW-MANAGER-04` — Windows using the shared `preload.js` disable `sandbox`, while isolated preloads (such as `DatabaseUpgrade` with `databaseUpgrade.js`) enforce `sandbox: true`. (Enforced by: `src/main/core/window/__tests__/windowRegistry.invariants.test.ts`)
- `INV-WINDOW-MANAGER-05` — `rememberBounds` is singleton-only, clamps restored geometry into the last display's work area without resetting to the primary display, leaves `maximize()` to the consumer, and drops saved records immediately when disabled at runtime. (Enforced by: `src/main/core/window/__tests__/windowBoundsTracker.test.ts`, `src/main/core/window/__tests__/WindowManager.test.ts`)
- `INV-WINDOW-MANAGER-06` — macOS method-slot quirks (`macRestoreFocusOnHide`, `macClearHoverOnHide`, `reapplyAlwaysOnTop`), blur-hide overrides (reset on pool release), and Dock visibility aggregation operate strictly through `BehaviorController` and `quirks.ts` without a unified `pin` abstraction. (Enforced by: `src/main/core/window/__tests__/WindowManager.quirks.test.ts`, `src/main/core/window/__tests__/WindowManager.test.ts`)

## Deprecated & Anti-patterns

- **No `wm.create()` / `wm.destroy()` in business code**: Always use `open()` + `onWindowCreatedByType` and `close()` (or `suspendPool(type)` for pool shutdown).
- **No listeners attached after `wm.open()`**: Reused singleton/pooled windows accumulate duplicate listeners; attach per-instance listeners inside `onWindowCreatedByType`.
- **No pool state leaked past release**: For recycling pools, clear per-window session state in `onWindowReleasedToPoolByType`, not only in `onWindowDestroyedByType`.
- **No `paintWhenInitiallyHidden: false` on pooled windows or hand-copied Electron unions**: Use `showMode: 'manual'` or `window.reused` payloads instead of suppressing `ready-to-show`, and derive inline Electron union types via `Parameters<...>`.

## Documentation map

| Document | Scope |
| --- | --- |
| [Configuration, Bounds, and Policies](./configuration-and-policies.md) | `windowOptions`/`behavior`/`quirks` layers, `rememberBounds`, Main sizing, orthogonal pin/setters, Electron edge cases, anti-pattern matrix, and source map |
| [Overview](./window-manager-overview.md) | Core types, three lifecycle modes, and event timing contract |
| [Usage Guide](./window-manager-usage.md) | Quick start, domain-service integration, consumer-vs-internal APIs, and `useWindowInitData` |
| [Warmup Mechanics](./window-manager-warmup-mechanics.md) | Pooled two-axis warmup state machine, singleton variant, GC timer, suspend/resume, and `window.reused` |
| [Platform Configuration](./window-manager-platform.md) | Static `platformOverrides`, declarative `behavior`, and OS `quirks` |
| [API Reference](./window-manager-api-reference.md) | Full method tables for open/close, queries, broadcast, init data, pool management, runtime setters, and events |
| [Migration Guide](./window-manager-migration-guide.md) | Converting direct `BrowserWindow` usage to `WindowManager` |
| [Renderer Windows](../../../../src/renderer/windows/README.md) | Renderer window entry-point convention (`entryPoint.tsx` + `XxxApp.tsx`) |
