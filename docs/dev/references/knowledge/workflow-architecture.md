---
description: 'Knowledge workflow architecture: scheduling model, durable JobManager jobs, per-base mutation lock, crash semantics'
sources:
  - src/main/features/knowledge/ingestion
  - src/main/features/knowledge/tasks
  - src/main/features/knowledge/KnowledgeService.ts
---

# Knowledge Workflow Architecture

This document records the implemented Knowledge workflow architecture.

## Goals

Knowledge operations are modelled as a lightweight workflow rather than a single indexing pipeline:

```text
API / user action
  -> KnowledgeIngestionService
     -> JobManager
        -> Knowledge job handlers
           -> KeyedMutex.runExclusive
              -> SQLite / index store / knowledge-owned files (raw/)
```

The design keeps three owners:

- `KnowledgeIngestionService` decides the next workflow step.
- The per-base mutation lock (`KeyedMutex.runExclusive`) serializes same-base mutations and cleanup.
- Knowledge job handlers execute one durable stage and call the workflow service for the next step.

Helpers may own source planning, lifecycle writes, knowledge-owned raw files, and FileProcessing adaptation. They should stay as modules until they need lifecycle-managed resources, IPC, timers, or long-lived state.

## Workflow Entry Points

`addItems`, `deleteItems`, and `reindexItems` are async workflow entry points. API resolution means the durable workflow has been accepted, not that every physical side effect has finished.

- `addItems` resolves after root rows are created and first Knowledge jobs are queued. A file (or a url restored with a snapshot) has only its `raw/` name reserved at that point; its bytes land later through `knowledge.copy-sources`. Restore passes `copyInline` to copy inside the call and keep its all-or-nothing rollback.
- `deleteItems` resolves after top-level target subtrees are marked `deleting` and `knowledge.delete-subtree` is queued.
- `reindexItems` resolves after each top-level target subtree is confirmed terminal (`completed` or `failed`) and one `knowledge.reindex-subtree` job per root is queued.

Default item list, search, and RAG hydration exclude `deleting` items. `deleting` is a durable cleanup marker, not a tombstone or terminal success state.

`addItems` supports three root-name conflict strategies: `rename` allocates a
collision-free `_N` name, `detect` reports conflicts without writing, and
`replace` cancels/purges conflicting roots before importing the replacements.

## Scheduling Model

The workflow service owns all branching:

```text
scheduleItem(baseId, itemId)
  directory         -> enqueue knowledge.prepare-root
  file / note / url -> source planning
       direct         -> enqueue knowledge.index-documents
       invalid        -> mark item failed
       needs processing -> Round 2 FileProcessing path
```

Job handlers do not decide whether an item is a root, nested container, direct leaf, or FileProcessing candidate. They perform their current stage and re-enter the workflow service.

A newly added item that still owes bytes (a file, or a url restored with a snapshot) is not passed to `scheduleItem` by `addItems`. `addItems` enqueues `knowledge.copy-sources` instead, and that job calls `scheduleItem` once the bytes are committed, so source planning and FileProcessing never see a file that has not landed.

## Recursive Container Expansion

`knowledge.prepare-root` expands a `directory` item and creates or replaces its child rows. Expansion results must not assume every child is a leaf:

```text
prepare-root(container)
  -> create/replace child rows
  -> for each child:
       workflowService.scheduleItem(baseId, childId)
```

If a child is another `directory`, `scheduleItem` queues another `knowledge.prepare-root`. If a child is `file`, `note`, or `url`, `scheduleItem` routes it to source planning and indexing. Recursive processing therefore lives in the workflow service loop, not inside a reader-specific branch.

## Job Types

Registered job types:

