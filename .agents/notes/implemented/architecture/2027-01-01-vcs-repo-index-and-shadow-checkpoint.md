# Agent Note: VCS repository indexing, CLI consolidation, and isolated shadow checkpoint storage

Status: implemented

English | [中文](2027-01-01-vcs-repo-index-and-shadow-checkpoint.zh.md)

## Problem

Running multiple Agent sessions across linked Git worktrees of the same project exposed three compounding infrastructure bottlenecks in Cherry Studio's official Git plugin (`plugins/vcs`):

1. **Multi-worktree CLI storms saturated disk I/O.** A single Agent turn plus Changes-panel refresh dispatched roughly 45–65 `git` subprocesses across `readRepo`, `getStatus`, `changesReader`, `diffScopes`, `readDiffSummary`, `agentContext`, and `turnSnapshots`. Hot queries scanned untracked files three times per refresh, used `staleTime: 0`, and ran with no per-repository concurrency limit across sibling worktrees sharing the same `commonDir`.
2. **Degraded Git object databases stalled every operation, pushing maintenance onto Agents.** Frequent worktree operations and fetches accumulated thousands of unindexed packfiles (observed in production at 16,542 `.pack` files with no `multi-pack-index`), turning every Git object lookup into an expensive scan across `.idx` files. Without repository-level index health management, Agents ended up diagnosing I/O stalls or risking unsafe maintenance commands (`git gc --prune=now`) on a shared `commonDir` while sibling worktrees were active.
3. **Per-turn snapshots cold-scanned the working tree and polluted the user's `.git/objects`.** Every turn boundary created a throwaway empty `GIT_INDEX_FILE`, ran `read-tree HEAD` + `add -A` + `write-tree` (even when the working tree was clean), and wrote dangling loose blobs and trees straight into `<commonDir>/objects`. Extending that mechanism to durable, rewindable **Turn Git Checkpoints** would multiply object-store bloat, collide with user GC, and further degrade disk latency.

Repository health, index acceleration, CLI scheduling, and checkpoint object storage are VCS infrastructure responsibilities owned by `plugins/vcs` per `commonDir` — never by coding Agents.

## Current behavior and evidence

Measured at baseline `origin/main` (`08d69bf46d5`) across `plugins/vcs/src/server/` before this 4-stage stack shipped:

| Hot path | Baseline CLI spawns | Shipped steady-state spawns |
| --- | --- | --- |
| `readRepo` ([repo.ts](../../../../plugins/vcs/src/server/repo.ts)) | 3 | 0 (pure-Node `.git` traversal with `git rev-parse` fallback) |
| `getStatus` ([vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts)) | 11–18 | 1 (`status --porcelain=v2 --branch --ahead-behind -z` + nanosecond-mtime `config --list --show-scope -z` cache) |
| `changes.overview` + `diffScopes.scopes` ([changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts), [diffScopes.ts](../../../../plugins/vcs/src/server/diffScopes.ts), [diff.ts](../../../../plugins/vcs/src/server/diff.ts)) | 22–32 | 0 when unchanged with active `CheckoutTracker`, or ≤ 3 on dirty refresh (0 `ls-files --others`; `target` reuses `working` when `mergeBase === headOid`) |
| `turnSnapshots` (`before` + `after`) ([turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts), [shadowCheckpointStore.ts](../../../../plugins/vcs/src/server/shadowCheckpointStore.ts)) | 19+ | 0–4 capture calls in default production mode (0–3 when worktree dirty signals are wired; ≤ 2 on clean `before`; 0 objects written to user `<commonDir>/objects`) |
| `listCheckoutRefs` ([refs.ts](../../../../plugins/vcs/src/server/refs.ts)) | 8 | 1 (`for-each-ref` with `%(HEAD)`, `%(worktreepath)`, `%(symref)` + cached fetch refspecs) |
| `agentContextProvider` ([agentContext.ts](../../../../plugins/vcs/src/server/agentContext.ts)) | 4–5 | 0 (pure-Node `resolveRepoFast` + `readHeadFast`) |
| Object-DB health probe ([repoMaintenance.ts](../../../../plugins/vcs/src/server/repoMaintenance.ts)) | None | 0 on healthy repos (pure-Node `fs` probe + idle non-destructive derived indexes) |

