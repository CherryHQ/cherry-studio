# Agent Note: DeepSeek import tolerates export variations and isolates failures

Status: implemented

English | [中文](2026-11-29-deepseek-import-tolerance.zh.md)

## Problem

Issue #24831 follow-up reported real DeepSeek exports failing with `无法正常导入 DeepSeek 对话`. The importer aborted the whole archive on the first anomaly: strict `export_format_version: 3`, exact index/session and `message_count` matches, numeric message IDs, fixed role/status enums, string-only timestamps, exact-shape fragments, and attachment size equality. Preview loaded every conversation without isolation, and `AgentImportService.run` stopped at the first bad conversation, reporting `failed: 1` with no partial results.

## Decision

Parse defensively and fail per conversation, preserving the existing atomic per-conversation publication, digest/retry, and no-ZIP-copy guarantees:

- Accept `export_format_version >= 3` (numeric strings included); use the index as source of truth, ignore extra `chat_sessions/*.json` files, and ignore stale `message_count`.
- Coerce message/conversation/index/file IDs only between strings and finite numbers; objects and other types are rejected instead of stringifying to `[object Object]` and fabricating message links. Accept epoch seconds/milliseconds timestamps; uppercase roles with unknown defaulting to `ASSISTANT`; preserve unknown statuses with `FINISHED` mapping to success.
- Keep unknown fragment types (for example `PATTERN`) as inert history instead of aborting; malformed known fragments (for example `FILE` with `files: [null]` or `TOOL_SEARCH` with `results: ["bad"]`) map to a distinct inert `UNKNOWN` record with `originalType` preserved instead of keeping an executable `FILE`/`TOOL_*` type. Only validated `FILE`/`TOOL_*` fragments dispatch to attachment and tool handlers. Missing `queries`/`results`/`content` default to empty rather than failing, but a present non-string `content` (object/array/number, for `REQUEST`/`RESPONSE`/`THINK`) and a missing, null, or wrongly-typed tool `status` are malformed: they become inert `UNKNOWN` instead of stringifying to `[object Object]` visible text or inventing `FINISHED` completion. A non-string message `status` (object/array/number/boolean) degrades to `INCOMPLETE` and an object-valued search-result `site_name` makes its fragment inert `UNKNOWN`, instead of persisting a fabricated `[OBJECT OBJECT]` string; a null, empty, or whitespace `elapsed_secs` yields no elapsed time rather than a fabricated `thinkingMs: 0` (a real `0` still records `0`). The index `message_count` is ignored entirely (stale or wrongly-typed values included); messages are counted from the session files.
- Preserve unknown and malformed fragments through ZIP loading into persisted provenance: `DeepSeekImporter` records their original types in `importedHistory.inertFragments` without producing visible text or executable tool parts.
- Downgrade invalid attachment references to missing-file warnings: unsafe paths, missing entries, directory entries, size mismatches, and unsupported image payloads no longer abort the conversation.
- Preview skips malformed conversations per conversation but still enforces the aggregate 100,000-message cap outside the per-conversation catch, so an oversized archive still rejects before an operation is created. The run loop catches each conversation failure, increments `failed`, records `Failed <sourceId>: <reason>`, continues with the rest, and reports `completed` when at least one conversation publishes.
- Partial completion keeps `completed` and still offers Retry when `failed > 0`, reusing the existing operation and published receipts; `AgentImportPopup` shows Retry for `completed` with `failed > 0` and hides it only when everything succeeded.

This updates the failure behavior owned by [DeepSeek Agent import](../feature/2026-11-17-deepseek-agent-import.md), which previously failed unknown fragments, directory/size-mismatched attachments, and unsupported payloads.

## Alternatives considered

- Keep abort-on-first-error with clearer messages: rejected — real exports vary in IDs, timestamps, counts, and attachment metadata; a single stale field should not block dozens of valid conversations.
- Drop bad conversations silently with `completed` and no error: rejected — users need `failed` counts and the offending source ID to repair and retry.
- Reconstruct missing bytes or guess attachment contents: rejected — never invent history; surface a missing-file marker and keep provenance.

## Consequences

Valid conversations import even when siblings are malformed; malformed ones are counted, named in `operation.error`, and retryable without duplicating published sessions, including via Retry after partial `completed` with `failed > 0`. Unknown and malformed fragments contribute no visible parts or executable tool records but are retained in `importedHistory.inertFragments`. Size-mismatched or unsupported attachments appear as missing-file placeholders. Aggregate archives over 100,000 messages still reject at preview. Object-valued IDs still fail clearly instead of linking unrelated messages. Truly unsupported archives (version < 3, duplicate IDs, broken graphs, changed digests) still fail clearly.

## Verification

- Regression — `pnpm exec vitest run --project main src/main/ai/agentSession/import/__tests__/deepseek.test.ts src/main/ai/agentSession/import/__tests__/deepseekArchive.test.ts src/main/ai/agentSession/import/__tests__/DeepSeekImporter.test.ts src/main/ai/agentSession/import/__tests__/deepseekContent.test.ts src/main/ai/agentSession/import/__tests__/AgentImportService.test.ts`: 59 tests pass, covering string/number IDs with object-ID rejection, lowercase roles, numeric timestamps, unknown fragments as inert history with `PATTERN` preserved through ZIP loading into `inertFragments`, malformed `FILE`/`TOOL_SEARCH` mapped to inert `UNKNOWN` without completed tool records, non-string text content and missing/wrongly-typed tool status mapped to inert `UNKNOWN` without invented text or completion, non-string message status degrading to `INCOMPLETE`, object-valued `site_name` mapped to inert `UNKNOWN`, and null/empty `elapsed_secs` omitting `thinkingMs` while a real `0` is kept, version 3/4 acceptance with version 2 rejection, size-mismatch and unsafe-path downgrades, actually-stale (999/0) and wrongly-typed index counts with extra files, preview skipping malformed while still enforcing the aggregate message cap, and partial completion with `imported: 1 failed: 1` plus retry reusing published receipts.
- Regression — `pnpm exec vitest run --project renderer src/renderer/pages/settings/DataSettings/__tests__/AgentImportPopup.test.tsx src/renderer/pages/settings/DataSettings/__tests__/ImportMenuSettings.test.tsx`: 3 tests pass, including Retry offered on partial `completed` with `failed > 0` and hidden when everything succeeded.
