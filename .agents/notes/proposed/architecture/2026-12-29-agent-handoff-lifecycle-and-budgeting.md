# Agent Note: Unified Agent Handoff Lifecycle, Capacity Budgeting, and Inline Delivery Guards

Status: proposed

English | [中文](2026-12-29-agent-handoff-lifecycle-and-budgeting.zh.md)

## Problem

Cross-agent switching on non-empty Agent Sessions currently splits handoff decisions across four layers with no shared capacity authority:

1. **Cross-backend manual `/compact` resurrects compacted history:** When a user runs turns on Agent A, switches to Agent B, runs a manual `/compact` on B, and switches back to A, `resolveBranchContextsTx` only stops at `data-clear`. It still selects A's retained `active` context for `resume_with_delta`, silently reviving pre-compaction turns in A that the user explicitly asked to summarize away, and `previewSessionTransition` reports a delta transition instead of a fresh handoff.
2. **Budgeting and lifecycle ownership are split across `sessionHistory.ts` and `AgentSessionRuntimeService.ts`:** `sessionHistory.ts` both budgets capacity (using a hard-coded 80% delta threshold and a 512-token floor) and serializes/trims messages, while ignoring `ThreadContextUsage` allocation fields (`free`, `reserved`, `outputReservation`, non-`messages` included categories), runtime static overhead, and the current turn's own user prompt and attachments. Because `sessionHistory.ts` cannot replace a full native context, a near-full `resume_with_delta` target still receives a forced delta write right before hitting provider overflow or an expensive forced compaction.
3. **Inline CLI handoff lacks slash-command safety:** Claude Code and Local/ACP connections prepend `input.context` before `message.data.parts` via `withAgentContext`. Prepending prose before a user slash command breaks byte-0 CLI command parsing (or stuffs history into `/compact` instructions), and historical `/command` tokens inside quoted turns can misfire in CLIs that scan prompt text for slash commands.
4. **Omitted history exposes no structured recovery contract:** When `readSessionHistory` trims turns under budget, it emits only a prose marker (`[Earlier turns omitted due to handoff context budget]`), forcing future on-demand history-readback tools to re-parse free text instead of consuming structured omitted message ranges.

This Spec refines [the seamless switching architecture](../../implemented/architecture/2026-12-06-seamless-session-agent-switching.md) (adding branch-scoped cross-backend manual compaction retirement and pre-admission delta rollover while preserving per-backend retention, `resume_with_delta`, `hasDivergedOutsideBranch`, lazy cutover, and timeline markers), consumes the unchanged [context usage contract](../../implemented/architecture/2026-10-30-agent-context-usage.md), preserves the one-shot [seed handoff state](../../implemented/bug-fix/2026-12-27-context-seed-handoff-state.md), and extracts capacity budgeting out of [handoff history budgeting and repair](../../implemented/bug-fix/2026-12-29-handoff-history-budgeting-and-repair.md) while retaining its remote/BPE counting, whitelist serialization, verified `firstKeptMessageId` compaction folding, and Pi Durable self-healing.

## Current behavior and evidence