- `knowledge.copy-sources`: stream an added item's source bytes into temp files beside its reserved `raw/` names off the lock, then under the lock confirm the item is live and commit the renames, then call `scheduleItem`. A failed copy fails only that item; a delete that lands mid-copy discards the temp files.
- `knowledge.prepare-root`: pin the container's `raw/` prefix under the lock, scan and copy the tree off it, create the child rows under it, and schedule each child.
- `knowledge.index-documents`: read/chunk/embed/write vectors for a concrete document source. Empty reader results or zero chunks still write an empty vector set and complete the item.
- `knowledge.delete-subtree`: cancel active subtree jobs and the FileProcessing tasks its items wait on, delete vectors, delete base-directory files, then delete resolved item ids with `deleteItemsByIds`. The create/index path does not register FileManager refs, so there is no separate file-ref detach step; any historical `FileEntry` rows are left to the file module's no-reference policy.
- `knowledge.reindex-subtree`: for terminal subtrees only, activate the selected roots under the lock, re-acquire their bytes off it (an active root is invisible to search, so its old index is never served against new bytes), then under the lock again delete index entries for container and forced roots (other leaf roots keep theirs so `index-documents` can reuse the vectors of unchanged chunks, while a file dropping its processed artifact deletes its index entry atomically with the unpin in `scheduleItem`), remove stale container descendants, then call `scheduleItem`. Selected leaf roots keep their source files on disk and are repaired by `index-documents` from `knowledge_item.data`.

- `knowledge.check-file-processing-result`: read the settled FileProcessing task (`getTask`), record the converted markdown's location on the item (via `updateIndexedRelativePath`) on success, then schedule indexing.

`knowledge_base.fileProcessorId` controls document conversion for supported non-image file items. Images always use the global image-to-text OCR processor (with its platform fallback), even when the base has no document processor. OCR artifacts are read as literal text so Markdown-like recognized content is preserved. When a source needs conversion, the workflow starts FileProcessing, schedules `knowledge.check-file-processing-result` once that task settles, records the converted markdown's location on the item via `updateIndexedRelativePath` (the `indexedRelativePath` leaf field, not a separate file-ref artifact row), then indexes that markdown.

Nothing polls while the file is processed. `scheduleItem` starts the conversion with
`FileProcessingService.startTask`, waits on the task's `done`, and enqueues one
`check-file-processing-result` when it settles. A direct add has no parent job, so the check
job's own id scopes the indexing idempotency key. Until then the item is registered in
`FileProcessingWaitManager`, which three readers use:

- `KnowledgeService` listens to `FileProcessingService.onDidChangeTask` and copies a
  processing task's progress onto `knowledge.item.file_processing_progress.${itemId}`,
  writing only values that changed, and the entry's removal clears it;
- delete, replace, and base deletion cancel (`cancelTask`) the FileProcessing tasks of the
  items they remove. They read the registry only after their knowledge-job cancels settle,
  because a copy job cancelled after its commit still starts file processing;
- a failed `reindex-subtree` does not fail a root that is still waiting, just as it
  spares a root with an active follow-up job.

Knowledge sets no wait limit of its own: FileProcessing's timeouts (15 minutes for
background conversions, 30 for remote polling) bound a running task, and a queued task
waits as long as the queue ahead of it. The registry lives in memory, like `done`; after
a restart no item is waiting, and boot recovery fails the items left
in `processing`. On success the output's relative path is recorded via
`updateIndexedRelativePath`, then `index-documents` is scheduled.

No FileProcessing task survives a restart: FileProcessing cancels the tasks the previous launch
left unfinished. Boot recovery fails the interrupted item (`recoverInterruptedItems`), and because
its conversion was cancelled instead of resumed into a result nothing reads, it cannot later
overwrite the markdown of a same-named replacement.

## Mutation And Crash Semantics

Same-base Knowledge mutations must go through the per-base mutation lock (`KeyedMutex.runExclusive`). Main SQLite writes still use a synchronous write transaction (`DbService.withWriteTx`, or an equivalent `db.transaction()`); the mutation lock is not a replacement for that write transaction.

Crash safety comes from durable jobs, durable item states, JobManager recovery, and idempotent cleanup. The in-memory mutation lock only serializes concurrent work in the current process.

Delete and reindex span two stores: the main SQLite database and the per-base vector store. They cannot be one cross-store transaction. Consistency relies on durable re-entry and idempotent vector/artifact/row cleanup.

User-triggered reindex is not a cancellation primitive. The service admits reindex only when the entire selected subtree is already `completed` or `failed`. Active states (`idle`, `preparing`, `processing`, `reading`, `embedding`) and `deleting` are rejected; delete remains the operation that can be requested at any time.
