# Agent Note: Unified Agent Handoff Lifecycle, Capacity Budgeting, and Inline Delivery Guards

Status: implemented

English | [中文](2026-12-29-agent-handoff-lifecycle-and-budgeting.zh.md)

## Problem

Cross-agent switching on non-empty Agent Sessions previously split handoff decisions across four layers with no shared capacity authority:

1. **Cross-backend manual `/compact` resurrected compacted history:** When a user ran turns on Agent A, switched to Agent B, ran a manual `/compact` on B, and switched back to A, `resolveBranchContextsTx` stopped only at `data-clear`. It still selected A's retained `active` context for `resume_with_delta`, reviving pre-compaction turns in A that the user explicitly asked to summarize away, and `previewSessionTransition` reported a delta transition instead of a fresh handoff.
2. **Budgeting and lifecycle ownership were split across `sessionHistory.ts` and `AgentSessionRuntimeService.ts`:** `sessionHistory.ts` both budgeted capacity (using a hard-coded 80% delta threshold and a 512-token floor) and serialized/trimmed messages, while ignoring `ThreadContextUsage` allocation fields (`free`, `reserved`, `outputReservation`, non-`messages` included categories), runtime static overhead, and the current turn's own user prompt and attachments. Because `sessionHistory.ts` could not replace a full native context, a near-full `resume_with_delta` target still received a forced delta write right before hitting provider overflow or an expensive forced compaction.
3. **Inline CLI handoff lacked slash-command safety:** Claude Code and Local/ACP connections unconditionally prepended `input.context` before `message.data.parts` via `withAgentContext`. Prepending prose before a user slash command broke byte-0 CLI command parsing (or stuffed history into `/compact` instructions), and historical `/command` tokens inside quoted turns could misfire in CLIs that scan prompt text for slash commands.
4. **Omitted history exposed no structured recovery contract:** When `readSessionHistory` trimmed turns under budget, it emitted only a prose marker (`[Earlier turns omitted due to handoff context budget]`), forcing future on-demand history-readback tools to re-parse free text instead of consuming structured omitted message ranges.

This decision refines [the seamless switching architecture](2026-12-06-seamless-session-agent-switching.md) (adding branch-scoped cross-backend manual compaction retirement and pre-admission delta rollover while preserving per-backend retention, `resume_with_delta`, `hasDivergedOutsideBranch`, lazy cutover, and timeline markers), consumes the unchanged [context usage contract](2026-10-30-agent-context-usage.md), preserves the one-shot [seed handoff state](../bug-fix/2026-12-27-context-seed-handoff-state.md), and extracts capacity budgeting out of [handoff history budgeting and repair](../bug-fix/2026-12-29-handoff-history-budgeting-and-repair.md) while retaining its remote/BPE counting, whitelist serialization, verified `firstKeptMessageId` compaction folding, and Pi Durable self-healing.

## Bounded context and domain model

Four domain concepts govern cross-agent handoff without adding any SQLite tables or migrations:

1. **Branch Compaction Retirement Boundary:** A completed `data-compaction-anchor` (`status === 'done'`, `trigger === 'manual'`, non-`in-loop`) on the active branch path strictly newer than a retained backend context's `lastSeenMessageId` (and owned by a different context). Unlike `data-clear`, it does not clear visible product history; it retires only the prior backend's eligibility for `resume_with_delta` on that branch, leaving sibling branches untouched. Automatic compaction (`trigger === 'auto'`) never retires another backend on its own.
2. **Handoff Capacity Snapshot:** Pure inputs gathered before admission: effective window (`min(modelContextWindow, contextUsage.contextWindow, autoCompactThreshold)`), optional confirmed `ThreadContextUsage` (`used`, `free`, `reserved`, `outputReservation`, `breakdown.categories`), `runtimeStaticOverhead` (L1 live non-`messages` included categories -> L2 observed calibration or config BPE plus runtime baseline -> L3 safe fallback), and `currentTurnInputTokens` (local `o200k_base` BPE for outbound text/reminders + header-parsed image dimension estimate or bounded fallback + file attachment estimate).
3. **Handoff Budget Decision (`HandoffBudgetDecision`):** Pure verdict emitted by `handoffBudget.ts`:
   - `mode: 'fresh'` with `tokenBudget` (bounded by `DEFAULT_HANDOFF_MAX_TOKENS`, `25%` of effective window, and `freshHeadroom`).
   - `mode: 'fit-delta'` with `tokenBudget` (bounded by `DEFAULT_HANDOFF_MAX_TOKENS` and `50%` of `deltaHeadroom`).
   - `mode: 'rollover-fresh'` with `tokenBudget` when `deltaHeadroom < MIN_USEFUL_DELTA_TOKENS` (`1_024`) and `freshHeadroom > deltaHeadroom`.
