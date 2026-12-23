import { describe, expect, it } from 'vitest'

import { answerVerdict, NOBODY_TO_APPROVE, repeatBlock } from '../../../src/behavior/core/approval/approval'
import type { GateCall, GateFacts } from '../../../src/behavior/core/facts'
import { call, callTo, thread } from '../history'

const gateCall = (tool: string, args = {}, nested = false): GateCall => ({
  key: call('k'),
  thread: thread('t'),
  tool,
  args,
  nested
})
describe('answers and repeats', () => {
  // Catches a denial without the person's words, edited arguments dropped, or an unanswerable approval running the call.
  it('maps answers to the call', () => {
    const denied = answerVerdict({ kind: 'denied', feedback: ' use tests ' })
    expect(denied.block).toMatch(/the user said:\nuse tests$/)
    expect(answerVerdict({ kind: 'granted', args: { a: 2 } })).toEqual({ args: { a: 2 } })
    expect(answerVerdict({ kind: 'granted' })).toEqual({})
    expect(answerVerdict({ kind: 'unavailable' })).toEqual({ block: NOBODY_TO_APPROVE })
    const unavailable = answerVerdict({ kind: 'unavailable', reason: 'Cannot preview.' })
    expect(unavailable.block).toBe(NOBODY_TO_APPROVE + ' Cannot preview.')
  })

  // Catches the third identical call running, a different call in between not resetting the count, or nested calls counted.
  it('blocks the third identical call in a row within a goal round', () => {
    const same = callTo('read', { p: 1 })
    const facts = (window: GateFacts['callWindow'], extra: Partial<GateFacts> = {}): GateFacts => ({
      goalRound: true,
      callWindow: window,
      ...extra
    })
    const read = gateCall('read', { p: 1 })
    expect(repeatBlock(read, facts([same, same, same]))).toMatch(/already been executed/)
    expect(repeatBlock(read, facts([same, same]))).toBeUndefined()
    expect(repeatBlock(read, facts([same, callTo('ls'), same, same]))).toBeUndefined()
    expect(repeatBlock(gateCall('read', { p: 1 }, true), facts([same, same, same]))).toBeUndefined()
    expect(repeatBlock(read, facts([same, same, same], { goalRound: false }))).toBeUndefined()
  })
})
