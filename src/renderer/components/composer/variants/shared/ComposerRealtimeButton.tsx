import { AudioLines } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { cn } from '@cherrystudio/ui/lib/utils'
import { useMultiplePreferences } from '@renderer/data/hooks/usePreference'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { useActiveRealtimeVoice } from '@renderer/hooks/useRealtimeVoice'
import { realtimeVoiceService } from '@renderer/services/voice'
import { getProviderDisplayName } from '@renderer/utils/naming'
import { resolveCloudVoiceVendor, supportsCloudRealtime } from '@shared/ai/voice'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

import { COMPOSER_SEND_ACCESSORY_BUTTON_CLASS } from './ComposerControlScaffolding'

export function ComposerRealtimeButton({ topicId, agentName }: { topicId: string; agentName?: string }) {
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
    { fetchEnabled: Boolean(modelId) }
  )
  const { providers } = useProviders({ enabled: true }, { enabled: models.length > 0 })

  const model = models.find((candidate) => candidate.id === modelId && candidate.isEnabled)
  const provider = providers.find((candidate) => candidate.id === model?.providerId && candidate.isEnabled)
  if (!model || !provider || !supportsCloudRealtime(model, resolveCloudVoiceVendor(provider))) return null

  if (activeCall && !activeCall.minimized) return null

  const label = activeCall ? t('voice.realtime.expand') : t('voice.realtime.start')

  const handleClick = () => {
    if (activeCall) {
      realtimeVoiceService.setMinimized(activeCall.id, false)
      return
    }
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
        className={cn(
          COMPOSER_SEND_ACCESSORY_BUTTON_CLASS,
          activeCall &&
            'bg-info-subtle text-info-subtle-foreground hover:bg-info-subtle hover:text-info-subtle-foreground'
        )}
        aria-label={label}
        onClick={handleClick}>
        <AudioLines />
      </Button>
    </Tooltip>
  )
}
