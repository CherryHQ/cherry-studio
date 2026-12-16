import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { graphemes } from '@renderer/utils/streamUnits'

import { useSmoothStream } from '../useSmoothStream'

/**
 * The hook reads its clock from `performance.now()` (single clock for both
 * arrival timestamps and frame `dt`). Tests drive `clock` manually and run
 * queued rAF callbacks. `cancelAnimationFrame` actually removes a pending
 * frame (a no-op cancel would let stale loop closures run alongside new ones,
 * e.g. across a `streamDone` rerender).
 */
let clock = 0
let rafCallbacks = new Map<number, FrameRequestCallback>()
let rafId = 0

/** Advance the clock by `ms` and run one generation of queued frames. */
function tick(ms = 16, frames = 1): void {
  for (let f = 0; f < frames; f++) {
    clock += ms
    const batch = rafCallbacks
    rafCallbacks = new Map()
    for (const cb of batch.values()) cb(0)
  }
}

const lastText = (fn: ReturnType<typeof vi.fn<(...args: any[]) => any>>): string =>
  (fn.mock.calls.at(-1)?.[0] as string) ?? ''

/** Mirrors the hook's internal MAX_BACKLOG (not exported). */
const MAX_BACKLOG = 400

beforeEach(() => {
  clock = 0
  rafCallbacks = new Map()
  rafId = 0
  vi.stubGlobal('performance', { now: () => clock })
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    rafId += 1
    rafCallbacks.set(rafId, cb)
    return rafId
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafCallbacks.delete(id)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('useSmoothStream', () => {
  it('shares a frame across simultaneous answers and cancels it after both unmount', () => {
    const first = renderHook(() => useSmoothStream({ onUpdate: vi.fn() }))
    const second = renderHook(() => useSmoothStream({ onUpdate: vi.fn() }))
    act(() => {
      first.result.current.addChunk('A'.repeat(500))
      second.result.current.addChunk('B'.repeat(200))
    })
    expect(rafCallbacks.size).toBe(1)
    act(() => tick())
    first.unmount()
    expect(rafCallbacks.size).toBe(1)
    second.unmount()
    expect(rafCallbacks.size).toBe(0)
  })

  it('reveals progressively and eventually shows the full text', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, streamDone: false, minDelay: 0 }))

    act(() => result.current.addChunk('abcdefghij'))
    act(() => tick(16, 60))

    expect(onUpdate).toHaveBeenLastCalledWith('abcdefghij')
  })

  it('does not schedule frames before input or replace an existing idle result', () => {
    const onUpdate = vi.fn()
    const { rerender } = renderHook(({ done }) => useSmoothStream({ onUpdate, streamDone: done }), {
      initialProps: { done: true }
    })

    expect(rafCallbacks.size).toBe(0)
    act(() => tick(16, 60))
    expect(onUpdate).not.toHaveBeenCalled()

    rerender({ done: false })
    expect(rafCallbacks.size).toBe(0)
  })

  it('stops scheduling frames after draining the queue and resumes for the next chunk', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, streamDone: false, minDelay: 0 }))

    act(() => result.current.addChunk('abc'))
    act(() => tick(16, 80)) // generous: this asserts liveness, not speed
    expect(lastText(onUpdate)).toBe('abc')
    expect(rafCallbacks.size).toBe(0)

    act(() => tick(16, 5)) // backend gap, queue empty, still streaming
    act(() => result.current.addChunk('def'))
    act(() => tick(16, 80))

    expect(onUpdate).toHaveBeenLastCalledWith('abcdef')
  })

  it('stops and shows final text once streamDone with an empty queue', () => {
    const onUpdate = vi.fn()
    const { result, rerender } = renderHook(
      ({ done }: { done: boolean }) => useSmoothStream({ onUpdate, streamDone: done, minDelay: 0 }),
      { initialProps: { done: false } }
    )

    act(() => result.current.addChunk('hi'))
    act(() => tick(16, 80))
    expect(lastText(onUpdate)).toBe('hi')

    rerender({ done: true })
    act(() => tick(16))
    const callsAfterDone = onUpdate.mock.calls.length
    act(() => tick(16, 5))
    expect(onUpdate.mock.calls.length).toBe(callsAfterDone)
    expect(onUpdate).toHaveBeenLastCalledWith('hi')
  })

  it('drains the final burst progressively within 300 ms', () => {
    const onUpdate = vi.fn()
    const { result, rerender } = renderHook(({ done }) => useSmoothStream({ onUpdate, streamDone: done }), {
      initialProps: { done: false }
    })
    act(() => result.current.addChunk('a'.repeat(1000)))
    rerender({ done: true })
    act(() => tick())
    expect(lastText(onUpdate).length).toBeLessThan(1000)
    act(() => tick(16, 18))
    expect(lastText(onUpdate)).toBe('a'.repeat(1000))
    expect(rafCallbacks.size).toBe(0)
  })

  describe('held word streams', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    })

    afterEach(() => {
      vi.useRealTimers()
    })

    function wordStream() {
      const onUpdate = vi.fn()
      return { onUpdate, ...renderHook(() => useSmoothStream({ onUpdate, unit: 'word', markdown: true })) }
    }

    it('reveals a held first word despite repeated updates and preserves its suffix on completion', () => {
      const { result, onUpdate } = wordStream()
      act(() => {
        result.current.update('HELD_RESPONSE', false)
        vi.advanceTimersByTime(200)
        result.current.update('HELD_RESPONSE', false)
        vi.advanceTimersByTime(49)
      })
      expect(rafCallbacks.size).toBe(0)
      expect(onUpdate).not.toHaveBeenCalled()
      act(() => {
        vi.advanceTimersByTime(1)
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('HELD_RESPONSE')
      act(() => {
        result.current.addChunk('S and ')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('HELD_RESPONSES and ')
      act(() => {
        result.current.update('HELD_RESPONSES and more', true)
        tick(16, 20)
      })
      expect(lastText(onUpdate)).toBe('HELD_RESPONSES and more')
    })

    it('reveals the held tail after earlier words finish playing', () => {
      const { result, onUpdate } = wordStream()
      act(() => {
        result.current.addChunk('S5 held response')
        vi.advanceTimersByTime(500)
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('S5 held ')
      act(() => {
        vi.advanceTimersByTime(250)
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('S5 held response')
    })

    it('restarts the wait on new input and keeps rapid continuations together', () => {
      const { result, onUpdate } = wordStream()
      act(() => {
        result.current.addChunk('hel')
        vi.advanceTimersByTime(200)
        result.current.addChunk('lo')
        vi.advanceTimersByTime(100)
        tick(16, 60)
      })
      expect(onUpdate).not.toHaveBeenCalled()
      act(() => {
        result.current.addChunk(' 你好')
        tick(16, 60)
        vi.advanceTimersByTime(100)
        result.current.addChunk('。')
        tick(16, 60)
      })
      expect(onUpdate).not.toHaveBeenCalledWith('hello 你好')
      expect(lastText(onUpdate)).toBe('hello 你好。')
      expect(vi.getTimerCount()).toBe(0)
    })

    it('cancels held words on reset and unmount', () => {
      const { result, onUpdate, unmount } = wordStream()
      act(() => {
        result.current.addChunk('obsolete')
        result.current.reset()
      })
      expect(vi.getTimerCount()).toBe(0)
      act(() => result.current.addChunk('another'))
      unmount()
      act(() => {
        vi.advanceTimersByTime(500)
        tick(16, 60)
      })
      expect(onUpdate.mock.calls).toEqual([['']])
      expect(rafCallbacks.size).toBe(0)
    })

    function afterStalledWord() {
      const stream = wordStream()
      act(() => {
        stream.result.current.addChunk('A')
        vi.advanceTimersByTime(250)
        tick(16, 60)
      })
      expect(lastText(stream.onUpdate)).toBe('A')
      return stream
    }

    it('plays complete words after a mid-line pipe without waiting for another stall', () => {
      const { result, onUpdate } = afterStalledWord()
      act(() => {
        result.current.addChunk('|B means either option ')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('A|B means either option ')
      act(() => {
        result.current.addChunk('or C ')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('A|B means either option or C ')
    })

    it('flushes a stalled mid-line pipe without a word boundary', () => {
      const { result, onUpdate } = afterStalledWord()
      act(() => {
        result.current.addChunk('|B')
        vi.advanceTimersByTime(250)
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('A|B')
    })

    it('holds only the table on the next line after a mid-line pipe', () => {
      const { result, onUpdate } = afterStalledWord()
      act(() => {
        result.current.addChunk('|B\n| City | Name')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('A|B\n')
      act(() => {
        vi.advanceTimersByTime(250)
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('A|B\n')
      act(() => {
        result.current.addChunk(' |\n')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('A|B\n| City | Name |\n')
    })

    it('keeps word playback after mid-line triple backticks', () => {
      const { result, onUpdate } = afterStalledWord()
      act(() => {
        result.current.addChunk('```inline``` next\nplain word ')
        result.current.addChunk('more')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('A```inline``` next\nplain word ')
    })

    it('resumes word playback when closing fence indentation arrives separately', () => {
      const { result, onUpdate } = wordStream()
      act(() => {
        result.current.addChunk('```ts\ncode\n')
        result.current.addChunk('  ')
        result.current.addChunk('```\nNext sentence ')
        result.current.addChunk('more')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('```ts\ncode\n  ```\nNext sentence ')
    })

    it('preserves a Markdown fence split across a pause', () => {
      const { result, onUpdate } = wordStream()
      act(() => {
        result.current.addChunk('``')
        vi.advanceTimersByTime(500)
        tick(16, 60)
      })
      expect(onUpdate).not.toHaveBeenCalled()
      act(() => {
        result.current.addChunk('`ts\ncode\nnext')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('```ts\ncode\nnext')
    })

    it('resumes word playback after a pause midway through an empty block’s closing fence', () => {
      const { result, onUpdate } = wordStream()
      act(() => result.current.addChunk('~~~txt\n~~'))
      expect.soft(vi.getTimerCount()).toBe(0)
      act(() => {
        vi.advanceTimersByTime(500)
        tick(16, 60)
      })
      expect.soft(onUpdate).not.toHaveBeenCalled()
      act(() => {
        result.current.addChunk('~\nNext sentence ')
        result.current.addChunk('more')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('~~~txt\n~~~\nNext sentence ')
    })

    it('waits for the opening fence and first code line to finish across pauses', () => {
      const { result, onUpdate } = wordStream()
      for (const chunk of ['```ts', '\nconst x = 3.14']) {
        act(() => {
          result.current.addChunk(chunk)
          vi.advanceTimersByTime(500)
          tick(16, 60)
        })
        expect.soft(onUpdate).not.toHaveBeenCalled()
      }
      act(() => {
        result.current.addChunk('\nnext')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('```ts\nconst x = 3.14\nnext')
    })

    it('keeps code playback when a possible closing fence gains a nonblank suffix', () => {
      const { result, onUpdate } = wordStream()
      act(() => {
        result.current.addChunk('```ts\ncode\n')
        tick(16, 60)
        result.current.addChunk('``` ')
        vi.advanceTimersByTime(500)
        tick(16, 60)
      })
      expect.soft(lastText(onUpdate)).toBe('```ts\ncode\n')
      act(() => {
        result.current.addChunk('not closer\nnext')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('```ts\ncode\n``` not closer\nnext')
    })

    it('holds a partial table header across a pause until the newline', () => {
      const { result, onUpdate } = wordStream()
      act(() => {
        result.current.addChunk('| City | Name')
        vi.advanceTimersByTime(500)
        tick(16, 60)
      })
      expect(onUpdate).not.toHaveBeenCalled()
      act(() => {
        result.current.addChunk(' |\n')
        tick(16, 60)
      })
      expect(lastText(onUpdate)).toBe('| City | Name |\n')
    })
  })

  it('waits for a phrase boundary and releases the final unpunctuated phrase', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, unit: 'phrase' }))
    act(() => result.current.update('Part of', false))
    act(() => tick(16, 90))
    expect(onUpdate).not.toHaveBeenCalled()
    expect(rafCallbacks.size).toBe(0)
    act(() => result.current.update('Part of it, then', false))
    act(() => tick(16, 90))
    expect(lastText(onUpdate).trim()).toBe('Part of it,')
    act(() => result.current.update('Part of it, then', true))
    act(() => tick(16, 19))
    expect(lastText(onUpdate)).toBe('Part of it, then')
  })

  it('defers segmentation of an unfinished phrase across small arrivals', () => {
    const segments = vi.spyOn(graphemes, 'segment')
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, unit: 'phrase' }))
    const phrase = 'word '.repeat(700)
    act(() => {
      for (let i = 0; i < 700; i++) result.current.addChunk('word ')
    })
    expect(onUpdate).not.toHaveBeenCalled()
    const work = segments.mock.calls.reduce((sum, [text]) => sum + text.length, 0)
    segments.mockRestore()
    expect(work).toBeLessThanOrEqual(phrase.length * 2)
    act(() => result.current.update(phrase + 'end!', true))
    act(() => tick(16, 20))
    expect(lastText(onUpdate)).toBe(phrase + 'end!')
  })

  it('reset clears the queue and does not resurrect old text', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, streamDone: false, minDelay: 0 }))

    act(() => result.current.addChunk('hello world'))
    act(() => tick(16))
    act(() => result.current.reset('X'))
    expect(lastText(onUpdate)).toBe('X')
    expect(rafCallbacks.size).toBe(0)

    act(() => tick(16, 5))
    expect(lastText(onUpdate)).toBe('X')
  })

  it.each([0, 3000])('paces the first burst after a %i ms wait', (delay) => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, streamDone: false }))
    act(() => tick(delay))
    act(() => result.current.addChunk('a'.repeat(200)))
    act(() => tick(16, 11))
    expect(lastText(onUpdate).length).toBeGreaterThan(0)
    expect(lastText(onUpdate).length).toBeLessThan(90)
  })

  it('uses a fresh startup delay after resetting an internally controlled stream', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, minDelay: 0 }))

    act(() => tick(3000))
    act(() => result.current.reset())
    expect(rafCallbacks.size).toBe(0)
    act(() => tick(3000))
    act(() => result.current.update('a'.repeat(200), false))
    act(() => tick(16, 11))

    expect(lastText(onUpdate).length).toBeGreaterThan(0)
    expect(lastText(onUpdate).length).toBeLessThan(90)
  })

  // Bursty but high average rate (dense token then inter-chunk gap): the
  // jitter cushion must keep the queue from draining to empty during the
  // gap, so there is no micro-stutter. Backlog stays regulated near target
  // (not drifting to 0, not growing unbounded), and everything completes.
  it('keeps a cushion so a bursty-high-average stream never underruns', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, streamDone: false, minDelay: 0 }))

    const BURST = 20
    const FRAMES_PER_CYCLE = 8 // 128ms gap between bursts → ~156 graphemes/s
    let received = 0
    let minBacklogAfterWarmup = Infinity
    let maxBacklogAfterWarmup = 0

    for (let cycle = 0; cycle < 40; cycle++) {
      act(() => result.current.addChunk('a'.repeat(BURST)))
      received += BURST
      for (let f = 0; f < FRAMES_PER_CYCLE; f++) act(() => tick(16))

      const shown = lastText(onUpdate).length
      expect(shown).toBeLessThanOrEqual(received) // never show unreceived text
      if (cycle >= 20) {
        const backlog = received - shown // low point: just before next burst
        minBacklogAfterWarmup = Math.min(minBacklogAfterWarmup, backlog)
        maxBacklogAfterWarmup = Math.max(maxBacklogAfterWarmup, backlog)
      }
    }

    // Cushion held: queue never emptied between bursts.
    expect(minBacklogAfterWarmup).toBeGreaterThan(0)
    // Regulated near target, not drifting up toward the MAX_BACKLOG ceiling.
    expect(maxBacklogAfterWarmup).toBeLessThan(MAX_BACKLOG)

    // Stops feeding: the restoring term drains the cushion and completes.
    act(() => tick(16, 300))
    expect(lastText(onUpdate)).toBe('a'.repeat(received))
  })

  // P1 regression: reset() cancels the in-flight rAF; when streamDone does
  // not change value nothing used to reschedule it, so a post-reset addChunk
  // was stranded (frozen until stream end). The loop must revive.
  it('keeps playing after reset() followed by addChunk', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, streamDone: false, minDelay: 0 }))

    act(() => result.current.addChunk('first'))
    act(() => tick(16, 40))
    act(() => result.current.reset(''))
    expect(lastText(onUpdate)).toBe('')

    act(() => result.current.addChunk('hello'))
    act(() => tick(16, 200))
    expect(onUpdate).toHaveBeenLastCalledWith('hello')
  })

  // P3 regression: dt was clamped to MAX_FRAME_DT_MS *before* the minDelay
  // throttle, so any minDelay > 100 made `dt < minDelay` always true and
  // nothing ever played. Throttling on unclamped elapsed fixes it.
  it('still outputs when minDelay exceeds MAX_FRAME_DT_MS', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, streamDone: false, minDelay: 200 }))

    act(() => result.current.addChunk('abcde'))
    act(() => tick(250, 40)) // 250ms/frame ≥ minDelay → frames proceed
    expect(onUpdate).toHaveBeenLastCalledWith('abcde')
  })

  // P2 regression: MIN_STEP used to force ≥1 grapheme/frame (~60/s at 60fps),
  // dumping a slow stream then stalling. Fractional credit plays sub-1/frame.
  it('does not dump a slow stream at the MIN_STEP floor', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, streamDone: false, minDelay: 0 }))

    act(() => result.current.addChunk('abc'))
    act(() => tick(16, 10))
    // Old behaviour: 1/frame → 'abc' fully shown within 3 frames. New: the
    // sustained rate is low, so it is still mid-reveal after 10 frames.
    const partial = lastText(onUpdate).length
    expect(partial).toBeGreaterThan(0)
    expect(partial).toBeLessThan(3)

    act(() => tick(16, 400)) // liveness: still completes eventually
    expect(lastText(onUpdate)).toBe('abc')
  })

  // P4 regression: update() assumed monotonic prefix extension, but callers
  // trim on completion (TranslateService). The final displayed text must
  // equal the resolved/saved value, not keep the untrimmed whitespace.
  it('reconciles a trimmed completion so UI matches the resolved text', () => {
    const onUpdate = vi.fn()
    const { result } = renderHook(() => useSmoothStream({ onUpdate, minDelay: 0 }))

    act(() => result.current.update('hello   ', false))
    act(() => tick(16, 60))
    act(() => result.current.update('hello', true)) // trimmed on done
    act(() => tick(16, 60))

    expect(lastText(onUpdate)).toBe('hello')
  })
})
