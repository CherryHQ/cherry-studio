# Agent Note: Length-terminated agent turns record their cutoff and what it abandoned

Status: proposed

English | [中文](2026-12-31-length-terminated-agent-turns.zh.md)

## Problem

A scheduled `agent.task` tick can end on the model output-length condition while the turn has announced work it never performed. In the incident behind #26958 the assistant wrote that it was about to rewrite a file, the turn ended on the length limit, and neither the announced write nor anything else in that turn executed. The file's mtime proved the write never landed, and the run appeared in Scheduled Tasks as a failure with no reason. Recovery required reading `agent_session_message_part` directly.

## Current behavior and evidence

- The cutoff is already classified. `nativeOutcomeTerminal` (`src/main/ai/agentSession/nativeSubmission.ts:119`) treats `output-truncated` and an incomplete-max-output-tokens error as `outputLimited`, separately from transport and provider-server failures.
- The reason is already recorded. `JobManager` finalizes a failed job with a `JobError` (`src/main/core/job/JobManager.ts:1971-1993`), and `JobSnapshotSchema` carries `error: JobErrorSchema | null` (`src/shared/data/api/schemas/jobs.ts`).
- The message reaches the operator; the classification does not. The Scheduled Tasks page renders the stored failure message on the run, so a run that failed with a recorded reason is not silent; the cutoff classification still does not reach the row, the list, or the task detail, and no surface names the actions the turn dropped.
- `#27208` attempted the smallest display version (the reason on hover in the task detail) and was withdrawn by its author, not declined by a maintainer. This note treats that shape as unfinished, not rejected.

## Bounded context and domain model

- **Run** — one execution of an `agent.task` job, recorded as a `JobSnapshot` with status, attempts, and an optional `JobError`.
- **Turn** — the agent-session turn a run produces; it can end completed, aborted, or failed, and a failure carries the classification from `nativeOutcomeTerminal`.
- **Cutoff** — a turn that ended because the model reached its output-length limit; today indistinguishable on the run row from a provider or transport failure.
- **Announced call** — a tool call present in the turn's final assistant content that the runtime never executed, which the cutoff is what prevents.
- **Continuation** — a fresh instruction that names the cutoff and the abandoned calls, sent by a person or an agent, never automatically.

## Ownership and boundaries

- The job runtime owns recording the terminal reason; it already writes `JobError`, so the change is which reason it writes for a cutoff.
- The Scheduled Tasks page owns displaying the reason and offering the continuation action; the conversation UI keeps its current failure rendering.
- The cutoff summary belongs to the run, alongside the reason, and not to the conversation projection.
- Out of scope: provider and transport failures, model selection, token budgeting, and automatic retry policy.

## Invariants

- A run's recorded reason is written once, at finalization, and never rewritten by a display layer.
- No path retries a length-terminated turn without an explicit decision.
- Every existing run row, whose `error` is null or generic, keeps rendering exactly as it does today.
- The abandoned-call summary is bounded, and its bound is enforced where it is written, not where it is rendered.

## Lifecycle, failure, and recovery

- A turn ends `outputLimited`; the run is finalized failed with a cutoff reason and, when applicable, the bounded call summary.
- The operator sees the reason on the run and in the task detail, with the abandoned calls named.
- The operator or an agent chooses continuation, which seeds a fresh instruction naming the cutoff and those calls; declining leaves the run as a recorded failure.
- A run that fails for any other reason follows today's path unchanged.

## Falsifiable assumptions and revisit conditions

- **Assumption:** announced-but-unexecuted calls can be derived from the final assistant content plus the cutoff. If that proves unreliable in practice, the marker should be withdrawn rather than made authoritative.
- **Assumption:** the recorded `JobError` reaches the Scheduled Tasks page without a new data path. If it does not, the display work grows into an IPC or projection change and this note should be revised before implementation.
- **Revisit if:** the pi-durable runtime later reports announced calls itself, in which case the derived marker should be replaced by that record.

## Alternatives considered

- **Automatically continue the turn when the cutoff fires.** Rejected: it spends tokens without a decision, and a turn that keeps hitting its output limit would loop.
- **Hover-only display of the reason (the `#27208` shape) as the whole answer.** Rejected as the only surface. The reason belongs where the failure is seen; the detail can carry the rest.
- **A new table for abandoned calls.** Rejected for now. Job metadata carries a bounded list without a schema migration; a table can follow if the list needs history or search.
- **Treat the cutoff as a model error and retry the tick.** Rejected: a length cutoff is not transient. Retrying with the same budget reproduces it, which is why these runs read as corpses in the queue.
- **Do nothing and document reading the seat DB.** Rejected: it is the status quo that produced the issue.

## Proposal

Three additive pieces, in the order they pay off.

### 1. Name the cutoff on the run

When a run's terminal failure came from `outputLimited`, the recorded `JobError` carries a distinguishable reason code (for example `output_truncated`) instead of the generic execution failure, and the Scheduled Tasks page renders that reason on the failed run and in the task detail. This reuses the existing `error` field: no schema migration and no new store.

### 2. Record what the cutoff abandoned

When a turn ends `outputLimited` and its final assistant content carries tool calls that were never executed, the run records a bounded summary of them (call id, tool name, and a count of the remainder) on the run record itself, next to the reason, not on job metadata: job metadata is collected once the job reaches a terminal state, so a summary stored there would be gone by the time an operator audits the run days later. The summary is explicitly derived from the cutoff: it is a hint about what to re-check, not a guarantee that those calls were meant to run.

### 3. Offer a continuation, never take one

The task detail offers a continuation action that seeds a fresh instruction naming the abandoned calls and the cutoff. It sends nothing by itself: continuing spends model tokens and may repeat a write that was deliberately dropped, so the operator or the agent decides.

## Compatibility and migration

- The reason code is additive. Every reader of `JobError` must keep working when the code is absent, which is the state of every existing row.
- No schema, store, or wire change is required: `JobSnapshot.error` and job metadata already exist, and the summary is bounded.
- Existing failed runs keep their current display and gain no cutoff marker retroactively.

## Acceptance criteria

- AC1 — A run that ends on the output-length condition exposes a distinguishable cutoff reason on its run record, separate from provider and transport failures (verification: unit)
- AC2 — The Scheduled Tasks page shows that reason for a failed run without opening the conversation (verification: renderer)
- AC3 — A run whose final turn announced tool calls that never executed records a bounded summary of those calls on the run (verification: unit)
- AC4 — The task detail offers a continuation action that seeds an instruction naming the abandoned calls, and sends nothing on its own (verification: renderer)
- AC5 — A run that fails for a non-length reason keeps its current reason and records no cutoff summary (verification: unit)

## Risks

- **Heuristic marker.** "Announced but unexecuted" is derived, not recorded intent. The UI must present it as derived, or an operator will read it as a promise about what the agent meant to do.
- **Metadata growth.** Bound the summary and keep it on the run, which is already retention-managed.
- **Reason codes are wire format.** Adding one is additive, but readers must tolerate its absence.
- **Continuation is a spend.** The action must be explicit and must show what it will ask for before it sends.
