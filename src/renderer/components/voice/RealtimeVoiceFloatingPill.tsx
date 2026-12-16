import { Maximize2, MessageSquare, Mic, MicOff, PhoneOff } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import {
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useOptionalTabsContext } from '@renderer/hooks/tab'
import { useGlobalRealtimeVoice, useRealtimeMuteShortcut } from '@renderer/hooks/useRealtimeVoice'
import { type ActiveRealtimeVoiceCall, realtimeVoiceService } from '@renderer/services/voice'
import { isMac } from '@renderer/utils/platform'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'

const DEFAULT_EDGE_INSET = 20
const VIEWPORT_MARGIN = 16
const DRAG_THRESHOLD_PX = 5

interface FloatingPillOffset {
  x: number
  y: number
}

function clampPillOffset(offset: FloatingPillOffset, width: number, height: number): FloatingPillOffset {
  const minX = Math.min(0, -(window.innerWidth - width - DEFAULT_EDGE_INSET - VIEWPORT_MARGIN))
  const maxX = DEFAULT_EDGE_INSET - VIEWPORT_MARGIN
  const minY = Math.min(0, -(window.innerHeight - height - DEFAULT_EDGE_INSET - VIEWPORT_MARGIN))
  const maxY = DEFAULT_EDGE_INSET - VIEWPORT_MARGIN
  return {
    x: Math.min(maxX, Math.max(minX, offset.x)),
    y: Math.min(maxY, Math.max(minY, offset.y))
  }
}

