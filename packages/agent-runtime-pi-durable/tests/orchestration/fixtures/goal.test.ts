import { expect, it } from 'vitest'

import { deniedReason, REPEATED_CALL } from '../../../src/behavior/core/approval/approval'
import type { ConversationFacts, GoalStopCode } from '../../../src/behavior/core/facts'
import { currentGoal } from '../../../src/behavior/core/goal/goalHistory'
import { callTool, holds, reply, toolBase, toolResults } from '../../contract/fixtures'
import type { HarnessPorts } from '../../contract/harness'
import { markers, type World, world } from '../world'
import { describeScenario } from './scenario'

const SETTINGS = { goalDefaults: { maxGoalRounds: 8, maxGoalRoundsCeiling: 50, blockedAfter: 3 } }
const rounds = (facts: ConversationFacts) => markers(facts, 'goal-round').map(({ marker }) => marker.round.kind)
const register = (ports: HarnessPorts) => {
  for (const name of ['echo', 'danger'])
    ports.tools.register({ ...toolBase(name), run: async () => ({ text: 'ran', isError: false }) })
}
const command = (w: World, thread: ConversationFacts['thread']) =>
  w.enter(thread, (entries, ports) => entries.goalCommand(ports, thread, 'ship it', 'cmd-1'))
/**
 * After a crash a reopen disarms the goal (G-f), so it may end armed-off and unstopped, or not exist when the
 * command itself was cut; when it stopped, it stopped for the scenario's reason.
 */
function stoppedFor(facts: ConversationFacts, code: GoalStopCode, crashed: boolean): void {
  const goal = currentGoal(facts.history)
  if (!crashed) {
    expect(goal?.lastStop?.code).toBe(code)
    return
  }
  if (goal?.lastStop) expect(goal.lastStop.code).toBe(code)
  else if (goal) expect(goal.armed).toBe(false)
}

it('publishes the admitted rounds and stop reason, restores the goal, and removes it after clear', async () => {
  const w = world({ settings: SETTINGS })
  const thread = await w.fake.createThread()
  w.fake.script(
    thread,
    Array.from({ length: 3 }, () => reply('still working on it'))
  )
  const shown = () => w.host.emitted.findLast((event) => event.type === 'goal-status' && event.thread === thread)

  await command(w, thread)
  await w.fake.settle()
  expect(shown()).toMatchObject({
    status: {
      objective: 'ship it',
      canResume: true,
      roundsStarted: 3,
      maxGoalRounds: 8,
      lastStop: { code: 'no_progress' }
    }
  })

  await w.fake.restart()
  expect(shown()).toMatchObject({ status: { objective: 'ship it', armed: false, roundsStarted: 3 } })

  await w.enter(thread, (entries, ports) => entries.goalCommand(ports, thread, 'clear', 'cmd-clear'))
  expect(shown()).toMatchObject({ status: null })
})

it('publishes a tool-created goal and charges only the admitted goal rounds', async () => {
  const w = world({ settings: { goalDefaults: { ...SETTINGS.goalDefaults, maxGoalRounds: 1 } } })
  const thread = await w.fake.createThread()
  const usage = { input: 12, output: 8, cacheRead: 0, cacheWrite: 0, totalTokens: 20, costUsd: 0.1 }
  w.fake.script(thread, [
    callTool('create_goal', { objective: 'check the release', budget_tokens: 500 }, usage),
    reply('Goal set', usage),
    reply('Checked the release notes', usage)
  ])
  await w.fake.sendUser(thread, 'Create a goal to check the release')
  await w.fake.settle()

  const statuses = w.host.emitted.filter((event) => event.type === 'goal-status' && event.thread === thread)
  expect(statuses[0]).toMatchObject({
    status: { objective: 'check the release', roundsStarted: 0, tokensUsed: 0, budget: { tokens: 500 } }
  })
  expect(statuses.at(-1)).toMatchObject({
    status: { roundsStarted: 1, canResume: false, tokensUsed: 20, costUsed: 0.1, lastStop: { code: 'round_limit' } }
  })
})

it('refreshes the goal panel when its background work starts and finishes', async () => {
  const hold = holds()
  const w = world({
    settings: { goalDefaults: { ...SETTINGS.goalDefaults, maxGoalRounds: 1 } },
    extra: (ports) => ports.tools.register(hold.tool),
    scripts: (_thread, lineage) =>
      lineage.kind === 'subagent' ? [callTool('hold', { id: 'child' }), reply('Release verified')] : []
  })
  const thread = await w.fake.createThread()
  w.fake.script(thread, [
    callTool('subagent', { description: 'Verify release', prompt: 'Check the release', background: true }),
    reply('Waiting for verification'),
    reply('The release was verified')
  ])
  const lastStatus = () => w.host.emitted.findLast((event) => event.type === 'goal-status' && event.thread === thread)
  await command(w, thread)
  await hold.started('child')
  try {
    await expect.poll(lastStatus).toMatchObject({ status: { runningBackground: 1 } })
  } finally {
    hold.release('child')
  }
  await w.fake.settle()
  expect(lastStatus()).toMatchObject({ status: { runningBackground: 0 } })
})

