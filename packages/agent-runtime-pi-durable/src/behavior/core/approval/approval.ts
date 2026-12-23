import type { JsonValue } from '@cherrystudio/agent-runtime'

import type { GateCall, GateFacts, HistoryEntry, PlanState } from '../facts'
import { BLOCK_REPEAT_AT, toolCallKey } from '../goal/goalState'
import type { ApprovalAnswer, PermissionMode } from '../hostFacts'

const REJECTED_HEADER =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (it did not run)."
/** An `unavailable` answer: the host could reach nobody to decide. */
export const NOBODY_TO_APPROVE = 'Nobody can approve this tool call now.'
/** The turn stopped while a person was asked; the call never ran. */
export const ASK_WITHDRAWN = 'The approval request was withdrawn because the turn was stopped.'
export const REPEATED_CALL =
  'The same call has already been executed in this round and its result will not change; change approach or report the concrete blocker.'
/** D35: the user's own words, set apart so the model never mistakes them for tool output. */
export const deniedReason = (feedback?: string): string => {
  const said = feedback?.trim()
  return said
    ? `${REJECTED_HEADER} To tell you how to proceed, the user said:\n${said}`
    : `${REJECTED_HEADER} Wait for the user's instructions instead of retrying it.`
}

/** The approval answer the gate blocked `result`'s call for, read from its history; undefined for any other result. */
export function blockedByApproval(
  result: Extract<HistoryEntry, { kind: 'tool-result' }>
): 'denied' | 'unavailable' | undefined {
  if (result.blocked === NOBODY_TO_APPROVE || result.blocked?.startsWith(NOBODY_TO_APPROVE + ' ')) return 'unavailable'
  return result.blocked?.startsWith(REJECTED_HEADER) ? 'denied' : undefined
}

/** Plan mode is the host's `plan` permission mode or an active `cherry.plan` record (PR-3d adds the tools that write it). */
export const planActive = (mode: PermissionMode, plan: PlanState | undefined): boolean =>
  mode === 'plan' || plan?.active === true
export function latestPlan(history: readonly HistoryEntry[]): PlanState | undefined {
  let plan: PlanState | undefined
  for (const entry of history) if (entry.kind === 'record' && entry.record.type === 'plan') plan = entry.record.value
  return plan
}

/** D8, block half (R4): the third identical call in a row within one goal round is blocked; nested calls are not counted. */
export function repeatBlock(call: GateCall, facts: GateFacts): string | undefined {
  if (!facts.goalRound || call.nested) return undefined
  const key = toolCallKey(call.tool, call.args)
  let count = 0
  for (let i = facts.callWindow.length - 1; i >= 0; i--) {
    if (toolCallKey(facts.callWindow[i].name, facts.callWindow[i].args) !== key) break
    count++
  }
  return count >= BLOCK_REPEAT_AT ? REPEATED_CALL : undefined
}

/** D35: what the person's answer does to the call; memoized under `cherry.approval:<callKey>`. */
export function answerVerdict(answer: Exclude<ApprovalAnswer, { kind: 'recheck' }>): {
  readonly block?: string
  readonly args?: JsonValue
} {
  if (answer.kind === 'denied') return { block: deniedReason(answer.feedback) }
  if (answer.kind === 'unavailable')
    return { block: answer.reason ? NOBODY_TO_APPROVE + ' ' + answer.reason : NOBODY_TO_APPROVE }
  return answer.args === undefined ? {} : { args: answer.args }
}
