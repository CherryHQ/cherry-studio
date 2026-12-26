# Agent Note: Plugin cache, typed events, and query refresh architecture

Status: proposed

English | [中文](2026-12-25-plugin-cache-events-query.zh.md)

## Problem

Plugin data freshness and cross-slot consistency are currently implemented per surface:

1. GitHub UI slots each own fetch, local state, cache TTLs, and manual refresh paths, so the same PR state can diverge across sidebar badges, summaries, headers, and the right panel.
2. Plugin persistence is split across renderer and main caches with independent lifetimes. Disposable remote results can end up in `persistCache`, while a single global JSON bucket makes one plugin's writes affect all plugins.
3. Event payloads are not schema-validated at runtime, and cross-window refreshes rely on ad-hoc renderer events. Without webhooks, external GitHub changes are only discovered by manual refresh or per-component timers.
4. Third-party plugin code cannot be constrained by repository lint or TypeScript checks. The host must enforce capabilities, payload validity, resource limits, and lifecycle fencing at runtime.

## Proposal

### 1. Layered plugin data architecture

- Keep durable plugin data in `ctx.storage` (SQLite, revisions, entity association).
- Expose plugin-scoped cross-window memory cache (`useSharedCache`) to plugin UI.
- Isolate `usePersistCache` and `ctx.persistCache` per plugin: per-plugin localStorage key/file, a single per-plugin disk safety ceiling, legacy UI data migration, and no shared global bucket.
- Provide a unified server cache primitive (`ctx.cache.namespace`) combining memory and optional disposable disk persistence, TTL, single-flight reads, forced refresh ordering, epoch fencing, and prefix invalidation.

### 2. Schema-typed semantic events

- Define events with `defineEvents(pluginId, definitions)` where each event carries a Standard Schema and visibility.
- Generate unforgeable typed tokens; emit/subscribe payload types derive from the schema and use `NoInfer` so handlers cannot widen token payload types.
- Validate payloads at runtime on emit and receive; reject non-serializable/circular/over-depth payloads.
- Carry optional envelope metadata (`eventId`, `occurredAt`, `source`, `version`) with `source: mutation | poll | webhook | manual`.
- Keep legacy `defineEvent<TPayload>` compatible.

### 3. Event-driven refresh with lightweight polling and future webhook

- Events represent semantic facts; polling and webhook are interchangeable producers that update server cache and emit the same events.
- Without webhooks, a renderer query coordinator runs lightweight per-resource polling with jitter, error/rate-limit backoff, visibility pause, focus/online revalidation, and terminal-state stop.
- Webhook ingress (future) verifies signatures, deduplicates delivery IDs, validates schema, updates `ctx.cache`, and emits the same domain events; polling degrades to a slow heartbeat when webhook is healthy.
- Do not build a tag invalidation registry; subscribers decide invalidation/refetch from semantic events.

### 4. Unified renderer query coordinator

- Provide one query store/coordinator per plugin/window with shared query keys, single-flight, event subscriptions, polling policy, manual refresh, abort, and plugin generation fencing.
- Slots consume query projections only; no slot-local fetch, `useState` source of truth, `setInterval`, or direct `force: true` RPC.
- Migrate GitHub sidebar badge, summary, header, right panel, and inbox to shared session/PR queries; right-panel refresh triggers the unified refresh path.

### 5. Third-party enforcement

- Compile-time types/schema inference for SDK consumers.
- `plugin-cli`/manifest/marketplace validation for third-party builds (event declarations, permissions, import boundaries).
- Runtime host enforcement: capability scoping, schema validation, per-plugin quotas/rate limits, event visibility/token checks, webhook auth, generation fencing, cancellation and cleanup on disable/clear/uninstall, and isolation for untrusted plugin UI.

## Alternatives considered

- Tag-based cache invalidation: rejected as mechanical and over-abstracted for the current plugin ecosystem.
- Per-slot polling/timers: rejected because it duplicates remote calls and allows slot state divergence.
- Storing remote cache results in `ctx.storage` or `persistCache`: rejected; remote responses are regenerable and belong in a disposable cache primitive with TTL and single-flight semantics.
- Moving polling into Main immediately: deferred; renderer coordinator with server cache single-flight is simpler initially, while server-side watch leases remain an option if multi-window traffic requires it.

## Acceptance criteria

- AC1 — Plugin shared cache is exposed and persist caches are isolated per plugin with bounded disk usage and legacy UI data migration (verification: unit)
- AC2 — `ctx.cache.namespace` provides memory/persist tiers, TTL, single-flight, force ordering, epoch/prefix invalidation, and all GitHub server cache namespaces use it (verification: unit)
- AC3 — `defineEvents` tokens are schema-typed at compile time and validated at runtime on emit and receive, with envelope metadata compatible with mutation/poll/webhook sources (verification: unit)
- AC4 — Renderer query coordinator provides shared query keys, event-driven refresh, lightweight polling with jitter/backoff/visibility/focus/manual refresh, and lifecycle cancellation (verification: renderer)
- AC5 — GitHub sidebar badge, summary, header, right panel, and inbox consume the unified query store; external PR changes appear within the polling policy without per-slot fetch/cache/timer duplication (verification: renderer)
- AC6 — Third-party constraints are enforced by runtime capability scoping, schema validation, quotas/rate limits, lifecycle fencing, and documented build-time checks (verification: unit)

## Risks

- Polling can amplify GitHub rate-limit usage if intervals are too aggressive; mitigate with per-resource tiers, jitter, backoff, visibility pause, and server single-flight.
- Event delivery is best-effort and may arrive out of order; query refresh must treat events as invalidation hints or guard optimistic patches with version/fingerprint.
- Migrating five GitHub slots risks temporary state divergence; land platform layers first and keep the old paths until unified query behavior is verified.
- Third-party runtime enforcement adds host complexity; keep limits and validation centralized in the plugin host rather than duplicated in each plugin.
