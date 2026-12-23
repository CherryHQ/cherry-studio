import { createContext, type ReactNode, use, useEffect, useLayoutEffect, useRef, useState } from 'react'

import { useSmoothStreamQueue } from '@renderer/hooks/useSmoothStream'
import { streamFrameService } from '@renderer/services/StreamFrameService'

import { StreamPaint } from './paint'
import { chat, type Settings } from './settings'
import { StreamWait } from './StreamWait'

export const StreamStartContext = createContext<(() => void) | null>(null)
export const StreamStyleContext = createContext(chat)

interface Props {
  source: string
  live: boolean
  settings?: Settings
  markdown?: boolean
  paced?: boolean
  initialLength?: number
  wait?: boolean
  onSettled?: (settled: boolean) => void
  children?: (shown: string, busy: boolean) => ReactNode
}

export function StreamText({
  source,
  live,
  settings,
  markdown = false,
  paced = false,
  initialLength = 0,
  wait = false,
  onSettled,
  children
}: Props) {
  const inherited = use(StreamStyleContext)
  const config = settings ?? inherited
  const root = useRef<HTMLDivElement>(null)
  const paint = useRef<StreamPaint | null>(null)
  const [display, setDisplay] = useState(() => (live && !paced ? source.slice(0, initialLength) : source))
  const playing = useRef(live)
  const { update } = useSmoothStreamQueue({
    initialText: display,
    onUpdate: (text) => {
      paint.current?.willAdvance()
      setDisplay(text)
    },
    unit: config.unit,
    markdown
  })
  const draining = playing.current && !paced && display !== source
  const busy = live || draining
  const shown = paced || !busy ? source : display
  useLayoutEffect(() => {
    if (live) playing.current = true
    if (!live && !draining) playing.current = false
    if (!paced && (live || draining)) update(source, !live)
  }, [source, live, draining, update, paced])
  const notifyStart = use(StreamStartContext)
  const hasSource = !!shown.trimStart()
  const [rendered, setRendered] = useState(false)
  const started = hasSource && (!markdown || rendered)
  const waiting = !started && (!!notifyStart || (wait && busy))
  useLayoutEffect(() => {
    if (!started) return
    if (notifyStart) notifyStart()
    // The wait can unmount one commit after the first letters appear.
    else paint.current?.clearWait()
  }, [started, notifyStart])
  useLayoutEffect(() => {
    if (!hasSource) {
      if (rendered) setRendered(false)
      return
    }
    const el = root.current
    if (!el || !waiting) return
    // A Markdown marker can commit as an empty element before Streamdown renders its text.
    const hasContent = () =>
      el.textContent.trimStart() ||
      el.querySelector('img, video, canvas, hr, [role="img"], svg > :not(defs, title, desc, style)')
    if (hasContent()) {
      setRendered(true)
      return
    }
    const changes = new MutationObserver(() => {
      if (!hasContent()) return
      changes.disconnect()
      setRendered(true)
    })
    changes.observe(el, { subtree: true, childList: true, characterData: true })
    return () => changes.disconnect()
  }, [hasSource, waiting, rendered])
  const [presenting, setPresenting] = useState(busy)
  useLayoutEffect(() => {
    if (busy) {
      if (!presenting) setPresenting(true)
      return
    }
    const el = root.current
    if (!el || !presenting) return
    // Markdown may commit its final block asynchronously. Announce after two quiet frames.
    let quiet = 0
    const changes = new MutationObserver(() => {
      quiet = 0
    })
    changes.observe(el, { subtree: true, childList: true, characterData: true })
    const finish = () => {
      if (++quiet >= 2) setPresenting(false)
      else streamFrameService.request(finish)
    }
    streamFrameService.request(finish)
    return () => {
      changes.disconnect()
      streamFrameService.cancel(finish)
    }
  }, [busy, presenting])
  const active = busy || presenting
  useEffect(() => {
    onSettled?.(!active)
  }, [active, onSettled])
  useLayoutEffect(
    () => () => {
      paint.current?.dispose()
      paint.current = null
    },
    [config]
  )
  useLayoutEffect(() => {
    if (!root.current || typeof Highlight === 'undefined') return
    if (busy && !paint.current) paint.current = new StreamPaint(root.current, config)
    paint.current?.update(shown, !busy)
  }, [shown, busy, config])
  const Container = children ? 'div' : 'span'
  return (
    <>
      {waiting && !notifyStart && <StreamWait />}
      <Container
        ref={root}
        className="contents"
        data-stream-text=""
        aria-busy={active}
        aria-live="polite"
        aria-atomic="true">
        {children ? children(shown, busy) : shown}
      </Container>
    </>
  )
}
