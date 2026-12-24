import { AudioLines } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { RealtimeCallControls, RealtimeEndCallButton } from '@renderer/components/voice/RealtimeCallControls'
import { useMultiplePreferences } from '@renderer/data/hooks/usePreference'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useActiveRealtimeVoice } from '@renderer/hooks/useRealtimeVoice'
import { realtimeVoiceService } from '@renderer/services/voice'
import { resolveCloudVoiceVendor, supportsCloudRealtime } from '@shared/ai/voice'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

import { COMPOSER_SEND_ACCESSORY_BUTTON_CLASS } from './ComposerControlScaffolding'

export { RealtimeEndCallButton as ComposerRealtimeEndButton }

export function ComposerRealtimeButton({
  topicId,
  showInlineEndButton
}: {
  topicId: string
  showInlineEndButton?: boolean
}) {
  const { t } = useTranslation()
  const activeCall = useActiveRealtimeVoice(topicId)
  const [{ modelId, voiceId, outputDeviceId, microphoneDeviceId }] = useMultiplePreferences({
    modelId: 'feature.voice.realtime.model_id',
    voiceId: 'feature.voice.realtime.voice_id',
    outputDeviceId: 'feature.voice.realtime.output_device_id',
    microphoneDeviceId: 'feature.voice.input.device_id'
  } as const)
  const { models } = useModels(
    { enabled: true, capability: MODEL_CAPABILITY.REALTIME },
    { fetchEnabled: Boolean(modelId) && !activeCall }
  )
  const { providers } = useProviders({ enabled: true }, { enabled: models.length > 0 && !activeCall })

  if (activeCall) {
    return (
      <RealtimeCallControls
        call={activeCall}
        showEndButton={showInlineEndButton}
        buttonClassName={COMPOSER_SEND_ACCESSORY_BUTTON_CLASS}
      />
    )
  }

  const model = models.find((candidate) => candidate.id === modelId && candidate.isEnabled)
  const provider = providers.find((candidate) => candidate.id === model?.providerId && candidate.isEnabled)
  if (!model || !provider || !supportsCloudRealtime(model, resolveCloudVoiceVendor(provider))) return null

  const label = t('voice.realtime.start')

  const handleClick = () => {
    void realtimeVoiceService.openCall({
      topicId,
      modelName: model.name,
      options: {
        topicId,
        modelId: model.id,
        voice: voiceId || undefined,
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