4. **Handoff Materialization & Omission Manifest (`HandoffOmissionManifest`):** Structured metadata returned alongside serialized `CherryMessagePart[]` via `readSessionHistoryWithManifest` / `readHistoryForDirectiveWithManifest` naming any omitted historical turn span (`omittedTurnCount`, `firstOmittedMessageId`, `lastOmittedMessageId`, `omittedMessageIds` capped to recent 50 entries) so future on-demand readback tools can query exact ranges without parsing prose markers.

## Ownership and boundaries

```text
AgentSessionContextService (SQLite branch topology)
  ├── data-clear hard boundary
  └── cross-backend manual /compact soft retirement (branch-scoped)
              │
              ▼
threadOwnership.ts / sessionTransition.ts (pure ExecutionPlan + preview)
              │
              ▼
AgentSessionRuntimeService (pre-admission Handoff Admission Gate)
  ├── handoffBudget.ts (pure capacity + rollover verdict, zero I/O/DB)
  ├── detachBranchTx + ensureConnection (single-shot rollover on rollover-fresh)
  ├── sessionHistory.ts (serialization, compaction fold, head+tail trim, omissionManifest)
  └── inlineHandoffGuard.ts (inline /\u2060 defanging + slash-command turn protection)
              │
              ▼
Runtime Drivers (PiDurable out-of-band seed/delta | Claude/Local inline withAgentContext)
```

- `AgentSessionContextService` remains the sole SQLite reader for branch topology and never imports `src/main/ai/**`.
- `src/main/ai/agentSession/handoffBudget.ts` owns all token-budget arithmetic, `ThreadContextUsage` interpretation, runtime static overhead resolution, current-turn input cost estimation, and `fit-delta` vs. `rollover-fresh` decisions.
- `src/main/ai/agentSession/sessionHistory.ts` owns history loading, verified compaction folding, whitelisted serialization, vision-budgeted historical file retention, head+omit-middle+tail trimming against the caller-supplied `tokenBudget`, and emitting `omissionManifest`.
- `src/main/ai/agentSession/inlineHandoffGuard.ts` owns inline slash-command classification and Unicode Word Joiner (`/\u2060`) defanging for inline-delivery runtimes (`claude-code`, `local`). Pi Durable out-of-band `seedReference`/`syncDelta` never passes through inline prompt prepending.
- `AgentSessionRuntimeService` owns the single-shot pre-admission rollover orchestration and per-backend observed runtime static overhead cache.

## Invariants

