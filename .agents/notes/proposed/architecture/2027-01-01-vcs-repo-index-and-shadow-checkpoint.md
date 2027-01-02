# Agent Note: VCS repository indexing, CLI consolidation, and isolated shadow checkpoint storage

Status: proposed

English | [中文](2027-01-01-vcs-repo-index-and-shadow-checkpoint.zh.md)

## Problem

Running multiple Agent sessions across linked Git worktrees of the same project currently exposes three compounding infrastructure bottlenecks in Cherry Studio's official Git plugin (`plugins/vcs`):

1. **Multi-worktree CLI storms saturate disk I/O.** A single Agent turn plus Changes-panel refresh dispatches roughly 45–65 `git` subprocesses across `readRepo`, `getStatus`, `changesReader`, `diffScopes`, `readDiffSummary`, `agentContext`, and `turnSnapshots`. Several hot queries scan untracked files three times per refresh, use `staleTime: 0`, and run with no per-repository concurrency limit across sibling worktrees sharing the same `commonDir`.
2. **Degraded Git object databases stall every operation, pushing maintenance onto Agents.** Frequent worktree operations and fetches accumulate thousands of unindexed packfiles (observed in production at 16,542 `.pack` files with no `multi-pack-index`), turning every Git object lookup into an expensive scan across `.idx` files. Because Cherry Studio lacks repository-level index health management, Agents end up diagnosing I/O stalls or risking unsafe maintenance commands (`git gc --prune=now`) on a shared `commonDir` while sibling worktrees are active.
3. **Per-turn snapshots cold-scan the working tree and pollute the user's `.git/objects`.** Every turn boundary currently creates a throwaway empty `GIT_INDEX_FILE`, runs `read-tree HEAD` + `add -A` + `write-tree` (even when the working tree is clean), and writes dangling loose blobs and trees straight into `<commonDir>/objects`. Extending this mechanism to durable, rewindable **Turn Git Checkpoints** would multiply object-store bloat, collide with user GC, and further degrade disk latency.

Repository health, index acceleration, CLI scheduling, and checkpoint object storage are VCS infrastructure responsibilities owned by `plugins/vcs` per `commonDir` — never by coding Agents.

## Current behavior and evidence

Inspected against `origin/main` (`08d69bf46d5`) across `plugins/vcs/src/server/`:

| Hot path | Current CLI spawns | Verified bottleneck in source |
| --- | --- | --- |
| `readRepo` ([repo.ts](../../../../plugins/vcs/src/server/repo.ts)) | 3 | Spawns three separate `git rev-parse` calls (`--show-toplevel`, `--git-dir`, `--git-common-dir`). Cached only for 2s inside [vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts), and unshared with [refs.ts](../../../../plugins/vcs/src/server/refs.ts), [agentContext.ts](../../../../plugins/vcs/src/server/agentContext.ts), and [worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts). |
| `getStatus` ([vcsProvider.ts](../../../../plugins/vcs/src/server/vcsProvider.ts)) | 11–18 | Combines `readRepo` (3), `symbolic-ref HEAD` (1), `status --porcelain=v1 -z --untracked-files=all` (1, [status.ts](../../../../plugins/vcs/src/server/status.ts)), `readTracking` (2), `rev-parse HEAD` (1), `readPushConfig` (5 `git config --get` calls plus 3–5 fallback `resolveDefaultBranchName` calls), and `readBranchFetchSource` (2 `git config --local --get` calls in [worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts)). |
| `changes.overview` + `diffScopes.scopes` ([changesReader.ts](../../../../plugins/vcs/src/server/changesReader.ts), [diffScopes.ts](../../../../plugins/vcs/src/server/diffScopes.ts), [diff.ts](../../../../plugins/vcs/src/server/diff.ts)) | 22–32 | `changesReader` sets `staleTime: 0`; `diffScopes.scopes` calls `provider.getStatus` directly; untracked files are scanned **three times** in one refresh (`git status`, `working` `ls-files --others`, and `target` `ls-files --others`); `working` and `target` both diff the working tree even when `mergeBase === headOid`; `resolveTargetBranch` re-runs ref/remote checks on every load. |
| `turnSnapshots` (`before` + `after`) ([turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts), [snapshot.ts](../../../../plugins/vcs/src/server/snapshot.ts)) | 19+ | `onTurnBefore` calls `detectRepository` solely for `repo.root`, triggering `listRemotes` (`git remote` + `remote get-url` + `config --local --get` per remote, 6+ wasted calls). Each `captureTreeSnapshot` spawns 6 calls (`status`, `rev-parse --verify HEAD`, `read-tree HEAD`, `add -A`, `write-tree`, unused `rev-parse HEAD`), cold-scans with a brand-new empty index even when `changedPaths === 0`, and writes loose objects into `<commonDir>/objects`. |
| `listCheckoutRefs` ([refs.ts](../../../../plugins/vcs/src/server/refs.ts)) | 8 | Runs `readRepo` (3), `pickerBranchName` (1), `for-each-ref` (1), `worktree list` (1), `symbolic-ref origin/HEAD` (1), and `config --get-regexp remote.*.fetch` (1). |
| `agentContextProvider` ([agentContext.ts](../../../../plugins/vcs/src/server/agentContext.ts)) | 4–5 | Re-runs `readRepo` (3) and `symbolic-ref HEAD` (1) (plus optional `rev-parse --short HEAD`) before every turn. |
| Global `GIT_OPTIONAL_LOCKS=0` ([git.ts](../../../../plugins/vcs/src/server/git.ts)) | N/A | Applied to every command in `sanitizeGitEnv`; prevents `.git/index.lock` contention but also prevents read queries from refreshing stale stat caches, while no `RepoHealthAndMaintenance` or `commonDir` concurrency limiter exists. |

