import { describe, expect, it, vi } from 'vitest'

import { currentGoal } from '../../src/behavior/core/goal/goalHistory'
import { COMPLETE_INSTRUCTION } from '../../src/behavior/core/goal/goalState'
import { unverifiedText } from '../../src/behavior/core/goal/goalTools'
import { callTool, holds, reply, toolResults } from '../contract/fixtures'
import type { ScriptedReply } from '../contract/harness'
import { type WorldOptions, world, wrapTool } from './world'

const QUESTION = {
  questions: [
    {
      question: 'Which database?',
      header: 'Database',
      options: [
        { label: 'Postgres', description: 'Relational' },
        { label: 'Redis', description: 'In memory' }
      ]
    }
  ]
}
// `/goal` with request key cmd-1 names goal:cmd:cmd-1; admitting round 1 bumps it to revision 2.
const COMPLETE = { goal_id: 'goal:cmd:cmd-1', revision: 2, action: 'complete', evidence: 'the tests pass' }

async function startGoalCompletion(options: WorldOptions, replies: readonly ScriptedReply[]) {
  const hold = holds()
  const w = world({ ...options, extra: (ports) => ports.tools.register(hold.tool) })
  const t = await w.fake.createThread()
  w.fake.script(t, [callTool('hold', { id: 'admission' }), callTool('update_goal', COMPLETE), ...replies])
  await w.enter(t, (entries, ports) => entries.goalCommand(ports, t, 'ship it', 'cmd-1'))
  // The model can start before the driver commits the round's admission.
  await expect.poll(async () => currentGoal((await w.read(t)).history)?.revision).toBe(COMPLETE.revision)
  hold.release('admission')
  return { w, t }
}

describe('goal tools', () => {
  // Catches a completion the host verifier never judged, or a verifier asked again for the same call (D6, DP G6).
  it('update_goal completes a goal once the verifier says it is met', async () => {
    const { w, t } = await startGoalCompletion({}, [reply('summary for the person')])
    w.host.giveVerdict({ verdict: 'met', reason: 'all deliverables checked' })
    await w.fake.settle()
    const facts = await w.read(t)
    expect(currentGoal(facts.history)?.phase).toBe('complete')
    expect(toolResults(facts).find(({ tool }) => tool === 'update_goal')?.text).toContain(COMPLETE_INSTRUCTION)
    expect(w.host.asked.verdicts).toBe(1)
  })

  // Catches a completion stamped with the time read before the verifier wait instead of when it was decided.
  it('update_goal stamps the completion with the time after the verifier answered', async () => {
    let now = 1_000
    const { w, t } = await startGoalCompletion(
      {
        wrap: wrapTool('update_goal', (run) => (call, ports) => run(call, { ...ports, clock: { now: () => now } }))
      },
      [reply('summary for the person')]
    )
    await vi.waitFor(() => expect(w.host.asked.verdicts).toBe(1))
    now = 9_000
    w.host.giveVerdict({ verdict: 'met', reason: 'all deliverables checked' })
    await w.fake.settle()
    expect(currentGoal((await w.read(t)).history)?.lastStop).toMatchObject({ code: 'complete', at: 9_000 })
  })

  // Catches a verifier failure that completes the goal anyway or surfaces as a thrown tool error (Stage B plan choice 12).
  it('update_goal writes nothing when the verifier fails', async () => {
    const { w, t } = await startGoalCompletion(
      {
        patchHost: (host) => ({ ...host, verifier: { verify: () => Promise.reject(new Error('verifier offline')) } })
      },
      [reply('keep going'), reply('round 2')]
    )
    await w.fake.settle()
    const result = toolResults(await w.read(t)).find(({ tool }) => tool === 'update_goal')
    expect(result).toMatchObject({ text: unverifiedText('verifier offline'), isError: true })
    expect(currentGoal((await w.read(t)).history)?.lastStop?.code).not.toBe('complete')
  })

  // Catches an autonomous goal unable to exit via blocked across consecutive rounds when following the hint text (#29185).
  it('update_goal stops an autonomous goal after blockedAfter consecutive rounds', async () => {
    const hold = holds()
    const w = world({ extra: (ports) => ports.tools.register(hold.tool) })
    const t = await w.fake.createThread()
    const goalId = 'goal:cmd:cmd-blocked'
    const blockCall = (revision: number) =>
      callTool('update_goal', { goal_id: goalId, revision, action: 'blocked', blocked_reason: 'missing API token' })
    // Rounds 1, 2, 3 each bump revision upon admission: 2, 3, 4.
    w.fake.script(t, [
      callTool('hold', { id: 'r1' }),
      blockCall(2),
      reply('blocked round 1'),
      callTool('hold', { id: 'r2' }),
      blockCall(3),
      reply('blocked round 2'),
      callTool('hold', { id: 'r3' }),
      blockCall(4),
      reply('goal stopped as blocked')
    ])
    await w.enter(t, (entries, ports) => entries.goalCommand(ports, t, 'deploy service', 'cmd-blocked'))
    for (const [id, revision] of [
      ['r1', 2],
      ['r2', 3],
      ['r3', 4]
    ] as const) {
      await expect.poll(async () => currentGoal((await w.read(t)).history)?.revision).toBe(revision)
      hold.release(id)
    }
    await w.fake.settle()
    const facts = await w.read(t)
    const results = toolResults(facts).filter(({ tool }) => tool === 'update_goal')
    expect(results).toHaveLength(3)
    expect(results[0]).toMatchObject({
      isError: true,
      text: expect.stringContaining('in round 2, report it again (1/3)')
    })
    expect(results[1]).toMatchObject({
      isError: true,
      text: expect.stringContaining('in round 3, report it again (2/3)')
    })
    expect(results[2]).toMatchObject({ isError: false })
    expect(currentGoal(facts.history)).toMatchObject({
      phase: 'blocked',
      armed: false,
      lastStop: { code: 'model_blocked', message: 'missing API token' }
    })
  })
})

