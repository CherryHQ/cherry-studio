# Agent Note: Non-destructive per-column fallback for malformed JSON in agent_session_message

Status: implemented

English | [中文](2026-12-26-agent-session-message-malformed-json.zh.md)

## Problem

For `#30321`, two compounded failure layers were reproduced when any of the four JSON text columns on `agent_session_message` (`data`, `message_snapshot`, `stats`, `delivery`) contains truncated, syntactically invalid, or wrong-type JSON:

1. **Drizzle column decoding layer**: `agentSessionMessageTable` declared those four columns with `text({ mode: 'json' })`, whose `SQLiteTextJson.mapFromDriverValue` calls unguarded `JSON.parse(value)`. A single corrupted `stats`, `message_snapshot`, or `delivery` value aborted the entire session query with `SyntaxError: Unexpected end of JSON input`.
2. **SQLite SQL expression layer**: When `agent_session_message.data` itself was malformed, SQLite threw `SqliteError: malformed JSON` before rows reached Drizzle via unguarded `json_extract(data, ...)`, `json_type(data, ...)`, `json_set(data, ...)`, `json_remove(data, ...)`, and `json(...)` calls across path traversal, history, search, cost-write, and delete queries.

As a result, one damaged column blocked listing messages, viewing message details, continuing the session, repairing the row, or deleting the row.

## Decision

- **Safe Drizzle JSON column helper with zero schema drift (`src/main/data/db/schemas/_safeJsonColumn.ts`, `src/main/data/db/schemas/agentSessionMessage.ts`)**: Introduced `safeJsonText<T>()` built on Drizzle `customType` (`dataType: () => 'text'`, `toDriver: JSON.stringify`, zero migration drift, and intentionally free of `@logger`/`electron` imports so `drizzle-kit` loads schema files under plain Node). Replaced only the four `agent_session_message` JSON columns: `data` (`notNull`, fallback `() => ({})`, validator `isPlainJsonObject`) and `message_snapshot`, `stats`, `delivery` (nullable, fallback `() => null`, validator `isNullablePlainJsonObject`). Non-string values, JSON syntax errors, and non-object JSON shapes (such as `[]` or `123`) degrade per column instead of throwing.
- **SQL `json_valid` / `json_type` guards on query and mutation paths (`src/main/data/services/agentSessionMessageTree.ts`, `src/main/data/services/AgentSessionMessageService.ts`)**: Guarded SQLite JSON expressions with `json_valid(...)` and `json_type(...) = 'object'` helpers (`safeDataObjectSql`, `notStagedFollowupSql`, `isStagedFollowupSql`, `notLocallyHandledSql`, and guarded projections in path walking, history, entity byte-size calculation, search, cost persistence, and delete paths) so malformed `data` does not abort SQLite evaluation and `json_set`/`json_remove` mutations can overwrite corrupted `data` safely. Left `getSessionCost` untouched so its SQL predicate continues to match the existing partial indexes verbatim.
- **Non-destructive reads with zero-happy-path-overhead row diagnostics**: Reads never mutate SQLite rows automatically. On the happy path, zero extra queries run. Primary full-row read paths (`readStoredAgentSessionPath`, `listSessionMessages`, `listApprovalMessages`, `findExistingMessageRow`) wrap Drizzle decoding in `captureMalformedJsonReads(...)`; only when malformed events occur does `reportMalformedAgentSessionMessageRows` inspect affected rows via SQL `json_valid`/`json_type` and log structured warnings via `loggerService.withContext('AgentSessionMessageService')` containing `sessionId`, `messageId`, `malformedColumns`, and `recovery` guidance. A fallback `setMalformedJsonReadListener` covers any other read path without duplicate warnings.
- **Strict scope boundary**: Kept `agent_session_message_part.payload`, `agent_session_tool_output.output`, `mcp_server`, `src/shared/`, `src/renderer/`, and `migrations/` unchanged; normal subsequent edit, overwrite, or delete operations repair or remove the affected row.

## Alternatives considered

