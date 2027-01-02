import { useMemo } from 'react'

import { usePreference } from '@data/hooks/usePreference'
import type { UniqueModelId } from '@shared/data/types/model'

/**
 * Every model the app holds as a user default: chat, quick assistant, translation and the
 * conversation-compression model.
 *
 * Deletion flows exclude these ids before asking the server, and the server guard rejects the whole
 * atomic batch when one slips through. A default the renderer does not know about therefore blocks
 * deletion of every other model in the same request, so the set lives in one place and every
 * deletion flow reads it here.
 */
export function useDefaultModelIds(): Set<UniqueModelId> {
  const [defaultModelId] = usePreference('chat.default_model_id')
  const [quickAssistantModelId] = usePreference('feature.quick_assistant.model_id')
  const [translateModelId] = usePreference('feature.translate.model_id')
  const [compressionModelId] = usePreference('chat.context_settings.compress.model_id')

  return useMemo(
    () =>
      new Set(
        [defaultModelId, quickAssistantModelId, translateModelId, compressionModelId].filter(
          (modelId): modelId is UniqueModelId => modelId != null
        )
      ),
    [defaultModelId, quickAssistantModelId, translateModelId, compressionModelId]
  )
}
