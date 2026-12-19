import { defineDoc } from '@earendil-works/pi-durable'

/**
 * Root runs have a bounded request loop and top-level tool admission budget. Child policy stays with its meter.
 *
 * Ported from legacy pi's `packages/agent-runtime-pi/src/behavior/runBudget.ts` (#23227). The durable runtime
 * starts a fresh run per root input, so per-run counts give the legacy budget-reset semantics directly: a
 * queued follow-up after a final answer opens a new run with a fresh budget, while mid-turn steering and
 * child messages keep the budget of the run they join.
 */
export const PI_RUN_LIMIT = 20
export const PI_RUN_LIMIT_MESSAGE =
  'The Pi agent reached its per-run tool or request limit before producing a final answer. Try again or reduce the task scope.'

/**
 * The request meter throws `quota exceeded: <message>` for a refusal; the admission path returns the bare
 * message. Match both so settlement and transcript projection agree on the limit reason.
 */
export const isRunLimitRefusal = (text: string | undefined | null): boolean =>
  typeof text === 'string' && text.includes(PI_RUN_LIMIT_MESSAGE)

/** Per-run budget counters persisted in the harness's request-meter doc. */
export type RunBudget = {
  /** Model requests issued by run id. */
  counts?: Record<string, number>
  /** Approved top-level tool admissions by run id. Gate-denied and nested calls are not charged. */
  admissions?: Record<string, number>
  /** Approved native task ids by run id; a crash replay with the same task id does not charge again. */
  charged?: Record<string, string[]>
  /** Reserved native task ids awaiting their gate decision; a parallel refusal never outlives them. */
  reserved?: Record<string, string[]>
  /** A sibling refusal deferred while reservations were pending; resolved when they settle. */
  deferredRefusal?: Record<string, string>
  /** The refusal that ended a run, by run id; the request meter replays it so the run ends. */
  exhausted?: Record<string, string>
}

/** The harness's request-meter doc, shared with inputLookup so projection can read persisted refusals. */
export const requestMeterDoc = defineDoc({
  kind: 'cherry.request-meter',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'initial',
  checkpointWhen: () => false,
  initial: (): { run: number; count: number } & RunBudget => ({ run: 0, count: 0 })
})

/** The persisted refusal for exactly this submission's run, undefined when the run was never capped. */
export function runLimitRefusalFor(budget: RunBudget | undefined, runId: unknown): string | undefined {
  if (runId === undefined || runId === null) return undefined
  const refusal = budget?.exhausted?.[String(runId)]
  return isRunLimitRefusal(refusal) ? refusal : undefined
}

/** The refusal for the next admission of `run`, marking the run exhausted so its next request ends it. */
export function refuseAdmission(budget: RunBudget, run: string): string | undefined {
  if ((budget.admissions?.[run] ?? 0) < PI_RUN_LIMIT && budget.exhausted?.[run] === undefined) return undefined
  budget.exhausted ??= {}
  budget.exhausted[run] ??= PI_RUN_LIMIT_MESSAGE
  return PI_RUN_LIMIT_MESSAGE
}

/**
 * Reserve one admission for `run` before any approval prompt. `taskId` makes the charge idempotent: a
 * crash-replayed admission with the same native task id does not charge again. When the budget is full but
 * reservations are still awaiting their gate decisions, the refusal is NOT persisted: a denied reservation
 * releases its slot, and persisting exhaustion would strand the run below the limit.
 */
export function admitToolCall(budget: RunBudget, run: string, taskId?: string): string | undefined {
  if (
    taskId !== undefined &&
    ((budget.charged?.[run] ?? []).includes(taskId) || (budget.reserved?.[run] ?? []).includes(taskId))
  )
    return undefined
  if (budget.exhausted?.[run] !== undefined) return budget.exhausted[run]
  if ((budget.admissions?.[run] ?? 0) >= PI_RUN_LIMIT) {
    if ((budget.reserved?.[run] ?? []).length > 0) {
      // Defer the decision: the refusal stands for this call, and exhaustion resolves when the
      // pending reservations settle (approval spends the slot, denial releases it).
      budget.deferredRefusal ??= {}
      budget.deferredRefusal[run] ??= PI_RUN_LIMIT_MESSAGE
      return PI_RUN_LIMIT_MESSAGE
    }
    return refuseAdmission(budget, run)
  }
  budget.admissions ??= {}
  budget.admissions[run] = (budget.admissions[run] ?? 0) + 1
  if (taskId !== undefined) {
    budget.reserved ??= {}
    budget.reserved[run] = [...(budget.reserved[run] ?? []), taskId]
  }
  return undefined
}

/** Resolve a deferred sibling refusal once no reservation is pending. */
function settleDeferredRefusal(budget: RunBudget, run: string): void {
  const deferred = budget.deferredRefusal?.[run]
  if (deferred === undefined) return
  if ((budget.reserved?.[run] ?? []).length > 0) return
  if ((budget.admissions?.[run] ?? 0) >= PI_RUN_LIMIT) {
    budget.exhausted ??= {}
    budget.exhausted[run] ??= deferred
  }
  delete budget.deferredRefusal![run]
}

/** Settle a reservation after the gate approves the call. */
export function approveAdmission(budget: RunBudget, run: string, taskId?: string): void {
  if (taskId === undefined) return
  const pending = budget.reserved?.[run]
  if (!pending?.includes(taskId)) return
  budget.reserved![run] = pending.filter((id) => id !== taskId)
  budget.charged ??= {}
  budget.charged[run] = [...(budget.charged[run] ?? []), taskId]
  settleDeferredRefusal(budget, run)
}

/** Release a reservation when policy denies the call after it was reserved. */
export function releaseAdmission(budget: RunBudget, run: string, taskId?: string): void {
  if ((budget.admissions?.[run] ?? 0) === 0) return
  const pending = budget.reserved?.[run] ?? []
  const approved = budget.charged?.[run] ?? []
  if (taskId !== undefined && !pending.includes(taskId) && !approved.includes(taskId)) return
  budget.admissions![run] -= 1
  if (taskId !== undefined) {
    if (pending.includes(taskId)) budget.reserved![run] = pending.filter((id) => id !== taskId)
    if (approved.includes(taskId)) budget.charged![run] = approved.filter((id) => id !== taskId)
  }
  settleDeferredRefusal(budget, run)
}