- **Overlapping decisions reconciled by this decision:**
  - [Git and GitHub plugins](../feature/2026-12-03-git-github-plugins.md) — partial replacement: replaces the throwaway-index, user-object-store per-turn snapshot mechanism and unthrottled per-checkout CLI reads with a per-`commonDir` `RepoEngine`, consolidated CLI queries, and an isolated `ShadowCheckpointStore`; preserves the `VcsProvider` contract, worktree safety and cleanup rules, disposable `ctx.cache` turn-summary metadata, and zero per-plugin SQLite tables.
  - [Install Git from the official catalog](2026-12-28-git-official-package.md) — still valid: `cherry.git` remains a server-only official package under `plugins/vcs/` using only `@cherrystudio/plugin-sdk/server` primitives (`ctx.paths`, `ctx.query`, `ctx.cache`, `ctx.storage`, `ctx.system`, `ctx.events`) with zero host `src/main/` VCS domain services.
  - [Separate shared queries from disposable key-value entries in the plugin SDK](2026-12-30-github-server-queries.md) — still valid: `ctx.query` remains the sole shared query owner per activation and `ctx.cache` remains disposable across Clear Cache; `RepoEngine` operates underneath `ctx.query` loaders to schedule CLI access, cache filesystem-fingerprinted Git metadata, and isolate checkpoint objects without duplicating query subscriptions or cache-epoch ownership.
  - [Diff review state persistence, layout alignment, filtering, reviewed tracking, and performance](../../proposed/architecture/2026-12-27-diff-review-state-layout-and-performance.md) — complementary: that proposed Spec owns renderer diff-panel state, layout, deferred history scopes, and single-file diff fast paths; this decision owns main-process `plugins/vcs` repository indexing, CLI consolidation, per-`commonDir` concurrency scheduling, object-DB maintenance, and shadow checkpoint storage. Both keep `DiffFileSummary.contentDigest` and `agentDiffSourcePoint` semantics aligned.

## Bounded context and domain model

This architecture organizes VCS server state around five explicit concepts scoped to two physical identities: the shared **Repository (`commonDir`)** and each **Checkout (`worktreeRoot`)**.

| Concept | Identity and lifetime | Responsibility |
| --- | --- | --- |
| `RepoEngine` | Canonical realpath of `<commonDir>` (`repoKey = sha256(normalizedCommonDir).slice(0, 16)`), owned per plugin activation and idle-evicted after 10 min | Single coordinator shared by every main checkout and linked worktree of one Git repository; holds `RepoScheduler`, `RepoMetaIndex`, and per-checkout `CheckoutTracker`s. |
| `RepoScheduler` | Per-`RepoEngine` queue + plugin-wide global I/O semaphore | Enforces bounded heavy-I/O read concurrency (per-repo ≤ 2, global ≤ 4), strict per-`commonDir` write serialization, single-flight deduplication, active-turn tracking, and priority tiers (`P0`–`P3`). |
| `RepoMetaIndex` | Per-`RepoEngine` + per-checkout nanosecond `(ino, size, mtimeNs, ctimeNs)` file fingerprints | Resolves `.git` topology in pure Node (`resolveRepoFast`), caches `git config --list --show-scope -z` (shared across worktrees without `config.worktree`), ref/merge-base projections, and target-branch resolutions. |
| `CheckoutTracker` & `CheckoutMetadataWatcher` | Canonical realpath of `<worktreeRoot>` + single-layer `.git` directory `fs.watch` | Tracks `dirtyGeneration` (`worktreeGen`, `gitMetaGen`), holds the latest `CheckoutStatusSnapshot` (including shared `untrackedPaths`), keeps inactive background worktrees idle, suppresses self-mutation watcher echoes, and bridges external `.git` changes to `ctx.query` invalidation. |
| `ShadowCheckpointStore` | `(repoKey, worktreeHash)` backed by `<ctx.paths.data>/checkpoints/<repoKey>.git` and `<ctx.paths.cache>/vcs/shadow-indexes/<repoKey>/<worktreeHash>.index` | Isolates all per-turn snapshots and anchored Turn Git Checkpoints in a plugin-private bare Git repository linked to `<commonDir>/objects` via `objects/info/alternates`, using a warm persistent shadow index per worktree. |

