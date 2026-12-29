---
description: Guard and recovery semantics for Knowledge add, delete, reindex, and embedding-enable operations
sources:
  - src/main/features/knowledge/ingestion
  - src/main/features/knowledge/tasks
  - src/main/data/services/KnowledgeItemService.ts
---

# Knowledge Operation Guards

This document records the guard and recovery semantics for the caller-facing
Knowledge mutation operations:

- `addItems`
- `deleteItems`
- `reindexItems`
- `enableEmbeddingModel`

The operations intentionally do not share one generic validation pipeline. They share small guards where the semantics match, but each operation keeps its own explicit flow because their state transitions and enqueue-failure behavior are different.

## Shared Helpers

### `assertBaseCanRunRuntimeOperation`

Used by operations that create or rebuild runtime work on an existing base.

- `addItems`: rejects `failed` bases.
- `reindexItems`: rejects `failed` bases.
- `deleteItems`: does not use this guard. Deleting a failed base's items must remain possible so callers can clean up recoverable or partially migrated data.

### `KnowledgeItemService.getOutermostSelectedItemIds`

Used by subtree id-based operations: `deleteItems` and `reindexItems`.

- De-duplicates input item ids.
- Loads each selected item.
- Rejects items that do not belong to the requested `baseId`.
- Removes selected descendants when their selected ancestor is already present.
- Prevents the same subtree from being deleted or reindexed more than once in a single request.

This helper is not used by `addItems` because `addItems` receives new item payloads, not persisted item ids.

### Subtree Status Reconciliation

Any non-delete subtree status update must reconcile parent containers outside the updated subtree. For example, if a child subtree is marked `failed` after a scheduling failure, the parent directory must also be recalculated so it does not remain `processing` without active work.

Subtree membership must be resolved in the same serialized write transaction as the status write. Do not precompute subtree ids before entering `DbService.withWriteTx`; a concurrent create/delete between the read and update can leave descendants visible or reconcile containers against stale membership.

### Hard Delete File Cleanup

Final hard deletes remove Knowledge-owned vectors, raw files, and `knowledge_item` rows. Knowledge create/index no longer registers FileManager refs, so `deleteItemsByIds` does not perform a FileManager ref cleanup step.

`deleteItemsByIds` may delete explicit ids and rely on the `groupId` cascade for descendants; file bytes are purged by the workflow cleanup utilities before row deletion.

### `assertSubtreesCanReindex`

Used only by `reindexItems`.

- Runs after selected item ids have been collapsed to top-level roots.
- Loads each selected root subtree with roots included.
- Allows reindex only when every item in every selected subtree is terminal: `completed` or `failed`.
- Rejects active or deleting subtree state: `idle`, `preparing`, `processing`, `reading`, `embedding`, or `deleting`.
- Probes each selected root before its index is reset or replaced. A confirmed missing file or
  directory source is rejected; an unverifiable source (for example a transient
  permission failure) is also rejected without destroying existing vectors.
- URL and note roots remain rebuildable from their URL/DB content and do not use
  the local-file existence check.
- Checks statuses last, under the base mutation lock and right before the
  enqueue. A backfill (`enableEmbeddingModel`) may activate the items while the
  probes wait on the filesystem, and it looks for pending reindex jobs under the
  same lock.

This is the backend authority for user-triggered reindex. UI may hide the reindex action for non-terminal rows, but the service guard must still reject stale or direct calls.

### Chunk Operations

Used by `listItemChunks`. Chunks are derived index rows, replaced wholesale by
`rebuildMaterial`; there is no chunk-delete mutation.

- Rejects failed bases through `assertBaseCanRunRuntimeOperation`.
- Loads the requested item and rejects items outside the requested `baseId`.
- Allows chunk listing only when the requested item itself is `completed`.
- For completed `directory` list requests, also rejects if any descendant is `deleting`.

The UI should only expose chunk viewing for completed rows, but the service guard remains the backend authority for stale or direct IPC calls. The extra container descendant check exists because container reconciliation ignores `deleting` children, so a container can stay `completed` while cleanup is still pending below it.

## `addItems`

`addItems` accepts new item payloads and creates persisted `knowledge_item` rows before scheduling the first workflow jobs.

The conflict strategy is part of admission:

