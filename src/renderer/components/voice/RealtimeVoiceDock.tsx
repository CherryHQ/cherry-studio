import { ChevronDown, Hand, Mic, MicOff, PhoneOff, SlidersHorizontal, Volume2, VolumeX } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import { type ComponentProps, memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, Popover, PopoverContent, PopoverTrigger, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import NarrowLayout from '@renderer/components/chat/layout/NarrowLayout'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useCurrentTabId, useIsActiveTab, useOptionalTabsContext } from '@renderer/hooks/tab'
import { useRealtimeMuteShortcut } from '@renderer/hooks/useRealtimeVoice'
import {
  type ActiveRealtimeVoiceCall,
  isMediaPermissionDeniedError,
  type RealtimeMicPrimer,
  realtimeVoiceService,
  voiceService
} from '@renderer/services/voice'
import { isMac } from '@renderer/utils/platform'
import { parseUniqueModelId } from '@shared/data/types/model'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

import { RealtimeVoiceDevices, RealtimeVoicePreferences } from './RealtimeVoiceDevices'
import { RealtimeVoiceVisualizer } from './RealtimeVoiceVisualizer'
import { formatCallDuration } from './VoiceTranscriptCard'
import {
  type ActiveVoiceCaption,
  advanceTranscriptReveal,
  isSameUtteranceContinuation,
  resolveActiveVoiceCaption
} from './voiceTranscriptReveal'

const PHASE_LABELS = {
  ready: 'voice.realtime.phase.ready',
  connecting: 'voice.realtime.phase.connecting',
  listening: 'voice.realtime.phase.listening',
  thinking: 'voice.realtime.phase.thinking',
  speaking: 'voice.realtime.phase.speaking',
  interrupted: 'voice.realtime.phase.interrupted',
  reconnecting: 'voice.realtime.phase.reconnecting',
  closed: 'voice.realtime.phase.closed',
  error: 'voice.realtime.phase.error'
} as const

function realtimeErrorKey(reason?: VoiceErrorReason): string {
  switch (reason) {
    case 'unauthorized':
    case 'invalid_request':
      return 'settings.voice.status.check_provider'
    case 'unsupported':
    case 'model_required':
      return 'settings.voice.status.cloud_model_unavailable'
    case 'microphone_permission':
      return 'settings.voice.status.microphone_permission'
    case 'microphone_unavailable':
      return 'settings.voice.status.microphone_unavailable'
    case 'microphone_unreadable':
      return 'settings.voice.status.microphone_unreadable'
    case 'recording_failed':
      return 'settings.voice.status.recording_failed'
    default:
      return 'settings.voice.status.operation_failed'
  }
}