- **Overlapping decisions reconciled by this Spec:**
  - [Git and GitHub plugins](../../implemented/feature/2026-12-03-git-github-plugins.md) — partial replacement: replaces the throwaway-index, user-object-store per-turn snapshot mechanism and unthrottled per-checkout CLI reads with a per-`commonDir` `RepoEngine`, consolidated CLI queries, and an isolated `ShadowCheckpointStore`; preserves the `VcsProvider` contract, worktree safety and cleanup rules, disposable `ctx.cache` turn-summary metadata, and zero per-plugin SQLite tables.
  - [Install Git from the official catalog](../../implemented/architecture/2026-12-28-git-official-package.md) — still valid: `cherry.git` remains a server-only official package under `plugins/vcs/` using only `@cherrystudio/plugin-sdk/server` primitives (`ctx.paths`, `ctx.query`, `ctx.cache`, `ctx.storage`, `ctx.system`, `ctx.events`) with zero host `src/main/` VCS domain services.
  - [Separate shared queries from disposable key-value entries in the plugin SDK](../../implemented/architecture/2026-12-30-github-server-queries.md) — still valid: `ctx.query` remains the sole shared query owner per activation and `ctx.cache` remains disposable across Clear Cache; `RepoEngine` operates underneath `ctx.query` loaders to schedule CLI access, cache filesystem-fingerprinted Git metadata, and isolate checkpoint objects without duplicating query subscriptions or cache-epoch ownership.
  - [Diff review state persistence, layout alignment, filtering, reviewed tracking, and performance](2026-12-27-diff-review-state-layout-and-performance.md) — complementary: that proposed Spec owns renderer diff-panel state, layout, deferred history scopes, and single-file diff fast paths; this Spec owns main-process `plugins/vcs` repository indexing, CLI consolidation, per-`commonDir` concurrency scheduling, object-DB maintenance, and shadow checkpoint storage. Both keep `DiffFileSummary.contentDigest` and `agentDiffSourcePoint` semantics aligned.

## Bounded context and domain model

This architecture introduces five explicit concepts scoped cleanly to two physical identities: the shared **Repository (`commonDir`)** and each **Checkout (`worktreeRoot`)**.

