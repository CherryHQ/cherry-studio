import { describe, expect, it } from 'vitest'

import type { ThreadId } from '@cherrystudio/agent-runtime'

import { callKeyOf } from '../../src/behavior/core/facts'
import type { HostSettingsSnapshot } from '../../src/behavior/core/hostFacts'
import { createScriptedHost } from './scriptedHost'

const settings: HostSettingsSnapshot = {
  goalDefaults: { maxGoalRounds: 5, maxGoalRoundsCeiling: 10, blockedAfter: 2 },
  autonomy: 'auto',
  permissionMode: 'default',
  maxBackground: 2,
  offloadThreshold: 4000
}
const thread = 't' as ThreadId
const call = { thread, key: callKeyOf('call-1') }
const ask = (host: ReturnType<typeof createScriptedHost>, signal: AbortSignal) =>
  host.approvals.authorize(
    { ...call, tool: 'bash', args: {}, nested: false, signal },
    async () => false,
    (produce) => produce()
  )

describe('scripted host', () => {
  // Catches a host that answers instantly, which would make a stop during a pending approval (G-C1) untestable.
  it('keeps an unanswered approval pending until an answer is queued', async () => {
    const host = createScriptedHost({ settings, approval: () => 'ask' })
    let settled = false
    const answer = ask(host, new AbortController().signal)
    void answer.then(() => (settled = true))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settled).toBe(false)
    host.answerApproval({ kind: 'denied', feedback: 'no' })
    expect(await answer).toEqual({ kind: 'denied', feedback: 'no' })
    expect(host.asked.approvals).toBe(1)
  })

  // Catches answers consumed out of order, which would hand one call another call's answer.
  it('uses queued answers first in, first out', async () => {
    const host = createScriptedHost({ settings, approval: () => 'ask' })
    host.answerQuestion({ status: 'declined' })
    host.answerQuestion({ status: 'unavailable' })
    const signal = new AbortController().signal
    expect(await host.questions.ask({ call, questions: [] }, signal)).toEqual({ status: 'declined' })
    expect(await host.questions.ask({ call, questions: [] }, signal)).toEqual({ status: 'unavailable' })
  })

  // Catches an aborted ask that never settles, so the turn's stop would wait on a person who was never asked.
  it('rejects an aborted ask', async () => {
    const host = createScriptedHost({ settings, approval: () => 'ask' })
    const controller = new AbortController()
    const answer = ask(host, controller.signal)
    controller.abort(new Error('turn stopped'))
    await expect(answer).rejects.toThrow('turn stopped')
  })

  // Catches an aborted ask that stays queued and swallows the next answer meant for a live ask.
  it('gives a later answer to a live ask, not to an aborted one', async () => {
    const host = createScriptedHost({ settings, approval: () => 'ask' })
    const controller = new AbortController()
    const aborted = host.questions.ask({ call, questions: [] }, controller.signal)
    controller.abort(new Error('turn stopped'))
    await expect(aborted).rejects.toThrow('turn stopped')
    const live = host.questions.ask({ call, questions: [] }, new AbortController().signal)
    host.answerQuestion({ status: 'declined' })
    expect(await live).toEqual({ status: 'declined' })
  })

  // Catches content-addressed saves that fail or move on a rerun, which design §6.3 P5 relies on being harmless.
  it('returns the same path when a name is saved again', async () => {
    const host = createScriptedHost({ settings, approval: () => 'ask' })
    const file = { name: 'out-abc.txt', content: 'x', key: call.key, tool: 'bash' }
    expect(await host.outputStore.save(file)).toBe(await host.outputStore.save(file))
  })

  // Catches empty model keys, which would record a spawn's origin with no model (B-G3), or a model a test cannot set.
  it('names non-empty model keys, or the model it was given', async () => {
    const current = await createScriptedHost({ settings, approval: () => 'ask' }).models.current(thread)
    expect(current.parentModelKey).not.toBe('')
    expect(current.defaultChildModelKey).not.toBe('')
    const given = { parentModelKey: 'anthropic/opus', defaultChildModelKey: 'anthropic/sonnet' }
    const host = createScriptedHost({ settings, modelKeys: given, supportsTools: false })
    expect(await host.models.current(thread)).toEqual({ ...given, supportsTools: false })
  })

  // Catches settings read once at construction, which would hide Stage B rules that must see a mid-goal change.
  it('serves the latest settings', () => {
    const host = createScriptedHost({ settings, approval: () => 'ask' })
    host.setSettings({ permissionMode: 'plan', autonomy: 'confirm-each-round' })
    expect(host.forThread(thread).permissionMode()).toBe('plan')
    expect(host.settings.autonomy).toBe('confirm-each-round')
    expect(host.settings.maxBackground).toBe(2)
  })
})