```mermaid
flowchart TD
  subgraph Consumers["plugins/vcs Server Consumers"]
    Provider["VcsProvider / ChangesReader / DiffScopes"]
    Refs["GitRefReader"]
    AgentCtx["AgentContextProvider"]
    Turns["TurnSnapshot / Checkpoint Manager"]
  end

  subgraph Engine["RepoEngineRegistry (singleton per canonical commonDir)"]
    Scheduler["RepoScheduler\n(bounded read semaphore + serialized writes + priority)"]
    Meta["RepoMetaIndex\n(Node .git discovery + mtime config/ref cache + porcelain v2)"]
    Tracker["CheckoutTracker (per worktreeRoot)\n(dirtyGeneration + shared CheckoutStatusSnapshot)"]
    Maint["RepoHealthAndMaintenance\n(Node fs probe + MIDX / commit-graph / gated incremental-repack)"]
    Shadow["ShadowCheckpointStore\n(private bare repo + alternates + persistent shadow index)"]
  end

  subgraph Storage["Storage Boundaries"]
    UserGit["User <commonDir>/.git\n(read-only queries + non-destructive derived indexes)"]
    CacheDir["ctx.paths.cache/vcs/\n(persistent shadow indexes; Clear Cache rebuilds)"]
    DataDir["ctx.paths.data/checkpoints/\n(shadow bare repos; Clear Data / Uninstall purges)"]
  end

  Provider & Refs & AgentCtx --> Scheduler
  Provider & Refs & AgentCtx --> Meta
  Provider --> Tracker
  Turns --> Shadow
  Turns --> Tracker
  Scheduler --> UserGit
  Maint --> Scheduler
  Shadow --> CacheDir
  Shadow --> DataDir
  Shadow -. "objects/info/alternates (read-only)" .-> UserGit
```

## Ownership and boundaries

| Owner | Writes | Consumers | Boundary |
| --- | --- | --- | --- |
| `plugins/vcs` ([repoEngine.ts](../../../../plugins/vcs/src/server/repoEngine.ts)) | In-memory queues, semaphores, metadata caches, and cancellation scopes | All `plugins/vcs` server modules | Lives strictly inside `plugins/vcs/src/server/`; zero host `src/main/` VCS services or new IPC channels. |
| `plugins/vcs` ([checkoutWatcher.ts](../../../../plugins/vcs/src/server/checkoutWatcher.ts), [changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts)) | Single-layer `.git` `fs.watch` handles, debounce timers, mutation echo suppression, and `dirtyGeneration` state | `vcsProvider`, `changesReader`, `diffScopes`, `gitRefReader`, `agentContext`, `turnSnapshots` | Feeds existing `ctx.query` loaders and invalidates only idle queries to avoid cancelling in-flight loads. |
| `plugins/vcs` ([repoMaintenance.ts](../../../../plugins/vcs/src/server/repoMaintenance.ts), [worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts)) | Derived index files inside `<commonDir>/objects` (`multi-pack-index`, `commit-graph`), policy-gated `incremental-repack` / `pack-refs`, and managed worktree index flags | Git CLI operations across all worktrees of the repo | Never runs `git gc --prune=now` on user repos; never writes `~/.gitconfig`; never enables `core.fsmonitor` daemons. |
| `plugins/vcs` ([shadowCheckpointStore.ts](../../../../plugins/vcs/src/server/shadowCheckpointStore.ts), [turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts)) | Private bare repo under `ctx.paths.data/checkpoints/<repoKey>.git` and warm shadow indexes under `ctx.paths.cache/vcs/shadow-indexes/` | `turnSnapshots`, Turn Git Checkpoint primitives, `diff.ts` (`turn` scope) | Never writes blobs, trees, commits, or refs into user `<commonDir>/objects` or `<commonDir>/refs`; keeps `ctx.paths.userAssets` worktrees untouched during cache/data clears. |
| Host (`@cherrystudio/plugin-sdk/server`, [DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts)) | Plugin activation lifetime, `ctx.paths.{cache,data,userAssets}`, `ctx.query`, `ctx.cache` | `plugins/vcs` server activation | Host remains domain-agnostic; `plugins/vcs` ships cleanly within its existing `SDK ^1.1.0` compatibility floor (`hostAccess: model.generate`). |
| Coding Agents (Pi, Claude Code, Codex, ACP) | Code edits and intentional user Git operations | User worktree | Never responsible for repository packfile hygiene, `multi-pack-index`, `commit-graph`, or shadow checkpoint storage. |

## Invariants