| Concept | Identity and lifetime | Responsibility |
| --- | --- | --- |
| `RepoEngine` | Canonical realpath of `<commonDir>` (`repoKey = sha256(normalizedCommonDir).slice(0, 16)`), owned per plugin activation and idle-evicted after 10 min | Single coordinator shared by every main checkout and linked worktree of one Git repository; holds `RepoScheduler`, `RepoMetaIndex`, `RepoHealthAndMaintenance`, and `ShadowCheckpointStore`. |
| `RepoScheduler` | Per-`RepoEngine` queue + plugin-wide global I/O semaphore | Enforces bounded heavy-I/O read concurrency (per-repo ≤ 2, global ≤ 4), strict per-`commonDir` write serialization, single-flight deduplication, and priority tiers (`P0` active user/turn-before > `P1` visible UI > `P2` async turn-after > `P3` background preload/maintenance). |
| `RepoMetaIndex` | Per-`RepoEngine` + per-checkout `(mtimeMs, size)` file fingerprints | Resolves `.git` topology in pure Node (`resolveRepoFast`), caches `git config --list -z` and ref/merge-base projections keyed by metadata file fingerprints, and parses unified `git status --porcelain=v2 --branch --ahead-behind -z` snapshots. |
| `CheckoutTracker` | Canonical realpath of `<worktreeRoot>` inside a `RepoEngine` | Tracks `dirtyGeneration` (`worktreeGen`, `gitMetaGen`), holds the latest `CheckoutStatusSnapshot` (including shared `untrackedPaths`), keeps inactive background worktrees idle, and bridges `.git` metadata watchers to `ctx.query` invalidation. |
| `ShadowCheckpointStore` | `(repoKey, worktreeHash)` backed by `<ctx.paths.data>/checkpoints/<repoKey>.git` and `<ctx.paths.cache>/vcs/shadow-indexes/<repoKey>/<worktreeHash>.index` | Isolates all per-turn snapshots and future rewindable Turn Git Checkpoints in a plugin-private bare Git repository linked to `<commonDir>/objects` via `objects/info/alternates`, using a warm persistent shadow index per worktree. |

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
| `plugins/vcs` (`RepoEngineRegistry`, `RepoScheduler`) | In-memory queues, semaphores, and cancellation scopes | All `plugins/vcs` server modules | Lives strictly inside `plugins/vcs/src/server/`; zero host `src/main/` VCS services or new IPC channels. |
| `plugins/vcs` (`RepoMetaIndex`, `CheckoutTracker`) | In-memory metadata caches, `dirtyGeneration`, single-layer `.git` directory `fs.watch` handles | `vcsProvider`, `changesReader`, `diffScopes`, `gitRefReader`, `agentContext`, `turnSnapshots` | Feeds existing `ctx.query` loaders and invalidation hooks; never exposes internal cache handles across RPC or to `plugins/github`. |
| `plugins/vcs` (`RepoHealthAndMaintenance`) | Derived index files inside `<commonDir>/objects` (`multi-pack-index`, `commit-graph`) and explicitly gated `incremental-repack` / `pack-refs` | Git CLI operations across all worktrees of the repo | Never runs `git gc --prune=now` on user repos; never writes `~/.gitconfig`; respects user settings and active-turn idle checks. |
| `plugins/vcs` (`ShadowCheckpointStore`) | Private bare repo under `ctx.paths.data/checkpoints/<repoKey>.git` and warm shadow indexes under `ctx.paths.cache/vcs/shadow-indexes/` | `turnSnapshots`, future Turn Git Checkpoint rewind API, `diff.ts` (`turn` scope) | Never writes blobs, trees, commits, or refs into user `<commonDir>/objects` or `<commonDir>/refs`; keeps `ctx.paths.userAssets` worktrees untouched during cache/data clears. |
| Host (`@cherrystudio/plugin-sdk/server`, [DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts)) | Plugin activation lifetime, `ctx.paths.{cache,data,userAssets}`, `ctx.query`, `ctx.cache`, optional future workspace file-change subscription | `plugins/vcs` server activation | Host remains domain-agnostic; `plugins/vcs` ships as an official package preserving the existing SDK `^1.1.0` compatibility floor (`hostAccess: model.generate`). |
| Coding Agents (Pi, Claude Code, Codex, ACP) | Code edits and intentional user Git operations | User worktree | Never responsible for repository packfile hygiene, `multi-pack-index`, `commit-graph`, or shadow checkpoint storage. |

## Invariants

