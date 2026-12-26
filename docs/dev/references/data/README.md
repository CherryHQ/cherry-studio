---
description: Data domain contract — ownership across BootConfig, Cache, Preference, DataApi, and app_state, SQLite/boundary invariants, anti-patterns, and navigation
sources:
  - src/main/data
  - src/renderer/data
  - src/shared/data
---

# Data System Reference

English | [中文](README.zh.md)

Cherry Studio divides persistence and runtime state across four primary data systems — **BootConfig**, **Cache**, **Preference**, and **DataApi** — plus the main-process **`app_state`** table for owner-private continuity markers.

## Ownership & ACL

- **BootConfig (`@ref src/main/data/bootConfig/BootConfigService.ts#BootConfigService`)**: Synchronous file-backed configuration (`{cherryHome}/boot-config.json`) loaded before lifecycle startup for process-level flags (hardware acceleration, Chromium switches, data directory). Accessed directly only in early boot; post-bootstrap callers read/write through `PreferenceService` under the `BootConfig.*` prefix.
- **Cache (`@ref src/main/data/CacheService.ts#CacheService`)**: Regenerable, disposable runtime and UI state across three tiers — per-renderer `memory` (`useCache`), main-relayed cross-window `shared` (`useSharedCache`), and `persist` (`usePersistCache`, independent renderer `localStorage` vs. main JSON file).
- **Preference (`@ref src/main/data/PreferenceService.ts#PreferenceService`)**: Predefined, schema-backed user settings persisted in SQLite with automatic cross-window sync and transparent `BootConfig.*` routing.
- **DataApi & Entity Services (`src/main/data/api/`, `src/main/data/services/`, `@ref src/main/data/db/DbService.ts#DbService`)**: Structured SQLite/Drizzle business records exposed over REST-style IPC (`useQuery` / `useMutation`). Business writes remain pure data operations without external side effects, with the strictly fenced post-commit `notifyDataApiDataChange` exception.
- **Continuity Markers (`app_state`)**: Main-process-only SQLite table for owner-private completion/reconciliation markers (`<scope>:<name>`) with no shared service and no cross-domain reads.
- **Layer isolation**: `src/main/data/` never imports `src/main/services/`, `src/main/features/`, or `src/main/ai/` (save the single narrow `readHistoryActions` exemption).

## Domain model

| System | Data Characteristics | Lifecycle | Data Loss Impact | Examples |
| --- | --- | --- | --- | --- |
| **BootConfigService** | Process-level, pre-lifecycle | Permanent until changed | Low (can rebuild) | Hardware acceleration, Chromium flags, data directory |
| **CacheService** | Regenerable, temporary | ≤ App process or survives restart | None to minimal | API responses, computed results, UI state, shared runtime flags |
| **PreferenceService** | User settings, key-value | Permanent until changed | Low (can rebuild) | Theme, language, font size, shortcuts |
| **DataApiService** | Business data, structured | Permanent | **Severe** (irreplaceable) | Topics, messages, files, knowledge base |
| **`app_state` table** | Owner-private continuity marker | Until owner drops key | Repeats completed internal work | Migration status, seeding journal, metadata generation |

- **Selection rule**: Needs synchronous load before lifecycle → `BootConfigService`; regenerable/disposable → `CacheService`; fixed-key user setting with stable shape → `PreferenceService`; user-created structured records → `DataApiService`; owner-private internal completion flag → `app_state`. See [Data System Selection Guide](./system-selection-guide.md) for the full flowchart, code examples, edge cases, and architecture diagram.

## Invariants

