# Agent Note: Bound agent session message reads before loading payloads

Status: implemented

English | [中文](2026-11-03-agent-session-message-read-budget.zh.md)

## Problem

Issue #23359 reports an allocation failure while reading agent session history. The old `listSessionMessages` path materialized full rows and parsed their JSON before the handler could defer large tool outputs. A message-count limit did not bound payload bytes, so projecting the response afterwards could not protect the read itself. A failed first page could also appear as an empty session in the renderer.

## Decision

`src/main/data/services/AgentSessionMessageService.ts` owns the read budget and projection. `listSessionMessages` uses a synchronous deferred read-only transaction: first resolve only `limit+1` row IDs in display order (for both the ordinary fast path and ordered-import/fallback paths), then compute metadata with SQL `coalesce(octet_length(column), 0)` by primary-key batch and preflight the per-message and page input budgets. The initial window can expand through an older assistant reply referenced by an input. Preflight the entire selected path segment, including message text columns, ordered part rows and archived tool outputs for verbatim reads. Deferred task-plan replay checks the size of any archived incremental results it needs from selected messages before hydration. Prior task-plan replay (`readPriorTaskPlanHistory` and prior archive hydration) also preflights part bytes before loading `parts.payload` and archive bytes before hydrating `agent_session_tool_output.output`. When `beforeLoad` is supplied, the candidate SQL uses an ordered `CASE WHEN` predicate that checks static task types and `textBytes(parts) > 16 MiB` before evaluating `json_extract` on `parts.payload`, failing closed on oversized uninspected `dynamic-tool`/`tool-*` parts without parsing their JSON (callers without `beforeLoad` keep the original `or(...)` predicate). If prior replay hits a per-message budget error, `listSessionMessages` truncates directly before the newest retained group requiring incremental replay (or throws immediately if group 0 requires replay) instead of repeating full-history replay per popped group; page-input replay errors continue popping the oldest group and retrying, and when only one group remains it throws `AGENT_SESSION_MESSAGE_READ_BUDGET_EXCEEDED` without decoding the oversized row. A row used only as the sentinel determines `hasNext` without consuming budget or loading its payload. For each selected id, load the row by primary key with `.get()`, attach its parts, run `rowToEntity`, optionally project it, and check the returned-entity budget including sibling ids before retaining it. Keep each input, its older `replyId` owner and all intervening rows together. Stop before the first group that exceeds an input or result limit, including a group containing an oversized row. If task-plan synthesis pushes the result over budget, remove the oldest group and replay from the original projections using the new tail. Every shortened page returns a `nextCursor` for its last retained row, even when the initial query had no sentinel. The handler adds history actions.

The per-message input budget is 16 MiB (`AGENT_SESSION_MESSAGE_READ_INPUT_BUDGET`). The page input budget is 512 MiB with `deferToolOutputs=true`, and 16 MiB when omitted or false. The page returned-entity budget is 16 MiB. Exact fits are allowed.

Only an oversized first message or indivisible first group throws a `DataApiError` with `INVALID_OPERATION`, `isRetryable=false`, and `details.reason=AGENT_SESSION_MESSAGE_READ_BUDGET_EXCEEDED`, including `operation/scope/sessionId/messageId/bytes/budget/deferToolOutputs`. Native `SQLITE_NOMEM` and `SQLITE_IOERR_NOMEM` are recognized along the `cause` chain and reported as `AGENT_SESSION_MESSAGE_READ_ALLOCATION_FAILED` with `nativeCode` and `stage`. Other exceptions propagate unchanged.

The service projects each row according to `ListSessionMessagesOptions.deferToolOutputs`. The default remains false and returns public entities with their original content. With true, each message is projected using the existing `projectMessagePartsForRenderer`; its 32 KiB threshold, citation skeleton, and `$persistedToolOutput` envelope semantics are unchanged.

