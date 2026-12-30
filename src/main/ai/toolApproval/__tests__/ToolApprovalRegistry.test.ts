import { beforeEach, describe, expect, it } from 'vitest'

import type { DispatchDecision } from '../ToolApprovalRegistry'
import { toolApprovalRegistry } from '../ToolApprovalRegistry'

let seq = 0

/** Build a pending-approval entry whose resolved `DispatchDecision` is awaitable. */
function makeEntry(overrides: Record<string, unknown> = {}) {
  const approvalId = `ap-${seq++}`
  let resolve!: (d: DispatchDecision) => void
  const result = new Promise<DispatchDecision>((res) => {
    resolve = res
  })
  const entry = {
    approvalId,
    sessionId: 's1',
    toolCallId: 'tc1',
    toolName: 'bash',
    originalInput: { cmd: 'ls' },
    presentation: 'stream' as const,
    resolve,
    ...overrides
  }
  return { entry, result, approvalId }
}

describe('ToolApprovalRegistry (driver-neutral)', () => {
  beforeEach(() => {
    toolApprovalRegistry.clear('test-reset')
  })

  it('resolves a dispatch with the exact decision, unmodified', async () => {
    const { entry, result, approvalId } = makeEntry()
    expect(toolApprovalRegistry.register(entry)).toBe(true)
    expect(toolApprovalRegistry.size()).toBe(1)

    expect(toolApprovalRegistry.dispatch(approvalId, { approved: true })).toEqual({
      sessionId: 's1',
      toolCallId: 'tc1',
      presentation: 'stream'
    })
    await expect(result).resolves.toEqual({ approved: true })
    expect(toolApprovalRegistry.size()).toBe(0)
  })

  it('passes updatedInput through untouched (mapping is the driver’s job)', async () => {
    const { entry, result, approvalId } = makeEntry()
    toolApprovalRegistry.register(entry)

    toolApprovalRegistry.dispatch(approvalId, { approved: true, updatedInput: { cmd: 'pwd' } })
    await expect(result).resolves.toEqual({ approved: true, updatedInput: { cmd: 'pwd' } })
  })

  it('resolves a denied dispatch with the supplied reason', async () => {
    const { entry, result, approvalId } = makeEntry()
    toolApprovalRegistry.register(entry)

    toolApprovalRegistry.dispatch(approvalId, { approved: false, reason: 'nope' })
    await expect(result).resolves.toEqual({ approved: false, reason: 'nope' })
  })

  it('returns undefined dispatching an unknown id (already settled / expired)', () => {
    expect(toolApprovalRegistry.dispatch('missing', { approved: true })).toBeUndefined()
  })

  it('rejects a duplicate registration without disturbing the first', async () => {
    const first = makeEntry()
    toolApprovalRegistry.register(first.entry)

    const dup = makeEntry({ approvalId: first.approvalId })
    expect(toolApprovalRegistry.register(dup.entry)).toBe(false)

    await expect(dup.result).resolves.toEqual({ approved: false, reason: 'Duplicate approval registration' })
    expect(toolApprovalRegistry.size()).toBe(1)

    toolApprovalRegistry.dispatch(first.approvalId, { approved: true })
    await expect(first.result).resolves.toMatchObject({ approved: true })
  })

  it('denies immediately when the signal is already aborted at registration', async () => {
    const controller = new AbortController()
    controller.abort()
    const { entry, result } = makeEntry({ signal: controller.signal })
    expect(toolApprovalRegistry.register(entry)).toBe(false)

    await expect(result).resolves.toEqual({
      approved: false,
      reason: 'Tool request was cancelled before approval'
    })
    expect(toolApprovalRegistry.size()).toBe(0)
  })

  it('denies a pending approval when its signal aborts later', async () => {
    const controller = new AbortController()
    const { entry, result } = makeEntry({ signal: controller.signal })
    toolApprovalRegistry.register(entry)
    expect(toolApprovalRegistry.size()).toBe(1)

    controller.abort()
    await expect(result).resolves.toEqual({ approved: false, reason: 'aborted' })
    expect(toolApprovalRegistry.size()).toBe(0)
  })

  // A parked card whose waiter was cancelled must still be retired by onAborted listeners.
  it('notifies onAborted when a signal aborts, but not when the user decides', () => {
    const aborted: string[] = []
    const subscription = toolApprovalRegistry.onAborted((entry) => aborted.push(entry.approvalId))
    const controller = new AbortController()
    const cancelled = makeEntry({ signal: controller.signal, presentation: 'message' })
    const answered = makeEntry({ signal: new AbortController().signal, presentation: 'message' })
    toolApprovalRegistry.register(cancelled.entry)
    toolApprovalRegistry.register(answered.entry)

    controller.abort()
    toolApprovalRegistry.dispatch(answered.approvalId, { approved: true })
    subscription.dispose()

    expect(aborted).toEqual([cancelled.approvalId])
  })

  it.each(['signal', 'session'] as const)('notifies once when %s cancellation arrives first', async (first) => {
    const controller = new AbortController()
    const { entry, result, approvalId } = makeEntry({ signal: controller.signal, presentation: 'message' })
    const aborted: { approvalId: string; reason: string }[] = []
    const subscription = toolApprovalRegistry.onAborted(({ approvalId, reason }) => {
      aborted.push({ approvalId, reason })
    })

    try {
      toolApprovalRegistry.register(entry)
      if (first === 'signal') {
        controller.abort()
        expect(toolApprovalRegistry.abort(entry.sessionId)).toBe(0)
      } else {
        expect(toolApprovalRegistry.abort(entry.sessionId)).toBe(1)
        controller.abort()
      }

      const reason = first === 'signal' ? 'aborted' : 'session-aborted'
      expect(aborted).toEqual([{ approvalId, reason }])
      await expect(result).resolves.toEqual({ approved: false, reason })
      expect(toolApprovalRegistry.peek(approvalId)).toBeUndefined()
    } finally {
      subscription.dispose()
    }
  })

  it('keeps the selected branch approval pending when another context closes', () => {
    const resolve = vi.fn()
    for (const id of ['active', 'background'])
      toolApprovalRegistry.register({
        approvalId: id,
        sessionId: 'same-session',
        contextId: id,
        toolCallId: id,
        toolName: 'read',
        originalInput: {},
        resolve
      })
    expect(toolApprovalRegistry.abort('same-session', 'closed', 'background')).toBe(1)
    expect(toolApprovalRegistry.peek('active')).toBeDefined()
    expect(toolApprovalRegistry.peek('background')).toBeUndefined()
  })

  it('aborts only the matching session and reports the count', async () => {
    const a = makeEntry({ sessionId: 'sA' })
    const b = makeEntry({ sessionId: 'sA' })
    const c = makeEntry({ sessionId: 'sB' })
    toolApprovalRegistry.register(a.entry)
    toolApprovalRegistry.register(b.entry)
    toolApprovalRegistry.register(c.entry)

    expect(toolApprovalRegistry.abort('sA', 'stop-sA')).toBe(2)
    await expect(a.result).resolves.toEqual({ approved: false, reason: 'stop-sA' })
    await expect(b.result).resolves.toEqual({ approved: false, reason: 'stop-sA' })

    expect(toolApprovalRegistry.size()).toBe(1)
    toolApprovalRegistry.dispatch(c.approvalId, { approved: true })
    await expect(c.result).resolves.toMatchObject({ approved: true })
  })

  it('clear() denies every pending approval and returns the count', async () => {
    const a = makeEntry()
    const b = makeEntry()
    toolApprovalRegistry.register(a.entry)
    toolApprovalRegistry.register(b.entry)

    expect(toolApprovalRegistry.clear('shutdown')).toBe(2)
    await expect(a.result).resolves.toEqual({ approved: false, reason: 'shutdown' })
    await expect(b.result).resolves.toEqual({ approved: false, reason: 'shutdown' })
    expect(toolApprovalRegistry.size()).toBe(0)
  })

  it('notifies after a clear sweep so listeners can register a new approval', async () => {
    const first = makeEntry()
    const second = makeEntry()
    const replacement = makeEntry({ approvalId: second.approvalId })
    toolApprovalRegistry.register(first.entry)
    toolApprovalRegistry.register(second.entry)
    const aborted: string[] = []
    const subscription = toolApprovalRegistry.onAborted(({ approvalId }) => {
      aborted.push(approvalId)
      if (approvalId === first.approvalId) toolApprovalRegistry.register(replacement.entry)
    })

    try {
      expect(toolApprovalRegistry.clear()).toBe(2)
      expect(aborted).toEqual([first.approvalId, second.approvalId])
      expect(toolApprovalRegistry.dispatch(second.approvalId, { approved: true })).toBeDefined()
      await expect(replacement.result).resolves.toEqual({ approved: true })
    } finally {
      subscription.dispose()
    }
  })

  it('clear() is a no-op (returns 0) when nothing is pending', () => {
    expect(toolApprovalRegistry.clear()).toBe(0)
  })

  it('reevaluate() settles matching entries, emits onAutoResolved, and leaves un-reevaluable or still-pending entries untouched', async () => {
    const resolved: unknown[] = []
    const subscription = toolApprovalRegistry.onAutoResolved((entry) => resolved.push(entry))
    const autoAllow = makeEntry({
      sessionId: 's1',
      contextId: 'ctx-1',
      toolName: 'write',
      presentation: 'stream',
      reevaluate: async () => ({ approved: true, reevaluated: true })
    })
    const stillAsking = makeEntry({
      sessionId: 's1',
      contextId: 'ctx-1',
      toolName: 'bash',
      presentation: 'message',
      reevaluate: async () => undefined
    })
    const question = makeEntry({
      sessionId: 's1',
      contextId: 'ctx-1',
      toolName: 'AskUserQuestion',
      presentation: 'stream'
    })
    const otherContext = makeEntry({
      sessionId: 's1',
      contextId: 'ctx-2',
      toolName: 'write',
      reevaluate: async () => ({ approved: true, reevaluated: true })
    })

    try {
      toolApprovalRegistry.register(autoAllow.entry)
      toolApprovalRegistry.register(stillAsking.entry)
      toolApprovalRegistry.register(question.entry)
      toolApprovalRegistry.register(otherContext.entry)

      await expect(toolApprovalRegistry.reevaluate('s1', 'ctx-1')).resolves.toBe(1)
      await expect(autoAllow.result).resolves.toEqual({ approved: true, reevaluated: true })
      expect(resolved).toEqual([
        {
          approvalId: autoAllow.approvalId,
          sessionId: 's1',
          contextId: 'ctx-1',
          toolCallId: 'tc1',
          presentation: 'stream',
          decision: { approved: true, reevaluated: true }
        }
      ])
      expect(toolApprovalRegistry.peek(stillAsking.approvalId)).toBeDefined()
      expect(toolApprovalRegistry.peek(question.approvalId)).toBeDefined()
      expect(toolApprovalRegistry.peek(otherContext.approvalId)).toBeDefined()
    } finally {
      subscription.dispose()
    }
  })

  it('reevaluate() skips entries already settled while evaluation was in flight', async () => {
    const resolved: unknown[] = []
    const subscription = toolApprovalRegistry.onAutoResolved((entry) => resolved.push(entry))
    let finishEval!: (decision: DispatchDecision) => void
    const racing = makeEntry({
      sessionId: 's1',
      reevaluate: () =>
        new Promise<DispatchDecision | undefined>((res) => {
          finishEval = res
        })
    })

    try {
      toolApprovalRegistry.register(racing.entry)
      const pendingReeval = toolApprovalRegistry.reevaluate('s1')
      await vi.waitFor(() => expect(finishEval).toBeDefined())

      toolApprovalRegistry.dispatch(racing.approvalId, { approved: false, reasonSource: 'user', reason: 'no' })
      finishEval({ approved: true, reevaluated: true })

      await expect(pendingReeval).resolves.toBe(0)
      await expect(racing.result).resolves.toEqual({ approved: false, reasonSource: 'user', reason: 'no' })
      expect(resolved).toEqual([])
    } finally {
      subscription.dispose()
    }
  })

  it('lists pending approvals across sessions with requestedAt, providerMetadata, and presentation filtering', () => {
    const stream = makeEntry({
      sessionId: 's1',
      presentation: 'stream',
      requestedAt: 1_700_000_001_000,
      providerMetadata: { cherry: { toolName: 'bash' } }
    })
    const message = makeEntry({
      sessionId: 's2',
      presentation: 'message',
      requestedAt: 1_700_000_002_000
    })
    const application = makeEntry({
      sessionId: 's3',
      presentation: 'application'
    })

    const before = Date.now()
    toolApprovalRegistry.register(stream.entry)
    toolApprovalRegistry.register(message.entry)
    toolApprovalRegistry.register(application.entry)
    const after = Date.now()

    const all = toolApprovalRegistry.listPending()
    expect(all).toHaveLength(3)
    expect(all.find((item) => item.approvalId === stream.approvalId)).toEqual({
      approvalId: stream.approvalId,
      sessionId: 's1',
      toolCallId: 'tc1',
      toolName: 'bash',
      input: { cmd: 'ls' },
      presentation: 'stream',
      requestedAt: 1_700_000_001_000,
      providerMetadata: { cherry: { toolName: 'bash' } }
    })
    const appEntry = all.find((item) => item.approvalId === application.approvalId)!
    expect(appEntry.requestedAt).toBeGreaterThanOrEqual(before)
    expect(appEntry.requestedAt).toBeLessThanOrEqual(after)

    const remoteEligible = toolApprovalRegistry.listPending({ excludePresentations: ['application'] })
    expect(remoteEligible.map((item) => item.approvalId)).toEqual([stream.approvalId, message.approvalId])
  })
})