- **Branch isolation on manual compaction retirement:** A manual `/compact` on Branch 1 retires Agent A's retained `active` context only on Branch 1; switching back to Branch 2 (which does not include that compaction anchor) still resolves `resume_with_delta` for Agent A, and a backend's own earlier manual `/compact` never retires itself.
- **No double subtraction of static overhead:** Whenever `ThreadContextUsage.used` (or `free`) is confirmed for an existing native thread in delta mode, `runtimeStaticOverhead` is never subtracted a second time.
- **Ordinary same-agent `reuse` never rolls over:** Capacity rollover applies exclusively to `resume_with_delta`. Normal same-agent turns keep synchronous `turn-admitted` admission, native continuation, and runtime-owned compaction.
- **Single-shot rollover boundedness:** One turn may roll over from `resume_with_delta` to `create_fresh` at most once and only when `freshHeadroom > deltaHeadroom`, preventing connection-recreation loops when the current user prompt alone exceeds the window.
- **Pre-admission rollover timing:** Rollover detaches the old context (`detachBranchTx` -> `reclaimable`), clears `lastResumeToken`, and opens the replacement connection strictly before `turn-admitted` and `connection.send()`, preserving `ActiveHarnessContext` and `PendingHarnessContext` invariants without schema changes.
- **Inline slash-command safety without path corruption:** `/\u2060` defanging applies only to historical inline handoff text at line start, whitespace, or JSON/quote boundaries (`(?<=^|[\s"'`([{])\/(?=[^\s/"'`)\]}]+(?:[\s"'`)\]}]|$))`), leaving POSIX file paths (`/Users/...`, `/usr/bin/node`) and URLs untouched. Maintenance slash commands (`/compact`, `/clear`, `/context`, `/cost`, `/status`, `/help`, `/doctor`, `/model`) suppress inline handoff and `data-handoff`; prompt slash commands (such as `/review`) stay at byte 0 with defanged context appended after the command.
- **Stable omission manifest contract:** Every turn-level omission in `readSessionHistoryWithManifest` populates `omissionManifest` with exact omitted message IDs and counts consistent with the emitted omission marker, while zero omissions yield `undefined`.

## Lifecycle, failure, and recovery

| Event | Shipped result |
| --- | --- |
| User runs A -> B -> manual `/compact` on B -> switches to A | `resolveBranchContextsTx` detects B's manual compaction anchor newer than A's `lastSeenMessageId`, drops A's `matchingActiveContext` for this branch only, and `previewSessionTransition` + `resolveTurnHandover` both resolve `create_fresh` (`full`) folding B's verified compaction summary. |
| User runs A -> B -> auto-compaction on B -> switches to A | Automatic compaction does not retire A. If A's `deltaHeadroom >= 1_024`, A reuses its native thread via `resume_with_delta` (preserving A's KV cache); otherwise pre-admission rollover triggers cleanly. |
| `resume_with_delta` has `deltaHeadroom < 1_024` and `freshHeadroom > deltaHeadroom` | Before `turn-admitted`, host detaches the old `active` context (`detachBranchTx` -> `reclaimable`, triggering existing async scoped autoGC), clears `lastResumeToken`, closes the old connection, opens a fresh `pending` context via `ensureConnection`, rebuilds history in `full` mode using `freshBudget`, and sends with `contextMode: 'seed'` and a `full` `data-handoff` divider. |
| User clicks Stop during rollover connection rebuild | Host rechecks `isCurrentEntry`, `entry.stopping`, `currentTurn`, and `isTurnLive` after every `await` and aborts before `connection.send()`. The newly allocated `pending` context remains valid for the next turn's fresh handoff without data loss. |
| Current user turn alone exceeds the window (`freshHeadroom <= deltaHeadroom`) | Host skips rollover, avoids an infinite reconnect loop, and proceeds with minimal/zero handoff budget so the provider or normal error path reports the oversized prompt. |
| `getContextUsage()` returns `unknown` / `unsupported` / times out | Delta mode falls back to same-model cached confirmed usage or the conservative dynamic cap without failing the turn. Fresh mode falls back through L2 (observed/config+baseline static overhead) -> L3 safe default. |
| Inline runtime receives `/compact` (or another maintenance command) when handoff is pending/delta | `applyInlineHandoffGuard` suppresses inline `context` and suppresses the `data-handoff` divider on that turn so the native command runs unmodified. |
| Inline runtime receives `/review` (or another prompt slash command) with handoff context | `applyInlineHandoffGuard` + `withAgentContext` keep `/review` at byte 0 and append `/\u2060`-defanged handoff context after the command, while `buildLocalPromptContent` still marks appended historical file parts as historical. |

## Falsifiable assumptions and revisit conditions

- **Assumption 1:** Only manual compaction (`trigger === 'manual'`) reflects user intent to discard prior detail across backends. *Revisit if* user feedback shows cross-backend auto-compaction on a comparable-window backend should also retire older backends.
- **Assumption 2:** `MIN_USEFUL_DELTA_TOKENS = 1_024` balances preserving KV cache on healthy `resume_with_delta` threads against rolling over before an immediate overflow/auto-compact storm. *Revisit if* telemetry shows frequent forced auto-compaction immediately after delta injection with headroom between `1_024` and `4_096`.
- **Assumption 3:** Local `o200k_base` BPE plus fast PNG/JPEG/WebP/GIF header parsing (without pixel decoding) and L1/L2/L3 static overhead estimation stay within +/-15% of actual provider input tokens without adding network latency. *Revisit if* new external CLIs add large hidden system prompts not visible in `ThreadContextUsage` breakdowns.
- **Assumption 4:** Prompt slash commands on Claude Code and ACP CLIs accept context appended after `/command [args]`. *Revisit if* a target CLI rejects multiline arguments on prompt slash commands, in which case explicit pending-delta deferral would replace post-command placement.

## Alternatives considered

- **Mark prior backends `reclaimable` immediately inside `handleCompactionComplete`:** Rejected because a session with parallel edit branches would lose Agent A's native thread on sibling branches that never ran `/compact`. Branch-scoped detection in `resolveBranchContextsTx` is zero-migration, branch-safe, and keeps `previewSessionTransition` automatically consistent.
- **Roll over inside `readSessionHistory` or after `turn-admitted`:** Rejected because `readSessionHistory` is a pure history reader with no connection ownership, and `ensureConnection` intentionally refuses to replace an already-admitted turn's connection. Pre-admission rollover in `AgentSessionRuntimeService` preserves the existing state machine.
- **Use a static checked-in JSON overhead table as the primary overhead source:** Rejected as the primary source because Cherry Studio's `ThreadContextUsage` already reports live per-category token counts (`system-prompt`, `system-tools`, `mcp-tools`, `skills`, `memory-files`, `reserved`, `free`) for Pi Durable and Claude Code. Static baselines remain only as L2/L3 fallbacks calibrated from live observations.
- **Inject an on-demand history-readback MCP tool in this same stack:** Rejected as premature scope coupling; instead, `sessionHistory.ts` exposes a clean `omissionManifest` contract now so the upcoming readback tool can plug in cleanly without changing handoff budgeting or serialization.

## Decision

1. **Branch-scoped cross-backend manual `/compact` retirement (`src/main/data/services/AgentSessionContextService.ts`):** `readBranchPathChunkTx` projects `manual_compaction` for completed non-`in-loop` `data-compaction-anchor` parts with `trigger === 'manual'`. `resolveBranchContextsTx` resolves the compaction's owning context (direct `contextId ?? inputContextId` or nearest preceding attributed message) and clears `matchingActiveRow` on that branch only when an external context committed a manual compaction strictly after `matchingActiveRow`'s last turn.
2. **Pure capacity budgeting authority (`src/main/ai/agentSession/handoffBudget.ts`):** Centralizes `readImageDimensionsFromBytes`, `estimateImageTokensFromBytes`, `estimateFilePartTokens`, `estimateCurrentTurnInputTokens`, `estimateCurrentTurnInputTokensBpe`, `resolveRuntimeStaticOverhead` (L1 live non-`messages` included categories -> L2 observed/config+baseline -> L3 fallback), and `evaluateHandoffBudget` (`fresh` | `fit-delta` | `rollover-fresh`).
3. **Narrowed history materializer & `omissionManifest` (`src/main/ai/agentSession/sessionHistory.ts`):** Delegates fallback budgeting to `evaluateHandoffBudget`, accepts upstream `budgetDecision` / `resolvedBudgetTokens`, bounds retained historical file parts against remaining vision budget, and exposes `readSessionHistoryWithManifest` / `readHistoryForDirectiveWithManifest` returning `HandoffOmissionManifest` while keeping `readSessionHistory` / `readHistoryForDirective` backwards-compatible.
4. **Pre-admission delta rollover & observed overhead calibration (`src/main/ai/agentSession/AgentSessionRuntimeService.ts`):** Keeps ordinary `reuse` / `full` turns synchronously admitted (`turn-admitted` before awaits), evaluates `evaluateHandoffBudget` before `turn-admitted` on `resume_with_delta`, performs a single-shot rollover (`detachBranchTx`, `invalidateContextUsage`, clear `lastResumeToken`, `closeConnectionAsync`, `ensureConnection`) when `rollover-fresh` is returned, and records observed non-`messages` included category sums from confirmed `ThreadContextUsage` readings per backend + workspace.
5. **Inline CLI slash-command delivery guards (`src/main/ai/agentSession/inlineHandoffGuard.ts`, `src/main/ai/runtime/agentUserContent.ts`, `src/main/ai/runtime/localContent.ts`):** Defangs historical `/command` tokens at whitespace and JSON/quote boundaries with `/\u2060` without touching POSIX paths or URLs, suppresses inline handoff and `data-handoff` on maintenance commands, keeps prompt slash commands at byte 0 with defanged context appended, and leaves Pi Durable out-of-band `seedReference`/`syncDelta` untouched.

## Consequences

- Cross-agent handoffs respect user manual `/compact` boundaries without breaking sibling branches or discarding healthy KV caches on automatic compactions.
- Budgeting accurately accounts for live `ThreadContextUsage` reserves, runtime static overhead, and large user prompts/images without double-subtracting overhead in delta mode.
- Near-full `resume_with_delta` threads roll over smoothly to fresh contexts instead of overflowing or forcing expensive mid-turn compactions, while healthy delta threads keep >90% prefix cache hit rates.
- Inline CLI runtimes safely handle both user slash commands and quoted historical `/command` tokens, and `omissionManifest` provides a stable contract for upcoming on-demand history-readback tools.

## Verification

- AC1 — `pnpm test:main src/main/ai/agentSession/__tests__/sessionTransition.test.ts src/main/data/services/__tests__/AgentSessionContextService.test.ts src/main/ai/agentSession/__tests__/threadOwnership.test.ts` (19/19 passed): verifies branch-scoped cross-backend manual `/compact` retirement in both `previewSessionTransition` and `resolveTurnHandover`, verified compaction summary folding on the fresh context, sibling branch `resume_with_delta` preservation, auto-compaction non-retirement, and non-retirement on a backend's own earlier manual `/compact`.
- AC2 — `pnpm test:main src/main/ai/agentSession/__tests__/handoffBudget.test.ts` (7/7 passed): verifies PNG/JPEG/GIF/WebP header dimension parsing, current-turn BPE/image/file token estimation, L1/L2/L3 runtime static overhead resolution, `ThreadContextUsage.free` direct consumption without double-subtracting static overhead, `rollover-fresh` signaling, oversized prompt rollover guard, and proportional fresh budget tightening.
- AC3 — `pnpm test:main src/main/ai/agentSession/__tests__/sessionHistory.test.ts` (36/36 passed): verifies `evaluateHandoffBudget` delegation, `resolvedBudgetTokens` override, retained historical image token bounding, exact `omissionManifest` bounds across both direct and lazy-hydrated trims, and `undefined` manifest when nothing is omitted.
- AC4 — `pnpm test:main src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts` (38/38 passed): verifies single-shot pre-admission `resume_with_delta` rollover (`detachBranchTx` -> `reclaimable`, fresh context activation, `contextMode: 'seed'`, `full` `data-handoff` divider), zero rollover on ordinary same-agent `reuse` at near-full occupancy, preserved synchronous admission timing for non-delta turns, and clean cancellation safety.
- AC5 — `pnpm test:main src/main/ai/agentSession/__tests__/inlineHandoffGuard.test.ts src/main/ai/runtime/__tests__/agentUserContent.test.ts src/main/ai/agentSession/__tests__/AgentSessionRuntimeService.handoff.test.ts` (47/47 passed): verifies `/\u2060` defanging at whitespace and JSON/quote boundaries without altering POSIX file paths or URLs, maintenance command handoff/`data-handoff` suppression, byte-0 prompt slash-command preservation in `withAgentContext`/`buildAgentUserContent`/`buildLocalPromptContent`, and untouched Pi Durable out-of-band handoffs.
- AC6 — `pnpm test:main src/main/ai/agentSession/__tests__/handoffAudit.aimock.integration.test.ts` (15/15 passed): verifies real-harness end-to-end cross-backend manual `/compact` retirement (`TC-14`), current-turn 14K input + static overhead fresh budget tightening inside a 32K window (`TC-15`), and sustained >90% KV prefix cache hit rates across healthy Pi Durable, Claude Code CLI, and Local ACP round-trips (`TC-02`–`TC-13`).
- AC7 — `pnpm docs:check && pnpm agent-notes:check-transition --base spec/agent-handoff-lifecycle-budgeting`: verifies updated architecture docs (`agent-session-architecture.md`, `agent-session-runtime.md`), bilingual pairing, and valid `proposed -> implemented` Spec lifecycle transition.
