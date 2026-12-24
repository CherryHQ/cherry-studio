import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import { useConversationTopBarElements } from './ConversationTopBarLayout'

const RELEASE_WIDTH_BUFFER = 24

/** 0 shows everything, 1 drops the conversation title, 2 leaves only the avatar. */
export type CompactLevel = 0 | 1 | 2

/** Compacts `element` step by step while its content overflows, and restores it once the bar has clearly more room. */
export function useCompactLevel(element: HTMLElement | null, contentKey: string): CompactLevel {
  const { bar, end } = useConversationTopBarElements()
  const [state, setState] = useState<{ level: CompactLevel; contentKey: string }>({ level: 0, contentKey })
  const enteredAtRef = useRef<number[]>([])

  // New text may fit where the old one did not, so measure it from the start.
  if (state.contentKey !== contentKey) setState({ level: 0, contentKey })
  const { level } = state

  const update = useCallback(() => {
    if (!element || !bar || bar.clientWidth <= 0) return

    const room = bar.clientWidth - (end?.offsetWidth ?? 0)
    if (element.scrollWidth > element.clientWidth + 1) {
      if (level === 2) return
      enteredAtRef.current[level] = room
      setState({ level: level === 0 ? 1 : 2, contentKey })
    } else if (level > 0 && room > enteredAtRef.current[level - 1] + RELEASE_WIDTH_BUFFER) {
      setState({ level: level === 2 ? 1 : 0, contentKey })
    }
  }, [bar, contentKey, element, end, level])

  useLayoutEffect(() => {
    update()
    if (!element || !bar || typeof ResizeObserver === 'undefined') return

    const observer = new ResizeObserver(update)
    observer.observe(element)
    observer.observe(bar)
    if (end) observer.observe(end)
    return () => observer.disconnect()
  }, [bar, element, end, update])

  return level
}