- `rename` (default) keeps every input and allocates collision-free `_N` paths.
- `detect` returns conflicts and writes nothing when root names collide.
- `replace` uses last-input-wins within the batch, cancels active jobs for
  conflicting roots before taking the base lock — while holding a capacity
  reservation for the net new slots (kept inputs minus the conflicting
  subtrees' active rows), released once inside the lock — purges those roots
  under the lock, and then imports the replacements. The reservation keeps a
  competing admission from taking a slot the replacement needs after the
  destructive cancellation has already settled.

```text
addItems(baseId, inputs)
  -> reject failed base
  -> no-op on empty inputs
  -> resolve detect / replace conflicts when requested (before capacity, so a
     capacity-neutral replace projects its reclaimable conflicting slots)
  -> capacity guard (skipped for restore copyInline, which stays all-or-nothing):
       reject when the kept batch alone exceeds KNOWLEDGE_ACTIVE_JOB_LIMIT
       reject when the batch does not fit the remaining slots
       (fast-path JobManager list plus unqueued reservations minus jobs touching
       the conflicting subtrees, then authoritative locked check against
       max(dbActive, queueActive + unqueued); unqueued excludes reservations
       already visible as queued jobs by item identity; the DB side is a SQL
       count plus a subtree status scan, not a full-item read)
       rejections carry { requested, active, remaining, limit, kind } for i18n
  -> under same-base mutation lock:
       re-resolve replace conflicts (cancel->lock gap) for capacity projection + purge
       capacity check against projected post-replacement state before purging
       reserve raw/ names from a SQL path projection, counting rows still being deleted (no bytes are copied here)
       create each item
       set root status to preparing for containers and for files that still owe their copy
       set root status to processing for other leaves
       track pending unqueued reservations for competing admissions
       rollback created rows if create/status update fails
  -> schedule each accepted item (clearing its pending reservation as its job enqueues)
       owes bytes (file, url restored with a snapshot)
                 -> knowledge.copy-sources, which schedules the item once its bytes are committed
       container -> knowledge.prepare-root
       leaf      -> knowledge.index-documents
       invalid   -> mark item failed, no job
       deleting  -> skip
  -> if enqueue throws:
       mark accepted items that did not finish scheduling as failed
       clear their pending reservations
       rethrow
```

All conflict strategies submit the whole selection in one `add_items` call so
capacity reserves for the full batch (zero admissions on rejection) and
conflict resolution stays atomic. The renderer does not chunk `rename` transport:
chunking would let the first 100 commit and the last 50 reject when background
work leaves only 125 slots.

### Why Enqueue Failure Marks Items Failed

`addItems` writes an active status before enqueueing. If enqueue fails after the mutation block, the row would otherwise stay in `preparing` or `processing` without a durable job to advance it.

The compensating rule is:

- items whose scheduling completed are left alone, because they already have a job or an intentional no-job terminal decision;
- the failing item and any later accepted items are marked `failed`;
- the original enqueue error is rethrown to the caller.

This prevents stuck active rows while avoiding deletion of rows that may already be referenced by a queued job.

If item creation fails before scheduling, add rolls back the rows it accepted
and best-effort removes copied file or URL snapshot bytes. Cleanup failure is
logged without masking the original admission error.

## `deleteItems`

`deleteItems` operates on existing item ids and is modeled as a durable cleanup state machine.

```text
deleteItems(baseId, itemIds)
  -> de-duplicate ids
  -> load selected items
  -> reject items outside baseId
  -> collapse nested selections to top-level roots
  -> no-op if no roots remain
  -> list live knowledge.delete-subtree jobs and exclude only roots already covered
     by live cleanup (a requested root equal to or inside a live subtree);
     a requested ancestor of a live child still enqueues, and orphaned
     deleting roots with no live job are kept so bulk retry can rescue them
  -> no-op if no roots remain after dedup
  -> under same-base mutation lock and one DB transaction:
       mark selected root subtrees deleting
       enqueue knowledge.delete-subtree
       idempotency key = knowledge:${baseId}:${sorted root ids}:delete
  -> if the transaction or enqueue throws:
       roll back the deleting status write
       rethrow
```

### Why Enqueue Failure Rolls Back `deleting`

The `deleting` status write and durable job enqueue share one transaction. If `enqueueTx` throws, the transaction rolls back, so the rows retain their previous status and remain visible to the user. No committed delete intent exists for startup recovery to resume.

Startup recovery still scans committed `deleting` roots once and re-enqueues cleanup jobs best-effort. That scan covers rows left behind after an already-enqueued cleanup is interrupted or fails; it is not the fallback for a synchronous `enqueueTx` failure:

```text
deleteItems enqueue failure
  -> roll back rows to their previous status
  -> throw the enqueue error to the caller

onAllReady
  -> scan previously committed deleting root groups
  -> enqueue knowledge.delete-subtree in bounded chunks
  -> log scan or enqueue failures without retrying in-session
```

This keeps delete admission atomic while retaining recovery for cleanup work that had already become durable.

### Why Delete Cleanup Failure Does Not Mark Items `failed`

`knowledge.delete-subtree` is responsible for removing vector artifacts, deleting Knowledge-owned raw files, and deleting the resolved `knowledge_item` rows. If that job fails or is cancelled after rows were already marked `deleting`, the rows must stay `deleting`.

Do not convert these rows to ordinary `failed` items as a terminal fallback:

- `deleting` is the state that hides requested-deletion content from default list, search, and RAG reads;
- `failed` means an indexing or preparation workflow failed, so list views treat the item as visible user data and allow retry/reindex (search still requires `completed`);
- if vector cleanup failed before all chunks were removed, `deleting -> failed` would expose a half-deleted item in list UI and re-enable reindex against inconsistent state;
- delete-base may cancel delete-subtree jobs because base deletion has taken ownership of cleanup, so cancellation is not always an item-level failure.

The recovery path for failed delete cleanup is to keep `deleting`, then let JobManager retry an existing `knowledge.delete-subtree` job or startup recovery enqueue another cleanup job for orphan deleting roots. If the product needs a user-visible terminal delete failure later, add an explicit delete-failure state or job-level UI, and keep that state excluded from default list, search, and RAG reads.

## `reindexItems`

`reindexItems` operates on existing item ids but does not change item state in the caller-facing entrypoint.

```text
reindexItems(baseId, itemIds, { force })
  -> reject failed base
  -> de-duplicate ids
  -> load selected items
  -> reject items outside baseId
  -> collapse nested selections to top-level roots
  -> no-op if no roots remain
  -> reject unless every selected root source is available
  -> under the base mutation lock:
       if force, reject while an active reindex job overlaps any selected root's subtree or ancestor chain
       reject unless every selected root subtree is completed or failed
       reject directories with descendants the filesystem scan cannot recreate
       enqueue knowledge.reindex-subtree
         idempotency key = knowledge:${baseId}:${sorted root ids}:reindex
```

### Why Reindex Requires Terminal Subtrees

User-triggered reindex is intentionally an offline rebuild of an existing subtree, not a cancellation or preemption primitive.

Allowing reindex while a subtree is still `preparing`, `processing`, `reading`, or `embedding` would force `reindex-subtree` to coordinate with active indexing and expansion jobs. That reintroduces cancellation races: old jobs may still be reading sources, writing vectors, recording indexed paths, or expanding children while the reindex job is resetting index entries and rows.

The simpler rule is:

- active work must finish as `completed` or `failed` before the user can reindex;
- failed work can be retried by reindexing because it is already terminal;
- deleting work cannot be reindexed because delete owns cleanup once the durable `deleting` intent is written;
- delete remains available at any time and is the only user action allowed to preempt active work.

### Why Reindex Does Not Pre-Mark Items Active

The reindex entrypoint only accepts the durable jobs, one per selected root. It does not set roots to `preparing` or `processing` before enqueueing.

A blocked directory rebuild publishes a short-lived reason for the data-source row without changing the existing index status. The same check runs again inside the job for changes that happen after enqueueing. An accepted retry clears the prior message.

The reindex job owns the destructive and stateful work:

- clear the index entries that must not survive the reset (see [Vector Reuse And Forced Reindex](#vector-reuse-and-forced-reindex));
- delete previous container descendants when selected roots are containers;
- keep selected leaf root source-file metadata because those root items still own their source files;
- skip any selected root that became `deleting` after the entrypoint guard;
- reset subtree item state;
- call `scheduleItem` for each selected root.

Because the entrypoint does not write an active status before enqueueing, enqueue failure can be reported directly without leaving stuck active rows. The cost is on restart: the jobs use `recovery: 'abandon'`, so a root whose job is still queued when the app quits is cancelled untouched. It keeps its old index, so a refresh simply does not happen.

One job per root matters because delete and `replace` cancel every job whose roots touch the subtree they remove. Roots sharing one job would all be interrupted by a delete of any one of them, and the ones already activated would end up `failed`.

### Delete Wins Reindex Races

`reindexItems` rejects `deleting` before enqueue, and `reindex-subtree` treats `deleting` as a higher-priority state if delete wins the race after enqueue:

- at job entry, it completes as skipped when the selected root is `deleting` or gone;
- under the same-base mutation lock, it checks again before activating the root;
- after re-acquiring the root's bytes off the lock, it checks a third time under the lock before clearing index entries or resetting statuses, because a delete can land while the bytes are written;
- each check looks at the selected root itself, not its whole subtree. A delete of one of a container root's children does not stop the container: after activation, skipping it would leave it active with no follow-up job, and its reset removes every previous child anyway;
- it does not cancel active jobs. Reindex is only admitted for terminal subtrees, so there should be no active indexing or expansion work to cancel.

This prevents a later reindex request from cancelling delete cleanup or turning a deleting row back into `preparing` / `processing`.

These `deleting` checks are intentional, even though the entrypoint already rejects deleting subtrees. They cover the window between enqueue and job execution while preserving the rule that delete is always available.

### Why Reindex Keeps Schedule-Failure Compensation

After the reset mutation, selected roots are deliberately visible as `preparing` or `processing` before their follow-up jobs are scheduled. This keeps the UI honest: a user-triggered reindex immediately appears as active work.

Because those active statuses are written before `scheduleItem`, the handler must compensate if scheduling fails. The failing roots are marked `failed` so the UI does not show stuck active work without a durable job. Do not remove this compensation unless reindex introduces a separate non-active pending state, such as a dedicated `reindexing` or `pending_reindex` lifecycle state.

### Vector Reuse And Forced Reindex

`index-documents` embeds only the chunks whose text hash has no stored vector, so the reset must not delete a leaf root's index first. `KnowledgeIndexStore.rebuildMaterial` replaces that index in one transaction and drops the vectors its new text no longer uses. Reuse is per exact chunk text: the splitter sizes chunks from whole-document averages, so a small edit can shift most chunk boundaries and embed them again. A rebuild that fails also leaves the stored vectors in place for the next attempt; the item is `failed` by then, so search does not return the old text (though the retained entries continue occupying search candidate slots until the item is deleted or successfully rebuilt).

Index entries are still deleted up front in three cases:

- the root is a container: its children are recreated with new ids but the same paths, and `material.relative_path` is unique, so a folder reindex embeds everything again;
- the reindex drops a file's processed artifact (the base no longer processes it): `scheduleItem` deletes the index entry, unpins `indexedRelativePath`, and removes the stale artifact together under the base mutation lock so `material.relative_path` cannot outlive the freed path;
- the caller passed `force`.

`force` exists because a stored vector is otherwise reused for as long as its text is unchanged, even when the provider returned a bad one or now serves another model under the same id. It does not refresh a chunk whose exact text another item in the base also holds, because that item still references the vector.

A forced reindex is rejected (with `KNOWLEDGE_REINDEX_PENDING` over IPC) when an active `knowledge.reindex-subtree` job overlaps any selected root's subtree or ancestor chain. Both regular and forced reindexes share one per-root idempotency key, so an overlapping forced request would otherwise merge into the pending regular job and lose `force`; unrelated items in the same base have distinct keys and proceed independently.

### Reindex File Ownership

Knowledge source files are Knowledge-owned raw files, not FileManager refs. Reindex must not detach FileManager refs for selected leaf roots because there are none to detach; the root `knowledge_item` rows remain alive and read `data.relativePath` / `data.indexedRelativePath`.

Leaf indexing reads from the current `knowledge_item.data` and rewrites derived vector material. Stale descendants from a container expansion are removed through the delete-subtree cleanup path, which purges vectors/files and then deletes rows.

## `enableEmbeddingModel`

This operation is only for a completed BM25-only base that has no embedding
model. It first requires every non-deleting root subtree to be `completed` or
`failed`, like reindex, but it does not check whether the items' originals still
exist: the backfill never reads them. It reads these statuses under the base
mutation lock. An add that ran while the call waited for the lock may have
started an item against the BM25-only configuration, and the backfill would
skip that item because it is not `completed`.

It also rejects while any `knowledge.reindex-subtree` job of the base is pending
or running. That check runs under the base mutation lock, just before the write
transaction. A refresh keeps its items `completed` until its job resets them,
so statuses alone cannot show it. A backfill admitted beside it could index the
old copy over the refreshed one, and the refresh would then skip the item as
already `completed`. Reindex admission re-reads its statuses and enqueues under
the same lock, so whichever takes the lock second sees the other: the backfill
sees the reindex job, or the reindex sees the backfill's `processing` leaves.

Under the base mutation lock, one write transaction persists the
model/dimensions through `KnowledgeBaseService.updateTx(..., { allowEmbeddingModelBackfill: true })`
and moves every `completed` leaf to `processing` (`activateCompletedLeavesTx`),
rolling their containers up to `processing`. Either both commit or neither does,
so no leaf reads as `completed` without vectors. `failed` leaves keep their
status and error: search never returns them, and any later reindex indexes them
with the model. A failed URL may also have no snapshot, and scheduling it would
fetch the page.
After the lock, each activated leaf goes through `scheduleItem` like a newly
added item: its own `knowledge.index-documents` job reads the `raw/` file, its
pinned processed artifact, or the captured URL/note snapshot, and
`rebuildMaterial` replaces the BM25-only material. A leaf whose scheduling
throws is marked `failed` with the reason; the others are still scheduled.

Recovery is the indexing jobs' own: they use `recovery: 'abandon'`, so after a
quit the boot sweep fails every leaf still in flight with `indexing_interrupted`,
while leaves that already finished stay `completed`.

It cannot switch an already-configured embedding model; that remains a restore
operation because existing vectors were built under a different contract. If
the base has no items, only the configuration changes.

## `prepare-root`

`prepare-root` is an internal job, but it creates child rows and schedules their leaf indexing jobs, so it has its own cleanup and compensation rules.

```text
knowledge.prepare-root(baseId, itemId)
  -> skip missing or deleting roots
  -> under same-base mutation lock:
       find previous descendants
       ignore descendants already deleting
       clear vectors for removable leaf descendants
       purge Knowledge-owned raw/indexed files for removable leaf descendants
       delete removable descendants by resolved id
  -> under same-base mutation lock:
       re-read root and skip if it is now missing or deleting
       pin the root's raw/ prefix
  -> off the lock:
       scan the source folder and copy its files under the pinned prefix
  -> under same-base mutation lock:
       re-read root and skip if a delete landed during the copy
       create the new child rows
       set root status processing
  -> schedule each recreated leaf
       if scheduling fails:
         mark leaves that did not finish scheduling failed
         leave already scheduled leaves alone
         rethrow
```

The stale expansion cleanup clears derived vector material and purges Knowledge-owned raw/indexed files for removable leaf descendants before deleting resolved descendant rows, so a retry does not leave stale vectors or stale Knowledge-owned files from a previous partial expansion.

The later root reads close the race where `prepare-root` loads an active root, then a delete request marks that root `deleting` before expansion starts or while its files are copying off the lock. Once a root is deleting, no new children may be created under it; the bytes already copied sit under the pinned prefix, which the delete removes.

The child scheduling compensation mirrors `addItems`: once a child job was accepted, the row is left alone; the failing child and later children are marked `failed` so no `processing` leaf remains without a job.

## Shutdown

`KnowledgeService` does not cancel knowledge jobs during service shutdown. The indexing handlers (`prepare-root`, `index-documents`, `check-file-processing-result`) and `reindex-subtree` use JobManager `recovery: 'abandon'` — an app restart never silently resumes them, which would otherwise re-spend the paid embedding API. The FileProcessing tasks Knowledge starts are not resumed either: FileProcessing cancels every task the previous launch left unfinished. `KnowledgeIngestionService.recoverInterruptedItems()` runs on startup and parks any item left in an active status by an interrupted job as `failed`. Only `delete-subtree` uses `recovery: 'retry'`, so unfinished pending, delayed, or running delete jobs are left for JobManager startup recovery instead of being terminal-cancelled.

## Review Checklist

When changing these operations, check the operation-specific failure behavior before extracting shared code.

| Operation | Failed base | Root collapse | Extra status guard | State before enqueue | Enqueue failure |
| --- | --- | --- | --- | --- | --- |
| `addItems` | Reject | N/A | Conflict strategy | `preparing` / `processing` | Mark unscheduled accepted rows `failed` |
| `deleteItems` | Allow | Yes | N/A | `deleting` (uncommitted; same transaction as enqueue) | Roll back to the previous status |
| `reindexItems` | Reject | Yes | Selected root sources available; entire subtree terminal and directory rebuild safe; when `force` is set, no overlapping active reindex job, all checked under the base lock | None | Throw; no active state was written |
| `enableEmbeddingModel` | Reject | All `completed` leaves | BM25-only base; every root subtree terminal (no source check); no active reindex job; both read under the base lock | Model/dimensions and every `completed` leaf's `processing` in one transaction | Mark that leaf `failed`; schedule the rest; config remains enabled |
| `listItemChunks` | Reject | N/A | Requested item must be `completed`; container list rejects deleting descendants | N/A | N/A |

Prefer shared helpers for exact common behavior, such as base-state guards, base ownership checks, root collapse, queue names, and idempotency key builders. Keep operation flows explicit when the state or recovery semantics differ.
