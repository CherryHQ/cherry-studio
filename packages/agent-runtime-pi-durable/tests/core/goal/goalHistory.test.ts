import { describe, expect, it } from 'vitest'

import { deniedReason, NOBODY_TO_APPROVE, REPEATED_CALL } from '../../../src/behavior/core/approval/approval'
import type { HistoryEntry, RoundDetails } from '../../../src/behavior/core/facts'
import {
  blockedStreak,
  goalProgress,
  goalForRequest,
  goalSubagents,
  goalUsage,
  roundStopRequest,
  turnStarter
} from '../../../src/behavior/core/goal/goalHistory'
import {
  assistant,
  callTo,
  facts,
  goal,
  goalEntry,
  marker,
  result,
  record,
  roundEntry,
  run,
  runEntry,
  usage,
  user
} from '../history'

const round = (n: number, id = `r${n}`): RoundDetails => ({ id, goalId: 'g1', revision: n, round: n, kind: 'work' })
const admit = (n: number, id = `r${n}`) => goalEntry(goal({ roundsStarted: n, admittedRound: id, revision: n + 1 }))
const tokens = (history: readonly HistoryEntry[], children = {}) => goalUsage(facts(history, { children }), 'g1').tokens

describe('goal usage', () => {
  it('retains summary reservation provenance until admission, including after reopening', () => {
    const history = [goalEntry(goal()), roundEntry(round(1))]
    const summary = record({ type: 'summary-usage', value: { ...goalForRequest(history), usage: usage(17, 0.2) } })
    expect(tokens([...history, summary])).toBe(0)
    expect(tokens(JSON.parse(JSON.stringify([...history, summary, admit(1)])))).toBe(17)
    expect(tokens([...history, summary, goalEntry(goal({ phase: 'paused', armed: false }))])).toBe(0)
  })

  // Catches a reader that decides admission when it reaches the marker: on Durable the admission follows the round's
  // first requests (R1), so the goal would miss them and overrun its budget.
  it('bills a round whose admission lands after its requests', () => {
    expect(tokens([goalEntry(goal()), roundEntry(round(1)), assistant('a', { usage: usage(7) }), admit(1)])).toBe(7)
  })

  // Catches billing a withdrawn round, which never counted, or a person's turn to the goal.
  it('bills neither an unadmitted round nor a human turn', () => {
    const history = [
      goalEntry(goal()),
      roundEntry(round(1)),
      assistant('a', { usage: usage(7) }),
      user(),
      assistant('b', { usage: usage(5) })
    ]
    expect(tokens(history)).toBe(0)
  })

  // Catches a notification turn billed while the goal is unarmed, or not billed while it is armed (agent-runtime-pi
  // README goal §11.3).
  it('bills a notification turn only to an armed goal', () => {
    const notify = marker({ type: 'subagent-notification', runs: [], quiet: false })
    expect(tokens([goalEntry(goal()), notify, assistant('a', { usage: usage(3) })])).toBe(3)
    expect(tokens([goalEntry(goal({ armed: false })), notify, assistant('a', { usage: usage(3) })])).toBe(0)
  })

  // Catches a child run billed at delivery only (G-d), twice for its several records, or to a later human turn's goal.
  it('bills a child run as it occurs, once, to the goal whose request started it', () => {
    const history = [
      goalEntry(goal()),
      roundEntry(round(1)),
      admit(1),
      assistant('spawn', { usage: usage(1) }),
      runEntry(run('a')),
      runEntry(run('a', { stoppedBy: 'user' })),
      user(),
      assistant('continue', { usage: usage(0) }),
      runEntry(run('a', { run: 2 }))
    ]
    expect(tokens(history, { a: { running: true, runUsage: [usage(100), usage(50)] } })).toBe(101)
  })

  // Catches ownership taken from a run's later record: a child a person's turn started, ending after a goal round's
  // request, billed to that goal (and stopped with its budget) for work it never asked for.
  it('bills a child run a human turn started to no goal, even when it ends during a goal round', () => {
    const history = [
      goalEntry(goal()),
      user(),
      assistant('spawn', { usage: usage(1) }),
      runEntry(run('a')),
      roundEntry(round(1)),
      admit(1),
      assistant('work', { usage: usage(4) }),
      runEntry(run('a', { status: 'finished', outcome: 'completed' }))
    ]
    expect(tokens(history, { a: { runUsage: [usage(100)] } })).toBe(4)
    expect(goalSubagents(history, 'g1')).toEqual([])
  })

  // Catches the same ownership lost the other way: a run a goal round started still counts once a human turn follows.
  it('bills a child run a goal round started to that goal, even when it ends during a human turn', () => {
    const history = [
      goalEntry(goal()),
      roundEntry(round(1)),
      admit(1),
      assistant('spawn', { usage: usage(1) }),
      runEntry(run('a')),
      user(),
      assistant('chat', { usage: usage(0) }),
      runEntry(run('a', { status: 'finished', outcome: 'completed' }))
    ]
    expect(tokens(history, { a: { runUsage: [usage(100)] } })).toBe(101)
  })
})