1. **Zero checkpoint pollution of user Git repositories.** Per-turn snapshots and Turn Git Checkpoints MUST write their blobs, trees, commits, and refs exclusively into `<ctx.paths.data>/checkpoints/<repoKey>.git`. User `<commonDir>/objects`, `<commonDir>/refs`, user index, and user reflogs MUST remain byte-unchanged by snapshot or checkpoint capture.
2. **Non-destructive user repository maintenance only.** `RepoHealthAndMaintenance` MUST NEVER execute object-pruning commands (such as `git gc --prune=now` or `git prune`) against a user repository, MUST NEVER mutate global `~/.gitconfig`, and MUST only execute maintenance when `RepoScheduler` confirms zero active mutations or running turns on that `commonDir`.
3. **Bounded I/O concurrency per `commonDir` and globally.** No burst of UI refreshes, focus events, or parallel worktree turns may exceed the configured heavy-I/O concurrency caps (default ≤ 2 per `commonDir`, ≤ 4 globally); inactive background worktrees MUST NOT run speculative background scans.
4. **Single source of truth per checkout generation.** Within one `CheckoutStatusSnapshot`, `getStatus`, `diffScopes.scopes`, and `readDiffSummary` MUST consume the same parsed status and `untrackedPaths` list rather than re-running `git status` or `git ls-files --others`, and `target` diff MUST reuse `working` diff when `mergeBase === headOid`.
5. **Safe fallback for pure-Node metadata reads.** `resolveRepoFast` and pure-Node `HEAD` parsing MUST verify filesystem structure strictly and fall back to `git rev-parse` / `git symbolic-ref` on unusual layouts (bare repos, relative/corrupted `gitdir:` pointers, reftable backends, or unreadable paths) without producing false repository matches.
6. **Cache vs. durable storage separation.** Persistent shadow indexes live in `ctx.paths.cache` and MUST rebuild transparently after `Clear Cache`. Shadow bare repositories live in `ctx.paths.data`, survive `Clear Cache`, are purged by `Clear Data` / `Uninstall`, and never delete or modify user worktrees under `ctx.paths.userAssets`.
7. **Deterministic teardown on deactivation.** Disabling, reloading, or unloading `cherry.git` MUST abort all queued `RepoScheduler` tasks, close all `.git` `fs.watch` handles, clear maintenance timers, and release `RepoEngineRegistry` entries without leaking file descriptors or firing post-dispose invalidations.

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

- **Corrupted or evicted shadow index (`Clear Cache`):** If `<ctx.paths.cache>/vcs/shadow-indexes/...` is missing or rejected by Git, `ShadowCheckpointStore` deletes the broken index file, re-initializes it once from `HEAD` (or empty tree on unborn HEAD), and completes capture without failing the Agent turn.
- **Broken `alternates` or externally pruned objects:** Because `repoKey` is derived from the canonical `commonDir` path, shadow stores are path-bound; moving a repository opens a fresh shadow store rather than remapping historical checkpoints across paths. Within a store, `ShadowCheckpointStore` verifies `<shadowRepo>/objects/info/alternates` resolves to `<commonDir>/objects` and repairs stale/missing `alternates` entries automatically. Because user-initiated `git gc` is outside plugin control and may prune user objects referenced via `alternates`, restore and turn-diff paths verify object reachability and fail closed with an actionable error rather than silently corrupting the working tree (honest gap reporting over copy-on-write duplication).
- **Safe checkpoint restore:** Future Turn Git Checkpoint rewind first inspects target tree paths against the live working tree to detect collisions with `.gitignore`d or oversized untracked files. Every colliding path that `read-tree` could overwrite MUST either be captured into an uncapped pre-restore safety checkpoint or cause restore to fail closed before mutating the worktree. Restore also refuses to overwrite unresolved merge conflicts unless explicitly confirmed, and restores tracked/untracked state via `git --git-dir=<shadowRepo> --work-tree=<worktreeRoot> read-tree -u --reset <targetTree>` while leaving the user's `HEAD`, branch refs, and reflogs untouched.
- **Maintenance contention or unsupported Git version:** If `multi-pack-index` (Git ≥ 2.20), `commit-graph`, or `git maintenance` (Git ≥ 2.29) / `repack --geometric --write-midx` (Git ≥ 2.34) fails due to an external lock or unsupported Git version, `RepoHealthAndMaintenance` logs once, skips unsupported Level 2 repacking with explicit capability reporting while retaining supported Level 1 derived-index operations, records a per-repo backoff cooldown (at least 30 min) on errors, and never surfaces blocking errors or retries in a tight loop.
- **`fs.watch` unavailable or `EMFILE`:** Single-layer `.git` metadata watching degrades cleanly to focus/turn/mutation invalidation with bounded TTLs without crashing activation.

## Falsifiable assumptions and revisit conditions

