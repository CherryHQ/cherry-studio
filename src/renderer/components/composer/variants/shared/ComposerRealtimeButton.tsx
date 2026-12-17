import { AudioLines, Mic, MicOff, Volume2, VolumeX, X } from 'lucide-react'
import { useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useMultiplePreferences } from '@renderer/data/hooks/usePreference'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useActiveRealtimeVoice } from '@renderer/hooks/useRealtimeVoice'
import { type ActiveRealtimeVoiceCall, realtimeVoiceService } from '@renderer/services/voice'
import { getProviderDisplayName } from '@renderer/utils/naming'
import { isMac } from '@renderer/utils/platform'
import { resolveCloudVoiceVendor, supportsCloudRealtime } from '@shared/ai/voice'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

import { COMPOSER_SEND_ACCESSORY_BUTTON_CLASS } from './ComposerControlScaffolding'

export function ComposerRealtimeEndButton({ topicId }: { topicId: string }) {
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

function ActiveRealtimeInlineControls({
  call,
  showInlineEndButton
}: {
  call: ActiveRealtimeVoiceCall
  showInlineEndButton?: boolean
}) {
  const { t } = useTranslation()
  const snapshot = useSyncExternalStore(call.controller.subscribe, call.controller.getSnapshot)
  const { phase, muted, outputMuted } = snapshot
  const running =
    phase === 'connecting' ||
    phase === 'reconnecting' ||
    phase === 'listening' ||
    phase === 'thinking' ||
    phase === 'speaking' ||
    phase === 'interrupted'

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
            COMPOSER_SEND_ACCESSORY_BUTTON_CLASS,
            outputMuted && 'text-warning-subtle-foreground bg-warning-subtle hover:bg-warning-subtle'
          )}
          onClick={() => call.controller.setOutputMuted(!outputMuted)}>
          {outputMuted ? <VolumeX /> : <Volume2 />}
        </Button>
      </Tooltip>
      <Tooltip content={`${muteLabel} (${isMac ? 'Option' : 'Alt'}+M)`} placement="top" asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={muteLabel}
          aria-keyshortcuts="Alt+M"
          aria-pressed={muted}
          disabled={!running}
          className={cn(
            COMPOSER_SEND_ACCESSORY_BUTTON_CLASS,
            muted && 'bg-destructive/15 text-destructive hover:bg-destructive/20 hover:text-destructive'
          )}
          onClick={() => call.controller.setMuted(!muted)}>
          {muted ? <MicOff /> : <Mic />}
        </Button>
      </Tooltip>
      {showInlineEndButton && <ComposerRealtimeEndButton topicId={call.topicId} />}
    </div>
  )
}

export function ComposerRealtimeButton({
  topicId,
  agentName,
  showInlineEndButton
}: {
  topicId: string
  agentName?: string
  showInlineEndButton?: boolean
}) {
  const { t, i18n } = useTranslation()
  const activeCall = useActiveRealtimeVoice(topicId)
  const [{ modelId, voiceId, outputDeviceId, microphoneDeviceId, language, vadEagerness, noiseReduction }] =
    useMultiplePreferences({
      modelId: 'feature.voice.realtime.model_id',
      voiceId: 'feature.voice.realtime.voice_id',
      outputDeviceId: 'feature.voice.realtime.output_device_id',
      microphoneDeviceId: 'feature.voice.input.device_id',
      language: 'feature.voice.realtime.language',
      vadEagerness: 'feature.voice.realtime.vad_eagerness',
      noiseReduction: 'feature.voice.realtime.noise_reduction'
    } as const)
  const { models } = useModels(
    { enabled: true, capability: MODEL_CAPABILITY.REALTIME },
    { fetchEnabled: Boolean(modelId) && !activeCall }
  )
  const { providers } = useProviders({ enabled: true }, { enabled: models.length > 0 && !activeCall })

  if (activeCall) {
    return <ActiveRealtimeInlineControls call={activeCall} showInlineEndButton={showInlineEndButton} />
  }

  const model = models.find((candidate) => candidate.id === modelId && candidate.isEnabled)
  const provider = providers.find((candidate) => candidate.id === model?.providerId && candidate.isEnabled)
  if (!model || !provider || !supportsCloudRealtime(model, resolveCloudVoiceVendor(provider))) return null

  const label = t('voice.realtime.start')

  const handleClick = () => {
    void realtimeVoiceService.openCall({
      topicId,
      agentName,
      modelName: model.name,
      vendorId: resolveCloudVoiceVendor(provider),
      providerName: getProviderDisplayName(provider),
      options: {
        topicId,
        modelId: model.id,
        voice: voiceId || undefined,
        ...(language !== 'auto' && {
          language: language || new Intl.Locale(i18n.resolvedLanguage ?? i18n.language).language
        }),
        vadEagerness,
        noiseReduction,
        outputDeviceId,
        microphoneDeviceId
      }
    })
  }

  return (
    <Tooltip content={label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={COMPOSER_SEND_ACCESSORY_BUTTON_CLASS}
        aria-label={label}
        onClick={handleClick}>
        <AudioLines />
      </Button>
    </Tooltip>
  )
}