describe('goal progress', () => {
  // Catches a streak that survives a person's message, or counts a round the user aborted.
  it('counts rounds without progress, reset by a person and not counting aborted rounds', () => {
    const quiet = (n: number) => [roundEntry(round(n)), admit(n), assistant('same text'), result('read')]
    const history = [goalEntry(goal()), ...quiet(1), ...quiet(2), ...quiet(3)]
    expect(goalProgress(history, 'g1')).toEqual({ progressRounds: 0, noProgressRounds: 3 })
    expect(goalProgress([...history, user()], 'g1').noProgressRounds).toBe(0)
    const aborted = [
      goalEntry(goal()),
      roundEntry(round(1)),
      admit(1),
      result('bash'),
      goalEntry(goal({ phase: 'paused', armed: false, lastStop: { code: 'aborted', at: 1 } }))
    ]
    expect(goalProgress(aborted, 'g1').progressRounds).toBe(0)
  })

  // Catches rephrased blocked replies or failed/bookkeeping tools resetting noProgressRounds (#29123).
  it('counts rephrased blocked replies without progress-making tool results as no progress', () => {
    const history = [
      goalEntry(goal()),
      roundEntry(round(1)),
      admit(1),
      result('read'),
      assistant('The required page is unavailable; I cannot continue.'),
      roundEntry(round(2)),
      admit(2),
      result('get_goal'),
      result('bash', { isError: true }),
      assistant('The condition has not recovered, so the task cannot continue.'),
      roundEntry(round(3)),
      admit(3),
      result('todo_write'),
      assistant('The required state is still blocked; the file is unchanged.')
    ]
    expect(goalProgress(history, 'g1')).toEqual({ progressRounds: 0, noProgressRounds: 3 })
  })

  // Catches genuine tool progress, goal edits, or re-arming failing to reset the no-progress streak.
  it('resets noProgressRounds on successful progress-making tools, goal edits, and re-arming', () => {
    const blocked = [
      goalEntry(goal()),
      roundEntry(round(1)),
      admit(1),
      result('read'),
      assistant('Still waiting on external state.'),
      roundEntry(round(2)),
      admit(2),
      result('grep'),
      assistant('External state has not changed yet.')
    ]
    expect(goalProgress(blocked, 'g1')).toEqual({ progressRounds: 0, noProgressRounds: 2 })

    const progressed = [
      ...blocked,
      roundEntry(round(3)),
      admit(3),
      result('edit'),
      assistant('Updated the target file.')
    ]
    expect(goalProgress(progressed, 'g1')).toEqual({ progressRounds: 1, noProgressRounds: 0 })

    const stalledAgain = [
      ...progressed,
      roundEntry(round(4)),
      admit(4),
      result('read'),
      assistant('Checking status again with different wording.')
    ]
    expect(goalProgress(stalledAgain, 'g1')).toEqual({ progressRounds: 1, noProgressRounds: 1 })
    expect(
      goalProgress(
        [...stalledAgain, goalEntry(goal({ revision: 6, roundsStarted: 4, objective: 'updated objective' }))],
        'g1'
      )
    ).toEqual({ progressRounds: 1, noProgressRounds: 0 })
    expect(
      goalProgress(
        [
          ...stalledAgain,
          goalEntry(goal({ revision: 6, roundsStarted: 4, phase: 'paused', armed: false })),
          goalEntry(goal({ revision: 7, roundsStarted: 4, phase: 'active', armed: true }))
        ],
        'g1'
      )
    ).toEqual({ progressRounds: 1, noProgressRounds: 0 })
  })
})