1. **Zero checkpoint pollution of user Git repositories.** Per-turn snapshots and Turn Git Checkpoints write their blobs, trees, commits, and refs exclusively into `<ctx.paths.data>/checkpoints/<repoKey>.git`. User `<commonDir>/objects`, `<commonDir>/refs`, user index, and user reflogs remain byte-unchanged by snapshot or checkpoint capture.
2. **Non-destructive user repository maintenance only.** `RepoHealthAndMaintenance` never executes object-pruning commands (`git gc --prune=now` or `git prune`) against a user repository, never mutates global `~/.gitconfig`, and only executes maintenance when `RepoScheduler` confirms zero active mutations or running turns on that `commonDir`.
3. **Bounded I/O concurrency per `commonDir` and globally.** No burst of UI refreshes, focus events, or parallel worktree turns exceeds the heavy-I/O concurrency caps (default ≤ 2 per `commonDir`, ≤ 4 globally); inactive background worktrees do not run speculative background scans.
4. **Single source of truth per checkout generation.** Within one `CheckoutStatusSnapshot`, `getStatus`, `diffScopes.scopes`, and `readDiffSummary` share the same parsed status and `untrackedPaths` list rather than re-running `git status` or `git ls-files --others`, and `target` diff reuses `working` diff when `mergeBase === headOid`.
5. **Safe fallback for pure-Node metadata reads.** `resolveRepoFast` and `readHeadFast` verify filesystem structure strictly and fall back to `git rev-parse` / `git symbolic-ref` on unusual layouts (bare repos, symlinked `.git`, corrupted `gitdir:` pointers, reftable backends, or virtual/mock paths).
6. **Cache vs. durable storage separation.** Persistent shadow indexes live in `ctx.paths.cache` (with safe fallback to `ctx.paths.data/cache` when a test fixture omits `ctx.paths.cache`) and rebuild transparently after `Clear Cache`. Shadow bare repositories live in `ctx.paths.data`, survive `Clear Cache`, are purged by `Clear Data` / `Uninstall`, and never delete or modify user worktrees under `ctx.paths.userAssets`.
7. **Deterministic teardown on deactivation.** Disabling, reloading, or unloading `cherry.git` aborts all queued `RepoScheduler` tasks, closes all `.git` `fs.watch` handles, clears maintenance and debounce timers, and releases `RepoEngineRegistry` entries without leaking file descriptors or firing post-dispose invalidations.

## Lifecycle, failure, and recovery

```mermaid
flowchart TD
  Trigger["Turn / UI Read / Mutation / External FS Event"] --> Resolve["resolveRepoFast (Node) -> RepoEngine"]
  Resolve --> Mode{Operation kind?}

  Mode -->|Metadata / Status / Diff| CheckGen{dirtyGeneration unchanged?}
  CheckGen -->|Yes| Hit["Return cached snapshot (0 git spawns)"]
  CheckGen -->|No| QueueRead["Enqueue in RepoScheduler (P0/P1, single-flight)"]
  QueueRead --> RunV2["porcelain=v2 + mtime config cache"]
  RunV2 --> Share["Publish CheckoutStatusSnapshot to query + diff"]

  Mode -->|Turn Snapshot / Checkpoint| FastPath{Clean tree or unchanged worktreeGen?}
  FastPath -->|Unchanged from prev after| Reuse["Reuse prev afterTreeOid (0 git spawns)"]
  FastPath -->|Clean checkout| HeadTree["Resolve HEAD^{tree} (0-1 git spawn)"]
  FastPath -->|Dirty checkout| WarmIdx["Update persistent shadow index -> write-tree in shadow bare repo"]
  WarmIdx -->|Index corrupt or missing| RebuildIdx["Re-seed shadow index from HEAD and retry once"]
  WarmIdx -->|Oversized untracked file| SkipBig["Exclude >5 MiB untracked artifact; record reason"]
  WarmIdx -->|Timeout / quota| Incomplete["Record incomplete snapshot; never block turn"]

  Mode -->|Idle Health Check| Probe["Node fs.readdir/stat on commonDir/objects/pack"]
  Probe -->|Healthy| Noop["Do nothing (0 git spawns)"]
  Probe -->|Degraded & repo idle| Maintain["P3: multi-pack-index write / commit-graph / gated incremental-repack"]
  Maintain -->|Lock error or new turn starts| Defer["Abort / defer to next idle window"]
```

