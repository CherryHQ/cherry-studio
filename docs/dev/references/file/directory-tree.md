---
description: Live directory-tree snapshots, watcher mutations, IpcApi ownership, and renderer mirror lifecycle
sources:
  - src/main/services/file/tree
  - src/main/services/file/observation
  - src/main/services/file/watcher.ts
  - src/shared/utils/file/tree.ts
  - src/shared/ipc/schemas/file.ts
  - src/renderer/hooks/useDirectoryTree.ts
  - src/renderer/services/DirectoryTreeSession.ts
---

# Directory Tree Architecture

The directory-tree primitive builds a snapshot of an arbitrary directory and keeps a renderer-side
mirror current with filesystem events. It is runtime state: no tree node is stored in SQLite and no
`FileEntry` is created.

Current consumers include Notes, note import/reference views, agent system-workspace state, and the
artifact file tree.

## 1. Positioning

`DirectoryTreeBuilder` owns one in-memory tree, its absolute-path index, initial scan, and an
observation lease. `DirectoryTreeManager` owns builder sharing and renderer consumers.
`DirectoryTreeSession` owns the renderer mirror and snapshot-to-stream handshake; both
`useDirectoryTree` and lazy artifact directories use that session implementation.
[File observation](./file-observation.md) owns the native watchers independently of tree visibility.

The primitive is separate from FileManager because its identity and lifecycle differ:

- a node is identified by its current path, not a persistent entry ID;
- the complete tree is rebuilt from disk;
- a tree projection exists only while a tree consumer needs it; other file consumers can keep observing;
- filesystem changes update the tree but do not register managed entries.

### 1.1 Relationship to DirectoryWatcher

`FileObservationService` acquires native watchers through its private `WatchScope` helper. One
service-owned Node Worker runs the native watcher operations, including synchronous closure. The
builder receives the service explicitly from the manager, runs a bounded initial scan first, and
only acquires a compatible observation scope when the scan stays within watch budgets. After the
watcher becomes ready, the builder reconciles the tree against the scan-to-watch window and flushes
buffered watcher events. It releases the lease when disposed and never creates a native watcher.

Chokidar reports a filesystem rename as `unlink` plus `add`. The generic watcher does not provide
rename detection. Identity-preserving `renamed` mutations only come from the explicit
`file.tree.rename` request described below.

## 2. Module Layout

```text
src/main/services/file/
├── observation/
│   ├── FileObservationService.ts
│   └── WatchScope.ts
├── watcher.ts                    # Main adapter and shared worker host
├── watcherProtocol.ts            # private worker messages and structured filters
├── watcherWorker.ts              # worker entry and scope routing
├── nativeWatcher.ts              # chokidar handles, filtering and fallback
└── tree/
    ├── builder.ts                 # scan, tree/index mutation, observation lease
    ├── DirectoryTreeManager.ts    # shared builders and per-window consumers
    ├── gitignore.ts               # shared ignore predicate/default ripgrep globs
    └── search.ts                  # directory listing and fuzzy search

src/shared/utils/file/tree.ts      # options, DTOs, mutation types, TreeNode classes
src/shared/ipc/schemas/file.ts     # file.tree.* request/event contracts
src/renderer/hooks/useDirectoryTree.ts # React subscription
src/renderer/services/DirectoryTreeSession.ts # retained mirror and handoff
```

### 2.1 Shared Contract

The shared tree module contains only serializable shapes and pure path/tree operations, so main and
renderer use the same `TreeNode`, `TreeFile`, `TreeDir`, and `TreeDirRoot` behavior.

### 2.2 Dependency Boundary

The builder and manager do not import `@main/data`. The tree is reconstructed from filesystem state
and communicates through shared DTOs; persistent Notes metadata and other domain state are joined
by their owning consumers.

## 3. Building a Tree

`createDirectoryTree(rootPath, options, observations)` is asynchronous and follows a **scan-first,
watch-gate** lifecycle:

1. Run a bounded initial scan first:
   - When `maxDepth === 1` (the default shallow mode), enumerate direct entries with
     `fs.promises.readdir(..., { withFileTypes: true })` without spawning ripgrep.
   - When `maxDepth > 1`, run bounded ripgrep/directory enumeration with hard depth, entry,
     timeout, and stat-concurrency ceilings.
2. Attach a native watcher only when `watch !== false`, the root (and its resolved symlink target,
   when the selected root itself is a symlink) is not a filesystem root (`isFilesystemRootPath`),
   the initial scan was not truncated, and—for subtree trees (`maxDepth > 1`)—the discovered
   directory count is within `DIRECTORY_TREE_WATCH_MAX_DIRS` (500). Shallow trees (`maxDepth === 1`)
   use single-directory `depth: 0` watching and are not gated by `DIRECTORY_TREE_WATCH_MAX_DIRS`.
   Filesystem roots degrade automatically to static snapshots (`coverage: 'static'`). If watcher
   readiness fails or times out, the builder closes the watcher and degrades `coverage` to
   `'degraded'` while keeping the initial snapshot usable.
