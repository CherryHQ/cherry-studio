# Agent Note: Harness-neutral agent behavior package

Status: rejected — standalone packages/agent-behavior retired in #29029 (d6164b0a41ab); behavior moved into Pi Durable and tool approval into Main

English | [中文](2026-10-18-agent-behavior-package.zh.md)

The [native compaction proposal](../../implemented/simplification/2026-11-12-native-agent-compaction.md) would partially supersede this note's summary-generation and mandatory acceptance decisions if approved.

## Problem

Cherry's product rules for agents are written as Pi coding-agent extensions. Subagents (foreground and background runs, continuation, delivery, slots, model selection), goals (state, rounds, stops, budget, progress, verifier, `/goal`), `AskUserQuestion`, `todo_write`, offload, recall and summary acceptance live in agent-runtime-pi; the approval rule layer lives in the host Pi integration; plan mode exists only as a design.

Cherry is adding Pi Durable through [agent-runtime-pi-durable](../../../../packages/agent-runtime-pi-durable/README.md), which a different maintainer owns. Durable is a separate execution system with different primitives: hooks cannot commit, tool-bound handles expire with the call, input to a busy conversation is rejected, steered or queued by a submission policy, and a child's owner is fixed when it is created. Porting each rule into a second set of extensions would leave two copies that drift, and neither copy could be tested without its harness.

The rules need one home that is testable without any harness and survives harness churn: Durable's API is experimental, and whether coding-agent stays a production backend is still open. In scope are subagents (including planned worktree isolation), goals, approval decisions and plan mode, `AskUserQuestion` and `todo_write`, offload, recall and summary acceptance. Out of scope are storage and session files, the AI SDK model bridge, the Durable adapter itself, chat, sandboxing, the common access semantics (contracts, `ThreadFeed`, Lane projection), UI and billing.

## Proposal

### One package: a pure rule core and its orchestration

Add `@cherrystudio/agent-behavior` at `packages/agent-behavior/`, created by PR-1. The full API is documented in that package's README; this note records the decisions behind it.

- The rule core maps facts to decisions. It is synchronous and has no I/O, clock, random ids or environment access, so it can run inside a Durable commit between the reads and the writes.
- Orchestration runs the tools, jobs, tool gate and host entry points against two port families. Harness-side ports are implemented by adapters: the coding-agent adapter in `agent-runtime-pi`, the Durable adapter in `agent-runtime-pi-durable`, and an in-memory fake that ships with this package as a permanent second implementation. Host-side ports are implemented by Cherry.

```text
Cherry host -> adapters (coding-agent, Durable, fake) -> agent-behavior -> agent-runtime (types only)
inside agent-behavior: orchestration -> core, orchestration -> ports; core imports neither
```

- Dependencies point one way. The package imports no adapter, Pi or host code, and the adapters do not depend on each other ([harness boundaries](../../implemented/architecture/2026-10-17-agent-harness-boundaries.md) AC1).
- Each adapter implements both the common `AgentRuntime` access and our harness ports in its own package. It translates native facts and executes the decided operations; it never re-implements a rule.
- The relation to `@cherrystudio/agent-runtime` is one-directional. We import types only: the opaque ids, `JsonValue` and `ContentPart`. `MessageItem` and `ToolCallItem` are an observation protocol with completeness and without usage, so the history model is ours. We export `delegationStatus()`, `subagentViews()` and `turnOrigin()`; adapters call them when projecting a child run's `Delegation` status, the background children the host shows and the origin of a turn, instead of deriving any of these from native state. One child run maps to one `DelegationId`.
- Model-side child operations use this package's tools. A managed child's public `input.submit` reaches `entries.messageSubagent`, sharing the tool's admission, same-child continuation and reporting rules; it never starts a raw child turn. Host input correlation remains adapter metadata, including when a report job delivers that input. If the `spawn` and `cancel` controls proposed in [subagent control](../../implemented/architecture/2026-10-18-agent-runtime-subagent-control.md) land, adapters route them to our entry points and the semantics stay here.

### Facts, decisions and records