- **Corrupted or evicted shadow index (`Clear Cache`):** If `<ctx.paths.cache>/vcs/shadow-indexes/...` is missing or rejected by Git, `ShadowCheckpointStore` deletes the broken index file, re-initializes it once from `HEAD` (or the object-format-appropriate empty tree on unborn HEAD), and completes capture without failing the Agent turn.
- **Path-bound shadow identity, `alternates` repair, and externally pruned objects:** Because `repoKey` is derived from the canonical `commonDir` path, shadow stores are path-bound; moving a repository opens a fresh shadow store rather than remapping checkpoints across paths. Within an existing store, `ensureShadowRepo` repairs missing or stale `<shadowRepo>/objects/info/alternates` entries automatically. If user-initiated `git gc` prunes objects referenced via `alternates`, `restoreCheckpoint` verifies object reachability before touching the worktree and fails closed with `NOT_FOUND`.
- **Safe checkpoint restore:** `restoreCheckpoint` verifies conflict-free status (unless `allowOverwriteConflicts` is passed), detects all target tree paths currently on disk (including `.gitignore`d or oversized files), captures an uncapped pre-restore safety checkpoint via `forceIncludePaths` so every colliding path is recoverable, and restores tracked/untracked state via `git --git-dir=<shadowRepo> --work-tree=<worktreeRoot> read-tree --reset -u <targetTree>` over a throwaway restore index, leaving non-colliding `.gitignore`d files, user `HEAD`, branch refs, user `.git/index`, and reflogs untouched.
- **Maintenance contention or unsupported Git version:** `RepoHealthAndMaintenance` returns `healthy` before fetching Git capabilities (0 `git --version` spawns on cold healthy repos), gates `multi-pack-index` on Git ≥ 2.20, `--task=incremental-repack` on Git ≥ 2.30, `--task=pack-refs` on Git ≥ 2.31 (with `pack-refs --all` fallback on 2.30), and `repack --geometric --write-midx` on Git ≥ 2.34, skipping unsupported Level 2 repacking with explicit capability reporting while retaining Level 1 derived-index operations. Busy probes preserve a pending report for immediate retry at the next idle window without consuming the 1-hour probe allowance; lock errors enter a 30-minute per-repo cooldown backoff.
- **`fs.watch` unavailable or `EMFILE`:** `CheckoutMetadataWatcher` marks itself degraded, closes failed handles, applies a bounded retry backoff (default 30 s) to avoid repeated `fs.watch` retry storms, and falls back to `HEAD`/`index` mtime validation on read without crashing activation.

## Falsifiable assumptions and revisit conditions

- **Git CLI consolidation plus `RepoEngine` removes the need for a native `libgit2` / `gitoxide` addon.** Revisit if steady-state `getStatus` or warm-index `write-tree` exceeds 150 ms p95 on repositories with 100k+ tracked files (e.g. on Windows), at which point an optional N-API backend behind `RepoMetaIndex` can be evaluated.
- **Single-layer `.git` metadata watches plus explicit worktree dirty signals avoid a second recursive worktree watcher.** When the host later wires a read-only workspace file-change subscription from [DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts), calling `tracker.setWatchingWorktree(true)` + `tracker.bumpWorktree()` activates zero-spawn steady-state caching automatically with no VCS redesign.
- **`objects/info/alternates` safely shares objects across Windows, macOS, and Linux.** Revisit if Windows long paths, UNC shares, or non-ASCII paths cause Git to reject `alternates` entries; fallback is explicit relative/quoted formatting or an isolated self-contained shadow object store.
- **Reftable repositories (Git 2.45+ experimental `extensions.refStorage=reftable`) remain detected via `reftable/` directory probing** and automatically fall back to CLI `symbolic-ref` / `for-each-ref`.

## Alternatives considered