- **Git CLI consolidation plus `RepoEngine` removes the need for a native `libgit2` / `gitoxide` addon.** Revisit if, after Stages 1–3, steady-state `getStatus` or warm-index `write-tree` still exceeds 150 ms p95 on repositories with 100k+ tracked files (e.g. due to Windows process-spawn overhead), at which point an optional native/N-API backend behind `RepoMetaIndex` can be evaluated.
- **Single-layer `.git` directory watches plus host focus/turn events cover external CLI changes without a second recursive worktree watcher.** Revisit if users frequently edit files exclusively outside Cherry Studio while keeping the Changes panel visible without refocusing the window; Stage 4 addresses this by exposing a lightweight read-only workspace file-change subscription from the host's existing [DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts) rather than opening a duplicate recursive watcher inside `plugins/vcs`.
- **`objects/info/alternates` safely shares objects across Windows, macOS, and Linux.** Revisit if Windows long paths, UNC shares, or non-ASCII paths cause Git to reject `alternates` entries; fallback is explicit relative/quoted alternates formatting or an isolated self-contained shadow object store for affected repos.
- **Reftable repositories (Git 2.45+ experimental `extensions.refStorage=reftable`) are rare today.** `resolveRepoFast` and `RepoMetaIndex` detect `extensions.refStorage` in repo config (or `reftable/` directory) and fall back to CLI `symbolic-ref` / `for-each-ref` rather than reading loose ref files directly.

## Alternatives considered

1. **Let coding Agents detect and run `git gc` / `git repack` when commands slow down.** Rejected: wastes model context and latency, breaks separation of concerns, and risks corrupting or prematurely pruning loose objects needed by concurrent worktrees or active turns.
2. **Enable `core.fsmonitor=true` automatically on every worktree.** Rejected as a default: Git's built-in `fsmonitor--daemon` spawns one resident daemon process per worktree, multiplying memory and FD overhead across 10–20 concurrent worktrees. Prefer worktree-local `core.untrackedCache=true` + `index.version=4` plus reusing Cherry's single host watcher.
3. **Store Turn Git Checkpoints as refs (`refs/cherry/checkpoints/*`) inside the user's `.git` directory.** Rejected: mixes ephemeral AI rollback history with user repository storage, prevents normal `git gc` from reclaiming checkpoint objects, leaks internal refs into naive `git for-each-ref` / IDE tools, and inflates user `.git/objects/pack`.
4. **Embed a native Git library (`nodegit` / `libgit2` / Rust N-API) immediately.** Rejected for this Spec: adds cross-platform native binary distribution complexity to a server-only official plugin package ([official Git package](../../implemented/architecture/2026-12-28-git-official-package.md)), whereas consolidating 50+ redundant CLI spawns down to 1–3 calls plus shadow-index reuse and MIDX maintenance solves >90% of the observed latency with pure TypeScript and standard Git.
5. **Run background `git gc --auto` inside `plugins/vcs`.** Rejected: full `git gc` repacks the entire base packfile, blocks I/O for tens of seconds on monorepos, and can prune unreferenced objects from sibling worktrees; derived indexes (`multi-pack-index`, `commit-graph`) and gated `--geometric=2` `incremental-repack` are incremental and non-destructive.

## Proposal

Deliver the architecture across four cleanly separable stages stacked above this Spec, all contained inside `plugins/vcs/src/server/` (with Stage 4 optionally adding one domain-agnostic workspace file-change event hook to `@cherrystudio/plugin-sdk/server`):

### Stage 1: `RepoEngine`, `RepoScheduler`, and CLI Consolidation

1. **Per-`commonDir` `RepoEngineRegistry` and `RepoScheduler`:**
   - Key engines by canonical `commonDir` realpath; cap concurrent heavy-I/O reads (default 2 per repo, 4 globally), serialize mutations per `commonDir`, coalesce equivalent in-flight reads, and prioritize active foreground/turn-before work over background preloads.
   - Keep inactive background worktrees idle; invalidate their `dirtyGeneration` without spawning Git processes until activated.
2. **Pure-Node repository discovery and cached Git config/ref index (`RepoMetaIndex`):**
   - Implement `resolveRepoFast` via upward `.git` file/directory resolution with `git rev-parse` fallback for non-standard layouts.
   - Replace scattered `git config --get` calls (`readPushConfig`, `readBranchFetchSource`, `readBranchBaseRef`, `readRemoteFetchRefspecs`, `listRemotes`) with a single `git config --list -z` snapshot cached by `(commonDir/config, worktreeGitDir/config.worktree, ~/.gitconfig)` `(mtimeMs, size)`.
   - Serve `agentContextProvider` branch/detached-HEAD lookups from `RepoMetaIndex` / direct `HEAD` file read (0 CLI spawns on steady state).
