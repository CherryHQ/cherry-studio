---
description: IpcApi domain contract — command-IPC ownership, route/event naming, security & routing invariants, anti-patterns, and navigation
sources:
  - src/main/ipc
  - src/shared/ipc
---

# IpcApi Reference

English | [中文](README.zh.md)

**IpcApi** is Cherry Studio's unified, type-safe RPC-over-IPC channel for imperative command calls from the renderer into the main process and typed main→renderer events. It is the **fifth parallel subsystem** alongside BootConfig, Cache, Preference, and DataApi, covering capability commands (window, system, shell, notification, external service, file) without absorbing CRUD or state layers.

> **Migration status:** The framework and most domains have shipped. `src/shared/IpcChannel.ts` still retains DataApi/Preference/Cache transports, remaining legacy channels (app, backup, file, Copilot, small domains), and deliberate `Tab_MoveWindow` / Python reverse-RPC carve-outs.

## Ownership & ACL

- **Main coordinator (`@ref src/main/ipc/IpcApiService.ts#IpcApiService`)**: `BeforeReady` lifecycle service owning the `IpcApi_Request` (`ipc-api:request`) handler registration, sender trust gating (`validateSender`), structured `IpcResult` envelope wrapping, and `broadcast`/`send` over `IpcApi_Event` (`ipc-api:event`).
- **Router (`@ref src/main/ipc/IpcRouter.ts#IpcRouter`)**: Owns own-property route lookup, Zod input parsing, and handler dispatch with `IpcContext` (`{ senderId }`).
- **Audited exposure surface (`src/shared/ipc/schemas/ipcSchemas.ts`, `src/main/ipc/handlers/ipcHandlers.ts`)**: Single compile-time exhaustive pair mapping `ipcRequestSchemas` (`IpcRoute`) to `ipcHandlers` (`IpcHandlersFor`) and pure-type `IpcEventSchemas` (`IpcEventName`).
- **Preload & renderer facade (`src/preload/ipc.ts`, `src/renderer/ipc/index.ts`, `src/renderer/ipc/useIpcOn.ts`)**: Generic preload forwarder (`window.api.ipcApi`) paired with the typed renderer `ipcApi.request` facade and `useIpcOn` hook.

| Need | Subsystem | API |
| --- | --- | --- |
| Read/write SQLite business data | DataApi | `useQuery` / `useMutation` |
| User setting (syncs across windows) | Preference | `usePreference` |
| Disposable / shared transient state | Cache | `useCache` / `useSharedCache` / `usePersistCache` |
| Pre-lifecycle boot config | BootConfig | `usePreference('BootConfig.*')` |
| Imperative command call into main | **IpcApi** | `ipcApi.request` / `useIpcOn` |

## Domain model

Every request resolves across IPC as `@ref src/shared/ipc/errors/IpcError.ts#IpcResult` (`{ ok: true, data }` or `{ ok: false, error }`) so structured `@ref src/shared/ipc/errors/IpcError.ts#IpcError` metadata (`code`, `data`, `reportingHandled`) survives Electron's `invoke` boundary. Framework error codes (`ROUTE_NOT_FOUND`, `VALIDATION_FAILED`, `FORBIDDEN_SENDER`, `INTERNAL`) live in `IpcErrorCode`; domain codes live in per-domain `src/shared/ipc/errors/<domain>.ts` files with no central barrel.

| Concept | Identifier / Location |
| --- | --- |
| Channels | `IpcApi_Request` (`ipc-api:request`) / `IpcApi_Event` (`ipc-api:event`) |
| Route / event naming | Dot-separated `snake_case`, depth ≥ 2 (`resource.verb`, e.g., `file.read_doc`); payload fields stay `camelCase` |
| Route definition & types | `src/shared/ipc/define.ts` (`defineRoute`, `RouteDef`), `src/shared/ipc/types.ts` (`InputFor`, `OutputFor`, `EventPayload`, `IpcContext`, `WindowId`) |
| Sender trust gate | `src/main/core/security/validateSender.ts` (`validateSender`, `isAppRendererUrl`) |
| Renderer facade & bridge | `window.api.ipcApi` (`{ request, on }`), `ipcApi.request(...)`, `useIpcOn(...)` |

