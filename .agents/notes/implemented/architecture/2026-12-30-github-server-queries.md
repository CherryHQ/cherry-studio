# Agent Note: Separate shared queries from disposable key-value entries in the plugin SDK

Status: implemented

English | [中文](2026-12-30-github-server-queries.zh.md)

## Problem

A reviewer opens PR #42 in the inbox and the session panel, starts a draft, then comments on #43. Both windows should keep their copy of #42 without fetching it again. The inbox sorted by recent activity may need to move #43 to the top. A second inbox filtered to another repository should do nothing. Refreshing #42 from either window should update both without moving the draft.

Before this change, eviction and view refresh used separate matching rules. Each operation had to keep both sets of rules in sync.

Two Git controls can also ask for the same local branch with the network disconnected. After an Agent turn, the Git plugin records which files changed. It can query the current branch again, but it cannot reconstruct that turn by inspecting the current branch. An author starting with `setup(ctx)` needs a clear rule for these two cases.

## Current behavior and evidence

The [two-window baseline](https://github.com/CherryHQ/cherry-studio/pull/31144/artifacts/1) at `637913849407` and the packaged replay both recorded one detail load on open, no extra #42 load after commenting on #43 and one load on manual refresh. These measurements count detail calls only.

- The [GitHub adapter](../../../../plugins/github/src/server/githubAdapter.ts) narrows invalidation using the verified host, repository, resource kind and affected filters. [Observers](../../../../plugins/github/src/server/githubQueries.ts) notify only consumers of affected results. [Agent context](../../../../plugins/github/src/server/agentContext.ts) uses the same authorized workspace read.
- The [Git Server](../../../../plugins/vcs/src/server/index.ts) shares concurrent status and working-file reads. [Native controls](../../../../src/renderer/components/plugins/versionControl/vcsChangesEvents.ts) subscribe before calling RPC and discard late replies. [Branch lists](../../../../plugins/vcs/src/server/gitRefReader.ts) can stay fresh between reads.
- The [host](../../../../src/main/services/plugins/pluginCache.ts) gives each activation an isolated query client and disposable storage. [Turn snapshots](../../../../plugins/vcs/src/server/turnSnapshots.ts) can be cleared. [Review session links](../../../../plugins/github/src/server/pageAgent.ts) authorize opening and deleting sessions, so they survive Clear Cache.

## Bounded context and domain model

A **query** asks for the current answer from an authoritative source, such as a local Git checkout or GitHub. A **snapshot** records an observation at a specific time. Losing a disposable snapshot can leave a gap in history. Fetching current data must never fill that gap with invented history.

The plugin Server authorizes each read and groups equivalent requests. A **subscription** connects a live view to its queries. A **revision** tells that view to read again under its own authorization.

For GitHub, partition queries within each activation by verified host and login lifetime, including credential changes. Use an opaque identity. Keep credentials out of keys, messages and logs.

| Query | Additional identity | What can change it |
| --- | --- | --- |
| PR or Issue detail | Resource kind, normalized owner and repository, number and requested projection | A write to that item. A moving diff follows the PR. A pinned comparison keeps its exact commits. |
| Inbox or Issue list | Kind, optional repository, search, filters, sort, page size and cursor | A change that can affect membership, order, counts or displayed fields, including an item absent from the current page. |
| Workspace status | Resolved worktree, session when relevant, effective remote, head and target refs | A local change in that scope or a change to the remote PR or branch it follows. A branch with no PR still depends on PR creation. |
| PR artifacts | Repository, PR number and head SHA under the verified credential | New reports can appear for the same SHA. Preserve the [artifact rules](../feature/2026-12-26-github-pr-artifacts.md). |
| Local Git branch and refs | Resolved checkout and the requested ref listing, including page size, search, offset and pinned ref when applicable | Checkout changes, linked worktree changes and external edits to refs. A picker may reuse an observation. A write must inspect live Git state. |
| Local Git status and working files | Resolved checkout and projection (`changes.status` or `changes.working`) | A local operation can change both even if a later step fails. Remount and focus must pick up external edits. |

## Ownership and boundaries

The host controls activation, authorization, cache clears and view lifetimes. The SDK manages an in-memory query client per activation and isolates disposable entries by plugin and namespace. Plugins choose keys, loaders, freshness and which queries a write affects. Under the [surface and page contract](2026-12-27-plugin-ui-surfaces.md), the host retains action bindings and approvals. Views retain drafts and selection.

| What does the caller need? | Owner | Example |
| --- | --- | --- |
| Share an asynchronous read and refresh it when the source changes | `ctx.query` | Local branch, PR details, repository list |
| Save a value explicitly and tolerate its loss on Clear Cache | `ctx.cache` | Turn snapshot, last list preferences, repository preview |
| Keep business state through Clear Cache | `ctx.storage` | Plugin settings, target branch and PR session links |
| Store a credential | `ctx.secrets` | Plugin access token |

```mermaid
flowchart LR
  View["Slot or WebView"] -->|read| Host["Host authorization"]
  Controls["Native VCS controls"] -->|typed RPC| Host
  Host -->|workspace change| Controls
  Host -->|scoped read| Server["Plugin Server"]
  Agent["Agent context or MCP"] -->|authorized one-time read| Server
  Write["GitHub write"] -->|changed item| Server
  Git["Git branch event"] -->|workspace and session| Server
  Server -->|read, observe, invalidate| Client["SDK ctx.query per activation"]
  Lifecycle["Host activation and cache epoch"] -->|create, clear, dispose| Client
  Client -->|run plugin loader once| Remote["Local Git or GitHub"]
  Server -->|explicit get, set, delete, clear| KV["ctx.cache namespace"]
  Lifecycle -->|guard access and purge| KV
  KV -->|memory per activation| Memory["CacheService private scope"]
  KV -->|opt in| Disk["PluginPersistCacheStore per plugin"]
  Server -->|settings and PR session links| Storage["ctx.storage"]
  Server -->|credentials| Secrets["ctx.secrets"]
  Client -->|changed result| Server
  Server -->|notify affected reader| Host
  Host -->|revision| View
```

## Invariants

- Each live result has one owner. On the plugin Server, `ctx.query` alone manages shared reads, pending loads and subscriptions in memory. Identical keys in separate activations share none of these. A saved preview cannot satisfy a fresh read or extend query freshness.
- A KV entry belongs to one plugin, namespace and key. Only entries explicitly marked for persistence may survive restart. Expiry, deletion and clearing affect both tiers. A failed replacement must never reveal an older disk value.
- One result and at most one current load per equivalent query. Each caller passes its own access checks before reuse and before delivery. Closing one consumer cannot cancel a read another still needs.
- No cached value grants access. [MCP](2026-12-29-official-plugin-hosted-mcp.md) retains mount, approval, workspace, remote and viewer checks. Share only equivalent projections. A summary cannot satisfy a detail read.
- A missed notification cannot make an invalidated result fresh. A late success or failure cannot replace a newer result. Reading a revision cannot trigger another revision by itself.

## Lifecycle, failure, and recovery

1. Bind the current visible queries to the accepted page model or slot instance. Replace subscriptions on filter, tab or scope changes. Hover prefetch and one-time Agent calls leave no observer. Release on suspension, close, crash or last unsubscribe. On resume, verify identity and read the current result.
2. After a write, cancel or fence older affected loads before marking their queries stale. Revalidate active queries once. Inactive entries wait for a read. If the CLI times out after dispatch, reconcile the affected reads without replaying the write or reporting success.
3. Deliver only the latest revision through the existing [page stream](../../../../src/main/services/plugins/PageActions.ts) or slot notification. Defer page delivery during approval or execution. On a transient read failure, show retry and retain only a still-authorized result for that exact key.
4. Clear Cache advances the host epoch, cancels old loads and clears that plugin’s queries, memory entries and persisted snapshots. Keep `ctx.storage` and `ctx.secrets` intact. Rebind live readers on the same client without losing drafts. On a login or credential change, GitHub revokes affected readers and discards the previous identity’s results and previews before reuse.
5. Failed setup, abandoned staging, disable, Clear Data, uninstall and [activation replacement](2026-12-29-official-plugin-online-updates.md) end the affected activation. Release its observers, timers and client even if cleanup fails. Check activation and cache epoch before committing an asynchronous snapshot, query result or revision. Keep the [existing data retention rules](2026-12-03-plugin-persistence.md) for each operation.
6. A missing, malformed or expired snapshot is a miss. If a write exceeds quota, report failure to the producer. A failed turn snapshot must not trigger a saved notification. A failed preview write must not turn a successful live read into a failed query.

## Falsifiable assumptions and revisit conditions

A revision should wake only current readers. If changing a filter leaves the old list active or wakes an unrelated window, inspect the query identity and subscription lifetime. Rerun the packaged two-window counts if either changes.

A turn snapshot may disappear without harming the workspace. If losing a record breaks workspace ownership or removes user-authored work, classify that record as durable and move it to `ctx.storage` before retiring its previous path.

## Alternatives considered

- Bundling a client in GitHub lets it upgrade independently. It also leaves every plugin author responsible for finding a library and wiring it into host cleanup. A single client for all plugins would let one plugin inspect or invalidate another's data.
- One SWR provider or React Query client per page still needs a shared owner for other windows, slots and headless calls.
- Adding `invalidateWhere` to `ctx.cache` helps eviction but leaves a second set of event filters in charge of notifying views. A custom SDK query engine would also duplicate subscription and cancellation logic.
- Keeping `namespace.read` alongside `ctx.query` gives one read two independent expiry policies. Persisting the whole query client would restore account-scoped results that must start cold. Persist only explicitly chosen snapshots.
- Matching only the rows currently on screen misses new entries, reordered pages and state transitions. Reimplementing GitHub search locally would give incorrect answers for opaque filters.

## Decision

**Developer entry point.** `ServerPluginContext` exposes the native TanStack [QueryClient](https://tanstack.com/query/latest/docs/reference/QueryClient) as `readonly query: QueryClient`. The [SDK guide](../../../../packages/plugin-sdk/README.md) demonstrates a shared read and a disposable snapshot in `setup(ctx)`. Local Git commands and remote APIs both work as loaders. Using the client needs no manifest change or additional permission. The underlying operation still needs its normal authorization.

In an authorized handler, reuse the same plugin-defined key and loader for a one-time read and a live view. The loader uses the query's cancellation signal. After a confirmed write, invalidate the affected queries.

```ts
import { QueryObserver } from '@cherrystudio/plugin-sdk/server'

const client = ctx.query
const options = { queryKey: detailKey, queryFn: loadDetail }
const read = () => client.query(options)
const subscribe = () => new QueryObserver(client, options).subscribe(onResult)
const invalidate = () => client.invalidateQueries({ queryKey: detailKey, exact: true })
```

**Disposable entries.** Keep `ctx.cache.namespace<T>(name, options)` with synchronous `get`, `set`, `delete` and `clear` scoped to that namespace. Default to memory. Allow opt-in persistence, TTL and bounded capacity. Each activation gets a private, process-local scope from the host [CacheService](../../../../src/main/data/CacheService.ts). The service owns memory access, capacity and expiry cleanup. Deactivation and rollback release the scope. Values never broadcast to windows.

Persistent entries use the existing [PluginPersistCacheStore](../../../../src/main/services/plugins/pluginPersistCache.ts) directly. It owns the memory snapshot, per-plugin file, byte quota and write result. Keep one copy in memory. Omitting `ttlMs` means no time limit. Zero expires immediately. Entries are unreadable at the deadline. Existing host callers keep their expiry rules. A miss returns `undefined` without starting work. `set` returns `true` only if the requested write succeeded.

Acquire the namespace before each capture. Clear Cache or an activation change invalidates the old handle. A late write through it fails. The next capture gets a current handle and can save normally.

```ts
const turns = ctx.cache.namespace<TurnSnapshot>('turns', { persist: true })
const snapshot = await captureTurn()
if (turns.set(turnKey, snapshot)) notifySaved(turnKey)
```

The public Server entry no longer exposes raw memory or disk handles, `createPluginCache`, namespace loaders, `force`, request callbacks or sequence counters. Only the host clears a plugin’s entire cache. Deleting a KV entry never schedules a query.

**SDK delivery.** The SDK declares `@tanstack/query-core` and the desktop bundles it with the [host-provided Server entry](../../../../src/main/features/plugins/package/official/link.ts). Export [QueryObserver](https://tanstack.com/query/latest/docs/reference/QueryObserver) and the `QueryClient` type from `@cherrystudio/plugin-sdk/server`. Plugins use the existing SDK peer. Keep the runtime out of the shared SDK root, Workers and pages. Query keys, clients and library types stay out of RPC, events and GenUI.

Queries default to 30 seconds of freshness, five minutes of idle retention, no automatic retries and `networkMode: "always"` so local Git works offline. Plugins can adjust defaults per resource. Commands still require approval. A query never executes or replays a write.

**Subscription boundary.** Reuse [typed page calls](../../../../plugins/github/src/server/pages.ts) and [surface delivery](../../../../src/main/services/plugins/SurfacePublication.ts). The host supplies a scoped change callback and a lifetime signal for each live consumer. A request's abort signal covers only that request. The Server derives keys from validated reads and binds each returned unsubscribe function to the consumer's lifetime. Guests cannot subscribe to arbitrary keys or receive another page's results.

**Delivery.** Subscribe before taking the initial snapshot so a concurrent write cannot fall between the read and subscription. Coalesce changes for one view. Notify only when its displayed data or error changes. A revision reads the accepted result without forcing another load. Deferring a notification never delays revocation or extends an approval.

**Writes.** Select affected queries once in the Server with `invalidateQueries`. Match the verified item, related workspaces and lists whose results may change. Closing an Issue affects both open and closed lists. Invalidate all affected pages of the same search. Exclude provably unrelated hosts, repositories and resource kinds. If the target is incomplete, widen only within the known scope. Keep typed events for independent consumers such as Git's session target change. GitHub's own views do not also refetch on a mutation event.

**Native version control.** Git shares `changes.status` and `changes.working` through the same activation client. Controls subscribe to workspace changes before reading through typed RPC. Each mounted control owns its presentation and request lifetime. On activation, workspace change or unmount, drop the old subscription and reject its late replies. On return, read current Git state. Keep commit text and selected paths across refreshes. Invalidate both projections for the affected checkout before publishing a change, including a commit followed by a failed push. Leave other checkouts warm.

**Refresh.** Keep the existing buttons and [gesture check](../../../../src/main/services/plugins/PluginPageService.ts). Refresh the current validated query and optional focused item once. The page cannot request `force`. Recheck stale data on focus or reconnect. Keep the [one-minute slot refresh](../../../../src/renderer/services/SurfaceViews.ts) and coalesce it with visible page checks. The host supplies visibility and scheduling because [server environments](https://github.com/TanStack/query/blob/main/packages/query-core/src/queryObserver.ts) do not run browser refetch timers. Preserve existing capacity limits and stop background work for inactive views.

## Compatibility and migration

The [slot interaction proposal](../../proposed/architecture/2026-12-31-plugin-slot-interactions.md) would replace the Git summary's native event subscription with a live Server reader. Until that migration, native controls keep subscribing as described above. Query ownership, checkout isolation, durable data and independent native consumers stay unchanged.

The [Server context](2026-12-02-plugin-module-boundaries.md), desktop and Git and GitHub packages change together. The unreleased interface has one implementation without compatibility aliases. Published packages must declare their supported host range under the [SDK compatibility rules](2026-12-29-official-plugin-online-updates.md).

The [cache consistency decision](2026-12-26-plugin-cache-consistency-model.md) still governs the host epoch, typed events and per-key UI state. The [Git and GitHub contract](../feature/2026-12-03-git-github-plugins.md) still governs worktrees and review progress.

- **GitHub queries.** Share the inbox, Issues, details, artifacts and workspace status through `ctx.query`. Derive Agent context from the matching workspace query. Preserve the 400 ms cold wait, 60 s freshness and 10 min stale limit. Never carry a fallback across an identity change or explicit invalidation.
- **Repository picker.** Query live pages. Save only a validated first-page preview in `ctx.cache` for up to 24 hours, scoped to the verified viewer, host, repository root and limit. Recheck local clone state. Mark restored previews stale until a live read succeeds. Only a fresh, account-checked result can issue a workspace choice.
- **GitHub pages.** Save list preferences by account and route in a persistent `ctx.cache` namespace. Keep the account and PR association in `ctx.storage` alongside the review session metadata. Check the link before opening or deleting a session. A confirmed missing session removes its link. A temporary read failure preserves it for retry.
- **Local Git.** Move the branch picker’s shared probes and ref lists to `ctx.query`. Preserve the five-second list freshness and four-workspace bound. Recheck Git before modifying a checkout. Save per-turn tree IDs and change summaries through persistent `ctx.cache`, scoped by checkout and session. The host keeps worktree ownership. Plugin settings and target branches stay in `ctx.storage`.

Git publishes the available controls and owns their operations. The renderer keeps native selection, commit text and diff navigation. `usePluginQuery`, `useHostPluginQuery`, `PluginQueryHostManager` and the plugin-only SWR provider have been removed. The host still uses SWR for `useDataApi`. The [plugin reference](../../../../docs/dev/references/plugin/README.md) describes both lifetimes.

## Consequences

The SDK owns compatibility with the native client API. Upgrade it with a packaged consumer test. Broad searches can still invalidate several pages because an item can move between pages. Each page model keeps the first page and up to 19 more active list pages. Changing filters releases the old set. Track detail, list and workspace requests separately.

## Verification

- AC1 — The packaged two-window replay measured cumulative #42 detail counts of 1, 1 and 2 after opening, commenting on #43 and refreshing #42. Both titles updated. `trialCheck.mjs` also checks private drafts and restored selection.
- AC2 — `githubAdapter.test.ts` counts affected filtered and unfiltered inbox and Issue requests, including state transitions and pagination. Other hosts, repositories and resource kinds stay warm.
- AC3 — `githubAdapter.test.ts` exercises empty branches, linked clones, session targets and same-number PRs in a fork. `agentContext.test.ts` measures the 400 ms cold wait, shared results and stale limits.
- AC4 — `PluginPageService.test.ts` and `PluginSurface.test.tsx` control time across hide and resume. `surfaces.test.ts` covers simultaneous guests, overlapping loads, failures and tab disposal. The Electron trial waits for the regular one-minute refresh.
- AC5 — `githubAdapter.test.ts` and `PluginRegistryService.test.ts` fence late completions after writes, identity changes, clears and reactivation. `PluginPageService.test.ts` exercises deferred refresh and single dispatch during approval and execution.
- AC6 — `plugins/github/tests/build.test.ts` uses the packaged Server without a view and checks repository and viewer identity. `PluginManagerService.test.ts` verifies live MCP grants. `PluginPageService.test.ts` rejects refresh without a fresh gesture.
- AC7 — `githubAdapter.test.ts` and `surfaces.test.ts` exercise complete and partial reports, explicit refresh on the same revision and bounded retention.
- AC8 — `packages/plugin-sdk/tests/boundary/query.consumer.ts` type-checks the guide. `packages/plugin-cli/tests/vite.test.ts` builds and links a Server with the SDK peer alone. `PluginHostIntegration.test.tsx` covers host events and controls.
- AC9 — `PluginRegistryService.test.ts` isolates identical keys in two plugins, resets one active client during a delayed read and releases subscriptions on rollback, failure and deactivation.
- AC10 — `query.consumer.ts` and `packages/plugin-sdk/tests/unit/cache.test.ts` check typed snapshots and the removed loader API. The isolated Electron trial installs and activates both packaged plugins.
- AC11 — `CacheService.test.ts` covers zero TTL and expiry at the deadline alongside legacy host behavior. `pluginPersistCache.test.ts` and `PluginRegistryService.test.ts` cover restart, quota, failed writes, isolation and data retained across a clear. `turnSnapshots.test.ts` rejects a late capture and accepts the next one.
- AC12 — `gitRefReader.test.ts` and `refs.test.ts` exercise offline shared reads and checkout with local Git. `turnSnapshots.test.ts` and the Electron trial cover saving, failed writes, restart and unchanged worktrees.
- AC13 — `githubAdapter.test.ts` and `PluginPageService.test.ts` keep account-scoped stale previews out of clone authorization. `surfaces.test.ts` verifies that Clear Cache removes list preferences, preserves review links and rejects another viewer or repository.
- AC14 — `refs.test.ts` counts real Git commands for concurrent calls and a partial write. `PluginCacheBridges.test.tsx` and `VcsChangesSection.test.tsx` exercise workspace changes, clears, disable, draft and selection retention. `useDataApi.test.ts` still exercises host SWR.