3. **Single-pass `porcelain=v2` status, shared `CheckoutStatusSnapshot`, and ref-list consolidation:**
   - Replace `status --porcelain=v1` + `currentBranch` + `rev-parse HEAD` + `readTracking` (5 calls) with 1 `git status --porcelain=v2 --branch --ahead-behind -z --untracked-files=all` call, preserving complete individual file-level untracked paths across all refreshes so review and commit-revision validation never receive collapsed directory entries or oscillate between modes.
   - Route `changesReader`, `diffScopes.scopes`, and `readDiffSummary` through the shared `CheckoutStatusSnapshot`: reuse `untrackedPaths` (eliminating 2 redundant `ls-files --others` scans), cache `(headOid, targetRefOid) -> mergeBase`, and reuse `working` diff when `mergeBase === headOid`.
   - Consolidate `listCheckoutRefs` to 1 `for-each-ref` call using `%(HEAD)`, `%(worktreepath)` (Git ≥ 2.23, version-gated with fallback to `worktree list`), and `%(symref)` (including `refs/remotes/origin/HEAD`) plus cached fetch refspecs.

### Stage 2: Repository Object-DB Health & Non-Destructive Index Maintenance

4. **`RepoHealthAndMaintenance` scheduler:**
   - On engine activation and at most once per hour per `commonDir`, inspect `objects/pack/*.pack`, `objects/pack/multi-pack-index`, and `objects/info/commit-graph` / `commit-graphs/commit-graph-chain` via pure Node `fs` calls.
   - **Level 1 (default enabled, toggleable in VCS settings):** When `packCount >= 32` without a current MIDX (Git ≥ 2.20), run `git multi-pack-index write` on `P3` idle; when `commit-graph` is missing or stale, run `git commit-graph write --reachable --changed-paths`.
   - **Level 2 (opt-in via `git.autoIndexMaintenance = 'incremental-repack'` and threshold-gated, e.g. `packCount >= 200` and zero active turns/locks):** Run `git maintenance run --task=incremental-repack` (Git ≥ 2.29) or `git repack -d --geometric=2 --write-midx` only on Git ≥ 2.34, plus `git maintenance run --task=pack-refs`. On Git versions lacking those capabilities, skip Level 2 repacking with explicit capability reporting while still executing supported Level 1 derived-index maintenance.
5. **Managed worktree index defaults:**
   - When [worktreeProvisioner.ts](../../../../plugins/vcs/src/server/worktreeProvisioner.ts) creates a new Cherry-managed worktree, enable worktree-local `core.untrackedCache=true` and `index.version=4` when supported by Git version, without enabling `core.fsmonitor`.

### Stage 3: Isolated `ShadowCheckpointStore` & Fast Incremental Turn Snapshots

6. **Shadow bare repository with `alternates` + persistent shadow index:**
   - Initialize `<ctx.paths.data>/checkpoints/<repoKey>.git` (`core.bare=true`, `gc.auto=0`) with `objects/info/alternates` pointing to `<commonDir>/objects`.
   - Persist one warm shadow index per worktree at `<ctx.paths.cache>/vcs/shadow-indexes/<repoKey>/<worktreeHash>.index` (owned exclusively by Cherry, keeping stat caches warm without `GIT_OPTIONAL_LOCKS=0`).
   - Update `diff.ts` (`turn` scope) so `git diff <beforeTreeOid> <afterTreeOid>` executes against `--git-dir=<shadowRepo>` (which seamlessly sees both shadow objects and user objects via `alternates`), with transparent fallback to user `<commonDir>` for pre-migration cached turn OIDs.
7. **Fast-path turn snapshot capture & checkpoint readiness:**
   - Remove the wasted `detectRepository()` remote scan and unused `rev-parse HEAD` call from [turnSnapshots.ts](../../../../plugins/vcs/src/server/turnSnapshots.ts) and [snapshot.ts](../../../../plugins/vcs/src/server/snapshot.ts).
   - Add three capture fast paths: (a) reuse previous turn's `afterTreeOid` when `worktreeGen` is unchanged, (b) resolve `HEAD^{tree}` directly when `dirtyCount === 0`, (c) incremental warm-index update on dirty paths with a per-file size cap (default 5 MiB) for untracked build artifacts.
   - Expose internal `ShadowCheckpointStore` primitives (`createCheckpoint`, `restoreCheckpoint`, `pruneCheckpoints`) using `commit-tree` + private `refs/cherry/checkpoints/<sessionId>/<checkpointId>` inside the shadow bare repo so future Turn Git Checkpoint UI/rollback features plug directly into this store with zero user-repo pollution.

### Stage 4: Event-Driven `CheckoutTracker` (Zero Idle Polling)