## Invariants

- `INV-IPC-01` — Every `IpcApi_Request` passes `validateSender` before routing; untrusted frames, webviews, external URLs, and non-app `file://` origins are rejected with `FORBIDDEN_SENDER`. (Enforced by: `src/main/core/security/__tests__/validateSender.test.ts`, `src/main/ipc/__tests__/IpcApiService.test.ts`)
- `INV-IPC-02` — `IpcRouter` guards route lookup with an own-property check and validates input with Zod before invoking handlers, rejecting unknown or prototype-inherited keys (`__proto__`, `constructor`) with `ROUTE_NOT_FOUND` and invalid payloads with `VALIDATION_FAILED`. (Enforced by: `src/main/ipc/__tests__/IpcRouter.test.ts`)
- `INV-IPC-03` — `IpcApiService` resolves every request inside a structured `IpcResult<T>` envelope instead of throwing across `ipcMain.handle`, preserving `IpcError` `code`, `data`, and `reportingHandled` across structured clone. (Enforced by: `src/main/ipc/__tests__/IpcApiService.test.ts`)
- `INV-IPC-04` — All IpcApi route and event keys under `src/shared/ipc/schemas/` enforce lowercase dot-separated `snake_case` naming with at least two segments (`namespace.verb`). (Enforced by: `scripts/lint/data-schema-key.mjs`)
- `INV-IPC-05` — The global `ipcHandlers` map in `src/main/ipc/handlers/ipcHandlers.ts` is exhaustively type-checked against `ipcRequestSchemas` (`IpcHandlersFor`), preventing unimplemented routes or undeclared handler exposure. (Enforced by: `src/main/ipc/handlers/ipcHandlers.ts`, `src/shared/ipc/types.ts`)

## Deprecated & Anti-patterns

- **No new raw `ipcMain.handle` or hand-written preload wrappers**: Collect new and migrated capabilities into `ipcRequestSchemas` + `ipcHandlers`; one-way renderer→main `ipcRenderer.send` is disallowed outside explicit carve-outs.
- **No DataApi/Preference/Cache absorption**: Same `BeforeReady` phase does not mean same responsibility — keep SQLite CRUD in DataApi, user settings in Preference, and transient/shared state in Cache.
- **No raw throws across `ipcMain.handle` or central `errors/` barrel**: Always surface domain failures via `IpcError` wrapped into `IpcResult`, and import `src/shared/ipc/errors/<domain>.ts` directly.
- **No unguarded `schemas[route]` lookup or camelCase route names**: Prototype keys must never slip past route lookup, and route/event keys must stay dot `snake_case`.

## Documentation map

| Document | Scope |
| --- | --- |
| [IpcApi Overview](./ipc-overview.md) | Paradigm split (RPC vs REST), surface narrowing, direction cheat sheet, trust boundary, `IpcContext`, error model, and security |
| [IpcApi Usage](./ipc-usage.md) | Adding requests (schema + handler) and events (`broadcast`/`send` + `useIpcOn`), with end-to-end three-process examples |
| [IpcApi Schema Guide](./ipc-schema-guide.md) | Route/event naming, `*RequestSchemas`/`*EventSchemas`, `IpcRoute`/`IpcEventName`, and lint key validation |
| [IpcApi Migration Guide](./ipc-migration-guide.md) | Migrating legacy `ipcMain.handle`/preload per domain, `send` work-list, escape hatches, and exposure-surface audits |
| [Data System Reference](../data/README.md) | Boundary with BootConfig, Cache, Preference, and DataApi |
| [Architecture Reference](../architecture/README.md) | Cross-process layering and preload trust boundaries |