- Facts: the core reads one conversation's ordered, full-lineage history (including entries folded by compaction or hidden by reset), its live facts (idle, queued user input, run end, reopened), its children's facts (running, per-run usage summed from the child's own entries) and the keys already present. Per-call inputs are gathered from host ports before the decision: clock, settings snapshot, model candidates, verifier verdict, and the current goal round's call window. A person's approval answer is read from the call's blocked result in the history, never from the host ([Approval answers read from history](../../archived/bug-fix/2026-11-18-behavior-approval-history.md)).
- Decisions: every decision is a JSON value, so it can be memoized, and every decision returns one shape, a step: transactional operations (append a record, append a quiet input, spawn a child, ensure a job), keyed effects run after the commit (start, retract or stop a turn; message or stop a child; emit an observation), and a result for the model or the tool's details.
- Records are history entries. Goal snapshots, subagent run records, plan state and user-stop records are custom-kind entries in the same ordered sequence as messages; round markers and notifications are custom-kind input entries. The existing `cherry.*` kinds keep their names, so current sessions need no migration; `cherry.plan` and `cherry.turn-stop` are new. Adapters may mirror records into documents in the same commit for UI and hooks, but the entries are authoritative.
- Each newly admitted child run records its goal owner, including an explicit absence of ownership. Host input starts with no inherited caller goal; origin is for display, not accounting. Older records without that field keep their historical interpretation.
- Summaries preserve reported usage together with the owner captured when the request starts. The compaction key deduplicates accounting on replay; reusing a completed summary does not add usage. Text-only summaries have no invented usage.
- A child's usage is summed from its own entries; tool results and notifications no longer carry it except as a display cache. A user stop is a record written by the host entry before the harness stops the turn, so suppression after a stop survives a restart.

### One step: a pure decision in a transaction, then keyed effects

- `Ledger.transact(thread, decide)` reads all facts, calls the core synchronously and applies its operations in one commit; if `decide` throws, nothing is written. Whatever must be atomic with the decision is an operation, not an effect: slot reservation, the user-stop record, the suppression check with its quiet append, and the re-check after a round is submitted.
- Effects run in order after the commit, with no decision between them. A later decision is a new step that rereads the facts; orchestration keeps no module or instance state and no timers, and waits only through ports.
- Operations whose key is already present are dropped. Effects are deduplicated by the harness request id, by memo, or by being idempotent. A rerun tool call, a rerun job phase or a full history replay therefore performs each side effect at most once.

### Keys derived from facts

- Nothing mints ids. Every id and key is a pure function of facts: the call key (Durable's tool task id, or `<sessionId>:<toolCallId>` on coding-agent), `goal:call:<callKey>` or `goal:cmd:<requestKey>` for a host command, `subagent-spawn:<callKey>`, `subagent-msg:<child>:<n>`, `subagent-report:<runKey>` (the spawn or message key, never a child id), `idle-driver:<thread>:g<generation>`, a notification key that digests the sorted `child:run` list, and the memo names `cherry.approval:`, `cherry.ask:`, `cherry.verdict:` and `cherry.summary:`. Child conversation ids come from the harness at creation and are recorded in the same commit.
- Round keys are `goal-round:<goalId>:r<round>:v<revision>:a<armSeq>`, where `armSeq` counts how often the goal has been armed, read from records. Disarming on reopen and then `/goal resume` does not bump the revision; without `armSeq`, the resumed round would be deduplicated into the pre-reopen submission that was already retracted.
- On Durable, an input rejected while the conversation is busy leaves no record, so its key can be reused; a withdrawn or unanswered submission is recorded, so reserving again needs a new key. The key components above guarantee that.

### The idle driver

- Each conversation has at most one `idle-driver` job, abandoned on restart; its key carries a generation counted from the driver's exit records, and the driver's final decision writes that exit record in the same commit, so an ensure that races an exiting driver creates the next job instead of being deduplicated away. Each background run has one `subagent-report` job, resumed on restart, which messages the child, awaits its answer and records the run's end.
- On each wake the driver waits until the conversation is idle and makes one decision, `decideAtIdle`, in this order: queued user input waits; an exceeded budget first stops the goal's still-running background children; pending results are appended quietly while a user stop's suppression lasts, or start one notification turn ahead of any goal round; the goal then waits (no active armed goal, plan mode, background children running), starts a round, or stops; with nothing left, the job exits.
- On Durable, rounds and notifications are submitted with `whenBusy: 'reject'`, so user input wins admission. A step after submission retracts a round whose goal changed, or stops it if it already started. The job is a background task on Durable; a foreground driver would wait for itself in `waitForIdle`.

### Ports

| Family | Ports | Implemented by |
| --- | --- | --- |
| Harness, outbound | `Ledger`, `Turns`, `Helpers`, `Waits`, `Memory`, `Clock` | coding-agent adapter, Durable adapter, fake |
| Harness, inbound | `Tools`, `ToolGate`, `ContextFilter`, `RequestMeter`, `Lifecycle`, `Jobs` | coding-agent adapter, Durable adapter, fake |
| Host | `Approvals`, `Questions`, `Models`, `Verifier`, `OutputStore`, `Summarizer`, `Observation`, `Settings`; `Workspaces` arrives with the worktree PR | Cherry host; scripted in the fake |

Port instances are bound to one tool call, job or host entry and expire with it, matching Durable's call-bound handles. On Durable, `ContextFilter` is supplied like every inbound port (the package registers its handler unconditionally) but never consulted, since a submission enters history only once admitted; the request cap is enforced by the model bridge, whose owner receives that requirement.

### Ownership

- MyPrototypeWhat owns this package: the rule core, ports, orchestration, the fake and the contract cases. The rule contracts now in the `agent-runtime-pi` README move into this package's README, and the common-layer notes link to it instead of defining goal or subagent semantics.
- Adapters implement the harness-side ports; the coding-agent adapter becomes wiring only. The Durable adapter's owner implements the harness-side ports against the contract cases and a requirements list handed over once PR-1 is stable: full-lineage reads before writes in one commit, records as display-only entries, input with request ids and busy rejection, the two child ownership shapes, resumed report jobs and abandoned driver jobs, prefixed memo, stop-before-resume (the harness restores every interrupted run and the package's `onOpen` handler ends the ones the rules name, through `abortTask` and `abortSubmission` without enabling scheduling), an inbound compaction method that hands the compaction key to the package, task-id call keys, and `Delegation.status` from `delegationStatus()`.
- Adapters never re-implement rules. Product constants and stop codes reach them only through this package's outputs.

### Owner decisions

The owner settled these on 2026-10-18, with the continuation decision revised on 2026-10-22:

- `background` chooses the first run's waiting and cancellation boundary, default foreground; moving an active foreground run to the background remains out of scope. A foreground run belongs to the calling tool, which waits for its answer; aborting the parent turn stops that run. This ownership ends with the child run and must not cancel later continuations. Foreground runs take no background slot. A live child's `interrupt()` routes by its current run: a user stop for a background run, a parent-turn stop for a foreground run.
- Ordinary continuation keeps the child id, native Thread and history and increments its run number. `message_subagent` starts the next run in the background and reports its result once; it never silently forks. Only an explicit fork creates a new child and context. `parentToolCallId` records origin, not an alias: messages and stops address exactly the named child. This supersedes the earlier Durable fork-and-forward proposal. Durable can submit more input to the same conversation, but its immutable native ownership does not make a finished foreground child's next run independent; row 2 remains an adapter limitation to resolve or reject before recording and starting that continuation.
- Reopening never resumes an interrupted background child or an armed goal's round: the harness restores every interrupted run, and the package's `onOpen` handler stops them before any resumed work; adapters never judge which runs belong to a goal.
- Background child usage counts toward the goal budget as it occurs, not once at delivery; one wrap-up round remains.
- Goal rounds are driven by the per-conversation idle driver with custom-kind round entries, not by `onYield`.
- Rules run in tools and jobs, not in hooks; hooks only ask the core whether to block a call, rewrite its arguments or replace its result.
- Rule contracts live in this package's README, and the common-layer notes link to it.
- The package is `@cherrystudio/agent-behavior`. It avoids the `agent-runtime-*` prefix because it does not implement `AgentRuntime`.

Decisions recorded while implementing PR-1 (2026-10-19 to 2026-10-20):

- `Waits.untilDone(thread, key)` replaces the run-end wait: the driver waits on the key it submitted, so leftover inputs cannot make it spin.
- A message to a running child is steered at its next input boundary; if normal completion wins the race, it continues in a subsequent run with the same child id and history. Admission returns the run that actually took the input. Its request key remains stable across that boundary and replay. Explicit cancellation still withdraws unconsumed input.
- A fork always creates a new conversation; placeholder results are filled only for a fork subagent's own unanswered calls, and unanswered calls get the interrupted result before any run starts.
- The gate's `before` receives an abort signal; an aborted ask leaves no memo.
- `onCompacting` is asked before every compaction; a declined compaction compacts nothing; an adapter refuses compactions that would bypass it.
- One idle driver per conversation, confirmed by the owner; a forked child does not drive itself.
- Dead fields found by the YAGNI audit were removed (`callWindow`, `GateFacts.lineage`, `LiveFacts.reopened`, the tool-result `blocked` flag, `turn-stop.by`).

The owner removed the run-only input restriction on 2026-10-27. `Helpers.message` addresses a child and a request key, without a target-run parameter. If a late message starts another run, orchestration records that run and ensures its result job using the already accepted input key, so the parent receives its result without sending the input twice. The native `whenBusy: 'steer'` policy is sufficient for Durable; the conditional-submission patch and adapter facet are withdrawn. The strict store-opening patch remains. The owner also approved native run metadata: consumed submissions and assistant entries carry the first generation task id across generation handovers. This supplies usage, result and targeted-stop identity without expiring ordinary messages or restoring conditional admission.

### Capabilities limited by the harness

These rows are the only intended behavioral differences between harnesses. Items marked inferred follow from Durable source and are not covered by its examples or tests.

| # | Designed capability | Why Durable 1.3.0 cannot | Degradation | Upstream | Lifted by an upgrade |
| --- | --- | --- | --- | --- | --- |
| 1 | Move a running foreground child to the background | A conversation's owner and a task's background flag are immutable. | Moving an active run remains outside this package's contract. Completing that run and starting a new one is a separate operation. | None found | Yes, if upstream can re-parent a conversation under a background boundary |
| 2 | Continue a finished foreground child independently in the background, with the same id | Same-conversation input is supported, but the tool task still owns the child; later work remains under that ownership chain's abort and idle traversal. | Pi and the fake release the first run's cancellation ownership and continue in place. The Durable behavior adapter rejects this continuation transaction before writing a run record or report job; no implicit fork or id forwarding. Its contract suite declares the foreground-continuation case unavailable. | Needs a verified native ownership solution; not a shared rule forcing every harness to fork | Yes, if upstream can separate the next run's execution ownership from conversation identity |
| 3 | Recognise goal continuation rounds in history (`onYield`) | `onYield` returns only `{ continue: UserInput }`, written as a plain `pi.user` entry. | Idle-driver job with custom-kind round entries, at the cost of one more background task and commit. | Could request `entry: { kind, data }` on `continue` | Yes |
| 4 | Read history and write records in hooks | `HookApi` offers ids, models, memo and document reads; hooks cannot commit. | Rules run in tools and jobs; hooks only ask the core whether to block. | Could request read-only entry scanning in `HookApi` | Yes, and row 5 with it |
| 5 | Repeated-call window that stays continuous across restart | As row 4: `beforeTool` cannot see earlier calls. | Build the window from host-level `Conversation.entries()` through a late-bound Harness reference (inferred); without it, an in-process window resets on restart and lets at most two more identical calls through. | As row 4 | Yes |
| 6 | Never wake automatically after a user stop | Admission cannot check a document first, `admitSubmission` is not exported, and Durable's own background example opens a turn for a report that arrives after Esc. | Results during suppression are appended quietly, checked and appended in one commit (inferred). If the user stops after the driver decided to wake but before admission, that one notification still opens a turn. | Could request conditional submission or an admission predicate | Yes |
| 7 | From a task, write a model-visible entry without starting a turn while busy | A task's handle accepts only input; while busy, only the Harness writes model context. | Raw append only when idle with an empty inbox (inferred); while busy, wait for idle without waking. | Could request `write` on `ConversationHandle` | Yes |
| 8 | Per-run request cap for children | No primitive; an error thrown in `beforeRequest` is skipped. | The native model wrapper counts per consuming run and fails request 201 with a non-retryable `quota exceeded` error; the adapter reports `limit_reached`. | Could request a request budget or a refusing `beforeRequest` | Yes |
| 9 | Interaction identity, expiry and late answers; no repeated question after a crash | No interaction primitive; `beforeTool` waits before intent and reruns after a crash. | A `cherry.approval:` memo records each answer; a crash before the user answers asks again. | Could request an interaction primitive | Partly: the memo stops re-asking answered questions; a crash while waiting still asks again |
| 10 | Intercept `/goal` inside the harness | No input hook; the Durable spec routes its own `/plan` through the host too. | The host routes `/goal` to the goal command entry; a `/goal` submitted as plain input reaches the model as text. | Not needed; upstream design | Not applicable |
| 11 | Hide not-yet-admitted goal rounds from the model (`ContextFilter`) | No context hook; a Durable submission enters history only once it is admitted, so an unadmitted round never reaches the model | Durable supplies `ContextFilter` but never consults its handler (declared difference); the coding-agent adapter consults it | Not needed | Not applicable |

## Alternatives considered

- Write the rules directly as Durable extensions: rejected because it keeps a second copy beside the coding-agent extensions, ties the rules to an experimental API, and leaves them testable only through a harness; Durable hooks also cannot read entries or commit.
- A thin pure-policy package without orchestration (the `agent-policy` candidate): rejected by the owner as too thin, because each adapter would re-implement the orchestration (transactions, keys, jobs, waits) and recreate per-harness copies. The name also reads as approval and permission policy in Cherry.
- Put the rules in the common access package: rejected because `@cherrystudio/agent-runtime` holds harness-neutral access contracts, opaque ids and `ThreadFeed` without an execution loop or product entities; goal and subagent semantics there would make the access layer define product behavior.
- Background-only subagents: adopted earlier on 2026-10-18 and reversed the same day. Every delegation would become asynchronous, losing the call that returns a child's answer as its tool result; native foreground ownership also stops children with the parent turn without orchestration emulating foreground or relying on an untested guard-task combination on Durable.
- Implicit fork and old-id forwarding on continuation: superseded on 2026-10-22 because ordinary follow-up should keep one child and its native context. Durable's ownership limitation must be resolved or reported at its adapter boundary rather than changing child identity across harnesses.
- `onYield` for goal rounds: rejected because a continuation is written as a plain user entry, so rounds cannot be recognised in history for admission, deduplication or turn origin.

## Rejection rationale

Commit `d6164b0a41ab` (PR #29029, `refactor(pi-durable): retire agent-behavior and move tool approval into Main`) retired the standalone `packages/agent-behavior` (`@cherrystudio/agent-behavior`) package because maintaining a separate package with fake-harness adapter hooks and a second policy surface for a single production adapter added indirection and allowed the fake and production adapters to drift.

Pure behavior rules, orchestration, native bindings, recovery, and the shared contract/fake test fixtures moved directly into [Pi Durable behavior](../../../../packages/agent-runtime-pi-durable/src/behavior/README.md) (`packages/agent-runtime-pi-durable/src/behavior/`), while tool approval policy and live-context grant checks moved into Main (`src/main/ai/toolApproval/`). Earlier partial supersessions had already landed in [Approval answers read from history](../../archived/bug-fix/2026-11-18-behavior-approval-history.md) and [Derive Durable behavior facts and observations as folds](../../implemented/architecture/2026-11-18-durable-facts-fold.md).

This note is retained as `rejected` to preserve the harness-capability analysis and design history so future maintainers do not recreate a standalone cross-harness behavior package without multiple active production adapters requiring it.

## Related notes

- The [goal note](../../implemented/feature/2026-10-11-agent-runtime-goal.md) and [background subagent note](../../implemented/feature/2026-10-14-agent-runtime-background-subagent.md) keep owning the Pi-specific behavior until the PR-3 series updates them. This note reverses two of their decisions: moving a running foreground child to the background, and counting background usage once at delivery.
- [Harness boundaries](../../implemented/architecture/2026-10-17-agent-harness-boundaries.md), the [runtime contract](../../implemented/architecture/2026-10-17-agent-runtime-contract.md) and [subagent control](../../implemented/architecture/2026-10-18-agent-runtime-subagent-control.md) own the common access layer this package builds on.
- The current rule contracts now live in [Pi Durable behavior](../../../../packages/agent-runtime-pi-durable/src/behavior/README.md); the standalone `packages/agent-behavior/` package was retired in commit `d6164b0a41ab` (#29029).
