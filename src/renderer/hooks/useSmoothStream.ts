import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import { streamFrameService } from '@renderer/services/StreamFrameService'
import {
  type Continuation,
  type RevealChunk,
  type RevealUnit,
  splitStream,
  streamFenceMarker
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
const DRAIN_MS = 300
const WORD_STALL_FLUSH_MS = 250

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
    deadline: 0,
    done: false
  }
}

function enqueue(q: ReturnType<typeof createQueue>, split: ReturnType<typeof splitStream>) {
  q.continuation = split.continuation
  q.rest = split.rest
  q.fence = split.fence
  for (const chunk of split.chunks) {
    q.chunks.push(chunk)
    q.backlog += chunk.size
  }
}

// Keep splitStream's Markdown boundaries intact. Inside a fence only possible delimiters are held.
function hasIncompleteMarkdown(rest: string, fence: string) {
  if (fence) return true
  const newline = rest.indexOf('\n')
  const line = newline < 0 ? rest : rest.slice(0, newline + 1)
  if (newline < 0 && /^ {0,3}(`{1,2}|~{1,2})$/.test(line)) return true
  if (streamFenceMarker(line, fence)) return newline < 0 || rest.indexOf('\n', newline + 1) < 0
  return newline < 0 && /^\s*\|/.test(line)
}

function canStallFlush(q: ReturnType<typeof createQueue>, { unit, markdown }: UseSmoothStreamOptions) {
  if (unit !== 'word' || q.done || q.backlog || !q.rest) return false
  return !markdown || !hasIncompleteMarkdown(q.rest, q.fence)
}

export function useSmoothStream(options: UseSmoothStreamOptions) {
  const [pending, setPending] = useState(false)
  const config = useRef(options)
  const state = useRef<ReturnType<typeof createQueue> | null>(null)
  if (!state.current) state.current = createQueue(options.initialText ?? '')

  const stallTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const clearStallTimer = useCallback(() => {
    if (stallTimer.current === undefined) return
    clearTimeout(stallTimer.current)
    stallTimer.current = undefined
  }, [])

  const scheduleStallFlush = useCallback((advance: (now: number) => void) => {
    const q = state.current!
    if (stallTimer.current !== undefined || !canStallFlush(q, config.current)) return
    stallTimer.current = setTimeout(function flushStalled() {
      stallTimer.current = undefined
      if (!canStallFlush(q, config.current)) return
      enqueue(q, splitStream(q.rest, 'word', true, q.fence, config.current.markdown, q.continuation))
      setPending(true)
      streamFrameService.request(advance)
    }, WORD_STALL_FLUSH_MS)
  }, [])

  const tick = useCallback(
    function advance(now: number) {
      const q = state.current!
      const { onUpdate, minDelay = 0, speed = DEFAULT_STREAM_SPEED } = config.current
      const elapsed = q.last ? now - q.last : 16
      if (!q.done && q.last && elapsed < minDelay) {
        streamFrameService.request(advance)
        return
      }
      const dt = Math.min(100, elapsed) / 1000
      q.last = now
      const target = Math.max(speed * 0.4, q.backlog / 0.4)
      q.rate += (target - q.rate) * Math.min(1, dt * 5)
      if (q.done) {
        const remaining = q.deadline - now
        q.credit =
          remaining <= 16
            ? q.backlog
            : q.credit + Math.max(q.rate * dt, ((q.backlog - q.credit) * elapsed) / (remaining + elapsed))
      } else q.credit += q.rate * dt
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
        scheduleStallFlush(advance)
      }
      if (end !== q.shown.length) {
        q.shown = q.source.slice(0, end)
        onUpdate(q.shown)
      }
    },
    [scheduleStallFlush]
  )

  const reset = useCallback(
    (text = '') => {
      clearStallTimer()
      streamFrameService.cancel(tick)
      setPending(false)
      state.current = createQueue(text)
      config.current.onUpdate(text)
    },
    [clearStallTimer, tick]
  )

  const update = useCallback(
    (source: string, done: boolean) => {
      let q = state.current!
      if (done || source !== q.source) clearStallTimer()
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
        !/[,.;:!?，。；：！？、\n`]/u.test(delta) &&
        !/[.,:]$/.test(q.rest)
      ) {
        q.done = false
        q.rest += delta
        q.source = source
        return
      }
      enqueue(q, splitStream(q.rest + delta, unit, done, q.fence, markdown, q.continuation))
      q.source = source
      if (done && !q.done) q.deadline = performance.now() + DRAIN_MS
      q.done = done
      if (!q.backlog && !q.rest) setPending(false)
      if (q.backlog) {
        clearStallTimer()
        setPending(true)
        streamFrameService.request(tick)
      } else scheduleStallFlush(tick)
    },
    [clearStallTimer, reset, scheduleStallFlush, tick]
  )

  const addChunk = useCallback((delta: string) => update(state.current!.source + delta, false), [update])
  useLayoutEffect(() => {
    config.current = options
  })
  useLayoutEffect(() => {
    const q = state.current!
    if (options.streamDone !== undefined && q.done !== options.streamDone) update(q.source, options.streamDone)
    if (q.backlog) streamFrameService.request(tick)
    else scheduleStallFlush(tick)
    return () => {
      clearStallTimer()
      streamFrameService.cancel(tick)
    }
  }, [clearStallTimer, options.streamDone, scheduleStallFlush, tick, update])
  return { addChunk, update, reset, pending }
}
