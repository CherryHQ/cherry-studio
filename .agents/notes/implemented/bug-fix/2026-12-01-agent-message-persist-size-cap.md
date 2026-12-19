# Agent Note: Cap agent message persistence size

Status: implemented

English | [中文](2026-12-01-agent-message-persist-size-cap.zh.md)

## Problem

An agent turn could persist an arbitrarily large message into the local database: `AgentSessionMessageService` wrote every text, reasoning, and tool-result part verbatim, and the `agent_session_tool_output` sidecar row held the full serialized output. One installation grew to 19.5 GB with a single 493.7 MB message, stalling startup and migration. Separately, migration 0035 (`task_schedule_id` → `task_id`) replayed against an already-migrated schema failed with `no such column: agent_session_task_schedule_id`, leaving the app unable to open after a version switch.

## Decision

`extractMessageToolOutputs` now enforces write-side budgets before any part or sidecar write: 512 KiB per text/reasoning part, 1 MiB per serialized tool result, 512 KiB per tool input, 256 KiB per inline file data URL, and 5 MiB per message total (parts plus sidecar values). Oversized payloads are replaced by a bounded head/tail excerpt plus the original byte size; part order, types, `toolCallId`s, and deferred refs stay intact, and the largest items are squeezed first until the message fits. Post-save tool-media externalization (`replaceToolOutputMedia`) re-applies the same 1 MiB / 5 MiB budgets to the expanded `image_ref` representation before rewriting it — externalization copies the tool input's `sourcePath` into every ref, so thousands of refs can expand a result that fit at save time past both budgets; repeated `sourcePath` provenance is dropped first, then trailing refs are trimmed, keeping the longest fitting prefix hydratable. A boot-time repair (`repairAgentSessionTaskOwnership`) re-adds a nullable `task_schedule_id` column — backfilled from `task_id` when present — so migration 0035's `coalesce` never reads a missing column.

## Alternatives considered

- Capping only the sidecar left whole reasoning blocks and inline data URLs unbounded in `agent_session_message_part`.
- Truncating at read time kept the database growing and left startup/migration stalled on the largest row.
- Editing the shipped 0035 SQL to be conditional is not possible: drizzle-kit emits static statements, so the guard runs as a pre-migration repair instead.

## Consequences

Persisted agent history is lossy above the budgets by design; full oversized outputs are no longer recoverable from the local database after the truncating write. Hydrated reads return the truncated envelope (`_cherryTruncated`) rather than the original shape. Renderer list reads stay small because deferred refs were already compact; the sidecar is now bounded too.

## Verification

- Regression — `pnpm vitest run --project main src/main/data/services/__tests__/agentSessionPersistLimits.test.ts`: 10 MB tool result persists with sidecar ≤1 MiB and message ≤5 MiB; 3 MB reasoning block persists ≤5 MiB; budgets and idempotent migration repair covered (7 tests).
- Regression — `pnpm vitest run --project main src/main/data/services/__tests__/AgentSessionMessageService.test.ts src/main/data/db/__tests__/applyMigrations.test.ts`: 140 tests passed with the caps in place.
- Regression — `replaceToolOutputMedia` with 2,500 externalized refs sharing a 2,048-char `sourcePath`: offloaded sidecar and inline part rewrites stay ≤1 MiB per result and ≤5 MiB per message with refs still hydratable (`agentSessionPersistLimits.test.ts`).
