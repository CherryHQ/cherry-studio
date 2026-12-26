---
description: Entry point for the current Knowledge backend, ingestion workflow, retrieval, and operation guards
sources:
  - src/main/features/knowledge
  - src/main/data/db/schemas/knowledge.ts
  - src/main/ai/tools/knowledgeLookup.ts
---

# Knowledge Reference

English | [中文](README.zh.md)

This is the entry point for the current Knowledge domain: SQLite-backed base
and item state, Knowledge-owned source files, per-base derived indexes, durable
ingestion jobs, renderer IPC, and agent retrieval tools.

## Ownership & ACL

- **SQLite state & read API** (`KnowledgeBaseService`, `KnowledgeItemService`, DataApi `/knowledge-bases*` & `/knowledge-items/:id`): Own authoritative `knowledge_base` and `knowledge_item` rows (identity, hierarchy, `status`, `error`, `embeddingModelId`/`dimensions`) and expose only SQL reads and non-vector metadata patches.
- **Workflow facade & mutation lock** (`KnowledgeService`, `base/`, `ingestion/`, `query/`): `KnowledgeService` registers durable `JobManager` handlers (`base.${baseId}` queues), mirrors `FileProcessingService` progress via `FileProcessingWaitManager`, and shares one per-base `KeyedMutex` across `KnowledgeBaseAdminService`, `KnowledgeIngestionService`, and job handlers.
- **Storage & retrieval surfaces**: Each base owns `{baseId}/raw/` source copies and a rebuildable `{baseId}/.cherry/index.sqlite` derived index under `application.getPath('feature.knowledgebase.data', baseId)`. Public workflows and retrieval route through `KnowledgeService` IpcApi (`src/shared/ipc/schemas/knowledge.ts`, `src/main/ipc/handlers/knowledge.ts`) and AI tools (`src/main/ai/tools/knowledgeLookup.ts`).
- **Delegated execution**: Multi-stage durable jobs (`knowledge.copy-sources`, `prepare-root`, `index-documents`, `check-file-processing-result`, `delete-subtree`, `reindex-subtree`) run on `JobManager`, and format conversions run on `FileProcessingService` via `done` settlement without polling.

## Invariants

- `INV-KNOWLEDGE-01` — Knowledge item storage normalizes and validates relative source paths as POSIX paths so traversal segments or backslashes cannot escape the knowledge base storage boundary. (Enforced by: `src/main/features/knowledge/__tests__/pathStorage.test.ts`, `src/main/features/knowledge/__tests__/pathStorage.win32.test.ts`)
- `INV-KNOWLEDGE-02` — Adding items resolves conflicts per item type and source key (keying URL items on raw URLs and applying last-wins deduplication within a batch) before mutating or replacing existing entries. (Enforced by: `src/main/features/knowledge/ingestion/__tests__/addConflicts.test.ts`)
- `INV-KNOWLEDGE-03` — Subtree deletion rolls back ancestor and descendant database state atomically when any rollup update fails, preserving deletion rows for durable job retry until all blocked descendants clear. (Enforced by: `src/main/features/knowledge/tasks/__tests__/deleteSubtreeJobHandler.integration.test.ts`)

## Deprecated & Anti-patterns

- **No `KnowledgeRuntimeService`, in-memory queue, or separate `phase` field**: Durable workflow execution belongs to `JobManager`, and `preparing`, `reading`, and `embedding` are first-class `knowledge_item.status` values.
- **No creating items via DataApi before calling runtime IPC**: Always invoke `knowledge.add_items` with item payloads; never derive renderer item lists from filesystem scans or `.cherry/index.sqlite`, and never attempt per-chunk deletes (chunks are replaced wholesale by reindexing).
- **No `FileManager` ref registration or precomputed subtree transactions**: Knowledge manages `raw/` copies without `FileManager` refs; always combine the per-base `KeyedMutex` with `DbService.withWriteTx` and resolve subtree membership inside the transaction.
- **No using reindex to cancel active work or `enable_embedding_model` to change models**: `reindexItems` accepts only terminal (`completed`/`failed`) subtrees (use `deleteItems` to preempt active work), and replacing an existing embedding model requires `restore_base`.

## Documentation map

| Document | What it covers |
|---|---|
| [Knowledge Service](./knowledge-service.md) | Current backend shape: service split, IPC, storage, item status, retrieval, and agent tools |
| [Knowledge Operation Guards](./operation-guards.md) | Guard and recovery semantics for `addItems`, `deleteItems`, and `reindexItems` |
| [Knowledge Workflow Architecture](./workflow-architecture.md) | The workflow model: scheduling, durable JobManager jobs, per-base mutation lock, crash semantics |
| [Knowledge Storage and Retrieval](./experiment/knowledge-technical-design.md) | Current raw-file layout, per-base index schema, retrieval, and migration validation |