- `INV-DATA-01` — Multi-statement and read-then-write SQLite mutations run inside synchronous `BEGIN IMMEDIATE` transactions via `DbService.withWriteTx`, and `*Tx` methods never escape into ambient `getDb()` or non-`Tx` service calls. (Enforced by: `src/main/data/db/__tests__/withWriteTx.test.ts`, `scripts/lint/transaction-boundary.mjs`)
- `INV-DATA-02` — SQLite schema migrations always execute via `applyMigrations()` rather than Drizzle's raw `migrate()`, preserving foreign-key safety across table-recreate migrations and replaying `CUSTOM_SQL_STATEMENTS` and FTS objects. (Enforced by: `src/main/data/db/__tests__/applyMigrations.test.ts`, `scripts/lint/import-boundaries.mjs`)
- `INV-DATA-03` — Cache and preference schema keys follow dot-separated lowercase `namespace.sub.key_name` naming (with validated `${var}` template segments) across generated and hand-authored schema registries. (Enforced by: `scripts/lint/data-schema-key.mjs`)
- `INV-DATA-04` — The `src/main/data/` layer stays strictly decoupled from business features, services, and AI internals, rejecting imports from `src/main/services/`, `src/main/features/`, and unapproved `src/main/ai/` modules. (Enforced by: `scripts/lint/__tests__/data-ai-boundary.test.ts`, `scripts/lint/import-boundaries.mjs`)
- `INV-DATA-05` — Post-commit cross-window notifications via `notifyDataApiDataChange` short-circuit before `application.isReady()` and isolate failures so broadcast errors never fail committed writes. (Enforced by: `src/main/data/__tests__/dataApiDataChange.test.ts`, `src/main/data/__tests__/dataApiDataChange.container.test.ts`)
- `INV-DATA-06` — `BootConfig.*` settings remain synchronously readable before lifecycle startup and route transparently through `PreferenceService` after bootstrap without duplicating storage. (Enforced by: `src/main/data/bootConfig/__tests__/BootConfigService.test.ts`, `src/main/data/__tests__/PreferenceService.bootconfig.test.ts`)

## Deprecated & Anti-patterns

- **Wrong storage tier**: Never store user-accumulated records (topics, messages) in Preferences, provider configs or migration/seed state in Cache, or pre-lifecycle flags in Preferences.
- **No direct Drizzle `migrate()`**: Calling `drizzle-orm/*/migrator` wraps migrations in a transaction where `PRAGMA foreign_keys=OFF` becomes a no-op, silently cascading child rows during table-recreate migrations.
- **No side effects or imperative RPCs in DataApi**: Never bundle external calls, window/process commands, or IPC wrappers into DataApi handlers — use [IpcApi](../ipc/README.md) plus an entity service for the DB portion.
- **No cross-domain `app_state` reads or ambient DB calls in `*Tx`**: Each `app_state` owner accesses only its own `<scope>:<name>` keys, and transactional helpers must stay strictly on the supplied `tx` handle.

## Documentation map

### System overviews & selection

| Document | Covers |
| --- | --- |
| [Data System Selection Guide](./system-selection-guide.md) | Step-by-step decision flowchart, per-system usage examples, full anti-patterns table, edge cases, architecture diagram, and source map |
| [Boot Config Overview](./boot-config-overview.md) / [Schema Guide](./boot-config-schema-guide.md) | Pre-lifecycle `boot-config.json` design and adding boot config keys |
| [Cache Overview](./cache-overview.md) / [Usage](./cache-usage.md) / [Schema Guide](./cache-schema-guide.md) | Three-tier cache architecture, hooks/service APIs, and fixed/template cache keys |
| [Preference Overview](./preference-overview.md) / [Usage](./preference-usage.md) / [Schema Guide](./preference-schema-guide.md) | User preference architecture, `usePreference`/`PreferenceService`, and adding keys |
| [DataApi Overview](./data-api-overview.md) / [In Renderer](./data-api-in-renderer.md) / [In Main](./data-api-in-main.md) | RESTful IPC architecture, `useQuery`/`useMutation`, handlers, services, and data change notifications |
| [Credential vault](../security/credential-vault.md) | Storage, migration and recovery of credentials |
| [App State Overview](./app-state-overview.md) | Owner-private continuity markers (`app_state`) rules and key registry |

### Database, API standards & testing

| Document | Covers |
| --- | --- |
| [API Design Guidelines](./api-design-guidelines.md) / [API Types](./api-types.md) | RESTful design rules, type system, schemas, and error handling |
| [Database Patterns](./database-patterns.md) / [Database Construction](./database-construction.md) | DB naming, schema patterns, [Write Serialization (`withWriteTx`)](./database-patterns.md#write-serialization-dbservicewithwritetx), boot build order, migrations, and FTS5 |
| [Layered Preset Pattern](./best-practice-layered-preset-pattern.md) / [Default Values & Nullability](./best-practice-default-values-and-nullability.md) | Preset overrides, column nullability, default placement, and PATCH derivation |
| [Ordering Guide](./data-ordering-guide.md) / [Pagination Guide](./data-pagination-guide.md) | Fractional-index ordering spec and offset vs. cursor (keyset) pagination |
| [V1 Upgrade Guide](./v2-migration-guide.md) / [Database Seeding Guide](./database-seeding-guide.md) | Preboot v1 compatibility checks, seeding architecture, and version strategies |
| [Test Mocks](../../../../tests/__mocks__/README.md) | Unified mocks for Cache, Preference, and DataApi |
