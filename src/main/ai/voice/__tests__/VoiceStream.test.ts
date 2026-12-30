import { mockMainLoggerService } from '@test-mocks/MainLoggerService'
import { describe, expect, it, vi } from 'vitest'

import type { SpeechStreamEvent } from '@shared/ai/voice'

import { VoiceStream } from '../VoiceStream'

const identity = { sessionId: 'session', requestId: 'request', attemptId: 1 }
const format = { sampleRate: 8000, channels: 1 }

describe('PCM playback credits', () => {
  it.each([
    ['attachment', 15_000, false],
    ['producer', 120_000, true],
    ['retention', 900_000, true]
  ] as const)('identifies the %s deadline without exposing PCM', async (stage, timeoutMs, attached) => {
    vi.useFakeTimers()
    mockMainLoggerService.warn.mockClear()
    const stream = new VoiceStream(
      identity,
      format,
      new AbortController().signal,
      () => {},
      () => {}
    )
    if (attached) stream.attach()
    let relay: Promise<void> | undefined
    try {
      if (stage !== 'retention') {
        relay = stream.relay(
          { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) },
          Promise.resolve()
        )
      }
      const failure = relay && expect(relay).rejects.toMatchObject({ reason: 'timeout' })
      await vi.advanceTimersByTimeAsync(timeoutMs)
      await failure
      expect(mockMainLoggerService.warn.mock.calls).toEqual([
        ['Voice stream timed out', { ...identity, stage, timeoutMs, attached, sentFrames: 0, consumedFrames: 0 }]
      ])
    } finally {
      stream.close()
      vi.useRealTimers()
    }
  })

  it('does not pull before attachment and bounds queued PCM until actual consumption', async () => {
    const events: SpeechStreamEvent[] = []
    const stream = new VoiceStream(
      identity,
      format,
      new AbortController().signal,
      (event) => events.push(event),
      () => {}
    )
    let pulled = 0
    const relay = stream.relay(
      (async function* () {
        for (let startFrame = 0; startFrame < 16000; startFrame += 4000) {
          pulled++
          yield { startFrame, samples: new Float32Array(4000).fill(0.25) }
        }
      })(),
      Promise.resolve()
    )
    try {
      await Promise.resolve()
      expect(pulled).toBe(0)
      stream.attach()
      await vi.waitFor(() => expect(events).toHaveLength(2))
      expect(pulled).toBe(2)
      expect(stream.drained).toBe(false)
      expect(() => stream.acknowledge(8001)).toThrow()
      stream.acknowledge(4000)
      await vi.waitFor(() => expect(events).toHaveLength(3))
      stream.acknowledge(4000)
      await Promise.resolve()
      expect(pulled).toBe(3)
      stream.acknowledge(12000)
      await relay
      expect(events.at(-1)).toMatchObject({ type: 'end', frames: 16000 })
      expect(stream.drained).toBe(false)
      stream.acknowledge(16000)
      expect(stream.drained).toBe(true)
    } finally {
      stream.close()
    }
  })

  it.each(['gap', 'partial', 'nonfinite', 'oversized'] as const)(
    'rejects %s PCM instead of acknowledging corrupted audio',
    async (fault) => {
      const samples = new Float32Array(fault === 'oversized' ? 8192 : 3).fill(fault === 'nonfinite' ? NaN : 0.2)
      const stream = new VoiceStream(
        identity,
        { ...format, channels: fault === 'partial' ? 2 : 1 },
        new AbortController().signal,
        () => {},
        () => {}
      )
      stream.attach()
      try {
        await expect(
          stream.relay(
            (async function* () {
              yield { startFrame: fault === 'gap' ? 1 : 0, samples }
            })(),
            Promise.resolve()
          )
        ).rejects.toMatchObject({ reason: 'invalid_audio' })
      } finally {
        stream.close()
      }
    }
  )

  it('unblocks cancellation while waiting for attachment or playback credit', async () => {
    for (const attached of [false, true]) {
      const stream = new VoiceStream(
        identity,
        format,
        new AbortController().signal,
        () => {},
        () => {}
      )
      if (attached) stream.attach()
      const relay = stream.relay(
        (async function* () {
          for (let startFrame = 0; startFrame < 12000; startFrame += 4000)
            yield { startFrame, samples: new Float32Array(4000) }
        })(),
        Promise.resolve()
      )
      const failure = expect(relay).rejects.toMatchObject({ reason: 'aborted' })
      await new Promise((resolve) => setTimeout(resolve, 0))
      stream.close()
      await failure
    }
  })

  it('closes the producer iterator on invalid audio, abort, and timeout without calling return after normal completion', async () => {
    let invalidClosed = false
    const invalidStream = new VoiceStream(
      identity,
      format,
      new AbortController().signal,
      () => {},
      () => {}
    )
    invalidStream.attach()
    try {
      await expect(
        invalidStream.relay(
          (async function* () {
            try {
              yield { startFrame: 99, samples: new Float32Array(4).fill(0.2) }
              yield { startFrame: 103, samples: new Float32Array(4).fill(0.2) }
            } finally {
              invalidClosed = true
            }
          })(),
          Promise.resolve()
        )
      ).rejects.toMatchObject({ reason: 'invalid_audio' })
      await Promise.resolve()
      expect(invalidClosed).toBe(true)
    } finally {
      invalidStream.close()
    }

    let abortedClosed = false
    const abortStream = new VoiceStream(
      identity,
      format,
      new AbortController().signal,
      () => {},
      () => {}
    )
    abortStream.attach()
    const abortRelay = abortStream.relay(
      (async function* () {
        try {
          for (let startFrame = 0; startFrame < 12000; startFrame += 4000)
            yield { startFrame, samples: new Float32Array(4000) }
        } finally {
          abortedClosed = true
        }
      })(),
      Promise.resolve()
    )
    const abortFailure = expect(abortRelay).rejects.toMatchObject({ reason: 'aborted' })
    await new Promise((resolve) => setTimeout(resolve, 0))
    abortStream.close()
    await abortFailure
    await Promise.resolve()
    expect(abortedClosed).toBe(true)

    const returnAfterDone = vi.fn(async () => ({ done: true as const, value: undefined }))
    let sent = false
    const normalStream = new VoiceStream(
      identity,
      format,
      new AbortController().signal,
      () => {},
      () => {}
    )
    normalStream.attach()
    try {
      await normalStream.relay(
        {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              if (sent) return { done: true as const, value: undefined }
              sent = true
              return { done: false as const, value: { startFrame: 0, samples: new Float32Array(4).fill(0.2) } }
            },
            return: returnAfterDone
          })
        },
        Promise.resolve()
      )
      expect(returnAfterDone).not.toHaveBeenCalled()
    } finally {
      normalStream.close()
    }
  })

  it.each(['abort', 'timeout'] as const)(
    'absorbs late rejections from losing next() and completed promises after %s',
    async (mode) => {
      if (mode === 'timeout') vi.useFakeTimers()
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown) => {
        unhandled.push(reason)
      }
      process.on('unhandledRejection', onUnhandled)
      const stream = new VoiceStream(
        identity,
        format,
        new AbortController().signal,
        () => {},
        () => {}
      )
      try {
        const pendingNext = Promise.withResolvers<IteratorResult<{ startFrame: number; samples: Float32Array }>>()
        const completed = Promise.withResolvers<void>()
        const nextSpy = vi.fn(() => pendingNext.promise)
        const returnSpy = vi.fn(async () => ({ done: true as const, value: undefined }))
        stream.attach()
        const relay = stream.relay(
          { [Symbol.asyncIterator]: () => ({ next: nextSpy, return: returnSpy }) },
          completed.promise
        )
        const failure = expect(relay).rejects.toMatchObject({ reason: mode === 'abort' ? 'aborted' : 'timeout' })
        while (nextSpy.mock.calls.length === 0) await Promise.resolve()
        if (mode === 'abort') stream.close()
        else await vi.advanceTimersByTimeAsync(120_000)
        await failure
        expect(returnSpy).toHaveBeenCalledTimes(1)

        pendingNext.reject(new Error(`late producer ${mode}`))
        completed.reject(new Error(`late completed ${mode}`))
        if (mode === 'timeout') await vi.advanceTimersByTimeAsync(10)
        else await new Promise((resolve) => setTimeout(resolve, 10))
        expect(unhandled).toEqual([])
      } finally {
        stream.close()
        if (mode === 'timeout') vi.useRealTimers()
        process.off('unhandledRejection', onUnhandled)
      }
    }
  )

  it.each(['unattached-abort', 'attached-abort', 'pre-aborted'] as const)(
    'clears attachment and retention timers without firing onExpired when external signal aborts (%s)',
    async (mode) => {
      vi.useFakeTimers()
      mockMainLoggerService.warn.mockClear()
      const onExpired = vi.fn()
      const controller = new AbortController()
      if (mode === 'pre-aborted') controller.abort(new Error('already aborted'))
      const stream = new VoiceStream(identity, format, controller.signal, () => {}, onExpired)
      try {
        if (mode === 'attached-abort') stream.attach()
        if (mode !== 'pre-aborted') controller.abort(new Error('cancelled'))
        await vi.advanceTimersByTimeAsync(900_000)
        expect(onExpired).not.toHaveBeenCalled()
        expect(mockMainLoggerService.warn).not.toHaveBeenCalled()
      } finally {
        stream.close()
        vi.useRealTimers()
      }
    }
  )
})
