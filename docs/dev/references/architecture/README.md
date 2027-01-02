---
description: Cross-process architecture domain contract — process ownership, data flow, monorepo boundaries, lint/sandbox invariants, anti-patterns, and navigation
sources:
  - src/main
  - src/renderer
  - src/preload
  - src/shared
---

# Architecture Reference

English | [中文](README.zh.md)

This is the cross-process architecture contract for Cherry Studio: the Electron process model, data flow, data systems, monorepo structure, and enforced boundary invariants. Per-process directory layouts and dependency rules live in their own child references.

## Ownership & ACL

- **Main Process (`src/main/`)**: Node.js runtime authority organized into `core/` (IoC lifecycle, paths, logger, windows, scheduler/jobs), `data/` (Db, Cache, Preference, DataApi, BootConfig), `ai/` (providers, middleware, MCP, agents, streams), `features/` (cohesive domain modules), `services/` (small business services), and `ipc/` (`IpcApi` boundary). Also hosts the Unified Gateway HTTP server, MCP servers, and knowledge/RAG pipelines.
- **Preload (`src/preload/`)**: Minimal sandboxed `contextBridge` forwarders; never imports main business logic or renderer UI modules.
- **Renderer Process (`src/renderer/`)**: Chromium React 19 UI organized into `windows/` (per-window entry roots), `pages/` (route views), `features/` (domain UI modules), shared type-buckets (`components/`, `hooks/`, `services/`, `utils/`), and `data/` hooks (`useQuery`, `useMutation`, `usePreference`, `useCache`).
- **Shared Layer (`src/shared/`)**: Cross-process primitives — types, Zod schemas/contracts, and pure logic importable by **both** `main` and `renderer`, with zero dependency on app-process code.
- **Workspace Packages (`packages/`)**: Reusable packages (`@cherrystudio/ui`, `@cherrystudio/ai-core`, custom AI SDK providers, provider registry, TipTap extensions) keeping host/plugin contracts decoupled.

## Domain model

```
Main Process (Node.js · src/main/)
  core/ · data/ · ai/ · features/ · services/ · ipc/
         ↕  IPC over contextBridge (src/preload/)
Renderer Process (Chromium · src/renderer/)
  windows/ · pages/ · features/ · data hooks · React 19 + @cherrystudio/ui
```

- **Request & state flow**: Chat turns open streams into Main (`AiStreamManager`) and persist blocks through DataApi into SQLite; setting changes write via `usePreference` → `PreferenceService` (broadcasting across windows); business records flow via `useQuery`/`useMutation` → DataApi handler → Service → Repository → Drizzle/SQLite.
- **Four data systems**: `BootConfig` (sync JSON pre-lifecycle), `Cache` (Memory / Main-relayed Shared / Persist), `Preference` (SQLite user settings), and `DataApi` (SQLite Drizzle business records).
- **Feature vs. type-bucket placement**: High-cohesion domains live in `features/`; small independent pieces live in type-buckets (`services/`, `utils/`, `components/`, `hooks/`); see [Naming Conventions §4.10](./naming-conventions.md). Multi-window lifecycles are owned by `WindowManager`.

| Layer | Directory | Allowed Dependencies |
| --- | --- | --- |
| Main Process | `src/main/` | `src/shared/`, workspace packages, Node/Electron |
| Preload | `src/preload/` | `src/shared/`, sandbox-permitted `electron` APIs |
| Renderer Process | `src/renderer/` | `src/shared/`, `@cherrystudio/ui`, preload bridge |
| Shared Primitives | `src/shared/` | Pure libraries only (zero `main`/`renderer` imports) |

## Invariants

- `INV-ARCHITECTURE-01` — Main and preload processes never import renderer code (`@renderer/**`), and `src/shared/` remains strictly cross-process with no dependency on `main` or `renderer` app code. (Enforced by: `scripts/lint/import-boundaries.mjs`)
- `INV-ARCHITECTURE-02` — Renderer layering forbids upward imports from shared buckets (`components/`, `hooks/`, `services/`, `utils/`) into `pages/`, isolates sibling page domains, and limits external consumers of topic service directories to their curated `index.ts` barrel. (Enforced by: `scripts/lint/import-boundaries.mjs`)
- `INV-ARCHITECTURE-03` — Built sandboxed preload bundles load only Chromium sandbox-permitted modules (`electron`) and never pull unbundled Node or main-process internals. (Enforced by: `scripts/__tests__/preload-sandbox.test.ts`)
- `INV-ARCHITECTURE-04` — Files, directories, barrels, and import ordering across processes conform to the repository naming and module-layout lint gates. (Enforced by: `scripts/lint/naming.mjs`, `scripts/lint/barrel.mjs`, `scripts/lint/__tests__/import-layout.test.ts`)
- `INV-ARCHITECTURE-05` — Host and plugin packages enforce strict isolation boundaries so plugins cannot bypass peer dependencies or reach into private host internals. (Enforced by: `scripts/lint/__tests__/plugin-isolation-boundary.test.ts`, `scripts/lint/plugin-contract.mjs`)

## Deprecated & Anti-patterns

- **No cross-process leakage**: Never import `@renderer/**` from `src/main/` or `src/preload/`, and never place single-process types or utilities in `src/shared/`.
- **No cross-page or deep service-topic coupling**: Never import one `src/renderer/pages/<page>/` domain from another or bypass a `src/renderer/services/<topic>/index.ts` barrel.
- **No ad-hoc IPC channels**: Route SQLite CRUD through DataApi, settings through Preference, transient/shared state through Cache, and commands through IpcApi.
- **No mis-scoped lifecycle or bundling**: Keep stateless services out of the IoC container and follow `AGENTS.md` main-process bundling rules (`devDependencies` vs. native `dependencies`).

## Documentation map

| Area | Reference |
| --- | --- |
| Main-process directory charters & dependency rules | [Main Process Architecture](./main-process.md) |
| Renderer directory layering & dependency rules | [Renderer Architecture](./renderer.md) |
| Cross-process primitives (`@shared`) | [Shared Layer Architecture](./shared-layer.md) |
| Proposed standalone App Server and whole-database ownership | [App Server Agent Note](../../../../.agents/notes/proposed/architecture/2026-11-11-app-server.md) |
| Naming (files, directories, identifiers) | [Naming Conventions](./naming-conventions.md) |
| Utility processes (crash isolation, lifecycle, entry builds) | [Utility Process Architecture](./utility-process.md) |
| Data systems (BootConfig / Cache / Preference / DataApi) | [Data System Reference](../data/README.md) |
| IPC (`IpcApi`) | [IPC Reference](../ipc/README.md) |
| Service lifecycle (IoC, phased bootstrap) | [Lifecycle Reference](../lifecycle/README.md) |
| Window manager (multi-window, pooling) | [Window Manager Reference](../window-manager/README.md) |
| Scheduler & jobs | [Job & Scheduler Reference](../job-and-scheduler/README.md) |
| AI subsystem | [AI Reference](../ai/README.md) |
| Path registry | [paths/README](../../../../src/main/core/paths/README.md) |
