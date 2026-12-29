# Agent Note: Defer oversized tool inputs and canonical edit payloads across the renderer boundary

Status: proposed

English | [中文](2026-12-30-deferred-tool-input-and-edit-payloads.zh.md)

## Problem

Long Agent sessions that perform many file edits and writes retain hundreds of megabytes of live strings in the renderer V8 heap even when `deferToolOutputs: true` is enabled and only a single tab is open. `projectMessagePartForRenderer` currently defers only oversized `part.output`, `part.errorText`, and `resultProviderMetadata` above `32 KiB`, while passing every `part.input` and every `callProviderMetadata.cherry.canonicalTool` edit/write text field (`oldString`, `newString`, `content`, `hunks`, `edits`, diff `blocks`) inline across IPC and pinning them in every renderer message cache and turn-diff projection.

Every message list page and live stream patch crossing from Main into the Renderer must obey a single bounded inline payload invariant for both tool inputs and tool outputs, hydrating full edit hunks and raw inputs on demand only when inspected.

## Current behavior and evidence

In a post-GC V8 heap snapshot captured from a single-tab long Agent session (`596.24 MiB` retained heap, `432.12 MiB` strings), tool edit payloads dominated live memory even with `deferToolOutputs: true`:

| Location | What stays inline today | Measured / observed impact |
| --- | --- | --- |
| `src/main/utils/messageOutputProjection.ts` (`projectMessagePartForRenderer`, `projectAgentNonTextPart`, `projectStreamChunkForRenderer`) | Defers `part.output`, `part.errorText`, and `resultProviderMetadata` above `DEFER_TOOL_OUTPUT_BYTES` (`32 KiB`) and strips `canonicalTool.output`. Leaves `part.input` and `canonicalTool.{oldString, newString, content, hunks, edits, blocks}` untouched. | `canonicalTool.{oldString, newString}` retained `263.07 MiB` across 1,548 strings in a single session; `part.output` below `32 KiB` retained another `37.73 MiB`. |
| Edit / Write / MultiEdit tool parts | Both `part.input` (`old_string`, `new_string`, `content`, `edits`) and `callProviderMetadata.cherry.canonicalTool` carry copies of the same file/patch text. | Every edit or write tool call duplicates large source text twice inside the same projected part. |
| `src/renderer/services/agentDiff/fileEdits.ts` (`projectFileEdits`) & `src/renderer/pages/agents/diff/agentTurnDiffModel.ts` | Reads `canonical.oldString`, `canonical.newString`, `canonical.content`, `canonical.hunks`, and `canonical.edits` synchronously from message parts to build line stats and diff hunks. | Forces full diff text to stay resident in renderer message arrays even when the user never expands the tool card or opens the diff viewer. |
| `src/renderer/services/aiTransport/ToolResultService.ts` & `src/main/ipc/handlers/ai.ts` (`ai.tool.get_result`) | Already implements byte-bounded (`16 MiB` LRU) on-demand retrieval keyed by `DeferredToolResultRef` (`topicId`, `messageId`, `partId`, `toolCallId`), but only serves `output` / `errorText` / `resultProviderMetadata`. | No on-demand retrieval channel exists for deferred `input` or `canonicalTool` edit hunks. |

The existing [Agent session timeline and context transfer decision](../../implemented/architecture/2026-11-19-agent-session-timeline-and-context-transfer.md) established the `DeferredToolResultRef` addressing contract for tool outputs; this Spec extends that boundary to tool inputs and canonical edit payloads.

## Bounded context and domain model

A **projected tool part** in the renderer carries two distinct layers of data:

1. **Inline summary metadata (always bounded, synchronous)**: tool identity (`toolCallId`, `toolName`, `state`), `canonicalTool.kind`, `filePath`, `changeKind`, `partial`, `replaceAll`, precomputed `editStats` (`additions`, `deletions`, `hunkCount`), short display excerpts, and any small payload whose serialized UTF-8 size stays at or below the inline transport budget (`DEFER_TOOL_PAYLOAD_BYTES`, target `16 KiB`).
2. **Deferred heavy payload (Main-owned, on-demand)**: full `part.input`, full `canonicalTool` text fields (`oldString`, `newString`, `content`, `hunks`, `edits`, diff `blocks`), and oversized `part.output` / `errorText` / `resultProviderMetadata`. These remain persisted in Main's SQLite message/sidecar storage and are represented in the renderer by a typed `DeferredToolPayloadRef` (`topicId`, `messageId`, `partId`, `toolCallId`, `section: 'input' | 'canonicalEdit' | 'output'`, `byteLength`).

SQLite persistence remains the single source of truth for full tool inputs, canonical edit hunks, and outputs. Message projection never mutates persisted Main records; it only projects the renderer wire view.

## Ownership and boundaries

`src/main/utils/messageOutputProjection.ts` is the sole chokepoint that enforces the inline byte budget on every tool part entering the renderer — covering message history queries (`AgentSessionMessageService.toHistoryMessages`, `messages` DataApi handlers) and live stream patches (`projectAgentNonTextPart`, `projectStreamChunkForRenderer`).

