# Agent Note: Agent session persisted tool-output trim

Status: implemented

English | [中文](2026-12-01-agent-session-persisted-tool-output-trim.zh.md)

## Problem

Agent sessions stored full tool results verbatim in message parts. One ordinary install measured 10,151 stored messages totaling 1,122 MB, with the largest single message at 15.8 MB and the largest session at 398 messages / 303 MB. `dynamic-tool.output` was 82.8% of the payload, dominated by `Read` (872.1 MB across 7,081 calls, ~126 KB average). Opening such sessions stalls the window for seconds and `listSessionMessages` exhausts memory (`SQLITE_NOMEM`, #23359); long sessions also crash the renderer/main process (#24061). The sidecar split in [2026-11-08-agent-session-tool-output-storage](./2026-11-08-agent-session-tool-output-storage.md) moved bodies out of the list path but still stores them in full in `agent_session_tool_output`, so storage grows unbounded.

Root cause: chat's `MessageServiceBackend` calls `trimOversizedToolOutputs()` before the terminal write, but `AgentSessionMessageBackend.persistAssistant` wrote `finalMessage.parts` directly with no trim. Native agent `Read` outputs (`dynamic-tool` with `{ text, ... }`) have no registry codec, so they also fell through `trimWholeText` (plain-string / MCP-envelope only) and stayed full.

## Decision

Apply persist-time trimming to the agent write path, mirroring chat:

- `AgentSessionMessageBackend.persistAssistant` is now async and calls `trimOversizedToolOutputs(parts, contextSettingsOverride)` before `saveMessage` (globals default, 50k threshold). Callers in `AgentSessionRuntimeService` (`settleFromNativeOutcome`, `closeEntry`) await it.
- Added a generic `text`-field trim lane in `trimToolOutputs.ts` for outputs without a registered codec (native `Read`, `FsReadOutput { kind:'text', text }`): oversized `text` moves to a FileManager entry, skeleton keeps a bounded snippet (`entities` shape, key `/text`). Existing codec and whole-text lanes are unchanged.
- Added `'tool_output'` to `agentSessionMessageRoles` with migration `0045_mushy_squadron_supreme.sql` (recreate `agent_session_message_file_ref` check constraint). `replaceAgentSessionMessageFileRefsTx` now extracts `$persistedToolOutput` blob refs and writes `tool_output` refs, so trimmed blobs survive `delete_when_unreferenced` cleanup — mirroring chat's `extractChatMessageFileRefs`.

This partially supersedes [2026-11-08-agent-session-tool-output-storage](./2026-11-08-agent-session-tool-output-storage.md), which rejected FileManager blobs for agent-runtime. Field evidence from #24555 (10–15 MB messages, 303 MB sessions) reverses that tradeoff for the persist lane only: the transport sidecar (`$deferredToolResult` + `agent_session_tool_output`) is unchanged, and trimmed envelopes inflate via the existing `persistedToolOutput` + `toolResultRead` path.

## Alternatives considered

- **Increase list timeout / page size only**: rejected, masks main-thread SQLite + JSON cost instead of reducing stored bytes.
- **Backfill / compact existing 1.1 GB installs in this change**: deferred, requires FileManager writes inside migration with resume/progress; new writes are now bounded, old rows remain readable via deferred reads.
- **Strip `callProviderMetadata` / `resultProviderMetadata` and cap `reasoning.text` here**: deferred as secondary (2.2% + 7.0% of payload); metadata is needed for rendering/replay gating and reasoning replay state must be preserved. Tool outputs (82.8%) dominate.
- **Store truncated JSON directly in the sidecar**: rejected, reconstruction would return the wrong shape; the `entities` envelope preserves skeleton identity and inflates without the producing codec.

## Consequences

- New agent turns exceeding the truncate threshold persist only head/tail excerpts plus FileManager blobs; `agent_session_tool_output` stops growing for trimmed calls and `entityJsonBytes` stays small.
- Trimmed blobs are pinned by `agent_session_message_file_ref(role='tool_output')` until the owning message is deleted; missing blobs degrade to excerpts via `resolvePersistedToolOutput`.
- Existing oversized rows are untouched and still load via deferred reads; operators reclaim them by deleting old sessions until a compaction backfill lands.
- `persistAssistant` is now async; direct callers and tests await it.

## Verification

- Regression — `pnpm vitest run --project main src/main/ai/streamManager/persistence/__tests__/trimToolOutputs.test.ts`: generic native `Read { text }` trims to `entities` with `/text` blob, existing 24 cases still pass.
- Regression — `pnpm vitest run --project main src/main/data/services/__tests__/AgentSessionMessageService.test.ts -t "tool_output ref"`: agent message with `$persistedToolOutput` writes one `tool_output` ref.
- Regression — `pnpm vitest run --project main src/main/ai/agentSession/persistence/__tests__/AgentSessionMessageBackend.test.ts src/main/data/services/__tests__/LocalAgent.test.ts`: 7 + 9 passed with async persist.
- Regression — `pnpm vitest run --project main src/main/ai/agentSession/__tests__/RootMessageProjection.test.ts src/main/ai/agentSession/__tests__/relocateSystemWorkspaces.test.ts src/main/ai/agentSession/__tests__/AgentSessionArchivePersistence.integration.test.ts`: 141 passed after async conversion.
- Regression — `pnpm db:migrations:check`: schema matches migration 0045.
