# Agent Note: Delegate agent compaction to native runtimes

Status: implemented

English | [中文](2026-11-12-native-agent-compaction.zh.md)

## Problem

Pi and Pi Durable own compaction boundaries, but shared behavior requires the Cherry host to generate every summary. The host serializes raw native messages to JSON and can send an oversized summary request. Pi's native summarizer instead bounds tool-result excerpts and omits thinking content. Both runtimes already supply a native summarizer and route model calls through Cherry's gateway.

If approved, this partially supersedes the summary-generation and mandatory acceptance decisions in the [harness-neutral behavior note](../../rejected/architecture/2026-10-18-agent-behavior-package.md). The product still needs request limits, goal and child ownership, durable accounting, and compaction lifecycle facts.

## Decision

Let each runtime use its native compaction and summary generation. Shared behavior owns the product decision to admit a compaction and observes its outcome, but does not construct summary prompts or select the compaction range. Adapters capture the goal and child-run owner before native work and associate actual model requests and reported usage with that owner. Count each actual request, including retries and multi-part summaries, through the existing request limit. Native usage and gateway billing are distinct; do not create duplicate billing records or invent missing usage.

Pi and Durable expose different native facts. Use their own events, storage, and model interfaces to implement one shared behavior contract. If the pinned SDK cannot provide an essential request or atomic accounting fact, change the upstream integration or dependency before claiming the contract; do not synthesize an owner, replay a side effect, or silently bypass a budget.

Preserve session identity, native history, cancellation, manual and automatic compaction, user-visible result and failure, goal ownership, child-run attribution, and reopen/fork recovery. Delete the replaced host summarizer and obsolete acceptance path after all callers migrate. Keep Claude Code's native compaction independent.

Token-estimation changes, global tool-batch budgeting, and a new compression plugin are outside this change. Research external extensions separately and report their compatibility and evidence without enabling one in production.

Aggregate native compaction results into the shared `data-compaction-anchor` UI part. In-turn compaction updates its part in the active reply. Standalone compaction uses an independent timeline marker and saves it to the branch after confirmed completion.

Antigravity uses a matching ACP compaction update when available. Its local CLI can also confirm bare `/compact` through a new checkpoint for that command in the same native session. Read that receipt without changing native history. Request usage does not supply the post-compaction context size.

## Alternatives considered

- Keep the shared JSON summarizer and imitate upstream serialization: this retains duplicate compaction logic and can drift again.
- Disable the shared hooks without replacement: this can bypass request limits and lose durable goal or child usage attribution.
- Replace native history with a separate proxy-owned transcript: this introduces a second source of conversation and recovery state.

## Consequences

Native compaction can issue several model requests and may return no per-request usage at the point an adapter needs it. Durable background compaction can complete after its originating run; recovery must preserve its original ownership. Native summary truncation can remove details, so context recall and product history must remain independently available. Native threshold estimation can still miss a burst, and this proposal does not claim that it prevents every context overflow.

## Verification

- AC1 — `packages/agent-runtime-pi-durable/tests/nativeCompactionMeter.test.ts`, `packages/agent-runtime-pi-durable/tests/nativeOverflow.test.ts`, and `packages/agent-runtime-acp/src/compactionSummary.ts` verify native compaction and summarization without a host-constructed JSON summary prompt.
- AC2 — `packages/agent-runtime-pi-durable/tests/nativeCompactionMeter.test.ts` and `src/main/ai/runtime/piDurable/piCompactionBudget.test.ts` enforce root and child request limits on every native summary request including splits and retries.
- AC3 — `packages/agent-runtime-pi-durable/tests/summaryUsage.test.ts` and `src/main/ai/agentSession/__tests__/AgentSessionUsageAttribution.test.ts` verify once-only summary usage attribution across completion, interruption, restart, and fork without duplicating gateway billing.
- AC4 — `packages/agent-runtime-pi-durable/tests/nativeCompactionMeter.test.ts`, `packages/agent-runtime-pi-durable/tests/replyHistory.test.ts`, and `packages/agent-runtime-antigravity-acp/src/adapter.ts` preserve cancellation, failure, no-op, post-compaction context, retained product history, and session identity across reopen.
- AC5 — `packages/agent-runtime-pi-durable/tests/nativeOverflow.test.ts` and `packages/agent-runtime-pi-durable/tests/nativeCompactionMeter.test.ts` cover long-context tool-burst compaction, request accounting, and overflow reporting.
- AC6 — `docs/dev/references/ai/agent-session-runtime.md`, `docs/dev/references/ai/local-agent-runtime.md`, and `packages/agent-runtime-pi-durable/README.md` document native summary ownership, accounting obligations, and removal of the host summarizer.
