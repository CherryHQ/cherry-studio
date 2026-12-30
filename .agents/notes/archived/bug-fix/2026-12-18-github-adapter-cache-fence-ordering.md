# Agent Note: Sequence-ordered cache and identity fencing in the GitHub plugin adapter

Status: implemented

English | [中文](2026-12-18-github-adapter-cache-fence-ordering.zh.md)

## Problem

The [GitHub CLI adapter](../../../../plugins/github/src/server/githubAdapter.ts) maintains in-memory caches, a persisted repository list snapshot, and per-host authenticated identity tracking across multiple namespaces. Running account-switch invalidation or persisted writes inside loaders without sequence-ordered fencing caused four classes of stale cross-account leaks: account switches cleared the triggering flight's own fresh memory entry, older in-flight responses overwrote newer persisted snapshots or purged newer sessions on auth errors, deferring PR detail identity detection past check pagination missed prior-account invalidation when later check pages failed or raced cold-start refreshes, and calling a full-cache invalidation during an older account-switch completion prematurely invalidated newer concurrent refreshes.

## Decision

Every managed-namespace read, auth status probe, and workspace status lookup draws from a single adapter-wide monotonic sequence counter (`globalFlightSeq`), and `lastAuthIdentityByHost` records both the normalized identity and the sequence number that established it (with persisted snapshot hydration seeded at sequence `0`).

- Account-driven invalidation (`invalidateCachesBefore(sourceSeq)`) clears cached memory entries and persisted repository snapshots while preserving the current cache epoch and fencing only flights with `seq < sourceSeq`, so an older account-switch completion never revokes a newer concurrent refresh.
- Explicit mutations (`invalidateCaches()`) and external `memoryCache.clear()` calls continue to invalidate all active flights unconditionally.
- Cache commit callbacks (`onCommit`) and error callbacks (`onError`) execute under the flight fence before writing memory or persisted entries; when a stale flight observes a different identity than a newer recorded sequence, it self-invalidates and skips all cache, node, and persistence side effects.
- `getRepoPullRequestDetail` synchronizes the initial `viewer.login` under the current-flight guard immediately after parsing page 1 and before awaiting check-context pagination, while keeping final detail and `prNodeCache` publication fenced at commit time.

## Alternatives considered

- Calling full `invalidateCaches()` on every account switch was rejected because rotating the epoch and invalidating every active flight breaks request-order convergence when an older account-switch refresh settles before a newer forced refresh.
- Delaying `getRepoPullRequestDetail` identity synchronization until after all check pages finish was rejected because a failing second check page leaves the previous account's memory and persisted repository lists intact, and a cold-start intervening refresh from another namespace can still be overwritten.
- Fencing all older flights unconditionally on cold-start first identity observation was rejected because parallel startup reads belonging to the same account should still populate their respective namespaces; rejecting only older flights whose observed identity differs from the newer recorded identity preserves same-account startup caching while blocking cross-account leaks.

## Consequences

Cache side effects across `repoListCache`, `prInboxCache`, `prDetailCache`, `issueListCache`, `prNodeCache`, `authStatusCache`, `workspaceInFlight`, and persisted repository snapshots converge to the newest started request under concurrent account switches, logouts, and multi-page check loads. Future adapter namespaces that observe viewer identity must participate through `ManagedCacheNamespace` and `flight.syncAuthIdentity` rather than calling unscoped cache invalidation inside loaders.

## Verification

- Regression — `pnpm exec vitest run plugins/github/`: covers warm-cache retention across account switches, stale persisted writes and auth-error purges, cold-start logout fencing, failed PR check pagination invalidation after account switch, cold-start PR detail pagination races against intervening repo refreshes, and request-order settlement of overlapping forced repo refreshes from a hydrated identity.