`useAgentSessionParts` preserves loaded messages on failure. Scrolling to the top after a transient failure revalidates the requested pages without increasing the page count. A non-retryable `DataApiError` blocks scroll retries. Switching branches (`setActiveBranch`) stops load-all mode and resets page size to 1 when `error` or load-all mode is active so an oversized older-page failure on the previous branch does not keep the new branch stuck on stale data (revalidating page 1 when load-all was active); when healthy and outside load-all mode, it calls `mutate()` to preserve loaded multi-page context. `loadOlder` returns a boolean indicating whether pagination was accepted so `AgentChat` only locks its locate-jump deduplication key after acceptance and retries once a concurrent background refresh finishes. `AgentChat` also includes error-state presence (`error` vs `ok`) in that deduplication key so recovery from a retryable error with an unchanged message count advances to the next page without looping on repeated failures. `useAgentChatRuntimeState` forwards `historyError` and `retryHistory` so the `AgentChat` alert offers manual retry even on the first page.

## Alternatives considered

- Keep projection in the handler: rejected because the service has already materialized and parsed the page before projection can reduce it.
- Rely on message-count paging alone: rejected because a small number of messages can still exceed the input budget; metadata must be checked before reading payloads.
- Catch allocation errors without a preflight budget: rejected because a V8 heap abort terminates the process rather than returning a recoverable query error.
- Defer tool outputs for every consumer: rejected because default and false reads must preserve the public entity content used by internal consumers; those reads instead use the smaller page input budget.

## Consequences

The service checks input size before payload reads and avoids retaining a page of unprojected entities when deferral is enabled. The metadata check and payload reads share one synchronous transaction. Budget rejection is explicit and non-retryable; the renderer displays history failure rather than silently presenting an empty session.

Export, remote queries, doctor and `readConversation` can continue through shorter verbatim pages. Attachment scans request deferred outputs because only user files contribute to the allow-list. A single oversized group can still stop either kind of scan.

The 16/512 MiB limits are an explicit safety policy, not an absolute OOM guarantee for arbitrary data shapes or memory pressure. Reading 50×8 MiB still takes hundreds of milliseconds on the main thread. The original Windows `SQLITE_NOMEM` report was not reproduced; V8 low-heap `SIGABRT` is not equivalent to a Windows native allocation failure. Real Electron UI acceptance and CI results are outside this round's evidence and are not claimed here.

## Verification

On the split storage schema, the real SQLite handler rejected 100 turns with 200 KiB archived outputs and six messages with 100 inline 30 KiB outputs each at `7ee9b047`. The regression tests now traverse both datasets in order across bounded pages. Service tests cover reply boundaries, task-plan replay after shrinking and rejection before decoding a 64 MiB row. Renderer tests cover scroll and alert retries.

The following results refer to the original implementation before message parts moved into separate rows.

- Regression — `node node_modules/vitest/vitest.mjs run --project main` with explicit filters for `AgentSessionMessageService.test.ts`, `agentSessionMessages.test.ts`, `agentSessionMessages.list.test.ts`, `messageOutputProjection.test.ts`, `ApiServer.test.ts`, `agent.test.ts`, `agentPagination.test.ts`, `doctorIncident.test.ts`, `readConversation.test.ts`, and `AssistantFileToolsServer.test.ts`: 10 files / 255 passed, covering the service, handler, projection, and affected consumers.
- Regression — Shared validation in this round: 1 file / 10 passed; `tsc -p tsconfig.node.json`, oxlint, eslint, and oxfmt exited 0.
- Regression — `--project renderer` with explicit filters for `useAgentSessionParts.test.ts`, `AgentChatHistoryError.test.tsx`, `useAgentChatRuntimeState.test.tsx`, and `DataApiService.test.ts`: 4 files / 83 passed; `tsc -p tsconfig.web.json`, lint, and format exited 0, covering error propagation, visible history failure, and pagination behavior.
- Regression — Isolated child-process comparison with `--max-old-space-size=64`, 3 runs per old/new path, 4×8 MiB with true: old path 3/3 SIGABRT (V8 `JsonParser` OOM); new implementation 3/3 complete responses with correct refs and read-stage sampled RSS 197.83–199.61 MiB.
- Regression — The same low-heap comparison, 50×8 MiB with true: old path 3/3 abort; new implementation 3/3 success, read-stage sampled RSS 198.58–199.50 MiB, synchronous duration 420–575 ms.
- Regression — The same low-heap comparison, a single 64 MiB message: old path 3/3 abort; new implementation 3/3 rejected before payload reads (`rejectedPayloadGets=0`), then read a healthy small page and exited 0.
- Regression — Default/false reads of 4×8 MiB and 50×8 MiB were rejected by the `page-input` preflight (`rejectedPayloadGets=0`); healthy small pages remained readable afterwards.
