import { AudioLines, CornerDownLeft, Keyboard, Mic, MicOff, PhoneOff } from 'lucide-react'
import { motion, useReducedMotion } from 'motion/react'
import {
  type ComponentProps,
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Badge, Button, Input, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import {
  type ActiveRealtimeVoiceCall,
  isMediaPermissionDeniedError,
  type RealtimeMicPrimer,
  realtimeVoiceStore,
  voiceService
} from '@renderer/services/voice'
import type { VoiceRealtimeWorkStatus } from '@shared/ai/voice'
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

import { RealtimeVoiceDevices } from './RealtimeVoiceDevices'
import { RealtimeVoiceVisualizer } from './RealtimeVoiceVisualizer'

const WORK_STATUS_KEYS: Record<VoiceRealtimeWorkStatus, string> = {
  started: 'voice.realtime.work.started',
  queued: 'voice.realtime.work.queued',
  steered: 'voice.realtime.work.steered',
  success: 'voice.realtime.work.success',
  paused: 'voice.realtime.work.paused',
  error: 'voice.realtime.work.error'
}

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

function RealtimeControl({
  label,
  shortcut,
  className,
  ...props
}: ComponentProps<typeof Button> & { label: string; shortcut?: string }) {
  return (
    <Tooltip content={shortcut ? `${label} (${shortcut})` : label}>
      <Button
        type="button"
        variant="outline"
        size="icon"
        aria-label={label}
        aria-keyshortcuts={shortcut}
        className={cn('size-10 rounded-full border-border bg-background', className)}
        {...props}
      />
    </Tooltip>
  )
}

export interface RealtimeVoiceDockProps {
  call: ActiveRealtimeVoiceCall
  className?: string
}

export function RealtimeVoiceDock({ call, className }: RealtimeVoiceDockProps) {
  const { t } = useTranslation()
  const reducedMotion = Boolean(useReducedMotion())
  const { controller } = call
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const { phase, supportsWork, workState, muted } = snapshot

  const [devices, setDevices] = useState({
    input: call.options.microphoneDeviceId ?? null,
    output: call.options.outputDeviceId ?? null
  })
  const [changingDevice, setChangingDevice] = useState(false)
  const [micPrimer, setMicPrimer] = useState<RealtimeMicPrimer>()
  const [actionFailed, setActionFailed] = useState(false)
  const [handedOffTurnCount, setHandedOffTurnCount] = useState(0)
  const [handingOff, setHandingOff] = useState(false)
  const [textOpen, setTextOpen] = useState(false)
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [elapsed, setElapsed] = useState(() => Math.max(0, Math.floor((Date.now() - call.startedAt) / 1000)))
  const mounted = useRef(true)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const active = phase === 'listening' || phase === 'speaking' || phase === 'thinking' || phase === 'interrupted'
  const canInterrupt = phase === 'speaking' || phase === 'thinking'
  const running = active || phase === 'connecting' || phase === 'reconnecting'
  const primer = micPrimer ?? call.primer

  useEffect(() => {
    setElapsed(Math.max(0, Math.floor((Date.now() - call.startedAt) / 1000)))
    if (!running) return
    const timer = window.setInterval(
      () => setElapsed(Math.max(0, Math.floor((Date.now() - call.startedAt) / 1000))),
      1000
    )
    return () => window.clearInterval(timer)
  }, [call.startedAt, running])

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
      void realtimeVoiceStore.retryMicStart(call.id)
    } else {
      void realtimeVoiceStore.continueMicPrimer(call.id)
    }
  }

  async function selectDevice(kind: 'input' | 'output', id: string | null) {
    setChangingDevice(true)
    const apply = () => (kind === 'input' ? controller.setMicrophoneDevice(id) : controller.setOutputDevice(id))
    if (!active || (await perform(apply, kind === 'input'))) {
      setDevices((previous) => ({ ...previous, [kind]: id }))
    }
    if (mounted.current) setChangingDevice(false)
  }

  function interrupt() {
    void perform(() => controller.interrupt())
  }

  function handleShortcut(key: string, target: EventTarget | null) {
    if (
      !(target instanceof HTMLElement) ||
      target.closest('input, textarea, select, [contenteditable], [role="combobox"]')
    ) {
      return false
    }
    if (key === 'm') {
      controller.setMuted(!muted)
      return true
    }
    if (key === ' ' && canInterrupt && !target.closest('button, [role="option"]')) {
      interrupt()
      return true
    }
    return false
  }

  useEffect(() => {
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.ctrlKey || event.metaKey)
        return
      if (!active) return
      if (handleShortcut(event.key.toLowerCase(), event.target)) {
        event.preventDefault()
        event.stopPropagation()
      }
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  })

  function handleDockKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing) return
    if (event.key === 'Escape') {
      if (textOpen) {
        setTextOpen(false)
      } else {
        void realtimeVoiceStore.endCall(call.topicId)
      }
      event.preventDefault()
      event.stopPropagation()
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!active || !text.trim() || sending) return
    setSending(true)
    if (await perform(() => controller.sendText(text))) setText('')
    if (mounted.current) setSending(false)
  }

  async function handOff() {
    if (handingOff || handedOffTurnCount === snapshot.turns.length) return
    setHandingOff(true)
    try {
      const turnCount = snapshot.turns.length
      let accepted = false
      const ok = await perform(async () => {
        accepted = await controller.handOffToAgent()
      })
      if (ok && accepted) setHandedOffTurnCount(turnCount)
      else if (ok && !accepted) setActionFailed(true)
    } finally {
      if (mounted.current) setHandingOff(false)
    }
  }

  const elapsedLabel = [Math.floor(elapsed / 60), elapsed % 60].map((value) => String(value).padStart(2, '0')).join(':')
  const displayPhase = phase === 'idle' ? (primer ? 'ready' : 'connecting') : phase
  const errorReason = call.startError ?? snapshot.error
  const busyOperation = call.busy

  return (
    <motion.div
      data-composer-viewport-inset-target=""
      role="region"
      aria-label={t('settings.voice.realtime.title')}
      tabIndex={-1}
      onKeyDown={handleDockKeyDown}
      initial={reducedMotion ? false : { opacity: 0, y: 14, scale: 0.985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 460, damping: 34, mass: 0.85 }}
      className={cn(
        'pointer-events-auto relative flex min-w-0 flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-card px-4 py-3 text-foreground shadow-sm',
        className
      )}>
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-card via-card/80 to-transparent" />

      <div className="relative flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge
            role="status"
            variant="outline"
            className={cn(
              'gap-2 rounded-full border-border bg-background/85 px-3 py-1 text-xs font-medium',
              phase === 'error' && 'bg-error-subtle text-error-subtle-foreground'
            )}>
            <span
              className={cn(
                'size-2 rounded-full bg-foreground',
                running && !reducedMotion && 'animate-pulse',
                phase === 'error' && 'bg-error'
              )}
            />
            {t(PHASE_LABELS[displayPhase])}
          </Badge>
          <span role="timer" className="text-xs text-muted-foreground tabular-nums">
            {elapsedLabel}
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {call.modelName} · {call.providerName}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {supportsWork && snapshot.turns.length > 0 && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-8 rounded-full px-3 text-xs"
              disabled={handingOff || handedOffTurnCount === snapshot.turns.length}
              onClick={() => void handOff()}>
              {t(
                handedOffTurnCount === snapshot.turns.length
                  ? 'voice.realtime.work.sent'
                  : 'voice.realtime.work.send_to_session'
              )}
            </Button>
          )}
          <RealtimeVoiceDevices
            input={devices.input}
            output={devices.output}
            disabled={changingDevice || busyOperation || phase === 'connecting' || phase === 'reconnecting'}
            onSelect={(kind, id) => void selectDevice(kind, id)}
          />
          <Tooltip content={t('voice.realtime.text')}>
            <Button
              type="button"
              variant={textOpen ? 'secondary' : 'ghost'}
              size="icon-sm"
              aria-label={t('voice.realtime.text')}
              aria-expanded={textOpen}
              className="rounded-full"
              onClick={() => setTextOpen((previous) => !previous)}>
              <Keyboard />
            </Button>
          </Tooltip>
        </div>
      </div>

      {phase === 'reconnecting' && <Alert role="status" type="info" message={t('voice.realtime.reconnecting')} />}

      {supportsWork && workState && (
        <Alert
          role="status"
          type={workState.status === 'error' ? 'error' : workState.status === 'success' ? 'success' : 'info'}
          message={t(WORK_STATUS_KEYS[workState.status])}
          description={
            (workState.summary ||
              workState.status === 'started' ||
              workState.status === 'queued' ||
              workState.status === 'steered') && (
              <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
                {workState.summary && <span className="line-clamp-2 text-xs">{workState.summary}</span>}
                {(workState.status === 'started' ||
                  workState.status === 'queued' ||
                  workState.status === 'steered') && (
                  <Button size="sm" variant="outline" onClick={() => void perform(() => controller.stopWork())}>
                    {t('voice.realtime.work.stop')}
                  </Button>
                )}
              </div>
            )
          }
        />
      )}

      {(actionFailed || (errorReason && !primer)) && (
        <Alert
          role="alert"
          type="error"
          message={t(errorReason && !primer ? realtimeErrorKey(errorReason) : 'settings.voice.status.operation_failed')}
        />
      )}

      {primer && (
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
                disabled={busyOperation}
                onClick={() => continuePrimer(primer)}>
                {t(primer.denied ? 'common.retry' : 'voice.realtime.permission.continue')}
              </Button>
            </div>
          }
        />
      )}

      <div className="relative flex items-center justify-center py-1">
        <div className="min-w-0 flex-1">
          <RealtimeVoiceVisualizer
            phase={phase === 'idle' ? 'connecting' : phase}
            inputAnalyser={snapshot.inputAnalyser}
            outputAnalyser={snapshot.outputAnalyser}
            height={52}
            interruptLabel={t('voice.realtime.interrupt')}
            onInterrupt={canInterrupt ? interrupt : undefined}
          />
        </div>
      </div>

      {textOpen && (
        <form onSubmit={(event) => void send(event)} className="relative flex gap-2">
          <Input
            autoFocus
            aria-label={t('voice.realtime.text')}
            placeholder={t('voice.realtime.text')}
            value={text}
            maxLength={10_000}
            readOnly={sending}
            onChange={(event) => setText(event.target.value)}
          />
          <Button disabled={!active || !text.trim() || sending} type="submit" size="sm">
            <CornerDownLeft />
            {t('chat.input.send')}
          </Button>
        </form>
      )}

      <div className="relative flex flex-wrap items-center justify-center gap-3 pt-1">
        <RealtimeControl
          label={t(muted ? 'voice.realtime.unmute' : 'voice.realtime.mute')}
          shortcut="M"
          aria-pressed={muted}
          disabled={!running}
          onClick={() => controller.setMuted(!muted)}>
          {muted ? <MicOff /> : <Mic />}
        </RealtimeControl>
        <RealtimeControl
          label={t('voice.realtime.interrupt')}
          shortcut="Space"
          disabled={!canInterrupt}
          onClick={interrupt}>
          <AudioLines />
        </RealtimeControl>
        <Tooltip content={t('voice.realtime.end')}>
          <Button
            type="button"
            variant="destructive"
            size="icon-lg"
            aria-label={t('voice.realtime.end')}
            className="size-11 rounded-full shadow-sm"
            onClick={() => void realtimeVoiceStore.endCall(call.topicId)}>
            <PhoneOff />
          </Button>
        </Tooltip>
      </div>
    </motion.div>
  )
}
