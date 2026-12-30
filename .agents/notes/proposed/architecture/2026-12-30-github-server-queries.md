# Agent Note: Provide server queries through the plugin SDK and share GitHub reads

Status: proposed

English | [中文](2026-12-30-github-server-queries.zh.md)

## Problem

A reviewer opens PR #42 in the inbox and the session panel, starts a draft, then comments on #43. Both windows should keep their copy of #42 without fetching it again. The inbox sorted by recent activity may need to move #43 to the top. A second inbox filtered to another repository should do nothing. Refreshing #42 from either window should update both without moving the draft.

Today the code that discards cached results and the code that wakes views make those decisions independently. Each new operation has to keep both sets of rules in sync.

An author starting with `setup(ctx)` also needs to know where to put a shared read. If the answer lives only inside GitHub, the next plugin has to rediscover how to share requests, respond to Clear Cache and release subscriptions on disable.

## Current behavior and evidence

The [two-window replay](https://github.com/CherryHQ/cherry-studio/pull/31144/artifacts/1) at `637913849407` recorded one shared detail request on open, zero for #42 after commenting on #43, and one on manual refresh. It measured detail reads only. Preserve these results as the baseline.

- The [adapter](../../../../plugins/github/src/server/githubAdapter.ts) already keys lists by their filters. Commenting on a PR clears every inbox and workspace entry. Commenting on an Issue clears every Issue list. The [RPC handlers](../../../../plugins/github/src/server/index.ts) separately emit events. The [surface provider](../../../../plugins/github/src/server/surfaces.tsx) matches inboxes by host and Issues pages by event type.
- The slot path passes `authForHost` and bypasses the workspace cache. [Agent context](../../../../plugins/github/src/server/agentContext.ts) keeps a second map and drops every workspace when the adapter's global counter changes.
- [Host SWR](../../../../src/renderer/services/plugins/pluginUiQuery.ts) shares state inside one window. An isolated WebView has its own runtime. Neither can serve a tool call with all windows closed.
- [ServerPluginContext](../../../../packages/plugin-sdk/src/server/index.ts) offers `ctx.cache` for named caches. The [SDK guide](../../../../packages/plugin-sdk/README.md) asks authors to coordinate invalidation, events and `shouldRefresh` themselves. The [registry](../../../../src/main/services/plugins/PluginRegistryService.ts) already creates a context per activation and tracks cache clears.

## Bounded context and domain model

GitHub owns remote facts. The GitHub Server resolves what the caller may read and groups equivalent reads into one **query**. A **subscription** connects a live view to the queries it currently displays. A **revision** tells that view to read again under its own authorization.

Within an activation, partition each query by the verified host and login lifetime, including credential changes. Use an opaque identity. Keep credentials out of keys, messages and logs.

| Query | Additional identity | What can change it |
| --- | --- | --- |
| PR or Issue detail | Resource kind, normalized owner and repository, number and requested projection | A write to that item. A moving diff follows the PR. A pinned comparison keeps its exact commits. |
| Inbox or Issue list | Kind, optional repository, search, filters, sort, page size and cursor | A change that can affect membership, order, counts or displayed fields, including an item absent from the current page. |
| Workspace status | Resolved worktree, session when relevant, effective remote, head and target refs | A local change in that scope or a change to the remote PR or branch it follows. A branch with no PR still depends on PR creation. |
| PR artifacts | Repository, PR number and head SHA under the verified credential | New reports can appear for the same SHA. Preserve the [artifact rules](../../implemented/feature/2026-12-26-github-pr-artifacts.md). |

## Ownership and boundaries

The host controls activation, authorization, cache clears and view lifetimes. The SDK provides and disposes one in-memory query client per plugin activation. Each plugin defines its keys, loaders, freshness and the effect of each write. GitHub is the first consumer. Under the [surface and page contract](../../implemented/architecture/2026-12-27-plugin-ui-surfaces.md), the host retains action bindings and approvals. Views retain drafts and selection.

```mermaid
flowchart LR
  View["Slot or WebView"] -->|read| Host["Host authorization"]
  Host -->|scoped read| Server["GitHub Server"]
  Agent["Agent context or MCP"] -->|authorized one-time read| Server
  Write["GitHub write"] -->|changed item| Server
  Git["Git branch event"] -->|workspace and session| Server
  Server -->|read, observe, invalidate| Client["SDK ctx.query per activation"]
  Lifecycle["Host activation and cache epoch"] -->|create, clear, dispose| Client
  Client -->|run plugin loader once| Remote["Git or GitHub"]
  Client -->|changed result| Server
  Server -->|notify affected reader| Host
  Host -->|revision| View
```

## Invariants

- Two plugins or two activations of one plugin can use identical keys without sharing results, requests or notifications. A resource has one cache owner. Query results stay in memory and never double as entries in `ctx.cache`.
- One result and at most one current load per equivalent query. Each caller passes its own access checks before reuse and before delivery. Closing one consumer cannot cancel a read another still needs.
- No cached value grants access. [MCP](../../implemented/architecture/2026-12-29-official-plugin-hosted-mcp.md) retains mount, approval, workspace, remote and viewer checks. Share only equivalent projections. A summary cannot satisfy a detail read.
- A missed notification cannot make an invalidated result fresh. A late success or failure cannot replace a newer result. Reading a revision cannot trigger another revision by itself.

## Lifecycle, failure, and recovery

1. Bind the current visible queries to the accepted page model or slot instance. Replace subscriptions on filter, tab or scope changes. Hover prefetch and one-time Agent calls leave no observer. Release on suspension, close, crash or last unsubscribe. On resume, verify identity and read the current result.
2. After a write, cancel or fence older affected loads before marking their queries stale. Revalidate active queries once. Inactive entries wait for a read. If the CLI times out after dispatch, reconcile the affected reads without replaying the write or reporting success.
3. Deliver only the latest revision through the existing [page stream](../../../../src/main/services/plugins/PageActions.ts) or slot notification. Defer page delivery during approval or execution. On a transient read failure, show retry and retain only a still-authorized result for that exact key.
4. Clear Cache advances the host epoch. The SDK cancels old loads and empties the affected client's cache. Rebind active readers on the same client under the new epoch without losing drafts. On observed login or credential change, GitHub revokes affected readers and removes that identity's results before reuse.
5. Failed setup, abandoned staging, disable, Clear Data, uninstall and [activation replacement](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md) end the affected activation. Release its observers, timers and client even if plugin cleanup fails. Check the activation and epoch before publishing a result or revision. A late completion cannot reach a successor even if cancellation fails.

## Falsifiable assumptions and revisit conditions

The existing revision channels should suffice. If changing a filter leaves the old list active, or an unrelated window runs a query, check the subscription lifetime and query identity first. If the packaged Server cannot fence late completions or bound retained data, keep the affected resource on its existing owner until the failing case passes.

## Alternatives considered

- Bundling a client in GitHub lets it upgrade independently. It also leaves every plugin author responsible for finding a library and wiring it into host cleanup. A single client for all plugins would let one plugin inspect or invalidate another's data.
- One SWR provider or React Query client per page still needs a shared owner for other windows, slots and headless calls.
- Adding `invalidateWhere` to `ctx.cache` helps eviction but leaves a second set of event filters in charge of notifying views. A custom SDK query engine would also duplicate subscription and cancellation logic.
- Matching only the rows currently on screen misses new entries, reordered pages and state transitions. Reimplementing GitHub search locally would give incorrect answers for opaque filters.

## Proposal

**Developer entry point.** Add `readonly query: QueryClient` to `ServerPluginContext`. Every Server gets the native TanStack [QueryClient](https://tanstack.com/query/latest/docs/reference/QueryClient) through `setup(ctx)`. Use `ctx.query` for shared asynchronous reads and `ctx.cache` for explicitly managed entries such as the persistent repository picker. Put that guidance in both properties' JSDoc and the first Server example in the SDK guide. No client construction, manifest entry or extra permission is required.

In an authorized handler, reuse the same plugin-defined key and loader for a one-time read and a live view. The loader uses the query's cancellation signal. After a confirmed write, invalidate the affected queries.

```ts
import { QueryObserver } from '@cherrystudio/plugin-sdk/server'

const client = ctx.query
const options = { queryKey: detailKey, queryFn: loadDetail }
const read = () => client.query(options)
const subscribe = () => new QueryObserver(client, options).subscribe(onResult)
const invalidate = () => client.invalidateQueries({ queryKey: detailKey, exact: true })
```

**SDK delivery.** The SDK declares `@tanstack/query-core` and the desktop bundles it with the [host-provided Server entry](../../../../src/main/features/plugins/package/official/link.ts). Export [QueryObserver](https://tanstack.com/query/latest/docs/reference/QueryObserver) and the `QueryClient` type from `@cherrystudio/plugin-sdk/server`. Plugins use the existing SDK peer. Keep the runtime out of the shared SDK root, Workers and pages. Query keys, clients and library types stay out of RPC, events and GenUI.

The SDK sets finite defaults for `staleTime`, `gcTime` and read retries. Plugins can tune them per resource. The host still authorizes and executes commands through the existing approval path. Queries must never trigger or replay a write.

**Subscription boundary.** Reuse [typed page calls](../../../../plugins/github/src/server/pages.ts) and [surface delivery](../../../../src/main/services/plugins/SurfacePublication.ts). The host supplies a scoped change callback and a lifetime signal for each live consumer. A request's abort signal covers only that request. The Server derives keys from validated reads and binds each returned unsubscribe function to the consumer's lifetime. Guests cannot subscribe to arbitrary keys or receive another page's results.

**Delivery.** Subscribe before taking the initial snapshot so a concurrent write cannot fall between the read and subscription. Coalesce changes for one view. Notify only when its displayed data or error changes. A revision reads the accepted result without forcing another load. Deferring a notification never delays revocation or extends an approval.

**Writes.** Select affected queries once in the Server with `invalidateQueries`. Match the verified item, related workspaces and lists whose results may change. Closing an Issue affects both open and closed lists. Invalidate all affected pages of the same search. Exclude provably unrelated hosts, repositories and resource kinds. If the target is incomplete, widen only within the known scope. Keep typed events for independent consumers such as Git's session target change. GitHub's own views do not also refetch on a mutation event.

**Refresh.** Keep the existing buttons and [gesture check](../../../../src/main/services/plugins/PluginPageService.ts). Refresh the current validated query and optional focused item once. The page cannot request `force`. Recheck stale data on focus or reconnect. Keep the [one-minute slot refresh](../../../../src/renderer/services/SurfaceViews.ts) and coalesce it with visible page checks. The host supplies visibility and scheduling because [server environments](https://github.com/TanStack/query/blob/main/packages/query-core/src/queryObserver.ts) do not run browser refetch timers. Preserve existing capacity limits and stop background work for inactive views.

## Compatibility and migration

Ship the SDK entry and host lifecycle together before distributing a package that requires `ctx.query`. Follow the [host SDK compatibility rules](../../implemented/architecture/2026-12-29-official-plugin-online-updates.md) for released hosts. Keep a single path for the unreleased contract. Packages that use only `ctx.cache` keep working.

Migrate the GitHub reads in the [cache decision](../../implemented/architecture/2026-12-26-plugin-cache-consistency-model.md) and [GitHub projections](../../implemented/feature/2026-12-03-git-github-plugins.md). Keep the host's SWR bridge, persistent repository picker, authentication and other plugins unchanged. Derive Agent context from the matching workspace query. Preserve the 400 ms cold wait, 60 s freshness and 10 min stale limit. Never carry a fallback across an identity change or explicit invalidation.

Move one resource family at a time. Remove its old cache and duplicate refresh triggers in the same change. Compare the packaged result against the baseline before retiring each path. Keep existing React views, Worker layout, typed RPC and user settings. Update the [plugin reference](../../../../docs/dev/references/plugin/README.md) when the change ships.

## Acceptance criteria

- AC1 — In two windows on #42, opening both costs one detail load, commenting on #43 costs zero #42 loads, and refreshing #42 once updates both with one load. The private draft and selection survive. (verification: packaged Electron replay)
- AC2 — A write in repository A updates affected filtered and unfiltered lists, including both sides of an Issue close and displaced pagination. An unrelated repository B, another host and the other resource kind incur zero extra list loads. (verification: GitHub adapter request counters)
- AC3 — Creating a PR updates a previously empty branch and its matching clones. Changing one session's target leaves unrelated sessions and Agent summaries warm. A slow first Agent read respects the cold wait. (verification: workspace and Agent integration)
- AC4 — A hidden or released view starts no periodic reads. Returning after expiry picks up external changes. A write during the initial read reaches both windows. Closing one window mid-read preserves the other. Revision delivery settles without a refresh loop. (verification: Electron with controlled time)
- AC5 — A late success or error after a write, cache clear, credential change or activation replacement cannot surface stale data. A timed-out write runs once. An approval defers updates without executing twice. (verification: delayed CLI and page lifecycle tests)
- AC6 — An authorized MCP call works with all views closed. A revoked mount, changed repository or wrong account cannot use a warm result. Page requests cannot bypass refresh authorization. (verification: MCP and page integration)
- AC7 — Two views reuse a complete artifact list for the same verified revision. A partial failure preserves it, a manual refresh finds a new report on the same SHA, and browsing past capacity keeps retained entries bounded. (verification: artifact and cache tests)
- AC8 — Following the SDK guide, an author can use `ctx.query` from a typed `setup(ctx)` and subscribe through the Server entry. The example type-checks and runs as a packaged plugin with no direct TanStack dependency, bundled copy or extra host import. The page receives only the revision for invalidation. Git controls retain their existing refresh behavior. (verification: SDK example, package build and host integration)
- AC9 — Two plugins using the same key load independently. Clearing one during a read refreshes only its active consumers once. Failed setup or discarded staging leaves no active subscription. Reactivation starts cold and receives no previous result, error or notification. (verification: registry lifecycle tests with delayed reads and controlled time)

## Risks

The SDK now owns the compatibility cost of the native API. Test an already packaged consumer when upgrading the library. A broad search may still need several pages reloaded. Count list, workspace and detail requests separately. Exercise concurrent windows and a slow network to catch duplicate loads from timers and observers.