// Fixture 4.
describeScenario({
  name: 'a goal makes no progress for three rounds',
  catches: 'a wrong stop code or a miscounted streak',
  options: { settings: SETTINGS },
  async setup(w) {
    const thread = await w.fake.createThread()
    w.fake.script(
      thread,
      Array.from({ length: 6 }, () => reply('still working on it'))
    )
    return { thread }
  },
  async drive(w, { thread }) {
    await command(w, thread)
    await w.fake.settle()
  },
  async expect(w, { thread }, crashed) {
    const facts = await w.read(thread)
    stoppedFor(facts, 'no_progress', crashed)
    // Rounds 1 and 2 make no progress; round 3 is the hint; then the goal stops.
    const kinds = ['work', 'work', 'hint']
    if (crashed) expect(kinds.slice(0, rounds(facts).length)).toEqual(rounds(facts))
    else expect(rounds(facts)).toEqual(kinds)
  },
  roots: ({ thread }) => [thread]
})

it('stops with no_progress when blocked status text is rephrased each round without tool progress', async () => {
  const w = world({ settings: SETTINGS })
  const thread = await w.fake.createThread()
  w.fake.script(thread, [
    reply('The required page is unavailable; I cannot continue.'),
    reply('The condition has not recovered, so the task cannot continue.'),
    reply('The required state is still blocked; the file is unchanged.'),
    reply('Should never run.')
  ])

  await command(w, thread)
  await w.fake.settle()

  const facts = await w.read(thread)
  expect(currentGoal(facts.history)).toMatchObject({
    phase: 'blocked',
    armed: false,
    roundsStarted: 3,
    progressRounds: 0,
    lastStop: { code: 'no_progress' }
  })
  expect(rounds(facts)).toEqual(['work', 'work', 'hint'])
})

// Fixture 5.
describeScenario({
  name: 'a goal round repeats the same call five times',
  catches: 'a call blocked but the goal not stopped (R4)',
  options: { settings: SETTINGS, extra: register },
  async setup(w) {
    const thread = await w.fake.createThread()
    const echo = callTool('echo', { same: true })
    w.fake.script(thread, [echo, echo, echo, echo, echo, reply('stuck'), reply('never')])
    return { thread }
  },
  async drive(w, { thread }) {
    await command(w, thread)
    await w.fake.settle()
  },
  async expect(w, { thread }, crashed) {
    const facts = await w.read(thread)
    stoppedFor(facts, 'no_progress', crashed)
    if (crashed) return
    expect(toolResults(facts).map(({ text }) => text.includes(REPEATED_CALL))).toEqual([false, false, true, true, true])
    expect(currentGoal(facts.history)?.lastStop?.message).toBe('the same echo call was repeated 5 times')
    expect(rounds(facts)).toHaveLength(1)
  },
  roots: ({ thread }) => [thread]
})

// Fixture 6.
const asking = (tool: string) => (tool === 'danger' ? 'ask' : 'allow')
describeScenario({
  name: 'a person denies a call while a goal runs',
  catches: 'a denial that does not stop the goal (D9)',
  options: { settings: SETTINGS, extra: register, host: { approval: asking } },
  async setup(w) {
    const thread = await w.fake.createThread()
    w.fake.script(thread, [callTool('danger', {}), reply('it was denied'), reply('never')])
    w.host.answerApproval({ kind: 'denied' })
    return { thread }
  },
  async drive(w, { thread }) {
    await command(w, thread)
    await w.fake.settle()
  },
  async expect(w, { thread }, crashed) {
    const facts = await w.read(thread)
    stoppedFor(facts, 'approval_denied', crashed)
    // A crash while the person was being asked asks again (harness-limited row 9); never more often.
    expect(w.host.asked.approvals).toBeLessThanOrEqual(crashed ? 2 : 1)
    if (crashed) return
    expect(toolResults(facts)[0]).toMatchObject({ isError: true, text: expect.stringContaining(deniedReason()) })
    expect(rounds(facts)).toHaveLength(1)
  },
  roots: ({ thread }) => [thread]
})