3. Once the watcher is ready, run a bounded post-ready reconciliation scan while buffering live
   watcher events, then flush the buffered events so mutations landing in the scan-to-watch window
   are reflected before `createDirectoryTree` resolves.

### 3.1 Options

| Option | Default | Behavior |
|---|---|---|
| `extensions` | all files | Case-insensitive allowlist; values with or without a leading dot are accepted |
| `respectGitignore` | `true` | Loads the root `.gitignore` for the builder's post-scan and watcher predicates |
| `includeHidden` | `false` | Includes dotfiles/directories when enabled |
| `withStats` | `false` | Adds `mtime` and `birthtime` to scanned/watched child nodes; file `change` then emits `updated` |
| `maxDepth` | `1` (hard cap `16`) | Limits initial scan and watcher recursion (`1` uses direct `readdir` + chokidar `depth: 0`) |
| `maxEntries` | `10_000` (hard cap `25_000`) | Caps initial scan entries; hitting the cap marks `truncated: true` and skips recursive watching |
| `watch` | `true` | Attaches a live watcher after the scan when within budget; set `false` for static snapshots |
| `watchMissingRoot` | `false` | Represents an absent root as empty and watches its nearest existing ancestor for creation |

Notes passes `.md`, `respectGitignore: false`, `withStats: true`, and `maxDepth: 12`. Agent
workspace consumers use the default shallow depth (`maxDepth: 1`) and `watchMissingRoot` where
their app-owned directory may be created lazily.

### 3.2 Dispose Grace Window

When a shared builder loses its last consumer, `DirectoryTreeManager` waits 500 ms before closing
it. A replacement mounted in the same React commit can acquire the still-warm builder and cancel
the timer instead of paying for another scan and watcher.

### 3.3 Ignore Coordination

`gitignore.ts` owns the default exclusions used by both ripgrep arguments and the chokidar
predicate. They include common dependency/build/editor directories and OS metadata; `.git` is
force-excluded. When `respectGitignore` is enabled, user rules are added after defaults for the
builder predicate, then `.git` is re-applied so it cannot be unignored.

Notes, chat note references, and the knowledge base note picker set `respectGitignore: false`
so locally ignored notes appear when the notebook opens. The initial ripgrep scan uses
`--no-ignore` for these trees and still applies its default exclusion globs and hidden-file policy.

The builder checks the predicate again after the initial scan and on every watcher event. Extension
filtering remains a builder rule because directories must stay present even when their files are
filtered.

### 3.4 Node Ordering and Identity

The initial tree is sorted folders-first, then by numeric-aware basename. Later mutations update
the child record in event order; consumers that require a sorted presentation re-sort their
projection when `version` changes.

`TreeDir` stores children by basename and the builder also keeps an absolute-path map. An explicit
rename mutates the same node object, repoints its parent key, cascades directory descendant paths,
and rekeys the map. This is why the shared classes, rather than plain nested DTOs, back both mirrors.

## 4. IpcApi Contract

| Route/event | Purpose |
|---|---|
| `file.tree.create` | Acquire a tree consumer and return `{ treeId, revision, snapshot }` |
| `file.tree.activate` | Confirm the renderer listener is installed and flush buffered mutations |
| `file.tree.dispose` | Release one consumer |
| `file.tree.rename` | Apply an already-completed same-parent filesystem rename to the mirror |
| `file.tree.mutation` | Directed main-to-renderer mutation stream |

### 4.1 Snapshot-to-Stream Handshake

A new consumer starts in a pending phase. Main captures the snapshot revision and buffers mutations
until the renderer:

1. receives the snapshot;
2. reconstructs and indexes its mirror;
3. subscribes to `file.tree.mutation`;
4. calls `file.tree.activate` with the snapshot revision.

Activation sends buffered mutations before it returns. The pending queue is capped at 1,000
events; overflow disposes that consumer. `DirectoryTreeSession` retries a refused activation with a
fresh snapshot up to three times.

Each push carries a monotonic revision. The renderer ignores duplicates, but a gap is terminal for
that mirror: it releases the tree and reports an error rather than displaying a silently stale
snapshot.

### 4.2 Mutation Shapes

The shared `TreeMutationEvent` union is:

- `added`: path, kind, basename, parent path, and optional stats;
- `removed`: path;
- `updated`: path and stats. With `withStats` enabled, a watched `change` emits it when stats are
  available. A watched `add` or `addDir` emits it when it fills in or changes an existing node's stats;
- `status`: `stale` or `unavailable` coverage, requiring a new baseline;
- `renamed`: old path, new path, and basename, only from explicit rename coordination.

Events are not batched. Callers doing expensive derived work should manage that cost in their
presentation layer.

### 4.3 Ownership

The request handler resolves the caller's managed window: its `WindowId` and its `WebContents`.
Follow-up operations verify that the calling window owns the `treeId`; the ID alone is not treated
as authority. Mutation events are sent only to the owning WebContents, not broadcast to all windows.

### 4.4 Explicit Rename

`file.tree.rename` does not rename anything on disk. Its caller must complete the filesystem rename
first, then pass `treeId`, `oldPath`, and a validated `newName`. The manager resolves the new path
inside the old parent, so cross-parent moves are not expressible.