1. **Let coding Agents detect and run `git gc` / `git repack` when commands slow down.** Rejected: wastes model context and latency, breaks separation of concerns, and risks corrupting or prematurely pruning loose objects needed by concurrent worktrees or active turns.
2. **Enable `core.fsmonitor=true` automatically on every worktree.** Rejected as a default: Git's built-in `fsmonitor--daemon` spawns one resident daemon process per worktree, multiplying memory and FD overhead across 10–20 concurrent worktrees. Prefer worktree-local `index.version=4` + `untrackedCache` plus single-layer metadata watching.
3. **Store Turn Git Checkpoints as refs (`refs/cherry/checkpoints/*`) inside the user's `.git` directory.** Rejected: mixes ephemeral AI rollback history with user repository storage, prevents normal `git gc` from reclaiming checkpoint objects, leaks internal refs into naive `git for-each-ref` / IDE tools, and inflates user `.git/objects/pack`.
4. **Embed a native Git library (`nodegit` / `libgit2` / Rust N-API) immediately.** Rejected: adds cross-platform native binary distribution complexity to a server-only official plugin package ([official Git package](2026-12-28-git-official-package.md)), whereas consolidating redundant CLI spawns plus shadow-index reuse and MIDX maintenance solves ~90% of process-spawn overhead in pure TypeScript.
5. **Force `extensions.worktreeConfig=true` in `<commonDir>/config` during managed worktree provisioning.** Rejected: bumps `core.repositoryformatversion` from `0` to `1`, which can break older third-party Git tools. Applying `git update-index --index-version 4 --untracked-cache` writes directly into the managed worktree's private index file, and `--worktree` config is written only when `extensions.worktreeConfig` is already enabled.

## Decision

Implemented across four stacked PRs inside `plugins/vcs/src/server/` with zero host `src/main/` VCS services and zero SDK breaking changes:

