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
  initialText?: string
  unit?: RevealUnit
  markdown?: boolean
}

export const DEFAULT_STREAM_SPEED = 110
const MARKDOWN_INTERVAL_MS = 25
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
  const queue = useSmoothStreamQueue({ ...options, onPendingChange: setPending })
  return { ...queue, pending }
}

export function useSmoothStreamQueue(
  options: UseSmoothStreamOptions & { onPendingChange?: (pending: boolean) => void }
) {
  const config = useRef(options)
  const state = useRef<ReturnType<typeof createQueue> | null>(null)
  if (!state.current) state.current = createQueue(options.initialText ?? '')

  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const schedule = useCallback((advance: (now: number) => void) => {
    if (!config.current.markdown) return streamFrameService.request(advance)
    if (timer.current !== undefined) return
    // Incoming tokens join the pending batch without postponing it.
    timer.current = setTimeout(
      () => {
        timer.current = undefined
        advance(performance.now())
      },
      state.current!.done ? 16 : MARKDOWN_INTERVAL_MS
    )
  }, [])

  const tick = useCallback(
    function advance(now: number) {
      const q = state.current!
      const { onUpdate } = config.current
      const elapsed = q.last ? now - q.last : 16
      const dt = Math.min(100, elapsed) / 1000
      q.last = now
      if (q.done) {
        // Keep the live rate. Limit the effect of a delayed frame while allowing large snapshots to catch up.
        q.rate = Math.max(q.rate, DEFAULT_STREAM_SPEED, q.backlog / CATCH_UP_SECONDS)
        const frameBudget = Math.max(TAIL_FRAME_GRAPHEMES, q.backlog / BURST_FRAMES)
        q.credit += Math.min(q.rate * dt, frameBudget)
      } else {
        const target = Math.max(DEFAULT_STREAM_SPEED * 0.4, q.backlog / 0.4)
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
      if (q.backlog) schedule(advance)
      else {
        config.current.onPendingChange?.(false)
        q.chunks = []
        q.head = 0
        q.last = 0
        q.credit = 0
      }
      if (end !== q.shown.length) {
        q.shown = q.source.slice(0, end)
        onUpdate(q.shown)
      }
    },
    [schedule]
  )

  const cancel = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = undefined
    streamFrameService.cancel(tick)
  }, [tick])

  const reset = useCallback(
    (text = '') => {
      cancel()
      config.current.onPendingChange?.(false)
      state.current = createQueue(text)
      config.current.onUpdate(text)
    },
    [cancel]
  )

  const update = useCallback(
    (source: string, done: boolean) => {
      let q = state.current!
      if (!source.startsWith(q.source)) {
        // A provider correction or final trim replaces obsolete pending text.
        if (!source.startsWith(q.shown)) return reset(source)
        cancel()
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
      if (!q.backlog && !q.rest) config.current.onPendingChange?.(false)
      if (q.backlog) {
        config.current.onPendingChange?.(true)
        schedule(tick)
      }
    },
    [cancel, reset, schedule, tick]
  )

  useLayoutEffect(() => {
    config.current = options
  })
  useLayoutEffect(() => {
    const q = state.current!
    if (options.streamDone !== undefined && q.done !== options.streamDone) update(q.source, options.streamDone)
    if (q.backlog) schedule(tick)
    return cancel
  }, [cancel, options.markdown, options.streamDone, schedule, tick, update])
  return { update, reset }
}
