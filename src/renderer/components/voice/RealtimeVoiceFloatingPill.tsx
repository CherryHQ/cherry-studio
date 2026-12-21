import { Mic, MicOff, X } from 'lucide-react'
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
import {
  useGlobalRealtimeVoice,
  useRealtimeMuteShortcut,
  useRealtimeMuteShortcutLabel
} from '@renderer/hooks/useRealtimeVoice'
import { type ActiveRealtimeVoiceCall, isRealtimeCallRunning, realtimeVoiceService } from '@renderer/services/voice'
import { extractAgentSessionId, isAgentSessionTopic } from '@shared/ai/agentSessionTopic'

import { RealtimeVoiceOrb } from './RealtimeVoiceVisualizer'

const DEFAULT_EDGE_INSET = 20
const VIEWPORT_MARGIN = 16
const DRAG_THRESHOLD_PX = 5

interface FloatingPillOffset {
  x: number
  y: number
}

let savedPillOffset: FloatingPillOffset = { x: 0, y: 0 }

export function resetFloatingPillOffsetForTest(): void {
  savedPillOffset = { x: 0, y: 0 }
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
  const [offset, setOffset] = useState<FloatingPillOffset>(() => savedPillOffset)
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
    savedPillOffset = next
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

  const running = isRealtimeCallRunning(phase)
  const returnLabel = t('voice.realtime.return_to_session')
  const muteLabel = t(muted ? 'voice.realtime.unmute' : 'voice.realtime.mute')
  const muteShortcut = useRealtimeMuteShortcutLabel()

  const returnToSession = () => {
    if (realtimeVoiceService.requestReturnToSession(call.topicId)) return
    if (isAgentSessionTopic(call.topicId)) {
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
        'fixed z-40 flex touch-none items-center gap-1.5 rounded-full border border-border/65 bg-popover p-1.5 text-foreground shadow-md select-none',
        dragging ? 'cursor-grabbing' : 'cursor-grab'
      )}>
      <Tooltip asChild content={returnLabel}>
        <button
          type="button"
          aria-label={returnLabel}
          onClick={returnToSession}
          className="relative flex size-8 items-center justify-center rounded-full">
          <RealtimeVoiceOrb
            size="sm"
            phase={phase === 'idle' ? (call.startError ? 'error' : 'connecting') : phase}
            muted={muted}
            userSpeaking={snapshot.userSpeaking}
            getInputLevel={snapshot.getInputLevel}
            getOutputLevel={snapshot.getOutputLevel}
          />
        </button>
      </Tooltip>

      <Tooltip asChild content={muteShortcut ? `${muteLabel} (${muteShortcut})` : muteLabel}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={muteLabel}
          aria-pressed={muted}
          disabled={!running}
          className={cn(
            'size-8 rounded-full text-muted-foreground hover:bg-muted/80 hover:text-foreground',
            muted && 'bg-destructive/15 text-destructive hover:bg-destructive/20 hover:text-destructive'
          )}
          onClick={() => call.controller.setMuted(!muted)}>
          {muted ? <MicOff className="size-4" /> : <Mic className="size-4" />}
        </Button>
      </Tooltip>

      <Tooltip asChild content={t('voice.realtime.end')}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t('voice.realtime.end')}
          className="size-8 rounded-full bg-foreground text-background shadow-none hover:bg-foreground/85 hover:text-background"
          onClick={() => void realtimeVoiceService.endCall(call.topicId)}>
          <X className="size-4" />
        </Button>
      </Tooltip>
    </motion.div>
  )
}

function ActiveCallMuteShortcutHost({ call }: { call: ActiveRealtimeVoiceCall }) {
  const snapshot = useSyncExternalStore(call.controller.subscribe, call.controller.getSnapshot)
  useRealtimeMuteShortcut(call.controller, isRealtimeCallRunning(snapshot.phase), snapshot.muted)
  return null
}

export function RealtimeVoiceFloatingPill(): React.ReactElement | null {
  const call = useGlobalRealtimeVoice()
  if (!call) return null
  return (
    <>
      <ActiveCallMuteShortcutHost call={call} />
      {!call.sessionVisible && <FloatingVoicePillContent key={call.id} call={call} />}
    </>
  )
}
