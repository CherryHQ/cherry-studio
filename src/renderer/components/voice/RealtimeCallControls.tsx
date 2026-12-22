import { Mic, MicOff, Volume2, VolumeX, X } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useRealtimeMuteShortcutLabel } from '@renderer/hooks/useRealtimeVoice'
import { type ActiveRealtimeVoiceCall, isRealtimeCallRunning, realtimeVoiceService } from '@renderer/services/voice'

export function RealtimeEndCallButton({ topicId }: { topicId: string }) {
  const { t } = useTranslation()
  const label = t('voice.realtime.end')
  return (
    <Tooltip content={label} placement="top" asChild>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        className="size-7.5 shrink-0 rounded-full bg-foreground text-background shadow-none hover:bg-foreground/85 hover:text-background"
        onClick={() => void realtimeVoiceService.endCall(topicId)}>
        <X className="size-4" />
      </Button>
    </Tooltip>
  )
}

export function RealtimeCallControls({
  call,
  showEndButton,
  buttonClassName
}: {
  call: ActiveRealtimeVoiceCall
  showEndButton?: boolean
  buttonClassName?: string
}) {
  const { t } = useTranslation()
  const snapshot = useSyncExternalStore(call.controller.subscribe, call.controller.getSnapshot)
  const { phase, muted, outputMuted } = snapshot
  const running = isRealtimeCallRunning(phase)
  const muteShortcut = useRealtimeMuteShortcutLabel()

  const outputLabel = t(outputMuted ? 'voice.realtime.unmute_output' : 'voice.realtime.mute_output')
  const muteLabel = t(muted ? 'voice.realtime.unmute' : 'voice.realtime.mute')

  return (
    <div className="flex shrink-0 items-center gap-0.5">
      <Tooltip content={outputLabel} placement="top" asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={outputLabel}
          aria-pressed={outputMuted}
          disabled={!running}
          className={cn(
            buttonClassName,
            outputMuted && 'text-warning-subtle-foreground bg-warning-subtle hover:bg-warning-subtle'
          )}
          onClick={() => call.controller.setOutputMuted(!outputMuted)}>
          {outputMuted ? <VolumeX /> : <Volume2 />}
        </Button>
      </Tooltip>
      <Tooltip content={muteShortcut ? `${muteLabel} (${muteShortcut})` : muteLabel} placement="top" asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={muteLabel}
          aria-keyshortcuts={muteShortcut || undefined}
          aria-pressed={muted}
          disabled={!running}
          className={cn(
            buttonClassName,
            muted && 'bg-destructive/15 text-destructive hover:bg-destructive/20 hover:text-destructive'
          )}
          onClick={() => call.controller.setMuted(!muted)}>
          {muted ? <MicOff /> : <Mic />}
        </Button>
      </Tooltip>
      {showEndButton && <RealtimeEndCallButton topicId={call.topicId} />}
    </div>
  )
}
