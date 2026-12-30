# Agent Note: Separate shared queries from disposable key-value entries in the plugin SDK

Status: proposed

English | [中文](2026-12-30-github-server-queries.zh.md)

## Problem

A reviewer opens PR #42 in the inbox and the session panel, starts a draft, then comments on #43. Both windows should keep their copy of #42 without fetching it again. The inbox sorted by recent activity may need to move #43 to the top. A second inbox filtered to another repository should do nothing. Refreshing #42 from either window should update both without moving the draft.

Today the code that discards cached results and the code that wakes views make those decisions independently. Each new operation has to keep both sets of rules in sync.

Two Git controls can also ask for the same local branch with the network disconnected. After an Agent turn, the Git plugin records which files changed. It can query the current branch again, but it cannot reconstruct that turn by inspecting the current branch. An author starting with `setup(ctx)` needs a clear rule for these two cases.

## Current behavior and evidence

The [two-window replay](https://github.com/CherryHQ/cherry-studio/pull/31144/artifacts/1) at `637913849407` recorded one shared detail request on open, zero for #42 after commenting on #43, and one on manual refresh. It measured detail reads only. Preserve these results as the baseline.

- The [adapter](../../../../plugins/github/src/server/githubAdapter.ts) already keys lists by their filters. Commenting on a PR clears every inbox and workspace entry. Commenting on an Issue clears every Issue list. The [RPC handlers](../../../../plugins/github/src/server/index.ts) separately emit events. The [surface provider](../../../../plugins/github/src/server/surfaces.tsx) matches inboxes by host and Issues pages by event type.
- The slot path passes `authForHost` and bypasses the workspace cache. [Agent context](../../../../plugins/github/src/server/agentContext.ts) keeps a second map and drops every workspace when the adapter's global counter changes.
- The plugin SWR bridge shares state inside one window. Its last consumers are [quick actions](../../../../src/renderer/components/plugins/versionControl/useVcsActions.ts) and the [changes section](../../../../src/renderer/components/plugins/versionControl/VcsChangesSection.tsx). Both read status. The section also reads working files. An isolated WebView has its own runtime. Neither can serve a tool call with all windows closed.
- [ServerPluginContext](../../../../packages/plugin-sdk/src/server/index.ts) exposes `ctx.memoryCache`, `ctx.persistCache` and `ctx.cache`. The [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) builds the third from the first two. [Named caches](../../../../packages/plugin-sdk/src/server/cache.ts) already load data, coalesce requests and order refreshes. The [SDK guide](../../../../packages/plugin-sdk/README.md) leaves invalidation, events and `shouldRefresh` to authors.
- The [Git branch picker](../../../../plugins/vcs/src/server/gitRefReader.ts) keeps probes and pending reads in memory. [Turn snapshots](../../../../plugins/vcs/src/server/turnSnapshots.ts) and [GitHub list preferences](../../../../plugins/github/src/server/pages.ts) use the raw persistent handle. [Review session links](../../../../plugins/github/src/server/pageAgent.ts) live in plugin storage. They determine which sessions a PR can open or delete. GitHub saves the first repository page for previews. Its workspace source rejects stale results.

## Bounded context and domain model

A **query** asks for the current answer from an authoritative source, such as a local Git checkout or GitHub. A **snapshot** records an observation at a specific time. Losing a disposable snapshot can leave a gap in history. Fetching current data must never fill that gap with invented history.

The plugin Server authorizes each read and groups equivalent requests. A **subscription** connects a live view to its queries. A **revision** tells that view to read again under its own authorization.

For GitHub, partition queries within each activation by verified host and login lifetime, including credential changes. Use an opaque identity. Keep credentials out of keys, messages and logs.

| Query | Additional identity | What can change it |
| --- | --- | --- |
| PR or Issue detail | Resource kind, normalized owner and repository, number and requested projection | A write to that item. A moving diff follows the PR. A pinned comparison keeps its exact commits. |
| Inbox or Issue list | Kind, optional repository, search, filters, sort, page size and cursor | A change that can affect membership, order, counts or displayed fields, including an item absent from the current page. |
| Workspace status | Resolved worktree, session when relevant, effective remote, head and target refs | A local change in that scope or a change to the remote PR or branch it follows. A branch with no PR still depends on PR creation. |
| PR artifacts | Repository, PR number and head SHA under the verified credential | New reports can appear for the same SHA. Preserve the [artifact rules](../../implemented/feature/2026-12-26-github-pr-artifacts.md). |
| Local Git branch and refs | Resolved checkout and the requested ref listing, including page size, search, offset and pinned ref when applicable | Checkout changes, linked worktree changes and external edits to refs. A picker may reuse an observation. A write must inspect live Git state. |
| Local Git status and working files | Resolved checkout and projection (`changes.status` or `changes.working`) | A local operation can change both even if a later step fails. Remount and focus must pick up external edits. |

## Ownership and boundaries

The host controls activation, authorization, cache clears and view lifetimes. The SDK manages an in-memory query client per activation and isolates disposable entries by plugin and namespace. Plugins choose keys, loaders, freshness and which queries a write affects. Under the [surface and page contract](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md), the host retains action bindings and approvals. Views retain drafts and selection.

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
- No cached value grants access. [MCP](../../implemented/architecture/2026-12-29-official-plugin-hosted-mcp.md) retains mount, approval, workspace, remote and viewer checks. Share only equivalent projections. A summary cannot satisfy a detail read.
- A missed notification cannot make an invalidated result fresh. A late success or failure cannot replace a newer result. Reading a revision cannot trigger another revision by itself.

## Lifecycle, failure, and recovery

1. Bind the current visible queries to the accepted page model or slot instance. Replace subscriptions on filter, tab or scope changes. Hover prefetch and one-time Agent calls leave no observer. Release on suspension, close, crash or last unsubscribe. On resume, verify identity and read the current result.
2. After a write, cancel or fence older affected loads before marking their queries stale. Revalidate active queries once. Inactive entries wait for a read. If the CLI times out after dispatch, reconcile the affected reads without replaying the write or reporting success.
3. Deliver only the latest revision through the existing [page stream](../../../../src/main/services/plugins/PageActions.ts) or slot notification. Defer page delivery during approval or execution. On a transient read failure, show retry and retain only a still-authorized result for that exact key.
4. Clear Cache advances the host epoch, cancels old loads and clears that plugin’s queries, memory entries and persisted snapshots. Keep `ctx.storage` and `ctx.secrets` intact. Rebind live readers on the same client without losing drafts. On a login or credential change, GitHub revokes affected readers and discards the previous identity’s results and previews before reuse.
5. Failed setup, abandoned staging, disable, Clear Data, uninstall and [activation replacement](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md) end the affected activation. Release its observers, timers and client even if cleanup fails. Check activation and cache epoch before committing an asynchronous snapshot, query result or revision. Keep the [existing data retention rules](../../implemented/architecture/2026-12-03-plugin-persistence.md) for each operation.
6. A missing, malformed or expired snapshot is a miss. If a write exceeds quota, report failure to the producer. A failed turn snapshot must not trigger a saved notification. A failed preview write must not turn a successful live read into a failed query.

## Falsifiable assumptions and revisit conditions

The existing revision channels should suffice. If changing a filter leaves the old list active, or an unrelated window runs a query, check the subscription lifetime and query identity first. If the packaged Server cannot fence late completions or bound retained data, keep the affected resource on its existing owner until the failing case passes.

A turn snapshot may disappear without harming the workspace. If losing a record breaks workspace ownership or removes user-authored work, classify that record as durable and move it to `ctx.storage` before retiring its previous path.

## Alternatives considered

- Bundling a client in GitHub lets it upgrade independently. It also leaves every plugin author responsible for finding a library and wiring it into host cleanup. A single client for all plugins would let one plugin inspect or invalidate another's data.
- One SWR provider or React Query client per page still needs a shared owner for other windows, slots and headless calls.
- Adding `invalidateWhere` to `ctx.cache` helps eviction but leaves a second set of event filters in charge of notifying views. A custom SDK query engine would also duplicate subscription and cancellation logic.
- Keeping `namespace.read` alongside `ctx.query` gives one read two independent expiry policies. Persisting the whole query client would restore account-scoped results that must start cold. Persist only explicitly chosen snapshots.
- Matching only the rows currently on screen misses new entries, reordered pages and state transitions. Reimplementing GitHub search locally would give incorrect answers for opaque filters.

## Proposal

**Developer entry point.** Supply the native TanStack [QueryClient](https://tanstack.com/query/latest/docs/reference/QueryClient) as `readonly query: QueryClient` on `ServerPluginContext`. The Server runs inside Cherry. A local Git command and a remote API can both be loaders. Show a shared read and an explicit snapshot side by side in the first `setup(ctx)` example and explain the choice in both properties’ JSDoc. No client construction, manifest entry or extra permission is required.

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

Keep `ctx.memoryCache` and `ctx.persistCache` private to the host. Remove the cache namespace’s `read` method, `force`, request callbacks, sequence allocation and global invalidation from the public API. Stop exporting raw handles, `createPluginCache` and loader types from the SDK Server entry. Only the host clears a plugin’s entire cache. Deleting a KV entry never schedules a query.

**SDK delivery.** The SDK declares `@tanstack/query-core` and the desktop bundles it with the [host-provided Server entry](../../../../src/main/features/plugins/package/official/link.ts). Export [QueryObserver](https://tanstack.com/query/latest/docs/reference/QueryObserver) and the `QueryClient` type from `@cherrystudio/plugin-sdk/server`. Plugins use the existing SDK peer. Keep the runtime out of the shared SDK root, Workers and pages. Query keys, clients and library types stay out of RPC, events and GenUI.

The SDK sets finite defaults for `staleTime`, `gcTime` and read retries. Plugins can tune them per resource. The host still authorizes and executes commands through the existing approval path. Queries must never trigger or replay a write.

**Subscription boundary.** Reuse [typed page calls](../../../../plugins/github/src/server/pages.ts) and [surface delivery](../../../../src/main/services/plugins/SurfacePublication.ts). The host supplies a scoped change callback and a lifetime signal for each live consumer. A request's abort signal covers only that request. The Server derives keys from validated reads and binds each returned unsubscribe function to the consumer's lifetime. Guests cannot subscribe to arbitrary keys or receive another page's results.

**Delivery.** Subscribe before taking the initial snapshot so a concurrent write cannot fall between the read and subscription. Coalesce changes for one view. Notify only when its displayed data or error changes. A revision reads the accepted result without forcing another load. Deferring a notification never delays revocation or extends an approval.

**Writes.** Select affected queries once in the Server with `invalidateQueries`. Match the verified item, related workspaces and lists whose results may change. Closing an Issue affects both open and closed lists. Invalidate all affected pages of the same search. Exclude provably unrelated hosts, repositories and resource kinds. If the target is incomplete, widen only within the known scope. Keep typed events for independent consumers such as Git's session target change. GitHub's own views do not also refetch on a mutation event.

**Native version control.** Git shares `changes.status` and `changes.working` through the same activation client. Controls subscribe to workspace changes before reading through typed RPC. Each mounted control owns its presentation and request lifetime. On activation, workspace change or unmount, drop the old subscription and reject its late replies. On return, read current Git state. Keep commit text and selected paths across refreshes. Invalidate both projections for the affected checkout before publishing a change, including a commit followed by a failed push. Leave other checkouts warm.

**Refresh.** Keep the existing buttons and [gesture check](../../../../src/main/services/plugins/PluginPageService.ts). Refresh the current validated query and optional focused item once. The page cannot request `force`. Recheck stale data on focus or reconnect. Keep the [one-minute slot refresh](../../../../src/renderer/services/SurfaceViews.ts) and coalesce it with visible page checks. The host supplies visibility and scheduling because [server environments](https://github.com/TanStack/query/blob/main/packages/query-core/src/queryObserver.ts) do not run browser refetch timers. Preserve existing capacity limits and stop background work for inactive views.

## Compatibility and migration

This changes the [Server context](../../implemented/architecture/2026-12-02-plugin-module-boundaries.md). Ship the unreleased SDK, host lifecycle and Git and GitHub packages together. Remove raw handles and the old loader once all callers have moved, including standalone adapter tests. Keep one contract without aliases or a fallback client. For released hosts, follow the [SDK compatibility rules](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md) and declare the required host range.

Migrate one resource family at a time from the [current cache](../../implemented/architecture/2026-12-26-plugin-cache-consistency-model.md) and [Git and GitHub projections](../../implemented/feature/2026-12-03-git-github-plugins.md). Remove its old cache and duplicate refresh triggers in the same change.

- **GitHub queries.** Share the inbox, Issues, details, artifacts and workspace status through `ctx.query`. Derive Agent context from the matching workspace query. Preserve the 400 ms cold wait, 60 s freshness and 10 min stale limit. Never carry a fallback across an identity change or explicit invalidation.
- **Repository picker.** Query live pages. Save only a validated first-page preview in `ctx.cache` for up to 24 hours, scoped to the verified viewer, host, repository root and limit. Recheck local clone state. Mark restored previews stale until a live read succeeds. Only a fresh, account-checked result can issue a workspace choice.
- **GitHub pages.** Save list preferences by account and route in a persistent `ctx.cache` namespace. Keep the account and PR association in `ctx.storage` alongside the review session metadata. Check the link before opening or deleting a session. A confirmed missing session removes its link. A temporary read failure preserves it for retry.
- **Local Git.** Move the branch picker’s shared probes and ref lists to `ctx.query`. Preserve the five-second list freshness and four-workspace bound. Recheck Git before modifying a checkout. Save per-turn tree IDs and change summaries through persistent `ctx.cache`, scoped by checkout and session. The host keeps worktree ownership. Plugin settings and target branches stay in `ctx.storage`.

When both native readers use the Server, retire `usePluginQuery`, `useHostPluginQuery`, `PluginQueryHostManager`, the plugin-only SWR provider, its types and its event-to-cache refresh logic. Keep the shared event transport for independent consumers and the host’s own SWR uses such as `useDataApi`. A second renderer query cache would split ownership across windows again.

Compare each packaged change against the baseline. Keep React views, Worker layout, typed RPC, authentication and user settings. Update the SDK guide, [plugin reference](../../../../docs/dev/references/plugin/README.md) and affected decisions when implementation ships.

## Acceptance criteria

- AC1 — In two windows on #42, opening both costs one detail load, commenting on #43 costs zero #42 loads, and refreshing #42 once updates both with one load. The private draft and selection survive. (verification: packaged Electron replay)
- AC2 — A write in repository A updates affected filtered and unfiltered lists, including both sides of an Issue close and displaced pagination. An unrelated repository B, another host and the other resource kind incur zero extra list loads. (verification: GitHub adapter request counters)
- AC3 — Creating a PR updates a previously empty branch and its matching clones. Changing one session's target leaves unrelated sessions and Agent summaries warm. A slow first Agent read respects the cold wait. (verification: workspace and Agent integration)
- AC4 — A hidden or released view starts no periodic reads. Returning after expiry picks up external changes. A write during the initial read reaches both windows. Closing one window mid-read preserves the other. Revision delivery settles without a refresh loop. (verification: Electron with controlled time)
- AC5 — A late success or error after a write, cache clear, credential change or activation replacement cannot surface stale data. A timed-out write runs once. An approval defers updates without executing twice. (verification: delayed CLI and page lifecycle tests)
- AC6 — An authorized MCP call works with all views closed. A revoked mount, changed repository or wrong account cannot use a warm result. Page requests cannot bypass refresh authorization. (verification: MCP and page integration)
- AC7 — Two views reuse a complete artifact list for the same verified revision. A partial failure preserves it, a manual refresh finds a new report on the same SHA, and browsing past capacity keeps retained entries bounded. (verification: artifact and cache tests)
- AC8 — Following the SDK guide, an author can use `ctx.query` from a typed `setup(ctx)` and subscribe through the Server entry. The example type-checks and runs as a packaged plugin with no direct TanStack dependency, bundled copy or extra host import. The page receives only the revision for invalidation. Git controls retain their existing refresh behavior. (verification: SDK example, package build and host integration)
- AC9 — Two plugins using the same key load independently. Clearing one during a read refreshes only its active consumers once. Failed setup or discarded staging leaves no active subscription. Reactivation starts with cold queries and receives no previous result, error or notification. (verification: registry lifecycle tests with delayed reads and controlled time)
- AC10 — An SDK consumer can store and retrieve a typed snapshot without running a loader. The public types and packaged Server expose neither raw handles nor cache loaders. Git and GitHub build and activate through this contract alone. (verification: positive and negative SDK type fixtures and packaged activation)
- AC11 — Only unexpired persistent entries survive restart. Expiry, deletion, namespace clear and a rejected replacement cannot resurrect an older value. Clear Cache during capture blocks the late write. The next capture succeeds. Settings, worktree bindings, secrets and other plugins remain intact. Plugin memory entries expire at the deadline, including a zero TTL. Rollback and deactivation release the scope. Existing host expiry rules stay intact. (verification: host cache, registry and disk tests covering scope isolation, expiry boundaries, restart, quota failure and delayed writes)
- AC12 — Without a network, two pickers share a local branch read. After checkout both show the new branch. Reopening the same session restores its turn snapshots. A failed save sends no success notification. Clearing snapshots leaves the checkout untouched. (verification: real Git fixture and turn hook tests)
- AC13 — On restart only the matching viewer can see a stale first-page preview. It cannot authorize a clone. Logging out or changing accounts removes it. A live refresh replaces it. List preferences and linked sessions return only for the right account. Clear Cache removes the list preferences and preserves both the review session and its link. Another account or PR cannot use that link. (verification: repository picker, workspace and review page integration)
- AC14 — Two native controls and a second window share concurrent status reads for one checkout. A partial write refreshes that checkout’s status and files once per projection. Another checkout incurs no extra read. Switching workspaces, remounting or returning after an external edit reads current state. Old replies after Clear Cache or disable cannot overwrite it. The commit draft and file choices survive refresh. The plugin-only SWR bridge is gone and ordinary host SWR still works. (verification: Git RPC counters, native control lifecycle and host data tests)

## Risks

The SDK now owns the compatibility cost of the native API. Test an already packaged consumer when upgrading the library. A broad search may still need several pages reloaded. Count list, workspace and detail requests separately. Exercise concurrent windows and a slow network to catch duplicate loads from timers and observers.
