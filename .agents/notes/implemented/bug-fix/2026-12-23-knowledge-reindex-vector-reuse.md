# Agent Note: Reuse stored vectors when a knowledge item is reindexed

Status: implemented

English | [中文](2026-12-23-knowledge-reindex-vector-reuse.zh.md)

## Problem

`indexDocumentsJobHandler` embeds only the chunks whose text hash has no stored vector, so that a reindex does not pay the embedding provider for unchanged text. `reindexSubtreeJobHandler` deleted the vectors of every selected item before scheduling that job. The lookup therefore never found anything, and every reindex embedded the whole file again.

## Decision

The reset leaves a file, URL, or note root's index in place. `KnowledgeIndexStore.rebuildMaterial` already replaces it in one transaction and removes the vectors its new text no longer uses.

Index entries are still deleted up front for three kinds of root:

- **Folders.** Their children are recreated with new ids but the same paths, and `material.relative_path` is unique.
- **Files that lose their processed artifact**, because the base no longer processes them. `scheduleItem` deletes the index entry, unpins `indexedRelativePath`, and removes the stale artifact together under the base lock so `material.relative_path` cannot outlive the freed path.
- **Forced reindexes.** `knowledge.reindex_items` accepts `force`, and the row menu of a file, URL, or note on an embedding-backed base offers it (hidden on folders and BM25-only bases). Without it, a bad vector would be reused for as long as its text is unchanged.

A forced reindex is rejected (mapped to `KNOWLEDGE_REINDEX_PENDING` over IPC) when an active reindex job overlaps any selected root's subtree or ancestor chain, because the shared per-root idempotency key would merge it into the regular job and lose `force`. Unrelated items in the same base proceed independently.

## Alternatives considered

- Deleting only the text index and keeping the vectors would also cover folders. The orphaned vectors then need a full-table sweep once every child has settled, and any sweep that runs earlier discards them. Folder reuse is left to a separate change.
- Passing `force` through to the index job would also refresh vectors shared with other items. It would have to travel through file processing and its result check as well, and the earlier behavior did not refresh them either.
- Giving forced reindexes their own idempotency key lets both jobs run for one item. The regular index job can complete the item between the forced job's activation and its reset, which leaves a completed item without vectors.

## Consequences

- Reindexing an unchanged file makes no embedding request. A rebuild that fails keeps its vectors for the next attempt.
- Reuse for an edited file varies. `splitTextWithOffsets` derives chunk and overlap lengths from the average characters per token of the whole document, so a small edit can move most chunk boundaries by a character or two and force those chunks to be embedded again. This change does not alter the splitter.
- An item that is being rebuilt, or whose rebuild failed, keeps its old entries in the index until it is deleted or successfully rebuilt. Search hides them via `status === 'completed'`, but they still take candidate slots, so queries during a large reindex or with failed items can return fewer results. The effect was not measured.
- A folder reindex still embeds everything again.
- A forced reindex does not refresh a chunk whose exact text another item in the base also holds.

## Verification

- Regression — `src/main/features/knowledge/tasks/__tests__/reindexSubtreeJobHandler.integration.test.ts`, `src/main/features/knowledge/__tests__/KnowledgeService.test.ts`, and `src/main/ipc/handlers/__tests__/knowledge.test.ts`: on a real index store, an unchanged file makes no embedding request, an edited file embeds only the chunks whose text changed, a failed rebuild keeps reusable vectors, a forced reindex replaces them, overlapping pending reindexes reject with `KnowledgeReindexPendingError` (`KNOWLEDGE_REINDEX_PENDING`) while unrelated items proceed, and a processed file keeps its vectors when reprocessed. The first three failed before the change.
- Regression — `src/main/features/knowledge/tasks/__tests__/reindexSubtreeJobHandler.integration.test.ts`, the dropped-artifact case: without deleting the index entry alongside unpinning the artifact in `scheduleItem`, indexing the new file fails with `UNIQUE constraint failed: material.relative_path`.
- Regression — `src/renderer/pages/knowledge/panels/dataSource/__tests__/KnowledgeItemRow.test.tsx` and `DataSourcePanel.test.tsx`: the row menu forwards `{ force: true }` only from Force Reindex on embedding-backed non-directory rows, and hides it for folders and BM25-only bases.