1. **Stage 1 (`RepoEngine`, `RepoScheduler`, `RepoMetaIndex`, and CLI Consolidation — PR #31568):**
   - Added [repoEngine.ts](../../../../plugins/vcs/src/server/repoEngine.ts) (`GlobalReadSemaphore`, `RepoScheduler`, `RepoMetaIndex`, `CheckoutTracker`, `RepoEngine`, `RepoEngineRegistry`), pure-Node `resolveRepoFast` and `readHeadFast` in [repo.ts](../../../../plugins/vcs/src/server/repo.ts), and `parsePorcelainV2Status` / `readPorcelainV2Status` in [status.ts](../../../../plugins/vcs/src/server/status.ts).
   - Consolidated `getStatus` to 1 `porcelain=v2` call + nanosecond-mtime `git config --list --show-scope -z` cache (shared across worktrees without `config.worktree`); wired shared `CheckoutStatusSnapshot` across [vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts), [changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts), [diffScopes.ts](../../../../plugins/vcs/src/server/diffScopes.ts), and [diff.ts](../../../../plugins/vcs/src/server/diff.ts) (0 duplicate `ls-files --others` scans, `target` reuses `working` when `mergeBase === headOid`); consolidated `listCheckoutRefs` in [refs.ts](../../../../plugins/vcs/src/server/refs.ts) to 1 `for-each-ref` call with `%(worktreepath)` (Git ≥ 2.23, exit-129 fallback); and served [agentContext.ts](../../../../plugins/vcs/src/server/agentContext.ts) with 0 steady-state Git spawns.
2. **Stage 2 (`RepoHealthAndMaintenance` and Managed Worktree Indexes — PR #31572):**
   - Added [repoMaintenance.ts](../../../../plugins/vcs/src/server/repoMaintenance.ts) (`probeRepoHealth`, `RepoHealthAndMaintenance`, `configureManagedWorktreeIndex`) and `git.autoIndexMaintenance` (default `'derived-indexes'`) in [settings.ts](../../../../plugins/vcs/src/server/settings.ts).
   - Runs pure-Node health inspection (0 spawns on healthy repos), executes non-destructive `commit-graph write --reachable --changed-paths` and `multi-pack-index write` on idle degraded repos, gates `incremental-repack` / `pack-refs` behind policy and active-turn checks, backs off 30 min on lock errors, and configures `index.version=4` + `untrackedCache` inside managed worktrees provisioned by [worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts).
3. **Stage 3 (`ShadowCheckpointStore` and Incremental Turn Snapshots — PR #31573):**
   - Added [shadowCheckpointStore.ts](../../../../plugins/vcs/src/server/shadowCheckpointStore.ts) storing all snapshot/checkpoint objects in `<ctx.paths.data>/checkpoints/<repoKey>.git` with `objects/info/alternates` → `<commonDir>/objects` and warm persistent shadow indexes in `<ctx.paths.cache>/vcs/shadow-indexes/`, plus `createCheckpoint`, `listCheckpoints`, `restoreCheckpoint`, and `pruneCheckpoints`.
   - Updated [turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts), [vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts), [diff.ts](../../../../plugins/vcs/src/server/diff.ts), [settings.ts](../../../../plugins/vcs/src/server/settings.ts), and [index.ts](../../../../plugins/vcs/src/server/index.ts) to eliminate `detectRepository()` remote enumeration, short-circuit clean checkouts to `HEAD^{tree}`, reuse prior `afterTreeOid` when `worktreeGen` is unchanged, exclude oversized untracked files above `turnSnapshot.maxUntrackedFileBytes` (default 5 MiB), and diff `turn` scopes via `--git-dir=<shadowRepoDir>`.
4. **Stage 4 (`CheckoutMetadataWatcher` and `dirtyGeneration` Freshness — final stack PR):**
   - Added [checkoutWatcher.ts](../../../../plugins/vcs/src/server/checkoutWatcher.ts) with single-layer non-recursive `.git` metadata watching, debounced invalidation, active-mutation echo suppression (`beginMutation`), `EMFILE` degradation, and clean teardown.
   - Updated [changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts), [repoEngine.ts](../../../../plugins/vcs/src/server/repoEngine.ts), and [index.ts](../../../../plugins/vcs/src/server/index.ts) so unchanged `changes.overview` and `scopes` reads complete with 0 Git spawns when `dirtyGeneration` tracking is active while external commits/checkouts/mutations refresh promptly and never cancel in-flight queries.

## Compatibility and migration

- **Zero breaking changes to `VcsProvider`, `VersionControlContract`, or host IPC:** All 4 stages live strictly inside `plugins/vcs/src/server/` preserving the existing `SDK ^1.1.0` contract (`plugins/vcs/plugin.json`).
- **Pre-migration `TurnVcsSnapshot` continuity:** Existing persisted entries in `ctx.cache` (`turn-snapshots:workspace.*`) referencing tree OIDs written into user `<commonDir>/objects` remain readable through `objects/info/alternates` in the shadow bare repository.
- **Settings defaults:** `git.autoIndexMaintenance` (`'derived-indexes'`, exposed in [surfaces.ts](../../../../plugins/vcs/src/server/surfaces.ts) across all plugin locales) and `turnSnapshot.maxUntrackedFileBytes` (`5 MiB`) extend the existing `settings.<key>` KV map in [settings.ts](../../../../plugins/vcs/src/server/settings.ts) with zero SQLite migrations.

## Consequences

- Steady-state Git CLI spawns dropped by ~90% across `getStatus` (11–18 → 1), `changes.overview` (22–32 → 0 when watched & unchanged, or ≤ 3 on dirty refresh), `listCheckoutRefs` (8 → 1), `agentContextProvider` (4–5 → 0), and per-turn snapshot capture (19+ → 0–4 default / 0–3 with worktree dirty signals).
- Per-turn snapshots and future Turn Git Checkpoints write zero loose objects, packs, or refs into user repositories, while degraded multi-pack repositories automatically receive non-destructive `multi-pack-index` and `commit-graph` acceleration when idle without Agent involvement.
- Shadow bare repositories isolate checkpoint and turn objects inside `ctx.paths.data/checkpoints/` (with per-file 5 MiB untracked caps, `refs/cherry/turns/*` GC anchoring released on 50-turn eviction, throttled idle `gcShadowRepo` triggered on turn eviction, and an explicit `pruneCheckpoints` API).
- Single-layer `.git` metadata watches keep FD overhead minimal, isolate invalidation strictly per `commonDir` (never evicting unrelated repositories), release handles on idle engine eviction, and emit scoped change events for both main and linked checkouts; full zero-spawn steady-state caching on working-tree edits outside Cherry activates automatically once a worktree file-change signal calls `tracker.setWatchingWorktree(true)` + `tracker.bumpWorktree()`.

## Verification

- AC1 — `plugins/vcs/src/server/__tests__/repoEngine.test.ts`: verifies per-`commonDir` read cap ≤ 2, global read cap ≤ 4, `P0`–`P3` priority preemption, single-flight deduplication and last-waiter cancellation, strict per-repo write serialization (including `branch.switch` and `worktreeProvisioner`), and idle background worktrees.
- AC2 — `plugins/vcs/src/server/__tests__/repoEngine.test.ts` and `plugins/vcs/src/server/__tests__/refs.test.ts`: verify pure-Node `resolveRepoFast` across standard repos, linked worktrees, nested repo initialization revalidation, and paths with spaces/newlines (0 Git spawns), CLI fallback on symlinked `.git`, and 0-spawn `agentContextProvider` branch/detached-HEAD reads.
- AC3 — `plugins/vcs/src/server/__tests__/repoEngine.test.ts` and `plugins/vcs/src/server/__tests__/vcsProvider.test.ts` (54/54 tests): verify 1-call steady-state `getStatus` (`porcelain=v2 --untracked-files=all`), nanosecond-mtime `git config --list --show-scope -z` caching with isolated `config.worktree` handling, first-URL remote selection, deleted-upstream Publish preservation, and full parity across unborn, detached, conflicted, renamed, tag-shadowed, and linked-worktree states.
- AC4 — `plugins/vcs/src/server/__tests__/repoEngine.test.ts`, `plugins/vcs/src/server/__tests__/refs.test.ts` (40/40 tests), and `plugins/vcs/src/server/__tests__/gitRefReader.test.ts` (7/7 tests): verify shared `CheckoutStatusSnapshot` with complete file-level untracked paths, 0 `ls-files --others` scans, cancellation-safe `merge-base` caching, `target` reusing `working` when `mergeBase === headOid`, ≤ 3 steady-state `changes.overview` calls, and 1-call `listCheckoutRefs` with exit-129 fallback.
- AC5 — `plugins/vcs/src/server/__tests__/repoMaintenance.test.ts` (7/7 tests): verifies 0-spawn pure-Node health probing on healthy repos, non-destructive `multi-pack-index` and `commit-graph` generation with dangling loose-object preservation, active-turn deferral with immediate idle retry under 1-hour throttle, 30-min lock-failure cooldown, legacy-Git capability gating, UI settings schema exposure, and zero `gc`/`prune`/`--global` invocations.
- AC6 — `plugins/vcs/src/server/__tests__/shadowCheckpointStore.test.ts` (4/4 tests): verifies shadow bare repo under `checkpointsRoot` (both SHA-1 and SHA-256 repos) with `objects/info/alternates` → `<commonDir>/objects`, warm shadow index under `shadowIndexRoot`, zero new objects/packs/refs in user `<commonDir>`, and transparent recovery after `Clear Cache` deletion or index corruption.
- AC7 — `plugins/vcs/src/server/__tests__/shadowCheckpointStore.test.ts` and `plugins/vcs/src/server/__tests__/turnSnapshots.test.ts` (13/13 tests): verify removal of `detectRepository()` remote scans, clean-checkout `HEAD^{tree}` short-circuit, mode-and-cap-aware fingerprint reuse, `skippedOversizedPaths` propagation (marking oversized-only turns incomplete), tracked-edit/rename/`AD`/re-ignored warm-index reconciliation, and 0–4 default (0–3 watched) capture calls with identical diffs on fully captured inputs.
- AC8 — `plugins/vcs/src/server/__tests__/shadowCheckpointStore.test.ts`: verifies anchored `createCheckpoint`, `restoreCheckpoint` with uncapped safety backup for colliding ignored/oversized paths and full safety-checkpoint recovery, `refs/cherry/turns/*` GC protection across `pruneCheckpoints`, in-store `alternates` repair, fail-closed `NOT_FOUND` on missing checkpoints, and shadow-only GC.
- AC9 — `plugins/vcs/src/server/__tests__/checkoutWatcher.test.ts` (3/3 tests) and `plugins/vcs/src/server/__tests__/refs.test.ts` (40/40 tests): verify 0-spawn unchanged `changes.overview` and `scopes` reads when both metadata and worktree signals are active, multi-repo invalidation isolation, native change events for both main and linked checkouts, idle-engine watcher cleanup, bounded `EMFILE` retry backoff and recovery, and clean queue/watcher/timer teardown on `dispose()`.
- AC10 — `plugins/vcs/src/server/__tests__/repoMaintenance.test.ts` and `plugins/vcs/src/server/__tests__/moduleBoundaries.test.ts` plus `pnpm typecheck:node` and `pnpm --filter @cherrystudio/plugin-vcs run build`: verify managed worktree `index.version=4` + `untrackedCache` without `core.fsmonitor` or main-checkout mutation, `--worktree` config only when `extensions.worktreeConfig=true`, clean standalone bundle build, and non-destructive lifecycle teardown.