8. **Metadata watch and optional host file-change subscription:**
   - Attach single-layer non-recursive `fs.watch` on `<worktreeGitDir>` and `<commonDir>` (debounced 250 ms) to bump `gitMetaGen` and selectively invalidate `ctx.query` keys.
   - Replace `changesReader`'s `staleTime: 0` with `dirtyGeneration`-keyed freshness so repeated mounts/focus checks with no changes serve immediately in memory.
   - Optionally expose a narrow, domain-agnostic workspace dirty-signal subscription in `@cherrystudio/plugin-sdk/server` backed by the host's existing [DirectoryTreeManager.ts](../../../../src/main/services/file/tree/DirectoryTreeManager.ts) so `worktreeGen` advances on external file edits without opening a second recursive watcher.

## Compatibility and migration

- **Zero breaking changes to `VcsProvider`, `VersionControlContract`, or host IPC:** Stages 1–4 remain completely internal to `plugins/vcs/src/server/` and ship cleanly inside the existing `@cherrystudio/official-git` package contract (`SDK ^1.1.0`, matching `plugins/vcs/plugin.json`).
- **Pre-migration `TurnVcsSnapshot` continuity:** Existing persisted entries in `ctx.cache` (`turn-snapshots:workspace.*`) referencing tree OIDs written into the user's `<commonDir>/objects` remain readable because the shadow bare repository mounts `<commonDir>/objects` via `objects/info/alternates`; any `turn` diff resolves both legacy and new tree OIDs transparently.
- **Settings defaults:** New VCS settings (e.g., `git.autoIndexMaintenance` defaulting to `'derived-indexes'` vs `'off'` / `'incremental-repack'`, and `turnSnapshot.maxUntrackedFileBytes` defaulting to 5 MiB) follow the existing `settings.<key>` KV schema in [settings.ts](../../../../plugins/vcs/src/server/settings.ts) and require no SQLite migration.
- **Stacked delivery plan:** Implementation stacks in 4 layers above this Spec (PR 1: Stage 1 `RepoEngine` + `RepoScheduler` + CLI consolidation; PR 2: Stage 2 `RepoHealthAndMaintenance` + managed worktree index defaults; PR 3: Stage 3 `ShadowCheckpointStore` + incremental `turnSnapshots` + checkpoint primitives; PR 4: Stage 4 `CheckoutTracker` event-driven invalidation and `proposed → implemented` transition).

## Acceptance criteria

