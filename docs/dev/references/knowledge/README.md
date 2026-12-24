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

## Invariants

- `INV-KNOWLEDGE-01` — Knowledge item storage normalizes and validates relative source paths as POSIX paths so traversal segments or backslashes cannot escape the knowledge base storage boundary. (Enforced by: `src/main/features/knowledge/__tests__/pathStorage.test.ts`, `src/main/features/knowledge/__tests__/pathStorage.win32.test.ts`)
- `INV-KNOWLEDGE-02` — Adding items resolves conflicts per item type and source key (keying URL items on raw URLs and applying last-wins deduplication within a batch) before mutating or replacing existing entries. (Enforced by: `src/main/features/knowledge/ingestion/__tests__/addConflicts.test.ts`)
- `INV-KNOWLEDGE-03` — Subtree deletion rolls back ancestor and descendant database state atomically when any rollup update fails, preserving deletion rows for durable job retry until all blocked descendants clear. (Enforced by: `src/main/features/knowledge/tasks/__tests__/deleteSubtreeJobHandler.integration.test.ts`)

| Document | What it covers |
|---|---|
| [Knowledge Service](./knowledge-service.md) | Current backend shape: service split, IPC, storage, item status, retrieval, and agent tools |
| [Knowledge Operation Guards](./operation-guards.md) | Guard and recovery semantics for `addItems`, `deleteItems`, and `reindexItems` |
| [Knowledge Workflow Architecture](./workflow-architecture.md) | The workflow model: scheduling, durable JobManager jobs, per-base mutation lock, crash semantics |
| [Knowledge Storage and Retrieval](./experiment/knowledge-technical-design.md) | Current raw-file layout, per-base index schema, retrieval, and migration validation |