| Location | Current behavior | Architectural gap |
| --- | --- | --- |
| `src/main/data/services/AgentSessionContextService.ts` (`resolveBranchContextsTx`) | Walks `parent_id` stopping only at `root` or `data-clear`; returns `matchingActiveContext`, `lastSeenMessageId`, `deltaMessageCount`, and `hasDivergedOutsideBranch`. | Ignores completed `data-compaction-anchor` rows with `trigger: 'manual'` committed by another context after `lastSeenMessageId`. |
| `src/main/ai/agentSession/sessionTransition.ts` (`resolveTurnHandover`, `previewSessionTransition`) | Converts `ExecutionPlan` (`reuse` / `resume_with_delta` / `create_fresh`) into `HistoryDirective` (`none` / `full` / `delta`) with fixed `DEFAULT_HANDOFF_MAX_TOKENS = 16_000`. | Has no visibility into `ThreadContextUsage`, runtime static overhead, or current-turn input size. |
| `src/main/ai/agentSession/sessionHistory.ts` (`readSessionHistory`, `resolveDynamicMaxTokens`) | Computes dynamic cap `min(16_000, 25% window)` and delta headroom against `80% * window` with a `512`-token floor, then serializes and trims history into `CherryMessagePart[]`. | Mixes capacity policy with serialization; ignores `ThreadContextUsage.free` / `reserved` / `outputReservation` / non-`messages` categories, current-turn prompt/attachments, and emits no structured omission manifest. |
| `src/main/ai/agentSession/AgentSessionRuntimeService.ts` (`openTurnStream`) | Marks `turn-admitted` at line 5430 before calling `resolveTurnHandover`, `getContextUsage()`, and `readHistoryForDirective`; passes `context` directly to `connection.send()`. | Cannot roll a full `resume_with_delta` context over to a fresh context cleanly once `turn-admitted` is applied; has no runtime cold-start overhead cache. |
| `src/main/ai/runtime/agentUserContent.ts` (`withAgentContext`), `ClaudeSdkConnection.ts`, `localContent.ts` | Unconditionally prepends `context` parts ahead of `message.data.parts`. | Breaks byte-0 slash commands on inline runtimes and leaves historical `/command` tokens undefanged. |

## Bounded context and domain model

Four domain concepts govern cross-agent handoff without adding any SQLite tables or migrations:

1. **Branch Compaction Retirement Boundary:** A completed `data-compaction-anchor` (`status === 'done'`, `trigger === 'manual'`, non-`in-loop`) on the active branch path strictly newer than a retained backend context's `lastSeenMessageId` (and owned by a different context). Unlike `data-clear`, it does not clear visible product history; it retires only the prior backend's eligibility for `resume_with_delta` on that branch, leaving sibling branches untouched. Automatic compaction (`trigger === 'auto'`) never retires another backend on its own.
2. **Handoff Capacity Snapshot:** Pure inputs gathered before admission: effective window (`min(modelContextWindow, autoCompactThreshold)`), optional confirmed `ThreadContextUsage` (`used`, `free`, `reserved`, `outputReservation`, `breakdown.categories`), `runtimeStaticOverhead` (L1 live non-`messages` included categories -> L2 config-derived BPE plus runtime baseline / observed cold-start calibration -> L3 safe fallback), and `currentTurnInputCost` (local `o200k_base` BPE for outbound text/reminders + header-parsed image dimension estimate or bounded fallback + file attachment estimate).
3. **Handoff Budget Decision (`HandoffBudgetDecision`):** Pure verdict emitted by `handoffBudget.ts`:
   - `mode: 'fresh'` with `tokenBudget` (bounded by `DEFAULT_HANDOFF_MAX_TOKENS`, `25%` of effective window, and `freshHeadroom`).
   - `mode: 'fit-delta'` with `tokenBudget` (bounded by `DEFAULT_HANDOFF_MAX_TOKENS` and `50%` of `deltaHeadroom`).
   - `mode: 'rollover-fresh'` with `tokenBudget` when `deltaHeadroom < MIN_USEFUL_DELTA_TOKENS` (`1_024`) and `freshHeadroom > deltaHeadroom`.
4. **Handoff Materialization & Omission Manifest (`HandoffOmissionManifest`):** Structured metadata returned alongside serialized `CherryMessagePart[]` naming any omitted historical turn span (`omittedTurnCount`, `firstOmittedMessageId`, `lastOmittedMessageId`, `omittedMessageIds` capped to recent entries) so future on-demand readback tools can query exact ranges without parsing prose markers.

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
  ├── replaceContextId + detachBranchTx (single-shot rollover on rollover-fresh)
  ├── sessionHistory.ts (serialization, compaction fold, head+tail trim, omissionManifest)
  └── inlineHandoffGuard.ts (inline /\u2060 defanging + slash-command turn protection)
              │
              ▼