```text
SQLite / Agent Runtime (full input, canonicalTool, output)
                  |
                  v  projectMessagePartForRenderer / projectAgentNonTextPart
      [Bounded inline summary + DeferredToolPayloadRef]  (<= 16 KiB per field)
                  |  IPC / DataApi
                  v
   Renderer message list / SessionChangeIndex (lightweight metadata & editStats only)
                  |
                  |  user expands tool card or opens file diff
                  v
   ToolResultService (16 MiB byte-LRU) ---> ai.tool.get_result / get_payload ---> Main SQLite
```

- **Main projection (`messageOutputProjection.ts`)**: computes missing `editStats` before stripping oversized edit hunks, strips duplicated `part.input` text whenever `canonicalTool` already owns the edit representation, and replaces any remaining oversized `input` / `canonicalTool` edit text / `output` with a typed deferred reference.
- **Main retrieval (`src/main/ipc/handlers/ai.ts`)**: resolves deferred `input` and `canonicalEdit` sections from the same `(topicId, messageId, partId, toolCallId)` archive row, honoring `purpose: 'preview' | 'full'` byte bounds.
- **Renderer cache (`ToolResultService`)**: owns the single byte-bounded (`16 MiB`) LRU cache for hydrated deferred payloads, keyed by `(ref, section, purpose)`.
- **Renderer consumers (`fileEdits.ts`, `agentTurnDiffModel.ts`, `AgentToolRenderer`, `DiffReviewPanel`)**: render file lists, badges, and `+N/-M` line counts synchronously from inline metadata, and asynchronously hydrate hunks via `ToolResultService` only when a card is expanded or a file diff is opened.

## Invariants

- No projected tool part crossing into the renderer via history queries or live stream patches may carry an inline `part.input`, `canonicalTool` edit/write text payload, or `part.output` exceeding `DEFER_TOOL_PAYLOAD_BYTES` (except bounded citation skeletons already constrained by the same limit).
- When `callProviderMetadata.cherry.canonicalTool` is present for an `edit`, `multi_edit`, or `write` tool call, duplicate raw file/patch strings (`old_string`, `new_string`, `content`, `edits`) are never transmitted a second time inside `part.input`.
- Precomputed `editStats` (`additions`, `deletions`) and `filePath` / `changeKind` remain synchronously available on deferred edit parts so turn footers, `SessionChangeIndex` file lists, and collapsed tool cards require zero IPC round-trips on session load.
- Hydrating a deferred payload in `ToolResultService` never mutates the cached message part in SWR or `MessageProjectionService`; hydrated data lives exclusively inside `ToolResultService`'s bounded byte-LRU cache and can be evicted cleanly under memory pressure.
- Legacy persisted messages without precomputed `editStats` still compute stats on demand during Main projection before deferring, without requiring a destructive SQLite migration.

## Lifecycle, failure, and recovery

| Event | Required result |
| --- | --- |
| Session history page load (`deferToolOutputs: true`) | Main projects every tool part through `messageOutputProjection.ts`. Collapsed timeline cards and `SessionChangeIndex` render `filePath`, `changeKind`, and `+N/-M` counts immediately with zero `ai.tool.get_result` calls. |
| Live streaming tool call (`input-streaming` → `input-available` → `output-available`) | Live patches apply the same inline budget once a tool call completes (and cap oversized `input-available` payloads), emitting a `DeferredToolPayloadRef` whose `partId` matches the persisted archive row. |
| User expands a deferred Edit/Write tool card or selects a file in `DiffReviewPanel` | Consumer requests the deferred `canonicalEdit` / `input` payload through `ToolResultService` (`purpose: 'preview'` first, `'full'` on explicit expand/copy). While loading, UI displays a bounded skeleton without blocking other files. |
| Export, copy, or fork | Export and copy paths resolve `'full'` payloads via Main/IPC rather than reading stripped renderer message parts. Session fork operates on Main SQLite rows directly and is unaffected. |
| Archive row deleted, truncated, or IPC error during hydration | `ToolResultService` surfaces a structured unavailable/error state for that card or file diff with a retry action; other files and the message timeline remain functional and never crash. |
| Memory pressure across long sessions or tab switches | `ToolResultService` evicts least-recently-used hydrated payloads once the `16 MiB` byte budget is exceeded; re-opening an evicted file re-fetches transparently from Main. |

## Falsifiable assumptions and revisit conditions

This assumes that users inspect only a small fraction of historical edit/write hunks at any one time, so moving full edit text out of renderer message arrays into `ToolResultService`'s `16 MiB` LRU will cut single-session retained string memory from hundreds of megabytes to a bounded tens-of-megabytes ceiling. If a workflow requires synchronous full-text search across every historical edit hunk in the renderer (rather than Main SQLite FTS), revisit whether search belongs in Main instead of hydrating renderer parts. If computing `editStats` in Main during history projection adds measurable query latency (`> 5 ms` per 50-message page), persist `editStats` at write time in `AgentSessionMessageWriter` as a follow-up.

