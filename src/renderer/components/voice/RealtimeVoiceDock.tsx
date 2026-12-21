import { motion, useReducedMotion } from 'motion/react'
import { useEffect, useState, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, Tooltip } from '@cherrystudio/ui'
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
import type { VoiceErrorReason } from '@shared/ipc/errors/voice'

import { RealtimeVoiceOrb } from './RealtimeVoiceVisualizer'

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

export interface RealtimeVoiceDockProps {
  call: ActiveRealtimeVoiceCall
  className?: string
}

/**
 * Codex-aligned flat blue-sky voice disc directly above the text composer.
 * Conversation turns live in the main message list; audio toggles and end-call live inline in the composer toolbar.
 */
export function RealtimeVoiceDock({ call, className }: RealtimeVoiceDockProps) {
  const { t } = useTranslation()
  const reducedMotion = Boolean(useReducedMotion())
  const [narrowMode] = usePreference('chat.narrow_mode')
  const { railGutterPx, sidePaddingPx } = useChatLayoutMode()
  const tabs = useOptionalTabsContext()
  const currentTabId = useCurrentTabId()
  const isActiveTab = useIsActiveTab()
  const inlineVisible = tabs && currentTabId ? isActiveTab : true

  const { controller, busy } = call
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const { phase, muted } = snapshot

  const [micPrimer, setMicPrimer] = useState<RealtimeMicPrimer>()
  const [actionFailed, setActionFailed] = useState(false)

  useEffect(() => {
    if (!inlineVisible) return
    return realtimeVoiceService.registerSessionVisible(call.id)
  }, [call.id, inlineVisible])

  const active = phase === 'listening' || phase === 'speaking' || phase === 'thinking' || phase === 'interrupted'
  const canInterrupt = phase === 'speaking' || phase === 'thinking'
  const running = active || phase === 'connecting' || phase === 'reconnecting'
  const primer = micPrimer ?? call.primer

  // Enable mute shortcut whenever the call is running (including connecting/reconnecting).
  useRealtimeMuteShortcut(controller, running, muted)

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

  const errorReason = call.startError ?? snapshot.error
  const displayPhase = phase === 'idle' ? (primer ? 'ready' : errorReason ? 'error' : 'connecting') : phase
  const phaseLabel = t(muted && phase === 'listening' ? 'voice.realtime.muted' : PHASE_LABELS[displayPhase])
  const showError = actionFailed || (errorReason && !primer)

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
      <div
        role="region"
        aria-label={t('settings.voice.realtime.title')}
        className={cn('relative flex flex-col items-center justify-center pb-2.5', className)}>
        {primer ? (
          <motion.div
            initial={reducedMotion ? false : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 440, damping: 32 }}
            className="pointer-events-auto w-full max-w-md">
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
          </motion.div>
        ) : showError ? (
          <motion.div
            initial={reducedMotion ? false : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 440, damping: 32 }}
            className="pointer-events-auto w-full max-w-md">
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
          </motion.div>
        ) : (
          <motion.div
            initial={reducedMotion ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            transition={reducedMotion ? { duration: 0 } : { type: 'spring', stiffness: 420, damping: 32, mass: 0.85 }}
            className="pointer-events-auto flex flex-col items-center">
            <Tooltip asChild content={canInterrupt ? t('voice.realtime.interrupt') : phaseLabel}>
              <button
                type="button"
                aria-label={canInterrupt ? t('voice.realtime.interrupt') : phaseLabel}
                disabled={!canInterrupt}
                onClick={() => {
                  if (canInterrupt) void perform(() => controller.interrupt())
                }}
                className={cn(
                  'rounded-full transition-opacity',
                  canInterrupt ? 'cursor-pointer hover:opacity-85 active:scale-95' : 'cursor-default'
                )}>
                <RealtimeVoiceOrb
                  phase={displayPhase === 'ready' ? 'idle' : displayPhase}
                  muted={muted}
                  inputAnalyser={snapshot.inputAnalyser}
                  outputAnalyser={snapshot.outputAnalyser}
                  getInputLevel={snapshot.getInputLevel}
                  getOutputLevel={snapshot.getOutputLevel}
                />
              </button>
            </Tooltip>
            <span role="status" aria-live="polite" className="sr-only">
              {phaseLabel}
            </span>
          </motion.div>
        )}
      </div>
    </NarrowLayout>
  )
}