describe('interaction and recall tools', () => {
  // Catches questions asked without the person's answer reaching the model, or the answer not kept for a rerun (DP I1).
  it('AskUserQuestion asks once and returns the answer', async () => {
    const w = world()
    const t = await w.fake.createThread()
    w.fake.script(t, [callTool('AskUserQuestion', QUESTION), reply('thanks')])
    w.host.answerQuestion({ status: 'answered', answers: { 'Which database?': 'Redis' } })
    await w.fake.sendUser(t, 'help me choose')
    await w.fake.settle()
    const [result] = toolResults(await w.read(t))
    expect(result.text).toContain('"Which database?" = "Redis"')
    expect(result.details).toMatchObject({ outcome: 'answered' })
    expect(w.host.asked.questions).toBe(1)
    expect(JSON.stringify(w.fake.persistentLog())).toContain(`cherry.ask:${result.callKey}`)
  })

  // Catches a stopped turn's pending question surfacing as a tool error instead of the `aborted` outcome the card shows.
  it('AskUserQuestion answers aborted when the turn stops while it waits', async () => {
    const w = world()
    const t = await w.fake.createThread()
    w.fake.script(t, [callTool('AskUserQuestion', QUESTION), reply('never')])
    await w.fake.sendUser(t, 'help me choose')
    await vi.waitFor(() => expect(w.host.asked.questions).toBe(1))
    await w.enter(t, (entries, ports) => entries.userStop(ports, t, 'stop-1'))
    await w.fake.settle()
    const [result] = toolResults(await w.read(t))
    expect(result.details).toMatchObject({ outcome: 'aborted' })
  })

  // Catches recall over the model's post-compaction context instead of the full history (agent-runtime-pi README context).
  it('vcc_recall finds what a compaction folded away', async () => {
    const w = world()
    const t = await w.fake.createThread()
    w.fake.script(t, [reply('noted'), callTool('vcc_recall', { query: 'redis' }), reply('found it')])
    await w.fake.sendUser(t, 'we picked redis for the cache')
    await w.fake.settle()
    w.fake.scriptSummary(t, reply('the person chose a cache'))
    await w.fake.compact(t)
    await w.fake.sendUser(t, 'what did we pick?')
    await w.fake.settle()
    const history = (await w.read(t)).history
    expect(history.some((entry) => entry.kind === 'compaction')).toBe(true)
    expect(toolResults(await w.read(t)).at(-1)?.text).toContain('we picked redis for the cache')
  })
})
