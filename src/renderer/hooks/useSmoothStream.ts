import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import { streamFrameService } from '@renderer/services/StreamFrameService'
import {
  type Continuation,
  phraseBoundary,
  type RevealChunk,
  type RevealUnit,
  splitStream
} from '@renderer/utils/streamUnits'

interface UseSmoothStreamOptions {
  onUpdate: (text: string) => void
  streamDone?: boolean
  minDelay?: number
  initialText?: string
  unit?: RevealUnit
  speed?: number
  markdown?: boolean
}

export const DEFAULT_STREAM_SPEED = 110
const TAIL_FRAME_GRAPHEMES = 32
const BURST_FRAMES = 16
const CATCH_UP_SECONDS = 0.3

function createQueue(text: string) {
  return {
    source: text,
    shown: text,
    rest: '',
    fence: '',
    continuation: undefined as Continuation,
    chunks: [] as RevealChunk[],
    head: 0,
    backlog: 0,
    credit: 0,
    rate: 0,
    last: 0,
    done: false
  }
}

export function useSmoothStream(options: UseSmoothStreamOptions) {
  const [pending, setPending] = useState(false)
  const config = useRef(options)
  const state = useRef<ReturnType<typeof createQueue> | null>(null)
  if (!state.current) state.current = createQueue(options.initialText ?? '')

  const tick = useCallback(function advance(now: number) {
    const q = state.current!
    const { onUpdate, minDelay = 0, speed = DEFAULT_STREAM_SPEED } = config.current
    const elapsed = q.last ? now - q.last : 16
    if (!q.done && q.last && elapsed < minDelay) {
      streamFrameService.request(advance)
      return
    }
    const dt = Math.min(100, elapsed) / 1000
    q.last = now
    if (q.done) {
      // Keep the live rate. Limit the effect of a delayed frame while allowing large snapshots to catch up.
      q.rate = Math.max(q.rate, speed, q.backlog / CATCH_UP_SECONDS)
      const frameBudget = Math.max(TAIL_FRAME_GRAPHEMES, q.backlog / BURST_FRAMES)
      q.credit += Math.min(q.rate * dt, frameBudget)
    } else {
      const target = Math.max(speed * 0.4, q.backlog / 0.4)
      q.rate += (target - q.rate) * Math.min(1, dt * 5)
      q.credit += q.rate * dt
    }
    let end = q.shown.length
    while (q.head < q.chunks.length) {
      const next = q.chunks[q.head]
      if (next.size > q.credit) break
      end += next.text.length
      q.credit = Math.max(0, q.credit - next.size)
      q.backlog -= next.size
      q.head++
    }
    if (q.head > 512) {
      q.chunks = q.chunks.slice(q.head)
      q.head = 0
    }
    if (q.backlog) streamFrameService.request(advance)
    else {
      setPending(false)
      q.chunks = []
      q.head = 0
      q.last = 0
      q.credit = 0
    }
    if (end !== q.shown.length) {
      q.shown = q.source.slice(0, end)
      onUpdate(q.shown)
    }
  }, [])

  const reset = useCallback(
    (text = '') => {
      streamFrameService.cancel(tick)
      setPending(false)
      state.current = createQueue(text)
      config.current.onUpdate(text)
    },
    [tick]
  )

  const update = useCallback(
    (source: string, done: boolean) => {
      let q = state.current!
      if (!source.startsWith(q.source)) {
        // A provider correction or final trim replaces obsolete pending text.
        if (!source.startsWith(q.shown)) return reset(source)
        q = state.current = createQueue(q.shown)
      }
      const { unit = 'letter', markdown } = config.current
      const delta = source.slice(q.source.length)
      // An unfinished phrase needs no segmentation until a boundary or technical token can appear.
      if (
        !done &&
        unit === 'phrase' &&
        !q.fence &&
        !q.continuation &&
        !phraseBoundary.test(delta) &&
        !delta.includes('`') &&
        !/[.,:]$/.test(q.rest)
      ) {
        q.done = false
        q.rest += delta
        q.source = source
        return
      }
      const { chunks, rest, fence, continuation } = splitStream(
        q.rest + delta,
        unit,
        done,
        q.fence,
        markdown,
        q.continuation
      )
      q.continuation = continuation
      q.source = source
      q.rest = rest
      q.fence = fence
      for (const chunk of chunks) {
        q.chunks.push(chunk)
        q.backlog += chunk.size
      }
      q.done = done
      if (!q.backlog && !q.rest) setPending(false)
      if (q.backlog) {
        setPending(true)
        streamFrameService.request(tick)
      }
    },
    [reset, tick]
  )

  const addChunk = useCallback((delta: string) => update(state.current!.source + delta, false), [update])
  useLayoutEffect(() => {
    config.current = options
  })
  useLayoutEffect(() => {
    const q = state.current!
    if (options.streamDone !== undefined && q.done !== options.streamDone) update(q.source, options.streamDone)
    if (q.backlog) streamFrameService.request(tick)
    return () => streamFrameService.cancel(tick)
  }, [options.streamDone, tick, update])
  return { addChunk, update, reset, pending }
}
