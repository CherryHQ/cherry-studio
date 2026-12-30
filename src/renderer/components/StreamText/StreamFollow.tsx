import { ArrowDown } from 'lucide-react'
import { type RefObject, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'

import { Button } from '@cherrystudio/ui'
import { getDistanceToBottom, getRealBottom } from '@renderer/components/chat/messages/list/scrollGeometry'
import { streamFrameService } from '@renderer/services/StreamFrameService'

/** Standalone results use native scrollers. Chat lists already own their scroll position. */
export function StreamFollow({
  viewport,
  scrollGuard,
  active = true
}: {
  viewport: RefObject<HTMLDivElement | null>
  active?: boolean
  scrollGuard?: RefObject<boolean>
}) {
  const { t } = useTranslation()
  const [away, setAway] = useState(false)
  const following = useRef(true)
  useLayoutEffect(() => {
    const el = viewport.current
    if (!el) return
    const scroll = () => {
      following.current = getDistanceToBottom(el) <= 2
      setAway(!following.current)
    }
    const release = () => {
      if (scrollGuard) scrollGuard.current = false
    }
    const follow = () => {
      if (!following.current || (!active && !el.querySelector('[data-stream-text][aria-busy="true"]'))) return
      const bottom = getRealBottom(el)
      if (el.scrollTop === bottom || scrollGuard?.current) return
      if (scrollGuard) {
        scrollGuard.current = true
        streamFrameService.request(release)
      }
      el.scrollTop = bottom
    }
    let frame: number | null = null
    const cancelScheduledFollow = () => {
      if (frame === null) return
      cancelAnimationFrame(frame)
      frame = null
    }
    const flushFollow = () => {
      cancelScheduledFollow()
      follow()
    }
    const scheduleFollow = () => {
      if (frame !== null) return
      // Streaming text mutates several times per frame; measure and scroll once.
      frame = requestAnimationFrame(() => {
        frame = null
        follow()
      })
    }
    const size = new ResizeObserver(flushFollow)
    size.observe(el)
    if (el.firstElementChild) size.observe(el.firstElementChild)
    const changes = new MutationObserver(scheduleFollow)
    changes.observe(el, { childList: true, subtree: true, characterData: true })
    el.addEventListener('scroll', scroll)
    el.addEventListener('load', follow, true)
    follow()
    return () => {
      cancelScheduledFollow()
      size.disconnect()
      changes.disconnect()
      el.removeEventListener('scroll', scroll)
      el.removeEventListener('load', follow, true)
    }
  }, [active, viewport, scrollGuard])
  if (!away) return null
  return (
    <Button
      variant="outline"
      size="icon-sm"
      className="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full bg-popover"
      aria-label={t('chat.navigation.bottom')}
      onClick={() => {
        const el = viewport.current
        following.current = true
        if (el) el.scrollTop = getRealBottom(el)
        setAway(false)
      }}>
      <ArrowDown aria-hidden size={15} />
    </Button>
  )
}
