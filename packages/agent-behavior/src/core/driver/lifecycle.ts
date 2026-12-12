import type { ItemId, ThreadId } from '@cherrystudio/agent-runtime'

import type { Effect, Step, TxOp } from '../decisions'
import type { ConversationFacts, HistoryEntry, SubagentRunRecord } from '../facts'
import { currentGoal, roundOf, userStoppedLastRun } from '../goal/goalHistory'
import { goalRecord } from '../goal/goalTools'
import type { CallInputs } from '../hostFacts'
import { armSeq, keys } from '../keys'
import { decideUserStopSubagent } from '../subagents/subagentDecisions'
import { interruptRoute, pendingResults, readSubagents, runStarted } from '../subagents/subagentLedger'
import { runActive, startsTurn, stoppedTurn } from '../turns'
import { goalStop, quietDelivery } from './idle'
import { ensureDriver } from './jobs'

/** Durable work the built-in lifecycle may reconcile in the absence of a schedulable task. */
export function needsReopen(history: readonly HistoryEntry[]): boolean {
  return (
    currentGoal(history)?.phase === 'active' ||
    readSubagents(history).some(({ latest }) => latest.status === 'running') ||
    pendingResults(history).length > 0
  )
}

/**
 * `onOpen` (D13, G-f, S-g; H12 stop before resume). `open.reopened` is the flag `onOpen` receives; `open.supportsTools`
 * whether the conversation's model can call tools (from the host's `Models.current`). On any open a goal whose model
 * cannot call tools stops. On reopen
 * an armed goal is disarmed; a goal round the restart interrupted stops (recorded as a stop, so results wait for the
 * person); running background children stop. Background runs whose record is still running end as interrupted, and so
 * do foreground runs whose calling tool died with the restart or with the stopped round. Results not delivered yet
 * land quietly when the conversation is idle, otherwise the driver delivers them. Stops follow the live facts, not
 * what this open writes, so a rerun after a crash between the commit and the stops stops again. A child's reopen
 * decides nothing: its parent's `onOpen` decides about its runs, and any round or run record it holds came with a fork.
 */
export function decideOnOpen(
  facts: ConversationFacts,
  inputs: CallInputs,
  open: { readonly reopened: boolean; readonly supportsTools: boolean }
): Step<null> {
  const ops: TxOp[] = []
  const effects: Effect[] = []
  const goal = facts.lineage.kind === 'root' ? currentGoal(facts.history) : undefined
  const unsupported = goal?.phase === 'active' && !open.supportsTools
  if (goal && unsupported)
    ops.push(
      goalStop(facts, inputs, goal, { code: 'unsupported_model', message: 'the current model has no tool calling' })
    )
  if (!open.reopened || facts.lineage.kind === 'subagent') return { ops, effects, result: null }

  // A stop disarms too; otherwise an armed goal is disarmed without a stop (the person resumes it).
  const disarm = goal?.armed === true && !unsupported
  if (goal && disarm)
    ops.push(goalRecord(facts, { ...goal, armed: false }, keys.goalDisarm(goal.id, armSeq(facts.history, goal.id))))
  let startAt = -1
  facts.history.forEach((entry, at) => {
    if (startsTurn(entry)) startAt = at
  })
  const start: HistoryEntry | undefined = facts.history[startAt]
  const roundStopped = start !== undefined && runActive(facts.live) && roundOf(start) !== undefined
  if (roundStopped) {
    ops.push({
      type: 'append-record',
      thread: facts.thread,
      record: { type: 'turn-stop', value: { cause: 'reopen', at: inputs.now } },
      key: keys.reopenStop(start.id)
    })
    effects.push({ type: 'stop-turn', thread: facts.thread, cause: 'goal-pause' })
  }
  const ended: SubagentRunRecord[] = []
  for (const { child, latest, created } of readSubagents(facts.history)) {
    const running = facts.children.get(child)?.running === true
    if (latest.background && running) effects.push({ type: 'stop-child', child, run: latest.run })
    if (latest.status !== 'running') continue
    // A foreground run lives in its calling tool: it ended unrecorded, or it stops with the round stopped above.
    const toolDied = (!running && runStarted(facts, child, latest.run)) || (roundStopped && created > startAt)
    if (!latest.background && !toolDied) continue
    const record: SubagentRunRecord = {
      ...latest,
      status: 'finished',
      outcome: latest.stoppedBy === 'user' ? 'stopped' : 'interrupted'
    }
    ended.push(record)
    ops.push({
      type: 'append-record',
      thread: facts.thread,
      record: { type: 'subagent-run', value: record },
      key: keys.subagentEnd(child, latest.run)
    })
  }
  // The id is never read: pending results depend on order and content only.
  const history: HistoryEntry[] = [
    ...facts.history,
    ...ended.map(
      (value): HistoryEntry => ({ kind: 'record', id: '' as ItemId, record: { type: 'subagent-run', value } })
    )
  ]
  const pending = pendingResults(history)
  if (pending.length > 0)
    ops.push(facts.live.idle ? quietDelivery({ ...facts, history }, pending) : ensureDriver(facts))
  return { ops, effects, result: null }
}

