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
  /** Charged native task ids by run id, so a crash-replayed admission does not double-charge. */
  charged?: Record<string, string[]>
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

/** The refusal for the next admission of `run`, marking the run exhausted so its next request ends it. */
export function refuseAdmission(budget: RunBudget, run: string): string | undefined {
  if ((budget.admissions?.[run] ?? 0) < PI_RUN_LIMIT && budget.exhausted?.[run] === undefined) return undefined
  budget.exhausted ??= {}
  budget.exhausted[run] = PI_RUN_LIMIT_MESSAGE
  return PI_RUN_LIMIT_MESSAGE
}

/**
 * Reserve one admission for `run` before any approval prompt. `taskId` makes the charge idempotent: a
 * crash-replayed admission with the same native task id does not charge again.
 */
export function admitToolCall(budget: RunBudget, run: string, taskId?: string): string | undefined {
  if (taskId !== undefined && (budget.charged?.[run] ?? []).includes(taskId)) return undefined
  const refusal = refuseAdmission(budget, run)
  if (refusal !== undefined) return refusal
  budget.admissions ??= {}
  budget.admissions[run] = (budget.admissions[run] ?? 0) + 1
  if (taskId !== undefined) {
    budget.charged ??= {}
    budget.charged[run] = [...(budget.charged[run] ?? []), taskId]
  }
  return undefined
}

/** Release a reservation when policy denies the call after it was reserved. */
export function releaseAdmission(budget: RunBudget, run: string, taskId?: string): void {
  if ((budget.admissions?.[run] ?? 0) === 0) return
  if (taskId !== undefined && !(budget.charged?.[run] ?? []).includes(taskId)) return
  budget.admissions![run] -= 1
  if (taskId !== undefined && budget.charged?.[run])
    budget.charged[run] = budget.charged[run].filter((id) => id !== taskId)
}