For a successful visible rename, the builder moves the same node to the destination and emits one
`renamed` mutation. Its path map makes the follow-up chokidar `unlink`/`add` pair leave membership
unchanged. With `withStats`, the destination add can refresh the node's stats. The builder processes
subsequent watcher events on either path normally, so an observed add after recreating the source
adds a new node. If chokidar already removed the source node, the request returns `false` and
ordinary remove/add events keep the tree correct with a new node at the destination.

## 5. Builder Sharing

Each create request receives its own `treeId`, but the manager shares one builder for equal
normalized `(rootPath, options)`. Option keys and extension-array order are canonicalized for the
dedupe key, and concurrent creates share the same in-flight build.

`file.tree.create` accepts an optional `refresh` flag. It retires the cached shared projection, marks other consumers stale so they reacquire a baseline, and scans the requested scope again. Recreating a subscription without this flag can reuse a warm cached projection.

`DirectoryTreeSession.refresh()` coalesces explicit requests and reacquires the snapshot/activation handoff. It retains the displayed snapshot during that request and after failure. The artifact model refreshes the root and retained lazy-directory sessions, reruns an active search, and keeps expansion, selection and query ownership in the caller. The command does not force a whole-workspace recursive scan or reload an open editor.

## 6. Resource Lifecycle

When WindowManager destroys the owning managed window (`onWindowDestroyed`), all of its tree IDs
are released; pool release and singleton hide keep the window alive and release nothing. Service
shutdown disposes every consumer and awaits watcher closure. The last-consumer grace window is
described in §3.2.

## 7. Failure Behavior

- An unreadable root, missing ripgrep binary, or watcher setup failure rejects tree creation.
- With `watchMissingRoot`, `ENOENT` for the root is an empty valid state; other errors still fail.
- A watcher error or system resume emits a `status` mutation with `unavailable` or `stale` coverage
  before disposing the builder. The renderer releases the obsolete stream and takes a new snapshot.
  Activation has at most three attempts; a failed recovery leaves an error, and focus/visibility return retries.
- Shutdown during an in-flight create maps `DirectoryTreeStoppedError` to a domain IpcError so the
  renderer can stop quietly.

## 8. Renderer Hook

`useDirectoryTree(rootPath, options?, onMutation?)` returns:

- `root`, `isLoading`, and `error`;
- `version`, incremented when a mutation changes the mirror;
- `treeId` after successful activation;
- `getNode(path)` backed by the mirror's path map.

The root object mutates in place, so derived React values must depend on `version`. A side consumer
that must observe every mutation uses the hook's `onMutation` callback; subscribing later with the
published `treeId` can miss mutations flushed during activation.

The hook retains one directory session per root. Activity suspension unsubscribes React immediately,
so mutations update the mirror without scheduling view projections. The IPC stream remains active
for a ten-second idle grace period, matching the artifact tree's lazy watcher retention. Returning
within that period with the same root reuses the mirror and tree ID; after release, returning takes
a fresh snapshot. A visible root change immediately retires the previous session, including an
in-flight create. While hidden, a root change leaves the previous session alive until the original
idle deadline or visibility resumes, whichever comes first. Further hidden root changes do not
extend that deadline or create new native consumers. On resume, the hook loads the current root.
Unmounts release after the same bounded grace period; closing the renderer releases native consumers
through `DirectoryTreeManager`. There is no persistent cache or always-on directory watcher.

The `onMutation` callback remains a business-side subscription during the grace period, including
activation replay and brief Activity suspension. Once the hook renders a different root, events
from the previous root are no longer forwarded to that callback. Rendering and expensive projections
belong to React subscribers; callbacks that need filesystem events must not be conditional on view visibility.
Revision gaps retire the old stream and trigger a fresh snapshot; callbacks from the retired stream are ignored.
Lazy artifact directories replace their children from these snapshots instead of merging an independent listing cache.

Options are sampled when a root mounts. Changing the options object while `rootPath` is unchanged
does not rebuild the tree.

## 9. Boundaries

The tree is a filesystem mirror, not the owner of business metadata. Notes, for example, projects
the tree into its renderer model and overlays sparse note-table state such as starred/expanded
metadata there. Other consumers likewise own selection, sorting, lazy projection, and domain rules.

Do not add SQLite access to the builder, persist tree nodes, or infer `FileEntry` ownership from a
path appearing in a tree.

## 10. Verification Map

| Concern | Tests |
|---|---|
| Tree classes and serialization | `src/main/services/file/tree/__tests__/TreeNode.test.ts` |
| Initial scan and watcher mutation | `src/main/services/file/tree/__tests__/builder.test.ts` |
| Sharing, ownership, activation, teardown | `src/main/services/file/tree/__tests__/DirectoryTreeManager.test.ts`, `DirectoryTreeManager.protocol.test.ts` |
| Renderer handshake and mirror updates | `src/renderer/hooks/__tests__/useDirectoryTree.test.tsx` |
| IpcApi routing | `src/main/ipc/handlers/__tests__/file.test.ts` |