function RealtimeControl({ label, className, ...props }: ComponentProps<typeof Button> & { label: string }) {
  return (
    <Tooltip asChild content={props['aria-keyshortcuts'] ? `${label} (${isMac ? 'Option' : 'Alt'}+M)` : label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        className={cn(
          'size-8 rounded-full bg-muted/75 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
          className
        )}
        {...props}
      />
    </Tooltip>
  )
}

const VoiceLiveCaption = memo(function VoiceLiveCaption({
  caption,
  reducedMotion,
  userSpeakerLabel
}: {
  caption: ActiveVoiceCaption
  reducedMotion: boolean
  userSpeakerLabel: string
}) {
  const chars = useMemo(() => Array.from(caption.text), [caption.text])
  const total = chars.length
  const shouldAnimate = caption.role === 'assistant' && caption.speaking && !reducedMotion
  const [reveal, setReveal] = useState<{ role: 'user' | 'assistant'; text: string; count: number }>(() => ({
    role: caption.role,
    text: caption.text,
    count: shouldAnimate ? 0 : total
  }))

  const continuing = isSameUtteranceContinuation(reveal, caption)
  const activeCount = !shouldAnimate ? total : continuing ? Math.min(total, reveal.count) : 0
  const hasMore = shouldAnimate && activeCount < total

  const scrollRef = useRef<HTMLDivElement>(null)
  const caretRef = useRef<HTMLSpanElement>(null)
  const manualScrollRef = useRef(false)
  const charsRef = useRef(chars)
  const progressRef = useRef<{ role: 'user' | 'assistant'; text: string; value: number }>({
    role: caption.role,
    text: caption.text,
    value: activeCount
  })

  useEffect(() => {
    charsRef.current = chars
    const sameUtterance = isSameUtteranceContinuation(progressRef.current, caption)
    if (!sameUtterance) {
      progressRef.current = {
        role: caption.role,
        text: caption.text,
        value: shouldAnimate ? 0 : chars.length
      }
      manualScrollRef.current = false
      if (scrollRef.current) scrollRef.current.scrollTop = 0
    } else {
      progressRef.current.text = caption.text
      if (!shouldAnimate) progressRef.current.value = chars.length
    }
  }, [caption, chars, shouldAnimate])

  useEffect(() => {
    if (!hasMore) return
    let lastCommitted = Math.floor(progressRef.current.value)
    let lastTime = performance.now()
    let frame = 0
    const tick = (now: number) => {
      const dt = Math.max(0, (now - lastTime) / 1000)
      lastTime = now
      const currentChars = charsRef.current
      const target = currentChars.length
      const next = advanceTranscriptReveal(progressRef.current.value, currentChars, dt)
      progressRef.current.value = next
      const nextCount = Math.min(target, Math.floor(next))
      if (nextCount !== lastCommitted) {
        lastCommitted = nextCount
        setReveal({ role: progressRef.current.role, text: progressRef.current.text, count: nextCount })
      }
      if (next < target) {
        frame = window.requestAnimationFrame(tick)
      } else if (lastCommitted < target) {
        lastCommitted = target
        setReveal({ role: progressRef.current.role, text: progressRef.current.text, count: target })
      }
    }
    frame = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(frame)
  }, [hasMore])

  useEffect(() => {
    const container = scrollRef.current
    if (!container || manualScrollRef.current) return
    const caret = caretRef.current
    if (caret) {
      const targetBottom = caret.offsetTop + 28
      const visibleBottom = container.scrollTop + container.clientHeight
      if (targetBottom > visibleBottom) {
        container.scrollTop = targetBottom - container.clientHeight
      }
    } else if (!shouldAnimate && container.scrollHeight > container.clientHeight) {
      container.scrollTop = container.scrollHeight - container.clientHeight
    }
  }, [activeCount, shouldAnimate, total])

  const handleWheel = () => {
    const container = scrollRef.current
    if (!container) return
    const atBottom = container.scrollHeight - container.scrollTop - container.clientHeight <= 24
    manualScrollRef.current = !atBottom
  }

  const revealedText = activeCount > 0 && activeCount < total ? chars.slice(0, activeCount).join('') : ''
  const upcomingText = activeCount > 0 && activeCount < total ? chars.slice(activeCount).join('') : ''

  return (
    <div ref={scrollRef} onWheel={handleWheel} className="relative h-full overflow-y-auto pr-1">
      {caption.role === 'assistant' ? (
        <p className="text-[15px] leading-relaxed font-medium [overflow-wrap:anywhere]">
          {activeCount <= 0 ? (
            <span className="text-foreground-tertiary">{caption.text}</span>
          ) : activeCount >= total ? (
            <span className="text-foreground">{caption.text}</span>
          ) : (
            <>
              <span className="text-foreground">{revealedText}</span>
              <span ref={caretRef} aria-hidden="true" className="inline-block h-0 w-0 align-baseline" />
              <span className="text-foreground-tertiary">{upcomingText}</span>
            </>
          )}
        </p>
      ) : (
        <p className="text-[14px] leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
          <span className="mr-1.5 text-xs font-medium">{userSpeakerLabel}:</span>
          {caption.text}
        </p>
      )}
    </div>
  )
})

export interface RealtimeVoiceDockProps {
  call: ActiveRealtimeVoiceCall
  className?: string
}

export function RealtimeVoiceDock({ call, className }: RealtimeVoiceDockProps) {
  const { t } = useTranslation()
  const reducedMotion = Boolean(useReducedMotion())
  const [narrowMode] = usePreference('chat.narrow_mode')
  const { railGutterPx, sidePaddingPx } = useChatLayoutMode()
  const tabs = useOptionalTabsContext()
  const currentTabId = useCurrentTabId()
  const isActiveTab = useIsActiveTab()
  const inlineVisible = tabs && currentTabId ? isActiveTab : true

  const { controller, handingOff, handedOffTurnCount, busy } = call
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const { phase, supportsWork, muted, outputMuted, turns, userTranscript, assistantTranscript } = snapshot

  const [changingDevice, setChangingDevice] = useState(false)
  const [micPrimer, setMicPrimer] = useState<RealtimeMicPrimer>()
  const [actionFailed, setActionFailed] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!inlineVisible) return
    return realtimeVoiceService.registerSessionVisible(call.id)
  }, [call.id, inlineVisible])

  const active = phase === 'listening' || phase === 'speaking' || phase === 'thinking' || phase === 'interrupted'
  const canInterrupt = phase === 'speaking' || phase === 'thinking'
  const running = active || phase === 'connecting' || phase === 'reconnecting'
  const primer = micPrimer ?? call.primer

  const connectedAt = call.connectedAt
  useEffect(() => {
    if (!connectedAt || !running) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [connectedAt, running])
  const elapsed = connectedAt ? Math.max(0, Math.floor((now - connectedAt) / 1000)) : undefined

  async function perform(operation: () => Promise<unknown>, checkMicrophonePermission = false) {
    setActionFailed(false)
    try {
      await operation()
      return true
    } catch (error) {
      if (checkMicrophonePermission && isMediaPermissionDeniedError(error)) setMicPrimer({ denied: true })
      else setActionFailed(true)
      return false
    }
  }

  function continuePrimer(activePrimer: RealtimeMicPrimer) {
    if (activePrimer.denied) {
      setMicPrimer(undefined)
      void realtimeVoiceService.retryMicStart(call.id)
    } else {
      void realtimeVoiceService.continueMicPrimer(call.id)
    }
  }

  async function selectDevice(kind: 'input' | 'output', id: string | null) {
    setChangingDevice(true)
    const apply = () => (kind === 'input' ? controller.setMicrophoneDevice(id) : controller.setOutputDevice(id))
    if (!active || (await perform(apply, kind === 'input'))) {
      realtimeVoiceService.selectDevice(call.id, kind, id)
    }
    if (mounted.current) setChangingDevice(false)
  }

  useRealtimeMuteShortcut(controller, active, muted)

  async function handOff() {
    setActionFailed(false)
    const accepted = await realtimeVoiceService.handOff(call.id).catch(() => false)
    if (mounted.current && !accepted) setActionFailed(true)
  }

  const errorReason = call.startError ?? snapshot.error
  const displayPhase = phase === 'idle' ? (primer ? 'ready' : errorReason ? 'error' : 'connecting') : phase
  const phaseLabel = t(muted && phase === 'listening' ? 'voice.realtime.muted' : PHASE_LABELS[displayPhase])
  const settingsLabel = t('voice.realtime.settings')
  const title = call.agentName || call.modelName
  const sent = handedOffTurnCount === turns.length
  const showError = actionFailed || (errorReason && !primer)
  const activeCaption = useMemo(
    () => resolveActiveVoiceCaption({ phase, assistantTranscript, userTranscript, turns }),
    [assistantTranscript, phase, turns, userTranscript]
  )

  return (
    <NarrowLayout
      narrowMode={narrowMode}
      withSidePadding
      className="pointer-events-none"
      style={{
        width: '100%',
        paddingLeft: sidePaddingPx + railGutterPx,
        paddingRight: sidePaddingPx + railGutterPx
      }}>
      <div className="relative mx-4 -mb-5">
        <motion.div
          role="region"
          aria-label={t('settings.voice.realtime.title')}
          tabIndex={-1}
          initial={reducedMotion ? false : { opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0 }}
          transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 460, damping: 34, mass: 0.85 }}
          className={cn(
            'pointer-events-auto @container relative min-w-0 overflow-hidden rounded-t-[18px] rounded-b-none border border-b-0 border-border/75 bg-card text-foreground shadow-sm',
            className
          )}>
          <div className="flex items-center justify-between gap-2 border-b border-border/45 px-4 py-2.5">
            <div className="flex min-w-0 items-center gap-2">
              <RealtimeVoiceVisualizer
                phase={displayPhase === 'ready' ? 'idle' : displayPhase}
                muted={muted}
                inputAnalyser={snapshot.inputAnalyser}
                outputAnalyser={snapshot.outputAnalyser}
              />
              <span className="truncate text-[13.5px] font-semibold tracking-[-0.01em] text-foreground">{title}</span>
              {elapsed !== undefined && (
                <span role="timer" className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {formatCallDuration(elapsed)}
                </span>
              )}
              <span className="sr-only">{phaseLabel}</span>
              {canInterrupt && (
                <RealtimeControl
                  label={t('voice.realtime.interrupt')}
                  className="size-7 bg-transparent text-muted-foreground"
                  onClick={() => void perform(() => controller.interrupt())}>
                  <Hand className="size-3.5" />
                </RealtimeControl>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <RealtimeControl
                label={t(muted ? 'voice.realtime.unmute' : 'voice.realtime.mute')}
                aria-keyshortcuts="Alt+M"
                aria-pressed={muted}
                className={
                  muted
                    ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90 hover:text-destructive-foreground'
                    : undefined
                }
                disabled={!running}
                onClick={() => controller.setMuted(!muted)}>
                {muted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
              </RealtimeControl>
              <RealtimeControl
                label={t(outputMuted ? 'voice.realtime.unmute_output' : 'voice.realtime.mute_output')}
                aria-pressed={outputMuted}
                className={
                  outputMuted
                    ? 'bg-warning-subtle text-warning-subtle-foreground hover:bg-warning-subtle hover:text-warning-subtle-foreground'
                    : undefined
                }
                disabled={!running}
                onClick={() => controller.setOutputMuted(!outputMuted)}>
                {outputMuted ? <VolumeX className="size-3.5" /> : <Volume2 className="size-3.5" />}
              </RealtimeControl>
              <Popover>
                <Tooltip asChild content={settingsLabel}>
                  <PopoverTrigger asChild>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={settingsLabel}
                      className="h-8 gap-1 rounded-full bg-muted/75 px-2.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground data-[state=open]:bg-accent">
                      <SlidersHorizontal className="size-3.5" />
                      <ChevronDown aria-hidden className="size-3 opacity-65" />
                    </Button>
                  </PopoverTrigger>
                </Tooltip>
                <PopoverContent
                  aria-label={settingsLabel}
                  align="end"
                  side="top"
                  className="grid max-h-(--radix-popover-content-available-height) w-80 gap-3 overflow-y-auto">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{call.modelName}</div>
                    <div className="truncate text-xs text-muted-foreground">{call.providerName}</div>
                  </div>
                  <div role="group" aria-label={t('voice.realtime.devices')} className="grid min-w-0 gap-3">
                    <RealtimeVoiceDevices
                      input={call.options.microphoneDeviceId ?? null}
                      output={call.options.outputDeviceId ?? null}
                      disabled={changingDevice || busy || phase === 'connecting' || phase === 'reconnecting'}
                      onSelect={(kind, id) => void selectDevice(kind, id)}
                    />
                  </div>
                  <RealtimeVoicePreferences
                    vendorId={call.vendorId}
                    modelId={call.options.modelId ? parseUniqueModelId(call.options.modelId).modelId : undefined}
                    compact
                    savePreference={(write) => void perform(write)}
                  />
                  {supportsWork && turns.length > 0 && (
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={handingOff || sent}
                      onClick={() => void handOff()}>
                      {t(sent ? 'voice.realtime.work.sent' : 'voice.realtime.work.send_to_session')}
                    </Button>
                  )}
                </PopoverContent>
              </Popover>
              <RealtimeControl
                label={t('voice.realtime.minimize')}
                className="bg-transparent text-muted-foreground hover:bg-muted/70"
                onClick={() => realtimeVoiceService.setMinimized(call.id, true)}>
                <ChevronDown className="size-4" />
              </RealtimeControl>
              <div aria-hidden className="mx-0.5 h-4 w-px bg-border/60" />
              <Tooltip asChild content={t('voice.realtime.end')}>
                <Button
                  type="button"
                  variant="destructive"
                  size="icon-sm"
                  aria-label={t('voice.realtime.end')}
                  className="size-8 rounded-full bg-destructive text-destructive-foreground shadow-none hover:bg-destructive/90 active:bg-destructive/80"
                  onClick={() => void realtimeVoiceService.endCall(call.topicId)}>
                  <PhoneOff aria-hidden className="size-3.5" />
                </Button>
              </Tooltip>
            </div>
          </div>

          <div className={cn('px-5 pt-3.5 pb-7', primer || showError ? 'min-h-[132px]' : 'h-[132px]')}>
            {primer ? (
              <Alert
                role="status"
                type={primer.denied ? 'warning' : 'info'}
                message={t(
                  primer.denied
                    ? 'voice.realtime.permission.microphone.denied'
                    : 'voice.realtime.permission.microphone.primer'
                )}
                description={
                  <div className="mt-2 flex flex-wrap gap-2">
                    {primer.denied && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void perform(() => voiceService.openMicrophoneSettings())}>
                        {t('settings.screenshot.permission.open_settings')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant={primer.denied ? 'ghost' : 'outline'}
                      disabled={busy}
                      onClick={() => continuePrimer(primer)}>
                      {t(primer.denied ? 'common.retry' : 'voice.realtime.permission.continue')}
                    </Button>
                  </div>
                }
              />
            ) : showError ? (
              <Alert
                role="alert"
                type="error"
                description={
                  call.startError && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void realtimeVoiceService.retryMicStart(call.id)}>
                      {t('common.retry')}
                    </Button>
                  )
                }
                message={t(
                  errorReason && !primer ? realtimeErrorKey(errorReason) : 'settings.voice.status.operation_failed'
                )}
              />
            ) : (
              <div role="status" aria-live="polite" aria-label={t('voice.realtime.transcript')} className="h-full">
                {displayPhase === 'connecting' ? (
                  <p className="text-[14px] leading-relaxed text-muted-foreground">
                    {t('voice.realtime.connecting_prompt')}
                  </p>
                ) : displayPhase === 'reconnecting' ? (
                  <p className="text-[14px] leading-relaxed text-muted-foreground">
                    {t('voice.realtime.reconnecting')}
                  </p>
                ) : activeCaption ? (
                  <VoiceLiveCaption
                    caption={activeCaption}
                    reducedMotion={reducedMotion}
                    userSpeakerLabel={t('voice.realtime.speaker.user')}
                  />
                ) : (
                  <p className="text-[14px] leading-relaxed text-muted-foreground">
                    {muted ? t('voice.realtime.muted') : t('voice.realtime.listening_prompt')}
                  </p>
                )}
              </div>
            )}
          </div>
        </motion.div>
      </div>
    </NarrowLayout>
  )
}
