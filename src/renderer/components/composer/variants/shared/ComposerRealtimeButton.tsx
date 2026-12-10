import { AudioLines } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import { Button, Tooltip } from '@cherrystudio/ui'
import { usePreference } from '@renderer/data/hooks/usePreference'
import { useModels } from '@renderer/hooks/useModel'
import { useProviders } from '@renderer/hooks/useProvider'
import { realtimeVoiceStore } from '@renderer/services/voice'
import { getProviderDisplayName } from '@renderer/utils/naming'
import { resolveCloudVoiceVendor, supportsCloudRealtime } from '@shared/ai/voice'
import { MODEL_CAPABILITY } from '@shared/data/types/model'

import { COMPOSER_SEND_ACCESSORY_BUTTON_CLASS } from './ComposerControlScaffolding'

export function ComposerRealtimeButton({ topicId }: { topicId: string }) {
  const { t } = useTranslation()
  const [modelId] = usePreference('feature.voice.realtime.model_id')
  const [voiceId] = usePreference('feature.voice.realtime.voice_id')
  const [outputDeviceId] = usePreference('feature.voice.realtime.output_device_id')
  const [microphoneDeviceId] = usePreference('feature.voice.input.device_id')
  const { models } = useModels(
    { enabled: true, capability: MODEL_CAPABILITY.REALTIME },
    { fetchEnabled: Boolean(modelId) }
  )
  const { providers } = useProviders({ enabled: true }, { enabled: models.length > 0 })

  const enabledProviders = new Map(providers.filter((provider) => provider.isEnabled).map((p) => [p.id, p]))
  const available = models.filter((candidate) => {
    const provider = enabledProviders.get(candidate.providerId)
    return candidate.isEnabled && !!provider && supportsCloudRealtime(candidate, resolveCloudVoiceVendor(provider))
  })
  const model = modelId ? available.find((candidate) => candidate.id === modelId) : undefined
  const label = t('voice.realtime.start')

  function startCall() {
    if (!model) return
    void realtimeVoiceStore.openCall({
      topicId,
      modelName: model.name,
      providerName: getProviderDisplayName(enabledProviders.get(model.providerId)),
      options: {
        topicId,
        modelId: model.id,
        voice: voiceId || undefined,
        outputDeviceId,
        microphoneDeviceId
      }
    })
  }

  if (!model) return null

  return (
    <Tooltip content={label}>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        className={COMPOSER_SEND_ACCESSORY_BUTTON_CLASS}
        aria-label={label}
        onClick={startCall}>
        <AudioLines />
      </Button>
    </Tooltip>
  )
}
