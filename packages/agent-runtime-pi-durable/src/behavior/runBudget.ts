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

/** Per-run budget counters persisted in the harness's request-meter doc. */
export type RunBudget = {
  /** Approved top-level tool admissions by run id. Gate-denied and nested calls are not charged. */
  admissions?: Record<string, number>
  /** The refusal that ended a run, by run id; the request meter replays it so the run ends. */
  exhausted?: Record<string, string>
}

/** The refusal for the next admission of `run`, marking the run exhausted so its next request ends it. */
export function refuseAdmission(budget: RunBudget, run: string): string | undefined {
  if ((budget.admissions?.[run] ?? 0) < PI_RUN_LIMIT && budget.exhausted?.[run] === undefined) return undefined
  budget.exhausted ??= {}
  budget.exhausted[run] = PI_RUN_LIMIT_MESSAGE
  return PI_RUN_LIMIT_MESSAGE
}

/** Atomically re-check and charge one admission after async approval; concurrent batches can both pass the first check. */
export function admitToolCall(budget: RunBudget, run: string): string | undefined {
  const refusal = refuseAdmission(budget, run)
  if (refusal !== undefined) return refusal
  budget.admissions ??= {}
  budget.admissions[run] = (budget.admissions[run] ?? 0) + 1
  return undefined
}