describe('turns and round stops', () => {
  // Catches a notification that rode with a person's message taken for the turn's starter: create_goal would refuse.
  it('reads the starter of the last turn', () => {
    const notify = marker({ type: 'subagent-notification', runs: [], quiet: false })
    expect(turnStarter([user(), notify])).toBe('human')
    expect(turnStarter([assistant('x'), notify, assistant('y')])).toBe('notification')
    expect(turnStarter([roundEntry(round(1)), assistant('x')])).toBe('round')
  })

  // Catches a second notion of what starts a turn: a quiet result written while idle would turn the person's finished
  // turn into a notification turn, and goal accounting would follow it.
  it('takes a quiet notification for no turn start', () => {
    const history = [user(), assistant('x'), marker({ type: 'subagent-notification', runs: [], quiet: true })]
    expect(turnStarter(history)).toBe('human')
  })

  // Catches a stop request lost to a later call, or the repeat counter not resetting on a different call (R4).
  it('asks for the latest stop the round shows', () => {
    const same = callTo('read', { path: 'a' })
    const repeated = assistant('x', { calls: [same, same, same, same, same] })
    expect(roundStopRequest([repeated])).toEqual({
      code: 'no_progress',
      message: 'the same read call was repeated 5 times'
    })
    const broken = assistant('x', { calls: [same, same, callTo('ls'), same, same, same] })
    expect(roundStopRequest([broken])).toBeUndefined()
    const rounds = [repeated, result('AskUserQuestion', { details: { outcome: 'declined' } })]
    expect(roundStopRequest(rounds)).toEqual({ code: 'needs_user_input', message: 'the user dismissed the question' })
    const nobody = result('bash', { callId: 'k9', isError: true, blocked: NOBODY_TO_APPROVE })
    expect(roundStopRequest([...rounds, nobody])).toEqual({
      code: 'awaiting_approval',
      message: 'tool call k9 needs approval and nobody can give it'
    })
  })

  // Catches a denial the goal never stops on (D9), or one read from a result's text or from another block reason,
  // which would stop the goal on a tool's own failure.
  it('reads a denial only from a call the gate blocked for it', () => {
    const failed = (options: { text?: string; blocked?: string }) =>
      result('bash', { callId: 'k9', isError: true, ...options })
    expect(roundStopRequest([failed({ blocked: deniedReason('not on main') })])).toEqual({
      code: 'approval_denied',
      message: 'tool call k9 was denied'
    })
    expect(roundStopRequest([failed({ text: `Tool call blocked: ${deniedReason()}` })])).toBeUndefined()
    expect(roundStopRequest([failed({ blocked: REPEATED_CALL })])).toBeUndefined()
  })

  // Catches a blocked streak that survives a person's message or an edit of the goal (X15).
  it('carries the blocked streak until a reset', () => {
    const report = result('update_goal', { details: { blockedReport: { round: 2, count: 2 } } })
    expect(blockedStreak([goalEntry(goal()), report])).toEqual({ round: 2, count: 2 })
    expect(blockedStreak([goalEntry(goal()), report, user()])).toEqual({ round: 0, count: 0 })
    expect(blockedStreak([goalEntry(goal()), report, goalEntry(goal({ objective: 'other' }))])).toEqual({
      round: 0,
      count: 0
    })
  })
})