Runtime Drivers (PiDurable out-of-band seed/delta | Claude/Local inline withAgentContext)
```

- `AgentSessionContextService` remains the sole SQLite reader for branch topology and never imports `src/main/ai/**`.
- `src/main/ai/agentSession/handoffBudget.ts` owns all token-budget arithmetic, `ThreadContextUsage` interpretation, runtime static overhead resolution, current-turn input cost estimation, and `fit-delta` vs. `rollover-fresh` decisions.
- `src/main/ai/agentSession/sessionHistory.ts` narrows to history loading, verified compaction folding, whitelisted serialization, head+omit-middle+tail trimming against the caller-supplied `tokenBudget`, and emitting `omissionManifest`.
- `src/main/ai/agentSession/inlineHandoffGuard.ts` owns inline slash-command classification and Unicode Word Joiner (`/\u2060`) defanging for inline-delivery runtimes (`claude-code`, `local`). Pi Durable out-of-band `seedReference`/`syncDelta` never passes through inline prompt prepending.
- `AgentSessionRuntimeService` owns the single pre-admission rollover orchestration and per-backend cold-start overhead observation cache in `CacheService`.

## Invariants

- **Branch isolation on manual compaction retirement:** A manual `/compact` on Branch 1 retires Agent A's retained `active` context only on Branch 1; switching back to Branch 2 (which does not include that compaction anchor) still resolves `resume_with_delta` for Agent A.
- **No double subtraction of static overhead:** Whenever `ThreadContextUsage.used` (or `free`) is confirmed for an existing native thread in delta mode, `runtimeStaticOverhead` is never subtracted a second time.
- **Ordinary same-agent `reuse` never rolls over:** Capacity rollover applies exclusively to `resume_with_delta`. Normal same-agent turns keep native continuation and rely on the runtime's own compaction.
- **Single-shot rollover boundedness:** One turn may roll over from `resume_with_delta` to `create_fresh` at most once (`hasRolledOver` guard) and only when `freshHeadroom > deltaHeadroom`, preventing connection-recreation loops when the current user prompt alone exceeds the window.
- **Pre-admission rollover timing:** Rollover detaches the old context and opens the replacement connection strictly before `turn-admitted` and `connection.send()`, preserving `ActiveHarnessContext` and `PendingHarnessContext` invariants without schema changes.
- **Inline slash-command safety without path corruption:** `/\u2060` defanging applies only to historical inline handoff text and matches slash commands with no second `/` (`(?<=^|\s)\/(?=[^\s/]+(?:\s|$))`), leaving absolute file paths (for example `/Users/...` or `/usr/bin/node`) untouched. Maintenance slash commands (`/compact`, `/clear`, `/context`, `/cost`, `/status`, `/help`, `/doctor`, `/model`) never receive inline handoff text; prompt slash commands (for example `/review`) stay at byte 0 with defanged context appended after the command line.
- **Stable omission manifest contract:** Every turn-level omission in `readSessionHistory` populates `omissionManifest` with exact omitted message IDs and counts consistent with the emitted omission marker, while zero omissions yield `undefined`.

## Lifecycle, failure, and recovery

| Event | Required result |
| --- | --- |
| User runs A -> B -> manual `/compact` on B -> switches to A | `resolveBranchContextsTx` detects B's manual compaction anchor newer than A's `lastSeenMessageId`, drops A's `matchingActiveContext` for this branch only, and `previewSessionTransition` + `resolveTurnHandover` both resolve `create_fresh` (`full`) folding B's verified compaction summary. |
| User runs A -> B -> auto-compaction on B -> switches to A | Automatic compaction does not retire A. If A's `deltaHeadroom >= 1_024`, A reuses its native thread via `resume_with_delta` (preserving A's KV cache); otherwise pre-admission rollover triggers cleanly. |
| `resume_with_delta` has `deltaHeadroom < 1_024` and `freshHeadroom > deltaHeadroom` | Before `turn-admitted`, host detaches the old `active` context (`detachBranchTx` -> `reclaimable`, triggering existing async scoped autoGC), closes the old connection, opens a fresh `pending` context via `ensureConnection(..., { replaceContextId })`, rebuilds history in `full` mode using `freshBudget`, and sends with `contextMode: 'seed'` and a `full` `data-handoff` divider. |
| User clicks Stop during rollover connection rebuild | Host aborts before `connection.send()`. The newly allocated `pending` context (`handoffStatus: 'pending'`, `handoffCutoffMessageId: preTurnHead`) remains valid for the next turn's fresh handoff without data loss. |
| Current user turn alone exceeds the window (`freshHeadroom <= deltaHeadroom`) | Host skips rollover, avoids an infinite reconnect loop, and proceeds with minimal/zero handoff budget so the provider or normal error path reports the oversized prompt. |
| `getContextUsage()` returns `unknown` / `unsupported` / times out | Delta mode falls back to cached confirmed usage (matching model) or the conservative dynamic cap without failing the turn. Fresh mode falls back through L2 (config BPE + observed/baseline static overhead) -> L3 safe default. |
| Inline runtime receives `/compact` (or another maintenance command) when handoff is pending/delta | Inline handoff guard suppresses inline `context` and suppresses the `data-handoff` divider on that turn so the native command runs unmodified. |
| Inline runtime receives `/review` (or another prompt slash command) with handoff context | Inline handoff guard keeps `/review` at byte 0 and appends `/\u2060`-defanged handoff context after a blank line so the CLI recognizes the command and still receives cross-agent context. |

## Falsifiable assumptions and revisit conditions

- **Assumption 1:** Only manual compaction (`trigger === 'manual'`) reflects user intent to discard prior detail across backends. *Revisit if* user feedback shows cross-backend auto-compaction on a comparable-window backend should also retire older backends.
- **Assumption 2:** `MIN_USEFUL_DELTA_TOKENS = 1_024` balances preserving KV cache on healthy `resume_with_delta` threads against rolling over before an immediate overflow/auto-compact storm. *Revisit if* telemetry shows frequent forced auto-compaction immediately after delta injection with headroom between `1_024` and `4_096`.
- **Assumption 3:** Local `o200k_base` BPE plus fast image header parsing (without pixel decoding) and L1/L2/L3 static overhead estimation stay within +/-15% of actual provider input tokens without adding network latency. *Revisit if* new external CLIs add large hidden system prompts not visible in `ThreadContextUsage` or first-turn usage calibration.
- **Assumption 4:** Prompt slash commands on Claude Code and ACP CLIs accept context appended after a blank line following `/command [args]`. *Revisit if* a target CLI rejects multiline arguments on prompt slash commands, in which case deferral with explicit pending-delta tracking would replace post-command placement.

## Alternatives considered

- **Mark prior backends `reclaimable` immediately inside `handleCompactionComplete`:** Rejected because a session with parallel edit branches would lose Agent A's native thread on sibling branches that never ran `/compact`. Branch-scoped detection in `resolveBranchContextsTx` is zero-migration, branch-safe, and keeps `previewSessionTransition` automatically consistent.
- **Roll over inside `readSessionHistory` or after `turn-admitted`:** Rejected because `readSessionHistory` is a pure history reader with no connection ownership, and `ensureConnection` intentionally refuses to replace an already-admitted turn's connection. Pre-admission rollover in `AgentSessionRuntimeService` preserves the existing state machine.
- **Use a static checked-in JSON overhead table (as in T3 Code's `agentContextBudget.json`) as the primary overhead source:** Rejected as the primary source because Cherry Studio's `ThreadContextUsage` already reports live per-category token counts (`system-prompt`, `system-tools`, `mcp-tools`, `skills`, `memory-files`, `reserved`, `free`) for Pi Durable and Claude Code. Static baselines are kept only as L2/L3 fallbacks and calibrated from observed first-turn usage for opaque local CLIs.
- **Inject an on-demand history-readback MCP tool in this same stack:** Rejected as premature scope coupling; instead, `sessionHistory.ts` exposes a clean `omissionManifest` contract now so the upcoming readback tool can plug in cleanly without changing handoff budgeting or serialization.

## Proposal

Deliver the architecture across two stacked implementation layers above this Spec PR using `gh-stack`:

1. **Layer 1 — Branch compaction retirement, pure `handoffBudget.ts`, and `sessionHistory.ts` decoupling (`AC1`, `AC2`, `AC3`, `AC7`):**
   - Extend `AgentSessionContextService.resolveBranchContextsTx` to detect completed external `manual` `data-compaction-anchor` rows along the branch path and retire `matchingActiveContext` for that branch only (`previewSessionTransition` and `planSessionTransitionTx` inherit the behavior automatically).
   - Add `src/main/ai/agentSession/handoffBudget.ts` implementing `estimateCurrentTurnInputTokens` (text BPE, lightweight PNG/JPEG/WebP/GIF header dimension reader with fallback, file attachment estimator, plus historical retained image accounting), `resolveRuntimeStaticOverhead` (L1 `ThreadContextUsage` non-`messages` included categories -> L2 config BPE + calibrated baseline -> L3 safe fallback), and `evaluateHandoffBudget` returning `HandoffBudgetDecision` (`fresh` | `fit-delta` | `rollover-fresh`).
   - Narrow `sessionHistory.ts` to accept a resolved budget / `HandoffBudgetDecision`, remove the inline `80%` / `512`-token delta heuristic from serialization, and return structured `omissionManifest` alongside `parts` (preserving existing `readSessionHistory` compatibility wrapper for callers that only need `CherryMessagePart[]`).
2. **Layer 2 — Pre-admission capacity rollover, cold-start overhead observation cache, inline CLI slash-command guard, and real-harness aimock verification (`AC4`, `AC5`, `AC6`, transition Spec to `implemented/`):**
   - Add pre-admission rollover in `AgentSessionRuntimeService` strictly before `turn-admitted`: evaluate `resolveTurnHandover` + `evaluateHandoffBudget`, and on `rollover-fresh` (guarded by single-shot `hasRolledOver` and `freshHeadroom > deltaHeadroom`), detach the old context via `detachBranchTx`, reconnect via `ensureConnection` with `replaceContextId`, and rebuild `full` handoff history.
   - Record first-turn observed runtime overhead (`inputTokens - userAndHandoffTokens`) in `CacheService` keyed by backend tuple + workspace to calibrate L2 estimates for opaque CLIs.
   - Add `src/main/ai/agentSession/inlineHandoffGuard.ts` and integrate it into inline handoff delivery (`AgentSessionRuntimeService` / `withAgentContext` for `claude-code` and `local`) to defang historical `/command` tokens with `/\u2060`, suppress inline handoff on maintenance slash commands, and keep prompt slash commands at byte 0.
   - Expand unit tests and real-harness `@copilotkit/aimock` integration tests covering manual compaction retirement, branch isolation, delta rollover, overhead/input budgeting, and inline slash-command protection, update architecture docs, and transition this Spec to `implemented/`.

## Compatibility and migration

- Zero SQLite schema changes or migrations; reuses existing `agent_session_context`, `data-compaction-anchor` (`trigger: 'manual'`), `detachBranchTx`, `replaceContextId`, `ThreadContextUsage`, and `CacheService`.
- Preserves existing `readSessionHistory` return ergonomics for callers that only need `CherryMessagePart[]` via a companion `readSessionHistoryWithManifest` (or structured result helper).
- Preserves all existing `data-handoff` UI markers, `ai.agent.session.get_transition_preview` IPC schema, and Pi Durable `seedReference` / `syncDelta` / `cherry.reference-context-repair` behavior.
- Rollback is a clean code revert of Layer 2 and Layer 1 with no persisted data cleanup required.

## Acceptance criteria

- AC1 — When Agent B commits a completed manual `/compact` anchor after Agent A's last turn on Branch 1, switching back to Agent A on Branch 1 resolves `create_fresh` in both `previewSessionTransition` and `resolveTurnHandover` (folding B's verified compaction summary), while a sibling Branch 2 without that compaction anchor still resolves `resume_with_delta` for Agent A and automatic compaction on B does not retire A. (verification: unit)
- AC2 — `evaluateHandoffBudget` consumes `ThreadContextUsage` (`free`, `reserved`, `outputReservation`, non-`messages` included categories) without double-subtracting runtime static overhead in delta mode, deducts L1/L2/L3 runtime static overhead in fresh mode, and deducts current-turn text, image dimensions, and file attachment costs so handoff budget shrinks proportionally when the user attaches large prompts or images. (verification: unit)
- AC3 — `sessionHistory` consumes caller-resolved budgets cleanly without hard-coded 80%/512 delta heuristics and returns a structured `omissionManifest` naming omitted turn counts and exact omitted message ID bounds whenever turns are trimmed, or `undefined` when nothing is omitted. (verification: unit)
- AC4 — When a `resume_with_delta` target context has `deltaHeadroom < 1_024` and `freshHeadroom > deltaHeadroom`, `AgentSessionRuntimeService` rolls over once before `turn-admitted` via `detachBranchTx` and `replaceContextId`, delivers a `full` handoff with `contextMode: 'seed'` and a `full` `data-handoff` divider, never rolls over ordinary same-agent `reuse` turns, and aborts cleanly without rolling over twice if Stop is triggered or if the current prompt alone exceeds the window. (verification: unit)
- AC5 — Inline handoff delivery for Claude Code and Local/ACP defangs historical `/command` tokens with `/\u2060` without altering POSIX file paths, suppresses inline handoff and `data-handoff` on maintenance slash commands (`/compact`, `/clear`, `/context`, `/cost`, `/status`, `/help`, `/doctor`, `/model`), keeps prompt slash commands (such as `/review`) at byte 0 with defanged context appended after the command, and leaves Pi Durable out-of-band `seedReference`/`syncDelta` unaffected. (verification: unit)
- AC6 — Real-harness integration tests against `@copilotkit/aimock` verify end-to-end cross-agent manual `/compact` retirement, near-full `resume_with_delta` automatic rollover to fresh context without provider overflow, current-turn large-prompt/image budget deduction, and preserved KV prefix cache hit rates when delta headroom is sufficient. (verification: unit)
- AC7 — Updated architecture documentation (`docs/dev/references/ai/agent-session-architecture.md` and `docs/dev/references/ai/agent-session-runtime.md`) and bilingual Agent Note lifecycle transition pass `pnpm docs:check` and `pnpm agent-notes:check-transition`. (verification: docs gate)

## Risks

- **Rollover race with concurrent Stop or connection reconcile:** Rolling over before `turn-admitted` must recheck `this.isCurrentEntry(entry)`, `entry.stopping`, and `this.isTurnLive(entry, turn)` after every `await` so a cancelled turn never leaves an orphaned live connection.
- **Over-eager rollover hurting KV cache hit rates:** If `runtimeStaticOverhead` or `workReserve` is estimated too pessimistically, healthy `resume_with_delta` threads could roll over prematurely and lose 90%+ prefix cache hits. Mitigate by preferring `ThreadContextUsage.free` / live measurements in delta mode and capping `workReserve` conservatively, validated directly in the `@copilotkit/aimock` cache-hit regression matrix.
- **Unicode Word Joiner (`\u2060`) in inline history:** Model tokenizers handle `U+2060` cleanly and it prevents CLI command misfires, but tests must verify it is never injected into file paths, URLs, or Pi Durable out-of-band entries.