- **Skip or drop corrupted rows during reads**: Rejected because hiding an entire message row breaks parent-child tree traversal, loses intact message parts stored in `agent_session_message_part`, and prevents the user from seeing, editing, or deleting the affected turn.
- **Auto-repair (rewrite) corrupted columns inside read paths**: Rejected because read queries should remain strictly read-only, unexpected write transactions during reads risk lock contention and destroy forensic evidence of the corruption, and explicit user/service writes (`updateSessionMessage`, `saveSessionCost`, `deleteSessionMessage`) already repair or remove the row.
- **Change column DDL or add a startup migration to scrub existing rows**: Rejected because `safeJsonText` preserves `text` DDL with zero migration drift, and a one-time migration would not protect against future storage corruption.
- **Broadly convert all JSON columns across all tables (`mcp_server`, `agent_session_message_part`, `agent_session_tool_output`) or edit `_columnHelpers.ts`**: Rejected for this fix to keep the blast radius minimal, avoid merge conflicts with unrelated work on `mcp_server`, and avoid silently swallowing payload corruption in tables with different invariants.

## Consequences

- Corrupted `data`, `message_snapshot`, `stats`, or `delivery` values no longer block reading, continuing, searching, updating, or deleting an Agent session; healthy sibling messages and `agent_session_message_part` content remain accessible and pass `AgentSessionMessageEntitySchema.parse`.
- When `data` degrades to `{}`, main-authoritative flags previously stored inside that corrupted JSON object (`stagedFollowup`, `locallyHandled`, `nativePlaced`, `deliveryReplyAnchor`, `localTurnUsage`, `localSessionCost`) are treated as absent for that row, and a subsequent write (`updateSessionMessage`, `saveSessionCost`, etc.) overwrites the corrupted raw text.
- This change provides read-side resilience and recoverability; the upstream write-side cause that originally produced truncated JSON in persisted SQLite storage remains open if new corruption appears.
- Out-of-scope adjacent surfaces—`agent_session_message_part.payload`, `agent_session_tool_output.output`, `mcp_server`, and background GC query `readDurableStoreRetentionTx` in `AgentSessionContextService.ts`—still assume valid JSON and must be evaluated separately if they exhibit similar corruption.

## Verification

- Regression — `src/main/data/db/schemas/__tests__/_safeJsonColumn.test.ts`: verifies valid JSON round-trips, per-column fallbacks on truncated/empty/non-object/non-string values, nested `captureMalformedJsonReads` isolation and error forwarding, and unchanged SQLite `text` type, nullability, and `keyAsName` metadata on `agentSessionMessageTable`.
- Regression — `src/main/data/services/__tests__/AgentSessionMessageService.test.ts`: reproduces pre-fix failures across all four columns (`SyntaxError` on `stats`/`message_snapshot`/`delivery`, `SqliteError` on `data`) and verifies post-fix degradation, row-level `sessionId`/`messageId`/`malformedColumns`/`recovery` warnings, session continuation (`readAgentSessionPath`, `saveMessage`), `search`, `saveSessionCost`, `updateSessionMessage` repair with clean re-read, and `deleteSessionMessage`.
- Regression — `src/main/data/api/handlers/__tests__/agentSessionMessages.test.ts`: verifies Data API `list.GET`, `detail.GET` (with `deferToolOutputs: true`), `AgentSessionMessageEntitySchema.parse`, structured warning logs, `detail.PATCH`, and `detail.DELETE` with malformed `stats` and `data`.
- Regression — `pnpm exec vitest run --project main src/main/data/db/schemas/__tests__/_safeJsonColumn.test.ts src/main/data/db/schemas/__tests__/_columnHelpers.test.ts src/main/data/services/__tests__/agentSessionMessageTree.test.ts src/main/data/api/handlers/__tests__/agentSessionMessages.test.ts src/main/data/services/__tests__/AgentSessionMessageService.test.ts`: confirms all 5 affected main-process test files (211/211 tests) pass without weakening existing assertions.
- Regression — `pnpm db:migrations:check`: confirms zero Drizzle schema or migration drift with `migrations/` untouched.
