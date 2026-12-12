import { AudioLines } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import { useEffect, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { cn } from '@cherrystudio/ui/lib/utils'
import { type ActiveRealtimeVoiceCall, useActiveRealtimeVoice } from '@renderer/services/voice'
import type { VoiceRealtimeTurn } from '@shared/ai/voice'

const SPRING_TRANSITION = {
  type: 'spring',
  stiffness: 420,
  damping: 30,
  mass: 0.85
} as const

function LiveVoiceBubble({
  role,
  text,
  interrupted,
  streaming,
  reducedMotion
}: {
  role: VoiceRealtimeTurn['role']
  text: string
  interrupted?: boolean
  streaming?: boolean
  reducedMotion: boolean
}) {
  const { t } = useTranslation()
  const isUser = role === 'user'

  return (
    <motion.div
      layout="position"
      initial={reducedMotion ? false : { opacity: 0, y: 20, scale: 0.96 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reducedMotion ? undefined : { opacity: 0, y: -8, scale: 0.98 }}
      transition={reducedMotion ? { duration: 0 } : SPRING_TRANSITION}
      className={cn('flex max-w-[85%] flex-col gap-1', isUser ? 'ml-auto items-end' : 'mr-auto items-start')}>
      <div className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
        {!isUser && <AudioLines aria-hidden className="size-3.5" />}
        <span>{t(isUser ? 'voice.realtime.speaker.user' : 'voice.realtime.speaker.assistant')}</span>
        {interrupted && <span>· {t('voice.realtime.phase.interrupted')}</span>}
        {streaming && !reducedMotion && (
          <span aria-hidden className="size-1.5 animate-pulse rounded-full bg-foreground/60" />
        )}
      </div>
      <div
        className={cn(
          'rounded-2xl px-4 py-2.5 text-sm break-words whitespace-pre-wrap',
          isUser ? 'bg-muted/85 text-foreground' : 'border border-border/60 bg-card/85 text-foreground'
        )}>
        {text}
      </div>
    </motion.div>
  )
}

function ActiveVoiceLiveFeed({
  call,
  onTranscriptUpdate
}: {
  call: ActiveRealtimeVoiceCall
  onTranscriptUpdate?: () => void
}) {
  const { t } = useTranslation()
  const reducedMotion = Boolean(useReducedMotion())
  const snapshot = useSyncExternalStore(call.controller.subscribe, call.controller.getSnapshot)
  const { turns, userTranscript, assistantTranscript } = snapshot
  const empty = turns.length === 0 && !userTranscript && !assistantTranscript

  useEffect(() => {
    onTranscriptUpdate?.()
  }, [assistantTranscript, onTranscriptUpdate, turns.length, userTranscript])

  return (
    <div role="log" aria-live="polite" aria-label={t('voice.realtime.transcript')} className="flex flex-col gap-3 py-4">
      <AnimatePresence initial={false}>
        {empty ? (
          <motion.div
            key="empty-hint"
            initial={reducedMotion ? false : { opacity: 0, y: 12, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reducedMotion ? undefined : { opacity: 0, y: -6 }}
            transition={reducedMotion ? { duration: 0 } : SPRING_TRANSITION}
            className="mx-auto rounded-full border border-border/60 bg-card/70 px-4 py-1.5 text-xs text-muted-foreground">
            {t('voice.realtime.transcript_empty')}
          </motion.div>
        ) : (
          <>
            {turns.map((turn) => (
              <LiveVoiceBubble
                key={turn.id}
                role={turn.role}
                text={turn.text}
                interrupted={turn.interrupted}
                reducedMotion={reducedMotion}
              />
            ))}
            {userTranscript && (
              <LiveVoiceBubble
                key="draft-user"
                role="user"
                text={userTranscript}
                streaming
                reducedMotion={reducedMotion}
              />
            )}
            {assistantTranscript && (
              <LiveVoiceBubble
                key="draft-assistant"
                role="assistant"
                text={assistantTranscript}
                streaming
                reducedMotion={reducedMotion}
              />
            )}
          </>
        )}
      </AnimatePresence>
    </div>
  )
}

export function RealtimeVoiceLiveMessages({
  topicId,
  onTranscriptUpdate
}: {
  topicId: string
  onTranscriptUpdate?: () => void
}) {
  const activeCall = useActiveRealtimeVoice(topicId)
  if (!activeCall) return null
  return <ActiveVoiceLiveFeed call={activeCall} onTranscriptUpdate={onTranscriptUpdate} />
}
