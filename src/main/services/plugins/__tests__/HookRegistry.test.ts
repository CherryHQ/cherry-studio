import { describe, expect, it, vi } from 'vitest'

import {
  defineCollectorHook,
  defineObserverHook,
  defineTransformHook,
  definePolicyHook
} from '@cherrystudio/plugin-sdk/server'

import { HookRegistry } from '../HookRegistry'

describe('HookRegistry', () => {
  it('names a failing deny plugin and skips a failing pass plugin', async () => {
    const hooks = new HookRegistry(() => new AbortController().signal)
    const policy = definePolicyHook<string>('fixture.check')
    const fail = async () => {
      throw new Error('failed')
    }
    hooks.tap('fixture.optional', 1, policy, fail, 'pass')
    expect(await hooks.runPolicy(policy, 'input')).toBeUndefined()
    hooks.tap('fixture.required', 1, policy, fail)
    expect(await hooks.runPolicy(policy, 'input')).toEqual({
      action: 'deny',
      reason: expect.stringContaining('fixture.required')
    })
  })

  it('supports observe, transform, collect, and policy semantics independently per token', async () => {
    const hooks = new HookRegistry(() => new AbortController().signal)
    const onDone = defineObserverHook<{ id: string }>('fixture.done')
    const onBefore = defineTransformHook<{ path: string; count: number }, { path?: string }>('fixture.before')
    const onProvide = defineCollectorHook<{ id: string }, string>('fixture.provide')
    const onGate = definePolicyHook<{ op: string }>('fixture.gate')

    const observed: string[] = []
    const errors: string[] = []
    hooks.tap('fixture.alpha', 1, onDone, async (input) => {
      observed.push(`alpha:${input.id}`)
    })
    hooks.tap('fixture.beta', 1, onDone, async () => {
      throw new Error('observer-fail')
    })
    await hooks.runObserver(onDone, { id: '42' }, (id) => errors.push(id))
    expect(observed).toEqual(['alpha:42'])
    expect(errors).toEqual(['fixture.beta'])

    hooks.tap('fixture.alpha', 1, onBefore, async (input) => ({ path: `${input.path}/sub` }))
    hooks.tap('fixture.beta', 1, onBefore, async () => undefined)
    const transformed = await hooks.runTransform(onBefore, { path: '/workspace', count: 1 }, (cur, patch) => ({
      ...cur,
      ...patch
    }))
    expect(transformed).toEqual({ path: '/workspace/sub', count: 1 })
    hooks.tap('fixture.required', 1, onBefore, async () => {
      throw new Error('failed')
    })
    await expect(hooks.runTransform(onBefore, transformed, (cur) => cur)).rejects.toThrow('fixture.required')

    hooks.tap('fixture.alpha', 1, onProvide, async () => 'context:alpha')
    hooks.tap('fixture.beta', 1, onProvide, async () => null)
    const collected = await hooks.runCollector(onProvide, { id: '1' })
    expect(collected).toEqual(['context:alpha'])

    const secondPolicy = vi.fn(async () => ({ action: 'allow' as const }))
    hooks.tap('fixture.alpha', 1, onGate, async () => ({ action: 'deny' as const, reason: 'blocked' }))
    hooks.tap('fixture.beta', 1, onGate, secondPolicy)
    const decision = await hooks.runPolicy(onGate, { op: 'delete' })
    expect(decision).toEqual({ action: 'deny', reason: 'blocked' })
    expect(secondPolicy).not.toHaveBeenCalled()
  })

  it('drops an in-flight patch and skips the next tap when both are disposed during a transform', async () => {
    const hooks = new HookRegistry(() => new AbortController().signal)
    const token = defineTransformHook<string, string>('fixture.label')
    const pending = Promise.withResolvers<string>()
    const next = vi.fn(async () => 'obsolete')
    const first = hooks.tap('fixture.first', 1, token, () => pending.promise)
    const second = hooks.tap('fixture.second', 1, token, next)
    const result = hooks.runTransform(token, 'original', (_, patch) => patch)
    first.dispose()
    second.dispose()
    pending.resolve('obsolete')
    await expect(result).resolves.toBe('original')
    expect(next).not.toHaveBeenCalled()
  })

  it('reports only onTimeout when a timed-out collector handler rejects on abort', async () => {
    vi.useFakeTimers()
    try {
      const hooks = new HookRegistry(() => new AbortController().signal)
      const onProvide = defineCollectorHook<{ id: string }, string>('fixture.provide')
      const onError = vi.fn()
      const onTimeout = vi.fn()
      let syncAbortSignal: AbortSignal | undefined
      let asyncAbortSignal: AbortSignal | undefined

      hooks.tap('fixture.fast', 1, onProvide, async () => 'context:fast')
      hooks.tap('fixture.syncAbort', 1, onProvide, (_input, ctx) => {
        syncAbortSignal = ctx.signal
        return new Promise<string | null>((_resolve, reject) => {
          ctx.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
        })
      })
      hooks.tap('fixture.asyncAbort', 1, onProvide, (_input, ctx) => {
        asyncAbortSignal = ctx.signal
        return new Promise<string | null>((_resolve, reject) => {
          ctx.signal.addEventListener(
            'abort',
            () => {
              queueMicrotask(() => reject(new DOMException('Aborted', 'AbortError')))
            },
            { once: true }
          )
        })
      })
      hooks.tap('fixture.failing', 1, onProvide, async () => {
        throw new Error('plugin-boom')
      })

      const pending = hooks.runCollector(onProvide, { id: '1' }, onError, {
        timeoutMs: 100,
        onTimeout
      })
      await vi.advanceTimersByTimeAsync(100)
      const collected = await pending

      expect(collected).toEqual(['context:fast'])
      expect(syncAbortSignal?.aborted).toBe(true)
      expect(asyncAbortSignal?.aborted).toBe(true)
      expect(onTimeout.mock.calls.map(([id]) => id).toSorted()).toEqual(['fixture.asyncAbort', 'fixture.syncAbort'])
      expect(onError).toHaveBeenCalledTimes(1)
      expect(onError).toHaveBeenCalledWith('fixture.failing', expect.objectContaining({ message: 'plugin-boom' }))
    } finally {
      vi.useRealTimers()
    }
  })

  it('propagates a throwing onTimeout callback cleanly without hanging runCollector', async () => {
    vi.useFakeTimers()
    try {
      const hooks = new HookRegistry(() => new AbortController().signal)
      const onProvide = defineCollectorHook<{ id: string }, string>('fixture.provide')
      const onError = vi.fn()

      hooks.tap('fixture.slow', 1, onProvide, () => new Promise<string | null>(() => {}))

      const pending = hooks.runCollector(onProvide, { id: '1' }, onError, {
        timeoutMs: 100,
        onTimeout: () => {
          throw new Error('timeout-callback-boom')
        }
      })
      const assertion = expect(pending).rejects.toThrow('timeout-callback-boom')
      await vi.advanceTimersByTimeAsync(100)
      await assertion
      expect(onError).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