- AC1 — `RepoEngineRegistry` and `RepoScheduler` bound concurrent heavy-I/O Git reads (≤ 2 per `commonDir`, ≤ 4 globally), serialize mutations per `commonDir`, deduplicate identical in-flight reads, honor priority ordering (`P0`–`P3`), and keep inactive background worktrees idle until activated or explicitly queried. (verification: VCS plugin unit tests with instrumented Git runner)
- AC2 — `resolveRepoFast` resolves `root`, `gitDir`, `commonDir`, and `isLinkedWorktree` via pure Node filesystem reads for standard and linked-worktree checkouts (including paths containing spaces or newlines) with zero `git` subprocesses on steady state while falling back to `git rev-parse` on non-standard layouts, and `agentContextProvider` resolves branch or detached-HEAD context with zero `git` subprocesses on steady state. (verification: VCS plugin real-Git worktree unit tests)
- AC3 — `getStatus` uses one `git status --porcelain=v2 --branch --ahead-behind -z` call and an mtime-invalidated `git config --list -z` cache (covering push config, `cherrySource*`, `cherryBaseRef`, remotes, and fetch refspecs), reducing steady-state `getStatus` CLI calls from 11–18 to 1 with full parity across unborn, detached, conflicted, renamed, and linked-worktree states. (verification: VCS plugin real-Git integration tests and subprocess-count assertions)
- AC4 — `changesReader`, `diffScopes`, and `readDiffSummary` share one `CheckoutStatusSnapshot` per generation (eliminating duplicate `ls-files --others` scans and reusing `working` diff when `mergeBase === headOid`), and `listCheckoutRefs` uses 1 `for-each-ref` call on Git ≥ 2.23 (with fallback on older Git), reducing steady-state `changes.overview` CLI calls from 22–32 to ≤ 3. (verification: VCS plugin real-Git integration tests and subprocess-count benchmarks)
- AC5 — `RepoHealthAndMaintenance` probes packfile, `multi-pack-index`, and `commit-graph` health via pure Node `fs` calls with zero `git` spawns on healthy repos, executes only non-destructive derived-index commands (`multi-pack-index write`, `commit-graph write --reachable --changed-paths`) by default on idle degraded repos, gates `incremental-repack` behind explicit policy and idle-lock checks, never executes `git gc --prune=now`, and never modifies `~/.gitconfig`. (verification: VCS plugin real-Git degraded-pack fixture tests and contention tests)
- AC6 — `ShadowCheckpointStore` stores all turn-snapshot objects inside `<ctx.paths.data>/checkpoints/<repoKey>.git` linked via `objects/info/alternates` to `<commonDir>/objects` and persists warm shadow indexes under `<ctx.paths.cache>/vcs/shadow-indexes/`, producing zero new objects, packs, or refs in user `<commonDir>` and transparently rebuilding shadow indexes after `Clear Cache`. (verification: VCS plugin real-Git snapshot tests asserting `<commonDir>` invariance and Clear Cache recovery)
- AC7 — `turnSnapshots` removes redundant `detectRepository()` remote queries, short-circuits clean checkouts to `HEAD^{tree}`, reuses the prior turn's `afterTreeOid` when the working-tree fingerprint (including file modes and capture cap) or `worktreeGen` is unchanged, skips untracked files exceeding the byte cap while propagating exclusion metadata (`skippedOversizedPaths` / partial completeness), and updates persistent shadow indexes incrementally, reducing steady-state per-turn CLI spawns from 19+ to 0–4 (0–3 when worktree dirty signals are wired) while producing identical turn diffs for all fully captured inputs. (verification: VCS plugin `turnSnapshots` tests and before/after latency and subprocess benchmarks)
- AC8 — `ShadowCheckpointStore` creates, restores, and garbage-collects anchored Turn Git Checkpoints (`commit-tree` + shadow `refs/cherry/checkpoints/...`) with a pre-restore safety snapshot that preserves or fails closed on ignored/oversized colliding paths, protects retained turn-snapshot trees during GC, makes zero modifications to user branch refs or reflogs, and automatically repairs `alternates` within a store or fails closed when base objects are unreachable. (verification: VCS plugin real-Git checkpoint create, restore, GC, collision, and alternates-repair tests)
- AC9 — `CheckoutTracker` advances `dirtyGeneration` on single-layer `.git` metadata changes and invalidation signals with repository-scoped cache eviction (never evicting unrelated repositories) and engine-lifetime watcher cleanup; when both `.git` metadata and worktree dirty signals are active, unchanged `changes.overview` and `scopes` reads complete with zero `git` subprocesses, and when no worktree dirty signal is wired (the stack default), live worktree revalidation is preserved while external commits, checkouts, and mutations refresh promptly and plugin disable/disposal cleanly aborts queues and closes all watchers and timers. (verification: VCS plugin watcher, multi-repo isolation, eviction, and lifecycle teardown tests)
- AC10 — Managed worktree creation applies worktree-local `core.untrackedCache=true` and `index.version=4` when supported without enabling `core.fsmonitor` daemons or mutating unrelated checkouts, and disabling, clearing cache, clearing data, or uninstalling `cherry.git` preserves all user repositories and worktrees intact. (verification: VCS worktree provisioner tests and packaged official-plugin trial)

## Risks

- **`git status --porcelain=v2` edge-case divergence.** Switching from `porcelain=v1` + `symbolic-ref` + `rev-list` could introduce subtle differences on unborn branches, detached HEAD, branch/tag name collisions, submodules, or rename/copy quoting. Mitigate by retaining the entire existing `vcsProvider.test.ts` suite unmodified and adding targeted porcelain-v2 regression fixtures.
- **Cross-platform `objects/info/alternates` portability.** Windows drive letters, long paths, non-ASCII characters, or symlinks in `alternates` can behave subtly across Git for Windows versions. Mitigate with canonical realpath normalization, explicit Windows CI tests on real `ShadowCheckpointStore` fixtures, and fail-closed verification before restore.
- **Shadow bare repository disk growth.** Long-lived projects with thousands of turns could accumulate disk usage inside `ctx.paths.data/checkpoints/`. Mitigate with per-file untracked size caps (default 5 MiB), bounded retention (count + TTL), and periodic shadow-only `repack` + `prune` isolated from user repositories.
- **False-negative cache hits if an external edit misses invalidation.** Replacing `staleTime: 0` with `dirtyGeneration` risks showing stale diffs if a watcher misses an event or cannot attach (`EMFILE`). Mitigate by validating `.git/HEAD` and `.git/index` mtimes cheaply on every read, keeping explicit manual refresh and focus revalidation, and falling back to short TTLs when watches degrade.
