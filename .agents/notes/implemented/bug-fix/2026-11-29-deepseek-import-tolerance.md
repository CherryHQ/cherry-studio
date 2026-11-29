# Agent Note: DeepSeek import tolerates export variations and isolates failures

Status: implemented

English | [中文](2026-11-29-deepseek-import-tolerance.zh.md)

## Problem

Issue #24831 follow-up reported real DeepSeek exports failing with `无法正常导入 DeepSeek 对话`. The importer aborted the whole archive on the first anomaly: strict `export_format_version: 3`, exact index/session and `message_count` matches, numeric message IDs, fixed role/status enums, string-only timestamps, exact-shape fragments, and attachment size equality. Preview loaded every conversation without isolation, and `AgentImportService.run` stopped at the first bad conversation, reporting `failed: 1` with no partial results.

## Decision

Parse defensively and fail per conversation, preserving the existing atomic per-conversation publication, digest/retry, and no-ZIP-copy guarantees:

- Accept `export_format_version >= 3` (numeric strings included); use the index as source of truth, ignore extra `chat_sessions/*.json` files, and ignore stale `message_count`.
- Coerce message/conversation IDs between numbers and strings; accept epoch seconds/milliseconds timestamps; uppercase roles with unknown defaulting to `ASSISTANT`; preserve unknown statuses with `FINISHED` mapping to success.
- Keep unknown fragment types as inert history instead of aborting; malformed known fragments fall through to the same path. Missing `queries`/`results`/`content` default to empty rather than failing.
- Downgrade invalid attachment references to missing-file warnings: unsafe paths, missing entries, directory entries, size mismatches, and unsupported image payloads no longer abort the conversation.
- Preview skips malformed conversations; the run loop catches each conversation failure, increments `failed`, records `Failed <sourceId>: <reason>`, continues with the rest, and reports `completed` when at least one conversation publishes.

This updates the failure behavior owned by [DeepSeek Agent import](../feature/2026-11-17-deepseek-agent-import.md), which previously failed unknown fragments, directory/size-mismatched attachments, and unsupported payloads.

## Alternatives considered

- Keep abort-on-first-error with clearer messages: rejected — real exports vary in IDs, timestamps, counts, and attachment metadata; a single stale field should not block dozens of valid conversations.
- Drop bad conversations silently with `completed` and no error: rejected — users need `failed` counts and the offending source ID to repair and retry.
- Reconstruct missing bytes or guess attachment contents: rejected — never invent history; surface a missing-file marker and keep provenance.

## Consequences

Valid conversations import even when siblings are malformed; malformed ones are counted, named in `operation.error`, and retryable without duplicating published sessions. Unknown fragments contribute no visible parts but do not abort. Size-mismatched or unsupported attachments appear as missing-file placeholders. Truly unsupported archives (version < 3, duplicate IDs, broken graphs, changed digests) still fail clearly.

## Verification

- Regression — `pnpm exec vitest run --project main src/main/ai/agentSession/import/__tests__/deepseek.test.ts src/main/ai/agentSession/import/__tests__/deepseekArchive.test.ts src/main/ai/agentSession/import/__tests__/DeepSeekImporter.test.ts src/main/ai/agentSession/import/__tests__/deepseekContent.test.ts src/main/ai/agentSession/import/__tests__/AgentImportService.test.ts`: 46 tests pass, covering string/number IDs, lowercase roles, numeric timestamps, unknown fragments as inert history, version 3/4 acceptance with version 2 rejection, size-mismatch and unsafe-path downgrades, stale counts with extra files, and partial completion with `imported: 1 failed: 1`.
- Regression — `pnpm exec vitest run --project renderer src/renderer/pages/settings/DataSettings/__tests__/AgentImportPopup.test.tsx src/renderer/pages/settings/DataSettings/__tests__/ImportMenuSettings.test.tsx`: 2 tests pass.
