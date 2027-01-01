# Agent Note: Submit full knowledge reindex selection in one IPC request

Status: implemented

English | [中文](2026-12-15-knowledge-reindex-unbounded-batch.zh.md)

## Problem

In #27885, protected directories occupied positions 1 and 101. Reindex shared the 100-item delete limit, so the renderer stopped after the first failed request and left the last directory unmarked. A safe first request could also enqueue jobs before a later rejection. Both outcomes violated the whole-selection guarantee from #27653.

## Decision

Like `knowledge.add_items`, `knowledge.reindex_items` accepts the full selection. Its separate schema in `src/shared/ipc/schemas/knowledge.ts` requires at least one ID and trims and rejects blank IDs. In `src/renderer/hooks/useKnowledgeItems.ts`, `useReindexKnowledgeItem` validates the base ID, skips empty selections and sends all other selections in order in one request.

`KnowledgeItemService` binds each deduplicated ID list as a JSON array and uses `SELECT value FROM json_each(?)` for selection validation, ancestor and subtree queries, and internal row deletion. The SQL parameter count stays constant as the selection grows.

## Alternatives considered

- Continuing after a failed request still allows safe groups to enqueue jobs.
- Concurrent requests can enqueue jobs before another request fails.
- A separate preflight releases the base lock between checks and submission, allowing changes in between and adding another IPC protocol.
- Raising `KNOWLEDGE_RUNTIME_ITEMS_MAX` moves the failure to the next boundary and affects deletion and `kb_manage`.

## Consequences

After source and status checks pass, main applies the existing protection rules under one base lock. It marks every protected outermost directory and rejects the selection before enqueueing any jobs if it finds one. Later queue failures have no rollback guarantee. Deletion keeps its 100-item renderer/IPC limit.

The renderer submits deletions in groups of up to 100. SQLite parses the JSON array for each use. End-to-end capacity remains unmeasured, including IPC overhead and concurrent checks of real sources.

## Verification

- Regression — `src/shared/ipc/schemas/__tests__/knowledge.test.ts` and `src/renderer/pages/knowledge/hooks/__tests__/useReindexKnowledgeItem.test.ts` passed for 101 IDs and empty selections.
- Regression — `src/main/ipc/handlers/__tests__/knowledge.test.ts` passed both 101-ID dispatch cases through `IpcRouter`.
- Regression — `src/main/features/knowledge/__tests__/KnowledgeService.integration.test.ts` passed all five 100/101-item SQLite cases covering protected roots, zero jobs on rejection and one job per safe root on success.
- Regression — `KnowledgeItemService.test.ts` passed with 32,767 selected items in input order, 32,767 supplied IDs in both subtree modes and 32,766 deletion IDs with base isolation. With source checks mocked, `KnowledgeService.integration.test.ts` rejected 32,764 roots, marked both protected directories at the ends, queued no jobs and retained all 32,766 completed rows.