## Alternatives considered

1. **Keep edit payloads inline and rely only on `SessionChangeIndex.dispose()` / tab LRU eviction**: rejected because even a single active tab retained `263.07 MiB` of `canonicalTool.{oldString, newString}` strings after GC; tab eviction cannot cap memory inside an active long session.
2. **Shrink `DEFER_TOOL_OUTPUT_BYTES` alone without deferring `part.input` / `canonicalTool`**: rejected because `part.output` accounted for only `37.73 MiB` compared to `263.07 MiB` in `canonicalTool.{oldString, newString}`.
3. **Mutate SWR message parts in place when hydrating diffs**: rejected because in-place hydration would re-pin hundreds of megabytes in SWR caches permanently, defeating the `16 MiB` byte-LRU bound.

## Proposal

Deliver in two stacked implementation layers above this Spec:

1. **Layer 1 — Shared schema, Main projection, and IPC retrieval**:
   - Define `DeferredToolPayloadRef` / deferred edit-hunk marker types in `src/shared/ai/transport.ts` and `DEFER_TOOL_PAYLOAD_BYTES` (`16 * 1024`) in `src/main/utils/messageOutputProjection.ts`.
   - Extend `projectMessagePartForRenderer` and `projectAgentNonTextPart` to strip duplicate edit/write strings from `part.input` when `canonicalTool` is present, compute `editStats` before deferral when absent, and replace oversized `input`, `canonicalTool` edit text, and `output` payloads with typed deferred refs.
   - Extend `ai.tool.get_result` (or add a companion section parameter on the existing schema in `src/shared/ipc/schemas/ai.ts` and `src/main/ipc/handlers/ai.ts`) to return deferred `input` and `canonicalEdit` payloads with `preview` / `full` sizing.
2. **Layer 2 — Renderer lazy hydration & diff consumers**:
   - Extend `ToolResultService` (`src/renderer/services/aiTransport/ToolResultService.ts`) to cache and deduplicate deferred `input` / `canonicalEdit` fetches inside its existing `16 MiB` byte-LRU budget.
   - Update `fileEdits.ts`, `agentTurnDiffModel.ts`, `AgentToolRenderer`, and `DiffReviewPanel` to consume inline `editStats` synchronously and lazily hydrate hunks via `ToolResultService` when a card or file diff is expanded.
   - Add an architecture contract test asserting that projecting a synthetic session with large edit/write/output parts produces renderer parts strictly within the byte budget while preserving `filePath`, `changeKind`, and `editStats`.

## Compatibility and migration

No SQLite schema migration is required because full `part.input`, `canonicalTool`, and `part.output` rows are already persisted in Main. Existing stored messages are projected on read; legacy parts without `editStats` compute stats in Main before deferring. The IPC schema extension is backwards-compatible by defaulting `section` to `'output'` when omitted. Rollback reverts both layers without affecting persisted user data.

## Acceptance criteria

- AC1 — Projecting stored or live Edit, Write, MultiEdit, and generic tool parts with payloads exceeding `DEFER_TOOL_PAYLOAD_BYTES` (`16 KiB`) strips duplicate `part.input` text and replaces oversized `input`, `canonicalTool` edit text, and `output` with typed deferred refs while preserving `filePath`, `changeKind`, and `editStats`. (verification: unit)
- AC2 — `ai.tool.get_result` resolves deferred `input`, `canonicalEdit`, and `output` sections from the owning archive row for both `preview` and `full` purposes and returns structured errors when the target part is absent. (verification: unit)
- AC3 — Collapsed Agent timeline cards, turn diff footers, and `SessionChangeIndex` render `filePath`, `changeKind`, and `+N/-M` line stats synchronously on session load without invoking `ai.tool.get_result`, and lazily hydrate full hunks through `ToolResultService` only when expanded or selected in `DiffReviewPanel`. (verification: renderer)
- AC4 — Hydrating deferred edit payloads stays bounded by `ToolResultService`'s `16 MiB` byte-LRU cache without mutating cached SWR message parts, and re-opening an evicted diff re-fetches cleanly. (verification: renderer)
- AC5 — Opening a long Agent session with repeated large file edits in Electron shows a measurable reduction in post-GC renderer string retention (`canonicalTool.{oldString, newString}` no longer pinned across all collapsed historical turns) with working diff inspection and copy/export. (verification: Electron)

## Risks

- **Hidden synchronous consumers of `part.input` or `canonicalTool.oldString`**: a component or export helper reading `oldString` / `content` directly without checking the deferred marker could render empty diffs or truncated exports. Mitigate by auditing every `canonicalTool` and `part.input` consumer during Layer 2 and covering diff cards, `DiffReviewPanel`, and export helpers with renderer tests.
- **Main-thread CPU spike when computing `editStats` on cold history loads**: computing line diffs for dozens of legacy oversized edits during a single page read could add IPC latency. Mitigate by bounding per-hunk line-stat work (matching `diffStats.ts`'s `512 KiB` guard) and verifying page-load latency in unit benchmarks.