function FloatingVoicePillContent({ call }: { call: ActiveRealtimeVoiceCall }) {
  const { t } = useTranslation()
  const reducedMotion = Boolean(useReducedMotion())
  const tabs = useOptionalTabsContext()
  const snapshot = useSyncExternalStore(call.controller.subscribe, call.controller.getSnapshot)
  const { phase, muted } = snapshot

  const containerRef = useRef<HTMLDivElement>(null)
  const [offset, setOffset] = useState<FloatingPillOffset>(() => realtimeVoiceService.pillOffset)
  const [dragging, setDragging] = useState(false)
  const offsetRef = useRef(offset)
  const suppressClickRef = useRef(false)
  const dragSessionRef = useRef<{
    pointerId: number
    startClientX: number
    startClientY: number
    originX: number
    originY: number
    moved: boolean
  } | null>(null)

  const commitOffset = useCallback((next: FloatingPillOffset) => {
    offsetRef.current = next
    realtimeVoiceService.pillOffset = next
    setOffset(next)
  }, [])

  useEffect(() => {
    const clampCurrent = () => {
      const node = containerRef.current
      if (!node) return
      const rect = node.getBoundingClientRect()
      if (!rect.width || !rect.height) return
      const clamped = clampPillOffset(offsetRef.current, rect.width, rect.height)
      if (clamped.x !== offsetRef.current.x || clamped.y !== offsetRef.current.y) {
        commitOffset(clamped)
      }
    }
    const frame = window.requestAnimationFrame(clampCurrent)
    window.addEventListener('resize', clampCurrent)
    return () => {
      window.cancelAnimationFrame(frame)
      window.removeEventListener('resize', clampCurrent)
    }
  }, [commitOffset])

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const session = dragSessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      const dx = event.clientX - session.startClientX
      const dy = event.clientY - session.startClientY
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return
      if (!session.moved) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
        session.moved = true
        setDragging(true)
      }
      const rect = containerRef.current?.getBoundingClientRect()
      const raw = { x: session.originX + dx, y: session.originY + dy }
      const next = rect?.width && rect?.height ? clampPillOffset(raw, rect.width, rect.height) : raw
      commitOffset(next)
    }

    const finishDrag = (event: PointerEvent) => {
      const session = dragSessionRef.current
      if (!session || event.pointerId !== session.pointerId) return
      dragSessionRef.current = null
      if (session.moved) {
        setDragging(false)
        suppressClickRef.current = true
        window.setTimeout(() => {
          suppressClickRef.current = false
        }, 0)
      }
    }

    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', finishDrag)
    window.addEventListener('pointercancel', finishDrag)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', finishDrag)
      window.removeEventListener('pointercancel', finishDrag)
    }
  }, [commitOffset])

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    dragSessionRef.current = {
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: offsetRef.current.x,
      originY: offsetRef.current.y,
      moved: false
    }
  }

  const handleClickCapture = (event: React.MouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  const active = phase === 'listening' || phase === 'speaking' || phase === 'thinking' || phase === 'interrupted'
  const running = active || phase === 'connecting' || phase === 'reconnecting'
  const isConnecting = phase === 'connecting' || phase === 'reconnecting' || (phase === 'idle' && !call.startError)
  const isError = phase === 'error' || Boolean(call.startError)
  const isDifferentView = !call.sessionVisible
  const expandLabel = t(isDifferentView ? 'voice.realtime.return_to_session' : 'voice.realtime.expand')
  const muteLabel = t(muted ? 'voice.realtime.unmute' : 'voice.realtime.mute')

  useRealtimeMuteShortcut(call.controller, active, muted)

  const expandOrReturn = () => {
    realtimeVoiceService.setMinimized(call.id, false)
    realtimeVoiceService.requestReturnToSession(call.topicId)
    if (!call.sessionVisible && isAgentSessionTopic(call.topicId)) {
      const sessionId = extractAgentSessionId(call.topicId)
      if (sessionId) {
        tabs?.openTab(`/app/agents?sessionId=${encodeURIComponent(sessionId)}`)
      }
    }
  }

  return (
    <motion.div
      ref={containerRef}
      role="region"
      aria-label={t('settings.voice.realtime.title')}
      initial={reducedMotion ? false : { opacity: 0, y: 12, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 460, damping: 32, mass: 0.8 }}
      onPointerDown={handlePointerDown}
      onClickCapture={handleClickCapture}
      style={{
        right: DEFAULT_EDGE_INSET - offset.x,
        bottom: DEFAULT_EDGE_INSET - offset.y
      }}
      className={cn(
        'fixed z-40 flex touch-none items-center gap-2 select-none',
        dragging ? 'cursor-grabbing' : 'cursor-grab'
      )}>
      <Tooltip asChild content={expandLabel}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={expandLabel}
          onClick={expandOrReturn}
          className="size-10 rounded-full border border-border/65 bg-popover text-muted-foreground shadow-md hover:bg-accent hover:text-foreground">
          {isDifferentView ? <MessageSquare className="size-4" /> : <Maximize2 className="size-4" />}
        </Button>
      </Tooltip>

      <div className="flex items-center gap-1.5 rounded-full border border-border/65 bg-popover p-1.5 pl-2.5 text-foreground shadow-md">
        <Tooltip asChild content={call.agentName || call.modelName}>
          <button
            type="button"
            aria-label={expandLabel}
            onClick={expandOrReturn}
            className="relative flex size-8 items-center justify-center rounded-full">
            <span
              aria-hidden
              className={cn(
                'size-6 rounded-full transition-all duration-300',
                isError
                  ? 'bg-error'
                  : muted
                    ? 'bg-muted-foreground'
                    : isConnecting || phase === 'speaking' || phase === 'thinking'
                      ? 'bg-info motion-safe:animate-pulse'
                      : 'bg-success'
              )}
            />
          </button>
        </Tooltip>

        <Tooltip asChild content={`${muteLabel} (${isMac ? 'Option' : 'Alt'}+M)`}>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={muteLabel}
            aria-pressed={muted}
            disabled={!running}
            className={cn(
              'size-9 rounded-full text-muted-foreground hover:bg-muted/80 hover:text-foreground',
              muted &&
                'bg-destructive text-destructive-foreground hover:bg-destructive/90 hover:text-destructive-foreground'
            )}
            onClick={() => call.controller.setMuted(!muted)}>
            {muted ? <MicOff className="size-4" /> : <Mic className="size-4" />}
          </Button>
        </Tooltip>

        <Tooltip asChild content={t('voice.realtime.end')}>
          <Button
            type="button"
            variant="destructive"
            size="icon"
            aria-label={t('voice.realtime.end')}
            className="size-9 rounded-full bg-destructive text-destructive-foreground shadow-none hover:bg-destructive/90 active:bg-destructive/80"
            onClick={() => void realtimeVoiceService.endCall(call.topicId)}>
            <PhoneOff className="size-4" />
          </Button>
        </Tooltip>
      </div>
    </motion.div>
  )
}

export function RealtimeVoiceFloatingPill(): React.ReactElement | null {
  const call = useGlobalRealtimeVoice()
  if (!call || (call.sessionVisible && !call.minimized)) return null
  return <FloatingVoicePillContent key={call.id} call={call} />
}
