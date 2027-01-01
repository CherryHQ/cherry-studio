import { motion, useReducedMotion } from 'motion/react'
import { useEffect, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { Alert, Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useChatLayoutMode } from '@renderer/components/chat/layout/ChatLayoutModeContext'
import NarrowLayout from '@renderer/components/chat/layout/NarrowLayout'
import { useActiveComposerOverride } from '@renderer/components/composer/ComposerContext'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useCurrentTabId, useIsActiveTab, useOptionalTabsContext } from '@renderer/hooks/tab'
import { toast } from '@renderer/services/toast'
import {
  type ActiveRealtimeVoiceCall,
  realtimeErrorKey,
  realtimeVoiceService,
  voiceService
} from '@renderer/services/voice'

import { RealtimeCallControls } from './RealtimeCallControls'
import { RealtimeVoiceOrb } from './RealtimeVoiceVisualizer'

const PHASE_LABELS = {
  connecting: 'voice.realtime.phase.connecting',
  listening: 'voice.realtime.phase.listening',
  thinking: 'voice.realtime.phase.thinking',
  speaking: 'voice.realtime.phase.speaking',
  interrupted: 'voice.realtime.phase.interrupted',
  reconnecting: 'voice.realtime.phase.reconnecting',
  closed: 'voice.realtime.phase.closed',
  error: 'voice.realtime.phase.error'
} as const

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
  const hasComposerOverride = Boolean(useActiveComposerOverride())

  const { controller, busy, primer } = call
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot)
  const { phase, muted } = snapshot

  useEffect(() => {
    if (!inlineVisible) return
    return realtimeVoiceService.registerSessionVisible(call.id)
  }, [call.id, inlineVisible])

  const canInterrupt = phase === 'speaking' || phase === 'thinking'

  const runOneShot = (operation: () => Promise<unknown>) => {
    void operation().catch(() => {
      toast.error(t('settings.voice.status.operation_failed'))
    })
  }

  const errorReason = call.startError ?? snapshot.error
  const displayPhase = phase === 'idle' ? (errorReason ? 'error' : 'connecting') : phase
  const phaseLabel = t(muted && phase === 'listening' ? 'voice.realtime.muted' : PHASE_LABELS[displayPhase])
  const showError = Boolean(errorReason && !primer)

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
        className={cn('relative flex flex-col items-center justify-center pb-1', className)}>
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
                      onClick={() => runOneShot(() => voiceService.openMicrophoneSettings())}>
                      {t('settings.screenshot.permission.open_settings')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant={primer.denied ? 'ghost' : 'outline'}
                    disabled={busy}
                    onClick={() =>
                      void (primer.denied
                        ? realtimeVoiceService.retryMicStart(call.id)
                        : realtimeVoiceService.continueMicPrimer(call.id))
                    }>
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
              message={t(realtimeErrorKey(errorReason))}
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
                  if (canInterrupt) runOneShot(() => controller.interrupt())
                }}
                className={cn(
                  'rounded-full transition-opacity',
                  canInterrupt ? 'cursor-pointer hover:opacity-85 active:scale-95' : 'cursor-default',
                  // A short window needs this space to keep the question readable above its input.
                  hasComposerOverride && '[@media(max-height:560px)]:hidden'
                )}>
                <RealtimeVoiceOrb
                  phase={displayPhase}
                  muted={muted}
                  userSpeaking={snapshot.userSpeaking}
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
        {hasComposerOverride && (
          <div className="pointer-events-auto mt-1.5 inline-flex items-center gap-0.5 rounded-full border border-border/60 bg-background/95 px-1.5 py-1 shadow-sm backdrop-blur-sm">
            <RealtimeCallControls call={call} showEndButton />
          </div>
        )}
      </div>
    </NarrowLayout>
  )
}
