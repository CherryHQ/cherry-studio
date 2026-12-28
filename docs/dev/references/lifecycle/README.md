---
description: Lifecycle & Application domain contract — IoC container ownership, phased bootstrap model, shutdown/quit invariants, anti-patterns, and navigation
sources:
  - src/main/core/lifecycle
  - src/main/core/application
---

# Lifecycle & Application Reference

English | [中文](README.zh.md)

This is the domain contract for Cherry Studio's main-process service lifecycle and application orchestration: IoC singleton management, phased bootstrap, conditional activation, quit guarding, and bounded teardown.

## Ownership & ACL

- **Application orchestrator (`@ref src/main/core/application/Application.ts#Application`)**: Sole authority for main-process bootstrap, path registry access (`application.getPath`), quit guards (`registerQuitGuard`), OS termination signals (`SIGINT`/`SIGTERM`), Electron quit events (`before-quit`, `will-quit`, `window-all-closed`), and graceful shutdown.
- **IoC container & registry (`@ref src/main/core/lifecycle/ServiceContainer.ts#ServiceContainer`, `src/main/core/application/serviceRegistry.ts`)**: Typed singleton registration and lookup via `application.get('<ServiceName>')` for all lifecycle-managed services.
- **Lifecycle engine (`@ref src/main/core/lifecycle/LifecycleManager.ts#LifecycleManager`, `DependencyResolver`)**: Owns phased startup (`BeforeReady` → `Background` → `WhenReady`), same-phase topological dependency resolution, pause/resume, `Activatable` toggles, and timeout-bounded reverse teardown (`TeardownSummary`).
- **Lifecycle vs. direct-import singleton boundary**: Services owning long-lived resources (connections, timers, servers, processes) or persistent side effects (listeners, shortcuts, subscriptions) belong in the lifecycle container; stateless or method-scoped services use plain direct-import singletons (`export const x = new X()`).

## Domain model

Teardown outcomes for individual services are closed to three compile-checked states (`@ref src/main/core/lifecycle/types.ts#TeardownOutcome`):

```ts type-equiv from="src/main/core/lifecycle/types.ts#TeardownOutcome"
type ServiceTeardownOutcome = 'completed' | 'timed_out' | 'failed'
```

- **Phases & state machine**: Services register in `BeforeReady`, `Background` (fire-and-forget), or `WhenReady` (default) and transition `Created → Initializing → Ready ⇄ Paused → Stopping → Stopped → Destroyed`. `Activatable` is orthogonal to `LifecycleState` (`Ready` services toggle `isActivated` without leaving `Ready`).
- **Cross-phase ordering**: `BeforeReady` completes before any `WhenReady` service starts, so `WhenReady` services never declare `@DependsOn` on `BeforeReady` services (`PreferenceService`, `DbService`, `CacheService`, `DataApiService`). Declare `@DependsOn` only for same-phase dependencies.

| Dimension | Lifecycle Service | Direct-import Singleton |
| --- | --- | --- |
| Examples | `DbService`, `CacheService`, `MainWindowService` | `regionService`, `MessageRepository` |
| Long-lived resources / side effects | Yes | No (or request-scoped) |
| `onInit` / `onStop` | Meaningful | Would be empty |
| Pattern | `@Injectable` + `application.get()` | `export const x = new X()` |

## Invariants

- `INV-LIFECYCLE-01` — `BeforeReady` services finish initializing before any `WhenReady` service starts, and `@DependsOn` resolves same-phase graphs topologically while rejecting cycles with `CircularDependencyError`. (Enforced by: `src/main/core/lifecycle/__tests__/LifecycleManager.test.ts`, `src/main/core/lifecycle/__tests__/DependencyResolver.test.ts`)
- `INV-LIFECYCLE-02` — All app quit handling (`app.quit`, `app.exit`, `app.relaunch`, `before-quit`, `will-quit`, `window-all-closed`, `SIGINT`/`SIGTERM`) is centralized in `Application.ts` and gated by ordered quit guards. (Enforced by: `scripts/lint/lifecycle.mjs`, `src/main/core/application/__tests__/Application.quitGuards.test.ts`)
- `INV-LIFECYCLE-03` — Service teardown (`stopAll` / `destroyAll`) runs in reverse dependency order under per-service timeout ceilings, recording `TeardownOutcome` and emitting stopped/destroyed events only on `completed`. (Enforced by: `src/main/core/lifecycle/__tests__/LifecycleManager.test.ts`, `src/main/core/application/__tests__/Application.shutdown.test.ts`)
- `INV-LIFECYCLE-04` — Activation (`Activatable`) remains orthogonal to `LifecycleState` and automatically deactivates during `_doStop()` and `_doDestroy()`. (Enforced by: `src/main/core/lifecycle/__tests__/Activatable.test.ts`, `src/main/core/lifecycle/__tests__/BaseService.test.ts`)
- `INV-LIFECYCLE-05` — Container lookups via `application.get()` resolve only registered lifecycle services after bootstrap begins (inside `onInit()` or runtime methods, never at module top level). (Enforced by: `src/main/core/lifecycle/__tests__/ServiceContainer.test.ts`, `src/main/core/application/__tests__/Application.bootstrap.test.ts`)

## Deprecated & Anti-patterns

- **No direct quit APIs outside `Application.ts`**: Never call `app.quit()`, `app.exit()`, `app.relaunch()`, or attach `before-quit`/`SIGINT`/`SIGTERM` handlers in feature or service modules.
- **No module-scope `application.get()`**: Top-level execution runs before bootstrap registers services; always resolve inside `onInit()` or instance methods.
- **No unnecessary lifecycle wrapping or manual `getInstance()`**: Keep stateless services (`ExportService`, repositories) as direct-import singletons, and let the container own singleton identity for `@Injectable` services.
- **No redundant cross-phase `@DependsOn`**: Never list `BeforeReady` services (`PreferenceService`, `DbService`, `CacheService`, `DataApiService`) in a `WhenReady` service's `@DependsOn`.

## Documentation map

| Document | Scope |
| --- | --- |
| [Lifecycle Overview](./lifecycle-overview.md) | Phases, hooks, states, events, parallel initialization, and [Dependency Rules](./lifecycle-overview.md#dependency-rules) |
| [Application Overview](./application-overview.md) | Bootstrap/shutdown orchestration, `serviceRegistry.ts`, quit guards, and runtime control |
| [Lifecycle Usage](./lifecycle-usage.md) | Decorators, error handling, conditional activation (`Activatable`), and pause/resume |
| [Lifecycle Decision Guide](./lifecycle-decision-guide.md) | Full decision framework, examples, condition tables, and [Common Mistakes](./lifecycle-decision-guide.md#common-mistakes) |
| [Lifecycle Migration Guide](./lifecycle-migration-guide.md) | Converting legacy singleton/service patterns into lifecycle services |
| [Test Mocks — Scope](../../../../tests/__mocks__/README.md#scope) | Which lifecycle services receive global mocks vs. local stubs ([Testing Other Lifecycle Services](../../../../tests/__mocks__/README.md#testing-other-lifecycle-services)) |
