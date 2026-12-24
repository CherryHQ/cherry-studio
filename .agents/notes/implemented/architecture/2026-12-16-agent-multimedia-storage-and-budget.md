# Agent Note: Unified agent multimedia storage, outbound projection, and long-session budget

Status: implemented

English | [中文](2026-12-16-agent-multimedia-storage-and-budget.zh.md)

## Problem

Long-running Agent sessions that read screenshots, documents, audio, video, or binary resources hit reliability and size walls in production (`v2.2.6` diagnostics) and on `main` after [#27016](https://github.com/CherryHQ/cherry-studio/pull/27016) ([agent-image-history-budget](../../archived/bug-fix/2026-12-08-agent-image-history-budget.md)). Four concrete gaps remained, complementary to [agent-image-byte-paths](../../proposed/architecture/2026-11-16-agent-image-byte-paths.md) (whose P1 observation sharing remains proposed and P3 repeated-validation caching landed in `src/main/ai/messages/fileProcessor.ts`):

1. **Split persistence between user attachments and Agent tool media.** User uploads go through `FileManager` (`file_entry` + `contentHash` + `agent_session_message_file_ref`) and keep lightweight references in messages. By contrast, Agent tool-result images, audio, video, and embedded MCP `resource.blob` payloads remained inline base64 inside `agent_session_message` / `agent_session_tool_output` / `message`, producing multi-MB SQLite rows, oversized diagnostics exports, and repeated IPC/hydration copying. `agentSessionMessageRoles` in `src/shared/data/types/file.ts` lacked `'tool_output'`.
2. **High outbound compaction and pruning thresholds still replayed multi-MB historical images every turn.** Under `src/main/features/apiGateway/utils/imageHistoryBudget.ts`, compaction only ran above `bodyLimit / 8` (4 MiB for 32 MiB upstreams such as Cherry Cloud) and pruning only ran above `5/8` (20 MiB down to 12 MiB). In 50–86 step production tasks with 10 `read` images of 200–550 KiB each (~2.82 MiB base64 total), neither threshold fired; every turn re-uploaded raw PNG/base64 payloads, pushing upload and vision-prefill latency into upstream timeouts (31–100s HTTP 500 and nginx 502).
3. **Missing image-count caps, non-image media accounting, source-path placeholders, switched-model gating, Chat-side budgeting, and reactive rejection recovery.**
   - No per-request image-count cap existed for providers/models with tighter limits (e.g. Mistral/Pixtral 8 images).
   - Non-image inline `data:` payloads (`application/pdf`, `video/*`, `audio/*`) were excluded from byte budgeting.
   - Omitted-image placeholders omitted local file paths and Chat recovery hints, switched non-vision models could still receive historical image blocks, Chat threads (`AiService`) bypassed outbound media budgeting, and HTTP `413` / bad-media `400` rejections failed without recovery.
4. **Unrecovered HTTP/2 stream resets.** `recoverableModelTransportFailure` in `src/main/ai/runtime/aiSdk/failureFacts.ts` matched `/^net::(ERR_[A-Z_]+)$/` (excluding digits such as `2`) and omitted `ERR_HTTP2_*`, while `src/shared/utils/errorCategory.ts` classified `net::ERR_HTTP2_PROTOCOL_ERROR` as `unknown`, failing multimodal streams immediately instead of triggering transport retry.

## Decision

The fix ships five complementary layers (`L0`–`L4`), partially superseding [agent-image-history-budget](../../archived/bug-fix/2026-12-08-agent-image-history-budget.md) on outbound thresholds, image-count limits, and runtime ownership while preserving its current-turn coordinate invariant, step-rounded prefix-cache stability, and `PI_TOOL_IMAGE_RESIZE` intake cap, and complementing [agent-image-byte-paths](../../proposed/architecture/2026-11-16-agent-image-byte-paths.md). Rather than keeping stateful offloading inside `apiGateway`, pure compression and budgeting live in `src/main/ai/messages/outboundMediaBudget.ts`, `pi-durable` uses a native extension (`beforeRequest` + `afterTools` + immutable `ContextEdit`), Chat (`AiService`) applies it directly before dispatch, and `apiGateway` (`imageHistoryBudget.ts`) serves as a stateless safety net for external CLIs (`claude-code`, `codex`, `acp`).

### L0 — Transport reliability (`net::ERR_HTTP2_*` recovery)

- `recoverableModelTransportFailure` in `src/main/ai/runtime/aiSdk/failureFacts.ts` matches `/^net::(ERR_[A-Z0-9_]+)$/` and maps `ERR_HTTP2_PROTOCOL_ERROR`, `ERR_HTTP2_PING_FAILED`, `ERR_HTTP2_SERVER_REFUSED_STREAM`, `ERR_INCOMPLETE_CHUNKED_ENCODING`, and `ERR_EMPTY_RESPONSE` to `'interrupted'`.
- `classifyErrorCategory` in `src/shared/utils/errorCategory.ts` classifies `err_http2_*` as `'stream'` so `customFetch` wraps them in `ProviderTransportError('stream', cause)` for automatic retry.

### L1 — Content-addressed tool-output media persistence (`FileManager` + `tool_output` refs)

- `agentSessionMessageRoles` in `src/shared/data/types/file.ts` includes `'tool_output'`, backed by migration `migrations/sqlite-drizzle/0060_absent_boom_boom.sql` updating `asmfr_role_check` on `agent_session_message_file_ref` while preserving existing rows, FKs, and indexes.
- Pure schema and ref-extraction contracts live in `src/shared/ai/toolMediaRef.ts` (`image_ref`, `audio_ref`, `video_ref`, `resource.blobRef`, `hasInlineToolMedia`, `collectToolOutputMediaRefIds`) so `src/main/data/` services remain decoupled from `@main/ai/`.
- `src/main/ai/contextBuild/toolMediaStore.ts` externalizes inline `image`, `audio`, `video`, and `resource.blob` payloads into content-addressed `FileManager` entries (`origin: 'internal'`, `cleanupPolicy: 'delete_when_unreferenced'`, deduplicated by `hashContent(bytes)` + `mimeToExt` extension + exact byte size; narrowed by `ToolOutputMediaEntry`).
- `AgentSessionMessageBackend.persistAssistant` remains synchronous; its write through `AgentSessionMessageWriter` schedules best-effort post-save externalization (`externalizePersistedAgentSessionToolMedia` -> `AgentSessionMessageService.replaceToolOutputMedia`) when inline or deferred tool media needs it, atomically rewriting `agent_session_message_part` or `agent_session_tool_output` rows and syncing `agent_session_message_file_ref` (`role: 'tool_output'`) inside `withWriteTx`. Chat persistence (`trimToolOutputs.ts` + `MessageService.ts`) externalizes before save and tracks `chat_message_file_ref` (`role: 'tool_output'`).
- Read-back paths serve both externalized refs and legacy inline payloads transparently: `toolResultImageResources.ts` serves `image_ref` via `cherry-media://tool-result/...`; `mcpToolResources.ts`, `scopedResources.ts` (`hydrateResourceBlobRef`), and `mcp/utils.ts` restore `resource.blobRef` for follow-up `mcp_resource_read` calls; `FileManager.runEntryCleanup()` reclaims unreferenced internal blobs once all message refs cascade-delete and the 1-hour grace window passes.
- Agent-session message writes route through `src/main/ai/agentSession/persistence/AgentSessionMessageWriter.ts`: synchronous `*WithDeferredToolMedia` writers preserve terminal persistence ordering and schedule externalization themselves, while `ChildThreadProjection` prepares `PersistedMessageParts` before its transaction so durable archive re-projection never rewrites externalized rows inline. `scripts/lint/tool-media-boundary.mjs` rejects raw message writes outside the writer/service, `PersistedMessageParts` casts, and raw SQL against message tables outside `src/main/data/`.
- Legacy inline rows from before L1 (and rows re-projected by the durable child archive path) are externalized by a one-shot startup job (`agent-session.tool-media-backfill`, `src/main/ai/agentSession/tasks/toolMediaBackfillJobHandler.ts`). `AgentSessionMessageService.listInlineToolMediaMessageBatch` scans messages in id-ordered pages and detects image/audio/video/`resource.blob` blocks in `dynamic-tool` or legacy `tool-*` parts and `agent_session_tool_output`; the job reuses `externalizePersistedAgentSessionToolMedia`, resumes from the `app_state` key `agentSession:toolMediaBackfill` (`scanCursor`), retries only failed messages with bounded attempts, and writes a bare `{ version: 1 }` marker on completion. Durable archives (`.durable/*.sqlite`) are not touched because `pi-durable` replays its own inline base64.
- `PI_TOOL_IMAGE_RESIZE.maxBytes` in `src/main/ai/runtime/piDurable/gatewayModelBinding.ts` is tightened to `1 MiB` raw (~`1.33 MiB` base64) while keeping `@earendil-works/pi-durable` unforked.

### L2 — Shared two-zone outbound compression and deterministic cache

- `src/main/ai/messages/outboundMediaBudget.ts` and `src/main/utils/image.ts` (`reencodeImageSameDimensions`, `compactHistoricalImage`) split outbound images at `resolveProtectedMessageIndex`:
  - **Current turn:** preserves exact pixel dimensions; only re-encodes images exceeding `currentTurnMaxBytes` (`min(1.5 MiB, bodyLimit / 8)`) at quality `80` (opaque to JPEG, alpha to WebP) when strictly smaller.
  - **Historical turns:** downscales images above `HISTORICAL_IMAGE_COMPACT_THRESHOLD` (`256 KiB` wire) inside `1568 px` longest edge and encodes via quality ladder `75 -> 60` targeting `<= 384 KiB` wire (opaque to JPEG, alpha to WebP) when strictly smaller.
- Deterministic variants cache by `${sha256(base64)}_${profile}` in a 64-entry memory LRU backed by the disposable `feature.ai.media_cache` (`Cache/AiMedia`) path registered in `src/main/core/paths/pathRegistry.ts`.

### L3 — `pi-durable` native `ContextEdit` offload, Chat-side budgeting, and stateless gateway fallback

- `outboundMediaBudgetFor` enforces dual watermarks (default 32 MiB upstream: `12 -> 6 MiB` step `3 MiB`, Radeon 5 MiB: `3 -> 1.5 MiB` step `768 KiB`; default `20 -> 10` images step `5`, Mistral/Pixtral `8 -> 4` step `2`), counting all inline `data:` `image/*`, `application/pdf`, `video/*`, and `audio/*` bytes (`inlineMediaWireBytes`), while protecting current-turn media.
- **Pi Durable (`src/main/ai/runtime/piDurable/durableMediaExtension.ts`):** `createDurableMediaTasksExtension()` registers `cherry.image_offload` once in `DurableBackend.ts`, and `createDurableMediaExtension()` installs `cherry.media` in `durableDesktop.ts` (policy updated on `reconcile`). `afterTools` schedules `cherry.image_offload` to commit immutable `EntryRecord.edits` (`ContextEdit` `replace`) with deterministic source-path placeholders, and `beforeRequest` projects switched non-vision routes (`!supportsImage`) plus two-zone compression and pre-tool pruning.
- **Chat (`src/main/ai/AiService.ts`):** for `request.contextOwner !== 'caller'`, runs `compactOutboundMedia` + `pruneOutboundMedia(..., { recoveryHint: 'read_file' })`.
- **Stateless `apiGateway` fallback (`src/main/features/apiGateway/utils/imageHistoryBudget.ts` + `prepareGatewayMessage.ts`):** delegates statelessly to `outboundMediaBudget.ts` for external CLIs (`claude-code`, `codex`, `acp`).

### L4 — Reactive rejection recovery (`reactiveMediaRetry.ts`)

- `reactiveMediaRetry` in `src/main/ai/runtime/aiSdk/retry/reactiveMediaRetry.ts` is wired into `requestRepairs` in `src/main/ai/runtime/aiSdk/retry/createRetryableWrap.ts` (capped at `MAX_REACTIVE_MEDIA_RETRIES = 2` per call, never replaying Cherry Cloud 409 conflicts).
- On HTTP `413` or classified budget-rejection `400`, it replaces half of the historical inline media (or the single largest inline payload if no historical media exists) with deterministic `[media omitted ...]` placeholders and retries without modifying persisted history.
- On classified bad-media `400` (e.g., corrupt or unsupported image), it replaces the newest inline media block with `[media omitted because the provider rejected this <modality> payload ...]` and retries.

## Alternatives considered

- **Stateful offloading or budgeting inside `apiGateway`:** rejected because `apiGateway` sits below `pi-durable` context accounting and UI projections, cannot cleanly extract `sourcePath`, cannot inform `contextUsage()`/compaction, and misses Chat (`AiService`).
- **Maintaining a custom disposable `Cache` offload store instead of `pi-durable` `ContextEdit`:** rejected because `pi-durable` natively applies `EntryRecord.edits` monotonically across restarts and forks without mutating original entries or UI rendering.
- **Forking `@earendil-works/pi-durable` or boosting `objectStream` 500/502 retries:** rejected to avoid upstream fork burden and masking large-payload prefill latency.
- **Shipping a cross-call session ratchet cache or Files API uploads in `L4`:** kept `L4` strictly stateless per-call in `reactiveMediaRetry.ts` for clean AI SDK retry semantics; Files API integration stays deferred to a dedicated Spec.
- **Externalizing legacy inline media in a blocking SQL migration or synchronous boot pass:** rejected because externalization needs async `FileManager` content-addressed file writes and per-message failure isolation; a migration would block DB open on multi-GB volumes and could not retry or resume. The job records the scan cursor and pending failures in `app_state` instead.

## Consequences

- Agent and Chat transcripts store compact `*_ref` / `resource.blobRef` pointers instead of multi-MB binary base64, while legacy inline rows remain readable and are externalized in the background by the one-shot startup backfill.
- Historical downscaled images trade pixel-level sharpness and PNG alpha on older turns for ~5–8x lower outbound payload size and stable KV cache prefixes across turns; original files stay preserved on disk via `sourcePath` or `FileManager` until unreferenced cleanup reclaims them after the 1-hour grace window.
- Provider Files API upload (`#19706`) and cross-turn adaptive limit learning remain follow-up extension points rather than part of this change.

## Verification

- Regression — `pnpm test:main` (19 suites: `toolMediaStore`, `toolResultImageResources`, `mcpToolResources`, `outboundMediaBudget`, `multimediaPipeline.aimock.integration`, `utils` [mcp], `mcpToolResourceRead`, `trimToolOutputs`, `AgentSessionMessageBackend`, `failureFacts`, `reactiveMediaRetry`, `createRetryableWrap`, `durableMediaExtension`, `anthropicAgent.integration`, `pathRegistry`, `image`, `AgentSessionMessageService`, `MessageService`, `applyMigrations.populated`) and `AiService.test.ts`: all 666 tests across the 19 focused suites plus 203/203 `AiService` tests pass on rebased `origin/main` with `0060_absent_boom_boom.sql`.
- Regression — `pnpm exec vitest run src/shared/utils/__tests__/errorCategory.test.ts`: 350/350 tests pass, covering `err_http2_*` stream classification without disturbing existing error categories.
- Regression — `pnpm test:main src/main/ai/messages/__tests__/multimediaPipeline.aimock.integration.test.ts`: 3/3 live-HTTP tests against `@copilotkit/aimock` verify end-to-end `L2` historical JPEG downscaling (`1568x784`), `L3` `cherry.image_offload` monotonic KV-prefix preservation and non-vision downgrade/recovery, `L4` live HTTP 413/400 recovery, and Chat outbound budget pruning.
- Regression — `pnpm test:main src/main/ai/contextBuild/__tests__/toolMediaStore.test.ts`: 7/7 tests pass against `setupTestDatabase()` and real `FileManager`, covering `image`/`audio`/`video`/`resource.blob` deduplication, `resource.blobRef` MCP read-back, `agent_session_message_part` + `agent_session_tool_output` post-save externalization, and physical blob deletion via `fm.runEntryCleanup()` after message deletion and the 1-hour grace window.
- Regression — `pnpm lint`, `pnpm db:migrations:check`, `pnpm docs:check`, and `git diff --check`: all pass cleanly with 0 warnings and 0 errors.
- Regression — `vitest run --project main src/main/ai/agentSession/__tests__/toolMediaBackfillJobHandler.test.ts`: 7/7 tests pass, covering image/audio externalization in `dynamic-tool` and legacy `tool-*` parts, page-cursor scanning past non-candidates, retry of only failed messages, bounded-attempt abandonment, abort handling, and completion marker behavior.
- Regression — `vitest run --project main` on `AgentSessionRuntimeService.test.ts`, `toolMediaStore.test.ts`, and `AgentSessionMessageService.test.ts`: 296 + 27 + 160 tests pass. `tsrs --noEmit --fast -p tsconfig.node.json --composite false` and `oxlint --deny-warnings` on the changed files pass cleanly.