/**
 * The harness's message for a tool call it aborted, when a person's Stop aborted it; `undefined` for any other abort.
 * The harness words every abort alike, and a model that cannot tell a Stop apart redoes the stopped work unasked.
 */
export function abortedCallMessage(history: readonly HistoryEntry[], tool: string): string | undefined {
  return userStoppedLastRun(history) ? `Tool ${tool} was stopped by the user` : undefined
}

/** `foregroundOnly`: the stop leaves background work running, so its results still wake the agent. */
export type StopOptions = { readonly foregroundOnly?: boolean }

/**
 * `entries.userStop` (R5): the stop is recorded before the turn stops, so suppression survives a restart. It names the
 * turn last begun before its record (H2), so a repeated request, after a crash too, stops that turn and never a later
 * one; with no turn begun there is nothing to stop.
 */
export function decideUserStop(
  facts: ConversationFacts,
  inputs: CallInputs,
  requestKey: string,
  options: StopOptions = {}
): Step<null> {
  const key = keys.turnStop(requestKey)
  const turn = stoppedTurn(facts.history, key)
  const goal = facts.lineage.kind === 'root' ? currentGoal(facts.history) : undefined
  return {
    ops: [
      {
        type: 'append-record',
        thread: facts.thread,
        record: {
          type: 'turn-stop',
          value: { cause: 'user', at: inputs.now, ...(options.foregroundOnly && { foregroundOnly: true as const }) }
        },
        key
      },
      ...(!facts.keysSeen.has(key) && goal?.phase === 'active' && goal.armed
        ? [goalStop(facts, inputs, goal, { code: 'aborted' })]
        : [])
    ],
    effects: turn === undefined ? [] : [{ type: 'stop-turn', thread: facts.thread, cause: 'user', turn }],
    result: null
  }
}

export type SubagentStop = 'stopped-child' | 'stopped-turn' | 'not-running'

/**
 * `entries.stopSubagent` (D18, D27): a person stops subagent `child`. A repeated request answers what the first one
 * answered and reaches no later work: a turn it stopped is named again (H2), a run it stopped is stopped again only
 * while it is still the child's active run (H3), and with nothing running it stays `'not-running'`. A first request
 * routes by liveness: a live foreground child is part of its parent's turn, which stops; a background one stops alone.
 */
export function decideStopSubagent(
  facts: ConversationFacts,
  inputs: CallInputs,
  child: ThreadId,
  requestKey: string,
  options: StopOptions = {}
): Step<SubagentStop> {
  const stopTurn = (): Step<SubagentStop> => ({
    ...decideUserStop(facts, inputs, requestKey, options),
    result: 'stopped-turn'
  })
  if (facts.keysSeen.has(keys.turnStop(requestKey))) return stopTurn()
  const key = keys.subagentUserStop(requestKey)
  if (facts.keysSeen.has(key)) {
    const entry = facts.history.find((candidate) => candidate.kind === 'record' && candidate.key === key)
    const stopped =
      entry?.kind === 'record' && entry.record.type === 'subagent-user-stop' ? entry.record.value : undefined
    if (stopped?.run === undefined) return { ops: [], effects: [], result: 'not-running' }
    return {
      ops: [],
      effects: [{ type: 'stop-child', child: stopped.sessionId, run: stopped.run }],
      result: 'stopped-child'
    }
  }
  if (interruptRoute(facts, child) === 'stop-parent-turn') return stopTurn()
  const decided = decideUserStopSubagent(facts, inputs, child, requestKey)
  return { ...decided, result: decided.result ? 'stopped-child' : 'not-running' }
}

/**
 * The host changed the permission mode (D37): only an armed goal that plan mode may have held still has rounds to
 * start, so the driver is woken for that alone; with nothing to do it would exit at once and leave a record each time.
 */
export function decidePermissionModeChanged(facts: ConversationFacts): Step<null> {
  const goal = facts.lineage.kind === 'root' ? currentGoal(facts.history) : undefined
  return { ops: goal?.phase === 'active' && goal.armed ? [ensureDriver(facts)] : [], effects: [], result: null }
}
